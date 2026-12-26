import type { Page } from '@playwright/test';
import { COUNTER_SIMULATION } from './support/env';
import { test, expect, type Person } from './support/test';

/** The ways to start a simulation: describe it to Chaox AI (the stub model), an example, a Python file. */
test.describe('a new simulation', () => {
  async function openDialog(page: Page, person: Person) {
    await page.goto(`/w/${person.slug}/simulations`);
    await page.getByTestId('create-simulation').click();
    await expect(page.getByRole('dialog', { name: 'New simulation' })).toBeVisible();
  }

  test('described: Chaox AI starts on it in the editor, once', async ({ page, person }) => {
    await openDialog(page, person);
    await expect(page.getByTestId('new-prompt')).toBeFocused();
    await page.getByTestId('new-prompt').fill('A random walk');
    await expect(page.getByTestId('new-name')).toHaveValue('A random walk');
    await page.getByTestId('create').click();

    await expect(page.getByRole('heading', { level: 1, name: 'A random walk' })).toBeVisible();
    await expect(page.getByTestId('ai-code')).toContainText('Checked and ran', {
      timeout: 180_000,
    });

    // The same message isn't sent again.
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'A random walk' })).toBeVisible();
    await expect(page.getByTestId('ai-panel')).toHaveCount(0);
  });

  test('from an example: its picture, its name and its code', async ({ page, person }) => {
    await openDialog(page, person);
    await page.getByTestId('start-example').click();
    const pictures = page.getByTestId('new-simulation').locator('img');
    await expect(pictures.first()).toBeVisible();
    for (const picture of await pictures.all()) {
      await picture.scrollIntoViewIfNeeded();
      await expect
        .poll(() => picture.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth))
        .toBeGreaterThan(0);
    }
    await page.getByTestId('example-boids').click();
    await expect(page.getByTestId('new-name')).toHaveValue('Boids flocking');
    await page.getByTestId('new-name').press('Enter');

    await expect(page.getByRole('heading', { level: 1, name: 'Boids flocking' })).toBeVisible();
    await expect(page.locator('.cm-content').first()).toContainText('Boids flocking');
  });

  test('from a Python file, on a phone', async ({ page, person }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await openDialog(page, person);
    await page.getByTestId('start-file').click();
    await page.getByTestId('new-file').setInputFiles({
      name: 'counter.py',
      mimeType: 'text/x-python',
      buffer: Buffer.from(`"""Counting up\n\nOne at a time.\n"""\n${COUNTER_SIMULATION}`),
    });
    await expect(page.getByTestId('new-name')).toHaveValue('Counting up');
    const body = page.getByTestId('new-simulation').locator('.dialog-body');
    expect(await body.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    await page.getByTestId('create').click();

    await expect(page.getByRole('heading', { level: 1, name: 'Counting up' })).toBeVisible();
    await page.getByRole('tab', { name: 'Info' }).click();
    await expect(page.getByRole('definition').filter({ hasText: 'One at a time.' })).toBeVisible();
  });
});
