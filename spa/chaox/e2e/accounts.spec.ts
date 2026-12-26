import type { APIRequestContext } from '@playwright/test';
import { COUNTER_SIMULATION, SLOW_SIMULATION } from './support/env';
import { test, expect, signInOnPage, type Accounts } from './support/test';

/**
 * What Accounts decides: a person's workspaces and roles, what each plan includes, and usage, which the server
 * reserves before the work and commits after it (docs/workspaces.md).
 */

const TURN = { messages: [{ role: 'user', content: 'A random walk' }], context: { code: '' } };

/** The query parameters of a link to the account center. */
function query(href: string | null): Record<string, string> {
  return Object.fromEntries(new URL(href!).searchParams);
}

function newTeam(accounts: Accounts, name: string, owner: string, members = {}) {
  const slug = `${name.toLowerCase().replaceAll(' ', '-')}-${Date.now().toString(36)}`;
  return accounts.call<{ id: string; slug: string }>('POST', '/teams', {
    name,
    slug,
    owner,
    members,
  });
}

test.describe('Accounts', () => {
  test.describe('workspaces', () => {
    // The tests sign in once the person's Teams are there.
    test.use({ signedIn: false });

    test('the switcher, the plan and its limits are the ones Accounts gives', async ({
      page,
      person,
      accounts,
    }) => {
      const team = await newTeam(accounts, 'Acme Labs', person.username);
      const other = await newTeam(accounts, 'Paper Club', person.username);
      await accounts.call('PATCH', `/workspaces/${other.id}`, { included: false });
      await accounts.call('PATCH', `/workspaces/${person.workspaceId}`, {
        limits: {
          simulations: 1,
          concurrent_cloud_runs: 1,
          max_run_minutes: 5,
          run_retention_days: 30,
          max_sweep_runs: 10,
          storage_mb: 100,
        },
      });

      await page.goto(`/w/${person.slug}/simulations`);
      await signInOnPage(page, person.username);
      await page.getByTestId('workspace-switcher').click();
      for (const slug of [person.slug, team.slug, other.slug])
        await expect(page.getByTestId(`switch-${slug}`)).toBeVisible();
      const createTeam = await page.getByTestId('create-team').getAttribute('href');
      expect(query(createTeam)).toMatchObject({ product: 'chaox', workspace: person.workspaceId });
      expect(query(createTeam)['return']).toBeTruthy();
      await page.keyboard.press('Escape');

      // One simulation fills the Personal workspace.
      const create = page.getByTestId('create-simulation');
      await expect(create).toBeEnabled();
      const api = await accounts.signIn(person.username);
      const simulations = `/api/workspaces/${person.slug}/simulations`;
      const simulation = { name: 'Counter', sourceCode: COUNTER_SIMULATION, isPublic: false };
      expect((await api.post(simulations, { data: simulation })).ok()).toBeTruthy();
      await page.reload();
      await expect(create).toBeDisabled();
      const plans = await page.getByTestId('plan-full').getByRole('link').getAttribute('href');
      expect(query(plans)).toMatchObject({ workspace: person.workspaceId });
      const refused = await api.post(simulations, { data: simulation });
      expect(refused.status()).toBe(402);
      expect(await refused.json()).toMatchObject({ type: 'limit-reached', limit: 'simulations' });

      // A plan without Chaox.
      await page.goto(`/w/${other.slug}`);
      await expect(page.getByTestId('not-included')).toContainText("doesn't include Chaox");
      const notIncluded = await api.get(`/api/workspaces/${other.slug}/simulations`);
      expect(notIncluded.status()).toBe(403);
      expect(await notIncluded.json()).toMatchObject({ type: 'product-not-included' });
    });

    test('a new role, and leaving a Team, arrive with the next token', async ({
      page,
      person,
      accounts,
    }) => {
      const owner = await accounts.newPerson();
      const team = await newTeam(accounts, 'Acme Labs', owner.username, {
        [person.username]: 'member',
      });
      const simulations = `/api/workspaces/${team.slug}/simulations`;
      const simulation = { name: 'Shared', sourceCode: COUNTER_SIMULATION, isPublic: false };
      const member = await accounts.signIn(person.username);
      expect((await member.post(simulations, { data: simulation })).ok()).toBeTruthy();

      const membership = `/workspaces/${team.id}/members/${person.username}`;
      await accounts.call('PUT', membership, { role: 'viewer' });
      await page.goto(`/w/${team.slug}/simulations`);
      await signInOnPage(page, person.username);
      await expect(page.getByTestId('simulation-card')).toHaveCount(1);
      await expect(page.getByTestId('viewer-note')).toBeVisible();
      await expect(page.getByTestId('create-simulation')).toHaveCount(0);
      const viewer = await accounts.signIn(person.username);
      expect((await viewer.post(simulations, { data: simulation })).status()).toBe(403);
      const turns = `/api/workspaces/${team.slug}/ai/turns`;
      expect((await viewer.post(turns, { data: TURN })).status()).toBe(403);

      await accounts.call('DELETE', membership);
      const former = await accounts.signIn(person.username);
      expect((await former.get(simulations)).status()).toBe(404);
      const left = (await (await former.get('/api/workspaces')).json()) as { slug: string }[];
      expect(left.map((w) => w.slug)).toEqual([person.slug]);
    });
  });

  test('an AI turn is charged what the model used, and refused when nothing is left', async ({
    person,
    request,
    accounts,
  }) => {
    const turns = `/api/workspaces/${person.slug}/ai/turns`;
    const turn = await request.post(turns, { data: TURN, timeout: 90_000 });
    expect(turn.status()).toBe(200);
    expect(await turn.text()).toContain('event: done');
    const tokens = async () =>
      (await accounts.usage(person.workspaceId)).filter((u) => u.meter === 'ai_tokens');
    await expect
      .poll(async () => (await tokens()).every((u) => u.state === 'committed'))
      .toBe(true);
    const [first] = await tokens();
    expect(first).toMatchObject({
      sub: person.sub,
      key: expect.stringMatching(/^ai-turn:[0-9a-f]+:1$/),
    });
    expect(first!.used).toBeGreaterThan(0);
    expect(first!.used).toBeLessThanOrEqual(first!.quantity);

    await accounts.call('PATCH', `/workspaces/${person.workspaceId}`, { usage: 10 });
    const refused = await request.post(turns, { data: TURN });
    expect(refused.status()).toBe(402);
    expect(await refused.json()).toMatchObject({
      type: 'usage-limit',
      links: { usage: expect.any(String), upgrade: expect.any(String) },
    });
  });

  test('a server run reserves its limit and is charged its CPU time, also when it is cancelled', async ({
    person,
    request,
    accounts,
  }) => {
    const cpuSeconds = async (runId: string) =>
      (await accounts.usage(person.workspaceId)).find((u) => u.key === `cloud-run:${runId}`);

    const counter = await person.createSimulation({ sourceCode: COUNTER_SIMULATION });
    const tooLong = await startRun(request, counter, { timeLimitSeconds: 15 * 60 });
    expect(tooLong.status()).toBe(402);
    expect(await tooLong.json()).toMatchObject({ type: 'limit-reached', limit: 'max_run_minutes' });

    const short = await startRun(request, counter, { timeLimitSeconds: 120, cpuMillicores: 2000 });
    expect(short.status(), await short.text()).toBe(202);
    const { id: shortId } = (await short.json()) as { id: string };
    expect(await cpuSeconds(shortId)).toMatchObject({ meter: 'cloud_cpu_seconds', quantity: 240 });
    await expect
      .poll(async () => (await cpuSeconds(shortId))!.state, { timeout: 120_000 })
      .toBe('committed');
    const { used } = (await cpuSeconds(shortId))!;
    expect(used).toBeGreaterThanOrEqual(1);
    expect(used).toBeLessThanOrEqual(240);

    const slow = await person.createSimulation({ sourceCode: SLOW_SIMULATION });
    const long = (await (await startRun(request, slow, { timeLimitSeconds: 240 })).json()) as {
      id: string;
    };
    await expect
      .poll(async () => (await (await request.get(`/api/runs/${long.id}`)).json()).status, {
        timeout: 60_000,
      })
      .toBe('running');
    const canceled = await request.post(`/api/runs/${long.id}/cancel`);
    expect(await canceled.json()).toMatchObject({ status: 'canceled' });
    await expect
      .poll(async () => (await cpuSeconds(long.id))!.state, { timeout: 90_000 })
      .toBe('committed');
    expect((await cpuSeconds(long.id))!.used).toBeGreaterThanOrEqual(1);
  });
});

function startRun(request: APIRequestContext, simulationId: string, options: object) {
  return request.post(`/api/simulations/${simulationId}/runs`, {
    data: { kind: 'batch', ...options },
  });
}
