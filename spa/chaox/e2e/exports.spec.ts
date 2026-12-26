import { readFileSync } from 'node:fs';
import type { Download, Page } from '@playwright/test';
import { collectCspViolations } from './support/env';
import { RECORDED_SIMULATION, RECORDING, uploadRecording } from './support/recording';
import { test, expect } from './support/test';

/**
 * The Export menu (C17): a saved run (a recording the runtime wrote, uploaded as a browser run) exported as GIF,
 * WebM, CSV, Parquet and zip from the runs list and the replay dialog, through the API with the app's credentials,
 * under the app's Content-Security-Policy; and videos with options (size, panels, title).
 */

async function bytesOf(download: Download): Promise<Buffer> {
  return readFileSync((await download.path())!);
}

/** A WebM's frame size: its Video element's PixelWidth (0xB0) and PixelHeight (0xBA), two-byte values here. */
function webmSize(webm: Buffer): [number, number] {
  const at = (id: number) => {
    const i = webm.indexOf(Buffer.from([id, 0x82]));
    expect(i, `element ${id.toString(16)}`).toBeGreaterThan(0);
    return webm.readUInt16BE(i + 2);
  };
  return [at(0xb0), at(0xba)];
}

test.describe('exports', () => {
  let slug = '';
  let simulationId = '';
  const simulationName = 'e2e exports';
  let runId = '';

  test.beforeEach(async ({ person, request }) => {
    slug = person.slug;
    simulationId = await person.createSimulation({
      name: simulationName,
      sourceCode: RECORDED_SIMULATION,
    });
    runId = await uploadRecording(request, simulationId);
  });

  async function openRuns(page: Page): Promise<void> {
    await page.goto(`/w/${slug}/simulations/${simulationId}`);
    await page.getByRole('tab', { name: 'Runs', exact: true }).first().click();
    await expect(page.getByTestId('run-item').first()).toHaveAttribute('data-run-id', runId);
  }

  /** Opens the run's Export menu, chooses `kind`, and waits for the file. */
  async function exportAs(page: Page, kind: string): Promise<Download> {
    const run = page.getByTestId('run-item').first();
    await run.getByTestId('export-run').click();
    const download = page.waitForEvent('download', { timeout: 120_000 });
    await run.getByTestId(`export-${kind}`).click();
    return download;
  }

  test('exports a run as GIF, WebM, CSV, Parquet and zip from the runs list', async ({ page }) => {
    const violations = collectCspViolations(page);
    await openRuns(page);
    const stem = `run-${runId.slice(0, 8)}`;

    const gif = await exportAs(page, 'gif');
    expect(gif.suggestedFilename()).toBe(`${stem}.gif`);
    expect((await bytesOf(gif)).subarray(0, 6).toString('latin1')).toBe('GIF89a');

    const csv = await exportAs(page, 'csv');
    expect(csv.suggestedFilename()).toBe(`${stem}-metrics.csv`);
    expect((await bytesOf(csv)).equals(RECORDING['metrics.csv']!)).toBe(true);

    const parquet = await exportAs(page, 'parquet');
    expect(parquet.suggestedFilename()).toBe(`${stem}-metrics.parquet`);
    const pq = await bytesOf(parquet);
    expect([pq.subarray(0, 4).toString('latin1'), pq.subarray(-4).toString('latin1')]).toEqual([
      'PAR1',
      'PAR1',
    ]);

    const zip = await exportAs(page, 'zip');
    expect(zip.suggestedFilename()).toBe(`${stem}.zip`);
    const archive = await bytesOf(zip);
    expect(archive.subarray(0, 4).toString('latin1')).toBe('PK\u0003\u0004');
    for (const path of Object.keys(RECORDING))
      expect(archive.includes(Buffer.from(path))).toBe(true);
    // Stored, not compressed: each file's bytes are in the archive as they are.
    expect(archive.includes(RECORDING['frames/000000.cxf.gz']!)).toBe(true);

    // WebM wherever this browser has WebCodecs: Playwright's Chromium does, on localhost or https.
    const run = page.getByTestId('run-item').first();
    await run.getByTestId('export-run').click();
    if (await page.evaluate(() => typeof VideoEncoder !== 'undefined')) {
      const download = page.waitForEvent('download', { timeout: 120_000 });
      await run.getByTestId('export-webm').click();
      await expect(run.getByTestId('export-progress')).toBeVisible();
      const webm = await download;
      expect(webm.suggestedFilename()).toBe(`${stem}.webm`);
      expect((await bytesOf(webm)).subarray(0, 4).toString('hex')).toBe('1a45dfa3');
    }
    // The player drew off screen in this page and was removed afterwards.
    await expect(page.getByTestId('export-player')).toHaveCount(0);
    expect(violations).toEqual([]);
  });

  test('exports from the replay dialog, with an Open in Python snippet', async ({ page }) => {
    await openRuns(page);
    await page.getByTestId('replay-run').first().click();
    const dialog = page.getByTestId('replay-dialog');
    await expect(dialog).toBeVisible();

    await dialog.getByTestId('export-run').click();
    // The menu just opened over the player's frame, which the browser may still send a click to.
    await dialog.getByTestId('export-python').press('Enter');
    const snippet = dialog.getByTestId('python-snippet');
    await expect(snippet).toContainText(`cx.read_run("run-${runId.slice(0, 8)}")`);
    await expect(snippet).toContainText('pd.read_parquet');
    const download = page.waitForEvent('download', { timeout: 120_000 });
    await snippet.getByTestId('python-download').click();
    expect((await download).suggestedFilename()).toBe(`run-${runId.slice(0, 8)}.zip`);

    // Escape closes an open menu before the dialog.
    await dialog.getByTestId('export-run').click();
    await expect(dialog.getByTestId('export-menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog.getByTestId('export-menu')).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  });

  test('exports a GIF and a video with options: size, panels and title, remembered', async ({
    page,
  }) => {
    const violations = collectCspViolations(page);
    // A new browser context: nothing remembered yet.
    await openRuns(page);
    const run = page.getByTestId('run-item').first();
    const dialog = page.getByTestId('export-options-dialog');
    const openOptions = async () => {
      await run.getByTestId('export-run').click();
      await run.getByTestId('export-options').click();
      await expect(dialog).toBeVisible();
    };

    await openOptions();
    // The quick defaults, the simulation's name as the title, and the run's own panels (from its run.json).
    await expect(dialog.getByTestId('export-size-medium')).toHaveAttribute('aria-pressed', 'true');
    await expect(dialog.getByTestId('export-title')).toHaveValue(simulationName);
    await expect(dialog.locator('input[data-panel]')).toHaveCount(3);
    for (const id of ['channel:flock', 'metric:polarisation', 'metric:mean speed']) {
      await expect(dialog.locator(`input[data-panel="${id}"]`)).toBeChecked();
    }

    await dialog.getByTestId('export-format-gif').click();
    await expect(dialog.getByTestId('export-size-small')).toContainText('480 × 270');
    await dialog.getByTestId('export-size-small').click();
    await dialog.locator('input[data-panel="metric:mean speed"]').uncheck();
    await dialog.getByTestId('export-title').fill('Boids, small');
    let download = page.waitForEvent('download', { timeout: 120_000 });
    await dialog.getByTestId('export-options-submit').click();
    await expect(dialog).toHaveCount(0);
    const gif = await bytesOf(await download);
    expect(gif.subarray(0, 6).toString('latin1')).toBe('GIF89a');
    // The GIF's logical screen: the size chosen, not the default 640 x 360.
    expect([gif.readUInt16LE(6), gif.readUInt16LE(8)]).toEqual([480, 270]);

    // The dialog starts where it was left, in this browser, after a reload too.
    await page.reload();
    await page.getByRole('tab', { name: 'Runs', exact: true }).first().click();
    await openOptions();
    await expect(dialog.getByTestId('export-format-gif')).toHaveAttribute('aria-pressed', 'true');
    await expect(dialog.getByTestId('export-size-small')).toHaveAttribute('aria-pressed', 'true');
    await expect(dialog.getByTestId('export-title')).toHaveValue(simulationName);

    // A large WebM, where this browser has WebCodecs (Playwright's Chromium does, on localhost or https).
    if (await page.evaluate(() => typeof VideoEncoder !== 'undefined')) {
      await dialog.getByTestId('export-format-webm').click();
      await expect(dialog.getByTestId('export-size-large')).toContainText('1920 × 1080');
      await dialog.getByTestId('export-size-large').click();
      await dialog.getByTestId('export-title-on').uncheck();
      download = page.waitForEvent('download', { timeout: 180_000 });
      await dialog.getByTestId('export-options-submit').click();
      const webm = await bytesOf(await download);
      expect(webm.subarray(0, 4).toString('hex')).toBe('1a45dfa3');
      expect(webmSize(webm)).toEqual([1920, 1080]);
    } else {
      await page.keyboard.press('Escape');
    }
    await expect(page.getByTestId('export-player')).toHaveCount(0);
    expect(violations).toEqual([]);
  });
});
