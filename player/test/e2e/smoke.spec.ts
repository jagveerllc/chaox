/**
 * Smoke tests in headless Chromium against the built bundle: every channel kind draws, the C1 drawing semantics
 * hold (y up, grid row 0 at the bottom), controls work in replay and live mode, and 250k points stay interactive.
 */

import { expect, test, type Page } from '@playwright/test';
import type * as Api from '../../src/index';
import { ORIGIN, interopNames, openPlayerPage, setup } from './harness';

const settle = (page: Page) =>
  page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

async function loadKitchen(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const params = [
      { name: 'n', kind: 'integer', default: 300, min: 10, max: 2000, step: 10, help: 'Number of boids' },
      { name: 'wrap', kind: 'boolean', default: true },
      { name: 'layout', kind: 'choice', default: 'random', options: ['random', 'grid'] },
    ] as Api.ParamJSON[];
    await window.player.loadRecording(window.P.recordingFromUrl('/runs/kitchen/'), { params });
  });
  await settle(page);
}

test('replay draws every channel kind', async ({ page }) => {
  await setup(page);
  await loadKitchen(page);
  await page.evaluate(() => window.player.seek(30));
  await expect.poll(() => page.evaluate(() => window.player.state.step)).toBe(30);
  await page.waitForTimeout(300); // the network's force layout settles a little
  for (const channel of ['flock', 'contacts', 'heat', 'landmarks', 'districts']) {
    const stats = await page.evaluate((c) => window.paint(`[data-channel="${c}"] canvas`), channel);
    expect(stats.fraction, `${channel} draws something`).toBeGreaterThan(0.001);
    expect(stats.colors, `${channel} has more than a background`).toBeGreaterThan(3);
  }
  for (const bars of ['states', 'speeds']) {
    const stats = await page.evaluate((c) => window.paint(`[data-channel="${c}"] canvas`), bars);
    expect(stats.fraction, `${bars} draws bars`).toBeGreaterThan(0.05);
  }
  for (const chart of ['group:SIR', 'metric:mean speed']) {
    const stats = await page.evaluate((c) => window.paint(`[data-chart="${c}"] canvas`), chart);
    expect(stats.fraction, `${chart} draws lines`).toBeGreaterThan(0.005);
  }
  await expect(page.locator('[data-channel="stats"] dd').last()).toHaveText('30');
  await expect(page.locator('.cxp-log')).toHaveCount(5); // steps 0, 10, 20, 25 (a warning) and 30
  await expect(page.locator('.cxp-log[data-level="warn"] .cxp-log-msg')).toHaveText('heat source <b>saturated</b>');
  await expect(page.locator('[data-channel="flock"] .cxp-panel-meta')).toHaveText('300 points');
  await expect(page.locator('[data-channel="contacts"] .cxp-panel-meta')).toHaveText('60 nodes · 132 edges');
  await expect(page.locator('[data-channel="heat"] .cxp-panel-meta')).toHaveText('32 × 48');
  await expect(page.locator('[data-channel="flock"] .cxp-legend')).toBeVisible();
  await expect(page.locator('.cxp-notice')).toBeHidden();
  await page.screenshot({ path: test.info().outputPath('replay.png'), fullPage: true });
});

