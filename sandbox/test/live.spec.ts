// Live mode: the host loads a simulation, the page runs it in the Pyodide worker and reports to the host.

import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import {
  exportRecording,
  type HostWindow,
  isStatus,
  openHost,
  playerFrame,
  received,
  send,
  startLive,
  waitFor,
} from './helpers';

const sim = (name: string) => readFileSync(new URL(`./sims/${name}`, import.meta.url), 'utf8');

test('a normal simulation streams frames; the host gets ready, info, status and logs', async ({ page }) => {
  await openHost(page);
  const ready = await waitFor(page, (m) => m.type === 'ready');
  expect(ready.version).toEqual(expect.any(String));
  expect(ready.runtime).toMatchObject({ pyodide: '314.0.8', python: expect.stringMatching(/^3\.14\./) });
  await startLive(page, sim('boids.py'), { autoplay: true, seed: 7 });
  await waitFor(page, isStatus('loading-runtime'));
  const info = await waitFor(page, (m) => m.type === 'info');
  expect(info.seed).toBe(7);
  expect(info.settings).toMatchObject({ steps: 600, dt: 0.1 });
  expect(info.params).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: 'n', kind: 'integer', default: 300, min: 10, max: 5000 })]),
  );
  await waitFor(page, (m) => m.type === 'log' && m.message === 'boids n=300' && m.step === 0);
  await waitFor(page, isStatus('running'));
  // Progress statuses while it plays, and the channel index once step() emitted its channels.
  await waitFor(page, (m) => m.type === 'status' && m.status === 'running' && (m.step as number) >= 30);
  const later = await waitFor(page, (m) => m.type === 'info' && (m.channels as { order: string[] }).order.includes('flock'));
  expect((later.channels as { items: Record<string, unknown> }).items['mean speed']).toMatchObject({ kind: 'metric' });
  expect((await received(page)).some((m) => m.type === 'resize' && (m.height as number) > 0)).toBe(true);
});

test('after init alone, the host hears when Python is ready, before any simulation is loaded', async ({ page }) => {
  await openHost(page);
  await waitFor(page, (m) => m.type === 'ready');
  await send(page, { type: 'init', mode: 'live' });
  const runtime = await waitFor(page, (m) => m.type === 'runtime');
  expect(runtime).toMatchObject({
    ready: true,
    versions: { pyodide: '314.0.8', python: expect.stringMatching(/^3\.14\./), chaox: expect.any(String) },
  });
  // The status says so too, without a loadId: no load yet.
  const ready = await waitFor(page, (m) => isStatus('ready')(m));
  expect(ready).not.toHaveProperty('loadId');
  expect((await received(page)).filter((m) => m.type === 'status').map((m) => m.status)).toEqual(['loading-runtime', 'ready']);
  // The warm worker then takes the first load.
  await send(page, { type: 'load', source: sim('boids.py'), autoplay: true });
  await waitFor(page, (m) => isStatus('running')(m));
  expect((await received(page)).filter((m) => m.type === 'runtime')).toHaveLength(1);
});

