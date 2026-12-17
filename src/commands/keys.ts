import { readFileSync } from 'node:fs';
import type { Command } from 'commander';

import { fingerprintKey } from '../crypto.js';
import { promptSecret, readStdinTrimmed } from '../prompt.js';
import { isInvalidApiKeyResponse } from '../retry.js';
import { openGatewayRuntime } from '../runtime.js';
import type { UpstreamKeyRecord } from '../store.js';
import type { CommandContext } from './serve.js';

const DEFAULT_UPSTREAM_BASE_URL = 'https://generativelanguage.googleapis.com';

function resolveUpstreamKey(
  keys: readonly UpstreamKeyRecord[],
  idOrLabel: string
): UpstreamKeyRecord {
  const byId = keys.find((k) => k.id === idOrLabel);
  if (byId) {
    return byId;
  }

  const byLabel = keys.filter((k) => k.label === idOrLabel);
  if (byLabel.length === 1 && byLabel[0]) {
    return byLabel[0];
  }
  if (byLabel.length > 1) {
    throw new Error(
      `Multiple upstream keys match label "${idOrLabel}"; specify the key ID instead`
    );
  }
  throw new Error(`Upstream key not found: ${idOrLabel}`);
}

function parseTier(raw: string): number {
  const tier = Number.parseInt(raw, 10);
  if (!Number.isInteger(tier) || tier < 1) {
    throw new Error(`Tier must be an integer >= 1 (got "${raw}")`);
  }
  return tier;
}

function extractKeysFromEnvText(content: string): Array<{ label: string; apiKey: string }> {
  const results: Array<{ label: string; apiKey: string }> = [];
  const lines = content
    .split('\u000a')
    .map((line) => (line.endsWith('\u000d') ? line.slice(0, -1) : line));

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) {
      continue;
    }

    const varName = line
      .slice(0, eqIdx)
      .replace(/^export\s+/, '')
      .trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }

    if (!val) {
      continue;
    }

    if (varName === 'GEMINI_API_KEYS') {
      const parts = val
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      for (const [idx, part] of parts.entries()) {
        const pairEq = part.indexOf('=');
        if (pairEq > 0) {
          const label = part.slice(0, pairEq).trim();
          const apiKey = part.slice(pairEq + 1).trim();
          if (apiKey) {
            results.push({ label: label || `env-${idx + 1}`, apiKey });
            continue;
          }
        }
        results.push({ label: `env-${idx + 1}`, apiKey: part });
      }
      continue;
    }

    if (
      varName === 'GEMINI_API_KEY' ||
      varName === 'GOOGLE_API_KEY' ||
      varName.startsWith('GEMINI_API_KEY_')
    ) {
      results.push({ label: varName.toLowerCase(), apiKey: val });
    }
  }

  return results;
}

