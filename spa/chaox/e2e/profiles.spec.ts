import { COUNTER_SIMULATION } from './support/env';
import { type Accounts, type Person, expect, signInOnPage, test } from './support/test';

/**
 * Handles and profiles (docs/workspaces.md): people have them in Accounts, for every app. Who made a simulation leads to
 * their page, where others follow, block and report them. A report goes to the moderators in Accounts, and what they hide
 * is there only for its workspace.
 */
test.describe('profiles', () => {
  async function publicSimulation(maker: Person, name: string): Promise<string> {
    const id = await maker.createSimulation({
      name,
      sourceCode: COUNTER_SIMULATION,
      isPublic: true,
    });
    const published = await maker.api.post(`/api/simulations/${id}/versions`);
    expect(published.ok(), await published.text()).toBeTruthy();
    return id;
  }

  /** What a moderator decides in Accounts. The server asks every few seconds. */
  const decide = (accounts: Accounts, id: string, hidden: boolean) =>
    accounts.call('POST', '/decisions', { kind: 'simulation', itemId: id, hidden });

  test('someone follows a maker from their page, and blocks them', async ({
    page,
    accounts,
    person,
  }) => {
    const maker = await accounts.newPerson();
    const name = `Drift ${maker.slug}`;
    const id = await publicSimulation(maker, name);

    await page.goto(`/simulations/${id}`);
    await page.getByTestId('simulation-byline').getByRole('link').click();
    await expect(page).toHaveURL(`/u/${maker.slug}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(`@${maker.slug}`);
    const card = page.getByTestId('maker-card');
    await expect(card.getByRole('link', { name })).toHaveAttribute('href', `/simulations/${id}`);

    await page.getByRole('button', { name: 'Follow', exact: true }).click();
    await expect(page.getByRole('button', { name: '1 follower' })).toBeVisible();
    await page.goto('/simulations');
    await page.getByTestId('filter-following').click();
    await expect(page).toHaveURL('/simulations?following=true');
    await expect(page.getByTestId('gallery-card')).toHaveCount(1);
    await page.getByTestId('card-author').getByRole('link').click();

    await page.getByRole('button', { name: 'Block', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Block' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(`You blocked @${maker.slug}`);
    expect((await person.api.get(`/api/simulations/${id}`)).status()).toBe(404);
    await page.goto(`/simulations/${id}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Simulation not found');
  });

  test('what a moderator hides is there only for its workspace', async ({
    page,
    accounts,
    person,
    visitor,
  }) => {
    const maker = await accounts.newPerson();
    const id = await publicSimulation(maker, `Hidden ${maker.slug}`);

    await page.goto(`/simulations/${id}`);
    await page.getByRole('tab', { name: 'Info' }).filter({ visible: true }).click();
    await page.getByTestId('report').click();
    const dialog = page.getByRole('dialog', { name: 'Report this simulation' });
    await dialog.getByLabel('Spam or a scam').check();
    await dialog.getByRole('button', { name: 'Send report' }).click();
    await expect(page.getByText('Thanks. A moderator will look at it.')).toBeVisible();
    const reports = await accounts.call<{ reporter: string; item: { id: string; text: string } }[]>(
      'GET',
      '/reports'
    );
    const [report] = reports.filter((r) => r.item.id === id);
    expect(report?.reporter).toBe(person.sub);
    expect(report?.item.text).toContain('cx.metric("counter", sim.count)');

    await decide(accounts, id, true);
    await expect
      .poll(async () => (await visitor.request.get(`/api/simulations/${id}`)).status(), {
        timeout: 60_000,
      })
      .toBe(404);
    // The maker's own browser: the page still opens, and says why nobody else can.
    await visitor.goto(`/w/${maker.slug}/simulations/${id}`);
    await signInOnPage(visitor, maker.username);
    await expect(visitor.getByTestId('hidden-notice')).toContainText('Hidden by a moderator');
    await visitor.goto(`/w/${maker.slug}/simulations`);
    await expect(visitor.getByTestId('simulation-card')).toContainText('Hidden by a moderator');

    await decide(accounts, id, false);
    await expect
      .poll(async () => (await person.api.get(`/api/simulations/${id}`)).status(), {
        timeout: 60_000,
      })
      .toBe(200);
  });

  test('publishing for everyone waits for a handle', async ({ accounts }) => {
    const username = `nameless-${Date.now().toString(36)}`;
    const made = await accounts.call<{ workspaces: { slug: string }[] }>('POST', '/people', {
      username,
      handle: null,
    });
    const api = await accounts.signIn(username);
    const { slug } = made.workspaces[0]!;
    const created = await api.post(`/api/workspaces/${slug}/simulations`, {
      data: { name: 'Nameless', sourceCode: COUNTER_SIMULATION, isPublic: true },
    });
    expect(created.ok(), await created.text()).toBeTruthy();
    const { id } = (await created.json()) as { id: string };

    const early = await api.post(`/api/simulations/${id}/versions`);
    expect(early.status()).toBe(409);
    const problem = (await early.json()) as { type: string; links: { welcome: string } };
    expect(problem.type).toContain('handle-needed');
    expect(problem.links.welcome).toContain('/welcome');
  });
});