test('messages of a load carry its id, and an older load\'s never arrive after a newer one\'s', async ({ page }) => {
  await openHost(page);
  await waitFor(page, (m) => m.type === 'ready');
  await send(page, { type: 'init', mode: 'live' });
  // A load whose setup() is still running when the host loads edited code.
  await send(page, { type: 'load', id: 'first', source: sim('slow_setup.py'), autoplay: true });
  await waitFor(page, (m) => m.type === 'log' && m.message === 'slow setup started' && m.loadId === 'first');
  await send(page, { type: 'load', id: 'second', source: sim('boids.py'), autoplay: true, params: { n: 20 } });
  await waitFor(page, (m) => isStatus('running')(m) && m.loadId === 'second' && (m.step as number) > 3);
  await page.waitForTimeout(2500); // past the end of the first load's setup()
  let all = await received(page);
  const firstOfSecond = all.findIndex((m) => m.loadId === 'second');
  expect(all.slice(firstOfSecond).filter((m) => m.loadId === 'first')).toEqual([]);
  expect(all.some((m) => m.message === 'slow setup done')).toBe(false);
  expect(new Set(all.filter((m) => m.loadId === 'second').map((m) => m.type))).toEqual(new Set(['status', 'info', 'log']));

  // A reset is the same load again; an export belongs to it too.
  await send(page, { type: 'control', action: 'reset', params: { n: 30 } });
  await waitFor(page, (m) => m.type === 'log' && m.message === 'boids n=30' && m.loadId === 'second');
  await send(page, { type: 'export' });
  expect(await waitFor(page, (m) => m.type === 'recording')).toMatchObject({ loadId: 'second' });

  // An id that is neither a positive whole number nor text of 1 to 64 characters makes the load invalid.
  const before = (await received(page)).length;
  for (const id of ['x'.repeat(65), '', 0, -3, 1.5, 2 ** 53, { n: 1 }, true]) {
    await send(page, { type: 'load', id, source: sim('boids.py') });
  }
  await page.waitForTimeout(1000);
  all = await received(page);
  expect(all.slice(before).filter((m) => m.type !== 'status' || m.loadId !== 'second')).toEqual([]);

  // A load without an id: its messages carry none.
  const since = await page.evaluate(() => performance.now());
  await send(page, { type: 'load', source: sim('boids.py'), autoplay: true });
  await waitFor(page, (m) => isStatus('running')(m) && m.at > since && !('loadId' in m));
  const untagged = (await received(page)).filter((m) => m.at > since && ['info', 'status', 'log'].includes(m.type));
  expect(untagged.filter((m) => 'loadId' in m)).toEqual([]);
});

test('Escape in the player reaches the host, unless the page used it', async ({ page }) => {
  await openHost(page);
  await waitFor(page, (m) => m.type === 'ready');
  await send(page, { type: 'init', mode: 'live' });
  const frame = page.frameLocator('iframe');
  await frame.locator('body').click();
  await page.keyboard.press('Escape');
  await waitFor(page, (m) => m.type === 'key' && m.key === 'Escape');
  // Other keys, and an Escape with a modifier, aren't passed on.
  await page.keyboard.press('a');
  await page.keyboard.press('Shift+Escape');
  // An Escape that something in the page used (it called preventDefault) isn't either.
  await playerFrame(page).evaluate(() =>
    document.addEventListener('keydown', (e) => e.key === 'Escape' && e.preventDefault(), { capture: true }),
  );
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  expect((await received(page)).filter((m) => m.type === 'key')).toHaveLength(1);
});

test('every message of a load carries its id, through a worker crash and an export left pending', async ({ page }) => {
  test.setTimeout(180_000);
  await openHost(page);
  await waitFor(page, (m) => m.type === 'ready');
  await send(page, { type: 'init', mode: 'live' });
  // The init's own status isn't about a load: it has no loadId.
  const initStatus = await waitFor(page, (m) => isStatus('loading-runtime')(m));
  expect(initStatus).not.toHaveProperty('loadId');
  const loaded = initStatus.at + 0.001;
  // A worker that crashes: its failure status belongs to its load.
  await send(page, { type: 'load', id: 1, source: sim('crash.py'), autoplay: true });
  const crashed = await waitFor(page, (m) => isStatus('failed')(m) && m.loadId === 1);
  expect((crashed.error as { message: string }).message).toContain('The Python runtime stopped');
  // An export still waiting when its worker is replaced is answered, for its own load.
  await send(page, { type: 'load', id: 2, source: sim('stuck.py'), autoplay: true });
  await waitFor(page, (m) => isStatus('running')(m) && m.loadId === 2);
  await send(page, { type: 'export' });
  await page.waitForTimeout(300);
  await send(page, { type: 'load', id: 3, source: sim('boids.py'), autoplay: true, params: { n: 20 } });
  const stopped = await waitFor(page, (m) => m.type === 'recording');
  expect(stopped).toMatchObject({ loadId: 2, files: {}, error: { phase: 'export', message: 'The run was stopped' } });
  await waitFor(page, (m) => isStatus('running')(m) && m.loadId === 3 && (m.step as number) > 3);
  await send(page, { type: 'export' });
  await waitFor(page, (m) => m.type === 'recording' && m.loadId === 3 && Object.keys(m.files as object).length > 0);

  const all = (await received(page)).filter((m) => m.at >= loaded && ['info', 'status', 'log', 'recording'].includes(m.type));
  // Nothing about a load goes without its id, echoed as the host sent it (a number here, as the web app sends)...
  expect(all.filter((m) => typeof m.loadId !== 'number')).toEqual([]);
  // ...and each kind came with it, in order: no load's messages after the next load's.
  const order = [1, 2, 3];
  for (const [i, id] of order.entries()) {
    const kinds = new Set(all.filter((m) => m.loadId === id).map((m) => m.type));
    expect([...kinds].sort(), String(id)).toEqual(
      expect.arrayContaining(id === 2 ? ['info', 'log', 'recording', 'status'] : ['info', 'log', 'status']),
    );
    const firstOfNext = all.findIndex((m) => m.loadId === order[i + 1]);
    if (firstOfNext >= 0) {
      const late = all.slice(firstOfNext).filter((m) => m.loadId === id && !(m.type === 'recording' && id === 2));
      expect(late, `${id} after ${order[i + 1]}`).toEqual([]);
    }
  }
});

