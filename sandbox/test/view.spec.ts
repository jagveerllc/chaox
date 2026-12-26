// `chaox view` (runtime/src/chaox/_view.py) serving real recordings to Chromium: the list of runs, the player
// page (runtime/src/chaox/mcp/player.html, built from src/mcp-app.ts) replaying a run with its files fetched as
// it needs them, in an opaque origin. Needs uv (the runtime's environment, numpy only); skipped without it.

import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

const RUNTIME = fileURLToPath(new URL('../../runtime/', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/mcp-run/', import.meta.url));
const BOIDS = fileURLToPath(new URL('../../runtime/examples/boids.py', import.meta.url));
// `chaox view`'s own port: two below the test server's by default, or SANDBOX_VIEW_PORT.
const PORT = Number(process.env.SANDBOX_VIEW_PORT ?? Number(process.env.SANDBOX_TEST_PORT ?? 17715) - 2);
const hasUv = spawnSync('uv', ['--version']).status === 0;
const chaox = (args: string[]) => ['run', '--no-dev', '--quiet', '--project', RUNTIME, 'chaox', ...args];

test.describe.configure({ mode: 'serial', timeout: 180_000 });
test.skip(!hasUv, 'needs uv to run chaox');

let dir = '';
let server: ChildProcess | null = null;
let url = '';

test.beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'chaox-view-'));
  const runs = join(dir, '.chaox', 'runs');
  // A boids run long enough for two frame chunks, and the recording `chaox run` made for the MCP App tests.
  const made = spawnSync('uv', chaox(['run', BOIDS, '--steps', '150', '--seed', '4', '--dt', '0.5', '--change', '120:radius=5.0', '--out', join(runs, '20261106-120000-boids'), '--quiet']), {
    encoding: 'utf8',
  });
  expect(made.status, made.stderr).toBe(0);
  cpSync(FIXTURE, join(runs, '20261106-110000-fixture'), { recursive: true });
  server = spawn('uv', chaox(['view', dir, '--port', String(PORT), '--no-browser']), { stdio: ['ignore', 'pipe', 'pipe'] });
  url = await new Promise<string>((resolve, reject) => {
    let out = '';
    server!.stdout!.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      const match = /http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]+\//.exec(out);
      if (match) resolve(match[0]);
    });
    server!.once('exit', (code) => reject(new Error(`chaox view exited (${code}): ${out}`)));
  });
});

test.afterAll(async () => {
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server!.once('exit', resolve));
    server.kill('SIGINT');
    await exited;
  }
  rmSync(dir, { recursive: true, force: true });
});

test('the list links every run, and a run replays with its files fetched as the player needs them', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(new URL(request.url()).pathname.replace(new URL(url).pathname, '/')));
  await page.goto(url);
  await expect(page.locator('tbody tr')).toHaveCount(2);
  await expect(page.locator('tbody tr').first()).toContainText('boids.py');
  await page.locator('a', { hasText: '20261106-120000-boids' }).click();

  await expect(page).toHaveTitle(/20261106-120000-boids/);
  await expect(page.locator('.cxa-status')).toHaveText('completed');
  await expect(page.locator('.cxa-meta')).toContainText('150 of 150 steps');
  await expect(page.locator('canvas').first()).toBeVisible();
  const run = '/r/.chaox/runs/20261106-120000-boids/';
  await expect.poll(() => requests).toContain(`${run}frames/000000.cxf.gz`);
  // Lazy: the second chunk (frames 100 to 150) only once the playback gets there.
  expect(requests).not.toContain(`${run}frames/000001.cxf.gz`);
  await page.getByRole('slider', { name: 'Frame' }).fill('150');
  await expect.poll(() => requests).toContain(`${run}frames/000001.cxf.gz`);
  await expect(page.getByRole('slider', { name: 'Frame' })).toHaveAttribute('aria-valuetext', /step 150 \/ 150/);
  // Nothing but the run's own files was asked for.
  for (const path of requests.filter((p) => p.startsWith('/r/'))) {
    expect(path).toMatch(/^\/r\/\.chaox\/runs\/20261106-120000-boids\/(?:|run\.json|metrics\.csv|logs\.jsonl|sim\.py|frames\/\d{6}\.cxf\.gz)$/);
  }

  // The params form can't run Python here: it says how to run it again on this machine.
  await page.locator('input[type=number]').first().fill('80');
  await page.locator('input[type=number]').first().press('Enter');
  await expect(page.locator('.cxa-notice')).toContainText(
    /chaox run \S+\/20261106-120000-boids\/sim\.py -p n=80 .*--seed 4 --steps 150 --dt 0\.5 --change 120:radius=5 Add --data and the directory of its data files \(cities\.csv\)\.$/,
  );

  await page.locator('a', { hasText: 'All runs' }).click();
  await expect(page.locator('tbody tr')).toHaveCount(2);
});

