import type { Page } from '@playwright/test';
import { collectCspViolations } from './support/env';
import { RECORDED_SIMULATION, uploadRecording } from './support/recording';
import { expect, test } from './support/test';

/**
 * Comments on a draft, a run or a sweep: its workspace and whoever has its secret link see them, and people sign in to
 * write. A comment stays its author's to delete after the link was switched off.
 */
test.describe('comments', () => {
  const comments = (page: Page) => page.getByTestId('comments').filter({ visible: true });

  async function post(page: Page, text: string): Promise<void> {
    await comments(page).getByRole('textbox', { name: 'Comment' }).fill(text);
    await comments(page).getByRole('button', { name: 'Post comment' }).click();
    await expect(comments(page).getByRole('article').first()).toContainText(text);
  }

  test('go between a workspace and someone with the secret link to a run', async ({
    page,
    accounts,
    person,
    visitor,
  }) => {
    const guest = await accounts.newPerson();
    const id = await person.createSimulation({ name: 'Drift', sourceCode: RECORDED_SIMULATION });
    const runId = await uploadRecording(person.api, id);
    const link = await person.api.post(`/api/simulations/${id}/links`, { data: { runId } });
    const { id: linkId, url } = (await link.json()) as { id: string; url: string };
    const violations = [page, visitor].map(collectCspViolations);

    // Without an account: to read. Signing in comes back to the same link.
    await visitor.goto(url);
    const replay = visitor.getByTestId('player-frame').contentFrame();
    await expect(replay.getByLabel('Frame')).toBeEnabled({ timeout: 30_000 });
    await expect(comments(visitor)).toContainText('No comments yet.');
    // With the keyboard: right after a scroll the browser still sends a click to the player's frame above.
    await comments(visitor).getByRole('button', { name: 'Sign in to comment' }).press('Enter');
    await visitor.getByLabel('Username').fill(guest.username);
    await visitor.getByRole('button', { name: 'Sign in' }).click();
    await expect(visitor).toHaveURL(url);

    const atStep = comments(visitor).getByRole('checkbox', { name: /^At step/ });
    await atStep.press('Space');
    await expect(atStep).toBeChecked();
    const [step] = /\d+/.exec(await comments(visitor).locator('label:has(input)').innerText())!;
    await post(visitor, 'Why does it slow down here?');
    await expect(atStep).not.toBeChecked();

    // Whoever saved the run hears of it, and gets from there to the comment.
    await page.goto('/simulations');
    const nav = page.getByRole('navigation', { name: 'Main' });
    await expect(nav.getByRole('link', { name: /Notifications.*1/ })).toBeVisible();
    await nav.getByRole('link', { name: /Notifications/ }).click();
    await expect(page).toHaveURL('/notifications');
    await page.getByRole('link', { name: /Drift|commented/ }).click();
    const dialog = page.getByTestId('replay-dialog');
    await expect(comments(page).getByRole('article')).toContainText('Why does it slow down here?');
    await expect(comments(page).getByRole('heading', { name: 'Comments' })).toBeFocused();
    await expect(comments(page).getByRole('article')).toBeInViewport({ ratio: 0.5 });
    await expect(page).toHaveURL(`/simulations/${id}?run=${runId}`);
    await comments(page)
      .getByRole('button', { name: `Step ${step}`, exact: true })
      .click();
    await expect(dialog.getByText(`Linked step ${step}`)).toBeVisible();
    await expect(dialog.getByTestId('player-frame')).toBeInViewport();
    await post(page, 'The friction starts.');

    // Escape closes the question first, not the replay below it.
    await comments(page).getByRole('button', { name: 'Delete' }).first().click();
    await expect(page.getByRole('alertdialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(dialog).toBeVisible();

    // The answer reaches the guest, whose link opens it.
    await visitor.goto('/notifications');
    await visitor.getByRole('link', { name: /Drift|commented/ }).click();
    await expect(comments(visitor).getByRole('article')).toHaveCount(2);
    await expect(visitor).toHaveURL(url);

    // Without the link nothing opens any more, but their own comment is still theirs to delete.
    const off = await person.api.delete(`/api/simulations/${id}/links/${linkId}`);
    expect(off.ok()).toBeTruthy();
    await visitor.reload();
    await visitor.getByRole('link', { name: 'your comments' }).click();
    const own = visitor.getByTestId('own-comments').locator('> li');
    await expect(own).toContainText("A run that you can't open any more");
    await own.getByRole('button', { name: 'Delete' }).click();
    await visitor.getByTestId('confirm').click();
    await expect(visitor.getByRole('heading', { name: 'No comments yet' })).toBeVisible();
    await expect
      .poll(async () => {
        const left = await person.api.get(`/api/runs/${runId}/comments`);
        return ((await left.json()) as { items: { text: string }[] }).items.map((c) => c.text);
      })
      .toEqual(['The friction starts.']);
    expect(violations.flat()).toEqual([]);
  });

  test('are a tab for a draft, in the editor and behind its link', async ({
    page,
    person,
    visitor,
  }) => {
    const id = await person.createSimulation({ sourceCode: RECORDED_SIMULATION });
    await page.goto(`/w/${person.slug}/simulations/${id}`);
    const tab = page.getByRole('tab', { name: 'Comments' }).filter({ visible: true });
    await tab.click();
    await expect(comments(page)).toContainText('secret link to this draft');
    // What was written is still there after a reload.
    await comments(page).getByRole('textbox', { name: 'Comment' }).fill('Try n = 200 first.');
    await page.reload();
    await tab.click();
    const box = comments(page).getByRole('textbox', { name: 'Comment' });
    await expect(box).toHaveValue('Try n = 200 first.');
    await box.press('Control+Enter');
    await expect(comments(page).getByRole('article')).toContainText('Try n = 200 first.');
    await expect(box).toHaveValue('');

    const link = await person.api.post(`/api/simulations/${id}/links`, { data: {} });
    await visitor.goto(((await link.json()) as { url: string }).url);
    await visitor.getByRole('tab', { name: 'Comments' }).click();
    await expect(comments(visitor).getByRole('article')).toContainText('Try n = 200 first.');
    await expect(comments(visitor).getByRole('textbox')).toHaveCount(0);
  });
});
