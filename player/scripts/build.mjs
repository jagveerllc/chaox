// Builds dist/: player.js (one ES module, no dependencies), player.d.ts (+ types/), player.css.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

await esbuild.build({
  entryPoints: [join(root, 'src/index.ts')],
  outfile: join(dist, 'player.js'),
  bundle: true,
  format: 'esm',
  target: 'es2022',
  platform: 'browser',
  minify: true,
  sourcemap: true,
  legalComments: 'none',
  banner: { js: `/*! @chaox/player ${version} | Apache-2.0 */` },
  logLevel: 'warning',
});

// The stylesheet, for pages that link it instead of letting the Player inject it.
const styles = await esbuild.build({
  entryPoints: [join(root, 'src/ui/styles.ts')],
  bundle: true,
  format: 'esm',
  write: false,
});
const { CSS } = await import(
  `data:text/javascript;base64,${Buffer.from(styles.outputFiles[0].text).toString('base64')}`
);
writeFileSync(join(dist, 'player.css'), `/*! @chaox/player ${version} | Apache-2.0 */\n${CSS.trim()}\n`);

execFileSync(
  process.execPath,
  [join(root, 'node_modules/typescript/bin/tsc'), '-p', join(root, 'tsconfig.build.json')],
  {
    stdio: 'inherit',
  },
);
writeFileSync(join(dist, 'player.d.ts'), "export * from './types/index';\n");

const size = readFileSync(join(dist, 'player.js')).length;
console.log(`dist/player.js ${(size / 1024).toFixed(1)} KB, dist/player.css, dist/player.d.ts`);