test('play, pause, step and a run that completes at its steps', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('boids.py'), { seed: 1, settings: { steps: 40 } });
  await waitFor(page, (m) => isStatus('ready')(m) && m.step === 0);

  await send(page, { type: 'control', action: 'step' });
  await waitFor(page, (m) => isStatus('paused')(m) && m.step === 1);
  await send(page, { type: 'control', action: 'play' });
  await waitFor(page, isStatus('running'));
  await send(page, { type: 'control', action: 'pause' });
  const paused = await waitFor(page, (m) => isStatus('paused')(m) && (m.step as number) > 1);
  // Paused means paused: no frames arrive.
  await page.waitForTimeout(500);
  const after = (await received(page)).filter((m) => m.type === 'status').at(-1)!;
  expect(after).toMatchObject({ status: 'paused', step: paused.step });

  await send(page, { type: 'control', action: 'play' });
  const done = await waitFor(page, isStatus('completed'));
  expect(done.step).toBe(40);
  expect(done.t).toBeCloseTo(4.0);
  // A completed run stays completed until it is reset.
  await send(page, { type: 'control', action: 'play' });
  await page.waitForTimeout(300);
  expect((await received(page)).filter((m) => m.type === 'status').at(-1)).toMatchObject({ status: 'completed' });
});

test('fills the height the host gives the iframe, and is as high as its contents again after', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('boids.py'), { seed: 1, settings: { steps: 5 }, autoplay: true });
  await waitFor(page, isStatus('completed'));
  const frame = playerFrame(page);
  await expect(frame.locator('.cxp-plot-spatial canvas')).toBeVisible();
  // The host says how a live run is going, so the player's bar doesn't.
  await expect(frame.locator('.cxp-status')).toHaveCount(0);
  /** How far the player is from being exactly as high as the page's window. */
  const gap = () => frame.evaluate(() => Math.abs(document.querySelector('.cxp')!.getBoundingClientRect().height - innerHeight));

  await page.locator('iframe').first().evaluate((el) => (el.style.height = '760px'));
  await send(page, { type: 'layout', fill: true });
  await expect.poll(gap).toBeLessThan(2);
  await expect(frame.locator('.cxp-main .cxp-plot-spatial')).toBeVisible();
  await expect(frame.locator('.cxp-side')).toBeVisible();

  await page.locator('iframe').first().evaluate((el) => (el.style.height = '2400px'));
  await send(page, { type: 'layout', fill: 'yes' }); // not a layout message: ignored
  await expect.poll(gap).toBeLessThan(2);
  await send(page, { type: 'layout', fill: false });
  await expect.poll(gap).toBeGreaterThan(200);
});

