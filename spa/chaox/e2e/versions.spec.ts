import type { APIRequestContext, Page } from '@playwright/test';
import { collectCspViolations } from './support/env';
import { test, expect } from './support/test';

/**
 * Versions (nothing runs Python): Publish asks for notes and shows what changed since the last version; the Info tab
 * lists the versions newest first with their notes; Changes compares any two versions, or a version with the editor;
 * Open in editor puts an old version's code in the editor, unsaved, and Save keeps it. The public page lists the
 * published versions with their notes, and compares them.
 */

const V1 = `"""Versions e2e"""

import chaox as cx

cx.settings(steps=10, dt=0.1)


def setup(sim):
    sim.n = 5


def step(sim, dt):
    cx.metric("n", sim.n)
`;

const V2 = V1.replace('sim.n = 5', 'sim.n = 10');

interface Version {
  id: string;
  versionNumber: number;
  isLocked: boolean;
  notes?: string | null;
}

async function versions(request: APIRequestContext, id: string): Promise<Version[]> {
  const response = await request.get(`/api/simulations/${id}`);
  expect(response.ok(), await response.text()).toBeTruthy();
  return ((await response.json()) as { versions: Version[] }).versions;
}

/** Publish from the editor's header, with these notes; waits for the version list to show the new version. */
async function publish(page: Page, notes: string): Promise<void> {
  await page.getByTestId('publish').click();
  const dialog = page.getByTestId('publish-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('publish-notes').fill(notes);
  const published = page.waitForResponse(
    (r) => /\/api\/simulations\/[^/]+\/versions$/.test(r.url()) && r.request().method() === 'POST'
  );
  await dialog.getByTestId('confirm-publish').click();
  expect((await published).ok()).toBeTruthy();
  await expect(dialog).toBeHidden();
}

test.describe('versions', () => {
  test('publish with notes, compare versions, and open an old one in the editor', async ({
    page,
    person,
    request,
  }) => {
    const violations = collectCspViolations(page);
    const id = await person.createSimulation({ sourceCode: V1, isPublic: true });

    await page.goto(`/w/${person.slug}/simulations/${id}`);
    const editor = page.locator('.cm-content').first();
    await expect(editor).toContainText('sim.n = 5');
    // A simulation marked public remains workspace-only until the first published version.
    const visibilityHint = page.getByTestId('save-public-hint');
    await expect(visibilityHint).toHaveText(
      'Only this workspace can see the draft until you publish.'
    );

    // The first publish has nothing to compare with; its notes go on v1.
    await page.getByTestId('publish').click();
    await expect(page.getByTestId('first-publish')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('publish-dialog')).toBeHidden();
    await publish(page, 'First cut.\nn starts at 5.');
    // Everyone can open it now: the Share dialog has its link.
    await expect(page.getByTestId('share-address-value')).toHaveValue(
      new RegExp(`/simulations/${id}$`)
    );
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('share-dialog')).toBeHidden();
    await expect(visibilityHint).toHaveText('Only this workspace sees the draft. v1 is public.');

    // A change saved to the draft (through the API, as an agent would), then the second publish shows it.
    const put = await request.put(`/api/simulations/${id}/current`, { data: { sourceCode: V2 } });
    expect(put.ok(), await put.text()).toBeTruthy();
    await page.reload();
    await expect(editor).toContainText('sim.n = 10');
    await expect(visibilityHint).toHaveText('Only this workspace sees the draft. v1 is public.');
    await page.getByTestId('publish').click();
    const publishDialog = page.getByTestId('publish-dialog');
    await expect(publishDialog).toContainText('Changes since v1');
    await expect(publishDialog.getByTestId('diff-summary')).toContainText('1 line added');
    await expect(publishDialog.getByTestId('diff-summary')).toContainText('1 removed');
    await page.keyboard.press('Escape');
    await publish(page, 'n starts at 10.');
    await expect(visibilityHint).toHaveText('Only this workspace sees the draft. v2 is public.');

    const stored = await versions(request, id);
    expect(stored.map((v) => [v.versionNumber, v.isLocked, v.notes ?? null])).toEqual([
      [1, true, 'First cut.\nn starts at 5.'],
      [2, true, 'n starts at 10.'],
      [3, false, null],
    ]);

    // The Info tab lists them newest first, with their notes.
    await page
      .getByRole('tablist', { name: 'Simulation' })
      .getByRole('tab', { name: 'Info' })
      .click();
    const rows = page.getByTestId('versions').locator('li');
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText('v3');
    await expect(rows.nth(1).getByTestId('version-notes')).toHaveText('n starts at 10.');
    await expect(rows.nth(2).getByTestId('version-notes')).toContainText('First cut.');

    // Changes on v2: what changed from v1; then v1 against the draft, which has the same code as v2.
    await rows.nth(1).getByTestId('version-changes').click();
    const dialog = page.getByTestId('version-dialog');
    await expect(dialog.getByTestId('compare-from')).toHaveValue(stored[0].id);
    await expect(dialog.getByTestId('compare-to')).toHaveValue(stored[1].id);
    await expect(dialog.getByTestId('diff-summary')).toContainText('1 line added');
    await expect(dialog).toContainText('sim.n = 10');
    await dialog.getByTestId('compare-from').selectOption({ label: 'v2' });
    await dialog.getByTestId('compare-to').selectOption({ label: 'v3 (draft)' });
    await expect(dialog.getByTestId('diff-summary')).toHaveText('No changes to sim.py.');
    await expect(dialog.getByTestId('data-file-changes')).toHaveText('Data files: the same.');

    // v2's code is the editor's: nothing to open. v1's goes into the editor, unsaved, until Save.
    await dialog.getByTestId('version-code-tab').click();
    await expect(dialog.getByTestId('in-editor')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await rows.nth(2).getByRole('button', { name: 'v1: its code' }).click();
    await expect(dialog).toContainText('sim.n = 5');
    await expect(dialog.locator('#restore-hint')).toContainText("data files aren't restored");
    await dialog.getByTestId('open-in-editor').click();
    await expect(dialog).toBeHidden();
    await expect(editor).toContainText('sim.n = 5');
    await expect(page.getByTestId('save')).toBeEnabled();
    const draft = stored[2];
    const saved = page.waitForResponse(
      (r) => r.url().endsWith(`/api/simulations/${id}/current`) && r.request().method() === 'PUT'
    );
    await page.getByTestId('save').click();
    expect((await saved).ok()).toBeTruthy();
    const draftDetail = await request.get(`/api/simulations/${id}/versions/${draft.id}`);
    expect(((await draftDetail.json()) as { sourceCode: string }).sourceCode).toBe(V1);

    // The public page lists the published versions only, with their notes, and compares them.
    await page.goto(`/simulations/${id}`);
    await page
      .getByRole('tablist', { name: 'Simulation' })
      .getByRole('tab', { name: 'Info' })
      .click();
    const published = page.getByTestId('published-versions').locator('li');
    await expect(published).toHaveCount(2);
    await expect(published.nth(0)).toContainText('n starts at 10.');
    await expect(published.nth(1)).toContainText('First cut.');
    await published.nth(0).getByTestId('version-changes').click();
    const publicDialog = page.getByTestId('version-dialog');
    await expect(publicDialog.getByTestId('diff-summary')).toContainText('1 line added');
    await expect(publicDialog.getByTestId('open-in-editor')).toHaveCount(0);

    // A pin stays on the requested release even with a newer version and a draft.
    await page.goto(`/simulations/${id}?version=1`);
    await expect(page.getByRole('button', { name: 'View Python' })).toBeVisible();
    await page.getByRole('button', { name: 'View Python' }).click();
    await expect(page.locator('.cm-content').first()).toContainText('sim.n = 5');
    await page.goto(`/simulations/${id}?version=3`);
    await expect(page.getByRole('heading', { name: "This version isn't available" })).toBeVisible();
    await expect(page.getByTestId('fork')).toBeDisabled();
    expect(violations).toEqual([]);
  });
});
