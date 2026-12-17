import { spawn } from 'node:child_process';
import type { Command } from 'commander';

import { createGatewayApp, type GatewayApp } from '../app.js';
import { generateAdminToken } from '../crypto.js';
import { isProcessAlive, readDaemonState } from '../daemon.js';
import { openGatewayRuntime } from '../runtime.js';
import { parseHighDemandThinkingMode } from '../thinking.js';
import { type CommandContext, resolveDefaultThinkingMode } from './serve.js';

export function registerExecCommand(program: Command, ctx: CommandContext): void {
  program
    .command('exec')
    .description('Run a command with GOOGLE_GEMINI_BASE_URL and GEMINI_API_KEY configured')
    .option('--upstream <url>', 'Override upstream Gemini API base URL')
    .option(
      '--high-demand-thinking <mode>',
      'Lowest thinking on 503 high demand: auto|always|off',
      resolveDefaultThinkingMode()
    )
    .option('-q, --quiet', 'Suppress session usage receipt on exit', false)
    .argument('<command...>', 'Command and arguments to execute')
    .passThroughOptions()
    .allowUnknownOption()
    .action(
      async (
        commandArgs: string[],
        opts: { upstream?: string; highDemandThinking: string; quiet: boolean }
      ) => {
        const cmd = commandArgs[0];
        if (!cmd) {
          throw new Error('Specify a command to run, e.g.: gemini-gateway exec -- gemini');
        }
        const args = commandArgs.slice(1);
        const highDemandThinkingMode = parseHighDemandThinkingMode(opts.highDemandThinking);

        const runtime = openGatewayRuntime({ dataDir: ctx.getDataDir() });
        const clientToken = runtime.ensureLocalClientToken();
        const daemon = readDaemonState(runtime.paths);
        const sessionStart = Date.now();

        let ephemeralApp: GatewayApp | undefined;
        let gatewayUrl: string;

        if (daemon && isProcessAlive(daemon.pid) && !opts.upstream) {
          gatewayUrl = daemon.url;
        } else {
          ephemeralApp = createGatewayApp({
            host: '127.0.0.1',
            port: 0,
            upstreamBaseUrl: opts.upstream,
            store: runtime.store,
            pool: runtime.pool,
            masterKey: runtime.masterKey,
            adminToken: generateAdminToken(),
            highDemandThinkingMode,
          });
          const info = await ephemeralApp.listen();
          gatewayUrl = info.url;
        }

        try {
          const exitCode = await new Promise<number>((resolve, reject) => {
            const child = spawn(cmd, args, {
              stdio: 'inherit',
              env: {
                ...process.env,
                GOOGLE_GEMINI_BASE_URL: gatewayUrl,
                GEMINI_API_KEY: clientToken,
              },
            });

            const forwardSigint = (): void => {
              child.kill('SIGINT');
            };
            const forwardSigterm = (): void => {
              child.kill('SIGTERM');
            };

            process.on('SIGINT', forwardSigint);
            process.on('SIGTERM', forwardSigterm);

            child.once('error', (err) => {
              process.off('SIGINT', forwardSigint);
              process.off('SIGTERM', forwardSigterm);
              reject(err);
            });

            child.once('exit', (code, signal) => {
              process.off('SIGINT', forwardSigint);
              process.off('SIGTERM', forwardSigterm);
              if (code !== null) {
                resolve(code);
              } else if (signal) {
                resolve(1);
              } else {
                resolve(0);
              }
            });
          });

          if (!opts.quiet) {
            const summary = runtime.store.getUsageSummary({ sinceMs: sessionStart });
            if (summary.totalRequests > 0) {
              const totalTokens =
                summary.promptTokens + summary.candidatesTokens + summary.thoughtsTokens;
              process.stderr.write(
                `[gemini-gateway] session: ${summary.totalRequests} req | ${totalTokens} tokens | ${summary.retriedRequests} failovers\u000a`
              );
            }
          }

          process.exitCode = exitCode;
        } finally {
          if (ephemeralApp) {
            await ephemeralApp.close();
          }
          runtime.close();
        }
      }
    );
}
