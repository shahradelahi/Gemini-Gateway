import {
  isInvalidApiKeyResponse,
  parseGoogleErrorDetails,
  parseRetryAfterHeader,
} from './retry.js';
import type { CooldownRecord, GatewayStore, UpstreamKeyRecord } from './store.js';
import { isHighDemandError } from './thinking.js';

const DEFAULT_AFFINITY_TTL_MS = 48 * 60 * 60 * 1_000;
const DAILY_QUOTA_MIN_COOLDOWN_MS = 30 * 60 * 1_000;
const TRANSIENT_ERROR_COOLDOWN_MS = 5_000;
const DEFAULT_HIGH_DEMAND_WINDOW_MS = 120_000;

export interface KeyPoolOptions {
  readonly highDemandWindowMs?: number;
}

export interface SelectedKey {
  readonly record: UpstreamKeyRecord;
  readonly secret: string;
}

export interface SelectKeyOptions {
  model: string;
  excludeKeyIds?: ReadonlySet<string>;
  affinityResource?: string;
  now?: number;
}

export interface ReportFailureInput {
  keyId: string;
  model: string;
  statusCode: number;
  headers?: Headers | Record<string, string | undefined>;
  bodyText?: string;
  now?: number;
}

export class AffinityKeyUnavailableError extends Error {
  readonly resourceName: string;
  readonly keyId: string;

  constructor(resourceName: string, keyId: string, reason: string) {
    super(`Pinned key ${keyId} for resource "${resourceName}" is unavailable: ${reason}`);
    this.name = 'AffinityKeyUnavailableError';
    this.resourceName = resourceName;
    this.keyId = keyId;
  }
}

export class NoAvailableKeysError extends Error {
  readonly retryAfterSeconds: number | undefined;
  readonly hasConfiguredKeys: boolean;

  constructor(
    message: string,
    options: { retryAfterSeconds?: number; hasConfiguredKeys: boolean }
  ) {
    super(message);
    this.name = 'NoAvailableKeysError';
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.hasConfiguredKeys = options.hasConfiguredKeys;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readHeaderValue(
  headers: Headers | Record<string, string | undefined> | undefined,
  name: string
): string | undefined {
  if (!headers) {
    return undefined;
  }
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}

function findFileUriInValue(value: unknown, depth = 0): string | undefined {
  if (depth > 8) {
    return undefined;
  }
  if (typeof value === 'string') {
    const match =
      /(?:https:\/\/generativelanguage\.googleapis\.com\/v1(?:beta)?\/)?(files\/[A-Za-z0-9_-]+)/.exec(
        value
      );
    return match?.[1];
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findFileUriInValue(item, depth + 1);
      if (found) {
        return found;
      }
    }
    return undefined;
  }
  if (isRecord(value)) {
    const fileData = value['fileData'];
    if (isRecord(fileData) && typeof fileData['fileUri'] === 'string') {
      const found = findFileUriInValue(fileData['fileUri'], depth + 1);
      if (found) {
        return found;
      }
    }
    for (const v of Object.values(value)) {
      if (typeof v === 'object' && v !== null) {
        const found = findFileUriInValue(v, depth + 1);
        if (found) {
          return found;
        }
      }
    }
  }
  return undefined;
}

export function extractAffinityResource(pathname: string, bodyJson?: unknown): string | undefined {
  const pathMatch =
    /^\/(?:upload\/)?v1(?:beta)?\/(files|cachedContents|interactions)\/([^/:]+)/.exec(pathname);
  if (pathMatch && pathMatch[1] && pathMatch[2]) {
    return `${pathMatch[1]}/${pathMatch[2]}`;
  }

  if (isRecord(bodyJson)) {
    const cachedContent = bodyJson['cachedContent'];
    if (typeof cachedContent === 'string' && cachedContent.startsWith('cachedContents/')) {
      return cachedContent;
    }

    const fileUri = findFileUriInValue(bodyJson);
    if (fileUri) {
      return fileUri;
    }
  }

  return undefined;
}

export class KeyPool {
  readonly #store: GatewayStore;
  readonly #masterKey: Buffer;
  readonly #tierProjectCursors = new Map<number, number>();
  readonly #projectKeyCursors = new Map<string, number>();
  readonly #highDemandUntil = new Map<string, number>();
  readonly #highDemandWindowMs: number;

  constructor(store: GatewayStore, masterKey: Buffer, options?: KeyPoolOptions) {
    this.#store = store;
    this.#masterKey = masterKey;
    this.#highDemandWindowMs = options?.highDemandWindowMs ?? DEFAULT_HIGH_DEMAND_WINDOW_MS;
  }