test('the pages have an opaque origin, and nothing answers without the token', async ({ page }) => {
  await page.goto(`${url}r/.chaox/runs/20261106-110000-fixture/`);
  await expect(page.locator('.cxa-status')).toHaveText('completed');
  expect(await page.evaluate(() => origin)).toBe('null');
  expect(await page.evaluate(() => {
    try {
      return document.cookie;
    } catch {
      return 'blocked';
    }
  })).toBe('blocked');
  expect(await page.evaluate(() => {
    try {
      return typeof localStorage.length;
    } catch {
      return 'blocked';
    }
  })).toBe('blocked');
  const origin = new URL(url).origin;
  expect((await page.request.get(`${origin}/`)).status()).toBe(404);
  expect((await page.request.get(`${origin}/wrong-token/`)).status()).toBe(404);
  expect((await page.request.post(`${url}r/.chaox/runs/20261106-110000-fixture/run.json`)).status()).toBe(405);
});

// `chaox view --watch sim.py`: a run on each save of the file, and the open page goes to it by itself.
test.describe('chaox view --watch', () => {
  let watchDir = '';
  let watcher: ChildProcess | null = null;
  let watchUrl = '';
  let output = '';
  const sim = (sigma: number) =>
    [
      'import chaox as cx',
      '',
      'params = cx.params(n=cx.integer(5, min=1, max=50))',
      '',
      'def setup(sim):',
      '    sim.x = 0.0',
      '',
      'def step(sim, dt):',
      `    sim.x += sim.rng.normal(0, ${sigma}) * sim.params.n`,
      '    cx.metric("x", sim.x)',
      '',
    ].join('\n');

  test.beforeAll(async () => {
    watchDir = mkdtempSync(join(tmpdir(), 'chaox-watch-'));
    writeFileSync(join(watchDir, 'walk.py'), sim(1));
    watcher = spawn('uv', chaox(['view', '--watch', 'walk.py', '-p', 'n=7', '--steps', '20', '--seed', '3', '--port', String(PORT - 1), '--no-browser']), {
      cwd: watchDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    watcher.stderr!.on('data', (chunk: Buffer) => (output += chunk.toString()));
    watchUrl = await new Promise<string>((resolve, reject) => {
      let out = '';
      watcher!.stdout!.on('data', (chunk: Buffer) => {
        out += chunk.toString();
        const match = /http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]+\//.exec(out);
        if (match) resolve(match[0]);
      });
      watcher!.once('exit', (code) => reject(new Error(`chaox view --watch exited (${code}): ${out}${output}`)));
    });
  });

  test.afterAll(async () => {
    if (watcher && watcher.exitCode === null) {
      const exited = new Promise((resolve) => watcher!.once('exit', resolve));
      watcher.kill('SIGINT');
      await exited;
    }
    rmSync(watchDir, { recursive: true, force: true });
  });

  test('each save runs the file again and the page follows; a save that is not run says why', async ({ page }) => {
    await page.goto(watchUrl);
    await expect(page).toHaveTitle(/walk\.py · run 1 /);
    await expect(page.locator('.cxa-status')).toHaveText('completed');
    await expect(page.locator('.cxa-meta')).toContainText('20 of 20 steps');
    await expect(page.locator('.cxa-meta')).toContainText('seed 3');
    await expect(page.locator('.cxa-watch')).toHaveText('Watching walk.py: each save runs it again.');

    // A save: run 2, and the open page goes to it.
    writeFileSync(join(watchDir, 'walk.py'), sim(2));
    await expect(page).toHaveTitle(/walk\.py · run 2 /);
    await expect(page.locator('.cxa-status')).toHaveText('completed');

    // A save that doesn't compile is a failed run like any other: the page shows its error.
    writeFileSync(join(watchDir, 'walk.py'), sim(2).replace('def step(sim, dt):', 'def step(sim, dt)'));
    await expect(page).toHaveTitle(/walk\.py · run 3 /);
    await expect(page.locator('.cxa-status')).toHaveText('failed');
    await expect(page.getByText("SyntaxError: expected ':'", { exact: true })).toBeVisible();

    // A save that renames the parameter -p sets isn't run: the page stays and says why.
    writeFileSync(join(watchDir, 'walk.py'), sim(3).replace('n=cx.integer', 'm=cx.integer').replace('params.n', 'params.m'));
    await expect(page.locator('.cxa-watch')).toContainText("Not run: -p 'n=7': unknown parameter 'n' (parameters: m)");
    await expect(page.locator('.cxa-watch')).toHaveAttribute('data-tone', 'danger');
    await expect(page).toHaveTitle(/walk\.py · run 3 /);

    // Fixed: run 4, and the page follows.
    writeFileSync(join(watchDir, 'walk.py'), sim(3));
    await expect(page).toHaveTitle(/walk\.py · run 4 /);
    await expect(page.locator('.cxa-status')).toHaveText('completed');
    await expect(page.locator('.cxa-watch')).toHaveText('Watching walk.py: each save runs it again.');

    // The params form says how to watch with other values.
    await page.locator('input[type=number]').first().fill('9');
    await page.locator('input[type=number]').first().press('Enter');
    await expect(page.locator('.cxa-notice')).toContainText(/chaox view --watch \S+walk\.py -p n=9 --seed 3 --steps 20 --dt \S+$/);

    // Nothing a request sends changes anything.
    const token = new URL(watchUrl).pathname;
    expect((await page.request.post(`${watchUrl}watch.json`)).status()).toBe(405);
    expect((await page.request.get(`${new URL(watchUrl).origin}/watch.json`)).status()).toBe(404);
    expect(token.length).toBeGreaterThan(20);
  });
});