test('bars follow the frame, and say what one of them is', async ({ page }) => {
  await setup(page);
  await loadKitchen(page);
  const states = page.locator('[data-channel="states"]');
  const bars = states.locator('canvas');
  const blue: [number, number, number] = [76, 120, 168];
  const red: [number, number, number] = [228, 87, 86];
  const height = (color: [number, number, number]) =>
    page.evaluate((c) => window.find('[data-channel="states"] canvas', c)?.count ?? 0, color);
  const before = [await height(blue), await height(red)];
  expect(before[0]!, 'nearly everybody is susceptible').toBeGreaterThan(20 * before[1]!);
  await page.evaluate(() => window.player.seek(12));
  await expect(page.locator('[data-channel="stats"] dd').last()).toHaveText('12');
  await expect.poll(() => height(red)).toBeGreaterThan(before[1]!);

  const meta = states.locator('.cxp-panel-meta');
  await expect(meta).toHaveText('3 bars');
  await expect(page.locator('[data-channel="speeds"] .cxp-panel-meta')).toHaveText('300 values');
  await bars.hover({ position: { x: 80, y: 80 } });
  await expect(meta).toHaveText(/^Susceptible: \d+$/);
  await page.mouse.move(0, 0);
  await expect(meta).toHaveText('3 bars');
  await bars.focus();
  await page.keyboard.press('End');
  await expect(meta).toHaveText(/^Recovered: \d+$/);
  await page.keyboard.press('ArrowLeft');
  await expect(bars).toHaveAttribute('aria-valuetext', /^Infected: \d+$/);
  await page.keyboard.press('Escape');
  await expect(meta).toHaveText('3 bars');
  await expect(bars).toHaveAttribute('aria-label', /^Bar chart states \(people\): 3 bars/);
});

test('a map is colored by its numbers, lies under other channels and says what one area is', async ({ page }) => {
  await setup(page);
  await loadKitchen(page);
  const map = page.locator('[data-channel="districts"]');
  const canvas = map.locator('canvas');
  await expect(map.locator('.cxp-panel-meta')).toHaveText('3 shapes');
  await expect(map.locator('.cxp-legend')).toBeVisible();
  // West starts at 0 (viridis' dark violet) and East at 1 (its yellow).
  const yellow = () =>
    page.evaluate(() => {
      const found = window.find('[data-channel="districts"] canvas', [253, 231, 37], 6);
      return found && found.x / window.paint('[data-channel="districts"] canvas').width;
    });
  expect(await yellow()).toBeGreaterThan(0.5);
  await page.evaluate(() => window.player.seek(60));
  await expect.poll(yellow).toBeLessThan(0.5);

  // The walker lies on the map, with a button of its own.
  const walker = map.getByRole('button', { name: 'walker · 1' });
  const pink = () =>
    page.evaluate(() => window.find('[data-channel="districts"] canvas', [255, 105, 180], 6)?.count ?? 0);
  expect(await pink()).toBeGreaterThan(20);
  await walker.click();
  await expect.poll(pink).toBe(0);

  const box = (await canvas.boundingBox())!;
  const side = Math.min(box.width, box.height) - 24;
  const at = (x: number, y: number) => ({
    x: box.width / 2 + (x / 100 - 0.5) * side,
    y: box.height / 2 - (y / 100 - 0.5) * side,
  });
  const detail = map.locator('.cxp-inspect-value');
  await canvas.click({ position: at(25, 10) });
  await expect(detail).toHaveText('districts · area 0 · West · value 1');
  await canvas.click({ position: at(75, 25) }); // the lake in East
  await expect(detail).toHaveText('Select an item to inspect · drag to pan');
  await canvas.click({ position: at(50, 75) });
  await expect(detail).toHaveText('districts · line 2 · value 0.5');
  await map.screenshot({ path: test.info().outputPath('map.png') });
});

test('draws y up, and grid row 0 at the bottom', async ({ page }) => {
  await setup(page);
  await loadKitchen(page);
  // Landmarks: A (10, 10) is tomato, C (50, 90) is sky blue; y up puts A low and C high.
  const a = await page.evaluate(() => window.find('[data-channel="landmarks"] canvas', [255, 99, 71]));
  const c = await page.evaluate(() => window.find('[data-channel="landmarks"] canvas', [56, 189, 248]));
  const size = await page.evaluate(() => window.paint('[data-channel="landmarks"] canvas'));
  expect(a && c).toBeTruthy();
  expect(a!.y).toBeGreaterThan(size.height / 2);
  expect(c!.y).toBeLessThan(size.height / 2);
  expect(a!.x).toBeLessThan(c!.x);
  // Heat: the hot spot is row 4 of 32 from the bottom, column 6 of 48: lower left. magma's top is (252, 253, 191).
  const hot = await page.evaluate(() => window.find('[data-channel="heat"] canvas', [252, 253, 191], 40));
  const grid = await page.evaluate(() => window.paint('[data-channel="heat"] canvas'));
  expect(hot).toBeTruthy();
  expect(hot!.y).toBeGreaterThan(grid.height * 0.6);
  expect(hot!.x).toBeLessThan(grid.width * 0.4);
});