  markModelHighDemand(model: string, now = Date.now()): void {
    if (!model || model === 'unknown') {
      return;
    }
    const nextUntil = now + this.#highDemandWindowMs;
    const existing = this.#highDemandUntil.get(model) ?? 0;
    if (nextUntil > existing) {
      this.#highDemandUntil.set(model, nextUntil);
    }
  }

  isModelHighDemand(model: string, now = Date.now()): boolean {
    const until = this.#highDemandUntil.get(model);
    if (until === undefined) {
      return false;
    }
    if (until <= now) {
      this.#highDemandUntil.delete(model);
      return false;
    }
    return true;
  }

  getHighDemandModels(now = Date.now()): Array<{ model: string; until: number }> {
    const active: Array<{ model: string; until: number }> = [];
    for (const [model, until] of this.#highDemandUntil) {
      if (until <= now) {
        this.#highDemandUntil.delete(model);
      } else {
        active.push({ model, until });
      }
    }
    return active;
  }

  selectKey(options: SelectKeyOptions): SelectedKey {
    const now = options.now ?? Date.now();
    const cooldowns = this.#store.getActiveCooldowns(now);

    if (options.affinityResource) {
      const affinity = this.#store.getResourceAffinity(options.affinityResource, now);
      if (affinity) {
        const owner = this.#store.getUpstreamKeyById(affinity.keyId);
        if (!owner) {
          throw new AffinityKeyUnavailableError(
            options.affinityResource,
            affinity.keyId,
            'key no longer exists'
          );
        }
        if (!owner.enabled) {
          throw new AffinityKeyUnavailableError(
            options.affinityResource,
            owner.id,
            'key is disabled'
          );
        }
        if (owner.invalidReason !== null) {
          throw new AffinityKeyUnavailableError(
            options.affinityResource,
            owner.id,
            owner.invalidReason
          );
        }
        const activeCooldown = this.#findCooldownForKey(cooldowns, owner.id, options.model);
        if (activeCooldown) {
          const retryAfterSeconds = Math.max(
            1,
            Math.ceil((activeCooldown.cooldownUntil - now) / 1_000)
          );
          throw new NoAvailableKeysError(
            `Pinned key ${owner.id} for resource "${options.affinityResource}" is in cooldown: ${activeCooldown.reason}`,
            {
              retryAfterSeconds,
              hasConfiguredKeys: true,
            }
          );
        }
        if (options.excludeKeyIds?.has(owner.id)) {
          throw new AffinityKeyUnavailableError(
            options.affinityResource,
            owner.id,
            'key already failed for this request'
          );
        }

        const secret = this.#store.decryptUpstreamKey(owner.id, this.#masterKey);
        if (!secret) {
          throw new AffinityKeyUnavailableError(
            options.affinityResource,
            owner.id,
            'could not decrypt key'
          );
        }
        return { record: owner, secret };
      }
    }

    const allKeys = this.#store.listUpstreamKeys();
    const enabledKeys = allKeys.filter((k) => k.enabled && k.invalidReason === null);

    if (enabledKeys.length === 0) {
      throw new NoAvailableKeysError('No enabled valid upstream API keys configured', {
        hasConfiguredKeys: allKeys.length > 0,
      });
    }

    const eligible = enabledKeys.filter((k) => {
      if (options.excludeKeyIds?.has(k.id)) {
        return false;
      }
      return this.#findCooldownForKey(cooldowns, k.id, options.model) === undefined;
    });

    if (eligible.length === 0) {
      let soonestUntil: number | undefined;
      for (const k of enabledKeys) {
        if (options.excludeKeyIds?.has(k.id)) {
          continue;
        }
        const cd = this.#findCooldownForKey(cooldowns, k.id, options.model);
        if (cd && (soonestUntil === undefined || cd.cooldownUntil < soonestUntil)) {
          soonestUntil = cd.cooldownUntil;
        }
      }

      const retryAfterSeconds =
        soonestUntil !== undefined
          ? Math.max(1, Math.ceil((soonestUntil - now) / 1_000))
          : undefined;

      throw new NoAvailableKeysError(
        `All eligible upstream API keys are in cooldown for model "${options.model}"`,
        {
          retryAfterSeconds,
          hasConfiguredKeys: true,
        }
      );
    }

    const chosen = this.#pickByTierAndProject(eligible);
    const secret = this.#store.decryptUpstreamKey(chosen.id, this.#masterKey);
    if (!secret) {
      throw new Error(`Failed to decrypt upstream key "${chosen.id}"`);
    }

    return { record: chosen, secret };
  }

