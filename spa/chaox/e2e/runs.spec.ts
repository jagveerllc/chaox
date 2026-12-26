import type { APIRequestContext } from '@playwright/test';
import { collectCspViolations, COUNTER_SIMULATION, SLOW_SIMULATION } from './support/env';
import { test, expect } from './support/test';

/**
 * Runs named, found and compared: two quick server runs of a saved simulation with different values and seeds; one
 * named in the Runs tab and found again by its note; then both compared: the legend with the name, the parameters
 * that differ and the metric's chart over time. And the email when a run ends. Server runs only, so nothing here needs
 * the player page's Python.
 */

const N_PARAM = {
  name: 'n',
  kind: 'integer',
  default: 5,
  min: 1,
  max: 50,
  help: 'Number of walkers',
};
const ENDED = ['completed', 'time_limit', 'failed', 'canceled', 'error'];

/** A quick run on the server, waited for until it has ended. */
async function quickRun(
  request: APIRequestContext,
  simulationId: string,
  data: { params: Record<string, number>; seed: number; steps: number }
): Promise<{ id: string; status: string }> {
  const response = await request.post(`/api/simulations/${simulationId}/runs`, {
    data: { kind: 'quick', ...data },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  let run = (await response.json()) as { id: string; status: string };
  for (let attempt = 0; attempt < 120 && !ENDED.includes(run.status); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    run = (await (await request.get(`/api/runs/${run.id}`)).json()) as typeof run;
  }
  expect(run.status).toBe('completed');
  return run;
}

test.describe('runs', () => {
  test('names a run, finds it by its note, and compares two runs', async ({
    page,
    person,
    request,
  }) => {
    const violations = collectCspViolations(page);
    const simulationId = await person.createSimulation({
      sourceCode: COUNTER_SIMULATION,
      paramsSchema: [N_PARAM],
    });

    // Two runs that differ in n and in their seed; A (the older) has 3 walkers.
    const a = await quickRun(request, simulationId, { params: { n: 3 }, seed: 1, steps: 20 });
    const b = await quickRun(request, simulationId, { params: { n: 8 }, seed: 2, steps: 20 });

    await page.goto(`/w/${person.slug}/simulations/${simulationId}`);
    await page.getByRole('tab', { name: 'Runs' }).filter({ visible: true }).click();
    const items = page.getByTestId('run-item');
    await expect(items).toHaveCount(2);
    const runA = page.locator(`[data-testid="run-item"][data-run-id="${a.id}"]`);
    const runB = page.locator(`[data-testid="run-item"][data-run-id="${b.id}"]`);

    // Name A, with a note.
    await runA.getByTestId('name-run').click();
    const dialog = page.getByTestId('run-name-dialog');
    await dialog.getByLabel('Name').fill('Three walkers');
    await dialog.getByLabel('Note').fill('Fewer walkers, to see the spread.');
    await dialog.getByTestId('run-name-save').click();
    await expect(dialog).toBeHidden();
    await expect(runA.getByTestId('run-name')).toHaveText('Three walkers');
    await expect(runA.getByTestId('run-note')).toHaveText('Fewer walkers, to see the spread.');
    const stored = (await (await request.get(`/api/runs/${a.id}`)).json()) as { name: string };
    expect(stored.name).toBe('Three walkers');

    // The search finds it by its note, on the server.
    const listed = page.waitForRequest(
      (r) =>
        r.url().includes(`/api/simulations/${simulationId}/runs`) && r.url().includes('q=spread')
    );
    await page.getByTestId('run-search').fill('spread');
    await listed;
    await expect(items).toHaveCount(1);
    await expect(runA).toBeVisible();
    await page.getByTestId('clear-run-filters').click();
    await expect(items).toHaveCount(2);

    // Compare both: A is the older, shown with its name.
    await runA.getByTestId('select-run').check();
    await runB.getByTestId('select-run').check();
    await page.getByTestId('compare-runs').click();
    const compare = page.getByTestId('compare-dialog');
    await expect(compare).toBeVisible();
    const legend = compare.getByTestId('compare-legend').getByRole('listitem');
    await expect(legend).toHaveCount(2);
    await expect(legend.first()).toContainText('A');
    await expect(legend.first().getByTestId('compare-run-name')).toHaveText('Three walkers');
    await expect(legend.nth(1).getByTestId('compare-run-name')).toHaveCount(0);

    // The parameters that differ: n and the seed, per run.
    const params = compare.getByTestId('param-table');
    await expect(params.locator('[data-param="n"] td')).toHaveText(['3', '8']);
    await expect(params.locator('tbody tr')).toHaveCount(2);
    await expect(params).toContainText('seed');

    // The metric over time: one line per run, both at 20 after 20 steps.
    const chart = compare.locator('[data-testid="compare-chart"][data-metric="counter"]');
    await expect(chart.getByRole('img')).toHaveAttribute(
      'aria-label',
      /one line per run: Run A ends at 20; Run B ends at 20/
    );

    await compare.getByTestId('close-dialog').click();
    await expect(compare).toBeHidden();
    expect(violations).toEqual([]);
  });

  test('emails whoever asked when a run ends', async ({ page, person, request, accounts }) => {
    // About fifteen seconds: long enough to find the switch while it goes on.
    const simulationId = await person.createSimulation({
      name: 'Slow tides',
      sourceCode: SLOW_SIMULATION,
    });
    const started = await request.post(`/api/simulations/${simulationId}/runs`, {
      data: { kind: 'batch', steps: 300 },
    });
    expect(started.ok(), await started.text()).toBeTruthy();
    const { id } = (await started.json()) as { id: string };

    await page.goto(`/w/${person.slug}/simulations/${simulationId}`);
    await page.getByRole('tab', { name: 'Runs' }).filter({ visible: true }).click();
    const run = page.getByTestId('run-item');
    const saved = page.waitForResponse((r) => r.url().endsWith(`/api/runs/${id}/end-notice`));
    const wanted = run.getByLabel('Email me when it ends');
    await wanted.click();
    expect((await saved).status()).toBe(204);
    await expect(wanted).toBeChecked();
    await expect(run).toHaveAttribute('data-status', 'completed', { timeout: 90_000 });
    await expect(wanted).toHaveCount(0);

    const mail = () => accounts.emails(person.sub);
    await expect.poll(async () => (await mail()).length, { timeout: 45_000 }).toBe(1);
    const [email] = await mail();
    expect(email!.subject).toBe('Batch run completed: Slow tides');

    await page.goto(email!.action.url);
    await expect(page.getByRole('dialog')).toBeVisible();
  });
});
