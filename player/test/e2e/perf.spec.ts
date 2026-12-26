/**
 * Draw time and frame rate for 250k points. It runs as its own Playwright project after the others (see
 * playwright.config.ts), so other tests don't compete for the CPU while it measures.
 */

import { expect, test } from '@playwright/test';
import { setup } from './harness';

test('250k points stay interactive', async ({ page }) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const n = 250_000;
    const frames = [0, 1, 2, 3].map((k) => {
      const xy = new Float32Array(n * 2);
      const color = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const a = i * 2.399963 + k * 0.05;
        const r = Math.sqrt(i / n) * 48;
        xy[i * 2] = 50 + r * Math.cos(a);
        xy[i * 2 + 1] = 50 + r * Math.sin(a);
        color[i] = r;
      }
      return {
        step: k,
        t: k,
        channels: {
          cloud: {
            kind: 'points' as const,
            xy: { dtype: 'f32' as const, shape: [n, 2], data: xy },
            color: { dtype: 'f32' as const, shape: [n], data: color },
            trail: 2,
            bounds: [0, 0, 100, 100] as [number, number, number, number],
          },
        },
      };
    });
    window.player.reset({ channels: { order: ['cloud'], items: { cloud: { kind: 'points' } } } });
    window.player.pushFrame(frames[0]!);
    // Let layout size the canvas before timing draws.
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const render = (window.player as unknown as { render(): void }).render.bind(window.player);
    const draws: number[] = [];
    for (let k = 1; k < 13; k++) {
      window.player.pushFrame({ ...frames[k % 4]!, step: k, t: k });
      const t0 = performance.now();
      render();
      draws.push(performance.now() - t0);
    }
    // Frame rate while pushing a new frame every animation frame.
    const stamps: number[] = [];
    await new Promise<void>((resolve) => {
      let k = 13;
      const loop = (now: number): void => {
        stamps.push(now);
        window.player.pushFrame({ ...frames[k % 4]!, step: k, t: k });
        k++;
        if (stamps.length < 40) requestAnimationFrame(loop);
        else resolve();
      };
      requestAnimationFrame(loop);
    });
    draws.sort((a, b) => a - b);
    const best = draws[0]!;
    const canvas = document.querySelector('[data-channel="cloud"] canvas') as HTMLCanvasElement;
    return {
      pixels: canvas.width * canvas.height,
      best,
      median: draws[Math.floor(draws.length / 2)]!,
      fps: ((stamps.length - 1) * 1000) / (stamps.at(-1)! - stamps[0]!),
    };
  });
  const summary =
    `250k points on a ${result.pixels} px canvas: draw ${result.best.toFixed(1)} ms best, ` +
    `${result.median.toFixed(1)} ms median, ${result.fps.toFixed(1)} fps`;
  test.info().annotations.push({ type: 'perf', description: summary });
  console.log(summary);
  expect(result.pixels).toBeGreaterThan(100_000);
  const stats = await page.evaluate(() => window.paint('[data-channel="cloud"] canvas'));
  expect(stats.fraction).toBeGreaterThan(0.2);
  // The fastest draw: what the code costs, without the noise of a shared machine.
  expect(result.best).toBeLessThan(100);
  expect(result.fps).toBeGreaterThan(5);
});