export function registerKeysCommand(program: Command, ctx: CommandContext): void {
  const keysCmd = program
    .command('keys')
    .description('Manage upstream Gemini API keys and client keys');

  keysCmd
    .command('add')
    .description('Add an upstream Gemini API key safely (via prompt or --stdin)')
    .argument('[unexpected...]', 'Do not pass API keys as positional arguments')
    .option('-l, --label <name>', 'Human-friendly label for the key')
    .option('-p, --project <id>', 'GCP project group label for load balancing', 'default')
    .option('-t, --tier <number>', 'Priority tier (1 = highest priority)', '1')
    .option('--stdin', 'Read API key from stdin', false)
    .action(
      async (
        unexpected: string[],
        opts: { label?: string; project: string; tier: string; stdin: boolean }
      ) => {
        if (unexpected.length > 0) {
          throw new Error(
            'Do not pass API keys as CLI arguments (they leak into shell history). Use --stdin or interactive prompt.'
          );
        }

        const apiKey = opts.stdin
          ? await readStdinTrimmed()
          : await promptSecret('Enter Gemini API key');

        if (!apiKey) {
          throw new Error('API key cannot be empty');
        }

        const tier = parseTier(opts.tier);
        const runtime = openGatewayRuntime({ dataDir: ctx.getDataDir() });
        try {
          const existingCount = runtime.store.listUpstreamKeys().length;
          const label = opts.label?.trim() || `key-${existingCount + 1}`;
          const created = runtime.store.addUpstreamKey({
            label,
            project: opts.project,
            tier,
            apiKey,
            masterKey: runtime.masterKey,
          });
          process.stdout.write(
            `Added upstream key "${created.label}" (${created.keyPreview}, tier=${created.tier}, project=${created.project}, id=${created.id})\u000a`
          );
        } finally {
          runtime.close();
        }
      }
    );

  keysCmd
    .command('import')
    .description('Import Gemini API keys from a .env file')
    .requiredOption('-f, --env-file <path>', 'Path to .env file')
    .option('-p, --project <id>', 'GCP project group label', 'default')
    .option('-t, --tier <number>', 'Priority tier', '1')
    .action((opts: { envFile: string; project: string; tier: string }) => {
      const content = readFileSync(opts.envFile, 'utf8');
      const discovered = extractKeysFromEnvText(content);
      if (discovered.length === 0) {
        process.stdout.write('No GEMINI_API_KEY / GOOGLE_API_KEY entries found\u000a');
        return;
      }

      const tier = parseTier(opts.tier);
      const runtime = openGatewayRuntime({ dataDir: ctx.getDataDir() });
      try {
        let addedCount = 0;
        let skippedCount = 0;

        for (const item of discovered) {
          const fp = fingerprintKey(item.apiKey);
          if (runtime.store.getUpstreamKeyByFingerprint(fp)) {
            skippedCount++;
            continue;
          }
          const created = runtime.store.addUpstreamKey({
            label: item.label,
            project: opts.project,
            tier,
            apiKey: item.apiKey,
            masterKey: runtime.masterKey,
          });
          addedCount++;
          process.stdout.write(`Imported "${created.label}" (${created.keyPreview})\u000a`);
        }

        process.stdout.write(`Import complete: ${addedCount} added, ${skippedCount} skipped\u000a`);
      } finally {
        runtime.close();
      }
    });

  keysCmd
    .command('ls')
    .description('List configured upstream keys and active cooldowns')
    .option('--json', 'Output JSON', false)
    .action((opts: { json: boolean }) => {
      const runtime = openGatewayRuntime({ dataDir: ctx.getDataDir() });
      try {
        const keys = runtime.store.listUpstreamKeys();
        const cooldowns = runtime.store.getActiveCooldowns();

        if (opts.json) {
          process.stdout.write(`${JSON.stringify({ keys, cooldowns }, null, 2)}\u000a`);
          return;
        }

        if (keys.length === 0) {
          process.stdout.write(
            'No upstream keys configured. Run "gemini-gateway keys add" to add one.\u000a'
          );
          return;
        }

        for (const k of keys) {
          const keyCooldowns = cooldowns.filter((c) => c.keyId === k.id);
          const status = k.invalidReason
            ? `INVALID (${k.invalidReason})`
            : k.enabled
              ? keyCooldowns.length > 0
                ? `COOLDOWN (${keyCooldowns.map((c) => c.model).join(', ')})`
                : 'ACTIVE'
              : 'DISABLED';
          process.stdout.write(
            `${k.id}  ${k.label}  ${k.keyPreview}  tier=${k.tier}  project=${k.project}  ${status}\u000a`
          );
        }
      } finally {
        runtime.close();
      }
    });

  keysCmd
    .command('rm')
    .description('Remove an upstream key by ID or label')
    .argument('<idOrLabel>', 'Key ID or unique label')
    .action((idOrLabel: string) => {
      const runtime = openGatewayRuntime({ dataDir: ctx.getDataDir() });
      try {
        const target = resolveUpstreamKey(runtime.store.listUpstreamKeys(), idOrLabel);
        runtime.store.removeUpstreamKey(target.id);
        process.stdout.write(`Removed upstream key "${target.label}" (${target.id})\u000a`);
      } finally {
        runtime.close();
      }
    });

  keysCmd
    .command('enable')
    .description('Enable an upstream key and clear any invalid quarantine reason')
    .argument('<idOrLabel>', 'Key ID or unique label')
    .action((idOrLabel: string) => {
      const runtime = openGatewayRuntime({ dataDir: ctx.getDataDir() });
      try {
        const target = resolveUpstreamKey(runtime.store.listUpstreamKeys(), idOrLabel);
        runtime.store.setUpstreamKeyEnabled(target.id, true);
        runtime.store.setUpstreamKeyInvalidReason(target.id, null);
        runtime.store.clearCooldown(target.id);
        process.stdout.write(`Enabled upstream key "${target.label}" (${target.id})\u000a`);
      } finally {
        runtime.close();
      }
    });

  keysCmd
    .command('disable')
    .description('Disable an upstream key')
    .argument('<idOrLabel>', 'Key ID or unique label')
    .action((idOrLabel: string) => {
      const runtime = openGatewayRuntime({ dataDir: ctx.getDataDir() });
      try {
        const target = resolveUpstreamKey(runtime.store.listUpstreamKeys(), idOrLabel);
        runtime.store.setUpstreamKeyEnabled(target.id, false);
        process.stdout.write(`Disabled upstream key "${target.label}" (${target.id})\u000a`);
      } finally {
        runtime.close();
      }
    });

  keysCmd
    .command('test')
    .description('Probe upstream keys against GET /v1beta/models')
    .argument('[idOrLabel]', 'Optional key ID or label')
    .option('--upstream <url>', 'Override upstream Gemini API base URL', DEFAULT_UPSTREAM_BASE_URL)
    .action(async (idOrLabel: string | undefined, opts: { upstream: string }) => {
      const runtime = openGatewayRuntime({ dataDir: ctx.getDataDir() });
      try {
        const allKeys = runtime.store.listUpstreamKeys();
        const targets = idOrLabel ? [resolveUpstreamKey(allKeys, idOrLabel)] : allKeys;
        if (targets.length === 0) {
          process.stdout.write('No upstream keys configured\u000a');
          return;
        }

        const baseUrl = opts.upstream.replace(/\/+$/, '');
        let hasFailure = false;

        for (const key of targets) {
          const secret = runtime.store.decryptUpstreamKey(key.id, runtime.masterKey);
          if (!secret) {
            process.stdout.write(
              `${key.label} (${key.keyPreview}): ERROR (could not decrypt)\u000a`
            );
            hasFailure = true;
            continue;
          }

          try {
            const res = await fetch(`${baseUrl}/v1beta/models`, {
              headers: { 'x-goog-api-key': secret },
              signal: AbortSignal.timeout(10_000),
            });

            if (res.ok) {
              runtime.store.setUpstreamKeyInvalidReason(key.id, null);
              process.stdout.write(`${key.label} (${key.keyPreview}): OK\u000a`);
            } else if (res.status === 429) {
              process.stdout.write(`${key.label} (${key.keyPreview}): RATE_LIMITED (429)\u000a`);
            } else {
              const errorBody = await res.text().catch(() => '');
              if (isInvalidApiKeyResponse(res.status, errorBody)) {
                runtime.store.setUpstreamKeyInvalidReason(key.id, `HTTP ${res.status}`);
                process.stdout.write(
                  `${key.label} (${key.keyPreview}): INVALID (${res.status})\u000a`
                );
              } else {
                process.stdout.write(`${key.label} (${key.keyPreview}): HTTP_${res.status}\u000a`);
              }
              hasFailure = true;
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Network error';
            process.stdout.write(`${key.label} (${key.keyPreview}): ERROR (${msg})\u000a`);
            hasFailure = true;
          }
        }

        if (hasFailure) {
          process.exitCode = 1;
        }
      } finally {
        runtime.close();
      }
    });

  const clientCmd = keysCmd.command('client').description('Manage gateway virtual client tokens');

  clientCmd
    .command('add')
    .description('Mint a new virtual client token (gw_...)')
    .option('-l, --label <name>', 'Client label', 'client')
    .action((opts: { label: string }) => {
      const runtime = openGatewayRuntime({ dataDir: ctx.getDataDir() });
      try {
        const created = runtime.store.addClientKey({ label: opts.label });
        process.stdout.write(
          `Created client key "${created.record.label}" (id=${created.record.id})\u000a` +
            `Token (save now, shown once): ${created.token}\u000a`
        );
      } finally {
        runtime.close();
      }
    });

  clientCmd
    .command('ls')
    .description('List virtual client keys')
    .option('--json', 'Output JSON', false)
    .action((opts: { json: boolean }) => {
      const runtime = openGatewayRuntime({ dataDir: ctx.getDataDir() });
      try {
        const clients = runtime.store.listClientKeys();
        if (opts.json) {
          process.stdout.write(`${JSON.stringify(clients, null, 2)}\u000a`);
          return;
        }
        if (clients.length === 0) {
          process.stdout.write('No client keys configured\u000a');
          return;
        }
        for (const c of clients) {
          process.stdout.write(`${c.id}  ${c.label}  ${c.enabled ? 'ACTIVE' : 'DISABLED'}\u000a`);
        }
      } finally {
        runtime.close();
      }
    });

  clientCmd
    .command('rm')
    .description('Remove a virtual client key by ID')
    .argument('<id>', 'Client key ID')
    .action((id: string) => {
      const runtime = openGatewayRuntime({ dataDir: ctx.getDataDir() });
      try {
        const removed = runtime.store.removeClientKey(id);
        if (!removed) {
          throw new Error(`Client key not found: ${id}`);
        }
        process.stdout.write(`Removed client key ${id}\u000a`);
      } finally {
        runtime.close();
      }
    });
}
