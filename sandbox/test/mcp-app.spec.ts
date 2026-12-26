// The inline player as an MCP App (C14), framed by a stand-in MCP Apps host (test/host/mcp-host.js): the page
// chaox mcp serves (runtime/src/chaox/mcp/player.html, inline recordings, the MCP Apps default CSP) and a hosted
// page that loads /player/mcp-app.js and fetches signed file links.

import { readFileSync } from 'node:fs';
import { expect, type FrameLocator, type Page, test } from '@playwright/test';

const fixture = (path: string) => readFileSync(new URL(`./fixtures/mcp-run/${path}`, import.meta.url));
const RUN_JSON = JSON.parse(fixture('run.json').toString('utf8'));
const SOURCE = fixture('sim.py').toString('utf8');
const FILES = ['run.json', 'metrics.csv', 'logs.jsonl', 'frames/000000.cxf.gz', 'sim.py'];
const INLINE = Object.fromEntries(FILES.map((path) => [path, fixture(path).toString('base64')]));
const SCHEMA = [
  { name: 'n', kind: 'integer', default: 300, min: 10, max: 5000, help: 'Number of boids' },
  { name: 'radius', kind: 'number', default: 8, min: 1, max: 30 },
  { name: 'max_speed', kind: 'number', default: 2 },
];

type Dict = Record<string, unknown>;

function runResult(overrides: Dict = {}): Dict {
  return {
    run_id: '20261105-000000-sim',
    status: 'completed',
    kind: 'quick',
    simulation_id: null,
    steps: RUN_JSON.steps,
    steps_completed: RUN_JSON.steps_completed,
    t: RUN_JSON.t,
    seed: RUN_JSON.seed,
    params: RUN_JSON.params,
    duration_seconds: 0.25,
    summary: RUN_JSON.summary,
    error: null,
    metrics: { 'mean speed': { last: 0.7, min: 0.6, max: 1.1, mean: 0.8, points: [[0, 1.1], [15, 0.8], [30, 0.7]] } },
    channels: RUN_JSON.channels,
    logs_tail: [],
    url: null,
    recording: { inline: INLINE },
    params_schema: SCHEMA,
    path: '/home/me/project/.chaox/runs/20261105-000000-sim',
    ...overrides,
  };
}

const toolResult = (structured: Dict, isError = false) => ({
  content: [{ type: 'text', text: 'a short summary' }],
  structuredContent: structured,
  isError,
});

interface McpHostWindow {
  mcpHost: {
    received: (Dict & { method?: string; id?: number; params?: Dict; result?: unknown })[];
    calls: { name: string; arguments: Dict }[];
    responses: unknown[];
    context: Dict;
    capabilities: Dict;
    initialized: boolean;
    start(src?: string): void;
    toolInput(args: Dict): void;
    toolResult(result: Dict): void;
    notify(method: string, params: Dict): void;
    request(method: string, params: Dict): number;
    addSibling(): void;
  };
}

async function openApp(page: Page, src = '/mcp/player.html', context?: Dict): Promise<FrameLocator> {
  await page.goto('/host/mcp.html');
  await page.waitForFunction(() => 'mcpHost' in window);
  await page.evaluate(
    ([src, context]) => {
      const host = (window as unknown as McpHostWindow).mcpHost;
      if (context) host.context = context as Dict;
      host.start(src as string);
    },
    [src, context ?? null] as const,
  );
  await page.waitForFunction(() => (window as unknown as McpHostWindow).mcpHost.initialized);
  return page.frameLocator('iframe').first();
}

const host = (page: Page) => page.evaluate(() => (window as unknown as McpHostWindow).mcpHost);
const queue = (page: Page, ...responses: unknown[]) =>
  page.evaluate((r) => (window as unknown as McpHostWindow).mcpHost.responses.push(...r), responses);
const sendInput = (page: Page, args: Dict) =>
  page.evaluate((a) => (window as unknown as McpHostWindow).mcpHost.toolInput(a), args);
const sendResult = (page: Page, result: Dict) =>
  page.evaluate((r) => (window as unknown as McpHostWindow).mcpHost.toolResult(r), result);

