import type { Page } from '@playwright/test';
import type { Run } from '../src/app/api/types';
import {
  collectCspViolations,
  COUNTER_SIMULATION,
  FAILING_LINE,
  FAILING_SIMULATION,
  LIVE_SIMULATION,
  SLOW_SIMULATION,
} from './support/env';
import { test, expect, type Person } from './support/test';

/** The simulation editor: running in the sandboxed player page, saving, saved runs, and checks and runs on the server. */
test.describe('simulation editor', () => {
  /** Creates a simulation with `sourceCode` in the personal workspace, opens its editor and returns its ID. */
  async function openEditor(page: Page, person: Person, sourceCode = COUNTER_SIMULATION) {
    const id = await person.createSimulation({ sourceCode });
    await page.goto(`/w/${person.slug}/simulations/${id}`);
    await expect(page.locator('.cm-editor').first()).toBeVisible();
    return id;
  }

  /** The player page, preloaded when the editor opens, has run the saved code's setup. */
  async function waitUntilReady(page: Page) {
    await expect(page.getByTestId('run-status')).toContainText('Ready', { timeout: 90_000 });
  }

  test('keeps the server menu, tabs and run settings accessible on a phone', async ({
    page,
    person,
  }) => {
    await openEditor(page, person);
    for (const width of [320, 360]) {
      await page.setViewportSize({ width, height: 640 });
      const menu = page.getByTestId('server-run-menu');
      await menu.click();
      await expect(page.getByRole('menu', { name: 'Server runs' })).toBeInViewport({ ratio: 1 });
      await page.keyboard.press('Escape');
      await expect(menu).toHaveAttribute('aria-expanded', 'false');
      const tabs = page.getByRole('tablist', { name: 'Panels' });
      await expect(tabs.getByRole('tab', { name: 'Info' })).toBeVisible();
      // On the narrowest phones the row scrolls.
      if (width > 320)
        expect(await tabs.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      const settings = page.getByRole('button', { name: 'Run settings' });
      const steps = page.getByLabel('Steps', { exact: true });
      await expect(steps).toBeHidden();
      await settings.click();
      await steps.fill('25');
      await settings.click();
      await expect(steps).toBeHidden();
      await settings.click();
      await expect(steps).toHaveValue('25');
      await settings.click();
    }
    await page.getByRole('tab', { name: 'Info' }).click();
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(page.getByTestId('confirm-publish')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByRole('tab', { name: 'Player' }).click();
  });

  test('keeps unsaved code through a reload, and shows both when the draft changed meanwhile', async ({
    page,
    person,
  }) => {
    const id = await openEditor(page, person);
    page.on('dialog', (dialog) => void dialog.accept());
    const code = page.locator('.cm-content').first();
    const save = page.getByTestId('save');
    const type = async (line: string) => {
      await code.focus();
      await page.keyboard.press('ControlOrMeta+Home');
      await page.keyboard.type(`${line}\n`);
    };
    const saveElsewhere = async (line: string) => {
      const saved = await person.api.put(`/api/simulations/${id}/current`, {
        data: { sourceCode: `${line}\n${COUNTER_SIMULATION}` },
      });
      expect(saved.ok(), await saved.text()).toBeTruthy();
    };

    await type('# mine, never saved');
    await page.reload();
    await expect(page.getByTestId('unsaved-copy')).toContainText("weren't saved");
    await expect(code).not.toContainText('# mine, never saved');
    await page.getByTestId('restore-unsaved').click();
    await expect(code).toContainText('# mine, never saved');
    await expect(page.getByTestId('unsaved-copy')).toBeHidden();

    // Someone saved the draft meanwhile: this save asks, and keeps mine.
    await saveElsewhere('# theirs');
    await save.click();
    const conflict = page.getByTestId('draft-conflict');
    await expect(conflict).toContainText('# theirs');
    await expect(conflict).toContainText('# mine, never saved');
    await conflict.getByTestId('keep-mine').click();
    await expect(conflict).toBeHidden();
    await expect(save).toBeDisabled();
    await page.reload();
    await expect(code).toContainText('# mine, never saved');
    await expect(page.getByTestId('unsaved-copy')).toBeHidden();

    // And once more, taking theirs. Undo has mine.
    await type('# mine again');
    await saveElsewhere('# theirs again');
    await page.keyboard.press('ControlOrMeta+s');
    await conflict.getByTestId('take-theirs').click();
    await expect(code).toContainText('# theirs again');
    await expect(code).not.toContainText('# mine again');
    await expect(save).toBeDisabled();
    await code.focus();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(code).toContainText('# mine again');
  });

  test('the Play view gives the simulation the whole window, and the code comes back', async ({
    page,
    person,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openEditor(page, person);
    await waitUntilReady(page);
    const code = page.locator('.cm-editor').first();
    const frame = page.getByTestId('player-frame');
    const player = page.frameLocator('[data-testid="player-frame"]');
    // From another tab too: the button is about the player.
    await page.getByRole('tab', { name: 'Runs' }).filter({ visible: true }).click();
    await page.getByTestId('play-view').click();
    await expect(code).toBeHidden();
    await expect(frame).toBeInViewport({ ratio: 1 });
    expect((await frame.boundingBox())!.width).toBeGreaterThan(1100);
    // The same run goes on, with the parameters beside the picture.
    await expect(page.getByTestId('run-status')).toContainText('Ready');
    await expect(player.locator('.cxp-side input').first()).toBeVisible();

    await page.getByTestId('play-view').click();
    await expect(code).toBeVisible();
    await expect(page.getByTestId('play-view')).toHaveText(/Play view/);
  });

  test('helps while writing: suggestions, the call at hand, and a list below the code', async ({
    page,
    person,
  }) => {
    const violations = collectCspViolations(page);
    await openEditor(page, person, 'import chaox as cx\n\n\ndef setup(sim):\n    sim.n = 1\n');
    const code = page.getByRole('textbox', { name: 'Simulation code' });
    const list = page.getByRole('listbox', { name: 'Completions' });
    /** Takes the selected suggestion. For the list's first 75 ms its keys still belong to the code. */
    const accept = async (key: string) => {
      await page.waitForTimeout(100);
      await page.keyboard.press(key);
    };
    await code.click();
    await page.keyboard.press('ControlOrMeta+End');

    // A function: its explanation beside the list, then the call with the cursor between the brackets.
    await page.keyboard.type('    cx.me');
    await expect(list.getByRole('option', { selected: true })).toHaveText('metric');
    await expect(page.getByText('Record one number for this step')).toBeVisible();
    await accept('Enter');
    await expect(code).toContainText('cx.metric()');
    await expect(page.getByText('cx.metric(name, value, group=, unit=)')).toBeVisible();
    await page.keyboard.type('"n", sim.n, gr');
    await expect(list.getByRole('option', { selected: true })).toHaveText('group=');
    await accept('Tab');
    await page.keyboard.type('"people"');
    await expect(code).toContainText('cx.metric("n", sim.n, group="people")');

    // A word that is complete doesn't take the Enter key, and Escape closes the help on the way out of the code.
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('sim.n');
    await expect(list).toBeVisible();
    await accept('Enter');
    await page.keyboard.type('cx.log(');
    await expect(page.locator('.cm-line').last()).toHaveText('    cx.log(');
    await expect(page.getByText("cx.log(message, level='info')")).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByText("cx.log(message, level='info')")).toBeHidden();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('code-reference')).toBeFocused();

    await page.keyboard.press('Enter');
    const reference = page.getByRole('region', { name: 'Functions and packages' });
    await reference.getByText('cx.points', { exact: true }).click();
    await expect(reference.getByText('Show points in 2D: ')).toBeVisible();
    await expect(reference.getByText('networkx', { exact: true })).toBeVisible();
    expect(violations).toEqual([]);
  });

  test('runs Python in the sandboxed player page', async ({ page, person }) => {
    const violations = collectCspViolations(page);
    await openEditor(page, person);

    const frame = page.getByTestId('player-frame');
    await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
    await expect(frame).toHaveAttribute('src', '/player/');
    await waitUntilReady(page);

    await page.getByTestId('run').click();
    await expect(page.getByTestId('run-status')).toContainText('Completed', { timeout: 60_000 });
    // The player draws the run in the page: its channels are there, and how far it got.
    const player = page.frameLocator('[data-testid="player-frame"]');
    await expect(player.getByText('walkers').first()).toBeVisible();
    await expect(player.getByText('step 40 / 40')).toBeVisible();
    expect(violations).toEqual([]);
  });

  test('runs on ⌘↵ / Ctrl+Enter in the editor, without changing the code', async ({
    page,
    person,
  }) => {
    await openEditor(page, person);
    await waitUntilReady(page);
    const before = await page.locator('.cm-content').innerText();

    await page.locator('.cm-line', { hasText: 'def step(sim, dt):' }).click();
    await page.keyboard.press('ControlOrMeta+Enter');

    await expect(page.getByTestId('run-status')).toContainText(/Running|Completed/, {
      timeout: 60_000,
    });
    expect(await page.locator('.cm-content').innerText()).toBe(before);
    await expect(page.getByText('Unsaved')).toHaveCount(0);
  });

  test('shows a failure and goes to its line', async ({ page, person }) => {
    await openEditor(page, person, FAILING_SIMULATION);
    await waitUntilReady(page);

    await page.getByTestId('run').click();
    const error = page.getByTestId('run-error');
    await expect(error).toContainText(`Failed in step() after 4 steps, line ${FAILING_LINE}`, {
      timeout: 60_000,
    });
    await expect(error).toContainText('ZeroDivisionError');

    await page.getByTestId('go-to-line').click();
    await expect(page.locator('.cm-marked-error')).toHaveText(
      '    sim.x = sim.x + 1 / (4 - sim.step)'
    );
    await expect(page.locator('.cm-activeLine')).toHaveText(
      '    sim.x = sim.x + 1 / (4 - sim.step)'
    );
  });

  test('saves edited code with the parameter schema the player read', async ({
    page,
    person,
    request,
  }) => {
    const simulationId = await openEditor(page, person);
    await waitUntilReady(page);

    // A second parameter, inside the params call: params = cx.params(n=cx.integer(…)|).
    await page.locator('.cm-line', { hasText: 'help="Number of walkers"' }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.type(', speed=1.5');
    await expect(page.getByText('Unsaved')).toBeVisible();
    await page.getByTestId('run').click();
    await expect(page.getByTestId('run-status')).toContainText(/Running|Completed/, {
      timeout: 60_000,
    });

    const saved = page.waitForResponse((r) =>
      r.url().endsWith(`/api/simulations/${simulationId}/current`)
    );
    await page.getByTestId('save').click();
    expect((await saved).ok()).toBeTruthy();
    await expect(page.getByText('Unsaved')).toHaveCount(0);

    const detail = (await (await request.get(`/api/simulations/${simulationId}`)).json()) as {
      currentSourceCode: string;
      currentParamsSchema: { name: string; kind: string; default: unknown }[] | null;
      currentRuntimeVersion: string | null;
    };
    expect(detail.currentSourceCode).toContain('speed=1.5');
    expect(detail.currentParamsSchema?.map((p) => [p.name, p.kind, p.default])).toEqual([
      ['n', 'integer', 5],
      ['speed', 'number', 1.5],
    ]);
    expect(detail.currentRuntimeVersion).toBeTruthy();
  });

  test('saves a browser run and replays it from the runs list', async ({ page, person }) => {
    const simulationId = await openEditor(page, person);
    await waitUntilReady(page);

    await page.getByTestId('run').click();
    await expect(page.getByTestId('run-status')).toContainText('Completed', { timeout: 60_000 });
    const uploaded = page.waitForResponse((r) =>
      r.url().endsWith(`/api/simulations/${simulationId}/runs/upload`)
    );
    await page.getByTestId('save-run').click();
    expect((await uploaded).status()).toBe(201);

    await page.getByRole('tab', { name: 'Runs', exact: true }).first().click();
    const run = page.getByTestId('run-item').first();
    await expect(run).toContainText('Browser');
    await expect(run).toHaveAttribute('data-status', 'completed');
    await expect(run.getByTestId('run-summary')).toContainText('count');

    await replayFirstRun(page);

    // The read-only page replays the version's newest saved run instead of running it.
    await page.goto(`/simulations/${simulationId}`);
    await expect(page.getByTestId('saved-run-banner')).toBeVisible({ timeout: 30_000 });
    await expect(
      page.frameLocator('[data-testid="player-frame"]').getByText('counter').first()
    ).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Run it yourself' }).click();
    await expect(page.getByTestId('run-status')).toContainText(/Running|Completed/, {
      timeout: 90_000,
    });
  });

  test('changes a live parameter while the simulation runs, and repeats that on the server', async ({
    page,
    person,
  }) => {
    const id = await openEditor(page, person, LIVE_SIMULATION);
    await waitUntilReady(page);
    const player = page.frameLocator('[data-testid="player-frame"]');
    await expect(player.getByText('live', { exact: true })).toHaveCount(1);

    await page.getByTestId('run').click();
    await expect(page.getByTestId('run-status')).toContainText('Running', { timeout: 60_000 });
    await expect(player.getByText(/^step [1-9]\d* \/ 2000/)).toBeVisible();
    const speed = player.getByRole('spinbutton', { name: 'speed value' });
    await speed.fill('3');
    await speed.press('Enter');
    await player.getByText('Changed while it ran (1)').click();
    await expect(player.getByText('speed 1 → 3', { exact: true })).toBeVisible();
    await expect(page.getByTestId('run-status')).toContainText('Running');

    await page.getByTestId('server-run-menu').click();
    await page.getByTestId('batch-run').click();
    await expect(page.getByText('Repeat what you changed while it ran (1 change)')).toBeVisible();
    await page.getByTestId('start-batch-run').click();
    const run = page.getByTestId('run-item').first();
    await expect(run).toHaveAttribute('data-status', 'completed', { timeout: 120_000 });
    await expect(run).toContainText('1 change');
    const runs = await person.api.get(`/api/simulations/${id}/runs`);
    const [saved] = ((await runs.json()) as { items: Run[] }).items;
    expect(saved.params).toMatchObject({ speed: 1 });
    expect(saved.changes).toEqual([{ step: expect.any(Number), params: { speed: 3 } }]);
  });

  test('checks on the server, and runs quick and batch runs there', async ({ page, person }) => {
    await openEditor(page, person);

    await page.getByTestId('check').click();
    await expect(page.getByTestId('check-results')).toContainText('Check passed', {
      timeout: 60_000,
    });
    await expect(page.getByTestId('check-results')).toContainText('1 parameter');

    // A quick run waits for its result.
    await page.getByTestId('server-run-menu').click();
    await page.getByTestId('quick-run').click();
    const quick = page.getByTestId('run-item').first();
    await expect(quick).toHaveAttribute('data-status', 'completed', { timeout: 90_000 });
    await expect(quick).toContainText('Quick');
    await expect(quick.getByTestId('run-summary')).toContainText('count');
    await replayFirstRun(page);

    // A batch run of slow code, cancelled while it runs.
    await page.locator('.cm-content').fill(SLOW_SIMULATION);
    await page.getByTestId('server-run-menu').click();
    await page.getByTestId('batch-run').click();
    await page.getByTestId('start-batch-run').click();
    const batch = page.getByTestId('run-item').first();
    await expect(batch).toContainText('Batch', { timeout: 30_000 });
    await expect(batch).toContainText('unsaved code');
    await expect(batch).toHaveAttribute('data-status', /queued|running/);
    await batch.getByTestId('cancel-run').click();
    await expect(batch).toHaveAttribute('data-status', 'canceled', { timeout: 60_000 });
  });
});

/** Replays the newest run: the player page asks for the recording's files, which the app fetches from the API. */
async function replayFirstRun(page: Page): Promise<void> {
  const files = page.waitForRequest(
    (r) => /\/api\/runs\/[^/]+\/files\/frames\/\d{6}\.cxf\.gz$/.test(r.url()),
    { timeout: 60_000 }
  );
  await page.getByTestId('replay-run').first().click();
  const dialog = page.getByTestId('replay-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('player-frame')).toHaveAttribute('sandbox', 'allow-scripts');
  await files;
  await expect(
    page.frameLocator('[data-testid="replay-dialog"] iframe').getByText('counter').first()
  ).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
}
