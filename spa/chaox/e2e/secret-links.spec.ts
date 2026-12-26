import type { Page } from '@playwright/test';
import { COUNTER_SIMULATION, collectCspViolations } from './support/env';
import { RECORDED_SIMULATION, uploadRecording } from './support/recording';
import { expect, test } from './support/test';

/**
 * Secret links: an editor shares a draft, a run and a sweep of a private simulation, and someone without an account
 * opens each one, and nothing next to it. A link that was switched off never works again.
 */
test.describe('secret links', () => {
  /** The address that the click makes. */
  async function linkFrom(page: Page, click: () => Promise<void>): Promise<string> {
    const made = page.waitForResponse(
      (r) => r.url().endsWith('/links') && r.request().method() === 'POST'
    );
    await click();
    return ((await (await made).json()) as { url: string }).url;
  }

  test('open a draft and a run for a visitor until they are switched off', async ({
    page,
    person,
    visitor,
  }) => {
    const name = `e2e secret ${Date.now()}`;
    const id = await person.createSimulation({ name, sourceCode: RECORDED_SIMULATION });
    await uploadRecording(person.api, id);

    await page.goto(`/w/${person.slug}/simulations/${id}`);
    await page.getByRole('tab', { name: 'Runs', exact: true }).filter({ visible: true }).click();
    const runLink = await linkFrom(page, () => page.getByTestId('secret-link').click());
    await page.getByTestId('share').click();
    const share = page.getByTestId('share-dialog');
    const links = share.getByTestId('secret-links').getByRole('listitem');
    await expect(links).toHaveCount(1);
    const draftLink = await linkFrom(page, () => share.getByTestId('link-draft').click());
    await expect(links).toHaveCount(2);
    expect(draftLink).not.toBe(runLink);

    const violations = collectCspViolations(visitor);
    const refused: string[] = [];
    visitor.on('response', (r) => {
      if (r.status() >= 400) refused.push(`${r.status()} ${new URL(r.url()).pathname}`);
    });

    // The draft: it runs, and its code can be read.
    await visitor.goto(draftLink);
    await expect(visitor.getByTestId('shared-title')).toHaveText(name);
    await expect(visitor.getByRole('button', { name: 'Sign in' })).toBeVisible();
    await expect(visitor.getByTestId('run-status')).toContainText(/Running|Completed/, {
      timeout: 60_000,
    });
    const code = visitor.getByRole('textbox', { name: 'Simulation code' });
    await expect(code).toBeHidden();
    await visitor.getByRole('tab', { name: 'Code' }).click();
    await expect(code).toBeVisible();

    // The run, in the same tab: its replay and the code it ran.
    await visitor.goto(runLink);
    await expect(visitor.getByTestId('shared-kind')).toContainText('Run');
    const replay = visitor.getByTestId('player-frame').contentFrame();
    await expect(replay.getByLabel('Frame')).toBeEnabled({ timeout: 30_000 });
    await visitor.getByRole('tab', { name: 'Code' }).click();
    await expect(visitor.getByRole('textbox', { name: 'Code of this run' })).toBeVisible();
    expect(refused).toEqual([]);
    expect(violations).toEqual([]);

    // The address of the simulation itself still opens nothing.
    expect((await visitor.request.get(`/api/simulations/${id}`)).status()).toBe(404);

    await share.getByRole('button', { name: 'Switch off: The draft' }).click();
    await page.getByTestId('confirm').click();
    await expect(links).toHaveCount(1);
    await visitor.goto(draftLink);
    await visitor.reload();
    await expect(visitor.getByRole('heading', { level: 1 })).toHaveText("This link doesn't work");
  });

  test('opens a sweep with its results and replays', async ({ page, person, visitor }) => {
    const id = await person.createSimulation({ sourceCode: COUNTER_SIMULATION });
    const sweep = await person.api.post(`/api/simulations/${id}/sweeps`, {
      data: { axes: { n: [2, 4] }, mode: 'grid', seeds: 1, steps: 5, kind: 'quick' },
    });
    expect(sweep.status(), await sweep.text()).toBe(201);
    const { id: sweepId } = (await sweep.json()) as { id: string };
    await page.goto(`/w/${person.slug}/simulations/${id}?sweep=${sweepId}`);
    const status = page.getByTestId('sweep-detail').getByTestId('sweep-status');
    await expect(status).toContainText('Completed', { timeout: 4 * 60_000 });
    const link = await linkFrom(page, () => page.getByTestId('secret-link').click());

    await visitor.goto(link);
    const detail = visitor.getByTestId('sweep-detail');
    await expect(detail.getByTestId('result-row')).toHaveCount(2);
    await detail.getByTestId('result-row').first().getByTestId('point-runs').click();
    await detail.getByTestId('replay-point-run').first().click();
    const replay = visitor.getByTestId('replay-dialog').getByTestId('player-frame').contentFrame();
    await expect(replay.getByLabel('Frame')).toBeEnabled({ timeout: 30_000 });
  });
});