test('per-point sizes and CSS colors, numbers through the palette over vmin/vmax', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const nd = (data: number[], shape: number[]) => ({ dtype: 'f32' as const, shape, data: Float32Array.from(data) });
    window.player.reset({ channels: { order: [], items: {} } });
    window.player.pushFrame({
      step: 0,
      t: 0,
      channels: {
        sized: {
          kind: 'points',
          xy: nd([25, 50, 75, 50], [2, 2]),
          color: ['#ff0000', '#00ff00'],
          size: nd([2, 12], [2]),
          bounds: [0, 0, 100, 100],
        },
        mapped: {
          kind: 'points',
          xy: nd([25, 50, 75, 50], [2, 2]),
          color: nd([-5, 7], [2]), // clamped to vmin and vmax: black and white in gray
          palette: 'gray',
          vmin: 0,
          vmax: 1,
          size: 8,
          bounds: [0, 0, 100, 100],
        },
      },
    });
  });
  await settle(page);
  const red = await page.evaluate(() => window.find('[data-channel="sized"] canvas', [255, 0, 0], 30));
  const green = await page.evaluate(() => window.find('[data-channel="sized"] canvas', [0, 255, 0], 30));
  expect(red && green).toBeTruthy();
  expect(green!.count).toBeGreaterThan(red!.count * 10); // radius 12 vs 2
  expect(green!.x).toBeGreaterThan(red!.x);
  const white = await page.evaluate(() => window.find('[data-channel="mapped"] canvas', [255, 255, 255], 12));
  const black = await page.evaluate(() => window.find('[data-channel="mapped"] canvas', [0, 0, 0], 6));
  expect(white).toBeTruthy();
  expect(black).toBeTruthy();
  const size = await page.evaluate(() => window.paint('[data-channel="mapped"] canvas'));
  expect(white!.x).toBeGreaterThan(size.width / 2);
  await expect(page.locator('[data-channel="mapped"] .cxp-legend')).toHaveText('01');
});

test('a grid wider than a canvas can be is sampled to fit, not drawn blank', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const cols = 20_000;
    const values = Float32Array.from({ length: cols * 2 }, (_, i) => (i % cols) / cols);
    window.player.reset({ channels: { order: [], items: {} } });
    window.player.pushFrame({
      step: 0,
      t: 0,
      channels: { wide: { kind: 'grid', values: { dtype: 'f32', shape: [2, cols], data: values }, palette: 'turbo' } },
    });
  });
  await settle(page);
  await expect(page.locator('[data-channel="wide"] .cxp-panel-meta')).toHaveText('2 × 20000 (sampled to fit)');
  const stats = await page.evaluate(() => window.paint('[data-channel="wide"] canvas'));
  expect(stats.colors).toBeGreaterThan(20);
});

test('replay controls: play, pause, step, seek, speed and keyboard', async ({ page }) => {
  await setup(page);
  await loadKitchen(page);
  const state = () => page.evaluate(() => window.player.state);
  await page.getByRole('button', { name: 'Step forward' }).click();
  expect((await state()).frame).toBe(1);
  await page.getByRole('combobox', { name: 'Speed' }).selectOption('2');
  await page.getByRole('combobox', { name: 'Speed' }).selectOption('1');
  await page.getByRole('button', { name: 'Play' }).click();
  // 30 frames a second at 1x: past the first chunk (20 frames) well before the end (60).
  await expect.poll(async () => (await state()).frame, { timeout: 5000, intervals: [50] }).toBeGreaterThan(22);
  await page.getByRole('button', { name: 'Pause' }).click();
  const paused = (await state()).frame;
  await page.waitForTimeout(200);
  expect((await state()).frame).toBe(paused);
  const seek = page.getByRole('slider', { name: 'Frame' });
  await seek.focus();
  await page.keyboard.press('Home');
  expect((await state()).frame).toBe(0);
  await page.keyboard.press('ArrowRight');
  expect((await state()).frame).toBe(1);
  await expect(seek).toHaveAttribute('aria-valuetext', 'step 1 / 60 · t 0.1');
  await page.getByRole('button', { name: 'Reset' }).click();
  expect((await state()).frame).toBe(0);
  expect(await page.evaluate(() => window.events)).toEqual([]); // replay controls stay inside the player
});