  reportFailure(input: ReportFailureInput): void {
    const now = input.now ?? Date.now();
    const bodyText = input.bodyText ?? '';

    if (isInvalidApiKeyResponse(input.statusCode, bodyText)) {
      this.#store.setUpstreamKeyInvalidReason(
        input.keyId,
        `HTTP ${input.statusCode}: invalid or revoked API key`
      );
      return;
    }

    if (input.statusCode === 429) {
      const headerDelayMs = parseRetryAfterHeader(readHeaderValue(input.headers, 'retry-after'));
      const parsed = parseGoogleErrorDetails(bodyText);
      let delayMs = Math.max(headerDelayMs ?? 0, parsed.retryDelayMs);
      if (parsed.isDailyQuota) {
        delayMs = Math.max(delayMs, DAILY_QUOTA_MIN_COOLDOWN_MS);
      }
      this.#store.setCooldown(
        input.keyId,
        input.model,
        now + delayMs,
        parsed.isDailyQuota ? '429 DAILY_QUOTA_EXHAUSTED' : '429 RESOURCE_EXHAUSTED'
      );
      return;
    }

    if (isHighDemandError(input.statusCode, bodyText)) {
      this.markModelHighDemand(input.model, now);
      return;
    }

    if (input.statusCode === 0 || input.statusCode >= 500) {
      const reason = input.statusCode === 0 ? 'NETWORK_ERROR' : `HTTP ${input.statusCode}`;
      this.#store.setCooldown(input.keyId, input.model, now + TRANSIENT_ERROR_COOLDOWN_MS, reason);
    }
  }

  captureAffinityFromResponse(
    keyId: string,
    pathname: string,
    bodyJson: unknown,
    now = Date.now()
  ): string | undefined {
    if (!isRecord(bodyJson)) {
      return undefined;
    }

    let resourceName: string | undefined;
    let expireTimeStr: string | undefined;

    if (typeof bodyJson['name'] === 'string') {
      if (/^(files|cachedContents|interactions)\//.test(bodyJson['name'])) {
        resourceName = bodyJson['name'];
        if (typeof bodyJson['expireTime'] === 'string') {
          expireTimeStr = bodyJson['expireTime'];
        }
      }
    } else if (
      pathname.includes('/files') &&
      isRecord(bodyJson['file']) &&
      typeof bodyJson['file']['name'] === 'string' &&
      bodyJson['file']['name'].startsWith('files/')
    ) {
      resourceName = bodyJson['file']['name'];
      if (typeof bodyJson['file']['expirationTime'] === 'string') {
        expireTimeStr = bodyJson['file']['expirationTime'];
      }
    }

    if (!resourceName) {
      return undefined;
    }

    let expiresAt = now + DEFAULT_AFFINITY_TTL_MS;
    if (expireTimeStr) {
      const parsedExpire = Date.parse(expireTimeStr);
      if (!Number.isNaN(parsedExpire) && parsedExpire > now) {
        expiresAt = parsedExpire;
      }
    }

    this.#store.setResourceAffinity(resourceName, keyId, expiresAt);
    return resourceName;
  }

  #findCooldownForKey(
    cooldowns: readonly CooldownRecord[],
    keyId: string,
    model: string
  ): CooldownRecord | undefined {
    return cooldowns.find((c) => c.keyId === keyId && (c.model === model || c.model === '*'));
  }

  #pickByTierAndProject(eligible: readonly UpstreamKeyRecord[]): UpstreamKeyRecord {
    let minTier = eligible[0]?.tier ?? 1;
    for (const k of eligible) {
      if (k.tier < minTier) {
        minTier = k.tier;
      }
    }

    const tierKeys = eligible.filter((k) => k.tier === minTier);

    const projectBuckets = new Map<string, UpstreamKeyRecord[]>();
    for (const k of tierKeys) {
      const bucket = projectBuckets.get(k.project);
      if (bucket) {
        bucket.push(k);
      } else {
        projectBuckets.set(k.project, [k]);
      }
    }

    const projects = Array.from(projectBuckets.keys()).sort();
    const tierCursor = this.#tierProjectCursors.get(minTier) ?? 0;
    const chosenProject = projects[tierCursor % projects.length]!;
    this.#tierProjectCursors.set(minTier, (tierCursor + 1) % projects.length);

    const projectKeys = projectBuckets.get(chosenProject)!;
    const projectCursorKey = `${minTier}:${chosenProject}`;
    const keyCursor = this.#projectKeyCursors.get(projectCursorKey) ?? 0;
    const chosenKey = projectKeys[keyCursor % projectKeys.length]!;
    this.#projectKeyCursors.set(projectCursorKey, (keyCursor + 1) % projectKeys.length);

    return chosenKey;
  }
}
