import { readFileSync, writeFileSync } from 'node:fs';

import { fingerprintKey, loadOrCreateMasterKey } from './crypto.js';
import { type GatewayPaths, resolveGatewayPaths, safeChmod } from './paths.js';
import { KeyPool } from './pool.js';
import { type GatewayStore, openStore } from './store.js';

export const CLIENT_TOKEN_ENV = 'GEMINI_GATEWAY_CLIENT_TOKEN';
export const API_KEYS_ENV = 'GEMINI_API_KEYS';
export const API_KEYS_FILE_ENV = 'GEMINI_API_KEYS_FILE';

export interface GatewayRuntime {
  readonly paths: GatewayPaths;
  readonly masterKey: Buffer;
  readonly store: GatewayStore;
  readonly pool: KeyPool;
  ensureLocalClientToken(): string;
  readLocalClientToken(): string | undefined;
  close(): void;
}

export interface SeedUpstreamKeysResult {
  readonly added: number;
  readonly skipped: number;
}

export function writePrivateFile(filePath: string, content: string): void {
  writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
  safeChmod(filePath, 0o600);
}

function parseApiKeyEntries(raw: string): Array<{ label?: string; apiKey: string }> {
  const entries: Array<{ label?: string; apiKey: string }> = [];
  const lines = raw.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    for (const rawPart of line.split(',')) {
      const part = rawPart.trim();
      if (!part) {
        continue;
      }

      const eqIdx = part.indexOf('=');
      if (eqIdx > 0) {
        const label = part.slice(0, eqIdx).trim();
        const apiKey = part.slice(eqIdx + 1).trim();
        if (label && apiKey) {
          entries.push({ label, apiKey });
          continue;
        }
      }

      entries.push({ apiKey: part });
    }
  }

  return entries;
}

export function seedUpstreamKeysFromEnv(runtime: GatewayRuntime): SeedUpstreamKeysResult {
  const rawSources: string[] = [];

  const envKeys = process.env[API_KEYS_ENV]?.trim();
  if (envKeys) {
    rawSources.push(envKeys);
  }

  const keysFilePath = process.env[API_KEYS_FILE_ENV]?.trim();
  if (keysFilePath) {
    rawSources.push(readFileSync(keysFilePath, 'utf8'));
  }

  if (rawSources.length === 0) {
    return { added: 0, skipped: 0 };
  }

  let added = 0;
  let skipped = 0;
  let autoIndex = runtime.store.listUpstreamKeys().length;

  for (const raw of rawSources) {
    for (const entry of parseApiKeyEntries(raw)) {
      const fp = fingerprintKey(entry.apiKey);
      if (runtime.store.getUpstreamKeyByFingerprint(fp)) {
        skipped++;
        continue;
      }

      autoIndex++;
      runtime.store.addUpstreamKey({
        label: entry.label ?? `env-${autoIndex}`,
        apiKey: entry.apiKey,
        masterKey: runtime.masterKey,
      });
      added++;
    }
  }

  return { added, skipped };
}

export function openGatewayRuntime(options?: { dataDir?: string }): GatewayRuntime {
  const paths = resolveGatewayPaths({ dataDir: options?.dataDir });
  const masterKey = loadOrCreateMasterKey(paths.masterKeyPath);
  const store = openStore(paths.dbPath);
  const pool = new KeyPool(store, masterKey);

  function readLocalClientToken(): string | undefined {
    const envToken = process.env[CLIENT_TOKEN_ENV]?.trim();
    if (envToken) {
      const existingEnv = store.findClientKeyByToken(envToken);
      if (existingEnv && existingEnv.enabled) {
        return envToken;
      }
      return undefined;
    }

    try {
      const token = readFileSync(paths.localTokenPath, 'utf8').trim();
      if (!token) {
        return undefined;
      }
      const existing = store.findClientKeyByToken(token);
      if (existing && existing.enabled) {
        return token;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  function ensureLocalClientToken(): string {
    const envToken = process.env[CLIENT_TOKEN_ENV]?.trim();
    if (envToken) {
      const existingEnv = store.findClientKeyByToken(envToken);
      if (!existingEnv) {
        store.addClientKey({ label: 'env-client', token: envToken });
      }
      return envToken;
    }

    const existing = readLocalClientToken();
    if (existing) {
      return existing;
    }

    const created = store.addClientKey({ label: 'local-cli' });
    writePrivateFile(paths.localTokenPath, `${created.token}\u000a`);
    return created.token;
  }

  return {
    paths,
    masterKey,
    store,
    pool,
    ensureLocalClientToken,
    readLocalClientToken,
    close(): void {
      store.close();
    },
  };
}
