import type { Command } from 'commander';

import { openGatewayRuntime } from '../runtime.js';
import type { CommandContext } from './serve.js';

export function registerUsageCommand(program: Command, ctx: CommandContext): void {
  program
    .command('usage')
    .description('Display aggregated token and request usage from SQLite')
    .option('--hours <hours>', 'Only include events from the last N hours')
    .option('--json', 'Output JSON', false)
    .action((opts: { hours?: string; json: boolean }) => {
      const runtime = openGatewayRuntime({ dataDir: ctx.getDataDir() });
      try {
        let sinceMs = 0;
        if (opts.hours !== undefined) {
          const hours = Number.parseFloat(opts.hours);
          if (Number.isNaN(hours) || hours < 0) {
            throw new Error(`Invalid --hours value: ${opts.hours}`);
          }
          sinceMs = Date.now() - Math.round(hours * 3_600_000);
        }

        const summary = runtime.store.getUsageSummary({ sinceMs });
        if (opts.json) {
          process.stdout.write(`${JSON.stringify(summary, null, 2)}\u000a`);
          return;
        }

        process.stdout.write(
          [
            `Requests:   ${summary.totalRequests} (retried: ${summary.retriedRequests})`,
            `Prompt:     ${summary.promptTokens}`,
            `Candidates: ${summary.candidatesTokens}`,
            `Thoughts:   ${summary.thoughtsTokens}`,
            `Cached:     ${summary.cachedTokens}`,
          ].join('\u000a') + '\u000a'
        );

        if (summary.byModel.length > 0) {
          process.stdout.write('\u000aBy Model:\u000a');
          for (const row of summary.byModel) {
            process.stdout.write(
              `  ${row.model}: ${row.requests} req | in=${row.promptTokens} out=${row.candidatesTokens} think=${row.thoughtsTokens}\u000a`
            );
          }
        }

        if (summary.byKey.length > 0) {
          process.stdout.write('\u000aBy Key:\u000a');
          for (const row of summary.byKey) {
            const errSuffix =
              row.errors > 0 || row.rateLimited > 0
                ? ` 429=${row.rateLimited} err=${row.errors}`
                : '';
            process.stdout.write(
              `  ${row.label}: ${row.requests} req | in=${row.promptTokens} out=${row.candidatesTokens} retried=${row.retried}${errSuffix}\u000a`
            );
          }
        }
      } finally {
        runtime.close();
      }
    });
}
