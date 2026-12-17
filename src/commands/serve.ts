import type { Command } from 'commander';

import { createGatewayApp } from '../app.js';
import { generateAdminToken } from '../crypto.js';
import { clearDaemonState, writeDaemonState } from '../daemon.js';
import { openGatewayRuntime, seedUpstreamKeysFromEnv } from '../runtime.js';
import { parseHighDemandThinkingMode } from '../thinking.js';

export interface CommandContext {
  getDataDir(): string | undefined;
}

function parsePort(raw: string): number {
  const num = Number.parseInt(raw, 10);
  if (!Number.isInteger(num) || num < 0 || num > 65_535) {
    throw new Error(`Invalid port: ${raw}`);
  }
  return num;
}

export function resolveDefaultHost(): string {
  return process.env['GEMINI_GATEWAY_HOST']?.trim() || '127.0.0.1';
}

export function resolveDefaultPort(): string {
  return process.env['GEMINI_GATEWAY_PORT']?.trim() || process.env['PORT']?.trim() || '8317';
}

export function resolveDefaultThinkingMode(): string {
  return process.env['GEMINI_GATEWAY_HIGH_DEMAND_THINKING']?.trim() || 'auto';
}

export function registerServeCommand(program: Command, ctx: CommandContext): void {
  program
    .command('serve')
    .description('Run the gateway server in the foreground')
    .option('-H, --host <host>', 'Host address to bind', resolveDefaultHost())
    .option('-p, --port <port>', 'Port to listen on (0 for ephemeral)', resolveDefaultPort())
    .option(
      '--upstream <url>',
      'Override upstream Gemini API base URL',
      process.env['GEMINI_GATEWAY_UPSTREAM_URL']?.trim()
    )
    .option(
      '--high-demand-thinking <mode>',
      'Lowest thinking on 503 high demand: auto|always|off',
      resolveDefaultThinkingMode()
    )
    .option(
      '--allow-unauth-localhost',
      'Allow unauthenticated requests from loopback addresses',
      false
    )
    .option('--write-state', 'Write PID and server state file while running', false)
    .action(
      async (opts: {
        host: string;
        port: string;
        upstream?: string;
        highDemandThinking: string;
        allowUnauthLocalhost: boolean;
        writeState: boolean;
      }) => {
        const port = parsePort(opts.port);
        const highDemandThinkingMode = parseHighDemandThinkingMode(opts.highDemandThinking);
        const runtime = openGatewayRuntime({ dataDir: ctx.getDataDir() });

        try {
          const seeded = seedUpstreamKeysFromEnv(runtime);
          if (seeded.added > 0) {
            process.stdout.write(`Seeded ${seeded.added} upstream key(s) from environment\u000a`);
          }
          runtime.ensureLocalClientToken();
          const adminToken =
            process.env['GEMINI_GATEWAY_ADMIN_TOKEN']?.trim() || generateAdminToken();

          const app = createGatewayApp({
            host: opts.host,
            port,
            upstreamBaseUrl: opts.upstream,
            store: runtime.store,
            pool: runtime.pool,
            masterKey: runtime.masterKey,
            adminToken,
            allowUnauthenticatedLocalhost: opts.allowUnauthLocalhost,
            highDemandThinkingMode,
            onLog: (entry) => {
              const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
              if (entry.level === 'error') {
                process.stderr.write(`${line}\u000a`);
              } else {
                process.stdout.write(`${line}\u000a`);
              }
            },
          });

          const onExitCleanup = (): void => {
            if (opts.writeState) {
              clearDaemonState(runtime.paths);
            }
          };

          const info = await app.listen();
          if (opts.writeState) {
            writeDaemonState(runtime.paths, {
              pid: process.pid,
              host: info.host,
              port: info.port,
              url: info.url,
              adminToken,
              startedAt: Date.now(),
            });
            process.once('exit', onExitCleanup);
          }

          process.stdout.write(`gemini-gateway listening on ${info.url}\u000a`);

          try {
            await new Promise<void>((resolve) => {
              let shuttingDown = false;
              const handleSignal = (): void => {
                if (shuttingDown) {
                  return;
                }
                shuttingDown = true;
                process.off('SIGINT', handleSignal);
                process.off('SIGTERM', handleSignal);
                void app.close().finally(resolve);
              };

              process.on('SIGINT', handleSignal);
              process.on('SIGTERM', handleSignal);
            });
          } finally {
            process.off('exit', onExitCleanup);
            await app.close().catch(() => {
              // Ignore close errors during cleanup
            });
            if (opts.writeState) {
              clearDaemonState(runtime.paths);
            }
          }
        } finally {
          runtime.close();
        }
      }
    );
}