test('follows the theme of the host, before and during a run', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('boids.py'), { seed: 1, autoplay: true });
  await waitFor(page, isStatus('running'));
  const frame = playerFrame(page);
  const background = () => frame.evaluate(() => getComputedStyle(document.querySelector('.cxp')!).backgroundColor);
  const dark = await background();
  await send(page, { type: 'theme', theme: 'light' });
  await expect(frame.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect.poll(background).not.toBe(dark);
  await send(page, { type: 'theme', theme: 'pink' }); // not a theme: ignored
  await send(page, { type: 'theme', theme: 'dark' });
  await expect.poll(background).toBe(dark);
  // The run went on.
  const step = (await received(page)).filter((m) => m.type === 'status').at(-1)!.step as number;
  await waitFor(page, (m) => m.type === 'status' && (m.step as number) > step);
});

test('reset with new params restarts the run with the same seed', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('boids.py'), { autoplay: true });
  const first = await waitFor(page, (m) => m.type === 'info');
  await waitFor(page, (m) => isStatus('running')(m) && (m.step as number) > 5);
  await send(page, { type: 'control', action: 'reset', params: { n: 50 } });
  await waitFor(page, (m) => m.type === 'log' && m.message === 'boids n=50');
  const infos = (await received(page)).filter((m) => m.type === 'info');
  expect(infos.at(-1)!.seed).toBe(first.seed);
  // It was running, so it keeps running from step 0.
  const statuses = (await received(page)).filter((m) => m.type === 'status');
  const resetAt = statuses.findIndex((m) => m.status === 'loading-runtime' && m.at > first.at);
  expect(statuses.slice(resetAt).some((m) => m.status === 'running')).toBe(true);
});

test('a live parameter changes the run that goes on, and the recording says when', async ({ page }) => {
  const source = [
    'import chaox as cx',
    'params = cx.params(rate=cx.integer(1, min=0, max=10, live=True), n=cx.integer(3, min=1, max=9))',
    'cx.settings(steps=None)',
    'def setup(sim):',
    '    sim.x = 0',
    'def step(sim, dt):',
    '    sim.x += sim.params.rate',
    '    cx.metric("x", sim.x)',
  ].join('\n');
  await openHost(page);
  await startLive(page, source, { autoplay: true });
  const info = await waitFor(page, (m) => m.type === 'info');
  expect(info.params).toMatchObject([{ name: 'rate', live: true }, { name: 'n' }]);
  expect(info.changes).toEqual([]);
  await waitFor(page, (m) => isStatus('running')(m) && (m.step as number) > 5);

  const player = page.frameLocator('iframe').first();
  const slider = player.getByRole('slider', { name: 'rate' });
  await slider.fill('5');
  const changed = await waitFor(page, (m) => m.type === 'changed');
  expect(changed).toMatchObject({ params: { rate: 5 } });
  await expect(player.locator('.cxp-changes')).toContainText('rate 1 → 5');

  await player.getByRole('button', { name: 'Pause' }).click();
  await waitFor(page, isStatus('paused'));
  await slider.fill('0');
  await player.getByRole('button', { name: 'Step forward' }).click();
  await waitFor(page, (m) => m.type === 'changed' && (m.params as { rate: number }).rate === 0);
  const since = (await received(page)).filter((m) => m.type === 'status' && m.at > changed.at);
  expect(since.map((m) => m.status)).not.toContain('loading-runtime'); // it never started again

  const { runJson, metrics } = await exportRecording(page);
  expect(runJson.params).toEqual({ rate: 1, n: 3 });
  const changes = (await received(page))
    .filter((m) => m.type === 'changed')
    .map(({ step, params }) => ({ step, params }));
  expect(runJson.changes).toEqual(changes);
  const x = metrics.trim().split('\n').slice(1).map((row) => Number(row.split(',')[3]));
  const first = changes[0]!.step as number;
  expect(x[first - 1]! - x[first - 2]!).toBe(5); // the step it counts from
  expect(x[first - 2]! - x[first - 3]!).toBe(1);
  expect(x.at(-1)! - x.at(-2)!).toBe(0);

  // Another parameter starts it again, with what the form shows and nothing changed yet.
  await player.getByRole('slider', { name: 'n' }).fill('4');
  await expect.poll(async () => (await received(page)).filter((m) => m.type === 'info').at(-1)).toMatchObject({
    values: { rate: 0, n: 4 },
    changes: [],
  });
});