async function expectReplay(app: FrameLocator): Promise<void> {
  await expect(app.locator('.cxa-status')).toHaveText('completed');
  await expect(app.locator('.cxp')).toBeVisible();
  // The setup frame is drawn before Play: the points panel has a canvas, the metric a chart.
  await expect(app.locator('.cxp canvas').first()).toBeVisible();
  await expect(app.locator('.cxp-params [data-param="n"] input[type="number"]')).toHaveValue('40');
  // Every file loaded: no notice that the recording couldn't be read, no message from the app.
  await expect(app.locator('.cxp-notice')).toBeHidden();
  await expect(app.locator('.cxa-notice')).toBeHidden();
}

test('the recording list link must stay on this server', async ({ page }) => {
  const html = readFileSync(new URL('../../runtime/src/chaox/mcp/player.html', import.meta.url), 'utf8');
  for (const list of ['/runs', '//other.example/runs', '/\\other.example/runs', '/\t/other.example/runs']) {
    await page.route('**/view-test', (route) => route.fulfill({
      contentType: 'text/html',
      body: html.replace('<head>', '<head><meta name="chaox-view" content=\'' + JSON.stringify({ list }) + '\'>'),
    }), { times: 1 });
    await page.goto('/view-test');
    await expect(page.locator('.cxa-title')).toBeVisible();
    const back = page.locator('.cxa-back');
    if (list === '/runs') await expect(back).toHaveAttribute('href', '/runs');
    else await expect(back).toHaveCount(0);
  }
});

test('the local page replays an inline recording, with nothing loaded from outside', async ({ page }) => {
  const outside: string[] = [];
  page.on('request', (request) => {
    if (request.frame() !== page.mainFrame() && !request.url().endsWith('/mcp/player.html')) outside.push(request.url());
  });
  const app = await openApp(page);
  const init = (await host(page)).received.find((m) => m.method === 'ui/initialize');
  expect(init?.params).toMatchObject({
    protocolVersion: '2026-01-26',
    appInfo: { name: 'chaox-player' },
    appCapabilities: { availableDisplayModes: ['inline'] },
  });
  await sendInput(page, { code: SOURCE, steps: 30, seed: 3 });
  await expect(app.locator('.cxa-notice')).toHaveText('Running the simulation for 30 steps…');
  await sendResult(page, toolResult(runResult()));
  await expectReplay(app);
  await expect(app.locator('.cxa-meta')).toHaveText('30 of 30 steps · t = 3 · seed 3 · 0.3 s');
  await expect(app.locator('.cxa-summary .cxa-chip')).toHaveText(['mean speed0.7053']);
  // It tells the host its size, so the host can fit the frame to it.
  await expect.poll(async () => (await host(page)).received.filter((m) => m.method === 'ui/notifications/size-changed').length).toBeGreaterThan(0);
  const sizes = (await host(page)).received.filter((m) => m.method === 'ui/notifications/size-changed');
  expect((sizes.at(-1)!.params as { height: number }).height).toBeGreaterThan(200);
  expect(outside).toEqual([]);
});

test('the hosted page loads mcp-app.js and fetches signed links without credentials', async ({ page, baseURL }) => {
  await page.request.delete('/__requests');
  const app = await openApp(page, '/mcp/hosted.html');
  const files = Object.fromEntries(FILES.map((path) => [path, `${baseURL}/mcp-files/${path}?exp=1&sig=abc`]));
  await sendResult(page, toolResult(runResult({ recording: { files }, path: undefined, url: null })));
  await expectReplay(app);
  const requests = (await (await page.request.get('/__requests')).json()) as { server: string; path: string; cookie: string | null }[];
  const fetched = requests.filter((r) => r.server === 'mcp-files');
  // What the replay needs; sim.py only for a rerun.
  expect(fetched.map((r) => r.path.split('?')[0]).sort()).toEqual(
    ['/mcp-files/frames/000000.cxf.gz', '/mcp-files/logs.jsonl', '/mcp-files/metrics.csv', '/mcp-files/run.json'].sort(),
  );
  // The host page set cookies on this origin; the player's fetches carry none.
  expect(fetched.every((r) => r.cookie === null)).toBe(true);
});

