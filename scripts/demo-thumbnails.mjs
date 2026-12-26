#!/usr/bin/env node
/**
 * Draws the thumbnails of the demos seed-demos.py publishes: spa/chaox/public/examples/<example>.png, one per example in
 * runtime/examples/, which seed-demos.py uploads with each demo. Each is the last frame of a run of the example (its
 * default parameters, seed 1), drawn by @chaox/player's exportImage as the web app draws a simulation's thumbnail
 * (dark theme, 800 x 500, smaller when the PNG would be over the API's 256 KiB). An example that calls the language
 * model is drawn from its recorded answers (<example>.llm.jsonl next to it), or left out without them.
 *
 *     node scripts/demo-thumbnails.mjs [--only STEM]...
 *
 * Needs uv (the examples run with the runtime's CLI) and the player's build with its Playwright and Chromium:
 * `cd player && npm ci && npm run build && npx playwright install chromium` (or CHROME=/path/to/chrome). Run it after
 * adding or changing an example; scripts/test_seed_demos.py checks that every example has a thumbnail the API takes.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const examples = join(root, 'runtime', 'examples');
const out = join(root, 'spa', 'chaox', 'public', 'examples');
const bundle = join(root, 'player', 'dist', 'player.js');
const ORIGIN = 'https://thumbnails.test';
/** The web app's sizes and cap (spa/chaox/src/app/features/simulations/thumbnail.ts). */
const SIZES = [
  [800, 500],
  [640, 400],
  [480, 300],
];
const MAX_BYTES = 256 * 1024;
const LLM_CALL = /\bcx\s*\.\s*llm(?:_batch)?\s*\(/;

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>thumbnails</title></head>
<body style="margin:0;background:#080b11">
<div id="app" style="width:800px;height:500px;overflow:hidden"></div>
<script type="module">import * as P from './player.js'; window.P = P; window.ready = true;</script>
</body></html>`;

function parseArgs(argv) {
  const only = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--only' && argv[i + 1]) only.push(argv[++i]);
    else if (argv[i] === '-h' || argv[i] === '--help') {
      console.log('usage: node scripts/demo-thumbnails.mjs [--only STEM]...');
      process.exit(0);
    } else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return only;
}

function files(dir) {
  const found = {};
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const path = join(d, name);
      if (statSync(path).isDirectory()) walk(path);
      else found[relative(dir, path).split('\\').join('/')] = readFileSync(path);
    }
  };
  walk(dir);
  return found;
}

/** Runs an example with the runtime's CLI into `dir`; false when it can't be drawn here (it calls the model). */
function record(path, dir) {
  const stem = basename(path, '.py');
  const args = ['run', '-q', '--project', join(root, 'runtime'), 'chaox', 'run', path, '--seed', '1'];
  args.push('--out', dir, '--quiet');
  if (LLM_CALL.test(readFileSync(path, 'utf8'))) {
    const replay = join(examples, `${stem}.llm.jsonl`);
    if (!existsSync(replay)) return false;
    args.push('--llm-replay', replay);
  }
  execFileSync('uv', args, { stdio: ['ignore', 'ignore', 'inherit'] });
  return true;
}

async function main() {
  const only = parseArgs(process.argv.slice(2));
  if (!existsSync(bundle)) throw new Error('player/dist/player.js is missing: cd player && npm ci && npm run build');
  const { chromium } = createRequire(join(root, 'player', 'package.json'))('playwright');
  const stems = readdirSync(examples)
    .filter((name) => name.endsWith('.py'))
    .map((name) => basename(name, '.py'))
    .filter((stem) => only.length === 0 || only.includes(stem))
    .sort();
  const unknown = only.filter((stem) => !stems.includes(stem));
  if (unknown.length > 0) throw new Error(`no such example: ${unknown.join(', ')}`);

  const work = mkdtempSync(join(tmpdir(), 'chaox-thumbnails-'));
  const runs = {};
  try {
    for (const stem of stems) {
      const dir = join(work, stem);
      if (record(join(examples, `${stem}.py`), dir)) runs[stem] = files(dir);
      else console.log(`${stem}: left out (calls the language model and has no ${stem}.llm.jsonl)`);
    }

    const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 500 } });
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.route(`${ORIGIN}/**`, (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/') return route.fulfill({ contentType: 'text/html', body: PAGE });
        if (path === '/player.js') return route.fulfill({ contentType: 'text/javascript', body: readFileSync(bundle) });
        const match = /^\/runs\/([a-z0-9_]+)\/(.+)$/.exec(path);
        const file = match && runs[match[1]]?.[match[2]];
        return file ? route.fulfill({ body: file }) : route.fulfill({ status: 404, body: 'not found' });
      });
      await page.goto(`${ORIGIN}/`);
      await page.waitForFunction(() => window.ready === true);

      mkdirSync(out, { recursive: true });
      for (const stem of Object.keys(runs)) {
        const png = await page.evaluate(
          async ({ stem, sizes, max }) => {
            const container = document.getElementById('app');
            const player = new window.P.Player(container, { theme: 'dark', sceneOnly: true, lowMemory: true });
            try {
              await player.loadRecording(window.P.recordingFromUrl(`/runs/${stem}/`));
              const panels = player.panels.some((panel) => panel.kind === 'spatial') ? 'spatial' : 'all';
              for (const [width, height] of sizes) {
                const blob = await player.exportImage({ width, height, panels });
                if (blob.size <= max) {
                  const bytes = new Uint8Array(await blob.arrayBuffer());
                  let text = '';
                  for (let i = 0; i < bytes.length; i += 0x8000)
                    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
                  return { base64: btoa(text), width, height };
                }
              }
              return null;
            } finally {
              player.destroy();
            }
          },
          { stem, sizes: SIZES, max: MAX_BYTES }
        );
        if (errors.length > 0) throw new Error(`${stem}: the page failed: ${errors.join('; ')}`);
        if (!png) throw new Error(`${stem}: its last frame is too detailed for a ${MAX_BYTES}-byte thumbnail`);
        const bytes = Buffer.from(png.base64, 'base64');
        writeFileSync(join(out, `${stem}.png`), bytes);
        console.log(`${stem}: ${png.width} x ${png.height}, ${Math.round(bytes.length / 1024)} KiB`);
      }
    } finally {
      await browser.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`demo-thumbnails: ${error.message ?? error}`);
  process.exit(1);
});