test('every run gets a fresh interpreter with the same string hashing', async ({ page }) => {
  await openHost(page);
  const source = [
    'import sys',
    'import chaox as cx',
    'params = cx.params(k=cx.integer(1, min=0, max=10))',
    'MARK = []',
    'def setup(sim):',
    '    import numpy as np',
    '    MARK.append(1)',
    '    fresh = len(sys.modules["chaox"].__dict__.get("_seen_by_sandbox_test", [])) == 0',
    '    sys.modules["chaox"]._seen_by_sandbox_test = [1]',
    '    np.seterr(all="raise")',
    '    cx.log(f"hashseed={sys.flags.hash_randomization} hash={hash(\'chaox\')} fresh={fresh} k={sim.params.k}")',
    'def step(sim, dt):',
    '    pass',
  ].join('\n');
  await startLive(page, source);
  const first = await waitFor(page, (m) => m.type === 'log' && String(m.message).endsWith('k=1'));
  await send(page, { type: 'control', action: 'reset', params: { k: 2 } });
  const second = await waitFor(page, (m) => m.type === 'log' && String(m.message).endsWith('k=2'));
  const [hashA, hashB] = [first, second].map((m) => /hash=(-?\d+)/.exec(String(m.message))![1]);
  expect(first.message).toMatch(/^hashseed=0 .* fresh=True k=1$/);
  // A state change the first run made to a module (np.seterr, a monkeypatch) is gone in the next.
  expect(second.message).toMatch(/^hashseed=0 .* fresh=True k=2$/);
  expect(hashB).toBe(hashA);
});

test('quick successive resets end on the last values', async ({ page }) => {
  // Every reset starts a worker; under load that takes a while, so this waits on states, not times.
  test.setTimeout(240_000);
  const long = 120_000;
  await openHost(page);
  await startLive(page, sim('boids.py'), { autoplay: true });
  await waitFor(page, (m) => isStatus('running')(m), long);
  for (const n of [10, 20, 30, 40, 50]) await send(page, { type: 'control', action: 'reset', params: { n } });
  await waitFor(page, (m) => m.type === 'log' && m.message === 'boids n=50', long);
  await waitFor(page, (m) => isStatus('running')(m) && (m.step as number) > 5, long);
  const infos = (await received(page)).filter((m) => m.type === 'info');
  expect(infos.at(-1)!.values).toMatchObject({ n: 50 });
  // A reset of a paused run stays paused: it comes back ready at step 0, and one step makes it step 1.
  await send(page, { type: 'control', action: 'pause' });
  const paused = await waitFor(page, isStatus('paused'), long);
  await send(page, { type: 'control', action: 'reset', params: { n: 60 } });
  await waitFor(page, (m) => m.type === 'log' && m.message === 'boids n=60', long);
  const ready = await waitFor(page, (m) => isStatus('ready')(m) && m.step === 0 && m.at > paused.at, long);
  await send(page, { type: 'control', action: 'step' });
  await waitFor(page, (m) => isStatus('paused')(m) && m.step === 1 && m.at > ready.at, long);
  const since = (await received(page)).filter((m) => m.at > ready.at && m.type === 'status');
  expect(since.some((m) => m.status === 'running')).toBe(false);
});

test('a setup() that never returns is stopped by a reset', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('hang_setup.py'), { autoplay: true });
  await waitFor(page, (m) => m.type === 'log' && m.message === 'hanging in setup');
  await send(page, { type: 'control', action: 'reset', params: { stuck: false } });
  await waitFor(page, (m) => isStatus('running')(m) && (m.step as number) > 3);
  expect((await received(page)).some((m) => m.type === 'log' && m.message === 'setup done')).toBe(true);
});