test('a delegated replay uses only widget metadata and never offers a rerun', async ({ page, baseURL }) => {
  await page.request.delete('/__requests');
  const app = await openApp(page, '/mcp/hosted.html');
  const files = Object.fromEntries(['metrics.csv', 'frames/000000.cxf.gz'].map((path) => [path, baseURL + '/mcp-files/' + path]));
  const { format, status, channels, steps_completed, frames, metrics } = RUN_JSON;
  const manifest = { format, status, channels, steps_completed, frames, metrics };
  await sendResult(page, {
    ...toolResult({ run_id: 'delegated', status, steps_completed }),
    _meta: { recording: { manifest, files } },
  });
  await expect(app.locator('.cxp canvas').first()).toBeVisible();
  await expect(app.locator('.cxp-params input')).toHaveCount(0);
  await expect(app.locator('.cxp-notice')).toBeHidden();
  const requests = (await (await page.request.get('/__requests')).json()) as { server: string; path: string }[];
  expect(requests.filter(r => r.server === 'mcp-files').map(r => r.path).sort()).toEqual(
    ['/mcp-files/frames/000000.cxf.gz', '/mcp-files/metrics.csv']);
  expect((await host(page)).calls).toEqual([]);
});

test('an expired link is renewed with get_run', async ({ page, baseURL }) => {
  const app = await openApp(page, '/mcp/hosted.html');
  const link = (path: string, extra = '') => `${baseURL}/mcp-files/${path}?sig=abc${extra}`;
  const expired = Object.fromEntries(FILES.map((path) => [path, link(path, '&expired=1')]));
  const fresh = Object.fromEntries(FILES.map((path) => [path, link(path)]));
  await queue(page, toolResult(runResult({ recording: { files: fresh } })));
  await sendResult(page, toolResult(runResult({ recording: { files: expired } })));
  await expectReplay(app);
  const calls = (await host(page)).calls;
  expect(calls[0]).toEqual({ name: 'get_run', arguments: { run_id: '20261105-000000-sim' } });
});

test('links that expire again are renewed again', async ({ page, baseURL }) => {
  const app = await openApp(page, '/mcp/hosted.html');
  const link = (path: string, expired: boolean) => `${baseURL}/mcp-files/${path}?sig=abc${expired ? '&expired=1' : ''}`;
  const files = (expired: string[]) => Object.fromEntries(FILES.map((path) => [path, link(path, expired.includes(path))]));
  // run.json loads; metrics and logs have expired; after one renewal, the frames have expired too.
  const first = files(['metrics.csv', 'logs.jsonl', 'frames/000000.cxf.gz']);
  await queue(
    page,
    toolResult(runResult({ recording: { files: files(['frames/000000.cxf.gz']) } })),
    toolResult(runResult({ recording: { files: files([]) } })),
  );
  await sendResult(page, toolResult(runResult({ recording: { files: first } })));
  await expectReplay(app);
  expect((await host(page)).calls.map((c) => c.name)).toEqual(['get_run', 'get_run']);
});

test('a rerun of a saved simulation runs the recorded code and keeps values the form leaves out', async ({ page }) => {
  const app = await openApp(page);
  await sendInput(page, { simulation_id: 'boids-1a2b' });
  const params = { ...RUN_JSON.params, layout: 'grid' };
  await sendResult(page, toolResult(runResult({ simulation_id: 'boids-1a2b', params, params_schema: null })));
  await expectReplay(app);
  await queue(page, toolResult(runResult({ run_id: 'second', simulation_id: 'boids-1a2b' })));
  const box = app.locator('.cxp-params [data-param="n"] input[type="number"]');
  await box.fill('50');
  await box.blur();
  await expect.poll(async () => (await host(page)).calls.length).toBe(1);
  const call = (await host(page)).calls[0];
  expect(call).toEqual({
    name: 'run_simulation',
    arguments: {
      simulation_id: 'boids-1a2b',
      code: SOURCE,
      params: { n: 50, radius: 8, max_speed: 2, layout: 'grid' },
      seed: 3,
      steps: 30,
      dt: 0.1,
      wait_seconds: 25,
    },
  });
});

