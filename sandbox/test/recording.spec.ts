// Export (C9 `export`): the live run as a C4 recording, written by chaox's own writer in the worker; and
// replay of a recording passed in by the host.

import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import { exportRecording, type HostWindow, isStatus, openHost, playerFrame, received, send, startLive, waitFor } from './helpers';

const sim = (name: string) => readFileSync(new URL(`./sims/${name}`, import.meta.url), 'utf8');
const GZIP_MAGIC = [0x1f, 0x8b, 0x08, 0x00];

test('a completed live run exports as a C4 recording', async ({ page }) => {
  await openHost(page);
  const source = sim('boids.py');
  await startLive(page, source, { autoplay: true, seed: 5, params: { n: 40 }, settings: { steps: 30 } });
  await waitFor(page, isStatus('completed'));
  const recording = await exportRecording(page);
  expect(recording.paths).toEqual(['frames/000000.cxf.gz', 'logs.jsonl', 'metrics.csv', 'run.json', 'sim.py']);
  expect(recording.source).toBe(source);
  expect(recording.runJson).toMatchObject({
    format: 'chaox-run/1',
    snapshot: true,
    platform: 'emscripten',
    python: expect.stringMatching(/^3\.14\./),
    packages: { numpy: '2.4.6' },
    filename: 'sim.py',
    params: { n: 40, radius: 8, max_speed: 2 },
    seed: 5,
    steps: 30,
    dt: 0.1,
    record_every: 1,
    status: 'completed',
    steps_completed: 30,
    t: 3,
    error: null,
    summary: { 'mean speed': expect.any(Number) },
    frames: { count: 31, chunks: [{ file: 'frames/000000.cxf.gz', first_step: 0, last_step: 30, frames: 31 }] },
    metrics: { file: 'metrics.csv', rows: 30, names: ['mean speed'] },
    logs: { file: 'logs.jsonl', entries: 1, truncated: false },
  });
  expect(recording.runJson.code_sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(recording.metrics.split('\n')[0]).toBe('step,t,name,value');
  expect(recording.metrics.trim().split('\n')).toHaveLength(31);
  expect(JSON.parse(recording.logs.trim())).toEqual({ step: 0, t: 0, level: 'info', message: 'boids n=40' });
  expect(recording.chunkHeads).toEqual([GZIP_MAGIC]);
});

test('export mid-run records what ran; a failed run exports its error', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('boids.py'), { seed: 2, params: { n: 20 } });
  await waitFor(page, isStatus('ready'));
  for (let i = 0; i < 5; i++) await send(page, { type: 'control', action: 'step' });
  await waitFor(page, (m) => isStatus('paused')(m) && m.step === 5);
  const partial = await exportRecording(page);
  // A snapshot of a run still going records the steps so far: a complete run of 5 steps.
  expect(partial.runJson).toMatchObject({
    snapshot: true,
    status: 'completed',
    steps: 5,
    steps_completed: 5,
    frames: { count: 6 },
  });

  // The run continues after an export, and exports again with what came since.
  await send(page, { type: 'control', action: 'step' });
  await waitFor(page, (m) => isStatus('paused')(m) && m.step === 6);
  const again = await exportRecording(page);
  expect(again.runJson).toMatchObject({ snapshot: true, steps: 6, steps_completed: 6, frames: { count: 7 }, metrics: { rows: 6 } });

  await send(page, { type: 'load', source: sim('failing.py'), autoplay: true });
  await waitFor(page, isStatus('failed'));
  const failed = await exportRecording(page);
  expect(failed.runJson).toMatchObject({
    status: 'failed',
    steps_completed: 3,
    error: { phase: 'step', line: 14, step: 3, message: expect.stringContaining('ZeroDivisionError') },
  });

  // A file that doesn't load exports a failed recording too.
  await send(page, { type: 'load', source: 'import chaox as cx\nx = (\n' });
  await waitFor(page, (m) => isStatus('failed')(m) && (m.error as { phase: string }).phase === 'load');
  const broken = await exportRecording(page);
  expect(broken.runJson).toMatchObject({ status: 'failed', error: { phase: 'load' } });
});

