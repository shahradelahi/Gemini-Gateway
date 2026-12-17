import { mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { GATEWAY_HOME_ENV, resolveGatewayPaths, resolveGatewayRootDir } from './paths.js';

describe('paths', () => {
  const tempDirs: string[] = [];
  const originalEnv = process.env[GATEWAY_HOME_ENV];

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env[GATEWAY_HOME_ENV];
    } else {
      process.env[GATEWAY_HOME_ENV] = originalEnv;
    }

    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prefers explicit dataDir over environment variable', () => {
    process.env[GATEWAY_HOME_ENV] = '/tmp/ignored-gateway-home';
    const root = resolveGatewayRootDir({ dataDir: '/tmp/explicit-gateway-home' });
    expect(root).toBe(path.resolve('/tmp/explicit-gateway-home'));
  });

  it('uses GEMINI_GATEWAY_HOME when set', () => {
    process.env[GATEWAY_HOME_ENV] = '/tmp/env-gateway-home';
    const root = resolveGatewayRootDir();
    expect(root).toBe(path.resolve('/tmp/env-gateway-home'));
  });

  it('creates root directory with 0700 permissions on POSIX and exposes all paths', () => {
    const base = mkdtempSync(path.join(os.tmpdir(), 'gw-paths-'));
    tempDirs.push(base);
    const target = path.join(base, 'nested-home');

    const paths = resolveGatewayPaths({ dataDir: target });
    expect(paths.rootDir).toBe(target);
    expect(paths.dbPath).toBe(path.join(target, 'gateway.db'));
    expect(paths.masterKeyPath).toBe(path.join(target, 'master.key'));
    expect(paths.pidPath).toBe(path.join(target, 'server.pid'));
    expect(paths.statePath).toBe(path.join(target, 'server.json'));
    expect(paths.logPath).toBe(path.join(target, 'gateway.log'));

    if (process.platform !== 'win32') {
      const mode = statSync(target).mode & 0o777;
      expect(mode).toBe(0o700);
    }
  });
});
