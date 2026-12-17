import { buildCliProgram } from './program.js';

async function main(): Promise<void> {
  const program = buildCliProgram();
  await program.parseAsync(process.argv);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${message}\u000a`);
  process.exitCode = 1;
});
