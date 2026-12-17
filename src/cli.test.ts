import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildCliProgram } from './program.js';
import { openGatewayRuntime, seedUpstreamKeysFromEnv } from './runtime.js';

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string }> {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];

  const stdoutSpy = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk: string | Uint8Array): boolean => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    });
  const stderrSpy = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation((chunk: string | Uint8Array): boolean => {
      stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    });

  try {
    const program = buildCliProgram();
    await program.parseAsync(['node', 'gemini-gateway', ...args]);
    return {
      stdout: stdoutChunks.join(''),
      stderr: stderrChunks.join(''),
    };
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  }
}

describe('cli', () => {
  const tempDirs: string[] = [];
  const originalSettingsPath = process.env['GEMINI_CLI_SETTINGS_PATH'];
  const originalApiKeys = process.env['GEMINI_API_KEYS'];
  const originalApiKeysFile = process.env['GEMINI_API_KEYS_FILE'];
  const originalClientToken = process.env['GEMINI_GATEWAY_CLIENT_TOKEN'];

  afterEach(() => {
    process.exitCode = undefined;
    if (originalSettingsPath === undefined) {
      delete process.env['GEMINI_CLI_SETTINGS_PATH'];
    } else {
      process.env['GEMINI_CLI_SETTINGS_PATH'] = originalSettingsPath;
    }
    if (originalApiKeys === undefined) {
      delete process.env['GEMINI_API_KEYS'];
    } else {
      process.env['GEMINI_API_KEYS'] = originalApiKeys;
    }
    if (originalApiKeysFile === undefined) {
      delete process.env['GEMINI_API_KEYS_FILE'];
    } else {
      process.env['GEMINI_API_KEYS_FILE'] = originalApiKeysFile;
    }
    if (originalClientToken === undefined) {
      delete process.env['GEMINI_GATEWAY_CLIENT_TOKEN'];
    } else {
      process.env['GEMINI_GATEWAY_CLIENT_TOKEN'] = originalClientToken;
    }

    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gw-cli-'));
    tempDirs.push(dir);
    return dir;
  }

  it('initializes, imports keys from .env, prevents positional key leaks, and manages keys', async () => {
    const dataDir = makeTempDir();

    const initOut = await runCli(['--data-dir', dataDir, 'init', '--yes']);
    expect(initOut.stdout).toContain('Initialized gateway home');

    await expect(
      runCli(['--data-dir', dataDir, 'keys', 'add', 'AIzaSyPositionalLeak1234567'])
    ).rejects.toThrow(/shell history/);

    const envFile = path.join(dataDir, '.env');
    writeFileSync(
      envFile,
      [
        'GEMINI_API_KEY="AIzaSyEnvKeyOne12345678901"',
        'GEMINI_API_KEYS=free-a=AIzaSyEnvKeyTwo12345678901,AIzaSyEnvKeyThree1234567890',
      ].join('\u000a'),
      'utf8'
    );

    const importOut = await runCli([
      '--data-dir',
      dataDir,
      'keys',
      'import',
      '--env-file',
      envFile,
      '--tier',
      '1',
    ]);
    expect(importOut.stdout).toContain('Import complete: 3 added, 0 skipped');

    const lsOut = await runCli(['--data-dir', dataDir, 'keys', 'ls', '--json']);
    const listed = JSON.parse(lsOut.stdout) as { keys: Array<{ id: string; label: string }> };
    expect(listed.keys).toHaveLength(3);
    expect(listed.keys.map((k) => k.label)).toEqual(['gemini_api_key', 'free-a', 'env-2']);

    const rt = openGatewayRuntime({ dataDir });
    const freeA = listed.keys.find((k) => k.label === 'free-a');
    expect(freeA).toBeDefined();
    expect(rt.store.decryptUpstreamKey(freeA!.id, rt.masterKey)).toBe('AIzaSyEnvKeyTwo12345678901');
    rt.close();

    await runCli(['--data-dir', dataDir, 'keys', 'disable', 'free-a']);
    await runCli(['--data-dir', dataDir, 'keys', 'enable', 'free-a']);
    await runCli(['--data-dir', dataDir, 'keys', 'rm', 'env-2']);

    const lsAfter = await runCli(['--data-dir', dataDir, 'keys', 'ls', '--json']);
    const listedAfter = JSON.parse(lsAfter.stdout) as { keys: Array<{ id: string }> };
    expect(listedAfter.keys).toHaveLength(2);
  });

  it('outputs bash, fish, and powershell env exports', async () => {
    const dataDir = makeTempDir();

    const bashOut = await runCli(['--data-dir', dataDir, 'env']);
    expect(bashOut.stdout).toContain('export GOOGLE_GEMINI_BASE_URL=');
    expect(bashOut.stdout).toContain('export GEMINI_API_KEY="gw_');

    const fishOut = await runCli(['--data-dir', dataDir, 'env', '--fish']);
    expect(fishOut.stdout).toContain('set -gx GOOGLE_GEMINI_BASE_URL');

    const psOut = await runCli(['--data-dir', dataDir, 'env', '--powershell']);
    expect(psOut.stdout).toContain('$env:GOOGLE_GEMINI_BASE_URL =');
  });

  it('warns on cached OAuth auth in doctor and probes upstream keys', async () => {
    const dataDir = makeTempDir();
    const settingsFile = path.join(dataDir, 'gemini-settings.json');
    writeFileSync(settingsFile, JSON.stringify({ selectedAuthType: 'oauth-personal' }), 'utf8');
    process.env['GEMINI_CLI_SETTINGS_PATH'] = settingsFile;

    const runtime = openGatewayRuntime({ dataDir });
    runtime.store.addUpstreamKey({
      label: 'probe-key',
      apiKey: 'AIzaSyDoctorProbeKey1234567',
      masterKey: runtime.masterKey,
    });
    runtime.close();

    const server = http.createServer((req, res) => {
      if (
        req.url === '/v1beta/models' &&
        req.headers['x-goog-api-key'] === 'AIzaSyDoctorProbeKey1234567'
      ) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"models":[]}');
        return;
      }
      res.writeHead(401);
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr !== 'object') {
      throw new Error('Failed to bind doctor mock server');
    }

    try {
      const doctorOut = await runCli([
        '--data-dir',
        dataDir,
        'doctor',
        '--upstream',
        `http://127.0.0.1:${addr.port}`,
        '--json',
      ]);
      const parsed = JSON.parse(doctorOut.stdout) as {
        ok: boolean;
        checks: Array<{ name: string; status: string; detail: string }>;
      };
      expect(parsed.ok).toBe(true);
      const authCheck = parsed.checks.find((c) => c.name === 'gemini-cli-auth');
      expect(authCheck?.status).toBe('warn');
      const probeCheck = parsed.checks.find((c) => c.name === 'probe:probe-key');
      expect(probeCheck?.status).toBe('pass');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('executes child command against ephemeral gateway and records usage', async () => {
    const dataDir = makeTempDir();
    const runtime = openGatewayRuntime({ dataDir });
    runtime.store.addUpstreamKey({
      label: 'exec-key',
      apiKey: 'AIzaSyExecUpstreamKey123456',
      masterKey: runtime.masterKey,
    });
    runtime.close();

    const mockUpstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'hello' }] } }],
          usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 8 },
        })
      );
    });
    await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
    const addr = mockUpstream.address();
    if (!addr || typeof addr !== 'object') {
      throw new Error('Failed to bind exec mock server');
    }

    try {
      const script = [
        'const base = process.env.GOOGLE_GEMINI_BASE_URL;',
        'const key = process.env.GEMINI_API_KEY;',
        'if (!base || !key) process.exit(2);',
        'const res = await fetch(`${base}/v1beta/models/gemini-2.5-flash:generateContent`, {',
        '  method: "POST",',
        '  headers: { "content-type": "application/json", "x-goog-api-key": key },',
        '  body: JSON.stringify({ contents: [] }),',
        '});',
        'if (!res.ok) process.exit(3);',
      ].join(' ');

      const execResult = await runCli([
        '--data-dir',
        dataDir,
        'exec',
        '--upstream',
        `http://127.0.0.1:${addr.port}`,
        '--',
        process.execPath,
        '-e',
        script,
      ]);

      expect(process.exitCode).toBe(0);
      expect(execResult.stderr).toContain(
        '[gemini-gateway] session: 1 req | 23 tokens | 0 failovers'
      );

      const usageOut = await runCli(['--data-dir', dataDir, 'usage', '--json']);
      const usage = JSON.parse(usageOut.stdout) as { totalRequests: number; promptTokens: number };
      expect(usage.totalRequests).toBe(1);
      expect(usage.promptTokens).toBe(15);
    } finally {
      mockUpstream.closeAllConnections();
      await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
    }
  });

  it('supports --data-dir after subcommands and preserves exec passthrough flags', async () => {
    const dataDir = makeTempDir();
    const scriptPath = path.join(dataDir, 'check-args.mjs');
    writeFileSync(
      scriptPath,
      'if (!process.argv.includes("--data-dir")) process.exit(2);\n',
      'utf8'
    );

    await runCli(['init', '--yes', '--data-dir', dataDir]);
    const lsOut = await runCli(['keys', 'ls', '--data-dir', dataDir, '--json']);
    const listed = JSON.parse(lsOut.stdout) as { keys: unknown[] };
    expect(listed.keys).toEqual([]);

    await runCli([
      'exec',
      '--data-dir',
      dataDir,
      '--quiet',
      '--',
      process.execPath,
      scriptPath,
      '--data-dir',
      '/ignored/by/gateway',
    ]);
    expect(process.exitCode).toBe(0);
  });

  it('flags HTTP 400 API_KEY_INVALID in keys test and doctor', async () => {
    const dataDir = makeTempDir();
    const runtime = openGatewayRuntime({ dataDir });
    const bad = runtime.store.addUpstreamKey({
      label: 'bad-400',
      apiKey: 'AIzaSyInvalid400ProbeKey1234',
      masterKey: runtime.masterKey,
    });
    runtime.close();

    const server = http.createServer((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: 400,
            message: 'API key not valid. Please pass a valid API key.',
            status: 'INVALID_ARGUMENT',
            details: [{ reason: 'API_KEY_INVALID' }],
          },
        })
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr !== 'object') {
      throw new Error('Failed to bind mock server');
    }

    try {
      const testOut = await runCli([
        'keys',
        'test',
        '--data-dir',
        dataDir,
        '--upstream',
        `http://127.0.0.1:${addr.port}`,
      ]);
      expect(testOut.stdout).toContain('INVALID (400)');
      expect(process.exitCode).toBe(1);

      const rtCheck = openGatewayRuntime({ dataDir });
      expect(rtCheck.store.getUpstreamKeyById(bad.id)?.invalidReason).toBe('HTTP 400');
      rtCheck.store.setUpstreamKeyInvalidReason(bad.id, null);
      rtCheck.close();

      process.exitCode = undefined;
      const doctorOut = await runCli([
        'doctor',
        '--data-dir',
        dataDir,
        '--upstream',
        `http://127.0.0.1:${addr.port}`,
        '--json',
      ]);
      const parsed = JSON.parse(doctorOut.stdout) as {
        ok: boolean;
        checks: Array<{ name: string; detail: string }>;
      };
      expect(parsed.ok).toBe(false);
      expect(parsed.checks.find((c) => c.name === 'probe:bad-400')?.detail).toContain(
        'invalid API key (HTTP 400)'
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('idempotently seeds upstream keys and deterministic client token from env', () => {
    const dataDir = makeTempDir();
    const secretsFile = path.join(dataDir, 'keys.txt');
    writeFileSync(
      secretsFile,
      ['# comment line', 'secret-one=AIzaSySecretFileOne12345678'].join('\u000a'),
      'utf8'
    );

    process.env['GEMINI_API_KEYS'] =
      'primary=AIzaSyEnvSeedOne1234567890,AIzaSyEnvSeedTwo1234567890';
    process.env['GEMINI_API_KEYS_FILE'] = secretsFile;
    process.env['GEMINI_GATEWAY_CLIENT_TOKEN'] = 'gw_deterministic_docker_token_123456';

    const rt1 = openGatewayRuntime({ dataDir });
    const firstSeed = seedUpstreamKeysFromEnv(rt1);
    expect(firstSeed).toEqual({ added: 3, skipped: 0 });
    expect(rt1.ensureLocalClientToken()).toBe('gw_deterministic_docker_token_123456');
    expect(rt1.store.listUpstreamKeys().map((k) => k.label)).toEqual([
      'primary',
      'env-2',
      'secret-one',
    ]);
    rt1.close();

    const rt2 = openGatewayRuntime({ dataDir });
    const secondSeed = seedUpstreamKeysFromEnv(rt2);
    expect(secondSeed).toEqual({ added: 0, skipped: 3 });
    expect(rt2.ensureLocalClientToken()).toBe('gw_deterministic_docker_token_123456');
    rt2.close();
  });
});
