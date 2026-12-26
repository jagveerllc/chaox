import type { APIRequestContext, Page } from '@playwright/test';
import { test, expect, type Person } from './support/test';

/**
 * The in-app AI agent end to end, against the stub model (an OpenAI-compatible server that replays check → run →
 * propose_code), real checks and quick runs on the cloudrunner, and the real replay.
 */

const PLACEHOLDER = `import chaox as cx


def setup(sim):
    pass


def step(sim, dt):
    pass
`;

interface RunRow {
  id: string;
  origin: string;
  kind: string;
  status: string;
}

test.describe('AI agent', () => {
  let simulationId = '';

  async function openPanel(page: Page, person: Person): Promise<void> {
    simulationId = await person.createSimulation({ sourceCode: PLACEHOLDER });
    await page.goto(`/w/${person.slug}/simulations/${simulationId}`);
    // The code editor (hidden behind the player on phones) has the simulation.
    await expect(page.locator('.cm-content').first()).toContainText('def setup(sim):');
    await page.getByRole('tab', { name: 'Chaox AI' }).click();
    await expect(page.getByTestId('ai-panel')).toBeVisible();
  }

  async function agentRuns(request: APIRequestContext): Promise<RunRow[]> {
    const response = await request.get(`/api/simulations/${simulationId}/runs`);
    const { items } = (await response.json()) as { items: RunRow[] };
    return items.filter((run) => run.origin === 'ai');
  }

  const turn = (page: Page, state: string) =>
    page.locator(`[data-testid="assistant-turn"][data-state="${state}"]`);

  test('writes, checks and runs a simulation, replays the run, and applies the code to the editor', async ({
    page,
    person,
    request,
  }) => {
    await openPanel(page, person);

    await page.getByTestId('assistant-input').fill('A random walk');
    await page.getByTestId('assistant-input').press('Enter');

    const steps = page.getByTestId('assistant-steps');
    await expect(steps).toContainText('checked ✓', { timeout: 60_000 });
    await expect(steps).toContainText(/ran 60 steps: spread/, { timeout: 120_000 });
    await expect(turn(page, 'done')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('assistant-answer')).toContainText("I'll write a random walk");

    // Its run, in the same dialog as every saved run.
    await page.getByTestId('ai-watch').click();
    const replay = page.getByTestId('replay-dialog');
    await expect(replay).toContainText('Completed');
    await expect(replay.locator('iframe')).toBeVisible();
    await page.getByTestId('close-dialog').click();

    // The code, as a diff against the editor.
    const code = page.getByTestId('ai-code');
    await expect(code).toContainText('Checked and ran');
    await expect(code.getByTestId('diff-summary')).toContainText('lines added');
    await expect(code).toContainText('A random walk of 40 walkers');

    await page.getByTestId('ai-apply').click();
    await expect(page.getByTestId('ai-panel')).toHaveCount(0);
    await expect(page.locator('.cm-content').first()).toContainText(
      'written by the e2e stub model'
    );
    await expect(page.getByText('Unsaved', { exact: true })).toBeVisible();

    const runs = await agentRuns(request);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ kind: 'quick', status: 'completed' });
  });

  test('Stop ends the turn and cancels the run it started', async ({ page, person, request }) => {
    await openPanel(page, person);

    await page.getByTestId('assistant-input').fill('A slow random walk');
    await page.getByTestId('assistant-send').click();
    await expect(page.getByTestId('assistant-steps')).toContainText('running 2,000 steps', {
      timeout: 60_000,
    });
    await expect.poll(async () => (await agentRuns(request)).length, { timeout: 30_000 }).toBe(1);

    await page.getByTestId('assistant-stop').click();

    await expect(turn(page, 'stopped')).toBeVisible();
    await expect(page.getByTestId('assistant-send')).toBeVisible();
    await expect
      .poll(async () => (await agentRuns(request))[0]?.status, { timeout: 30_000 })
      .toBe('canceled');
  });

  test('fits a phone', async ({ page, person }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await openPanel(page, person);
    await page.getByTestId('assistant-input').fill('A random walk');
    await page.getByTestId('assistant-input').press('Enter');
    await expect(turn(page, 'done')).toBeVisible({ timeout: 180_000 });

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    expect(overflow).toBeLessThanOrEqual(0);
    await page.getByTestId('ai-apply').click();
    await expect(page.locator('.cm-content').first()).toContainText(
      'written by the e2e stub model'
    );
  });
});