test('a recording from the host replays in the player, and exports as itself', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('boids.py'), { autoplay: true, seed: 9, params: { n: 30 }, settings: { steps: 20 } });
  await waitFor(page, isStatus('completed'));
  const info = await waitFor(page, (m) => m.type === 'info');
  const exported = await exportRecording(page);

  const before = (await received(page)).length;
  await page.evaluate((params) => (window as unknown as HostWindow).host.replayLast(params), info.params as unknown[]);
  const ready = await waitFor(page, (m) => isStatus('ready')(m) && m.at > 0 && m.step === 0);
  expect(ready).toBeTruthy();
  const replayInfo = (await received(page)).slice(before).find((m) => m.type === 'info')!;
  expect(replayInfo).toMatchObject({ seed: 9, values: { n: 30 }, settings: { steps: 20, dt: 0.1 } });
  // The replay holds no Python: no worker was started for it.
  expect((await received(page)).slice(before).some((m) => m.type === 'status' && m.status === 'loading-runtime')).toBe(false);

  const frame = playerFrame(page);
  await expect(frame.getByText('step 0', { exact: false })).toBeVisible();
  const played = await page.evaluate(() => performance.now());
  await send(page, { type: 'control', action: 'play' });
  await expect(frame.getByText('step 20', { exact: false })).toBeVisible();
  // Replay status follows the playback.
  await waitFor(page, (m) => isStatus('running')(m) && m.at > played);
  const ended = await waitFor(page, (m) => isStatus('completed')(m) && m.at > played);
  expect(ended.step).toBe(20);
  await send(page, { type: 'control', action: 'reset' });
  await expect(frame.getByText('step 0', { exact: false })).toBeVisible();

  await send(page, { type: 'control', action: 'seek', step: 13, id: 1 });
  const point = await waitFor(page, (m) => m.type === 'seeked' && m.id === 1);
  expect(point.step).toBe(13);
  expect(point.t).toBeCloseTo(1.3);
  await expect(frame.getByText('step 13', { exact: false })).toBeVisible();

  const again = await exportRecording(page);
  expect(again.paths).toEqual(exported.paths);
  expect(again.runJson).toEqual(exported.runJson);
});

test('chunks are gzip, and the CXF payload starts with its magic', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('boids.py'), { autoplay: true, seed: 1, params: { n: 10 }, settings: { steps: 3 } });
  await waitFor(page, isStatus('completed'));
  await send(page, { type: 'export' });
  await waitFor(page, (m) => m.type === 'recording');
  const chunk = await page.evaluate(() => {
    const files = (window as unknown as HostWindow).host.lastRecording!.files;
    return Array.from(new Uint8Array(files['frames/000000.cxf.gz']));
  });
  const raw = gunzipSync(Buffer.from(chunk));
  expect(raw.subarray(0, 4).toString('latin1')).toBe('CXF1');
  const length = raw.readUInt32LE(4);
  const header = JSON.parse(raw.subarray(8, 8 + length).toString('utf8'));
  expect(header.frames.map((f: { step: number }) => f.step)).toEqual([0, 1, 2, 3]);
});

test('lazy replay: the page asks the host for each file as the player needs it', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('boids.py'), { autoplay: true, seed: 4, params: { n: 25 }, settings: { steps: 250 } });
  await waitFor(page, isStatus('completed'));
  const exported = await exportRecording(page);
  expect(exported.runJson.frames.chunks.map((c) => c.file)).toEqual(['frames/000000.cxf.gz', 'frames/000001.cxf.gz', 'frames/000002.cxf.gz']);

  const before = (await received(page)).length;
  await page.evaluate(() => (window as unknown as HostWindow).host.replayLastLazy());
  await waitFor(page, (m) => isStatus('ready')(m) && m.step === 0 && m.at > 0);
  const requested = () =>
    received(page).then((all) => all.slice(before).filter((m) => m.type === 'file-request').map((m) => m.path));
  // run.json comes with the message; metrics, logs and the first chunk are needed to show the start.
  expect(await requested()).toEqual(expect.arrayContaining(['metrics.csv', 'logs.jsonl', 'frames/000000.cxf.gz']));
  expect(await requested()).not.toContain('frames/000002.cxf.gz');
  // Play wins while the seek is still waiting for its last chunk. A superseded
  // seek must neither report success at the wrong position nor fail the replay.
  await page.evaluate(() => {
    const { host } = window as unknown as HostWindow;
    host.send({ type: 'control', action: 'seek', step: 219, id: 12 });
    host.send({ type: 'control', action: 'play' });
  });
  await expect(playerFrame(page).getByText('step 250', { exact: false })).toBeVisible();
  expect(await requested()).toEqual(expect.arrayContaining(['frames/000001.cxf.gz', 'frames/000002.cxf.gz']));
  const replies = (await received(page)).slice(before);
  expect(replies.some(isStatus('failed'))).toBe(false);
  expect(replies.some((m) => m.type === 'seeked' && m.id === 12)).toBe(false);
  // A lazy replay doesn't export: the host already has the files.
  await send(page, { type: 'export' });
  const reply = await waitFor(page, (m) => m.type === 'recording' && m.at > 0 && Boolean(m.error));
  expect(reply.error).toMatchObject({ message: expect.stringContaining('lazy') });
});

