import { randomUUID } from 'node:crypto';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';

import {
  decryptSecret,
  encryptSecret,
  fingerprintKey,
  generateClientToken,
  maskKey,
} from './crypto.js';
import { safeChmod } from './paths.js';

export interface UpstreamKeyRecord {
  readonly id: string;
  readonly label: string;
  readonly project: string;
  readonly tier: number;
  readonly keyPreview: string;
  readonly fingerprint: string;
  readonly enabled: boolean;
  readonly invalidReason: string | null;
  readonly createdAt: number;
}

export interface AddUpstreamKeyInput {
  id?: string;
  label: string;
  project?: string;
  tier?: number;
  apiKey: string;
  masterKey: Buffer;
}

export interface ClientKeyRecord {
  readonly id: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly createdAt: number;
}

export interface AddClientKeyInput {
  id?: string;
  label: string;
  token?: string;
}

export interface AddClientKeyResult {
  readonly record: ClientKeyRecord;
  readonly token: string;
}

export interface CooldownRecord {
  readonly keyId: string;
  readonly model: string;
  readonly cooldownUntil: number;
  readonly reason: string;
}

export interface ResourceAffinityRecord {
  readonly resourceName: string;
  readonly keyId: string;
  readonly expiresAt: number;
}

export interface UsageEventInput {
  ts?: number;
  clientKeyId?: string | null;
  upstreamKeyId: string;
  model: string;
  endpoint: string;
  statusCode: number;
  promptTokens?: number;
  candidatesTokens?: number;
  thoughtsTokens?: number;
  cachedTokens?: number;
  latencyMs: number;
  retried?: boolean;
  intermediate?: boolean;
}

export interface UsageEventRecord {
  readonly id: number;
  readonly ts: number;
  readonly clientKeyId: string | null;
  readonly upstreamKeyId: string;
  readonly model: string;
  readonly endpoint: string;
  readonly statusCode: number;
  readonly promptTokens: number;
  readonly candidatesTokens: number;
  readonly thoughtsTokens: number;
  readonly cachedTokens: number;
  readonly latencyMs: number;
  readonly retried: boolean;
  readonly intermediate: boolean;
}

export interface UsageBreakdownByModel {
  readonly model: string;
  readonly requests: number;
  readonly promptTokens: number;
  readonly candidatesTokens: number;
  readonly thoughtsTokens: number;
  readonly cachedTokens: number;
  readonly retried: number;
}

export interface UsageBreakdownByKey {
  readonly upstreamKeyId: string;
  readonly label: string;
  readonly requests: number;
  readonly promptTokens: number;
  readonly candidatesTokens: number;
  readonly thoughtsTokens: number;
  readonly cachedTokens: number;
  readonly retried: number;
  readonly errors: number;
  readonly rateLimited: number;
}

export interface UsageSummary {
  readonly totalRequests: number;
  readonly promptTokens: number;
  readonly candidatesTokens: number;
  readonly thoughtsTokens: number;
  readonly cachedTokens: number;
  readonly retriedRequests: number;
  readonly byModel: UsageBreakdownByModel[];
  readonly byKey: UsageBreakdownByKey[];
}

type SqlRow = Record<string, SQLOutputValue>;

function readString(row: SqlRow, column: string): string {
  const val = row[column];
  if (typeof val !== 'string') {
    throw new TypeError(`Expected string in column "${column}"`);
  }
  return val;
}

function readNullableString(row: SqlRow, column: string): string | null {
  const val = row[column];
  if (val === null) {
    return null;
  }
  if (typeof val !== 'string') {
    throw new TypeError(`Expected string or null in column "${column}"`);
  }
  return val;
}

function readNumber(row: SqlRow, column: string): number {
  const val = row[column];
  if (typeof val === 'number') {
    return val;
  }
  if (typeof val === 'bigint') {
    return Number(val);
  }
  throw new TypeError(`Expected number in column "${column}"`);
}

function toUpstreamKeyRecord(row: SqlRow): UpstreamKeyRecord {
  return {
    id: readString(row, 'id'),
    label: readString(row, 'label'),
    project: readString(row, 'project'),
    tier: readNumber(row, 'tier'),
    keyPreview: readString(row, 'key_preview'),
    fingerprint: readString(row, 'fingerprint'),
    enabled: readNumber(row, 'enabled') === 1,
    invalidReason: readNullableString(row, 'invalid_reason'),
    createdAt: readNumber(row, 'created_at'),
  };
}

