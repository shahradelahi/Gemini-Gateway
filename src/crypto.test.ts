import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  decryptSecret,
  encryptSecret,
  fingerprintKey,
  generateAdminToken,
  generateClientToken,
  loadOrCreateMasterKey,
  maskKey,
  MASTER_KEY_ENV,
  parseMasterKey,
  redactSecrets,
  timingSafeEqualStrings,
} from './crypto.js';

describe('crypto', () => {
  const tempDirs: string[] = [];
  const originalMasterKeyEnv = process.env[MASTER_KEY_ENV];

  afterEach(() => {
    if (originalMasterKeyEnv === undefined) {
      delete process.env[MASTER_KEY_ENV];
    } else {
      process.env[MASTER_KEY_ENV] = originalMasterKeyEnv;
    }

    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('encrypts and decrypts secrets with AES-256-GCM', () => {
    const masterKey = randomBytes(32);
    const plaintext = 'AIzaSyDummyUpstreamKeyForUnitTest123456';

    const encrypted = encryptSecret(plaintext, masterKey);
    expect(encrypted.startsWith('v1:')).toBe(true);
    expect(encrypted).not.toContain(plaintext);

    const decrypted = decryptSecret(encrypted, masterKey);
    expect(decrypted).toBe(plaintext);
  });

  it('rejects tampered ciphertext', () => {
    const masterKey = randomBytes(32);
    const encrypted = encryptSecret('AIzaSyDummySecret', masterKey);
    const parts = encrypted.split(':');
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:AAAA`;

    expect(() => decryptSecret(tampered, masterKey)).toThrow();
  });

  it('creates and reloads a 32-byte master key file with 0600 permissions', () => {
    delete process.env[MASTER_KEY_ENV];
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gw-crypto-'));
    tempDirs.push(dir);
    const masterKeyPath = path.join(dir, 'master.key');

    const created = loadOrCreateMasterKey(masterKeyPath);
    expect(created).toHaveLength(32);

    const fileContents = readFileSync(masterKeyPath, 'utf8').trim();
    expect(fileContents).toMatch(/^[0-9a-f]{64}$/);

    if (process.platform !== 'win32') {
      const mode = statSync(masterKeyPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    const reloaded = loadOrCreateMasterKey(masterKeyPath);
    expect(reloaded.equals(created)).toBe(true);
  });

  it('prefers GEMINI_GATEWAY_MASTER_KEY environment variable', () => {
    const hex = randomBytes(32).toString('hex');
    process.env[MASTER_KEY_ENV] = hex;

    const dir = mkdtempSync(path.join(os.tmpdir(), 'gw-crypto-env-'));
    tempDirs.push(dir);

    const loaded = loadOrCreateMasterKey(path.join(dir, 'nonexistent.key'));
    expect(loaded.toString('hex')).toBe(hex);
    expect(parseMasterKey('passphrase-example')).toHaveLength(32);
  });

  it('fingerprints, masks, and generates tokens safely', () => {
    const key = 'AIzaSyTestKeyExample987654321';
    expect(fingerprintKey(key)).toHaveLength(64);
    expect(maskKey(key)).toBe('AIza...4321');
    expect(maskKey('short')).toBe('****');

    const clientToken = generateClientToken();
    expect(clientToken.startsWith('gw_')).toBe(true);

    const adminToken = generateAdminToken();
    expect(adminToken.length).toBeGreaterThanOrEqual(32);
    expect(timingSafeEqualStrings(adminToken, adminToken)).toBe(true);
    expect(timingSafeEqualStrings(adminToken, `${adminToken}x`)).toBe(false);
  });

  it('redacts ?key= query params, AIza keys, and gw_ tokens from logs', () => {
    const input =
      'GET /v1beta/models?key=AIzaSySecretQueryParam12345&alt=sse failed with key AIzaSyAnotherKeyValue999999 and gw_clientTokenSecret123456';
    const redacted = redactSecrets(input);

    expect(redacted).not.toContain('AIzaSySecretQueryParam12345');
    expect(redacted).not.toContain('AIzaSyAnotherKeyValue999999');
    expect(redacted).not.toContain('gw_clientTokenSecret123456');
    expect(redacted).toContain('?key=[REDACTED]&alt=sse');
  });
});