test('lazy replay: a file the host cannot send fails the replay; paths outside C4 are never requested', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('boids.py'), { autoplay: true, seed: 4, params: { n: 10 }, settings: { steps: 5 } });
  await waitFor(page, isStatus('completed'));
  await exportRecording(page);

  const now = () => page.evaluate(() => performance.now());
  let since = await now();
  await page.evaluate(() => (window as unknown as HostWindow).host.replayLastLazy(undefined, ['metrics.csv']));
  const failed = await waitFor(page, (m) => isStatus('failed')(m) && m.at > since);
  expect((failed.error as { message: string }).message).toContain('metrics.csv');

  since = await now();
  const before = (await received(page)).length;
  const patch = {
    frames: { count: 6, chunks: [{ file: '../api/whoami', first_step: 0, last_step: 5, frames: 6 }] },
    metrics: { file: '../../api/metrics', rows: 5, names: ['mean speed'] },
  };
  await page.evaluate((p) => (window as unknown as HostWindow).host.replayLastLazy(undefined, [], p), patch);
  await waitFor(page, (m) => isStatus('failed')(m) && m.at > since);
  await page.waitForTimeout(500);
  const paths = (await received(page)).slice(before).filter((m) => m.type === 'file-request').map((m) => m.path);
  expect(paths.filter((p) => String(p).includes('..'))).toEqual([]);
});

test('replaying a failed run ends in failed, with the run\'s error', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('failing.py'), { autoplay: true, seed: 1 });
  await waitFor(page, isStatus('failed'));
  await exportRecording(page);
  const since = await page.evaluate(() => performance.now());
  await page.evaluate(() => (window as unknown as HostWindow).host.replayLast());
  await waitFor(page, (m) => isStatus('ready')(m) && m.at > since);
  await send(page, { type: 'control', action: 'play' });
  const ended = await waitFor(page, (m) => isStatus('failed')(m) && m.at > since);
  expect(ended.error).toMatchObject({ phase: 'step', step: 3, message: expect.stringContaining('ZeroDivisionError') });
  // Whoever looks at an earlier step after that is still told where.
  await send(page, { type: 'control', action: 'seek', step: 1, id: 5 });
  const earlier = await waitFor(page, (m) => isStatus('paused')(m) && m.at > ended.at);
  expect([earlier.step, earlier.error]).toEqual([1, undefined]);
});

test('lazy replay: a file of frames that fails once stops nothing', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('boids.py'), { autoplay: true, seed: 4, params: { n: 10 }, settings: { steps: 250 } });
  await waitFor(page, isStatus('completed'));
  await exportRecording(page);
  const since = await page.evaluate(() => performance.now());
  const last = 'frames/000002.cxf.gz';
  await page.evaluate((path) => (window as unknown as HostWindow).host.replayLastLazy(undefined, [path]), last);
  await waitFor(page, (m) => isStatus('ready')(m) && m.at > since);
  await send(page, { type: 'control', action: 'seek', step: 230, id: 1 });
  expect((await waitFor(page, (m) => m.type === 'seeked' && m.id === 1)).step).toBeNull();
  await waitFor(page, (m) => m.type === 'log' && m.at > since && String(m.message).includes(last));
  await send(page, { type: 'control', action: 'seek', step: 30, id: 2 });
  await waitFor(page, (m) => m.type === 'status' && m.at > since && m.step === 30);
  await expect(playerFrame(page).locator('.cxp-notice')).toBeHidden();
  // The host has it now.
  await page.evaluate(() => (window as unknown as HostWindow).host.repair());
  await send(page, { type: 'control', action: 'seek', step: 230, id: 3 });
  await waitFor(page, (m) => m.type === 'status' && m.at > since && m.step === 230);
  expect((await received(page)).some((m) => isStatus('failed')(m) && m.at > since)).toBe(false);
});

