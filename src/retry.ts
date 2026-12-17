export interface ParsedRetryInfo {
  readonly retryDelayMs: number;
  readonly isDailyQuota: boolean;
}

const INVALID_KEY_REASONS = new Set([
  'API_KEY_INVALID',
  'API_KEY_EXPIRED',
  'API_KEY_SERVICE_BLOCKED',
  'API_KEY_HTTP_REFERRER_BLOCKED',
  'API_KEY_IP_ADDRESS_BLOCKED',
]);
const INVALID_KEY_BODY_REGEX = /API_KEY_INVALID|API_KEY_EXPIRED|API key not valid|API key expired/i;

export function isInvalidApiKeyResponse(statusCode: number, bodyText = ''): boolean {
  if (statusCode === 401) {
    return true;
  }

  if (statusCode !== 400 && statusCode !== 403) {
    return false;
  }

  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (
      isRecord(parsed) &&
      isRecord(parsed['error']) &&
      Array.isArray(parsed['error']['details'])
    ) {
      for (const item of parsed['error']['details']) {
        if (isRecord(item) && typeof item['reason'] === 'string') {
          if (INVALID_KEY_REASONS.has(item['reason'])) {
            return true;
          }
        }
      }
    }
  } catch {
    // Non-JSON error body; fall back to text matching below.
  }

  if (INVALID_KEY_BODY_REGEX.test(bodyText)) {
    return true;
  }

  if (statusCode === 403 && /PERMISSION_DENIED.*key/i.test(bodyText)) {
    return true;
  }

  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseRetryDelayString(val: string): number | undefined {
  const match = /^([0-9]+(?:\.[0-9]+)?)(s|m|h)?$/i.exec(val.trim());
  if (!match || !match[1]) {
    return undefined;
  }
  const num = Number.parseFloat(match[1]);
  if (Number.isNaN(num)) {
    return undefined;
  }
  const unit = match[2]?.toLowerCase();
  if (unit === 'm') {
    return Math.round(num * 60_000);
  }
  if (unit === 'h') {
    return Math.round(num * 3_600_000);
  }
  return Math.round(num * 1_000);
}

export function parseRetryAfterHeader(headerValue: string | null | undefined): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10) * 1_000;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? delta : undefined;
  }
  return undefined;
}

export function parseGoogleErrorDetails(bodyText: string): ParsedRetryInfo {
  let retryDelayMs = 15_000;
  let isDailyQuota = false;

  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (!isRecord(parsed) || !isRecord(parsed['error'])) {
      return { retryDelayMs, isDailyQuota };
    }

    const details = parsed['error']['details'];
    if (!Array.isArray(details)) {
      return { retryDelayMs, isDailyQuota };
    }

    for (const item of details) {
      if (!isRecord(item)) {
        continue;
      }

      if (
        item['@type'] === 'type.googleapis.com/google.rpc.RetryInfo' &&
        typeof item['retryDelay'] === 'string'
      ) {
        const parsedDelay = parseRetryDelayString(item['retryDelay']);
        if (parsedDelay !== undefined && parsedDelay > 0) {
          retryDelayMs = parsedDelay;
        }
      }

      if (
        item['@type'] === 'type.googleapis.com/google.rpc.QuotaFailure' &&
        Array.isArray(item['violations'])
      ) {
        for (const v of item['violations']) {
          if (!isRecord(v)) {
            continue;
          }
          const quotaId = typeof v['quotaId'] === 'string' ? v['quotaId'].toLowerCase() : '';
          const desc = typeof v['description'] === 'string' ? v['description'].toLowerCase() : '';
          if (
            quotaId.includes('perday') ||
            quotaId.includes('per_day') ||
            desc.includes('per day') ||
            desc.includes('daily')
          ) {
            isDailyQuota = true;
          }
        }
      }
    }
  } catch {
    // Non-JSON or unexpected error payload; fall back to defaults.
  }

  return { retryDelayMs, isDailyQuota };
}
