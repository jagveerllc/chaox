import { expect, test } from '@playwright/test';
import { exportRecording, type HostWindow, isStatus, openHost, playerFrame, startLive, waitFor } from './helpers';

test('Pyodide keeps explicit shared views and categorical colors across the sandbox', async ({ page }) => {
  await openHost(page);
  await startLive(page, `
import chaox as cx
cx.settings(steps=2)

def setup(sim):
    bounds = (0, 0, 10, 10)
    cx.grid("area", [[0, 1]], states={"Water": "#115a99", "Land": "#68cd91"}, bounds=bounds)
    cx.points("fleet", [[2,3], [8,4]], heading=[0,1], ids=[20,21], layer_on="area", bounds=bounds)

def step(sim, dt):
    pass
`, { autoplay: true, seed: 1 });
  const info = await waitFor(page, (m) => m.type === 'info' && (m.channels as { order: string[] }).order.includes('fleet'));
  expect((info.channels as { items: Record<string, unknown> }).items['fleet']).toEqual({ kind: 'points', layer_on: 'area' });
  const frame = playerFrame(page);
  await expect(frame.locator('.cxp-layer')).toHaveText('fleet · 2');
  await expect(frame.locator('.cxp-plot-spatial canvas')).toHaveCount(1);
  await expect(frame.locator('.cxp-state-keys')).toContainText('Water');
  await frame.locator('.cxp-layer').click();
  await expect(frame.locator('.cxp-layer')).toHaveAttribute('aria-pressed', 'false');

  // In the app an autosized iframe starts short. Its content must have an intrinsic height
  // independent of that viewport, even after switching from live to an externally linked scene.
  await waitFor(page, isStatus('completed'));
  await exportRecording(page);
  await page.locator('iframe').first().evaluate((el: HTMLIFrameElement) => {
    el.width = '440';
    el.height = '160';
    const { host } = window as unknown as HostWindow;
    const files = host.lastRecording!.files;
    host.send({ type: 'init', mode: 'replay', sceneOnly: true });
    host.send({ type: 'recording', runJson: host.inspectRecording().runJson, files });
    host.send({ type: 'control', action: 'seek', step: 1, id: 1 });
  });
  await waitFor(page, (m) => m.type === 'seeked' && m.id === 1 && m.step === 1);
  const canvas = frame.locator('.cxp-scene-only canvas');
  await expect.poll(() => canvas.evaluate((el: HTMLCanvasElement) => {
    if (el.height < 350 || el.width < 350) return false;
    const ctx = el.getContext('2d')!;
    const color = ctx.getImageData(Math.floor(el.width / 4), Math.floor(el.height / 2), 1, 1).data;
    return color[0] === 0x11 && color[1] === 0x5a && color[2] === 0x99;
  })).toBe(true);
  await canvas.press('[');
  await expect(frame.locator('.cxp-inspect-value')).toContainText('ID 21');
});