function toClientKeyRecord(row: SqlRow): ClientKeyRecord {
  return {
    id: readString(row, 'id'),
    label: readString(row, 'label'),
    enabled: readNumber(row, 'enabled') === 1,
    createdAt: readNumber(row, 'created_at'),
  };
}

function toCooldownRecord(row: SqlRow): CooldownRecord {
  return {
    keyId: readString(row, 'key_id'),
    model: readString(row, 'model'),
    cooldownUntil: readNumber(row, 'cooldown_until'),
    reason: readString(row, 'reason'),
  };
}

function toResourceAffinityRecord(row: SqlRow): ResourceAffinityRecord {
  return {
    resourceName: readString(row, 'resource_name'),
    keyId: readString(row, 'key_id'),
    expiresAt: readNumber(row, 'expires_at'),
  };
}

function toUsageEventRecord(row: SqlRow): UsageEventRecord {
  return {
    id: readNumber(row, 'id'),
    ts: readNumber(row, 'ts'),
    clientKeyId: readNullableString(row, 'client_key_id'),
    upstreamKeyId: readString(row, 'upstream_key_id'),
    model: readString(row, 'model'),
    endpoint: readString(row, 'endpoint'),
    statusCode: readNumber(row, 'status_code'),
    promptTokens: readNumber(row, 'prompt_tokens'),
    candidatesTokens: readNumber(row, 'candidates_tokens'),
    thoughtsTokens: readNumber(row, 'thoughts_tokens'),
    cachedTokens: readNumber(row, 'cached_tokens'),
    latencyMs: readNumber(row, 'latency_ms'),
    retried: readNumber(row, 'retried') === 1,
    intermediate: readNumber(row, 'intermediate') === 1,
  };
}

export class GatewayStore {
  readonly #db: DatabaseSync;

  constructor(dbPath: string) {
    this.#db = new DatabaseSync(dbPath);
    this.#db.exec('PRAGMA busy_timeout = 5000;');
    this.#db.exec('PRAGMA journal_mode = WAL;');
    this.#db.exec('PRAGMA foreign_keys = ON;');
    this.#migrate();

    if (dbPath !== ':memory:') {
      safeChmod(dbPath, 0o600);
    }
  }