test('an open-ended run exports within the frame budget', async ({ page }) => {
  test.setTimeout(180_000);
  await openHost(page);
  const source = [
    'import chaox as cx',
    'def setup(sim):',
    '    sim.x = 0.0',
    'def step(sim, dt):',
    '    sim.x += 1',
    '    cx.points("p", [[sim.x % 10, 1.0]], bounds=(0, 0, 10, 2))',
    '    cx.metric("x", sim.x)',
  ].join('\n');
  await startLive(page, source, { settings: { steps: null } });
  await waitFor(page, isStatus('ready'));
  await send(page, { type: 'control', action: 'speed', value: 0 });
  await send(page, { type: 'control', action: 'play' });
  await waitFor(page, (m) => isStatus('running')(m) && (m.step as number) > 2100, 150_000);
  await send(page, { type: 'control', action: 'pause' });
  const paused = await waitFor(page, isStatus('paused'));
  const recording = await exportRecording(page);
  const run = recording.runJson as unknown as { steps: number; steps_completed: number; record_every: number; frames: { count: number } };
  expect(run.steps_completed).toBe(paused.step);
  expect(run.steps).toBe(run.steps_completed);
  expect(run.record_every).toBeGreaterThanOrEqual(2);
  expect(run.frames.count).toBeLessThanOrEqual(2000);
  expect(recording.metrics.trim().split('\n')).toHaveLength(run.steps_completed + 1);
});

test('an export that breaks in the worker answers with an error, and the run goes on', async ({ page }) => {
  await openHost(page);
  const source = readFileSync(new URL('./sims/breaks_bridge.py', import.meta.url), 'utf8').replace('{mode}', 'export');
  await startLive(page, source, { autoplay: true });
  await waitFor(page, (m) => isStatus('running')(m) && (m.step as number) > 5);
  await send(page, { type: 'export' });
  const reply = await waitFor(page, (m) => m.type === 'recording');
  expect(reply.files).toEqual({});
  expect(reply.error).toMatchObject({ phase: 'export', message: expect.stringContaining('Could not export the run') });
  const after = await waitFor(page, (m) => isStatus('running')(m) && m.at > reply.at && (m.step as number) > 10);
  expect(after).toBeTruthy();
  expect((await received(page)).some((m) => m.type === 'status' && m.status === 'failed')).toBe(false);
});

test('a replay shows its first frame before Play: eager, lazy, and in a frame shown only later', async ({ page }) => {
  await openHost(page);
  const source = readFileSync(new URL('../../runtime/examples/boids.py', import.meta.url), 'utf8');
  await startLive(page, source, { autoplay: true, settings: { steps: 20 }, params: { n: 50 } });
  await waitFor(page, isStatus('completed'));
  await exportRecording(page);
  const iframe = page.locator('iframe').first();
  for (const [how, hidden] of [['replayLast', false], ['replayLastLazy', false], ['replayLastLazy', true]] as const) {
    const since = await page.evaluate(() => performance.now());
    if (hidden) await iframe.evaluate((el: HTMLIFrameElement) => (el.style.display = 'none'));
    await page.evaluate((how) => (window as unknown as HostWindow).host[how](), how);
    await waitFor(page, (m) => isStatus('ready')(m) && m.at > since);
    if (hidden) await iframe.evaluate((el: HTMLIFrameElement) => (el.style.display = ''));
    // The setup frame's 50 boids are drawn at step 0, without pressing Play.
    const frame = playerFrame(page);
    await expect(frame.getByText('50 points')).toBeVisible();
    await expect(frame.getByText('step 0 / 20', { exact: false })).toBeVisible();
    await expect(frame.getByText('Waiting for data')).toHaveCount(0);
  }
});