test('changing a parameter runs the simulation again through the host and replays the new run', async ({ page }) => {
  const app = await openApp(page);
  await sendInput(page, { code: SOURCE, steps: 30, seed: 3, kind: 'quick', wait_seconds: 10 });
  await sendResult(page, toolResult(runResult()));
  await expectReplay(app);
  const second = runResult({
    run_id: '20261105-000001-sim',
    params: { ...RUN_JSON.params, n: 60 },
    summary: { 'mean speed': 0.9 },
  });
  // Long enough for the notice to be seen between expect's polls.
  await queue(page, { delayMs: 1500, result: toolResult(second) });
  const box = app.locator('.cxp-params [data-param="n"] input[type="number"]');
  await box.fill('60');
  await box.blur();
  await expect(app.locator('.cxa-notice')).toHaveText('Running with the new parameters…');
  await expect(app.locator('.cxa-summary .cxa-chip')).toHaveText(['mean speed0.9']);
  await expect(app.locator('.cxa-notice')).toBeHidden();
  const { calls, received } = await host(page);
  expect(calls).toEqual([
    {
      name: 'run_simulation',
      arguments: { code: SOURCE, kind: 'quick', params: { n: 60, radius: 8, max_speed: 2 }, seed: 3, steps: 30, dt: 0.1, wait_seconds: 25 },
    },
  ]);
  const context = received.find((m) => m.method === 'ui/update-model-context');
  expect(JSON.stringify(context?.params)).toContain('ran the simulation again with n=60, radius=8, max_speed=2');
});

test('a rerun of a get_run result takes the code, the time step and the changes from the recording', async ({ page }) => {
  const app = await openApp(page);
  await sendInput(page, { run_id: '20261105-000000-sim' });
  // run.json says what the result doesn't: the time step, and what changed while the run went.
  const changes = [{ step: 10, params: { radius: 4 } }];
  const run = Buffer.from(JSON.stringify({ ...RUN_JSON, dt: 0.05, changes })).toString('base64');
  await sendResult(page, toolResult(runResult({ recording: { inline: { ...INLINE, 'run.json': run } } })));
  await expectReplay(app);
  await queue(page, toolResult(runResult({ run_id: 'second' })));
  const box = app.locator('.cxp-params [data-param="n"] input[type="number"]');
  await box.fill('50');
  await box.blur();
  await expect.poll(async () => (await host(page)).calls.length).toBe(1);
  const call = (await host(page)).calls[0];
  expect(call.name).toBe('run_simulation');
  expect(call.arguments).toMatchObject({ code: SOURCE, seed: 3, steps: 30, dt: 0.05, changes, params: { n: 50 } });
  expect(call.arguments).not.toHaveProperty('run_id');
});

test('a run still going is followed with get_run until it ends', async ({ page }) => {
  const app = await openApp(page);
  const running = runResult({ status: 'running', steps_completed: 5, t: 0.5, duration_seconds: 1, summary: null, metrics: {}, recording: null });
  // Long enough for the running state to be seen between expect's polls.
  await queue(page, { delayMs: 1500, result: toolResult(runResult()) });
  await sendResult(page, toolResult(running));
  await expect(app.locator('.cxa-status')).toHaveText('running');
  await expect(app.locator('.cxa-notice')).toHaveText('Running: step 5 of 30…');
  await expectReplay(app);
  const calls = (await host(page)).calls;
  expect(calls[0]).toEqual({ name: 'get_run', arguments: { run_id: '20261105-000000-sim', wait_seconds: 20 } });
});

test('it says so when it can no longer follow a run', async ({ page }) => {
  const app = await openApp(page);
  const running = runResult({ status: 'running', steps_completed: 5, t: 0.5, duration_seconds: 1, summary: null, metrics: {}, recording: null });
  await queue(page, { delayMs: 1500, result: toolResult({ error: { code: 'not-found', message: 'No run with id x.' } }, true) });
  await sendResult(page, toolResult(running));
  await expect(app.locator('.cxa-notice')).toHaveText('Running: step 5 of 30…');
  await expect(app.locator('.cxa-notice')).toHaveText('This player stopped following the run. Ask for the run again to see how it went.');
});

