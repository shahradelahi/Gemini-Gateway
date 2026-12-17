import type { Command } from 'commander';

import { isProcessAlive, readDaemonState } from '../daemon.js';
import { openGatewayRuntime } from '../runtime.js';
import type { CommandContext } from './serve.js';

export function registerEnvCommand(program: Command, ctx: CommandContext): void {
  program
    .command('env')
    .description('Print shell environment exports pointing to the local gateway')
    .option('--fish', 'Output Fish shell syntax', false)
    .option('--powershell', 'Output PowerShell syntax', false)
    .option('--url <url>', 'Override gateway base URL')
    .action((opts: { fish: boolean; powershell: boolean; url?: string }) => {
      const runtime = openGatewayRuntime({ dataDir: ctx.getDataDir() });
      try {
        const token = runtime.ensureLocalClientToken();
        const daemon = readDaemonState(runtime.paths);
        const activeUrl =
          opts.url?.trim() ||
          (daemon && isProcessAlive(daemon.pid) ? daemon.url : 'http://127.0.0.1:8317');

        if (opts.fish) {
          process.stdout.write(
            `set -gx GOOGLE_GEMINI_BASE_URL "${activeUrl}";\u000aset -gx GEMINI_API_KEY "${token}";\u000a`
          );
          return;
        }

        if (opts.powershell) {
          process.stdout.write(
            `$env:GOOGLE_GEMINI_BASE_URL = "${activeUrl}"\u000a$env:GEMINI_API_KEY = "${token}"\u000a`
          );
          return;
        }

        process.stdout.write(
          `export GOOGLE_GEMINI_BASE_URL="${activeUrl}"\u000aexport GEMINI_API_KEY="${token}"\u000a`
        );
      } finally {
        runtime.close();
      }
    });
}
