import type { Page } from '@playwright/test';
import { callMcpTool, collectCspViolations, COUNTER_SIMULATION } from './support/env';
import { test, expect, type Person } from './support/test';

/**
 * Sweeps (C15): a small grid swept from the editor's Sweeps tab, its progress and results (table, chart, heatmap-less
 * with one axis), a point's runs and their replay, then a slow sweep cancelled. The parameter schema is saved with the
 * simulation, so nothing here needs the player page's Python.
 */

const N_PARAM = {
  name: 'n',
  kind: 'integer',
  default: 5,
  min: 1,
  max: 50,
  help: 'Number of walkers',
};

/** Each run sleeps per step for minutes: a sweep of it is still going when it's cancelled. */
const SLOW_SWEPT_SIMULATION = `import time
import chaox as cx

params = cx.params(k=cx.integer(1, min=1, max=9))
cx.settings(steps=100000, dt=1.0)


def setup(sim):
    sim.x = 0


def step(sim, dt):
    time.sleep(0.05)
    sim.x += sim.params.k
    cx.metric("x", sim.x)
`;

test.describe('sweeps', () => {
  /** Creates a simulation (with its parameter schema) and opens the editor's Sweeps tab. */
  async function openSweeps(
    page: Page,
    person: Person,
    sourceCode: string,
    paramsSchema: object[]
  ): Promise<string> {
    const id = await person.createSimulation({ sourceCode, paramsSchema });
    await page.goto(`/w/${person.slug}/simulations/${id}`);
    await page.getByRole('tab', { name: 'Sweeps' }).filter({ visible: true }).click();
    await expect(page.getByTestId('no-sweeps')).toBeVisible();
    return id;
  }

  test('sweeps a parameter over two values and seeds, then shows, charts and replays the results', async ({
    page,
    person,
  }) => {
    const violations = collectCspViolations(page);
    const simulationId = await openSweeps(
      page,
      person,
      COUNTER_SIMULATION.replace('{"count": sim.count}', '{"count": sim.count, "n": sim.params.n}'),
      [N_PARAM]
    );

    await page.getByTestId('new-sweep').click();
    const n = page.locator('[data-param="n"]');
    await n.getByTestId('sweep-toggle').check();
    await n.getByRole('radio', { name: 'Values' }).click();
    await page.locator('#sweep-n-values').fill('2, 4');
    await page.locator('#sweep-seed-count').fill('2');
    await page.locator('#sweep-steps').fill('20');
    // The metric: as text, or a checkbox when the player page has already run the code and listed it.
    const metricNames = page.locator('#sweep-metrics');
    if ((await metricNames.count()) > 0) await metricNames.fill('counter');
    else await page.getByLabel('counter', { exact: true }).check();
    await expect(page.getByTestId('run-count')).toHaveText('4 runs');
    await expect(page.getByTestId('sweep-estimate')).toContainText('2 points × 2 seeds');

    const created = page.waitForRequest(
      (r) => r.method() === 'POST' && r.url().endsWith(`/api/simulations/${simulationId}/sweeps`)
    );
    await page.getByTestId('start-sweep').click();
    expect((await created).postDataJSON()).toMatchObject({
      axes: { n: [2, 4] },
      mode: 'grid',
      seeds: 2,
      steps: 20,
      kind: 'quick',
      metrics: ['counter'],
    });

    const detail = page.getByTestId('sweep-detail');
    await expect(detail).toBeVisible();
    await expect(detail.getByTestId('sweep-status')).toContainText('Completed', {
      timeout: 4 * 60_000,
    });
    await expect(detail.getByTestId('sweep-counts')).toHaveText('4 of 4');
    await expect(detail.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '4');

    // One row per point: n, its runs with results, and the metric's mean over the seeds.
    const rows = detail.getByTestId('result-row');
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText('2/2');
    await expect(rows.first()).toContainText('20');
    const chart = detail.getByTestId('line-chart');
    await expect(chart).toHaveAttribute('role', 'img');
    await expect(chart).toHaveAttribute('aria-label', /Line chart of .* against n/);

    // A point's runs replay in the player page.
    await rows.first().getByTestId('point-runs').click();
    const pointRuns = detail.getByTestId('point-run');
    await expect(pointRuns).toHaveCount(2);
    const frames = page.waitForRequest(
      (r) => /\/api\/runs\/[^/]+\/files\/frames\/\d{6}\.cxf\.gz$/.test(r.url()),
      { timeout: 60_000 }
    );
    await pointRuns.first().getByTestId('replay-point-run').click();
    const dialog = page.getByTestId('replay-dialog');
    await expect(dialog.getByTestId('player-frame')).toHaveAttribute('sandbox', 'allow-scripts');
    await frames;
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // A sweep's runs stay out of the Runs tab (the simulation has no others).
    await page.getByRole('tab', { name: 'Runs' }).filter({ visible: true }).click();
    await expect(page.getByTestId('no-runs')).toBeVisible();
    await page.getByRole('tab', { name: 'Sweeps' }).filter({ visible: true }).click();

    // The CSV of the points comes from the API.
    const download = page.waitForEvent('download');
    await detail.getByTestId('download-points').click();
    expect((await download).suggestedFilename()).toMatch(/^sweep-.*-points\.csv$/);

    // The best point leads the results; "Refine around it" opens the form zoomed in on it, and comes back.
    await detail.getByTestId('best-goal').selectOption({ label: 'Highest mean' });
    await expect(detail.getByTestId('experiment')).toContainText('2 scenarios tie');
    await detail.getByTestId('best-metric').selectOption({ label: 'summary.n' });
    await detail.getByTestId('best-goal').selectOption({ label: 'Highest mean' });
    const best = detail.getByTestId('sweep-best');
    await expect(best).toContainText(/Point \d: n = [24]/);
    await best.getByTestId('refine-sweep').click();
    await expect(page.getByTestId('new-sweep-title')).toHaveText(/Refine around point \d/);
    await expect(page.locator('#sweep-steps')).toHaveValue('20');
    await expect(page.getByTestId('run-count')).toHaveText(/^\d+ runs$/);
    await page.getByRole('button', { name: 'Sweep', exact: true }).click();
    await expect(detail.getByTestId('experiment')).toBeVisible();

    // The list has it; delete it from there.
    await page.getByRole('button', { name: 'All sweeps' }).click();
    const item = page.getByTestId('sweep-item');
    await expect(item).toHaveAttribute('data-status', 'completed');
    await expect(item).toContainText('4 runs: 2 points × 2 seeds');
    await item.getByTestId('delete-sweep').click();
    await page.getByTestId('confirm').click();
    await expect(page.getByTestId('sweep-item')).toHaveCount(0);
    expect(violations).toEqual([]);
  });

  test('searches for the best settings, runs them in the player and refines around them', async ({
    page,
    person,
  }) => {
    const violations = collectCspViolations(page);
    await openSweeps(
      page,
      person,
      COUNTER_SIMULATION.replace('{"count": sim.count}', '{"tenfold": 10 * sim.params.n}'),
      [N_PARAM]
    );

    // Its goal is a number of the result: nobody has run the simulation here, so its name is typed.
    await page.getByTestId('new-sweep').click();
    await page.locator('[data-param="n"]').getByTestId('sweep-toggle').check();
    await page.getByRole('radio', { name: 'Search' }).click();
    await page.locator('#sweep-tries').fill('16');
    await page.getByTestId('aim-near').click();
    await page.locator('#sweep-goal').fill('tenfold');
    await page.locator('#sweep-goal-target').fill('320');
    await page.locator('#sweep-seed-count').fill('1');
    await page.locator('#sweep-steps').fill('5');
    await expect(page.getByTestId('run-count')).toHaveText('16 runs');
    const created = page.waitForRequest(
      (r) => r.method() === 'POST' && r.url().endsWith('/sweeps')
    );
    await page.getByTestId('start-sweep').click();
    expect((await created).postDataJSON()).toMatchObject({
      axes: { n: { from: 1, to: 50 } },
      mode: 'search',
      samples: 16,
      goal: { metric: 'tenfold', aim: 320 },
    });

    const detail = page.getByTestId('sweep-detail');
    await expect(detail.getByTestId('sweep-status')).toContainText('Completed', {
      timeout: 2 * 60_000,
    });
    const search = detail.getByTestId('search');
    await expect(search).toContainText('Best settings');
    await expect(search.getByRole('img')).toHaveAttribute('aria-label', /tenfold/);
    // The best try is the one nearest to 320, whichever the search found.
    const results = (await (
      await person.api.get(
        `/api/sweeps/${await detail.getAttribute('data-sweep-id')}/results?aggregate=point`
      )
    ).json()) as { points: { point: number; params: { n: number }; goal: number }[] };
    const [best] = results.points;
    expect(Math.abs(best!.goal - 320)).toBe(
      Math.min(...results.points.map((point) => Math.abs(point.goal - 320)))
    );
    await expect(search.getByTestId('best-params')).toContainText(String(best!.params.n));
    await expect(detail.getByTestId('result-row').first()).toContainText('best');

    // They go into the player, which runs them.
    await search.getByTestId('use-settings').click();
    await expect(page.getByTestId('run-status')).toContainText('Completed', { timeout: 120_000 });
    const player = page.getByTestId('player-frame').contentFrame();
    await expect(player.getByLabel('n value')).toHaveValue(String(best!.params.n));

    // Another search, in a narrower range around the best.
    await page.getByRole('tab', { name: 'Sweeps' }).filter({ visible: true }).click();
    await search.getByTestId('refine-sweep').click();
    await expect(page.getByRole('radio', { name: 'Search' })).toHaveAttribute(
      'aria-checked',
      'true'
    );
    await expect(page.locator('#sweep-goal')).toHaveValue('tenfold');
    const from = Number(await page.locator('#sweep-n-from').inputValue());
    const to = Number(await page.locator('#sweep-n-to').inputValue());
    expect(to - from).toBeLessThan(49);
    expect(from).toBeLessThanOrEqual(best!.params.n);
    expect(to).toBeGreaterThanOrEqual(best!.params.n);
    expect(violations).toEqual([]);
  });

  test("opens a sweep from its link, in the editor's Sweeps tab", async ({
    page,
    person,
    request,
  }) => {
    const id = await openSweeps(page, person, COUNTER_SIMULATION, [N_PARAM]);
    const created = await request.post(`/api/simulations/${id}/sweeps`, {
      data: { axes: { n: [2, 3] }, mode: 'grid', seeds: 1, steps: 5, kind: 'quick' },
    });
    expect(created.status(), await created.text()).toBe(201);
    const sweepId = ((await created.json()) as { id: string }).id;

    // The link the sweep tool gives (C15): the read-only page, which sends an editor on.
    await page.goto(`/simulations/${id}?sweep=${sweepId}`);
    await page.waitForURL(new RegExp(`/w/[^/]+/simulations/${id}\\?sweep=${sweepId}$`));
    const detail = page.getByTestId('sweep-detail');
    await expect(detail).toHaveAttribute('data-sweep-id', sweepId);
    await expect(detail.getByTestId('sweep-status')).toContainText('Completed', {
      timeout: 90_000,
    });
    await expect(detail.getByTestId('result-row')).toHaveCount(2);

    // Back to the list drops the sweep from the URL.
    await page.getByRole('button', { name: 'All sweeps' }).click();
    await page.waitForURL((url) => !url.searchParams.has('sweep'));
    await expect(page.getByTestId('sweep-item')).toHaveCount(1);
  });

  test("shows an agent's scratch sweep on the Agent runs page", async ({
    page,
    person,
    request,
  }) => {
    const sweep = {
      code: COUNTER_SIMULATION,
      axes: { n: [2, 3] },
      seeds: 2,
      steps: 5,
      wait_seconds: 25,
    };
    const result = await callMcpTool(request, 'sweep', sweep, await person.apiKey());
    expect(result.isError, JSON.stringify(result.structuredContent)).toBeFalsy();
    const sweepId = result.structuredContent!['sweep_id'] as string;
    await page.goto(`/w/${person.slug}/agent-runs`);
    const item = page.locator(`[data-testid="agent-sweep"][data-sweep-id="${sweepId}"]`);
    await expect(item).toContainText('via MCP');
    await expect(item).toContainText('4 runs: 2 points × 2 seeds');
    await item.getByTestId('open-sweep').click();
    const dialog = page.getByTestId('sweep-dialog');
    await expect(dialog.getByTestId('sweep-status')).toContainText('Completed', {
      timeout: 90_000,
    });
    await expect(dialog.getByTestId('result-row')).toHaveCount(2);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // Its runs aren't listed among the agent runs.
    const results = (await (
      await request.get(`/api/sweeps/${sweepId}/results?format=json&aggregate=run`)
    ).json()) as { rows: { runId: string }[] };
    expect(results.rows).toHaveLength(4);
    for (const row of results.rows) {
      await expect(
        page.locator(`[data-testid="agent-run"][data-run-id="${row.runId}"]`)
      ).toHaveCount(0);
    }
  });

  test('cancels a sweep that is still going', async ({ page, person }) => {
    await openSweeps(page, person, SLOW_SWEPT_SIMULATION, [
      { name: 'k', kind: 'integer', default: 1, min: 1, max: 9 },
    ]);

    await page.getByTestId('new-sweep').click();
    const k = page.locator('[data-param="k"]');
    await k.getByTestId('sweep-toggle').check();
    await k.getByRole('radio', { name: 'Values' }).click();
    await page.locator('#sweep-k-values').fill('1, 2');
    await page.locator('#sweep-seed-count').fill('1');
    await expect(page.getByTestId('run-count')).toHaveText('2 runs');
    await page.getByTestId('start-sweep').click();

    const detail = page.getByTestId('sweep-detail');
    await expect(detail.getByTestId('sweep-status')).toContainText(/Queued|Running/, {
      timeout: 30_000,
    });
    await detail.getByTestId('cancel-sweep').click();
    await expect(detail.getByTestId('sweep-status')).toContainText('Canceled', { timeout: 90_000 });
    await expect(detail.getByTestId('cancel-sweep')).toHaveCount(0);
  });
});
