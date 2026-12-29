import { build } from 'esbuild';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const outDir = resolve(rootDir, 'dist-electron');

mkdirSync(outDir, { recursive: true });

// Ensure dist-electron/*.js files are treated as CommonJS even though root package.json is "type": "module"
writeFileSync(
  resolve(outDir, 'package.json'),
  JSON.stringify({ type: 'commonjs' }, null, 2) + '\n',
  'utf8',
);

const sharedConfig = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: true,
  logLevel: 'info',
};

await Promise.all([
  build({
    ...sharedConfig,
    entryPoints: [resolve(rootDir, 'electron/main.ts')],
    outfile: resolve(outDir, 'main.js'),
    external: ['electron'],
  }),
  build({
    ...sharedConfig,
    entryPoints: [resolve(rootDir, 'electron/preload.ts')],
    outfile: resolve(outDir, 'preload.js'),
    external: ['electron'],
  }),
  build({
    ...sharedConfig,
    entryPoints: [resolve(rootDir, 'src/server.ts')],
    outfile: resolve(outDir, 'server.js'),
    external: ['electron'],
  }),
  build({
    ...sharedConfig,
    entryPoints: [resolve(rootDir, 'src/cli.ts')],
    outfile: resolve(outDir, 'cli.js'),
    external: ['electron'],
    banner: {
      js: '#!/usr/bin/env node',
    },
  }),
]);
