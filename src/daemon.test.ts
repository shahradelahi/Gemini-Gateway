import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  clearDaemonState,
  getDaemonStatus,
  isProcessAlive,
  readDaemonLogs,
  startDaemon,
  stopDaemon,
  writeDaemonState,
} from './daemon.js';
import { resolveGatewayPaths } from './paths.js';

describe('daemon', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      const paths = resolveGatewayPaths({ dataDir: dir, create: false });
      await stopDaemon(paths, 1_000).catch(() => {
        // Ignore cleanup errors
      });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gw-daemon-'));
    tempDirs.push(dir);
    return dir;
  }

  it('cleans up stale state files when pid is not alive', async () => {
    const dir = makeTempDir();
    const paths = resolveGatewayPaths({ dataDir: dir });

    writeDaemonState(paths, {
      pid: 999_999,
      host: '127.0.0.1',
      port: 8317,
      url: 'http://127.0.0.1:8317',
      adminToken: 'stale-token',
      startedAt: Date.now(),
    });

    const status = await getDaemonStatus(paths);
    expect(status.running).toBe(false);
    clearDaemonState(paths);
  });

  it('starts, inspects status/logs, and stops a background daemon process', async () => {
    const dir = makeTempDir();
    const paths = resolveGatewayPaths({ dataDir: dir });

    // Create a minimal standalone JS server script mimicking `serve --write-state`
    const fakeCliPath = path.join(dir, 'fake-cli.mjs');
    const statePathJson = JSON.stringify(paths.statePath);
    const pidPathJson = JSON.stringify(paths.pidPath);

    writeFileSync(
      fakeCliPath,
      [
        'import http from "node:http";',
        'import { writeFileSync } from "node:fs";',
        'const adminToken = "test-daemon-admin";',
        'const server = http.createServer((req, res) => {',
        '  if (req.url === "/healthz") {',
        '    res.writeHead(200, { "content-type": "application/json" });',
        '    res.end(JSON.stringify({ ok: true, version: "0.0.0" }));',
        '    return;',
        '  }',
        '  if (req.url === "/_admin/v1/status") {',
        '    res.writeHead(200, { "content-type": "application/json" });',
        '    res.end(JSON.stringify({ ok: true, version: "0.0.0", uptimeMs: 10, inFlight: 0, upstreamKeys: 1, enabledUpstreamKeys: 1, cooldowns: 0 }));',
        '    return;',
        '  }',
        '  res.writeHead(404); res.end();',
        '});',
        'server.listen(0, "127.0.0.1", () => {',
        '  const addr = server.address();',
        '  const url = `http://127.0.0.1:${addr.port}`;',
        `  writeFileSync(${pidPathJson}, String(process.pid));`,
        `  writeFileSync(${statePathJson}, JSON.stringify({ pid: process.pid, host: "127.0.0.1", port: addr.port, url, adminToken, startedAt: Date.now() }));`,
        '  console.log("fake daemon listening on " + url);',
        '});',
        'process.on("SIGTERM", () => { server.close(() => process.exit(0)); });',
      ].join('\u000a'),
      'utf8'
    );

    const started = await startDaemon({
      paths,
      dataDir: dir,
      port: 0,
      cliEntrypoint: fakeCliPath,
      startupTimeoutMs: 5_000,
    });

    expect(started.alreadyRunning).toBe(false);
    expect(isProcessAlive(started.state.pid)).toBe(true);

    const status = await getDaemonStatus(paths);
    expect(status.running).toBe(true);
    expect(status.status?.upstreamKeys).toBe(1);

    const logs = readDaemonLogs(paths, 10);
    expect(logs.some((line) => line.includes('fake daemon listening'))).toBe(true);

    const stopped = await stopDaemon(paths, 3_000);
    expect(stopped.stopped).toBe(true);
    expect(isProcessAlive(started.state.pid)).toBe(false);
  });
});