test('axis labels make a scatter plot: x and y each fill the panel, and zooming stays between the axes', async ({
  page,
}) => {
  await setup(page);
  await page.evaluate(() => {
    const nd = (data: number[], shape: number[]) => ({ dtype: 'f32' as const, shape, data: Float32Array.from(data) });
    window.player.reset({ channels: { order: [], items: {} } });
    window.player.pushFrame({
      step: 0,
      t: 0,
      channels: {
        income: {
          kind: 'points',
          xy: nd([0, 0, 100, 50_000], [2, 2]),
          color: ['#ff0000', '#00ff00'],
          size: 8,
          bounds: [0, 0, 100, 50_000],
          x_label: 'age',
          y_label: 'coins a year',
        },
      },
    });
  });
  await settle(page);
  const panel = page.locator('[data-channel="income"]');
  const canvas = panel.locator('canvas');
  const find = (color: [number, number, number]) =>
    page.evaluate((c) => window.find('[data-channel="income"] canvas', c), color);
  const size = await page.evaluate(() => window.paint('[data-channel="income"] canvas'));
  const [low, high] = [(await find([255, 0, 0]))!, (await find([0, 255, 0]))!];
  expect(low.x).toBeLessThan(size.width * 0.2);
  expect(low.y).toBeGreaterThan(size.height * 0.8);
  expect(high.x).toBeGreaterThan(size.width * 0.9);
  expect(high.y).toBeLessThan(size.height * 0.2);
  await canvas.press(']');
  await expect(panel.locator('.cxp-inspect-value')).toHaveText('income · index 0 · age 0 · coins a year 0');
  await panel.screenshot({ path: test.info().outputPath('scatter.png') });

  await canvas.press('Escape');
  for (let i = 0; i < 4; i++) await canvas.press('+');
  await settle(page);
  expect(await find([255, 0, 0]), 'the corners are out of view').toBeNull();
  await panel.screenshot({ path: test.info().outputPath('zoomed.png') });
});

test('without bounds, the view has the whole trail of a frame that is shown first', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    window.player.reset({ channels: { order: [], items: {} } });
    // All before the next paint: only the last frame is drawn.
    for (let step = 0; step < 30; step++) {
      const xy = { dtype: 'f32' as const, shape: [1, 2], data: Float32Array.of(step, step) };
      window.player.pushFrame({
        step,
        t: step,
        channels: { walk: { kind: 'points', xy, color: '#ff0000', size: 6, trail: 30 } },
      });
    }
  });
  await settle(page);
  const { width, height } = await page.evaluate(() => window.paint('[data-channel="walk"] canvas'));
  const point = (await page.evaluate(() => window.find('[data-channel="walk"] canvas', [255, 0, 0])))!;
  expect(point.y, 'the point is at the top end of its trail').toBeLessThan(height * 0.2);
  expect(point.x).toBeGreaterThan(width * 0.6);
});

test('pan and zoom a spatial panel', async ({ page }) => {
  await setup(page);
  await loadKitchen(page);
  const canvas = page.locator('[data-channel="landmarks"] canvas');
  const before = await page.evaluate(() => window.find('[data-channel="landmarks"] canvas', [255, 99, 71]));
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -400);
  await settle(page);
  const zoomed = await page.evaluate(() => window.find('[data-channel="landmarks"] canvas', [255, 99, 71]));
  expect(zoomed!.count).toBeGreaterThan(before!.count * 0); // still drawn (maybe off screen if zoomed past it)
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2 + 30, { steps: 4 });
  await page.mouse.up();
  await canvas.dblclick();
  await settle(page);
  const reset = await page.evaluate(() => window.find('[data-channel="landmarks"] canvas', [255, 99, 71]));
  expect(Math.round(reset!.x)).toBe(Math.round(before!.x));
  await canvas.focus();
  await page.keyboard.press('+');
  await page.keyboard.press('0');
  await settle(page);
  const again = await page.evaluate(() => window.find('[data-channel="landmarks"] canvas', [255, 99, 71]));
  expect(Math.round(again!.y)).toBe(Math.round(before!.y));
});

