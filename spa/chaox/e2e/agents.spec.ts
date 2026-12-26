import type { Page } from '@playwright/test';
import { callMcpTool, collectCspViolations, COUNTER_SIMULATION, McpHttpError } from './support/env';
import { test, expect } from './support/test';

/**
 * The web app's side of MCP (CONTRACTS C13): Connect an assistant, a workspace's Agent runs (scratch runs an agent
 * started over /mcp), and API keys.
 */
test.describe('agents', () => {
  test('Connect an assistant has the address for each assistant, and the server for this computer', async ({
    page,
    baseURL,
  }) => {
    const csp = collectCspViolations(page);
    await page.goto('/');
    await page.getByTestId('user-menu').click();
    await page.getByTestId('user-menu-settings').click();
    await page
      .getByTestId('settings-nav')
      .getByRole('link', { name: 'Connect an assistant' })
      .click();
    await expect(page.getByRole('heading', { name: 'Connect an assistant' })).toBeVisible();

    const address = page.getByTestId('connector-value');
    await expect(address).toHaveValue(`${baseURL}/mcp`);
    await page.getByRole('link', { name: 'Claude Code' }).click();
    await expect(address).toHaveValue(`claude mcp add --transport http chaox ${baseURL}/mcp`);
    await expect(page.getByTestId('local-claude-value')).toHaveValue(
      "claude mcp add chaox -- uvx --from 'chaox[mcp]' chaox mcp"
    );
    expect(csp).toEqual([]);
  });

  test("lists an agent's scratch run, replays it and saves it as a simulation", async ({
    page,
    person,
    request,
  }) => {
    const { slug } = person;
    const run = { code: COUNTER_SIMULATION, workspace: slug, wait_seconds: 25 };
    const result = await callMcpTool(request, 'run_simulation', run, await person.apiKey());
    expect(result.isError ?? false).toBe(false);
    const runId = result.structuredContent!['run_id'] as string;

    await page.goto(`/w/${slug}/simulations`);
    await page.getByRole('link', { name: 'Agent runs' }).first().click();
    await expect(page.getByRole('heading', { name: 'Agent runs' })).toBeVisible();
    const row = page.locator(`[data-testid="agent-run"][data-run-id="${runId}"]`);
    await expect(row.getByTestId('run-origin')).toHaveText('via MCP');
    await expect(row).toHaveAttribute('data-status', 'completed', { timeout: 90_000 });
    await expect(row.getByTestId('run-summary')).toContainText('count');
    await replay(page, row.getByTestId('replay-run'));

    await row.getByTestId('save-run').click();
    const dialog = page.getByTestId('save-run-dialog');
    await expect(dialog.getByTestId('save-run-code')).toContainText('def setup(sim):');
    await dialog.getByTestId('save-run-name').fill('Walkers from an agent');
    await dialog.getByTestId('save-run-submit').click();
    await page.waitForURL(new RegExp(`/w/${slug}/simulations/[0-9a-f-]{36}$`));
    const id = page.url().split('/').pop()!;
    expect(await (await request.get(`/api/simulations/${id}`)).json()).toMatchObject({
      name: 'Walkers from an agent',
      isPublic: false,
      currentSourceCode: COUNTER_SIMULATION,
    });
  });

  test('a connected assistant proposes a run, which starts once the person approves it', async ({
    page,
    accounts,
    person,
    request,
    baseURL,
  }) => {
    const id = await person.createSimulation({ name: 'Counter', sourceCode: COUNTER_SIMULATION });
    const assistant = await accounts.assistant(person, `${baseURL}/mcp`);
    const propose = async () => {
      const args = { simulation_id: id, steps: 5, seed: 3 };
      const { structuredContent } = await callMcpTool(request, 'propose_run', args, assistant);
      expect(structuredContent).toMatchObject({ status: 'pending', run_count: 1 });
      return structuredContent!['review_url'] as string;
    };
    const runs = async () => {
      const listed = await request.get(`/api/simulations/${id}/runs`);
      return ((await listed.json()) as { items: { seed: number }[] }).items;
    };

    await page.goto(await propose());
    await expect(page.getByRole('heading', { level: 2 })).toHaveText('Counter · v1');
    await expect(page.getByTestId('review-size')).toHaveText('1 run');
    await page.getByTestId('reject').click();
    await expect(page.getByText('Rejected. No runs started.')).toBeVisible();
    expect(await runs()).toEqual([]);

    await page.goto(await propose());
    await page.getByTestId('approve').click();
    await page.getByRole('link', { name: 'Open run' }).click();
    await expect(page.getByTestId('replay-dialog')).toBeVisible({ timeout: 60_000 });
    expect(await runs()).toMatchObject([{ seed: 3 }]);
  });

  test('creates an API key, shown once, that works on /mcp until it is revoked', async ({
    page,
    playwright,
    context,
    baseURL,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: new URL(baseURL!).origin,
    });
    await page.goto('/');
    await page.getByTestId('user-menu').click();
    await page.getByTestId('user-menu-settings').click();
    await page.getByTestId('settings-nav').getByRole('link', { name: 'API keys' }).click();
    await page.getByTestId('new-api-key').click();
    await page.getByTestId('api-key-name').fill('My agent');
    await page.getByTestId('create-api-key').click();
    const secret = await page.getByTestId('api-key-value').inputValue();
    expect(secret).toMatch(/^chx_[\w-]+$/);
    await page.getByTestId('api-key-copy').click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(secret);
    await page.getByTestId('done-api-key').click();
    const row = page.getByTestId('api-key-row').filter({ hasText: 'My agent' });
    await expect(row).toContainText(secret.slice(0, 10));
    await expect(page.locator('body')).not.toContainText(secret);

    // An agent with only the key reads the guide (scope read).
    const key = { Authorization: `Bearer ${secret}` };
    const agent = await playwright.request.newContext({ baseURL, extraHTTPHeaders: key });
    expect(await (await agent.get('/api/workspaces')).json()).toHaveLength(1);
    expect((await callMcpTool(agent, 'get_guide', {}, key)).isError ?? false).toBe(false);

    await row.getByTestId('revoke-api-key').click();
    await page.getByTestId('confirm').click();
    await expect(row).toHaveCount(0);
    expect((await agent.get('/api/workspaces')).status()).toBe(401);
    const refused = await callMcpTool(agent, 'get_guide', {}, key).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(McpHttpError);
    expect((refused as McpHttpError).status).toBe(401);
    await agent.dispose();
  });
});

/** Replays a run: the player page asks for the recording's files, which the app fetches from the API. */
async function replay(page: Page, button: ReturnType<Page['getByTestId']>): Promise<void> {
  const files = page.waitForRequest(
    (r) => /\/api\/runs\/[^/]+\/files\/frames\/\d{6}\.cxf\.gz$/.test(r.url()),
    {
      timeout: 60_000,
    }
  );
  await button.click();
  const dialog = page.getByTestId('replay-dialog');
  await expect(dialog).toContainText('via MCP');
  await expect(dialog.getByTestId('player-frame')).toHaveAttribute('sandbox', 'allow-scripts');
  await files;
  await expect(
    page.frameLocator('[data-testid="replay-dialog"] iframe').getByText('counter').first()
  ).toBeVisible({
    timeout: 30_000,
  });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
}