test('a reset the page gets before it hears that user code started still gets a fresh worker', async ({ page }) => {
  test.setTimeout(120_000);
  await openHost(page);
  await waitFor(page, (m) => m.type === 'ready');
  await send(page, { type: 'init', mode: 'live' });
  const frame = playerFrame(page);
  await expect
    .poll(() => frame.evaluate(() => performance.getEntriesByName('chaox:runtime-loaded').length), { timeout: 60_000 })
    .toBe(1);
  // scipy has to load before setup() runs (and hangs), so `busy` comes well after the load is sent.
  const source = sim('hang_setup.py').replace('import js', 'import scipy.spatial  # noqa: F401\nimport js');
  await send(page, { type: 'load', source, autoplay: true });
  await page.waitForTimeout(200); // the page passes the load on; the worker starts loading scipy
  // Queue the reset, then hold the main thread (the host's, which the player frame shares) while the worker
  // gets to setup(), posts `busy` and hangs: the page then handles the reset before it hears `busy`.
  await page.evaluate(() => {
    (window as unknown as HostWindow).host.send({ type: 'control', action: 'reset', params: { stuck: false } });
    const end = Date.now() + 15_000;
    while (Date.now() < end);
  });
  // The run that runs is the reset's (stuck=False); without the fix it waits behind the hung setup() for good.
  await waitFor(page, (m) => isStatus('running')(m) && (m.step as number) > 3, 60_000);
  expect((await received(page)).some((m) => m.type === 'log' && m.message === 'setup done')).toBe(true);
});

test('a file whose top level never returns is stopped by the next load', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('hang_module.py'), { autoplay: true });
  await waitFor(page, (m) => m.type === 'log' && m.message === 'hanging at the top level');
  await send(page, { type: 'load', source: sim('boids.py'), autoplay: true });
  await waitFor(page, (m) => m.type === 'log' && m.message === 'boids n=300');
  await waitFor(page, (m) => isStatus('running')(m) && (m.step as number) > 3);
});

test('an error in the worker\'s own glue fails the run instead of stalling it', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('breaks_bridge.py').replace('{mode}', 'recorder'), { autoplay: true });
  const inBridge = await waitFor(page, isStatus('failed'));
  expect(inBridge.error).toMatchObject({ phase: 'step', message: expect.stringContaining('AttributeError') });

  const since = await page.evaluate(() => performance.now());
  await send(page, { type: 'load', source: sim('breaks_bridge.py').replace('{mode}', 'step'), autoplay: true });
  const inWorker = await waitFor(page, (m) => isStatus('failed')(m) && m.at > since);
  expect(inWorker.error).toMatchObject({ phase: 'step', message: expect.stringContaining('Internal error') });
});

test('a simulation error is reported to the host and shown in the player', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('failing.py'), { autoplay: true });
  const failed = await waitFor(page, isStatus('failed'));
  expect(failed.error).toMatchObject({ phase: 'step', step: 3, line: 14, message: expect.stringContaining('ZeroDivisionError') });
  await expect(playerFrame(page).locator('body')).toContainText('ZeroDivisionError');
  // play does nothing on a failed run; a reset with other params runs again.
  await send(page, { type: 'control', action: 'reset', params: { fail_at: 100 } });
  await send(page, { type: 'control', action: 'play' });
  await waitFor(page, (m) => isStatus('completed')(m) && m.step === 50);
});

test('load errors: syntax errors and unsupported imports', async ({ page }) => {
  await openHost(page);
  await startLive(page, 'import chaox as cx\ndef setup(sim)\n    pass\n');
  const syntax = await waitFor(page, isStatus('failed'));
  expect(syntax.error).toMatchObject({ phase: 'load', message: expect.stringContaining('SyntaxError') });

  await send(page, { type: 'load', source: 'import sklearn\nimport chaox as cx\ndef setup(sim):\n    pass\ndef step(sim, dt):\n    pass\n' });
  const missing = await waitFor(page, (m) => isStatus('failed')(m) && m.at > syntax.at);
  expect(missing.error).toMatchObject({ phase: 'load', message: expect.stringMatching(/No module named 'sklearn'\. Simulations can use mesa, .* standard library\.$/) });
});