test('params form emits values', async ({ page }) => {
  await setup(page);
  await loadKitchen(page);
  await page.getByRole('checkbox', { name: 'wrap' }).uncheck();
  await page.getByRole('combobox', { name: 'layout' }).selectOption('grid');
  const n = page.getByRole('spinbutton', { name: 'n value' });
  await n.fill('1234');
  await n.press('Enter');
  await n.blur();
  await expect.poll(() => page.evaluate(() => window.events.length)).toBe(3);
  expect(await page.evaluate(() => window.events.at(-1))).toEqual({ params: { n: 1234, wrap: false, layout: 'grid' } });
});

test('live mode: frames render, controls go to the host, history scrubs', async ({ page }) => {
  await setup(page);
  await page.evaluate(async () => {
    const { channels, frames } = (await (await fetch('/live.json')).json()) as {
      channels: Api.ChannelIndex;
      frames: { header: object; buffers: string[] }[];
    };
    window.player.reset({ channels: { order: [], items: {} } });
    window.player.setStatus({ status: 'running' });
    for (const f of frames.slice(0, 40)) {
      const buffers = f.buffers.map((b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0)).buffer);
      window.player.pushFrame(window.P.decodeFrame(f.header, buffers));
    }
    window.player.setChannels(channels);
  });
  await page.waitForTimeout(300);
  await settle(page);
  expect(await page.evaluate(() => window.player.state)).toMatchObject({
    mode: 'live',
    frames: 40,
    step: 39,
    following: true,
  });
  for (const channel of ['flock', 'contacts', 'heat', 'landmarks']) {
    const stats = await page.evaluate((c) => window.paint(`[data-channel="${c}"] canvas`), channel);
    expect(stats.fraction, `${channel} draws something`).toBeGreaterThan(0.001);
  }
  await expect(page.locator('[data-chart]')).toHaveCount(2); // SIR grouped once the index arrived
  await page.getByRole('button', { name: 'Pause' }).click();
  await page.getByRole('button', { name: 'Step forward' }).click();
  await page.getByRole('combobox', { name: 'Speed' }).selectOption('2');
  expect(await page.evaluate(() => window.events)).toEqual([
    { control: { action: 'pause' } },
    { control: { action: 'step' } },
    { control: { action: 'speed', value: 2 } },
  ]);
  const seek = page.getByRole('slider', { name: 'Frame' });
  await seek.focus();
  await page.keyboard.press('Home');
  expect(await page.evaluate(() => window.player.state)).toMatchObject({ frame: 0, step: 0, following: false });
  await page.getByRole('button', { name: 'Live' }).click();
  expect(await page.evaluate(() => window.player.state)).toMatchObject({ step: 39, following: true });
  await page.screenshot({ path: test.info().outputPath('live.png'), fullPage: true });
});