  #migrate(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS upstream_keys (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        project TEXT NOT NULL DEFAULT 'default',
        tier INTEGER NOT NULL DEFAULT 1,
        key_preview TEXT NOT NULL,
        encrypted_key TEXT NOT NULL,
        fingerprint TEXT NOT NULL UNIQUE,
        enabled INTEGER NOT NULL DEFAULT 1,
        invalid_reason TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS client_keys (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS key_cooldowns (
        key_id TEXT NOT NULL,
        model TEXT NOT NULL,
        cooldown_until INTEGER NOT NULL,
        reason TEXT NOT NULL,
        PRIMARY KEY (key_id, model),
        FOREIGN KEY (key_id) REFERENCES upstream_keys(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS resource_affinity (
        resource_name TEXT PRIMARY KEY,
        key_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        FOREIGN KEY (key_id) REFERENCES upstream_keys(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        client_key_id TEXT,
        upstream_key_id TEXT NOT NULL,
        model TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        candidates_tokens INTEGER NOT NULL DEFAULT 0,
        thoughts_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        latency_ms INTEGER NOT NULL,
        retried INTEGER NOT NULL DEFAULT 0,
        intermediate INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_key_cooldowns_until ON key_cooldowns(cooldown_until);
      CREATE INDEX IF NOT EXISTS idx_resource_affinity_expires ON resource_affinity(expires_at);
      CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events(ts);
      CREATE INDEX IF NOT EXISTS idx_usage_events_key ON usage_events(upstream_key_id);
    `);

    const usageCols = this.#db.prepare('PRAGMA table_info(usage_events)').all();
    const hasIntermediate = usageCols.some((col) => col['name'] === 'intermediate');
    if (!hasIntermediate) {
      this.#db.exec('ALTER TABLE usage_events ADD COLUMN intermediate INTEGER NOT NULL DEFAULT 0;');
    }
  }

  close(): void {
    this.#db.close();
  }

  addUpstreamKey(input: AddUpstreamKeyInput): UpstreamKeyRecord {
    const trimmedKey = input.apiKey.trim();
    if (!trimmedKey) {
      throw new Error('Upstream API key cannot be empty');
    }

    const id = input.id?.trim() || randomUUID();
    const label = input.label.trim() || `key-${id.slice(0, 8)}`;
    const project = input.project?.trim() || 'default';
    const tier = input.tier ?? 1;
    if (!Number.isInteger(tier) || tier < 1) {
      throw new Error('Key tier must be an integer >= 1');
    }

    const keyPreview = maskKey(trimmedKey);
    const encryptedKey = encryptSecret(trimmedKey, input.masterKey);
    const fingerprint = fingerprintKey(trimmedKey);
    const createdAt = Date.now();

    this.#db
      .prepare(
        `INSERT INTO upstream_keys (
          id, label, project, tier, key_preview, encrypted_key, fingerprint, enabled, invalid_reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL, ?)`
      )
      .run(id, label, project, tier, keyPreview, encryptedKey, fingerprint, createdAt);

    return {
      id,
      label,
      project,
      tier,
      keyPreview,
      fingerprint,
      enabled: true,
      invalidReason: null,
      createdAt,
    };
  }

  listUpstreamKeys(): UpstreamKeyRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT id, label, project, tier, key_preview, fingerprint, enabled, invalid_reason, created_at
         FROM upstream_keys
         ORDER BY tier ASC, created_at ASC`
      )
      .all();

    return rows.map((row) => toUpstreamKeyRecord(row));
  }

  getUpstreamKeyById(id: string): UpstreamKeyRecord | undefined {
    const row = this.#db
      .prepare(
        `SELECT id, label, project, tier, key_preview, fingerprint, enabled, invalid_reason, created_at
         FROM upstream_keys
         WHERE id = ?`
      )
      .get(id);

    return row ? toUpstreamKeyRecord(row) : undefined;
  }

  getUpstreamKeyByFingerprint(fingerprint: string): UpstreamKeyRecord | undefined {
    const row = this.#db
      .prepare(
        `SELECT id, label, project, tier, key_preview, fingerprint, enabled, invalid_reason, created_at
         FROM upstream_keys
         WHERE fingerprint = ?`
      )
      .get(fingerprint);

    return row ? toUpstreamKeyRecord(row) : undefined;
  }

  decryptUpstreamKey(id: string, masterKey: Buffer): string | undefined {
    const row = this.#db.prepare('SELECT encrypted_key FROM upstream_keys WHERE id = ?').get(id);

    if (!row) {
      return undefined;
    }

    return decryptSecret(readString(row, 'encrypted_key'), masterKey);
  }

  setUpstreamKeyEnabled(id: string, enabled: boolean): boolean {
    const result = this.#db
      .prepare('UPDATE upstream_keys SET enabled = ? WHERE id = ?')
      .run(enabled ? 1 : 0, id);

    return Number(result.changes) > 0;
  }

  setUpstreamKeyInvalidReason(id: string, reason: string | null): boolean {
    const result = this.#db
      .prepare('UPDATE upstream_keys SET invalid_reason = ? WHERE id = ?')
      .run(reason, id);

    return Number(result.changes) > 0;
  }

  removeUpstreamKey(id: string): boolean {
    const result = this.#db.prepare('DELETE FROM upstream_keys WHERE id = ?').run(id);

    return Number(result.changes) > 0;
  }

  addClientKey(input: AddClientKeyInput): AddClientKeyResult {
    const id = input.id?.trim() || randomUUID();
    const label = input.label.trim() || `client-${id.slice(0, 8)}`;
    const token = input.token?.trim() || generateClientToken();
    const tokenHash = fingerprintKey(token);
    const createdAt = Date.now();

    this.#db
      .prepare(
        `INSERT INTO client_keys (id, label, token_hash, enabled, created_at)
         VALUES (?, ?, ?, 1, ?)`
      )
      .run(id, label, tokenHash, createdAt);

    return {
      record: {
        id,
        label,
        enabled: true,
        createdAt,
      },
      token,
    };
  }

  listClientKeys(): ClientKeyRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT id, label, enabled, created_at
         FROM client_keys
         ORDER BY created_at ASC`
      )
      .all();

    return rows.map((row) => toClientKeyRecord(row));
  }

  findClientKeyByToken(token: string): ClientKeyRecord | undefined {
    const tokenHash = fingerprintKey(token);
    const row = this.#db
      .prepare(
        `SELECT id, label, enabled, created_at
         FROM client_keys
         WHERE token_hash = ?`
      )
      .get(tokenHash);

    return row ? toClientKeyRecord(row) : undefined;
  }

  setClientKeyEnabled(id: string, enabled: boolean): boolean {
    const result = this.#db
      .prepare('UPDATE client_keys SET enabled = ? WHERE id = ?')
      .run(enabled ? 1 : 0, id);

    return Number(result.changes) > 0;
  }

  removeClientKey(id: string): boolean {
    const result = this.#db.prepare('DELETE FROM client_keys WHERE id = ?').run(id);

    return Number(result.changes) > 0;
  }

  setCooldown(keyId: string, model: string, cooldownUntil: number, reason: string): void {
    this.#db
      .prepare(
        `INSERT INTO key_cooldowns (key_id, model, cooldown_until, reason)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (key_id, model) DO UPDATE SET
           cooldown_until = MAX(key_cooldowns.cooldown_until, excluded.cooldown_until),
           reason = excluded.reason`
      )
      .run(keyId, model, cooldownUntil, reason);
  }

  clearCooldown(keyId: string, model?: string): void {
    if (model !== undefined) {
      this.#db
        .prepare('DELETE FROM key_cooldowns WHERE key_id = ? AND model = ?')
        .run(keyId, model);
      return;
    }

    this.#db.prepare('DELETE FROM key_cooldowns WHERE key_id = ?').run(keyId);
  }

  getActiveCooldowns(now = Date.now()): CooldownRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT key_id, model, cooldown_until, reason
         FROM key_cooldowns
         WHERE cooldown_until > ?
         ORDER BY cooldown_until ASC`
      )
      .all(now);

    return rows.map((row) => toCooldownRecord(row));
  }

  pruneExpiredCooldowns(now = Date.now()): number {
    const result = this.#db.prepare('DELETE FROM key_cooldowns WHERE cooldown_until <= ?').run(now);

    return Number(result.changes);
  }

  setResourceAffinity(resourceName: string, keyId: string, expiresAt: number): void {
    this.#db
      .prepare(
        `INSERT INTO resource_affinity (resource_name, key_id, expires_at)
         VALUES (?, ?, ?)
         ON CONFLICT (resource_name) DO UPDATE SET
           key_id = excluded.key_id,
           expires_at = excluded.expires_at`
      )
      .run(resourceName, keyId, expiresAt);
  }

  getResourceAffinity(resourceName: string, now = Date.now()): ResourceAffinityRecord | undefined {
    const row = this.#db
      .prepare(
        `SELECT resource_name, key_id, expires_at
         FROM resource_affinity
         WHERE resource_name = ? AND expires_at > ?`
      )
      .get(resourceName, now);

    return row ? toResourceAffinityRecord(row) : undefined;
  }

  pruneExpiredAffinity(now = Date.now()): number {
    const result = this.#db.prepare('DELETE FROM resource_affinity WHERE expires_at <= ?').run(now);

    return Number(result.changes);
  }

  recordUsageEvent(event: UsageEventInput): void {
    this.#db
      .prepare(
        `INSERT INTO usage_events (
          ts, client_key_id, upstream_key_id, model, endpoint, status_code,
          prompt_tokens, candidates_tokens, thoughts_tokens, cached_tokens, latency_ms, retried, intermediate
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.ts ?? Date.now(),
        event.clientKeyId ?? null,
        event.upstreamKeyId,
        event.model,
        event.endpoint,
        event.statusCode,
        event.promptTokens ?? 0,
        event.candidatesTokens ?? 0,
        event.thoughtsTokens ?? 0,
        event.cachedTokens ?? 0,
        event.latencyMs,
        event.retried ? 1 : 0,
        event.intermediate ? 1 : 0
      );
  }

  listRecentUsage(limit = 50): UsageEventRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT id, ts, client_key_id, upstream_key_id, model, endpoint, status_code,
                prompt_tokens, candidates_tokens, thoughts_tokens, cached_tokens, latency_ms, retried, intermediate
         FROM usage_events
         ORDER BY ts DESC, id DESC
         LIMIT ?`
      )
      .all(limit);

    return rows.map((row) => toUsageEventRecord(row));
  }

  getUsageSummary(options?: { sinceMs?: number }): UsageSummary {
    const since = options?.sinceMs ?? 0;

    const totalsRow = this.#db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN intermediate = 0 THEN 1 ELSE 0 END), 0) AS total_requests,
           COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
           COALESCE(SUM(candidates_tokens), 0) AS candidates_tokens,
           COALESCE(SUM(thoughts_tokens), 0) AS thoughts_tokens,
           COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
           COALESCE(SUM(CASE WHEN intermediate = 0 THEN retried ELSE 0 END), 0) AS retried_requests
         FROM usage_events
         WHERE ts >= ?`
      )
      .get(since);

    const modelRows = this.#db
      .prepare(
        `SELECT
           model,
           COALESCE(SUM(CASE WHEN intermediate = 0 THEN 1 ELSE 0 END), 0) AS requests,
           COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
           COALESCE(SUM(candidates_tokens), 0) AS candidates_tokens,
           COALESCE(SUM(thoughts_tokens), 0) AS thoughts_tokens,
           COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
           COALESCE(SUM(CASE WHEN intermediate = 0 THEN retried ELSE 0 END), 0) AS retried
         FROM usage_events
         WHERE ts >= ? AND intermediate = 0
         GROUP BY model
         ORDER BY requests DESC, model ASC`
      )
      .all(since);

    const keyRows = this.#db
      .prepare(
        `SELECT
           u.upstream_key_id AS upstream_key_id,
           COALESCE(k.label, u.upstream_key_id) AS label,
           COALESCE(SUM(CASE WHEN u.intermediate = 0 THEN 1 ELSE 0 END), 0) AS requests,
           COALESCE(SUM(u.prompt_tokens), 0) AS prompt_tokens,
           COALESCE(SUM(u.candidates_tokens), 0) AS candidates_tokens,
           COALESCE(SUM(u.thoughts_tokens), 0) AS thoughts_tokens,
           COALESCE(SUM(u.cached_tokens), 0) AS cached_tokens,
           COALESCE(SUM(CASE WHEN u.intermediate = 0 THEN u.retried ELSE 0 END), 0) AS retried,
           COALESCE(SUM(CASE WHEN u.status_code = 0 OR u.status_code >= 400 THEN 1 ELSE 0 END), 0) AS errors,
           COALESCE(SUM(CASE WHEN u.status_code = 429 THEN 1 ELSE 0 END), 0) AS rate_limited
         FROM usage_events u
         LEFT JOIN upstream_keys k ON k.id = u.upstream_key_id
         WHERE u.ts >= ?
         GROUP BY u.upstream_key_id
         ORDER BY requests DESC, errors DESC, label ASC`
      )
      .all(since);

    const totals = totalsRow ?? {
      total_requests: 0,
      prompt_tokens: 0,
      candidates_tokens: 0,
      thoughts_tokens: 0,
      cached_tokens: 0,
      retried_requests: 0,
    };

    return {
      totalRequests: readNumber(totals, 'total_requests'),
      promptTokens: readNumber(totals, 'prompt_tokens'),
      candidatesTokens: readNumber(totals, 'candidates_tokens'),
      thoughtsTokens: readNumber(totals, 'thoughts_tokens'),
      cachedTokens: readNumber(totals, 'cached_tokens'),
      retriedRequests: readNumber(totals, 'retried_requests'),
      byModel: modelRows.map((row) => ({
        model: readString(row, 'model'),
        requests: readNumber(row, 'requests'),
        promptTokens: readNumber(row, 'prompt_tokens'),
        candidatesTokens: readNumber(row, 'candidates_tokens'),
        thoughtsTokens: readNumber(row, 'thoughts_tokens'),
        cachedTokens: readNumber(row, 'cached_tokens'),
        retried: readNumber(row, 'retried'),
      })),
      byKey: keyRows.map((row) => ({
        upstreamKeyId: readString(row, 'upstream_key_id'),
        label: readString(row, 'label'),
        requests: readNumber(row, 'requests'),
        promptTokens: readNumber(row, 'prompt_tokens'),
        candidatesTokens: readNumber(row, 'candidates_tokens'),
        thoughtsTokens: readNumber(row, 'thoughts_tokens'),
        cachedTokens: readNumber(row, 'cached_tokens'),
        retried: readNumber(row, 'retried'),
        errors: readNumber(row, 'errors'),
        rateLimited: readNumber(row, 'rate_limited'),
      })),
    };
  }
}

export function openStore(dbPath: string): GatewayStore {
  return new GatewayStore(dbPath);
}
