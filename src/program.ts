import { Command } from 'commander';

import { registerDaemonCommands } from './commands/daemon.js';
import { registerDoctorCommand } from './commands/doctor.js';
import { registerEnvCommand } from './commands/env.js';
import { registerExecCommand } from './commands/exec.js';
import { registerInitCommand } from './commands/init.js';
import { registerKeysCommand } from './commands/keys.js';
import { registerServeCommand, type CommandContext } from './commands/serve.js';
import { registerUsageCommand } from './commands/usage.js';
import { GATEWAY_VERSION } from './version.js';

function attachDataDirOption(cmd: Command): void {
  for (const sub of cmd.commands) {
    const hasDataDir = sub.options.some((opt) => opt.long === '--data-dir');
    if (!hasDataDir) {
      sub.option('--data-dir <path>', 'Override gateway data directory');
    }
    if (sub.commands.length > 0) {
      attachDataDirOption(sub);
    }
  }
}

export function buildCliProgram(): Command {
  const program = new Command();

  program
    .name('gemini-gateway')
    .description('Self-hosted Gemini-API-compatible gateway and API key pool manager')
    .version(GATEWAY_VERSION)
    .enablePositionalOptions()
    .option('--data-dir <path>', 'Override gateway data directory');

  let activeDataDir: string | undefined;

  const ctx: CommandContext = {
    getDataDir: () => {
      if (activeDataDir) {
        return activeDataDir;
      }
      const opts = program.opts<{ dataDir?: string }>();
      return opts.dataDir;
    },
  };

  registerInitCommand(program, ctx);
  registerServeCommand(program, ctx);
  registerDaemonCommands(program, ctx);
  registerKeysCommand(program, ctx);
  registerExecCommand(program, ctx);
  registerEnvCommand(program, ctx);
  registerDoctorCommand(program, ctx);
  registerUsageCommand(program, ctx);

  attachDataDirOption(program);

  program.hook('preAction', (_thisCommand, actionCommand) => {
    let cur: Command | null = actionCommand;
    while (cur) {
      const val = cur.opts<{ dataDir?: string }>().dataDir;
      if (val) {
        activeDataDir = val;
        return;
      }
      cur = cur.parent;
    }
    activeDataDir = undefined;
  });

  return program;
}
