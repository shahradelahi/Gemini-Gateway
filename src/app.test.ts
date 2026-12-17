import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { createGatewayApp, type GatewayApp } from './app.js';
import { KeyPool } from './pool.js';
import { GatewayStore, openStore } from './store.js';

interface RecordedUpstreamRequest {
  method: string;
  url: string;
  apiKey: string | undefined;
  queryKey: string | null;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface MockUpstream {
  url: string;
  requests: RecordedUpstreamRequest[];
  close(): Promise<void>;
}

async function startMockUpstream(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    recorded: RecordedUpstreamRequest
  ) => Promise<void> | void
): Promise<MockUpstream> {
  const requests: RecordedUpstreamRequest[] = [];

  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const headerVal = req.headers['x-goog-api-key'];
      const apiKey = typeof headerVal === 'string' ? headerVal : undefined;

      const recorded: RecordedUpstreamRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        apiKey,
        queryKey: url.searchParams.get('key'),
        headers: req.headers,
        body,
      };
      requests.push(recorded);
      await handler(req, res, recorded);
    })();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  if (!addr || typeof addr !== 'object') {
    throw new Error('Failed to bind mock upstream');
  }

  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('app', () => {
  const apps: GatewayApp[] = [];
  const upstreams: MockUpstream[] = [];
  const stores: GatewayStore[] = [];

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      await app.close();
    }
    for (const upstream of upstreams.splice(0)) {
      await upstream.close();
    }
    for (const store of stores.splice(0)) {
      store.close();
    }
  });

  function createHarness(upstreamUrl: string, allowUnauthenticatedLocalhost = false) {
    const store = openStore(':memory:');
    stores.push(store);
    const masterKey = randomBytes(32);
    const pool = new KeyPool(store, masterKey);
    const adminToken = 'test-admin-token-123456';

    const app = createGatewayApp({
      host: '127.0.0.1',
      port: 0,
      upstreamBaseUrl: upstreamUrl,
      store,
      pool,
      masterKey,
      adminToken,
      allowUnauthenticatedLocalhost,
      drainTimeoutMs: 2_000,
    });
    apps.push(app);

    return { store, masterKey, pool, adminToken, app };
  }

  it('serves /healthz, /readyz, and authenticated /_admin/v1 endpoints', async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    upstreams.push(upstream);

    const { store, masterKey, adminToken, app } = createHarness(upstream.url);
    const { url } = await app.listen();

    const health = await fetch(`${url}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true });

    const readyBefore = await fetch(`${url}/readyz`);
    expect(readyBefore.status).toBe(503);

    const unauthAdmin = await fetch(`${url}/_admin/v1/status`);
    expect(unauthAdmin.status).toBe(401);

    store.addUpstreamKey({
      label: 'primary',
      apiKey: 'AIzaSyAdminTestKey1234567890',
      masterKey,
    });

    const readyAfter = await fetch(`${url}/readyz`);
    expect(readyAfter.status).toBe(200);

    const adminStatus = await fetch(`${url}/_admin/v1/status`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminStatus.status).toBe(200);
    expect(await adminStatus.json()).toMatchObject({
      ok: true,
      upstreamKeys: 1,
      enabledUpstreamKeys: 1,
    });
  });

  it('strips ?key= and client x-goog-api-key and injects pooled upstream key', async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'ok' }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
        })
      );
    });
    upstreams.push(upstream);

    const { store, masterKey, app } = createHarness(upstream.url);
    store.addUpstreamKey({
      label: 'u1',
      apiKey: 'AIzaSyRealUpstreamSecret12345',
      masterKey,
    });
    const client = store.addClientKey({ label: 'cli' });

    const { url } = await app.listen();

    const rejected = await fetch(`${url}/v1beta/models/gemini-2.5-flash:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [] }),
    });
    expect(rejected.status).toBe(401);

    const res = await fetch(
      `${url}/v1beta/models/gemini-2.5-flash:generateContent?key=${client.token}&alt=json`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': client.token,
        },
        body: JSON.stringify({ contents: [] }),
      }
    );

    expect(res.status).toBe(200);
    expect(upstream.requests).toHaveLength(1);
    const req = upstream.requests[0]!;
    expect(req.queryKey).toBeNull();
    expect(req.url).toBe('/v1beta/models/gemini-2.5-flash:generateContent?alt=json');
    expect(req.apiKey).toBe('AIzaSyRealUpstreamSecret12345');

    const usage = store.getUsageSummary();
    expect(usage.totalRequests).toBe(1);
    expect(usage.promptTokens).toBe(10);
    expect(usage.candidatesTokens).toBe(5);
  });

  it('strips forwarding, CDN, and cookie headers before forwarding upstream', async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreams.push(upstream);

    const { store, masterKey, app } = createHarness(upstream.url, true);
    store.addUpstreamKey({
      label: 'u1',
      apiKey: 'AIzaSyHeaderStripTestKey1234',
      masterKey,
    });

    const { url } = await app.listen();
    const res = await fetch(`${url}/v1beta/models/gemini-2.5-flash:generateContent`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-client': 'gemini-cli/1.0',
        authorization: 'Bearer secret-client-auth',
        cookie: 'session=abc',
        forwarded: 'for=203.0.113.10;proto=https',
        via: '1.1 caddy',
        'x-forwarded-for': '203.0.113.10',
        'x-forwarded-host': 'gateway.example.com',
        'x-forwarded-port': '443',
        'x-forwarded-proto': 'https',
        'x-real-ip': '203.0.113.10',
        'cf-connecting-ip': '203.0.113.10',
        'true-client-ip': '203.0.113.10',
        'cdn-loop': 'cloudflare',
        'ar-real-ip': '203.0.113.10',
      },
      body: JSON.stringify({ contents: [] }),
    });

    expect(res.status).toBe(200);
    expect(upstream.requests).toHaveLength(1);
    const forwardedHeaders = upstream.requests[0]!.headers;
    expect(forwardedHeaders['x-goog-api-client']).toBe('gemini-cli/1.0');
    expect(forwardedHeaders['x-goog-api-key']).toBe('AIzaSyHeaderStripTestKey1234');
    for (const stripped of [
      'authorization',
      'cookie',
      'forwarded',
      'via',
      'x-forwarded-for',
      'x-forwarded-host',
      'x-forwarded-port',
      'x-forwarded-proto',
      'x-real-ip',
      'cf-connecting-ip',
      'true-client-ip',
      'cdn-loop',
      'ar-real-ip',
    ]) {
      expect(forwardedHeaders[stripped]).toBeUndefined();
    }
  });

  it('fails over pre-first-byte on 429 and respects tier spillover', async () => {
    const upstream = await startMockUpstream((_req, res, recorded) => {
      if (recorded.apiKey === 'AIzaSyFreeTierKeyOne12345678') {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 429,
              message: 'Rate limit exceeded',
              details: [
                {
                  '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                  retryDelay: '30s',
                },
              ],
            },
          })
        );
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreams.push(upstream);

    const { store, masterKey, app } = createHarness(upstream.url, true);
    store.addUpstreamKey({
      label: 'free',
      tier: 1,
      apiKey: 'AIzaSyFreeTierKeyOne12345678',
      masterKey,
    });
    store.addUpstreamKey({
      label: 'paid',
      tier: 2,
      apiKey: 'AIzaSyPaidTierKeyTwo12345678',
      masterKey,
    });

    const { url } = await app.listen();

    const first = await fetch(`${url}/v1beta/models/gemini-2.5-pro:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(first.status).toBe(200);
    expect(upstream.requests).toHaveLength(2);
    expect(upstream.requests[0]?.apiKey).toBe('AIzaSyFreeTierKeyOne12345678');
    expect(upstream.requests[1]?.apiKey).toBe('AIzaSyPaidTierKeyTwo12345678');

    // Second request goes straight to paid because free is in cooldown for pro
    const second = await fetch(`${url}/v1beta/models/gemini-2.5-pro:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(second.status).toBe(200);
    expect(upstream.requests).toHaveLength(3);
    expect(upstream.requests[2]?.apiKey).toBe('AIzaSyPaidTierKeyTwo12345678');

    const usage = store.listRecentUsage(10);
    expect(usage.some((u) => u.retried)).toBe(true);
    expect(usage.some((u) => u.intermediate && u.statusCode === 429)).toBe(true);

    const summary = store.getUsageSummary();
    expect(summary.totalRequests).toBe(2);
    const freeSummary = summary.byKey.find((k) => k.label === 'free');
    expect(freeSummary?.rateLimited).toBe(1);
    expect(freeSummary?.errors).toBe(1);
  });

  it('fails over and quarantines on HTTP 400 API_KEY_INVALID but passes through normal 400 errors', async () => {
    const upstream = await startMockUpstream((_req, res, recorded) => {
      if (recorded.apiKey === 'AIzaSyBadHttp400Key12345678') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 400,
              message: 'API key not valid. Please pass a valid API key.',
              status: 'INVALID_ARGUMENT',
              details: [
                {
                  '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                  reason: 'API_KEY_INVALID',
                },
              ],
            },
          })
        );
        return;
      }

      if (recorded.body.includes('bad_schema')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 400,
              message: 'Invalid contents schema',
              status: 'INVALID_ARGUMENT',
            },
          })
        );
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreams.push(upstream);

    const { store, masterKey, app } = createHarness(upstream.url, true);
    const badKey = store.addUpstreamKey({
      label: 'bad-key',
      tier: 1,
      apiKey: 'AIzaSyBadHttp400Key12345678',
      masterKey,
    });
    store.addUpstreamKey({
      label: 'good-key',
      tier: 2,
      apiKey: 'AIzaSyGoodFallbackKey1234567',
      masterKey,
    });

    const { url } = await app.listen();

    const okRes = await fetch(`${url}/v1beta/models/gemini-2.5-flash:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(okRes.status).toBe(200);
    expect(upstream.requests).toHaveLength(2);
    expect(store.getUpstreamKeyById(badKey.id)?.invalidReason).toContain('HTTP 400');

    const schemaErr = await fetch(`${url}/v1beta/models/gemini-2.5-flash:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bad_schema: true }),
    });
    expect(schemaErr.status).toBe(400);
    expect(upstream.requests).toHaveLength(3);
  });

  it('returns 429 rather than 409 when a pinned affinity key is rate-limited', async () => {
    let callCount = 0;
    const upstream = await startMockUpstream((req, res) => {
      if (req.url === '/v1beta/cachedContents') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: 'cachedContents/pin429' }));
        return;
      }
      callCount++;
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '15' });
      res.end(JSON.stringify({ error: { code: 429, message: 'Too many requests' } }));
    });
    upstreams.push(upstream);

    const { store, masterKey, app } = createHarness(upstream.url, true);
    store.addUpstreamKey({
      label: 'k1',
      apiKey: 'AIzaSyAffinity429KeyOne12345',
      masterKey,
    });
    store.addUpstreamKey({
      label: 'k2',
      apiKey: 'AIzaSyAffinity429KeyTwo12345',
      masterKey,
    });

    const { url } = await app.listen();

    await fetch(`${url}/v1beta/cachedContents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    const first429 = await fetch(`${url}/v1beta/models/gemini-2.5-flash:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cachedContent: 'cachedContents/pin429' }),
    });
    expect(first429.status).toBe(429);
    expect(callCount).toBe(1);

    const second429 = await fetch(`${url}/v1beta/models/gemini-2.5-flash:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cachedContent: 'cachedContents/pin429' }),
    });
    expect(second429.status).toBe(429);
    expect(second429.headers.get('retry-after')).toBeTruthy();
  });

  it('allows active SSE streams longer than requestTimeoutMs without listener leaks', async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      let count = 0;
      const timer = setInterval(() => {
        count++;
        res.write(`data: {"chunk":${count}}\u000a\u000a`);
        if (count >= 4) {
          clearInterval(timer);
          res.end();
        }
      }, 35);
    });
    upstreams.push(upstream);

    const store = openStore(':memory:');
    stores.push(store);
    const masterKey = randomBytes(32);
    const pool = new KeyPool(store, masterKey);
    store.addUpstreamKey({
      label: 'long-sse',
      apiKey: 'AIzaSyLongSseStreamKey123456',
      masterKey,
    });

    // requestTimeoutMs (80ms) is shorter than total stream duration (~140ms),
    // while streamIdleTimeoutMs (250ms) exceeds the 35ms inter-chunk interval.
    const app = createGatewayApp({
      host: '127.0.0.1',
      port: 0,
      upstreamBaseUrl: upstream.url,
      store,
      pool,
      masterKey,
      adminToken: 'test-admin-token-123456',
      allowUnauthenticatedLocalhost: true,
      requestTimeoutMs: 80,
      streamIdleTimeoutMs: 250,
    });
    apps.push(app);

    const { url } = await app.listen();
    const res = await fetch(`${url}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"chunk":4');
  });

  it('streams SSE responses through usage tap and records tokens', async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write('data: {"candidates":[{"content":{"parts":[{"text":"part1"}]}}]}\u000a\u000a');
      setTimeout(() => {
        res.write(
          'data: {"candidates":[{"content":{"parts":[{"text":"part2"}]}}],"usageMetadata":{"promptTokenCount":250,"candidatesTokenCount":60,"thoughtsTokenCount":40,"cachedContentTokenCount":10}}\u000a\u000a'
        );
        res.end();
      }, 25);
    });
    upstreams.push(upstream);

    const { store, masterKey, app } = createHarness(upstream.url, true);
    store.addUpstreamKey({
      label: 'sse-key',
      apiKey: 'AIzaSySseStreamKey1234567890',
      masterKey,
    });
    const { url } = await app.listen();

    const res = await fetch(`${url}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const bodyText = await res.text();
    expect(bodyText).toContain('part1');
    expect(bodyText).toContain('part2');

    // Wait briefly for stream usage event flush
    await new Promise((r) => setTimeout(r, 20));
    const summary = store.getUsageSummary();
    expect(summary.totalRequests).toBe(1);
    expect(summary.promptTokens).toBe(250);
    expect(summary.candidatesTokens).toBe(60);
    expect(summary.thoughtsTokens).toBe(40);
    expect(summary.cachedTokens).toBe(10);
  });

  it('pins cachedContent follow-up requests to the creating key', async () => {
    const upstream = await startMockUpstream((req, res) => {
      if (req.url === '/v1beta/cachedContents') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: 'cachedContents/cache123' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreams.push(upstream);

    const { store, masterKey, app } = createHarness(upstream.url, true);
    store.addUpstreamKey({
      label: 'k1',
      project: 'p1',
      apiKey: 'AIzaSyCacheCreatorKey1234567',
      masterKey,
    });
    store.addUpstreamKey({
      label: 'k2',
      project: 'p2',
      apiKey: 'AIzaSyOtherProjectKey1234567',
      masterKey,
    });

    const { url } = await app.listen();

    const createRes = await fetch(`${url}/v1beta/cachedContents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'models/gemini-2.5-flash' }),
    });
    expect(createRes.status).toBe(200);
    const creatorKey = upstream.requests[0]?.apiKey;
    expect(creatorKey).toBe('AIzaSyCacheCreatorKey1234567');

    // Follow-up requests referencing cachedContents/cache123 must always hit creatorKey
    for (let i = 0; i < 3; i++) {
      const genRes = await fetch(`${url}/v1beta/models/gemini-2.5-flash:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cachedContent: 'cachedContents/cache123' }),
      });
      expect(genRes.status).toBe(200);
      expect(upstream.requests[i + 1]?.apiKey).toBe(creatorKey);
    }
  });

  it('rejects WebSocket upgrades with 501 and drains active streams on close()', async () => {
    let releaseStream: (() => void) | undefined;

    let markStreamStarted!: () => void;
    const streamActive = new Promise<void>((resolve) => {
      markStreamStarted = resolve;
    });

    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"ok":1}\u000a\u000a');
      markStreamStarted();
      releaseStream = () => {
        res.write('data: {"done":true}\u000a\u000a');
        res.end();
      };
    });
    upstreams.push(upstream);

    const { store, masterKey, app } = createHarness(upstream.url, true);
    store.addUpstreamKey({
      label: 'drain-key',
      apiKey: 'AIzaSyDrainTestKey1234567890',
      masterKey,
    });
    const { port, url } = await app.listen();

    // Test WebSocket upgrade rejection
    const upgradeResponse = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          [
            'GET /ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent HTTP/1.1',
            `Host: 127.0.0.1:${port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version: 13',
            '',
            '',
          ].join('\u000d\u000a')
        );
      });
      const chunks: Buffer[] = [];
      socket.on('data', (d) => {
        chunks.push(typeof d === 'string' ? Buffer.from(d) : d);
      });
      socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      socket.on('error', reject);
    });
    expect(upgradeResponse).toContain('HTTP/1.1 501 Not Implemented');

    // Test graceful drain on active SSE stream
    const responsePromise = fetch(
      `${url}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse`,
      { method: 'POST', body: '{}' }
    ).then((r) => r.text());

    await streamActive;
    let closed = false;
    const closePromise = app.close().then(() => {
      closed = true;
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(closed).toBe(false);

    releaseStream?.();
    const streamedText = await responsePromise;
    await closePromise;
    expect(closed).toBe(true);
    expect(streamedText).toContain('{"done":true}');
  });

  it('retries 503 high-demand on a single-key pool with backoff and lowest thinking', async () => {
    let attemptNum = 0;
    const upstream = await startMockUpstream((_req, res) => {
      attemptNum++;
      if (attemptNum === 1) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 503,
              message:
                'This model is currently experiencing high demand. Spikes in demand are usually temporary.',
              status: 'UNAVAILABLE',
            },
          })
        );
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreams.push(upstream);

    const store = openStore(':memory:');
    stores.push(store);
    const masterKey = randomBytes(32);
    const pool = new KeyPool(store, masterKey);
    const adminToken = 'test-admin-token-123456';
    const sleepCalls: number[] = [];

    const app = createGatewayApp({
      host: '127.0.0.1',
      port: 0,
      upstreamBaseUrl: upstream.url,
      store,
      pool,
      masterKey,
      adminToken,
      allowUnauthenticatedLocalhost: true,
      retryBackoffBaseMs: 10,
      retryBackoffMaxMs: 50,
      sleepImpl: async (ms) => {
        sleepCalls.push(ms);
      },
    });
    apps.push(app);

    store.addUpstreamKey({
      label: 'solo-key',
      tier: 1,
      apiKey: 'AIzaSySoloHighDemandKey12345',
      masterKey,
    });

    const { url } = await app.listen();

    // 1. Initial request hits 503, backs off, and retries with lowest thinking ('LOW' for 3.8-flash)
    const first = await fetch(`${url}/v1beta/models/gemini-3.8-flash:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }] }),
    });
    expect(first.status).toBe(200);
    expect(sleepCalls).toHaveLength(1);
    expect(upstream.requests).toHaveLength(2);
    expect(JSON.parse(upstream.requests[0]!.body)).toEqual({
      contents: [{ parts: [{ text: 'hi' }] }],
    });
    expect(JSON.parse(upstream.requests[1]!.body)).toEqual({
      contents: [{ parts: [{ text: 'hi' }] }],
      generationConfig: {
        thinkingConfig: {
          thinkingLevel: 'LOW',
        },
      },
    });

    // Admin status exposes active high-demand model
    const adminStatus = await fetch(`${url}/_admin/v1/status`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminStatus.status).toBe(200);
    const statusJson = (await adminStatus.json()) as {
      cooldowns: number;
      highDemandModels: Array<{ model: string; until: number }>;
    };
    expect(statusJson.cooldowns).toBe(0);
    expect(statusJson.highDemandModels.map((m) => m.model)).toContain('gemini-3.8-flash');

    // 2. Subsequent request during high-demand window immediately includes thinkingLevel: 'LOW'
    const second = await fetch(`${url}/v1beta/models/gemini-3.8-flash:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'next' }] }] }),
    });
    expect(second.status).toBe(200);
    expect(upstream.requests).toHaveLength(3);
    expect(JSON.parse(upstream.requests[2]!.body)).toEqual({
      contents: [{ parts: [{ text: 'next' }] }],
      generationConfig: {
        thinkingConfig: {
          thinkingLevel: 'LOW',
        },
      },
    });

    // 3. Explicit client thinkingConfig is preserved verbatim
    const explicit = await fetch(`${url}/v1beta/models/gemini-3.8-flash:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: 'deep' }] }],
        generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH' } },
      }),
    });
    expect(explicit.status).toBe(200);
    expect(upstream.requests).toHaveLength(4);
    expect(JSON.parse(upstream.requests[3]!.body)).toEqual({
      contents: [{ parts: [{ text: 'deep' }] }],
      generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH' } },
    });
  });

  it('maps gemini-3-flash to MINIMAL, gemini-2.5-pro to 128, and self-heals on 400 thinking errors', async () => {
    const upstream = await startMockUpstream((_req, res, recorded) => {
      if (recorded.url.includes('gemini-2.5-pro') && recorded.body.includes('thinkingBudget')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 400,
              message: 'Invalid thinking_budget override for this model',
              status: 'INVALID_ARGUMENT',
            },
          })
        );
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstreams.push(upstream);

    const store = openStore(':memory:');
    stores.push(store);
    const masterKey = randomBytes(32);
    const pool = new KeyPool(store, masterKey);
    const app = createGatewayApp({
      host: '127.0.0.1',
      port: 0,
      upstreamBaseUrl: upstream.url,
      store,
      pool,
      masterKey,
      adminToken: 'test-admin-token-123456',
      allowUnauthenticatedLocalhost: true,
      highDemandThinkingMode: 'always',
    });
    apps.push(app);

    store.addUpstreamKey({
      label: 'k1',
      apiKey: 'AIzaSyMappingTestKey12345678',
      masterKey,
    });

    const { url } = await app.listen();

    // gemini-3-flash-preview gets MINIMAL
    const flashRes = await fetch(`${url}/v1beta/models/gemini-3-flash-preview:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [] }),
    });
    expect(flashRes.status).toBe(200);
    expect(JSON.parse(upstream.requests[0]!.body)).toEqual({
      contents: [],
      generationConfig: { thinkingConfig: { thinkingLevel: 'MINIMAL' } },
    });

    // gemini-2.5-pro attempts thinkingBudget: 128, gets 400, immediately falls back to unmodified body
    const proRes = await fetch(`${url}/v1beta/models/gemini-2.5-pro:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'a' }] }] }),
    });
    expect(proRes.status).toBe(200);
    expect(upstream.requests).toHaveLength(3);
    expect(JSON.parse(upstream.requests[1]!.body)).toEqual({
      contents: [{ parts: [{ text: 'a' }] }],
      generationConfig: { thinkingConfig: { thinkingBudget: 128 } },
    });
    expect(JSON.parse(upstream.requests[2]!.body)).toEqual({
      contents: [{ parts: [{ text: 'a' }] }],
    });

    // Subsequent gemini-2.5-pro request does not retry thinkingBudget: 128
    const proSecond = await fetch(`${url}/v1beta/models/gemini-2.5-pro:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'b' }] }] }),
    });
    expect(proSecond.status).toBe(200);
    expect(upstream.requests).toHaveLength(4);
    expect(JSON.parse(upstream.requests[3]!.body)).toEqual({
      contents: [{ parts: [{ text: 'b' }] }],
    });
  });
});