test('measured values are rings over the line, also where the run does not reach', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const cases = [3, 8, 28, 75, 221, 291, 255, 235, 190, 125, 70, 28, 12, 5];
    const measured = { t: cases.map((_, day) => day), values: cases };
    window.player.reset({
      channels: {
        order: ['ill', 'well'],
        items: {
          ill: { kind: 'metric', group: 'boys', measured },
          well: { kind: 'metric', group: 'boys', unit: 'boys' },
        },
      },
    });
    for (let step = 0; step <= 60; step++) {
      const t = step / 10;
      const ill = 290 / (1 + ((t - 5.2) / 1.6) ** 4);
      window.player.pushFrame({
        step,
        t,
        channels: {},
        metrics: [
          ['ill', ill],
          ['well', 763 - ill],
        ],
      });
    }
  });
  await settle(page);
  const chart = page.locator('[data-chart="group:boys"]');
  await expect(chart.locator('.cxp-chart-legend')).toContainText('measured');
  await expect(chart.locator('canvas')).toHaveAccessibleName(/with what was measured of ill/);
  // The lines end at day 6 of 13: only the rings are colored to the right of day 8.
  const colored = await chart.locator('canvas').evaluate((canvas: HTMLCanvasElement) => {
    const x = Math.round(canvas.width * 0.68);
    const { data } = canvas.getContext('2d')!.getImageData(x, 0, canvas.width - x, canvas.height);
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      const rgb = [data[i]!, data[i + 1]!, data[i + 2]!];
      if (Math.max(...rgb) - Math.min(...rgb) > 60) count++;
    }
    return count;
  });
  expect(colored).toBeGreaterThan(50);
  await page.screenshot({ path: test.info().outputPath('measured.png'), fullPage: true });
});

test('shows a simulation error and a broken chunk', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    window.player.reset({ channels: { order: [], items: {} } });
    window.player.setStatus({
      status: 'failed',
      error: {
        phase: 'step',
        message: 'ZeroDivisionError: division by zero',
        line: 12,
        step: 5,
        source_line: 'x = 1 / n',
      },
    });
  });
  await expect(page.getByRole('alert').first()).toContainText('ZeroDivisionError: division by zero');
  await expect(page.getByRole('alert').first()).toContainText('line 12 · step 5');
  await page.evaluate(() => window.player.loadRecording(window.P.recordingFromUrl('/runs/broken/')));
  await page.evaluate(() => window.player.seek(25));
  await expect(page.locator('.cxp-notice')).toContainText("Couldn't load frames");
  // The player keeps working: earlier frames still show.
  await page.evaluate(() => window.player.seek(3));
  await expect.poll(() => page.evaluate(() => window.player.state.step)).toBe(3);
});

test('light theme', async ({ page }) => {
  await setup(page, 'light');
  await loadKitchen(page);
  const background = await page.locator('.cxp').evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(background).toBe('rgb(245, 246, 250)');
  const plot = await page.evaluate(() => window.paint('[data-channel="flock"] canvas'));
  expect(plot.fraction).toBeGreaterThan(0.001);
  await page.screenshot({ path: test.info().outputPath('light.png'), fullPage: true });
});

test('fits a phone screen', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 740 });
  await setup(page);
  await loadKitchen(page);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  const seek = (await page.getByRole('slider', { name: 'Frame' }).boundingBox())!;
  expect(seek.width).toBeGreaterThan(300); // its own row
  await page.screenshot({ path: test.info().outputPath('phone.png'), fullPage: true });
});

test('the canvas stays put as step and time change width', async ({ page }) => {
  await openPlayerPage(page);
  await page.evaluate(() => {
    window.player = new window.P.Player(document.querySelector('#app')!, { showStatus: false });
    window.player.reset({ channels: { order: [], items: {} }, settings: { steps: 1000 } });
  });
  for (const width of [320, 440, 650, 900]) {
    await page.setViewportSize({ width, height: 740 });
    const tops = await page.evaluate(async () => {
      const xy = { dtype: 'f32' as const, shape: [1, 2], data: Float32Array.of(0, 0) };
      const positions = [];
      for (const step of [99, 100, 101, 110]) {
        window.player.pushFrame({ step, t: step / 10, channels: { flock: { kind: 'points', xy } } });
        await new Promise(requestAnimationFrame);
        positions.push(document.querySelector('canvas')!.getBoundingClientRect().top);
      }
      return positions;
    });
    expect(new Set(tops).size, `canvas at ${width}px: ${tops}`).toBe(1);
    await expect(page.locator('.cxp-live')).toBeInViewport();
    await expect(page.locator('.cxp-seek')).toHaveAttribute('aria-valuetext', 'step 110 / 1000 · t 11');
  }
});

