import esbuild from 'esbuild';
import path from 'node:path';
import fs from 'node:fs';

const outDir = path.resolve(process.cwd(), 'dist-electron');
fs.mkdirSync(outDir, { recursive: true });

await Promise.all([
  esbuild.build({
    entryPoints: [path.resolve(process.cwd(), 'electron/main.ts')],
    outfile: path.join(outDir, 'main.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    external: ['electron'],
    sourcemap: false,
  }),
  esbuild.build({
    entryPoints: [path.resolve(process.cwd(), 'electron/preload.ts')],
    outfile: path.join(outDir, 'preload.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    external: ['electron'],
    sourcemap: false,
  }),
]);

console.info('[electron:compile] Compiled dist-electron/main.cjs and dist-electron/preload.cjs');