test('without a recording it shows the error as text, the summary and each metric', async ({ page }) => {
  const app = await openApp(page);
  const failed = runResult({
    status: 'failed',
    steps_completed: 4,
    recording: null,
    path: undefined,
    error: {
      phase: 'step',
      message: 'ValueError: <img src=x onerror="parent.postMessage(1, `*`)">',
      line: 12,
      step: 4,
      source_line: 'raise ValueError(...)',
      traceback: '',
    },
  });
  await sendResult(page, toolResult(failed));
  await expect(app.locator('.cxa-status')).toHaveText('failed');
  await expect(app.locator('.cxa-error')).toContainText('Failed (step, after 4 steps, line 12): ValueError: <img src=x');
  await expect(app.locator('.cxa-error pre')).toHaveText('raise ValueError(...)');
  await expect(app.locator('.cxa-error img')).toHaveCount(0);
  await expect(app.locator('.cxa-metric')).toHaveCount(1);
  await expect(app.locator('.cxa-metric-value')).toHaveText('0.7');
  await expect(app.locator('.cxa-metric polyline')).toHaveCount(1);
  await expect(app.locator('.cxp')).toHaveCount(0);
});

test('a local run too large to inline says where it is', async ({ page }) => {
  const app = await openApp(page);
  await sendResult(page, toolResult(runResult({ recording: null })));
  await expect(app.locator('.cxa-notice')).toHaveText(
    'The recording is too large to show here. The run is saved in /home/me/project/.chaox/runs/20261105-000000-sim; ' +
      'watch it with: chaox view /home/me/project/.chaox/runs/20261105-000000-sim',
  );
  await expect(app.locator('.cxa-metric')).toHaveCount(1);
});

test('a tool error is shown as its message', async ({ page }) => {
  const app = await openApp(page);
  await sendResult(page, toolResult({ error: { code: 'not-found', message: 'No run with id x.' } }, true));
  await expect(app.locator('.cxa-status')).toHaveText('error');
  await expect(app.locator('.cxa-notice')).toHaveText('No run with id x.');
});

test('only the host drives the app; the host theme applies; teardown is answered', async ({ page }) => {
  const app = await openApp(page, '/mcp/player.html', { theme: 'light' });
  await expect(app.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.evaluate(() => (window as unknown as McpHostWindow).mcpHost.addSibling());
  await page.waitForTimeout(1000);
  await expect(app.locator('.cxa-notice')).not.toContainText('forged');
  await sendResult(page, toolResult(runResult()));
  await expectReplay(app);
  await expect(app.locator('.cxp')).toHaveAttribute('data-theme', 'light');
  await page.evaluate(() => (window as unknown as McpHostWindow).mcpHost.notify('ui/notifications/host-context-changed', { theme: 'dark' }));
  await expect(app.locator('html')).toHaveAttribute('data-theme', 'dark');
  const id = await page.evaluate(() => (window as unknown as McpHostWindow).mcpHost.request('ui/resource-teardown', { reason: 'test' }));
  await expect.poll(async () => (await host(page)).received.some((m) => m.id === id && m.result !== undefined)).toBe(true);
  await expect(app.locator('.cxp')).toHaveCount(0);
});

test('/player/mcp-app.js is served for hosted pages: public, revalidated, a script', async ({ request }) => {
  // Against the frontend image too (SANDBOX_PLAYER_UPSTREAM): what nginx's /player/ location sends.
  const response = await request.get('/player/mcp-app.js', { headers: { 'Accept-Encoding': 'identity' } });
  expect(response.status()).toBe(200);
  const headers = response.headers();
  expect(headers['content-type']).toMatch(/^text\/javascript/);
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['access-control-allow-origin']).toBe('*');
  expect(headers['cache-control']).toBe('no-cache');
  expect(headers['etag']).toBeTruthy();
  expect(await response.text()).toContain('ui/initialize');
});
