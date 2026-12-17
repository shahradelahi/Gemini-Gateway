import { once } from 'node:events';
import http from 'node:http';

import { redactSecrets, timingSafeEqualStrings } from './crypto.js';
import {
  AffinityKeyUnavailableError,
  extractAffinityResource,
  KeyPool,
  NoAvailableKeysError,
} from './pool.js';
import { isInvalidApiKeyResponse } from './retry.js';
import { createSseUsageTap, extractUsageMetadata, type TokenUsageCounts } from './sse.js';
import type { GatewayStore } from './store.js';
import {
  applyLowestThinkingIfUnset,
  type HighDemandThinkingMode,
  isGenerationEndpoint,
  isHighDemandError,
  isThinkingValidationError,
} from './thinking.js';
import { GATEWAY_VERSION } from './version.js';

const DEFAULT_UPSTREAM_BASE_URL = 'https://generativelanguage.googleapis.com';
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_DRAIN_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BODY_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_FAILOVER_ATTEMPTS = 4;
const DEFAULT_RETRY_BACKOFF_BASE_MS = 500;
const DEFAULT_RETRY_BACKOFF_MAX_MS = 4_000;

const STRIPPED_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'authorization',
  'x-goog-api-key',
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
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'content-encoding',
  'content-length',
]);

export interface GatewayLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly message: string;
}

export interface GatewayAppOptions {
  host?: string;
  port?: number;
  upstreamBaseUrl?: string;
  store: GatewayStore;
  pool: KeyPool;
  masterKey?: Buffer;
  adminToken: string;
  allowUnauthenticatedLocalhost?: boolean;
  requestTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  drainTimeoutMs?: number;
  maxBodyBytes?: number;
  maxFailoverAttempts?: number;
  highDemandThinkingMode?: HighDemandThinkingMode;
  retryBackoffBaseMs?: number;
  retryBackoffMaxMs?: number;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  fetchImpl?: typeof fetch;
  onLog?: (entry: GatewayLogEntry) => void;
}

export interface GatewayListenInfo {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface GatewayApp {
  readonly server: http.Server;
  listen(): Promise<GatewayListenInfo>;
  close(): Promise<void>;
  getUrl(): string;
  getInFlightCount(): number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) {
    return false;
  }
  return (
    remoteAddress === '127.0.0.1' || remoteAddress === '::1' || remoteAddress === '::ffff:127.0.0.1'
  );
}

function isProxyPath(pathname: string): boolean {
  return (
    pathname === '/v1' ||
    pathname.startsWith('/v1/') ||
    pathname === '/v1beta' ||
    pathname.startsWith('/v1beta/') ||
    pathname === '/upload' ||
    pathname.startsWith('/upload/')
  );
}

function extractModelAndEndpoint(pathname: string): { model: string; endpoint: string } {
  const modelMatch = /\/models\/([^/:]+)(?::([^/]+))?/.exec(pathname);
  if (modelMatch && modelMatch[1]) {
    const model = modelMatch[1];
    const endpoint = modelMatch[2] ? `:${modelMatch[2]}` : pathname;
    return { model, endpoint };
  }
  return { model: 'unknown', endpoint: pathname };
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string>
): void {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    ...extraHeaders,
  });
  res.end(body);
}

function sendGoogleError(
  res: http.ServerResponse,
  code: number,
  status: string,
  message: string,
  extraHeaders?: Record<string, string>
): void {
  sendJson(
    res,
    code,
    {
      error: {
        code,
        message: redactSecrets(message),
        status,
      },
    },
    extraHeaders
  );
}

