import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

import {
  AffinityKeyUnavailableError,
  extractAffinityResource,
  KeyPool,
  NoAvailableKeysError,
} from './pool.js';
import { GatewayStore, openStore } from './store.js';

describe('pool', () => {
  const stores: GatewayStore[] = [];

  afterEach(() => {
    for (const store of stores.splice(0)) {
      store.close();
    }
  });

  function setup(): { store: GatewayStore; pool: KeyPool; masterKey: Buffer } {
    const store = openStore(':memory:');
    stores.push(store);
    const masterKey = randomBytes(32);
    const pool = new KeyPool(store, masterKey);
    return { store, pool, masterKey };
  }

  it('spreads requests across distinct projects before reusing a project in the same tier', () => {
    const { store, pool, masterKey } = setup();
    store.addUpstreamKey({
      label: 'a1',
      project: 'proj-a',
      tier: 1,
      apiKey: 'AIzaSyProjAKeyOne1234567890',
      masterKey,
    });
    store.addUpstreamKey({
      label: 'a2',
      project: 'proj-a',
      tier: 1,
      apiKey: 'AIzaSyProjAKeyTwo1234567890',
      masterKey,
    });
    store.addUpstreamKey({
      label: 'b1',
      project: 'proj-b',
      tier: 1,
      apiKey: 'AIzaSyProjBKeyOne1234567890',
      masterKey,
    });

    const first = pool.selectKey({ model: 'gemini-2.5-flash' });
    const second = pool.selectKey({ model: 'gemini-2.5-flash' });
    const third = pool.selectKey({ model: 'gemini-2.5-flash' });

    expect(first.record.project).toBe('proj-a');
    expect(second.record.project).toBe('proj-b');
    expect(third.record.project).toBe('proj-a');
    expect(third.record.label).toBe('a2');
  });

  it('prefers lower tier keys and spills over only when lower tier is cooled down', () => {
    const { store, pool, masterKey } = setup();
    const freeKey = store.addUpstreamKey({
      label: 'free',
      tier: 1,
      apiKey: 'AIzaSyFreeTierKey1234567890',
      masterKey,
    });
    const paidKey = store.addUpstreamKey({
      label: 'paid',
      tier: 2,
      apiKey: 'AIzaSyPaidTierKey1234567890',
      masterKey,
    });

    const now = 1_000_000;
    expect(pool.selectKey({ model: 'gemini-2.5-pro', now }).record.id).toBe(freeKey.id);

    pool.reportFailure({
      keyId: freeKey.id,
      model: 'gemini-2.5-pro',
      statusCode: 429,
      bodyText: JSON.stringify({
        error: {
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.RetryInfo',
              retryDelay: '12s',
            },
          ],
        },
      }),
      now,
    });

    expect(pool.selectKey({ model: 'gemini-2.5-pro', now: now + 1_000 }).record.id).toBe(
      paidKey.id
    );
    // Cooldown is scoped to gemini-2.5-pro; flash still uses freeKey
    expect(pool.selectKey({ model: 'gemini-2.5-flash', now: now + 1_000 }).record.id).toBe(
      freeKey.id
    );
    // After 12s, freeKey recovers for gemini-2.5-pro
    expect(pool.selectKey({ model: 'gemini-2.5-pro', now: now + 13_000 }).record.id).toBe(
      freeKey.id
    );
  });

  it('applies extended cooldown on daily quota exhaustion and quarantines invalid keys', () => {
    const { store, pool, masterKey } = setup();
    const k1 = store.addUpstreamKey({
      label: 'k1',
      apiKey: 'AIzaSyDailyQuotaKey123456789',
      masterKey,
    });
    const k2 = store.addUpstreamKey({
      label: 'k2',
      apiKey: 'AIzaSyInvalidKey123456789012',
      masterKey,
    });

    const now = 5_000_000;
    pool.reportFailure({
      keyId: k1.id,
      model: 'gemini-2.5-flash',
      statusCode: 429,
      bodyText: JSON.stringify({
        error: {
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.RetryInfo',
              retryDelay: '1s',
            },
            {
              '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
              violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel' }],
            },
          ],
        },
      }),
      now,
    });

    const cooldowns = store.getActiveCooldowns(now + 60_000);
    expect(cooldowns).toHaveLength(1);
    expect(cooldowns[0]?.reason).toBe('429 DAILY_QUOTA_EXHAUSTED');

    pool.reportFailure({
      keyId: k2.id,
      model: 'gemini-2.5-flash',
      statusCode: 400,
      now,
    });
    expect(store.getUpstreamKeyById(k2.id)?.invalidReason).toBeNull();

    pool.reportFailure({
      keyId: k2.id,
      model: 'gemini-2.5-flash',
      statusCode: 400,
      bodyText: JSON.stringify({
        error: {
          code: 400,
          message: 'API key not valid. Please pass a valid API key.',
          status: 'INVALID_ARGUMENT',
          details: [
            { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' },
          ],
        },
      }),
      now,
    });
    expect(store.getUpstreamKeyById(k2.id)?.invalidReason).toContain('HTTP 400');

    expect(() => pool.selectKey({ model: 'gemini-2.5-flash', now })).toThrow(NoAvailableKeysError);
  });

  it('throws NoAvailableKeysError when a pinned affinity key is in cooldown', () => {
    const { store, pool, masterKey } = setup();
    const k1 = store.addUpstreamKey({
      label: 'k1',
      apiKey: 'AIzaSyPinnedCooldownOne123456',
      masterKey,
    });
    store.addUpstreamKey({
      label: 'k2',
      apiKey: 'AIzaSyPinnedCooldownTwo123456',
      masterKey,
    });

    const now = 2_000_000;
    pool.captureAffinityFromResponse(
      k1.id,
      '/v1beta/cachedContents',
      { name: 'cachedContents/cache42' },
      now
    );

    pool.reportFailure({
      keyId: k1.id,
      model: 'gemini-2.5-flash',
      statusCode: 429,
      headers: { 'retry-after': '18' },
      now,
    });

    expect(() =>
      pool.selectKey({
        model: 'gemini-2.5-flash',
        affinityResource: 'cachedContents/cache42',
        now: now + 1_000,
      })
    ).toThrow(NoAvailableKeysError);
  });

  it('extracts and enforces resource affinity pinning', () => {
    const { store, pool, masterKey } = setup();
    const k1 = store.addUpstreamKey({
      label: 'k1',
      apiKey: 'AIzaSyAffinityOne1234567890',
      masterKey,
    });
    store.addUpstreamKey({
      label: 'k2',
      apiKey: 'AIzaSyAffinityTwo1234567890',
      masterKey,
    });

    expect(extractAffinityResource('/v1beta/files/abc123')).toBe('files/abc123');
    expect(
      extractAffinityResource('/v1beta/models/gemini-2.5-flash:generateContent', {
        cachedContent: 'cachedContents/cache99',
      })
    ).toBe('cachedContents/cache99');
    expect(
      extractAffinityResource('/v1beta/models/gemini-2.5-flash:generateContent', {
        contents: [
          {
            parts: [
              {
                fileData: {
                  fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/xyz789',
                },
              },
            ],
          },
        ],
      })
    ).toBe('files/xyz789');

    const now = 1_000_000;
    const saved = pool.captureAffinityFromResponse(
      k1.id,
      '/v1beta/cachedContents',
      { name: 'cachedContents/cache99' },
      now
    );
    expect(saved).toBe('cachedContents/cache99');

    // Even multiple selects must stick to k1
    for (let i = 0; i < 3; i++) {
      expect(
        pool.selectKey({
          model: 'gemini-2.5-flash',
          affinityResource: 'cachedContents/cache99',
          now,
        }).record.id
      ).toBe(k1.id);
    }

    store.setUpstreamKeyEnabled(k1.id, false);
    expect(() =>
      pool.selectKey({
        model: 'gemini-2.5-flash',
        affinityResource: 'cachedContents/cache99',
        now,
      })
    ).toThrow(AffinityKeyUnavailableError);
  });

  it('marks models high-demand on 503 without putting the API key into cooldown', () => {
    const store = openStore(':memory:');
    stores.push(store);
    const masterKey = randomBytes(32);
    const pool = new KeyPool(store, masterKey, { highDemandWindowMs: 10_000 });

    const k1 = store.addUpstreamKey({
      label: 'k1',
      apiKey: 'AIzaSyHighDemandPoolKey12345',
      masterKey,
    });

    const now = 1_000_000;
    pool.reportFailure({
      keyId: k1.id,
      model: 'gemini-3.8-flash',
      statusCode: 503,
      bodyText: JSON.stringify({ error: { code: 503, message: 'high demand' } }),
      now,
    });

    expect(store.getActiveCooldowns(now)).toHaveLength(0);
    expect(pool.isModelHighDemand('gemini-3.8-flash', now + 5_000)).toBe(true);
    expect(pool.getHighDemandModels(now + 5_000)).toEqual([
      { model: 'gemini-3.8-flash', until: now + 10_000 },
    ]);
    expect(pool.selectKey({ model: 'gemini-3.8-flash', now: now + 1 }).record.id).toBe(k1.id);
    expect(pool.isModelHighDemand('gemini-3.8-flash', now + 10_001)).toBe(false);
    expect(pool.getHighDemandModels(now + 10_001)).toEqual([]);
  });
});
