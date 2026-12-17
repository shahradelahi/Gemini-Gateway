import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { fingerprintKey } from './crypto.js';
import { GatewayStore, openStore } from './store.js';

describe('store', () => {
  const stores: GatewayStore[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const store of stores.splice(0)) {
      store.close();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createMemoryStore(): GatewayStore {
    const store = openStore(':memory:');
    stores.push(store);
    return store;
  }

  it('stores encrypted upstream keys and decrypts them cleanly', () => {
    const store = createMemoryStore();
    const masterKey = randomBytes(32);

    const added = store.addUpstreamKey({
      label: 'free-key-1',
      project: 'gcp-proj-a',
      tier: 1,
      apiKey: 'AIzaSyTestUpstreamKeyOne123456',
      masterKey,
    });

    expect(added.label).toBe('free-key-1');
    expect(added.project).toBe('gcp-proj-a');
    expect(added.tier).toBe(1);
    expect(added.keyPreview).toBe('AIza...3456');
    expect(added.enabled).toBe(true);
    expect(added.invalidReason).toBeNull();

    const listed = store.listUpstreamKeys();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(added.id);

    const byFp = store.getUpstreamKeyByFingerprint(
      fingerprintKey('AIzaSyTestUpstreamKeyOne123456')
    );
    expect(byFp?.id).toBe(added.id);

    const decrypted = store.decryptUpstreamKey(added.id, masterKey);
    expect(decrypted).toBe('AIzaSyTestUpstreamKeyOne123456');

    expect(store.setUpstreamKeyEnabled(added.id, false)).toBe(true);
    expect(store.getUpstreamKeyById(added.id)?.enabled).toBe(false);

    expect(store.setUpstreamKeyInvalidReason(added.id, 'API_KEY_INVALID')).toBe(true);
    expect(store.getUpstreamKeyById(added.id)?.invalidReason).toBe('API_KEY_INVALID');

    expect(store.removeUpstreamKey(added.id)).toBe(true);
    expect(store.listUpstreamKeys()).toHaveLength(0);
  });

  it('rejects duplicate upstream keys by fingerprint', () => {
    const store = createMemoryStore();
    const masterKey = randomBytes(32);

    store.addUpstreamKey({
      label: 'k1',
      apiKey: 'AIzaSyDuplicateKeyExample12345',
      masterKey,
    });

    expect(() =>
      store.addUpstreamKey({
        label: 'k2',
        apiKey: 'AIzaSyDuplicateKeyExample12345',
        masterKey,
      })
    ).toThrow();
  });

  it('manages client keys by hashed token', () => {
    const store = createMemoryStore();

    const { record, token } = store.addClientKey({ label: 'gemini-cli' });
    expect(token.startsWith('gw_')).toBe(true);
    expect(record.label).toBe('gemini-cli');
    expect(record.enabled).toBe(true);

    const matched = store.findClientKeyByToken(token);
    expect(matched?.id).toBe(record.id);
    expect(store.findClientKeyByToken('gw_unknown')).toBeUndefined();

    expect(store.setClientKeyEnabled(record.id, false)).toBe(true);
    expect(store.findClientKeyByToken(token)?.enabled).toBe(false);
    expect(store.listClientKeys()).toHaveLength(1);
    expect(store.removeClientKey(record.id)).toBe(true);
    expect(store.listClientKeys()).toHaveLength(0);
  });

  it('tracks model-scoped cooldowns and cascades on key deletion', () => {
    const store = createMemoryStore();
    const masterKey = randomBytes(32);
    const key = store.addUpstreamKey({
      label: 'k1',
      apiKey: 'AIzaSyCooldownKey1234567890',
      masterKey,
    });

    const now = 1_000_000;
    store.setCooldown(key.id, 'gemini-2.5-pro', now + 15_000, '429 RESOURCE_EXHAUSTED');
    store.setCooldown(key.id, 'gemini-2.5-flash', now + 5_000, '503 UNAVAILABLE');

    expect(store.getActiveCooldowns(now)).toHaveLength(2);
    expect(store.getActiveCooldowns(now + 6_000)).toHaveLength(1);
    expect(store.pruneExpiredCooldowns(now + 6_000)).toBe(1);

    store.clearCooldown(key.id, 'gemini-2.5-pro');
    expect(store.getActiveCooldowns(now)).toHaveLength(0);
  });

  it('tracks and prunes resource affinity mappings', () => {
    const store = createMemoryStore();
    const masterKey = randomBytes(32);
    const key = store.addUpstreamKey({
      label: 'k1',
      apiKey: 'AIzaSyAffinityKey1234567890',
      masterKey,
    });

    const now = 2_000_000;
    store.setResourceAffinity('cachedContents/abc123', key.id, now + 60_000);
    expect(store.getResourceAffinity('cachedContents/abc123', now)?.keyId).toBe(key.id);
    expect(store.getResourceAffinity('cachedContents/abc123', now + 60_001)).toBeUndefined();
    expect(store.pruneExpiredAffinity(now + 60_001)).toBe(1);
  });

  it('records and aggregates usage events across models and keys', () => {
    const store = createMemoryStore();
    const masterKey = randomBytes(32);
    const key1 = store.addUpstreamKey({
      label: 'free-1',
      apiKey: 'AIzaSyUsageKeyOne1234567890',
      masterKey,
    });
    const key2 = store.addUpstreamKey({
      label: 'paid-1',
      tier: 2,
      apiKey: 'AIzaSyUsageKeyTwo1234567890',
      masterKey,
    });

    store.recordUsageEvent({
      ts: 1_000,
      upstreamKeyId: key1.id,
      model: 'gemini-2.5-flash',
      endpoint: ':generateContent',
      statusCode: 200,
      promptTokens: 100,
      candidatesTokens: 50,
      thoughtsTokens: 10,
      cachedTokens: 20,
      latencyMs: 320,
      retried: false,
    });

    store.recordUsageEvent({
      ts: 2_000,
      upstreamKeyId: key2.id,
      model: 'gemini-2.5-pro',
      endpoint: ':streamGenerateContent',
      statusCode: 200,
      promptTokens: 500,
      candidatesTokens: 200,
      thoughtsTokens: 80,
      cachedTokens: 0,
      latencyMs: 910,
      retried: true,
    });

    const summary = store.getUsageSummary({ sinceMs: 0 });
    expect(summary.totalRequests).toBe(2);
    expect(summary.promptTokens).toBe(600);
    expect(summary.candidatesTokens).toBe(250);
    expect(summary.thoughtsTokens).toBe(90);
    expect(summary.cachedTokens).toBe(20);
    expect(summary.retriedRequests).toBe(1);
    expect(summary.byModel).toHaveLength(2);
    expect(summary.byKey).toHaveLength(2);

    const filtered = store.getUsageSummary({ sinceMs: 1_500 });
    expect(filtered.totalRequests).toBe(1);
    expect(filtered.byModel[0]?.model).toBe('gemini-2.5-pro');

    const recent = store.listRecentUsage(10);
    expect(recent).toHaveLength(2);
    expect(recent[0]?.model).toBe('gemini-2.5-pro');
    expect(recent[0]?.retried).toBe(true);
  });

  it('persists sqlite database file on disk with WAL mode', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gw-store-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'gateway.db');
    const masterKey = randomBytes(32);

    const store1 = openStore(dbPath);
    const created = store1.addUpstreamKey({
      label: 'disk-key',
      apiKey: 'AIzaSyDiskKey1234567890123',
      masterKey,
    });
    store1.close();

    const store2 = openStore(dbPath);
    stores.push(store2);
    expect(store2.getUpstreamKeyById(created.id)?.label).toBe('disk-key');
  });
});
