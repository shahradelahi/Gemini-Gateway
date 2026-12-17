import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync, unlinkSync } from 'node:fs';

import { type GatewayPaths } from './paths.js';
import { writePrivateFile } from './runtime.js';

export interface DaemonState {
  readonly pid: number;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly adminToken: string;
  readonly startedAt: number;
}

export interface StartDaemonOptions {
  paths: GatewayPaths;
  dataDir?: string;
  host?: string;
  port?: number;
  allowUnauthenticatedLocalhost?: boolean;
  cliEntrypoint?: string;
  startupTimeoutMs?: number;
}

export interface DaemonRemoteStatus {
  readonly ok: boolean;
  readonly version: string;
  readonly uptimeMs: number;
  readonly inFlight: number;
  readonly upstreamKeys: number;
  readonly enabledUpstreamKeys: number;
  readonly cooldowns: number;
  readonly highDemandModels?: Array<{ model: string; until: number }>;
}

export interface DaemonStatusResult {
  readonly running: boolean;
  readonly state?: DaemonState;
  readonly status?: DaemonRemoteStatus;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRemoteStatus(value: unknown): value is DaemonRemoteStatus {
  return (
    isRecord(value) &&
    typeof value['ok'] === 'boolean' &&
    typeof value['version'] === 'string' &&
    typeof value['uptimeMs'] === 'number' &&
    typeof value['inFlight'] === 'number' &&
    typeof value['upstreamKeys'] === 'number' &&
    typeof value['enabledUpstreamKeys'] === 'number' &&
    typeof value['cooldowns'] === 'number'
  );
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

export function readDaemonState(paths: GatewayPaths): DaemonState | undefined {
  try {
    const raw = readFileSync(paths.statePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return undefined;
    }
    const pid = parsed['pid'];
    const host = parsed['host'];
    const port = parsed['port'];
    const url = parsed['url'];
    const adminToken = parsed['adminToken'];
    const startedAt = parsed['startedAt'];

    if (
      typeof pid !== 'number' ||
      typeof host !== 'string' ||
      typeof port !== 'number' ||
      typeof url !== 'string' ||
      typeof adminToken !== 'string' ||
      typeof startedAt !== 'number'
    ) {
      return undefined;
    }

    return { pid, host, port, url, adminToken, startedAt };
  } catch {
    return undefined;
  }
}

export function readDaemonPid(paths: GatewayPaths): number | undefined {
  const state = readDaemonState(paths);
  if (state) {
    return state.pid;
  }
  try {
    const raw = readFileSync(paths.pidPath, 'utf8').trim();
    const pid = Number.parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

export function writeDaemonState(paths: GatewayPaths, state: DaemonState): void {
  writePrivateFile(paths.pidPath, `${state.pid}\u000a`);
  writePrivateFile(paths.statePath, `${JSON.stringify(state, null, 2)}\u000a`);
}

export function clearDaemonState(paths: GatewayPaths): void {
  for (const filePath of [paths.statePath, paths.pidPath]) {
    try {
      unlinkSync(filePath);
    } catch {
      // Ignore missing files
    }
  }
}

async function waitForHealth(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/healthz`, {
      signal: AbortSignal.timeout(1_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function startDaemon(options: StartDaemonOptions): Promise<{
  alreadyRunning: boolean;
  state: DaemonState;
}> {
  const existing = readDaemonState(options.paths);
  if (existing && isProcessAlive(existing.pid)) {
    return { alreadyRunning: true, state: existing };
  }

  const existingPid = readDaemonPid(options.paths);
  if (existingPid && isProcessAlive(existingPid)) {
    throw new Error(`Gateway process ${existingPid} is running without valid state.json`);
  }

  clearDaemonState(options.paths);

  const entrypoint = options.cliEntrypoint ?? process.argv[1];
  if (!entrypoint) {
    throw new Error('Could not determine CLI entrypoint path to spawn daemon');
  }

  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8317;
  const timeoutMs = options.startupTimeoutMs ?? 10_000;

  const args: string[] = [entrypoint];
  if (options.dataDir) {
    args.push('--data-dir', options.dataDir);
  }
  args.push('serve', '--host', host, '--port', String(port), '--write-state');
  if (options.allowUnauthenticatedLocalhost) {
    args.push('--allow-unauth-localhost');
  }

  const logFd = openSync(options.paths.logPath, 'a', 0o600);
  let childExitedCode: number | null = null;
  let childSpawnError: Error | undefined;

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: process.env,
  });

  closeSync(logFd);

  child.once('error', (err) => {
    childSpawnError = err;
  });
  child.once('exit', (code) => {
    childExitedCode = code ?? 1;
  });
  child.unref();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (childSpawnError) {
      throw childSpawnError;
    }
    if (childExitedCode !== null) {
      const recentLogs = readDaemonLogs(options.paths, 15).join('\u000a');
      throw new Error(
        `Daemon exited prematurely with code ${childExitedCode}${recentLogs ? `\u000a${recentLogs}` : ''}`
      );
    }

    const state = readDaemonState(options.paths);
    if (state && state.pid === child.pid && (await waitForHealth(state.url))) {
      return { alreadyRunning: false, state };
    }

    await new Promise((resolve) => setTimeout(resolve, 75));
  }

  if (child.pid && isProcessAlive(child.pid)) {
    try {
      process.kill(child.pid, 'SIGTERM');
    } catch {
      // Ignore cleanup error
    }
  }
  clearDaemonState(options.paths);
  throw new Error(`Timed out waiting ${timeoutMs}ms for gateway daemon to become healthy`);
}

export async function stopDaemon(
  paths: GatewayPaths,
  timeoutMs = 11_000
): Promise<{ stopped: boolean; pid?: number }> {
  const pid = readDaemonPid(paths);
  if (!pid || !isProcessAlive(pid)) {
    clearDaemonState(paths);
    return { stopped: false };
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ESRCH') {
      clearDaemonState(paths);
      return { stopped: false };
    }
    throw err;
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      clearDaemonState(paths);
      return { stopped: true, pid };
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Process may have exited right before SIGKILL
  }

  await new Promise((resolve) => setTimeout(resolve, 100));
  clearDaemonState(paths);
  return { stopped: true, pid };
}

export async function getDaemonStatus(paths: GatewayPaths): Promise<DaemonStatusResult> {
  const state = readDaemonState(paths);
  if (!state) {
    const pid = readDaemonPid(paths);
    if (pid && !isProcessAlive(pid)) {
      clearDaemonState(paths);
    }
    return { running: false };
  }

  if (!isProcessAlive(state.pid)) {
    clearDaemonState(paths);
    return { running: false };
  }

  try {
    const res = await fetch(`${state.url}/_admin/v1/status`, {
      headers: { authorization: `Bearer ${state.adminToken}` },
      signal: AbortSignal.timeout(2_000),
    });
    if (res.ok) {
      const json: unknown = await res.json();
      if (isRemoteStatus(json)) {
        return { running: true, state, status: json };
      }
    }
  } catch {
    // Process is alive even if status probe failed briefly
  }

  return { running: true, state };
}

export function readDaemonLogs(paths: GatewayPaths, lines = 50): string[] {
  try {
    const content = readFileSync(paths.logPath, 'utf8');
    const allLines = content
      .split('\u000a')
      .map((line) => (line.endsWith('\u000d') ? line.slice(0, -1) : line));
    if (allLines.at(-1) === '') {
      allLines.pop();
    }
    if (lines <= 0) {
      return [];
    }
    return allLines.slice(-lines);
  } catch {
    return [];
  }
}