for (const name of interopNames) {
  test(`replays ${name}, recorded by the chaox runtime`, async ({ page }) => {
    await setup(page);
    await page.evaluate((url) => window.player.loadRecording(window.P.recordingFromUrl(url)), `/runs/interop_${name}/`);
    await settle(page);
    await expect(page.locator('.cxp-notice')).toBeHidden();
    const state = await page.evaluate(() => window.player.state);
    expect(state.frames).toBeGreaterThan(1);
    await page.evaluate(() => window.player.seek(window.player.state.frames - 1));
    await expect.poll(() => page.evaluate(() => window.player.state.frame)).toBe(state.frames - 1);
    await page.waitForTimeout(200);
    await settle(page);
    const panels = await page.locator('.cxp-panel[data-channel] canvas').count();
    expect(panels).toBeGreaterThan(0);
    for (let i = 0; i < panels; i++) {
      const stats = await page.evaluate((i) => {
        const canvas = document.querySelectorAll('.cxp-panel[data-channel] canvas')[i]!;
        canvas.setAttribute('data-probe', '1');
        const s = window.paint('[data-probe="1"]');
        canvas.removeAttribute('data-probe');
        return s;
      }, i);
      expect(stats.fraction).toBeGreaterThan(0.0005);
    }
    for (let i = 0; i < (await page.locator('[data-chart] canvas').count()); i++) {
      const stats = await page.evaluate((i) => {
        const canvas = document.querySelectorAll('[data-chart] canvas')[i]!;
        canvas.setAttribute('data-probe', '1');
        const s = window.paint('[data-probe="1"]');
        canvas.removeAttribute('data-probe');
        return s;
      }, i);
      expect(stats.fraction).toBeGreaterThan(0.002);
    }
    if (name === 'labels') {
      // One text label for all points, and per-point CSS colors (tomato and #38bdf8).
      await expect(page.locator('[data-channel="agents"] .cxp-panel-meta')).toHaveText('6 points');
      expect(await page.evaluate(() => window.find('[data-channel="agents"] canvas', [255, 99, 71], 30))).toBeTruthy();
      expect(await page.evaluate(() => window.find('[data-channel="agents"] canvas', [56, 189, 248], 30))).toBeTruthy();
    }
    await page.screenshot({ path: test.info().outputPath(`${name}.png`), fullPage: true });
  });
}

test('origin is only the test origin', async ({ page }) => {
  await openPlayerPage(page);
  expect(page.url().startsWith(ORIGIN)).toBe(true);
});

test('low-memory playback keeps the timeline and exports identical at high screen density', async ({ page }) => {
  await openPlayerPage(page);
  const result = await page.evaluate(async () => {
    Object.defineProperty(window, 'devicePixelRatio', { value: 3, configurable: true });
    const draw = async (lowMemory: boolean) => {
      const player = new window.P.Player(document.querySelector('#app')!, { lowMemory, cacheBytes: 0 });
      try {
        await player.loadRecording(window.P.recordingFromUrl('/runs/kitchen/'));
        await player.seekStep(55);
        await player.seekStep(21);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const canvas = player.element.querySelector<HTMLCanvasElement>('[data-channel="flock"] canvas')!;
        const scale = canvas.width / canvas.getBoundingClientRect().width;
        const png = await player.exportImage({ frame: 21, width: 800, height: 500, panels: 'spatial' });
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await png.arrayBuffer())));
        return { scale, state: player.state, digest, bytes: png.size };
      } finally {
        player.destroy();
      }
    };
    return [await draw(false), await draw(true)] as const;
  });
  expect(result[0].scale).toBeCloseTo(3, 2);
  expect(result[1].scale).toBeCloseTo(2, 2);
  expect(result[1].state).toMatchObject({ step: 21, frames: 61 });
  expect(result[1].state).toEqual(result[0].state);
  expect(result[1].bytes).toBeGreaterThan(5000);
  expect(result[1].digest).toEqual(result[0].digest);
});