async function readRequestBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new Error(`Request body exceeded maximum limit of ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks);
}

function readSingleHeader(header: string | string[] | undefined): string | undefined {
  if (typeof header === 'string') {
    return header;
  }
  if (Array.isArray(header) && header.length > 0) {
    return header[0];
  }
  return undefined;
}

function shouldRetryStatus(statusCode: number): boolean {
  return (
    statusCode === 400 ||
    statusCode === 401 ||
    statusCode === 403 ||
    statusCode === 429 ||
    (statusCode >= 500 && statusCode <= 504)
  );
}

async function waitForDrainOrClose(res: http.ServerResponse): Promise<void> {
  if (res.destroyed || res.writableEnded) {
    return;
  }
  const ac = new AbortController();
  try {
    await Promise.race([
      once(res, 'drain', { signal: ac.signal }),
      once(res, 'close', { signal: ac.signal }),
    ]);
  } catch (err) {
    if (!(err instanceof Error && err.name === 'AbortError')) {
      throw err;
    }
  } finally {
    ac.abort();
  }
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function computeBackoffDelayMs(attempt: number, baseMs: number, maxMs: number): number {
  if (baseMs <= 0) {
    return 0;
  }
  const raw = baseMs * 2 ** attempt * (0.5 + Math.random());
  return Math.min(maxMs, Math.round(raw));
}

export function createGatewayApp(options: GatewayAppOptions): GatewayApp {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const upstreamBaseUrl = (options.upstreamBaseUrl ?? DEFAULT_UPSTREAM_BASE_URL).replace(
    /\/+$/,
    ''
  );
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? requestTimeoutMs;
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxFailoverAttempts = options.maxFailoverAttempts ?? DEFAULT_MAX_FAILOVER_ATTEMPTS;
  const highDemandThinkingMode = options.highDemandThinkingMode ?? 'auto';
  const retryBackoffBaseMs = options.retryBackoffBaseMs ?? DEFAULT_RETRY_BACKOFF_BASE_MS;
  const retryBackoffMaxMs = options.retryBackoffMaxMs ?? DEFAULT_RETRY_BACKOFF_MAX_MS;
  const sleepImpl = options.sleepImpl ?? defaultSleep;
  const fetchImpl = options.fetchImpl ?? fetch;
  const allowUnauthenticatedLocalhost = options.allowUnauthenticatedLocalhost ?? false;
  const startedAt = Date.now();
  const rejectedThinkingModels = new Set<string>();

  let shuttingDown = false;
  let listenInfo: GatewayListenInfo = {
    host,
    port,
    url: `http://${host}:${port}`,
  };

  const inFlight = new Set<http.ServerResponse>();
  const drainWaiters: Array<() => void> = [];

  function log(level: GatewayLogEntry['level'], event: string, message: string): void {
    options.onLog?.({
      level,
      event,
      message: redactSecrets(message),
    });
  }

  function releaseInFlight(res: http.ServerResponse): void {
    inFlight.delete(res);
    if (inFlight.size === 0 && drainWaiters.length > 0) {
      for (const resolve of drainWaiters.splice(0)) {
        resolve();
      }
    }
  }

  function isAdminAuthorized(req: http.IncomingMessage): boolean {
    const authHeader = readSingleHeader(req.headers['authorization']);
    if (!authHeader) {
      return false;
    }
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match || !match[1]) {
      return false;
    }
    return timingSafeEqualStrings(match[1], options.adminToken);
  }

  async function handleAdminRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL
  ): Promise<void> {
    if (!isAdminAuthorized(req)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    const method = req.method ?? 'GET';

    if (method === 'GET' && url.pathname === '/_admin/v1/status') {
      const upstreamKeys = options.store.listUpstreamKeys();
      const enabledCount = upstreamKeys.filter((k) => k.enabled && k.invalidReason === null).length;
      sendJson(res, 200, {
        ok: true,
        version: GATEWAY_VERSION,
        uptimeMs: Date.now() - startedAt,
        inFlight: Math.max(0, inFlight.size - 1),
        upstreamKeys: upstreamKeys.length,
        enabledUpstreamKeys: enabledCount,
        cooldowns: options.store.getActiveCooldowns().length,
        highDemandModels: options.pool.getHighDemandModels(),
      });
      return;
    }

    if (method === 'GET' && url.pathname === '/_admin/v1/usage') {
      const sinceParam = url.searchParams.get('since');
      const sinceMs = sinceParam && /^\d+$/.test(sinceParam) ? Number.parseInt(sinceParam, 10) : 0;
      sendJson(res, 200, options.store.getUsageSummary({ sinceMs }));
      return;
    }

    if (method === 'GET' && url.pathname === '/_admin/v1/keys') {
      sendJson(res, 200, {
        upstream: options.store.listUpstreamKeys(),
        client: options.store.listClientKeys(),
        cooldowns: options.store.getActiveCooldowns(),
      });
      return;
    }

    if (method === 'POST' && url.pathname === '/_admin/v1/keys/upstream') {
      if (!options.masterKey) {
        sendJson(res, 501, { error: 'Master key not configured for adding upstream keys' });
        return;
      }
      const raw = await readRequestBody(req, 65_536);
      const parsed: unknown = JSON.parse(raw.toString('utf8'));
      if (!isRecord(parsed) || typeof parsed['apiKey'] !== 'string') {
        sendJson(res, 400, { error: 'Request must include "apiKey"' });
        return;
      }
      const label =
        typeof parsed['label'] === 'string' && parsed['label'].trim()
          ? parsed['label']
          : 'upstream-key';
      const project = typeof parsed['project'] === 'string' ? parsed['project'] : 'default';
      const tier = typeof parsed['tier'] === 'number' ? parsed['tier'] : 1;

      const created = options.store.addUpstreamKey({
        label,
        project,
        tier,
        apiKey: parsed['apiKey'],
        masterKey: options.masterKey,
      });
      sendJson(res, 201, { key: created });
      return;
    }

    const upstreamDeleteMatch = /^\/_admin\/v1\/keys\/upstream\/([^/]+)$/.exec(url.pathname);
    if (method === 'DELETE' && upstreamDeleteMatch?.[1]) {
      const removed = options.store.removeUpstreamKey(decodeURIComponent(upstreamDeleteMatch[1]));
      sendJson(res, removed ? 200 : 404, { ok: removed });
      return;
    }

    if (method === 'POST' && url.pathname === '/_admin/v1/keys/client') {
      const raw = await readRequestBody(req, 65_536);
      const parsed: unknown = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const label =
        isRecord(parsed) && typeof parsed['label'] === 'string' && parsed['label'].trim()
          ? parsed['label']
          : 'client-key';
      const result = options.store.addClientKey({ label });
      sendJson(res, 201, result);
      return;
    }

    const clientDeleteMatch = /^\/_admin\/v1\/keys\/client\/([^/]+)$/.exec(url.pathname);
    if (method === 'DELETE' && clientDeleteMatch?.[1]) {
      const removed = options.store.removeClientKey(decodeURIComponent(clientDeleteMatch[1]));
      sendJson(res, removed ? 200 : 404, { ok: removed });
      return;
    }

    sendJson(res, 404, { error: 'Admin endpoint not found' });
  }

  async function handleProxyRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL
  ): Promise<void> {
    const headerApiKey = readSingleHeader(req.headers['x-goog-api-key'])?.trim();
    const queryApiKey = url.searchParams.get('key')?.trim();
    const providedToken = headerApiKey || queryApiKey;

    let clientKeyId: string | null = null;
    if (providedToken) {
      const matched = options.store.findClientKeyByToken(providedToken);
      if (!matched || !matched.enabled) {
        sendGoogleError(res, 401, 'UNAUTHENTICATED', 'Invalid or disabled client API key');
        return;
      }
      clientKeyId = matched.id;
    } else if (!allowUnauthenticatedLocalhost || !isLoopbackAddress(req.socket.remoteAddress)) {
      sendGoogleError(res, 401, 'UNAUTHENTICATED', 'Missing API key');
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const hasRequestBody = method !== 'GET' && method !== 'HEAD';

    let bodyBuffer: Buffer | undefined;
    let bodyJson: unknown;
    if (hasRequestBody) {
      try {
        bodyBuffer = await readRequestBody(req, maxBodyBytes);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Request body too large';
        sendGoogleError(res, 413, 'INVALID_ARGUMENT', msg);
        return;
      }

      const contentType = readSingleHeader(req.headers['content-type']) ?? '';
      if (bodyBuffer.length > 0 && contentType.toLowerCase().includes('application/json')) {
        try {
          bodyJson = JSON.parse(bodyBuffer.toString('utf8'));
        } catch {
          // Let upstream handle malformed JSON validation errors
        }
      }
    }

    const { model, endpoint } = extractModelAndEndpoint(url.pathname);
    const affinityResource = extractAffinityResource(url.pathname, bodyJson);

    const sanitizedParams = new URLSearchParams(url.searchParams);
    sanitizedParams.delete('key');
    const cleanSearch = sanitizedParams.toString();
    const targetUrl = `${upstreamBaseUrl}${url.pathname}${cleanSearch ? `?${cleanSearch}` : ''}`;

    const baseHeaders = new Headers();
    for (const [headerName, headerVal] of Object.entries(req.headers)) {
      if (!headerVal || STRIPPED_REQUEST_HEADERS.has(headerName.toLowerCase())) {
        continue;
      }
      if (Array.isArray(headerVal)) {
        for (const item of headerVal) {
          baseHeaders.append(headerName, item);
        }
      } else {
        baseHeaders.set(headerName, headerVal);
      }
    }

    const hasPinnedAffinity = affinityResource
      ? options.store.getResourceAffinity(affinityResource) !== undefined
      : false;
    const maxAttempts = Math.max(1, maxFailoverAttempts);

    const excludedKeyIds = new Set<string>();
    const triedFor503KeyIds = new Set<string>();
    const requestStartedAt = Date.now();
    let retried = false;
    let forceLowThinkingForRetry = false;

    const clientAbortController = new AbortController();
    const onResClose = (): void => {
      if (!res.writableEnded) {
        clientAbortController.abort();
      }
    };
    res.on('close', onResClose);

    try {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const attemptStartedAt = Date.now();
        let selected;
        try {
          const combinedExclude = new Set([...excludedKeyIds, ...triedFor503KeyIds]);
          try {
            selected = options.pool.selectKey({
              model,
              excludeKeyIds: combinedExclude,
              affinityResource,
            });
          } catch (err) {
            if (err instanceof NoAvailableKeysError && triedFor503KeyIds.size > 0) {
              triedFor503KeyIds.clear();
              selected = options.pool.selectKey({
                model,
                excludeKeyIds: excludedKeyIds,
                affinityResource,
              });
            } else {
              throw err;
            }
          }
        } catch (err) {
          if (err instanceof AffinityKeyUnavailableError) {
            sendGoogleError(res, 409, 'FAILED_PRECONDITION', err.message);
            return;
          }
          if (err instanceof NoAvailableKeysError) {
            if (err.hasConfiguredKeys) {
              const extraHeaders =
                err.retryAfterSeconds !== undefined
                  ? { 'retry-after': String(err.retryAfterSeconds) }
                  : undefined;
              sendGoogleError(res, 429, 'RESOURCE_EXHAUSTED', err.message, extraHeaders);
            } else {
              sendGoogleError(res, 503, 'UNAVAILABLE', err.message);
            }
            return;
          }
          throw err;
        }

        const canApplyLowThinking =
          highDemandThinkingMode !== 'off' &&
          bodyJson !== undefined &&
          isGenerationEndpoint(url.pathname) &&
          !rejectedThinkingModels.has(model) &&
          (highDemandThinkingMode === 'always' ||
            forceLowThinkingForRetry ||
            options.pool.isModelHighDemand(model));

        let attemptBodyBuffer = bodyBuffer;
        let appliedLowestThinking = false;
        if (canApplyLowThinking) {
          const transformed = applyLowestThinkingIfUnset(bodyJson, model);
          if (transformed.changed) {
            attemptBodyBuffer = Buffer.from(JSON.stringify(transformed.body), 'utf8');
            appliedLowestThinking = true;
          }
        }

        const upstreamHeaders = new Headers(baseHeaders);
        upstreamHeaders.set('x-goog-api-key', selected.secret);

        const ttfbController = new AbortController();
        const ttfbTimer =
          requestTimeoutMs > 0
            ? setTimeout(() => {
                ttfbController.abort(
                  new Error(`Upstream request timed out after ${requestTimeoutMs}ms`)
                );
              }, requestTimeoutMs)
            : undefined;
        const combinedSignal = AbortSignal.any([
          clientAbortController.signal,
          ttfbController.signal,
        ]);

        let upstreamRes: Response;
        try {
          upstreamRes = await fetchImpl(targetUrl, {
            method,
            headers: upstreamHeaders,
            body:
              attemptBodyBuffer && attemptBodyBuffer.length > 0
                ? new Uint8Array(attemptBodyBuffer)
                : undefined,
            signal: combinedSignal,
          });
        } catch (err) {
          if (ttfbTimer !== undefined) {
            clearTimeout(ttfbTimer);
          }
          if (clientAbortController.signal.aborted) {
            return;
          }

          options.pool.reportFailure({
            keyId: selected.record.id,
            model,
            statusCode: 0,
          });
          excludedKeyIds.add(selected.record.id);

          const message = err instanceof Error ? err.message : 'Upstream request failed';
          log('warn', 'upstream_network_error', `${selected.record.label}: ${message}`);

          const canFailoverToAnotherKey =
            !hasPinnedAffinity &&
            attempt < maxAttempts - 1 &&
            options.store
              .listUpstreamKeys()
              .some((k) => k.enabled && k.invalidReason === null && !excludedKeyIds.has(k.id));

          if (canFailoverToAnotherKey) {
            options.store.recordUsageEvent({
              clientKeyId,
              upstreamKeyId: selected.record.id,
              model,
              endpoint,
              statusCode: 0,
              latencyMs: Date.now() - attemptStartedAt,
              retried,
              intermediate: true,
            });
            retried = true;
            continue;
          }

          options.store.recordUsageEvent({
            clientKeyId,
            upstreamKeyId: selected.record.id,
            model,
            endpoint,
            statusCode: 502,
            latencyMs: Date.now() - requestStartedAt,
            retried,
          });
          sendGoogleError(res, 502, 'UNAVAILABLE', `Upstream request failed: ${message}`);
          return;
        }

        const hasMoreAttempts = attempt < maxAttempts - 1;
        if (!upstreamRes.ok && shouldRetryStatus(upstreamRes.status)) {
          let errorBodyText: string;
          try {
            errorBodyText = await upstreamRes.text();
          } finally {
            if (ttfbTimer !== undefined) {
              clearTimeout(ttfbTimer);
            }
          }

          if (
            appliedLowestThinking &&
            isThinkingValidationError(upstreamRes.status, errorBodyText)
          ) {
            rejectedThinkingModels.add(model);
            if (hasMoreAttempts) {
              options.store.recordUsageEvent({
                clientKeyId,
                upstreamKeyId: selected.record.id,
                model,
                endpoint,
                statusCode: upstreamRes.status,
                latencyMs: Date.now() - attemptStartedAt,
                retried,
                intermediate: true,
              });
              retried = true;
              log(
                'warn',
                'thinking_override_rejected',
                `${model}: falling back to unmodified payload`
              );
              continue;
            }
          }

          if (
            (upstreamRes.status === 400 || upstreamRes.status === 403) &&
            !isInvalidApiKeyResponse(upstreamRes.status, errorBodyText)
          ) {
            const outHeaders = buildOutgoingHeaders(upstreamRes.headers);
            const buf = Buffer.from(errorBodyText, 'utf8');
            outHeaders['content-length'] = String(buf.length);
            res.writeHead(upstreamRes.status, outHeaders);
            res.end(buf);
            options.store.recordUsageEvent({
              clientKeyId,
              upstreamKeyId: selected.record.id,
              model,
              endpoint,
              statusCode: upstreamRes.status,
              latencyMs: Date.now() - requestStartedAt,
              retried,
            });
            return;
          }

          options.pool.reportFailure({
            keyId: selected.record.id,
            model,
            statusCode: upstreamRes.status,
            headers: upstreamRes.headers,
            bodyText: errorBodyText,
          });

          if (isHighDemandError(upstreamRes.status, errorBodyText)) {
            triedFor503KeyIds.add(selected.record.id);
            forceLowThinkingForRetry = true;

            if (hasMoreAttempts) {
              options.store.recordUsageEvent({
                clientKeyId,
                upstreamKeyId: selected.record.id,
                model,
                endpoint,
                statusCode: upstreamRes.status,
                latencyMs: Date.now() - attemptStartedAt,
                retried,
                intermediate: true,
              });
              retried = true;
              const delayMs = computeBackoffDelayMs(attempt, retryBackoffBaseMs, retryBackoffMaxMs);
              log(
                'warn',
                'model_high_demand',
                `${model}: upstream ${upstreamRes.status}; backing off ${delayMs}ms and enforcing lowest thinking`
              );
              await sleepImpl(delayMs, clientAbortController.signal);
              if (clientAbortController.signal.aborted) {
                return;
              }
              continue;
            }
          } else {
            excludedKeyIds.add(selected.record.id);
            const canFailoverToAnotherKey =
              !hasPinnedAffinity &&
              hasMoreAttempts &&
              options.store
                .listUpstreamKeys()
                .some((k) => k.enabled && k.invalidReason === null && !excludedKeyIds.has(k.id));

            if (canFailoverToAnotherKey) {
              options.store.recordUsageEvent({
                clientKeyId,
                upstreamKeyId: selected.record.id,
                model,
                endpoint,
                statusCode: upstreamRes.status,
                latencyMs: Date.now() - attemptStartedAt,
                retried,
                intermediate: true,
              });
              retried = true;
              continue;
            }
          }

          const outHeaders = buildOutgoingHeaders(upstreamRes.headers);
          const buf = Buffer.from(errorBodyText, 'utf8');
          outHeaders['content-length'] = String(buf.length);
          res.writeHead(upstreamRes.status, outHeaders);
          res.end(buf);
          options.store.recordUsageEvent({
            clientKeyId,
            upstreamKeyId: selected.record.id,
            model,
            endpoint,
            statusCode: upstreamRes.status,
            latencyMs: Date.now() - requestStartedAt,
            retried,
          });
          return;
        }

        const responseContentType = upstreamRes.headers.get('content-type') ?? '';
        const outHeaders = buildOutgoingHeaders(upstreamRes.headers);

        if (responseContentType.toLowerCase().includes('text/event-stream') && upstreamRes.body) {
          if (ttfbTimer !== undefined) {
            clearTimeout(ttfbTimer);
          }

          res.writeHead(upstreamRes.status, outHeaders);

          let recordedUsage: TokenUsageCounts = {
            promptTokens: 0,
            candidatesTokens: 0,
            thoughtsTokens: 0,
            cachedTokens: 0,
          };

          const tap = createSseUsageTap((usage) => {
            recordedUsage = usage;
          });

          const tappedWebStream = upstreamRes.body.pipeThrough(tap);
          const reader = tappedWebStream.getReader();
          try {
            while (true) {
              let idleTimedOut = false;
              const idleTimer =
                streamIdleTimeoutMs > 0
                  ? setTimeout(() => {
                      idleTimedOut = true;
                      void reader.cancel(
                        new Error(`SSE stream idle timeout after ${streamIdleTimeoutMs}ms`)
                      );
                    }, streamIdleTimeoutMs)
                  : undefined;

              let readResult: ReadableStreamReadResult<Uint8Array>;
              try {
                readResult = await reader.read();
              } finally {
                if (idleTimer !== undefined) {
                  clearTimeout(idleTimer);
                }
              }

              if (idleTimedOut) {
                throw new Error(`SSE stream idle timeout after ${streamIdleTimeoutMs}ms`);
              }

              const { done, value } = readResult;
              if (done) {
                break;
              }
              if (res.destroyed || res.writableEnded) {
                await reader.cancel();
                break;
              }
              if (!res.write(value)) {
                await waitForDrainOrClose(res);
              }
            }
            if (!res.destroyed && !res.writableEnded) {
              res.end();
            }
          } catch (err) {
            await reader.cancel().catch(() => {
              // Ignore cancel errors on broken streams
            });
            if (!clientAbortController.signal.aborted) {
              const msg = err instanceof Error ? err.message : 'SSE stream error';
              log('warn', 'sse_stream_error', msg);
              if (!res.destroyed && !res.writableEnded) {
                res.destroy();
              }
            }
          } finally {
            reader.releaseLock();
            options.store.recordUsageEvent({
              clientKeyId,
              upstreamKeyId: selected.record.id,
              model,
              endpoint,
              statusCode: upstreamRes.status,
              promptTokens: recordedUsage.promptTokens,
              candidatesTokens: recordedUsage.candidatesTokens,
              thoughtsTokens: recordedUsage.thoughtsTokens,
              cachedTokens: recordedUsage.cachedTokens,
              latencyMs: Date.now() - requestStartedAt,
              retried,
            });
          }
          return;
        }

        let resBytes: Buffer;
        try {
          resBytes = Buffer.from(await upstreamRes.arrayBuffer());
        } finally {
          if (ttfbTimer !== undefined) {
            clearTimeout(ttfbTimer);
          }
        }
        outHeaders['content-length'] = String(resBytes.length);
        res.writeHead(upstreamRes.status, outHeaders);
        res.end(resBytes);

        let usage: TokenUsageCounts | undefined;
        if (upstreamRes.ok && responseContentType.toLowerCase().includes('application/json')) {
          try {
            const parsedRes: unknown = JSON.parse(resBytes.toString('utf8'));
            usage = extractUsageMetadata(parsedRes);
            options.pool.captureAffinityFromResponse(selected.record.id, url.pathname, parsedRes);
          } catch {
            // Non-JSON or unexpected payload
          }
        }

        options.store.recordUsageEvent({
          clientKeyId,
          upstreamKeyId: selected.record.id,
          model,
          endpoint,
          statusCode: upstreamRes.status,
          promptTokens: usage?.promptTokens ?? 0,
          candidatesTokens: usage?.candidatesTokens ?? 0,
          thoughtsTokens: usage?.thoughtsTokens ?? 0,
          cachedTokens: usage?.cachedTokens ?? 0,
          latencyMs: Date.now() - requestStartedAt,
          retried,
        });
        return;
      }
    } finally {
      res.off('close', onResClose);
    }
  }

  const server = http.createServer((req, res) => {
    if (shuttingDown) {
      sendGoogleError(res, 503, 'UNAVAILABLE', 'Gateway is shutting down', {
        connection: 'close',
      });
      return;
    }

    inFlight.add(res);

    void (async () => {
      try {
        const rawUrl = req.url ?? '/';
        const url = new URL(rawUrl, `http://${req.headers.host ?? '127.0.0.1'}`);

        if (req.method === 'GET' && url.pathname === '/healthz') {
          sendJson(res, 200, { ok: true, version: GATEWAY_VERSION });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/readyz') {
          const ready = options.store
            .listUpstreamKeys()
            .some((k) => k.enabled && k.invalidReason === null);
          if (ready) {
            sendJson(res, 200, { ok: true });
          } else {
            sendJson(res, 503, { ok: false, error: 'No enabled valid upstream API keys' });
          }
          return;
        }

        if (url.pathname.startsWith('/_admin/v1/')) {
          await handleAdminRequest(req, res, url);
          return;
        }

        if (isProxyPath(url.pathname)) {
          await handleProxyRequest(req, res, url);
          return;
        }

        sendGoogleError(res, 404, 'NOT_FOUND', `Unknown path: ${url.pathname}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Internal gateway error';
        log('error', 'unhandled_request_error', message);
        sendGoogleError(res, 500, 'INTERNAL', 'Internal gateway error');
      } finally {
        releaseInFlight(res);
      }
    })();
  });

  server.on('upgrade', (_req, socket) => {
    const body = JSON.stringify({
      error: {
        code: 501,
        message: 'WebSocket Live API proxying is not supported',
        status: 'UNIMPLEMENTED',
      },
    });
    const response = [
      'HTTP/1.1 501 Not Implemented',
      'Content-Type: application/json',
      'Connection: close',
      '',
      body,
    ].join('\u000d\u000a');
    socket.write(response);
    socket.destroy();
  });

  return {
    server,
    async listen(): Promise<GatewayListenInfo> {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => {
          server.off('error', onError);
          reject(err);
        };
        server.once('error', onError);
        server.listen(port, host, () => {
          server.off('error', onError);
          resolve();
        });
      });

      const addr = server.address();
      if (addr && typeof addr === 'object') {
        const formattedHost = addr.address.includes(':') ? `[${addr.address}]` : addr.address;
        listenInfo = {
          host: addr.address,
          port: addr.port,
          url: `http://${formattedHost}:${addr.port}`,
        };
      }
      return listenInfo;
    },

    async close(): Promise<void> {
      shuttingDown = true;

      if (!server.listening) {
        return;
      }

      const closePromise = new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      });

      if (inFlight.size > 0) {
        await Promise.race([
          new Promise<void>((resolve) => {
            drainWaiters.push(resolve);
          }),
          new Promise<void>((resolve) => {
            setTimeout(resolve, drainTimeoutMs);
          }),
        ]);
      }

      server.closeAllConnections();
      await closePromise.catch(() => {
        // Ignore close errors after draining
      });
    },

    getUrl(): string {
      return listenInfo.url;
    },

    getInFlightCount(): number {
      return inFlight.size;
    },
  };
}

function buildOutgoingHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (!HOP_BY_HOP_RESPONSE_HEADERS.has(key.toLowerCase())) {
      out[key] = value;
    }
  });
  return out;
}
