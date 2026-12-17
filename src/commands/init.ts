import type { Command } from 'commander';

import { promptLine, promptSecret } from '../prompt.js';
import { openGatewayRuntime } from '../runtime.js';
import type { CommandContext } from './serve.js';

export function registerInitCommand(program: Command, ctx: CommandContext): void {
  program
    .command('init')
    .description('Initialize gateway storage, local client token, and initial upstream key')
    .option('-y, --yes', 'Skip interactive prompts', false)
    .action(async (opts: { yes: boolean }) => {
      const runtime = openGatewayRuntime({ dataDir: ctx.getDataDir() });
      try {
        const clientToken = runtime.ensureLocalClientToken();
        const existingKeys = runtime.store.listUpstreamKeys();

        process.stdout.write(`Initialized gateway home: ${runtime.paths.rootDir}\u000a`);

        if (existingKeys.length === 0 && !opts.yes) {
          const apiKey = await promptSecret(
            'Enter your first Gemini API key (leave blank to skip)'
          );
          if (apiKey) {
            const label = await promptLine('Key label', 'primary');
            const project = await promptLine('GCP project group', 'default');
            const tierRaw = await promptLine('Priority tier (1 = highest)', '1');
            const parsedTier = Number.parseInt(tierRaw, 10);
            const tier = Number.isInteger(parsedTier) && parsedTier >= 1 ? parsedTier : 1;

            const created = runtime.store.addUpstreamKey({
              label,
              project,
              tier,
              apiKey,
              masterKey: runtime.masterKey,
            });
            process.stdout.write(
              `Saved upstream key "${created.label}" (${created.keyPreview})\u000a`
            );
          }
        } else {
          process.stdout.write(`Upstream keys configured: ${existingKeys.length}\u000a`);
        }

        process.stdout.write(
          [
            `Local client token ready (${clientToken.slice(0, 7)}...)`,
            '',
            'Next steps:',
            '  1. Zero-config wrapper: gemini-gateway exec -- gemini',
            '  2. Background daemon:   gemini-gateway start && eval "$(gemini-gateway env)"',
          ].join('\u000a') + '\u000a'
        );
      } finally {
        runtime.close();
      }
    });
}
