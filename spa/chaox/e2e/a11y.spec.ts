import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { callMcpTool } from './support/env';
import { stubGitHub } from './support/github';
import { RECORDED_SIMULATION, uploadRecording } from './support/recording';
import { test, expect, type Person } from './support/test';

/**
 * Accessibility: axe (WCAG 2.2 A and AA, and axe's best practices) on every page the app has, in the states people
 * reach them in, signed in and signed out, in the dark and the light theme. Serious and critical violations fail;
 * moderate and minor ones are listed in the report's annotations. Then keyboard-only walks: Run, a saved run's replay,
 * and Compare, without the mouse.
 */

const AXE_TAGS = [
  'wcag2a',
  'wcag2aa',
  'wcag21a',
  'wcag21aa',
  'wcag22a',
  'wcag22aa',
  'best-practice',
];
/** What a theme can break; the rest of a page is the same in both. */
const COLOR_RULES = ['color-contrast', 'link-in-text-block'];
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

/** A parameter of the recorded simulation, so it can be swept. */
const N_PARAM = {
  name: 'n',
  kind: 'integer',
  default: 200,
  min: 10,
  max: 1000,
  help: 'Number of boids',
};

/** One axe violation in a line: rule, impact, what it asks, and where. */
function describe(violation: {
  id: string;
  impact?: string | null;
  help: string;
  nodes: { target: unknown[] }[];
}): string {
  const where = violation.nodes
    .slice(0, 5)
    .map((node) => node.target.map(String).join(' >> '))
    .join(', ');
  const more = violation.nodes.length > 5 ? ` and ${violation.nodes.length - 5} more` : '';
  return `${violation.id} (${violation.impact}): ${violation.help}, at ${where}${more}`;
}

/**
 * Scans the page as it is now. Serious and critical violations fail the test (softly, so one run lists every page);
 * the rest go into the report. The pointer is moved out of the way first, so a hovered control is measured at rest.
 */
async function expectAccessible(page: Page, state: string): Promise<void> {
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await report(page, new AxeBuilder({ page }).withTags(AXE_TAGS), `${state}, dark`);
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await report(page, new AxeBuilder({ page }).withRules(COLOR_RULES), `${state}, light`);
  await page.emulateMedia({ colorScheme: 'dark' });
}

async function report(page: Page, axe: AxeBuilder, state: string): Promise<void> {
  // Menus, dialogs and the theme fade in, and what is halfway has too little contrast.
  await page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const ending = document
      .getAnimations()
      .filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime));
    await Promise.allSettled(ending.map((animation) => animation.finished));
  });
  const { violations } = await axe.analyze();
  const failing = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  const others = violations.filter((v) => !failing.includes(v));
  if (others.length > 0) {
    test.info().annotations.push({
      type: 'axe (moderate or minor)',
      description: `${state}: ${others.map(describe).join('; ')}`,
    });
  }
  expect.soft(failing.map(describe), `${state}: serious or critical axe violations`).toEqual([]);
}

/** Waits for a simulation's page to show the simulation: its name is the page's only h1. */
async function expectTitled(page: Page): Promise<void> {
  const title = page.getByRole('heading', { level: 1 });
  await expect(title).toHaveCount(1);
  await expect(title).not.toHaveText(/Loading/);
}

/**
 * Presses Tab until `target` has focus, or Shift+Tab when it comes before the focused element; fails after `limit`
 * presses. In code that can be edited Tab indents, so it leaves the way the editor says: Escape, then Tab.
 */
async function tabTo(page: Page, target: Locator, limit = 80): Promise<void> {
  const handle = await target.elementHandle();
  expect(handle, 'the element to tab to is on the page').not.toBeNull();
  const back = await handle!.evaluate((el) => {
    const active = document.activeElement;
    return (
      !!active &&
      active !== document.body &&
      !!(el.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING)
    );
  });
  for (let i = 0; i < limit; i++) {
    if (await handle!.evaluate((el) => el === document.activeElement)) return;
    const inEditableCode = await page.evaluate(() => {
      const active = document.activeElement;
      return !!active?.matches('.cm-content[contenteditable="true"]:not([aria-readonly="true"])');
    });
    if (inEditableCode) await page.keyboard.press('Escape');
    await page.keyboard.press(back ? 'Shift+Tab' : 'Tab');
  }
  throw new Error(`${back ? 'Shift+Tab' : 'Tab'} didn't reach ${target} within ${limit} presses`);
}

