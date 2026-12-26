/**
 * Serves a test page, the built bundle and fixture recordings on a made-up origin through Playwright routes, so
 * the smoke tests need no server and no ports.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import type * as Api from '../../src/index';
import { buildRecording, liveFrame } from '../fixtures/encoder';
import { scenario } from '../fixtures/scenario';

// https: WebCodecs (the video exports) exists only in secure contexts.
export const ORIGIN = 'https://player.test';
const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const INTEROP = join(root, 'test/fixtures/interop');

const PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>player test</title>
<style>html, body { margin: 0; background: #080b11; }</style></head>
<body><div id="app"></div>
<script type="module">
  import * as P from './player.js';
  window.P = P;
  window.ready = true;
</script>
</body></html>`;

function files(dir: string): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const path = join(d, name);
      if (statSync(path).isDirectory()) walk(path);
      else out[relative(dir, path).split('\\').join('/')] = readFileSync(path);
    }
  };
  walk(dir);
  return out;
}

/** Recordings written by the runtime's CLI (scripts/interop-fixtures.sh), by example name. */
export const interopNames = existsSync(INTEROP)
  ? readdirSync(INTEROP).filter((name) => existsSync(join(INTEROP, name, 'run.json')))
  : [];

const sim = scenario(60);
const kitchen = buildRecording({ ...sim, framesPerChunk: 20, dt: 0.1 });
const broken = {
  ...kitchen,
  'frames/000001.cxf.gz': new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
};
const live = sim.frames.map((f) => {
  const { header, buffers } = liveFrame(f);
  return { header, buffers: buffers.map((b) => Buffer.from(b).toString('base64')) };
});

export async function openPlayerPage(page: Page): Promise<void> {
  const bundle = join(root, 'dist/player.js');
  if (!existsSync(bundle)) throw new Error('dist/player.js is missing: run `npm run build` first');
  const recordings: Record<string, Record<string, Uint8Array | Buffer>> = {
    kitchen,
    broken,
    ...Object.fromEntries(interopNames.map((name) => [`interop_${name}`, files(join(INTEROP, name))])),
  };
  await page.route(`${ORIGIN}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/' || path === '/index.html') return route.fulfill({ contentType: 'text/html', body: PAGE });
    if (path === '/player.js') return route.fulfill({ contentType: 'text/javascript', body: readFileSync(bundle) });
    if (path === '/live.json')
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ channels: sim.channels, frames: live }),
      });
    const match = /^\/runs\/([a-z_]+)\/(.+)$/.exec(path);
    const file = match && recordings[match[1]!]?.[match[2]!];
    if (file) return route.fulfill({ body: Buffer.from(file) });
    return route.fulfill({ status: 404, body: 'not found' });
  });
  await page.goto(`${ORIGIN}/index.html`);
  await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready === true);
}

declare global {
  interface Window {
    P: typeof Api;
    player: Api.Player;
    events: unknown[];
    paint: (selector: string) => { fraction: number; colors: number; width: number; height: number };
    find: (
      selector: string,
      rgb: [number, number, number],
      tolerance?: number,
    ) => { x: number; y: number; count: number } | null;
  }
}

/** Opens the page with a Player in #app, event recording and pixel helpers on window. */
export async function setup(page: Page, theme: 'dark' | 'light' = 'dark'): Promise<void> {
  await openPlayerPage(page);
  await page.evaluate((theme) => {
    window.events = [];
    window.player = new window.P.Player(document.getElementById('app')!, { theme });
    window.player.on('control', (c) => window.events.push({ control: c }));
    window.player.on('params', (v) => window.events.push({ params: v }));
    // Pixel statistics of a canvas: the share of pixels that differ clearly from the most common (background) color.
    const pixels = (selector: string): { data: Uint8ClampedArray; width: number; height: number } => {
      const canvas = document.querySelector<HTMLCanvasElement>(selector)!;
      const { width, height } = canvas;
      return { data: canvas.getContext('2d')!.getImageData(0, 0, width, height).data, width, height };
    };
    window.paint = (selector) => {
      const { data, width, height } = pixels(selector);
      const counts = new Map<number, number>();
      for (let i = 0; i < data.length; i += 4) {
        const key = (data[i]! << 16) | (data[i + 1]! << 8) | data[i + 2]!;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      const bg = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
      const [br, bgG, bb] = [(bg >> 16) & 255, (bg >> 8) & 255, bg & 255];
      let differ = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (Math.abs(data[i]! - br) + Math.abs(data[i + 1]! - bgG) + Math.abs(data[i + 2]! - bb) > 60) differ++;
      }
      return { fraction: differ / (width * height), colors: counts.size, width, height };
    };
    // Where pixels of a color are (their centroid), in canvas pixels.
    window.find = (selector, [r, g, b], tolerance = 24) => {
      const { data, width } = pixels(selector);
      let sx = 0;
      let sy = 0;
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (Math.abs(data[i]! - r) + Math.abs(data[i + 1]! - g) + Math.abs(data[i + 2]! - b) <= tolerance) {
          const p = i / 4;
          sx += p % width;
          sy += Math.floor(p / width);
          count++;
        }
      }
      return count ? { x: sx / count, y: sy / count, count } : null;
    };
  }, theme);
}
