import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Command } from 'commander';

import { getDaemonStatus } from '../daemon.js';
import { isInvalidApiKeyResponse } from '../retry.js';
import { openGatewayRuntime } from '../runtime.js';
import type { CommandContext } from './serve.js';

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheckResult {
  readonly name: string;
  readonly status: DoctorCheckStatus;
  readonly detail: string;
}

const DEFAULT_UPSTREAM_BASE_URL = 'https://generativelanguage.googleapis.com';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readGeminiCliAuthType(settingsPath: string): string | undefined {
  try {
    const raw = readFileSync(settingsPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return undefined;
    }
    if (typeof parsed['selectedAuthType'] === 'string') {
      return parsed['selectedAuthType'];
    }
    if (isRecord(parsed['security']) && isRecord(parsed['security']['auth'])) {
      const selectedType = parsed['security']['auth']['selectedType'];
      if (typeof selectedType === 'string') {
        return selectedType;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return (
      u.hostname === '127.0.0.1' ||
      u.hostname === 'localhost' ||
      u.hostname === '::1' ||
      u.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

export function registerDoctorCommand(program: Command, ctx: CommandContext): void {
  program
    .command('doctor')
    .description('Check Node version, Gemini CLI settings, and upstream API key health')
    .option('--no-probe', 'Skip live HTTP probe of upstream keys')
    .option('--upstream <url>', 'Override upstream Gemini API base URL', DEFAULT_UPSTREAM_BASE_URL)
    .option('--json', 'Output JSON', false)
    .action(async (opts: { probe: boolean; upstream: string; json: boolean }) => {
      const checks: DoctorCheckResult[] = [];

      const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
      checks.push({
        name: 'node-version',
        status: major >= 24 ? 'pass' : 'fail',
        detail: `Node ${process.version} (requires >=24.0.0)`,
      });

      const settingsPath =
        process.env['GEMINI_CLI_SETTINGS_PATH']?.trim() ||
        path.join(os.homedir(), '.gemini', 'settings.json');
      const authType = readGeminiCliAuthType(settingsPath);
      if (authType === undefined) {
        checks.push({
          name: 'gemini-cli-auth',
          status: 'pass',
          detail: 'No cached Gemini CLI auth override detected',
        });
      } else if (authType === 'gemini-api-key') {
        checks.push({
          name: 'gemini-cli-auth',
          status: 'pass',
          detail: 'Gemini CLI selectedAuthType is "gemini-api-key"',
        });
      } else {
        checks.push({
          name: 'gemini-cli-auth',
          status: 'warn',
          detail: `Gemini CLI auth is "${authType}" in ${settingsPath}; switch via /auth to "gemini-api-key" so GOOGLE_GEMINI_BASE_URL is respected`,
        });
      }

      const envBaseUrl = process.env['GOOGLE_GEMINI_BASE_URL']?.trim();
      if (envBaseUrl) {
        const secureOrLocal = envBaseUrl.startsWith('https://') || isLoopbackUrl(envBaseUrl);
        checks.push({
          name: 'base-url-scheme',
          status: secureOrLocal ? 'pass' : 'warn',
          detail: secureOrLocal
            ? `GOOGLE_GEMINI_BASE_URL=${envBaseUrl}`
            : `GOOGLE_GEMINI_BASE_URL=${envBaseUrl} uses http:// on non-localhost (Gemini CLI requires https:// remotely)`,
        });
      }

      const runtime = openGatewayRuntime({ dataDir: ctx.getDataDir() });
      try {
        const daemon = await getDaemonStatus(runtime.paths);
        checks.push({
          name: 'daemon',
          status: 'pass',
          detail:
            daemon.running && daemon.state
              ? `Running (pid ${daemon.state.pid}) at ${daemon.state.url}`
              : 'Not running (use "gemini-gateway start" or "gemini-gateway exec -- ...")',
        });

        const keys = runtime.store.listUpstreamKeys();
        const enabledKeys = keys.filter((k) => k.enabled && k.invalidReason === null);
        if (keys.length === 0) {
          checks.push({
            name: 'upstream-keys',
            status: 'fail',
            detail: 'No upstream keys configured (run "gemini-gateway keys add")',
          });
        } else if (enabledKeys.length === 0) {
          checks.push({
            name: 'upstream-keys',
            status: 'fail',
            detail: `${keys.length} key(s) configured, but 0 are enabled and valid`,
          });
        } else {
          checks.push({
            name: 'upstream-keys',
            status: 'pass',
            detail: `${enabledKeys.length}/${keys.length} upstream key(s) enabled and valid`,
          });

          if (opts.probe) {
            const baseUrl = opts.upstream.replace(/\/+$/, '');
            for (const key of enabledKeys) {
              const secret = runtime.store.decryptUpstreamKey(key.id, runtime.masterKey);
              if (!secret) {
                checks.push({
                  name: `probe:${key.label}`,
                  status: 'fail',
                  detail: 'Failed to decrypt key',
                });
                continue;
              }
              try {
                const res = await fetch(`${baseUrl}/v1beta/models`, {
                  headers: { 'x-goog-api-key': secret },
                  signal: AbortSignal.timeout(10_000),
                });
                if (res.ok) {
                  checks.push({
                    name: `probe:${key.label}`,
                    status: 'pass',
                    detail: `${key.keyPreview} reachable (HTTP 200)`,
                  });
                } else if (res.status === 429) {
                  checks.push({
                    name: `probe:${key.label}`,
                    status: 'warn',
                    detail: `${key.keyPreview} rate limited (HTTP 429)`,
                  });
                } else {
                  const errorBody = await res.text().catch(() => '');
                  const invalid = isInvalidApiKeyResponse(res.status, errorBody);
                  checks.push({
                    name: `probe:${key.label}`,
                    status: 'fail',
                    detail: invalid
                      ? `${key.keyPreview} invalid API key (HTTP ${res.status})`
                      : `${key.keyPreview} rejected (HTTP ${res.status})`,
                  });
                }
              } catch (err) {
                checks.push({
                  name: `probe:${key.label}`,
                  status: 'fail',
                  detail: `${key.keyPreview} error: ${err instanceof Error ? err.message : 'network error'}`,
                });
              }
            }
          }
        }
      } finally {
        runtime.close();
      }

      const hasFailure = checks.some((c) => c.status === 'fail');

      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ ok: !hasFailure, checks }, null, 2)}\u000a`);
      } else {
        for (const check of checks) {
          const icon = check.status === 'pass' ? 'OK  ' : check.status === 'warn' ? 'WARN' : 'FAIL';
          process.stdout.write(`[${icon}] ${check.name}: ${check.detail}\u000a`);
        }
      }

      if (hasFailure) {
        process.exitCode = 1;
      }
    });
}