test('a step that never returns is stopped by replacing the worker on reset', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('stuck.py'), { autoplay: true });
  await waitFor(page, (m) => m.type === 'log' && m.message === 'setup stuck=True');
  await waitFor(page, isStatus('running'));
  const before = Date.now();
  await send(page, { type: 'control', action: 'reset', params: { stuck: false } });
  await waitFor(page, (m) => m.type === 'log' && m.message === 'setup stuck=False');
  await waitFor(page, (m) => isStatus('running')(m) && (m.step as number) > 3);
  expect(Date.now() - before).toBeLessThan(20_000);
});

test('a step that never returns is reported as stuck, and stop ends it with the frames kept', async ({ page }) => {
  await openHost(page);
  const source = `import chaox as cx

def setup(sim):
    pass

def step(sim, dt):
    cx.metric("x", sim.step)
    while sim.step >= 3:
        pass
`;
  await startLive(page, source, { autoplay: true, id: 7 });
  const stuck = await waitFor(page, (m) => m.type === 'status' && m.stuck === true);
  expect(stuck).toMatchObject({ status: 'running', step: 3, loadId: 7 });

  await send(page, { type: 'control', action: 'stop' });
  const stopped = await waitFor(page, isStatus('failed'));
  expect(stopped).toMatchObject({ step: 3, loadId: 7, error: { phase: 'step', message: expect.stringContaining('Stopped at step 3') } });
  expect(stopped.stuck).toBeUndefined();
  expect((await received(page)).some((m) => m.type === 'recording')).toBe(false);

  // Running it again starts over in a fresh worker.
  await send(page, { type: 'load', source: sim('boids.py'), autoplay: true, id: 8 });
  await waitFor(page, (m) => isStatus('running')(m) && m.loadId === 8 && (m.step as number) > 3);
});

test('a slow step is stuck only until it returns, and a file that hangs can be stopped before it loads', async ({ page }) => {
  await openHost(page);
  const slow = `import time
import chaox as cx

def setup(sim):
    pass

def step(sim, dt):
    if sim.step == 1:
        time.sleep(6)
`;
  await startLive(page, slow, { autoplay: true, settings: { steps: 5 } });
  await waitFor(page, (m) => m.type === 'status' && m.stuck === true);
  const done = await waitFor(page, isStatus('completed'));
  expect(done.stuck).toBeUndefined();

  await send(page, { type: 'load', source: sim('hang_module.py'), autoplay: true });
  await waitFor(page, (m) => m.type === 'status' && m.stuck === true && m.at > done.at);
  await send(page, { type: 'control', action: 'stop' });
  const stopped = await waitFor(page, (m) => isStatus('failed')(m) && m.at > done.at);
  expect(stopped.error).toMatchObject({ phase: 'setup', message: 'Stopped before setup(sim) finished.' });
});

test('values of an earlier run are kept where the new code still takes them', async ({ page }) => {
  await openHost(page);
  const source = `import chaox as cx

params = cx.params(n=cx.integer(10, min=1, max=50), wrap=cx.boolean(False), mode=cx.choice("a", ["a", "b"]))

def setup(sim):
    pass

def step(sim, dt):
    pass
`;
  await startLive(page, source, { keep: { n: 80, wrap: true, mode: 'b', gone: 3 }, params: { mode: 'a' } });
  const info = await waitFor(page, (m) => m.type === 'info');
  expect(info.values).toEqual({ n: 10, wrap: true, mode: 'a' });
});

test('packages load from the imports: scipy and networkx, simpy and mesa', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('scipy_networkx.py'), { autoplay: true, seed: 3 });
  await waitFor(page, (m) => m.type === 'log' && m.message === 'nodes=200');
  await waitFor(page, isStatus('completed'));

  const loaded = await page.evaluate(() => performance.now());
  await send(page, { type: 'load', source: sim('discrete_event.py'), autoplay: true });
  const versions = await waitFor(page, (m) => m.type === 'log' && String(m.message).startsWith('simpy '));
  expect(versions.message).toBe('simpy 4.1.2 mesa 3.5.4');
  const done = await waitFor(page, (m) => isStatus('completed')(m) && m.at > loaded);
  expect(done.step).toBe(10);
});
