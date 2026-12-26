// Load time: the runtime's Python comes with its bytecode (scripts/compile-python.mjs), so a worker compiles
// nothing that ships with it, and a warm start with numpy stays well inside a generous bound.

import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { type HostWindow, isStatus, openHost, playerFrame, startLive, waitFor } from './helpers';

const sim = (name: string) => readFileSync(new URL(`./sims/${name}`, import.meta.url), 'utf8');
type StartAndLoad = { host: { startAndLoad(source: string): void } };

test('the standard library, numpy and chaox load from their bytecode, not from source', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('bytecode_report.py'));
  const log = await waitFor(page, (m) => m.type === 'log' && String(m.message).startsWith('report '));
  const report = JSON.parse(String(log.message).slice('report '.length));
  // Everything Pyodide's start, the package installs, numpy and chaox imported came with bytecode.
  expect(report.stdlib_from_source).toEqual([]);
  expect(report.stdlib_compiled).toBeGreaterThan(100);
  // Unchecked hash-based .pyc files (PEP 552 flags 1) are the build's; the interpreter writes timestamped ones.
  expect(report).toMatchObject({ numpy: 1, numpy_core: 1, chaox: 1, hash_seed: 0 });
});

// A warm start (HTTP cache filled) with numpy takes about 1.4 to 2.2 s on the shared development machine under load
// (3.0 to 3.5 s before the bytecode), 12 to 16 times the calibration below. The bound is generous: it catches a
// start that is several times slower than it should be, such as one that loads or runs far more than it needs. (That
// nothing compiles from source is checked exactly by the test above.) It is 6 s on a machine at least as fast as the
// reference, and grows with how much slower this one is while the test runs, measured by the calibration right
// before and after each start: a heavily loaded machine slows both alike (under a load average of 45 the
// calibration took 1.7 times as long and the start 1.5 times), so it no longer fails the bound, while a slow start
// still does.
const WARM_NUMPY_BOUND_MS = 6000;
/** The calibration's time on the development machine (an Intel MacBook) under its usual load. */
const CALIBRATION_REFERENCE_MS = 130;

/**
 * Milliseconds for a fixed CPU-bound task in the page (sorting and copying objects, with their allocation and
 * garbage collection, as starting Python has): the median of three, so how fast the machine is right now.
 */
function calibrate(): number {
  const once = () => {
    const start = performance.now();
    let rows = 0;
    for (let round = 0; round < 12; round++) {
      const items = Array.from({ length: 20_000 }, (_, i) => ({ key: (i * 7919 + round) % 10_007, value: Math.sqrt(i) }));
      items.sort((a, b) => a.key - b.key || a.value - b.value);
      rows += (JSON.parse(JSON.stringify(items)) as unknown[]).length;
    }
    if (rows !== 12 * 20_000) throw new Error('the calibration lost rows');
    return performance.now() - start;
  };
  return [once(), once(), once()].sort((a, b) => a - b)[1];
}

test('a warm start with numpy shows the first frame within a generous bound', async ({ page }) => {
  /** The calibration's time, in a fresh host page with no player running. */
  const calibration = async () => {
    await page.goto('/host/index.html');
    return page.evaluate(calibrate);
  };
  /** Milliseconds from creating the player's iframe to its first frame. */
  const firstFrame = async () => {
    await page.goto('/host/index.html');
    await page.waitForFunction(() => 'host' in window);
    await page.evaluate((source) => (window as unknown as StartAndLoad).host.startAndLoad(source), sim('boids.py'));
    await waitFor(page, isStatus('ready'));
    const shown = await playerFrame(page).evaluate(
      () => performance.timeOrigin + performance.getEntriesByName('chaox:first-frame')[0].startTime,
    );
    const created = await page.evaluate(() => performance.timeOrigin + (window as unknown as HostWindow).host.startedAt);
    return shown - created;
  };
  await firstFrame(); // cold: fills the HTTP cache
  const calibrations = [await calibration()];
  const times: number[] = [];
  for (let i = 0; i < 2; i++) {
    times.push(await firstFrame());
    calibrations.push(await calibration());
  }
  // Each start at the reference speed: its time over how much slower than the reference the machine was around it
  // (never less than its time: a faster machine keeps the 6 s bound).
  const slowdowns = times.map((_, i) => Math.max(1, (calibrations[i] + calibrations[i + 1]) / 2 / CALIBRATION_REFERENCE_MS));
  const scaled = times.map((time, i) => time / slowdowns[i]);
  const ms = (values: number[]) => values.map(Math.round).join(', ');
  test.info().annotations.push(
    { type: 'warm first frame (ms)', description: ms(times) },
    { type: 'calibration (ms)', description: ms(calibrations) },
    { type: 'warm first frame at the reference speed (ms)', description: ms(scaled) },
  );
  expect(Math.min(...scaled)).toBeLessThan(WARM_NUMPY_BOUND_MS);
});
