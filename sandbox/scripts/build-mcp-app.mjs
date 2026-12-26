#!/usr/bin/env node
// Builds the inline player for agent hosts, the MCP App (src/mcp-app.ts, CONTRACTS.md C14), two ways:
//
//   dist/mcp-app.js          for hosted servers: their ui://chaox/player page loads <PublicUrl>/player/mcp-app.js
//   one self-contained page  for `chaox mcp`: runtime/src/chaox/mcp/player.html, the script inlined
//
//   node scripts/build-mcp-app.mjs           dist/mcp-app.js (no vendored runtime needed)
//   node scripts/build-mcp-app.mjs --sync    also writes runtime/src/chaox/mcp/player.html
//   node scripts/build-mcp-app.mjs --check   fails if runtime/src/chaox/mcp/player.html isn't what this builds
//
// scripts/build.mjs builds dist/mcp-app.js with the rest of the player page. Both outputs bundle
// @chaox/player from player/dist, so build the player first.

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const SANDBOX = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = join(SANDBOX, '..');
const ENTRY = join(SANDBOX, 'src', 'mcp-app.ts');
export const PACKAGED_HTML = join(REPO, 'runtime', 'src', 'chaox', 'mcp', 'player.html');

const OPTIONS = { entryPoints: [ENTRY], bundle: true, format: 'iife', target: 'es2022', minify: true, logLevel: 'warning' };

/** dist/mcp-app.js (and its source map) for hosted servers. */
export async function buildMcpAppScript(outdir) {
  await esbuild.build({ ...OPTIONS, outfile: join(outdir, 'mcp-app.js'), sourcemap: 'linked', legalComments: 'linked' });
  // A gzip sibling from an earlier full build would be served (gzip_static) instead of the new script; the full
  // build (scripts/build.mjs) writes a fresh one.
  await rm(join(outdir, 'mcp-app.js.gz'), { force: true });
}

/** The self-contained page: the script inlined, nothing loaded from anywhere (its CSP can stay empty). */
export async function mcpAppHtml() {
  const result = await esbuild.build({ ...OPTIONS, write: false, legalComments: 'eof' });
  const script = result.outputFiles[0].text.trimEnd();
  // esbuild escapes "</script" in strings; make sure nothing could end the inline script early.
  if (/<\/script/i.test(script) || /<!--/.test(script)) throw new Error('the MCP App bundle contains </script or <!--');
  return [
    '<!doctype html>',
    '<!-- The Chaox inline player (MCP App, CONTRACTS.md C14). Generated from sandbox/src/mcp-app.ts by',
    '     sandbox/scripts/build-mcp-app.mjs --sync; do not edit. Apache-2.0. -->',
    '<html lang="en" data-theme="dark">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>Chaox player</title>',
    '</head>',
    '<body>',
    '<main id="app"></main>',
    `<script>${script}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

async function main(args) {
  const html = await mcpAppHtml();
  if (args.includes('--check')) {
    const current = await readFile(PACKAGED_HTML, 'utf8').catch(() => '');
    if (current !== html) {
      console.error(
        '[build-mcp-app] runtime/src/chaox/mcp/player.html is out of date: run `npm run build:mcp-app -- --sync` in sandbox/',
      );
      process.exit(1);
    }
    console.log('[build-mcp-app] runtime/src/chaox/mcp/player.html is up to date');
    return;
  }
  const dist = join(SANDBOX, 'dist');
  await mkdir(dist, { recursive: true });
  await buildMcpAppScript(dist);
  // Not in dist/: under /player/ the page's CSP (no inline scripts) would block it anyway.
  if (args.includes('--sync')) await writeFile(PACKAGED_HTML, html);
  const synced = args.includes('--sync') ? `, runtime/src/chaox/mcp/player.html (${(html.length / 1024).toFixed(0)} KB)` : '';
  console.log(`[build-mcp-app] dist/mcp-app.js${synced}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[build-mcp-app] ${error.stack ?? error}`);
    process.exit(1);
  });
}
