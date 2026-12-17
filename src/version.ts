import { readFileSync } from 'node:fs';

declare const __GATEWAY_VERSION__: string | undefined;

function readPackageVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const GATEWAY_VERSION: string =
  typeof __GATEWAY_VERSION__ !== 'undefined' ? __GATEWAY_VERSION__ : readPackageVersion();
