import { chmodSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const GATEWAY_HOME_ENV = 'GEMINI_GATEWAY_HOME';

export interface ResolveGatewayPathsOptions {
  dataDir?: string;
  create?: boolean;
}

export interface GatewayPaths {
  readonly rootDir: string;
  readonly dbPath: string;
  readonly masterKeyPath: string;
  readonly localTokenPath: string;
  readonly pidPath: string;
  readonly statePath: string;
  readonly logPath: string;
}

export function resolveGatewayRootDir(options?: { dataDir?: string }): string {
  const explicitDir = options?.dataDir?.trim();
  if (explicitDir) {
    return path.resolve(explicitDir);
  }

  const envDir = process.env[GATEWAY_HOME_ENV]?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }

  if (process.platform === 'win32') {
    const localAppData =
      process.env['LOCALAPPDATA']?.trim() || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'gemini-gateway');
  }

  return path.join(os.homedir(), '.gemini-gateway');
}

export function safeChmod(targetPath: string, mode: number): void {
  if (process.platform === 'win32') {
    return;
  }
  try {
    chmodSync(targetPath, mode);
  } catch (err) {
    if (!(err instanceof Error && 'code' in err && err.code === 'EPERM')) {
      throw err;
    }
  }
}

export function ensureSecureDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  safeChmod(dirPath, 0o700);
}

export function resolveGatewayPaths(options?: ResolveGatewayPathsOptions): GatewayPaths {
  const rootDir = resolveGatewayRootDir(options);
  if (options?.create !== false) {
    ensureSecureDir(rootDir);
  }

  return {
    rootDir,
    dbPath: path.join(rootDir, 'gateway.db'),
    masterKeyPath: path.join(rootDir, 'master.key'),
    localTokenPath: path.join(rootDir, 'local.token'),
    pidPath: path.join(rootDir, 'server.pid'),
    statePath: path.join(rootDir, 'server.json'),
    logPath: path.join(rootDir, 'gateway.log'),
  };
}