/** Whether focus is inside `container`. */
async function hasFocusWithin(container: Locator): Promise<boolean> {
  return container.evaluate((el) => el.contains(document.activeElement));
}

/** A public simulation with two saved runs (the runs list, the replay, Compare) of its published version. */
async function publishedSimulation(person: Person): Promise<string> {
  const id = await person.createSimulation({
    name: 'e2e a11y',
    description: 'A flock on a torus, for the accessibility scan.',
    sourceCode: RECORDED_SIMULATION,
    paramsSchema: [N_PARAM],
    isPublic: true,
  });
  await uploadRecording(person.api, id);
  await uploadRecording(person.api, id);
  const published = await person.api.post(`/api/simulations/${id}/versions`);
  expect(published.ok(), await published.text()).toBeTruthy();
  return id;
}

/** The player's status line says the simulation is loaded and waiting for Run (or has run). */
async function playerReady(page: Page): Promise<void> {
  await expect(page.getByTestId('run-status')).toContainText(/Ready|Completed/, {
    timeout: 150_000,
  });
}

test.describe('accessibility', () => {
  test.setTimeout(10 * 60_000);
  test.use({ viewport: DESKTOP, colorScheme: 'dark' });
  // Follow the system's theme, which the scans switch.
  test.beforeEach(({ page }) =>
    page.addInitScript(() => {
      if (window === window.top) localStorage.setItem('theme.chaox', 'system');
    })
  );

  test.describe('signed out', () => {
    test.use({ signedIn: false });

    test('pages a visitor sees', async ({ page, person }) => {
      const id = await publishedSimulation(person);
      await page.goto('/signin');
      await expect(page.getByRole('heading', { name: /Sign in to/ })).toBeVisible();
      await expectAccessible(page, 'sign-in page');

      await page.goto('/simulations');
      await expect(page.getByRole('heading', { level: 1, name: 'Simulations' })).toBeVisible();
      await expectAccessible(page, 'gallery, signed out');
      await page.goto(`/simulations/${id}`);
      await expectTitled(page);
      await expectAccessible(page, 'simulation page, signed out');
      await page.getByRole('tab', { name: 'Info' }).filter({ visible: true }).click();
      await page.getByTestId('report').click();
      await expect(page.getByRole('dialog', { name: 'Report this simulation' })).toBeVisible();
      await expectAccessible(page, 'report, signed out');
      await page.goto(`/u/${person.slug}`);
      await expect(page.getByTestId('maker-card')).toBeVisible();
      await expectAccessible(page, 'profile, signed out');
      await page.goto(`/embed/${id}`);
      await expect(page.getByTestId('embed-title')).toBeVisible();
      await expectAccessible(page, 'embed, signed out');

      await page.goto('/github/ada/models/blob/main/flock.py');
      await expect(page.getByTestId('github-signed-out')).toBeVisible();
      await expectAccessible(page, 'a file on GitHub, signed out');

      await page.goto('/simulations/00000000-0000-0000-0000-000000000000');
      await expect(
        page.getByRole('heading', { level: 1, name: 'Simulation not found' })
      ).toBeVisible();
      await expectAccessible(page, 'missing simulation, signed out');
    });
  });

  test('every page, signed in', async ({ page, accounts, person, baseURL }) => {
    const { slug } = person;
    const simulationId = await publishedSimulation(person);
    const editor = `/w/${slug}/simulations/${simulationId}`;
    // A small sweep (two points, quick runs), scanned once it has its results.
    const sweep = await person.api.post(`/api/simulations/${simulationId}/sweeps`, {
      data: { axes: { n: [10, 20] }, mode: 'grid', seeds: 1, steps: 5, kind: 'quick' },
    });
    expect(sweep.status(), await sweep.text()).toBe(201);
    const { id: sweepId } = (await sweep.json()) as { id: string };
    // And a search.
    const search = await person.api.post(`/api/simulations/${simulationId}/sweeps`, {
      data: {
        axes: { n: { from: 10, to: 50 } },
        mode: 'search',
        samples: 9,
        goal: { metric: 'polarisation', aim: 'highest' },
        seeds: 1,
        steps: 5,
        kind: 'quick',
      },
    });
    expect(search.status(), await search.text()).toBe(201);
    const { id: searchId } = (await search.json()) as { id: string };
    const tab = (name: string) =>
      page.getByRole('tab', { name, exact: true }).filter({ visible: true });

    // Lists, with the account menu open once.
    await page.goto('/simulations');
    await expect(page.locator(`[data-simulation-id="${simulationId}"]`)).toBeVisible();
    await expectAccessible(page, 'gallery');
    await page.getByTestId('filter-following').click();
    await expect(page.getByTestId('no-matches')).toBeVisible();
    await expectAccessible(page, 'gallery, following nobody');
    await page.getByTestId('clear-filters').click();
    await page.getByTestId('user-menu').click();
    await expect(page.getByRole('menu')).toBeVisible();
    await expectAccessible(page, 'gallery, account menu open');
    await page.keyboard.press('Escape');
    await page.goto(`/w/${slug}/simulations`);
    await expect(page.locator(`[data-simulation-id="${simulationId}"]`)).toBeVisible();
    await expectAccessible(page, 'workspace list');

    const deleted = await person.createSimulation({ name: 'e2e gone', sourceCode: 'x = 1\n' });
    expect((await person.api.delete(`/api/simulations/${deleted}`)).ok()).toBeTruthy();
    await page.getByTestId('deleted-simulations').click();
    await expect(page.getByTestId('deleted-simulation').first()).toBeVisible();
    await expectAccessible(page, 'Deleted simulations');
    await page.getByRole('link', { name: 'All simulations' }).click();
    await page.getByTestId('create-simulation').click();
    for (const start of ['describe', 'example', 'file', 'github']) {
      await page.getByTestId(`start-${start}`).click();
      if (start === 'example') await page.getByTestId('example-boids').click();
      await expectAccessible(page, `new simulation, ${start}`);
    }
    await page.keyboard.press('Escape');

    // A Python file on GitHub.
    await stubGitHub(page, { 'ada/models/main/flock.py': RECORDED_SIMULATION });
    await page.goto('/github/ada/models/blob/main/flock.py');
    await expect(page.getByTestId('save-copy')).toBeVisible();
    await expectAccessible(page, 'a file on GitHub');
    await page.goto('/github/ada/models/blob/main/gone.py');
    await expect(page.getByTestId('github-error')).toBeVisible();
    await expectAccessible(page, 'a missing file on GitHub');

    // The simulation's page: a saved run's replay first, then the player running it live.
    await page.goto(`/simulations/${simulationId}`);
    await expectTitled(page);
    await expect(page.getByTestId('saved-run-banner')).toBeVisible({ timeout: 30_000 });
    await expectAccessible(page, 'simulation page, saved run');
    await page.getByRole('button', { name: 'Run it yourself' }).click();
    await playerReady(page);
    await expectAccessible(page, 'simulation page, player loaded');
    await page.getByTestId('run').click();
    await expect(page.getByTestId('run-status')).toContainText('Completed', { timeout: 120_000 });
    await expectAccessible(page, 'simulation page, after a run');
    await tab('Info').click();
    await expectAccessible(page, 'simulation page, Info');

    // The editor, each tab.
    await page.goto(editor);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('e2e a11y');
    await playerReady(page);
    await page.getByTestId('run').click();
    await expect(page.getByTestId('run-status')).toContainText('Completed', { timeout: 120_000 });
    await expectAccessible(page, 'editor, Player');
    await page.getByTestId('play-view').click();
    await page.getByRole('button', { name: 'Run settings' }).click();
    await expect(page.getByLabel('Steps', { exact: true })).toBeVisible();
    await expectAccessible(page, 'editor, Play view with the run settings');
    await page.getByTestId('play-view').click();
    await tab('Runs').click();
    await expect(page.getByTestId('run-item').first()).toBeVisible();
    await expectAccessible(page, 'editor, Runs');
    await page.getByTestId('name-run').first().click();
    await expect(page.getByTestId('run-name-dialog')).toBeVisible();
    await expectAccessible(page, 'a run’s name and note');
    await page.keyboard.press('Escape');
    await page.getByTestId('export-run').first().click();
    await expect(page.getByTestId('export-menu')).toBeVisible();
    await expectAccessible(page, 'export, menu');
    await page.getByTestId('export-options').click();
    await expect(page.getByTestId('export-options-dialog')).toBeVisible();
    await expectAccessible(page, 'export, options');
    await page.keyboard.press('Escape');
    await page.getByTestId('export-run').first().click();
    await page.getByTestId('export-python').click();
    await expect(page.getByRole('dialog', { name: /Python/ })).toBeVisible();
    await expectAccessible(page, 'export, Open in Python');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Run on server' }).click();
    await page.getByTestId('batch-run').click();
    await expect(page.getByTestId('start-batch-run')).toBeVisible();
    await expectAccessible(page, 'batch run');
    await page.keyboard.press('Escape');
    await tab('Sweeps').click();
    await expect(page.getByTestId('sweep-item').first()).toBeVisible();
    await expectAccessible(page, 'editor, Sweeps');
    await page.getByTestId('new-sweep').click();
    await page.getByTestId('sweep-toggle').first().check();
    await page.getByRole('radio', { name: 'Search' }).click();
    await page.getByTestId('aim-near').click();
    await expectAccessible(page, 'editor, a new search');
    await tab('Files').click();
    await expectAccessible(page, 'editor, Files');
    await tab('Comments').click();
    await expect(page.getByTestId('comments').getByRole('textbox')).toBeVisible();
    await expectAccessible(page, 'editor, Comments');
    await tab('Info').click();
    await expectAccessible(page, 'editor, Info');
    await page.getByTestId('version-changes').first().click();
    await expect(page.getByTestId('version-dialog').getByTestId('diff-summary')).toBeVisible();
    await expectAccessible(page, 'versions, changes');
    await page.getByTestId('version-code-tab').click();
    await expectAccessible(page, 'versions, code');
    await page.keyboard.press('Escape');
    await page.getByTestId('publish').click();
    await expect(page.getByRole('dialog', { name: /^Publish v/ })).toBeVisible();
    await expectAccessible(page, 'editor, Publish');
    await page.keyboard.press('Escape');
    await page.getByTestId('share').click();
    await page.getByTestId('share-dialog').getByTestId('link-draft').click();
    await expect(page.getByTestId('secret-links').getByRole('listitem')).toHaveCount(1);
    await page.getByLabel('Name of the class').fill('Monday group');
    await page.getByTestId('make-class').click();
    await expect(page.getByTestId('classes')).toContainText('Monday group');
    await expectAccessible(page, 'editor, Share with a link and a class');
    await page.keyboard.press('Escape');
    await page.getByTestId('code-reference').click();
    await page.getByText('cx.points', { exact: true }).click();
    await page.getByRole('textbox', { name: 'Simulation code' }).click();
    await page.keyboard.press('ControlOrMeta+End');
    // A short list: axe wants a tab stop on one that scrolls, though the arrow keys go through it from the text box.
    await page.keyboard.type('cx.me');
    await expect(page.getByRole('listbox', { name: 'Completions' })).toBeVisible();
    await expectAccessible(page, 'editor, suggestions and the list of functions');
    await page.getByRole('tab', { name: 'Chaox AI' }).click();
    await expect(page.getByTestId('ai-panel')).toBeVisible();
    await expectAccessible(page, 'Chaox AI');

    // A finished sweep's results.
    await page.goto(`${editor}?sweep=${sweepId}`);
    const detail = page.getByTestId('sweep-detail');
    await expect(detail.getByTestId('sweep-status')).toContainText('Completed', {
      timeout: 120_000,
    });
    await expect(detail.getByTestId('result-row')).toHaveCount(2);
    await expectAccessible(page, 'sweep results');
    await page.goto(`${editor}?sweep=${searchId}`);
    await expect(detail.getByTestId('sweep-status')).toContainText('Completed', {
      timeout: 120_000,
    });
    await expect(detail.getByTestId('search').getByRole('img')).toBeVisible();
    await expectAccessible(page, 'search results');

    // Code that wasn't saved, and a draft that changed meanwhile.
    page.on('dialog', (dialog) => void dialog.accept());
    await page.goto(editor);
    await page.locator('.cm-content').first().focus();
    await page.keyboard.type('# mine');
    await page.reload();
    await expect(page.getByTestId('unsaved-copy')).toBeVisible();
    await expectAccessible(page, 'editor, a copy of unsaved code');
    const { currentSourceCode } = (await (
      await person.api.get(`/api/simulations/${simulationId}`)
    ).json()) as { currentSourceCode: string };
    const saveCode = (sourceCode: string) =>
      person.api.put(`/api/simulations/${simulationId}/current`, { data: { sourceCode } });
    await saveCode(`# theirs\n${currentSourceCode}`);
    await page.reload();
    await page.getByTestId('restore-unsaved').click();
    await expect(page.getByTestId('draft-conflict')).toBeVisible();
    await expectAccessible(page, 'editor, a draft that changed');
    await saveCode(currentSourceCode);
    await page.getByTestId('take-theirs').click();

    // Compare two saved runs.
    await page.goto(editor);
    await tab('Runs').click();
    for (const n of [0, 1]) await page.getByTestId('select-run').nth(n).press('Space');
    await page.getByTestId('compare-runs').click();
    const dialog = page.getByTestId('compare-dialog');
    await expect(dialog.getByTestId('final-table')).toBeVisible({ timeout: 30_000 });
    await expectAccessible(page, 'compare');
    await page.keyboard.press('Escape');

    // A guide with two runs and a sweep.
    await tab('Info').click();
    await page.getByRole('button', { name: 'Write a readme' }).click();
    for (const [kind, picks] of [
      ['runs', 2],
      ['sweeps', 1],
    ] as const) {
      await page.getByTestId('open-insert-live').click();
      const insert = page.getByTestId('insert-live-dialog');
      await insert.getByTestId(`insert-${kind}`).click();
      for (let i = 0; i < picks; i++) await insert.getByRole('checkbox').nth(i).check();
      await expect(insert.getByTestId('insert-metric')).toBeVisible();
      await expectAccessible(page, `insert ${kind}`);
      await insert.getByTestId('insert-live').click();
      await expect(insert).toBeHidden();
    }
    await expectAccessible(page, 'editor, writing the readme');
    await page.getByTestId('save-readme').click();
    await page.goto(`/simulations/${simulationId}`);
    const guide = page.getByRole('region', { name: 'Guide' });
    await expect(guide.getByTestId('guide-runs').getByTestId('player-frame')).toHaveCount(2);
    await guide
      .getByTestId('guide-sweep')
      .or(guide.locator('app-guide > .panel'))
      .first()
      .scrollIntoViewIfNeeded();
    await expect(guide.getByTestId('guide-sweep')).toBeVisible();
    await expectAccessible(page, 'guide');

    // The embed page: the poster, then the player.
    await page.goto(`/embed/${simulationId}`);
    await expect(page.getByTestId('embed-poster')).toBeVisible();
    await expectAccessible(page, 'embed, poster');
    await page.getByTestId('embed-run').click();
    await playerReady(page);
    await expectAccessible(page, 'embed, player');

    // The person's token lasts five minutes, and this test can take longer.
    const owner = await accounts.signIn(person.username);

    // Behind secret links: a draft, a run and a sweep, each with a comment by someone who has the link.
    const guest = await accounts.newPerson();
    const runs = await owner.get(`/api/simulations/${simulationId}/runs`);
    const [run] = ((await runs.json()) as { items: { id: string }[] }).items;
    for (const [kind, item, path] of [
      ['draft', {}, `simulations/${simulationId}`],
      ['run', { runId: run!.id }, `runs/${run!.id}`],
      ['sweep', { sweepId }, `sweeps/${sweepId}`],
    ] as const) {
      const made = await owner.post(`/api/simulations/${simulationId}/links`, { data: item });
      const { url } = (await made.json()) as { url: string };
      const comment = await guest.api.post(`/api/${path}/comments`, {
        headers: { 'X-Chaox-Link': new URL(url).hash.slice(1) },
        data: { text: `About the ${kind}.`, ...(kind === 'run' && { step: 2 }) },
      });
      expect(comment.status(), await comment.text()).toBe(200);
      await page.goto(url);
      await expect(page.getByTestId('shared-title')).toBeVisible();
      if (kind === 'draft') {
        await playerReady(page);
        await expectAccessible(page, 'secret link, draft');
        await tab('Comments').click();
      }
      if (kind === 'run') await expect(page.getByTestId('player-frame')).toBeVisible();
      if (kind === 'sweep') await expect(page.getByTestId('result-row')).toHaveCount(2);
      await expect(page.getByTestId('comments').getByRole('article')).toBeVisible();
      await expectAccessible(page, `secret link, comments on a ${kind}`);
      if (kind === 'sweep') continue;
      await tab('Code').click();
      await expectAccessible(page, `secret link, code of a ${kind}`);
    }
    await page.goto('/shared#gone');
    await expect(page.getByTestId('shared-missing')).toBeVisible();
    await expectAccessible(page, 'secret link that was switched off');

    // A class: where the guest takes a copy, the teacher's list of copies, and what was changed in one.
    const classes = `/api/simulations/${simulationId}/classes`;
    const made = await owner.post(classes, { data: { name: 'Physics 101' } });
    const { id: classId, url: classUrl } = (await made.json()) as { id: string; url: string };
    await page.goto(classUrl);
    await expect(page.getByTestId('take-copy')).toBeVisible();
    await expectAccessible(page, 'class, before taking a copy');
    const taken = await guest.api.post('/api/class/copy', {
      headers: { 'X-Chaox-Link': new URL(classUrl).hash.slice(1) },
    });
    const { copyId } = (await taken.json()) as { copyId: string };
    const saved = await guest.api.put(`/api/simulations/${copyId}/current`, {
      data: { sourceCode: `${RECORDED_SIMULATION}# mine` },
    });
    expect(saved.ok(), await saved.text()).toBeTruthy();
    await page.goto(`/w/${slug}/simulations/${simulationId}/classes/${classId}`);
    await expect(page.getByTestId('open-copy')).toBeVisible();
    await expectAccessible(page, 'class, copies');
    await page.getByTestId('open-copy').click();
    await tab('Changes').click();
    await expect(page.getByTestId('diff-summary')).toContainText('1 line added');
    await expectAccessible(page, 'copy from a class, changes');
    await page.goto('/class#gone');
    await expect(page.getByTestId('class-missing')).toBeVisible();
    await expectAccessible(page, 'class that is over');

    // The notifications of those comments, and the replay that one of them opens.
    await page.goto('/notifications');
    await expect(page.getByRole('link', { name: /commented on your/ })).toHaveCount(3);
    await expectAccessible(page, 'notifications');
    await page.getByRole('link', { name: /commented on your run/ }).click();
    const replay = page.getByTestId('replay-dialog');
    await expect(replay.getByTestId('comments').getByRole('article')).toBeVisible();
    await expect(replay.getByRole('heading', { name: 'Comments' })).toBeFocused();
    await expectAccessible(page, 'replay with comments');
    const own = await owner.post(`/api/runs/${run!.id}/comments`, { data: { text: 'Mine.' } });
    expect(own.ok()).toBeTruthy();
    await page.goto('/settings/comments');
    await expect(page.getByTestId('own-comments').locator('> li')).toHaveCount(1);
    await expectAccessible(page, 'your comments');

    for (const [path, title] of [
      ['/settings', 'General'],
      ['/settings/notifications', 'Notifications'],
      ['/connect', 'Connect an assistant'],
      ['/settings/api-keys', 'API keys'],
      [`/w/${slug}/settings`, 'Workspace'],
      [`/w/${slug}/settings/files`, 'Files'],
      [`/w/${slug}/agent-runs`, 'Agent runs'],
    ] as const) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
      await expectAccessible(page, title);
    }

    // What a connected assistant asks the person to approve.
    const { structuredContent } = await callMcpTool(
      owner,
      'propose_run',
      { simulation_id: simulationId, steps: 5, params: { n: 20 } },
      await accounts.assistant(person, `${baseURL}/mcp`)
    );
    await page.goto(structuredContent!['review_url'] as string);
    await expect(page.getByTestId('approve')).toBeVisible();
    await page.getByText('Parameters and limits').click();
    await expectAccessible(page, 'an assistant’s run to approve');
    await page.getByTestId('reject').click();
    await expect(page.getByText('Rejected. No runs started.')).toBeVisible();
    await expectAccessible(page, 'an assistant’s run, rejected');

    // Pages for what isn't there.
    await page.goto('/simulations/00000000-0000-0000-0000-000000000000');
    await expect(
      page.getByRole('heading', { level: 1, name: 'Simulation not found' })
    ).toBeVisible();
    await expectAccessible(page, 'missing simulation');
    await page.goto('/embed/00000000-0000-0000-0000-000000000000');
    await expect(page.getByTestId('embed-refused')).toBeVisible();
    await expectAccessible(page, 'missing embed');

    // A phone: the gallery, the menu, the simulation's page, and what a class opens there.
    await page.setViewportSize(PHONE);
    await page.goto('/simulations');
    await expect(page.locator(`[data-simulation-id="${simulationId}"]`)).toBeVisible();
    await expectAccessible(page, 'gallery, phone');
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await expect(page.locator('#app-menu')).toBeVisible();
    await expectAccessible(page, 'menu, phone');
    await page.goto(`/simulations/${simulationId}`);
    await expectTitled(page);
    await expectAccessible(page, 'simulation page, phone');
    await page.goto(classUrl);
    await expect(page.getByTestId('take-copy')).toBeVisible();
    await expectAccessible(page, 'class, phone');
    await page.goto(`/w/${slug}/simulations/${simulationId}/classes/${classId}`);
    await expect(page.getByTestId('open-copy')).toBeVisible();
    await expectAccessible(page, 'class, copies, phone');
    await page.getByTestId('open-copy').click();
    await expect(page.getByTestId('shared-title')).toBeVisible();
    await expectAccessible(page, 'shared link, phone');
    await page.goto(editor);
    await expectTitled(page);
    for (const name of ['Player', 'Code', 'Runs', 'Info']) {
      await tab(name).click();
      await expectAccessible(page, `editor, ${name}, phone`);
    }
  });

  test('Run from the keyboard alone', async ({ page, person }) => {
    const editor = `/w/${person.slug}/simulations/${await publishedSimulation(person)}`;
    await page.goto(editor);
    await playerReady(page);

    // From the top of the page to Run, then Enter.
    const run = page.getByTestId('run');
    await tabTo(page, run);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('run-status')).toContainText('Completed', { timeout: 120_000 });
    // The player's panel is a tab stop (it scrolls), and so is the code, which keeps Tab for indenting.
    await tabTo(page, page.getByRole('region', { name: 'Player panel' }));
    await page.goto(editor);
    const code = page.getByRole('textbox', { name: 'Simulation code' });
    await tabTo(page, code);
    await expect(code).toHaveAccessibleDescription(/press Escape, then Tab/);
  });

  test('replay and compare from the keyboard alone', async ({ page, person }) => {
    await page.goto(`/w/${person.slug}/simulations/${await publishedSimulation(person)}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

    // The Runs tab: Tab goes to the open one, the arrow keys to the others.
    const tabs = page.getByRole('tablist', { name: 'Simulation' }).filter({ visible: true });
    await tabTo(page, tabs.getByRole('tab', { selected: true }));
    const runsTab = tabs.getByRole('tab', { name: 'Runs', exact: true });
    // The focus moves at once, the selection after it: waiting for the selection here would press past the tab.
    const isFocused = () => runsTab.evaluate((tab) => tab === document.activeElement);
    for (let i = 0; i < 8 && !(await isFocused()); i++) {
      await page.keyboard.press('ArrowRight');
    }
    await expect(runsTab).toBeFocused();
    await expect(runsTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('run-item')).toHaveCount(2);

    // A run's replay: opens with focus inside, Escape closes it and focus goes back to the button.
    const replay = page.getByTestId('replay-run').first();
    await tabTo(page, replay);
    await page.keyboard.press('Enter');
    const replayDialog = page.getByTestId('replay-dialog');
    await expect(replayDialog).toBeVisible();
    expect(await hasFocusWithin(replayDialog)).toBe(true);
    await page.keyboard.press('Tab');
    // The player page is the next stop. It runs in a process of its own, so the focus arrives there a moment later.
    await expect
      .poll(() => hasFocusWithin(replayDialog), { message: 'Tab stays in the dialog' })
      .toBe(true);
    await page.keyboard.press('Escape');
    await expect(replayDialog).toHaveCount(0);
    await expect(replay).toBeFocused();

    // Compare: tick both runs with Space, then Compare.
    for (const box of await page.getByTestId('select-run').all()) {
      await tabTo(page, box, 20);
      await page.keyboard.press('Space');
      await expect(box).toBeChecked();
    }
    const compare = page.getByTestId('compare-runs');
    await expect(compare).toBeEnabled();
    await tabTo(page, compare, 20);
    await page.keyboard.press('Enter');
    const compareDialog = page.getByTestId('compare-dialog');
    await expect(compareDialog.getByTestId('final-table')).toBeVisible({ timeout: 30_000 });
    expect(await hasFocusWithin(compareDialog)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(compareDialog).toHaveCount(0);
    await expect(compare).toBeFocused();
  });
});
