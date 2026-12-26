#!/usr/bin/env node
// Load times and step rates of the player page in headless Chromium (Playwright's bundled browser).
//
//   npm run measure              (after npm run vendor && npm run build)
//
// For each network (unthrottled localhost, and 20 Mbit/s with 40 ms latency through the test server's
// simulated link) and each simulation (numpy only; scipy + networkx), it loads the page in a fresh browser
// context (cold: empty HTTP cache) and again in the same context (warm), and reports the median time from
// creating the iframe to:
//   ready        the page's `ready` message (page script running)
//   runtime      Pyodide and chaox (with numpy) loaded in the worker
//   packages     the packages the source imports loaded too: the simulation's own code starts
//   first frame  the setup frame shown in the player (packages the source imports loaded, setup run)
// Then it measures a reset with new params (a new run in a fresh worker): right after the run started, while
// the spare worker is still loading, and once it is warm. And it runs the boids example as fast as the page
// takes frames and reports steps per second.
//
//   SANDBOX_DIST=<dir>       measures that build instead of dist/
//   MEASURE_COMPARE=<dir>    also measures the load times of that build, taking turns with this one (so both see
//                            the same machine load), e.g. a copy of dist/ from before a change
//   MEASURE_REPEATS=<n>      repetitions (default 3)

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = 17717;
const BASE = `http://127.0.0.1:${PORT}`;
const REPEATS = Number(process.env.MEASURE_REPEATS ?? 3);
const builds = [
  { name: 'this build', port: PORT, env: {} },
  ...(process.env.MEASURE_COMPARE ? [{ name: 'compared', port: 17710, env: { SANDBOX_DIST: process.env.MEASURE_COMPARE } }] : []),
];

const sims = {
  'numpy only (boids)': readFileSync(join(HERE, 'sims', 'boids.py'), 'utf8'),
  'scipy + networkx': readFileSync(join(HERE, 'sims', 'scipy_networkx.py'), 'utf8'),
};
const networks = {
  unthrottled: {},
  '20 Mbit/s, 40 ms': { SANDBOX_THROTTLE_MBPS: '20', SANDBOX_LATENCY_MS: '40' },
};

async function startServer(env, port = PORT) {
  const server = spawn(process.execPath, [join(HERE, 'server.mjs')], {
    env: { ...process.env, ...env, SANDBOX_TEST_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    server.stdout.once('data', resolve);
    server.once('exit', reject);
  });
  return server;
}

async function loadOnce(page, source, load = {}, base = BASE) {
  await page.goto(`${base}/host/index.html`);
  await page.waitForFunction(() => 'host' in window);
  await page.evaluate(([s, l]) => window.host.startAndLoad(s, l), [source, load]);
  await page.waitForFunction(
    () => window.host.received.some((m) => m.type === 'status' && ['ready', 'failed'].includes(m.status)),
    null,
    { timeout: 180_000, polling: 20 },
  );
  const host = await page.evaluate(() => ({
    origin: performance.timeOrigin,
    started: window.host.startedAt,
    messages: window.host.received,
  }));
  const failed = host.messages.find((m) => m.type === 'status' && m.status === 'failed');
  if (failed) throw new Error(`the simulation failed: ${JSON.stringify(failed.error)}`);
  const frame = page.frames().find((f) => f.url().includes('/player/'));
  const marks = await frame.evaluate(() =>
    Object.fromEntries(performance.getEntriesByType('mark').map((m) => [m.name, performance.timeOrigin + m.startTime])),
  );
  const start = host.origin + host.started;
  return {
    ready: host.messages.find((m) => m.type === 'ready').at - host.started,
    runtime: marks['chaox:runtime-loaded'] - start,
    packages: marks['chaox:busy'] - start,
    'first frame': marks['chaox:first-frame'] - start,
  };
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

function summarize(runs) {
  return Object.fromEntries(Object.keys(runs[0]).map((key) => [key, Math.round(median(runs.map((r) => r[key])))]));
}

async function measureLoads(browser) {
  const rows = [];
  for (const [network, env] of Object.entries(networks)) {
    const servers = [];
    for (const build of builds) servers.push(await startServer({ ...env, ...build.env }, build.port));
    try {
      for (const [name, source] of Object.entries(sims)) {
        const runs = Object.fromEntries(builds.map((build) => [build.name, { cold: [], warm: [] }]));
        for (let i = 0; i < REPEATS; i++) {
          for (const build of builds) {
            const context = await browser.newContext();
            const page = await context.newPage();
            const base = `http://127.0.0.1:${build.port}`;
            runs[build.name].cold.push(await loadOnce(page, source, {}, base));
            runs[build.name].warm.push(await loadOnce(page, source, {}, base));
            await context.close();
          }
        }
        for (const build of builds) {
          const label = builds.length > 1 ? { build: build.name } : {};
          rows.push({ network, simulation: name, ...label, load: 'cold', ...summarize(runs[build.name].cold) });
          rows.push({ network, simulation: name, ...label, load: 'warm', ...summarize(runs[build.name].warm) });
        }
        console.error(`measured ${network} / ${name}`);
      }
    } finally {
      for (const server of servers) server.kill();
    }
  }
  return rows;
}

async function measureReset(browser, waitMs) {
  const server = await startServer({});
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loadOnce(page, sims['numpy only (boids)'], { seed: 1 });
    await page.waitForTimeout(waitMs);
    const result = await page.evaluate(async () => {
      const sent = performance.now();
      const count = window.host.received.length;
      window.host.send({ type: 'control', action: 'reset', params: { n: 200 } });
      while (!window.host.received.slice(count).some((m) => m.type === 'status' && m.status === 'ready')) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return window.host.received.slice(count).find((m) => m.type === 'status' && m.status === 'ready').at - sent;
    });
    await context.close();
    return Math.round(result);
  } finally {
    server.kill();
  }
}

async function measureSteps(browser, n) {
  const server = await startServer({});
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loadOnce(page, sims['numpy only (boids)'], { params: { n }, settings: { steps: 100000 }, seed: 1 });
    // As fast as the page takes frames (speed 0), then count steps over 10 seconds.
    await page.evaluate(() => window.host.send({ type: 'control', action: 'speed', value: 0 }));
    await page.evaluate(() => window.host.send({ type: 'control', action: 'play' }));
    await page.waitForTimeout(3000);
    const step = () =>
      page.evaluate(() => {
        const last = window.host.received.filter((m) => m.type === 'status').at(-1);
        return { step: last.step, at: last.at };
      });
    const a = await step();
    await page.waitForTimeout(10_000);
    const b = await step();
    await context.close();
    return { n, 'steps/s': Math.round(((b.step - a.step) / (b.at - a.at)) * 1000 * 10) / 10 };
  } finally {
    server.kill();
  }
}

const browser = await chromium.launch({ headless: true });
try {
  const loads = await measureLoads(browser);
  console.log('\nLoad times (ms, median of %d):', REPEATS);
  console.table(loads);
  const resets = [];
  for (let i = 0; i < REPEATS; i++) {
    resets.push({ 'spare loading': await measureReset(browser, 0), 'spare warm': await measureReset(browser, 8000) });
  }
  console.log('\nReset with new params to the new run\'s first frame (ms, median of %d), warm cache:', REPEATS);
  console.table([summarize(resets)]);
  const steps = [];
  for (const n of [300, 1000]) steps.push(await measureSteps(browser, n));
  console.log('\nBoids (numpy, all pairs), unthrottled, warm:');
  console.table(steps);
  console.log(JSON.stringify({ loads, resets: summarize(resets), steps }));
} finally {
  await browser.close();
}
