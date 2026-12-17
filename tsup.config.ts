import { readFileSync } from 'node:fs';
import SourceMapSupportPlugin from 'esbuild-plugin-source-map';
import { defineConfig } from 'tsup';

const pkg = JSON.parse(readFileSync('./package.json', 'utf8')) as { version: string };

export default defineConfig({
  entry: { cli: 'src/cli.ts' },
  format: ['esm'],
  dts: false,
  sourcemap: true,
  clean: true,
  target: 'node24',
  outDir: 'dist',
  removeNodeProtocol: false,
  define: {
    __GATEWAY_VERSION__: JSON.stringify(pkg.version),
  },
  banner: {
    js: '#!/usr/bin/env node',
  },
  esbuildPlugins: [SourceMapSupportPlugin()],
});