test('changing inspection details leave the fitted canvas in place', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 660 });
  await setup(page);
  await page.evaluate(() => {
    document.getElementById('app')!.style.height = '100vh';
    window.player.setFill(true);
    window.player.reset({ channels: { order: [], items: {} } });
  });
  const push = (step: number) =>
    page.evaluate((step) => {
      window.player.pushFrame({
        step,
        t: step,
        metrics: [['speed', step]],
        channels: {
          flock: {
            kind: 'points',
            bounds: [0, 0, 10, 10],
            xy: { dtype: 'f32', shape: [1, 2], data: new Float32Array([step + 1, 5]) },
            label: step === 1 ? 'bird '.repeat(16) : 'A',
            heading: 0,
            sight: 1,
            wrap: true,
          },
        },
      });
    }, step);
  await push(0);
  await settle(page);
  const canvas = page.locator('.cxp-plot-spatial canvas');
  const detail = page.locator('.cxp-inspect-value');
  await canvas.press(']');
  await expect(detail).toContainText('A · x 1');
  const initial = await canvas.boundingBox();
  await push(1);
  await expect(detail).toContainText('bird');
  expect(await canvas.boundingBox()).toEqual(initial);
  expect(
    await detail.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop;
    }),
  ).toBeGreaterThan(0);
  await push(2);
  await expect(detail).toContainText('A · x 3');
  expect(await canvas.boundingBox()).toEqual(initial);
});

test('inspects a moving ID across layers, then seeks on the chart timeline', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const p = window.player;
    p.reset({
      channels: {
        order: ['shore', 'boats'],
        items: { shore: { kind: 'grid' }, boats: { kind: 'points', layer_on: 'shore' } },
      },
    });
    const bounds: Api.Bounds = [0, 0, 10, 10];
    for (let step = 0; step <= 2; step++) {
      const ids = step === 2 ? [14, 27, 39] : [27, 14];
      const xy = step === 2 ? [5, 5, 5.5, 5, 8, 8] : [5, 5, 5.5, 5];
      p.pushFrame({
        step,
        t: step,
        metrics: [['speed', step]],
        channels: {
          shore: {
            kind: 'grid',
            bounds,
            values: { dtype: 'f32', data: new Float32Array([0, 1]), shape: [1, 2] },
            states: ['water', 'land'],
            state_colors: ['#104686', '#218615'],
          },
          boats: {
            kind: 'points',
            bounds,
            xy: { dtype: 'f32', data: new Float32Array(xy), shape: [ids.length, 2] },
            ids: { dtype: 'i32', data: new Int32Array(ids), shape: [ids.length] },
            heading: 0,
            sight: 1,
            color: { dtype: 'f32', data: Float32Array.from(ids, (id) => (id === 14 ? 1 : 0)), shape: [ids.length] },
            states: ['ferry', 'tug', 'land'],
            state_colors: ['#dddddd', '#ff9347', '#218615'],
          },
        },
      });
    }
  });
  await settle(page);
  const scene = page.locator('.cxp-plot-spatial canvas');
  await expect(scene).toHaveCount(1);
  const layer = page.locator('.cxp-layer');
  await expect(layer).toHaveAccessibleName('boats · 3');
  // What every color in the picture means, each said once.
  await expect(page.locator('.cxp-state-keys .cxp-key')).toHaveText(['water', 'land', 'ferry', 'tug']);
  await scene.click();
  await expect(page.locator('.cxp-inspect-value')).toContainText('ID 14 · tug · x 5 ·');
  const chart = page.locator('.cxp-plot-chart canvas');
  await chart.press('Home');
  await expect.poll(() => page.evaluate(() => window.player.state.step)).toBe(0);
  await expect(page.locator('.cxp-inspect-value')).toContainText('ID 14 · tug · x 5.5 ·');
  await chart.click();
  await expect.poll(() => page.evaluate(() => window.player.state.step)).toBe(1);
  await expect(layer).toHaveAccessibleName('boats · 2');
  await expect(layer).toHaveAttribute('aria-pressed', 'true');
  await layer.click();
  await expect(layer).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.cxp-inspect-value')).toContainText('Layer hidden');
  await scene.click();
  await expect(page.locator('.cxp-inspect-value')).toContainText('Row 0');
});
