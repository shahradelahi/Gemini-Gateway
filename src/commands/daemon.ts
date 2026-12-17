import type { Command } from 'commander';

import { getDaemonStatus, readDaemonLogs, startDaemon, stopDaemon } from '../daemon.js';
import { resolveGatewayPaths } from '../paths.js';
import { openGatewayRuntime } from '../runtime.js';
import { type CommandContext, resolveDefaultHost, resolveDefaultPort } from './serve.js';

function parsePort(raw: string): number {
  const num = Number.parseInt(raw, 10);
  if (!Number.isInteger(num) || num < 0 || num > 65_535) {
    throw new Error(`Invalid port: ${raw}`);
  }
  return num;
}

export function registerDaemonCommands(program: Command, ctx: CommandContext): void {
  program
    .command('start')
    .description('Start the gateway daemon in the background')
    .option('-H, --host <host>', 'Host address to bind', resolveDefaultHost())
    .option('-p, --port <port>', 'Port to listen on (0 for ephemeral)', resolveDefaultPort())
    .option(
      '--allow-unauth-localhost',
      'Allow unauthenticated requests from loopback addresses',
      false
    )
    .action(async (opts: { host: string; port: string; allowUnauthLocalhost: boolean }) => {
      const dataDir = ctx.getDataDir();
      const runtime = openGatewayRuntime({ dataDir });
      runtime.ensureLocalClientToken();
      runtime.close();

      const result = await startDaemon({
        paths: runtime.paths,
        dataDir,
        host: opts.host,
        port: parsePort(opts.port),
        allowUnauthenticatedLocalhost: opts.allowUnauthLocalhost,
      });

      if (result.alreadyRunning) {
        process.stdout.write(
          `Gateway already running (pid ${result.state.pid}) at ${result.state.url}\u000a`
        );
        return;
      }

      process.stdout.write(
        `Gateway started (pid ${result.state.pid}) at ${result.state.url}\u000a`
      );
    });

  program
    .command('stop')
    .description('Stop the running background gateway daemon')
    .action(async () => {
      const paths = resolveGatewayPaths({ dataDir: ctx.getDataDir(), create: false });
      const res = await stopDaemon(paths);
      if (res.stopped) {
        process.stdout.write(`Gateway stopped (pid ${res.pid})\u000a`);
      } else {
        process.stdout.write('Gateway is not running\u000a');
      }
    });

  program
    .command('restart')
    .description('Restart the background gateway daemon')
    .option('-H, --host <host>', 'Host address to bind', resolveDefaultHost())
    .option('-p, --port <port>', 'Port to listen on (0 for ephemeral)', resolveDefaultPort())
    .option(
      '--allow-unauth-localhost',
      'Allow unauthenticated requests from loopback addresses',
      false
    )
    .action(async (opts: { host: string; port: string; allowUnauthLocalhost: boolean }) => {
      const dataDir = ctx.getDataDir();
      const paths = resolveGatewayPaths({ dataDir });
      await stopDaemon(paths);

      const runtime = openGatewayRuntime({ dataDir });
      runtime.ensureLocalClientToken();
      runtime.close();

      const result = await startDaemon({
        paths,
        dataDir,
        host: opts.host,
        port: parsePort(opts.port),
        allowUnauthenticatedLocalhost: opts.allowUnauthLocalhost,
      });
      process.stdout.write(
        `Gateway started (pid ${result.state.pid}) at ${result.state.url}\u000a`
      );
    });

  program
    .command('status')
    .description('Show gateway daemon status and active pool summary')
    .option('--json', 'Output JSON', false)
    .action(async (opts: { json: boolean }) => {
      const paths = resolveGatewayPaths({ dataDir: ctx.getDataDir(), create: false });
      const result = await getDaemonStatus(paths);

      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\u000a`);
        return;
      }

      if (!result.running || !result.state) {
        process.stdout.write('Gateway is not running\u000a');
        return;
      }

      process.stdout.write(
        `Status: running (pid ${result.state.pid})\u000aURL:    ${result.state.url}\u000a`
      );
      if (result.status) {
        process.stdout.write(
          `Keys:   ${result.status.enabledUpstreamKeys}/${result.status.upstreamKeys} enabled\u000a` +
            `Active cooldowns: ${result.status.cooldowns}\u000a` +
            `In-flight requests: ${result.status.inFlight}\u000a`
        );
      }
    });

  program
    .command('logs')
    .description('Show recent background gateway logs')
    .option('-n, --lines <count>', 'Number of trailing lines to show', '50')
    .action((opts: { lines: string }) => {
      const count = Number.parseInt(opts.lines, 10);
      const paths = resolveGatewayPaths({ dataDir: ctx.getDataDir(), create: false });
      const lines = readDaemonLogs(paths, Number.isInteger(count) ? count : 50);
      if (lines.length === 0) {
        process.stdout.write('No logs recorded yet\u000a');
        return;
      }
      process.stdout.write(`${lines.join('\u000a')}\u000a`);
    });
}
