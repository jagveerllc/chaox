import { test, expect } from './support/test';

// Stub the catalogue rather than publishing dozens of simulations in the test workspace.
const simulation = (index: number) => ({
  id: '00000000-0000-4000-8000-' + String(index).padStart(12, '0'),
  name: 'Model ' + index,
  isPublic: true,
  createdAtUtc: '2026-10-15T12:00:00Z',
  versionCount: 1,
  publishedVersionCount: 1,
  packages: ['numpy'],
  hasDataFiles: true,
});

test('Back, Forward and the breadcrumb reopen the same filtered gallery at page two', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const requests: URL[] = [];
  let deleted = false;
  await page.route(/\/api\/simulations\?/, (route) => {
    const url = new URL(route.request().url());
    requests.push(url);
    const first = !url.searchParams.has('cursor');
    const cards = Array.from({ length: first ? 24 : 4 }, (_, i) =>
      simulation((first ? 0 : 24) + i)
    );
    return route.fulfill({
      json: {
        items: cards.filter((c) => !deleted || c.id !== simulation(25).id),
        nextCursor: first ? 'page-two' : null,
      },
    });
  });
  await page.route('**/api/simulations/' + simulation(25).id, (route) =>
    route.fulfill({ json: { ...simulation(25), versions: [] } })
  );
  await page.goto('/simulations?q=Model&sort=updated');
  const filters = page.getByRole('button', { name: /Sort & filter/ });
  await filters.click();
  await page.getByTestId('filter-numpy').click();
  await page.getByTestId('filter-data').click();
  await expect(page).toHaveURL(/hasDataFiles=true/);
  const galleryUrl = page.url();
  await page.getByRole('button', { name: 'Load more' }).click();
  const card = page.getByRole('link', { name: 'Model 25' });
  await card.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  const offset = () => card.evaluate((el) => el.getBoundingClientRect().top);
  const top = await offset();
  await card.click();
  await expect(page.getByTestId('simulation-title')).toHaveText('Model 25');
  for (const via of ['back', 'back', 'breadcrumb'] as const) {
    requests.length = 0;
    if (via === 'back') await page.goBack();
    else await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link').click();
    await expect(page).toHaveURL(galleryUrl);
    await expect(card).toBeFocused();
    await expect.poll(async () => Math.abs((await offset()) - top)).toBeLessThan(5);
    await expect(filters).toHaveAttribute('aria-expanded', 'true');
    expect(requests.map((url) => url.searchParams.get('cursor'))).toEqual([null, 'page-two']);
    for (const url of requests) {
      expect(url.searchParams.get('q')).toBe('Model');
      expect(url.searchParams.get('packages')).toBe('numpy');
      expect(url.searchParams.get('hasDataFiles')).toBe('true');
      expect(url.searchParams.get('sort')).toBe('updated');
    }
    if (via === 'back') await page.goForward();
    else await card.click();
    await expect(page.getByTestId('simulation-title')).toHaveText('Model 25');
  }
  deleted = true;
  await page.goBack();
  await expect(page.getByTestId('gallery-card')).toHaveCount(27);
  await expect(card).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Model 26' })).toBeInViewport();
});

test('switching teams during a search clears both filters and pending text', async ({
  page,
  request,
}) => {
  const [workspace] = await (await request.get('/api/workspaces')).json();
  const team = {
    ...workspace,
    kind: 'Team',
    slug: 'gallery-lab',
    id: 'new-team',
    name: 'Gallery lab',
  };
  await page.route('**/api/workspaces', (route) => route.fulfill({ json: [workspace, team] }));
  const teamRequests: string[] = [];
  await page.route(/\/api\/workspaces\/[^/]+\/simulations(\?|$)/, (route) => {
    if (route.request().url().includes('/gallery-lab/')) teamRequests.push(route.request().url());
    return route.fulfill({ json: { items: [simulation(1)], nextCursor: null } });
  });
  await page.goto('/w/' + workspace.slug + '/simulations?sort=forks&hasDataFiles=true');
  const search = page.getByTestId('gallery-search');
  await search.fill('first team');
  await page.getByTestId('workspace-switcher').click();
  await page.getByTestId('switch-gallery-lab').click();
  await expect(page).toHaveURL(/\/w\/gallery-lab\/simulations$/);
  await expect(search).toHaveValue('');
  await expect(page.getByTestId('gallery-sort')).toHaveValue('newest');
  await expect(page.getByTestId('filter-data')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('simulation-card')).toHaveCount(1);
  expect(teamRequests.map((url) => new URL(url).search)).toEqual(['?limit=24']);
  await page.goBack();
  await expect(page.getByTestId('gallery-sort')).toHaveValue('forks');
  await expect(page.getByTestId('filter-data')).toHaveAttribute('aria-pressed', 'true');
});

test('a public simulation warns that a sweep is private and offers manual copy on a phone', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const { id } = simulation(1);
  const sweepId = '10000000-0000-4000-8000-000000000001';
  const version = { id: 'version1', versionNumber: 1, isLocked: true, isPublished: true };
  await page.route('**/api/simulations/' + id, (route) =>
    route.fulfill({
      json: {
        ...simulation(1),
        versions: [version],
        role: 'Viewer',
        canEdit: false,
      },
    })
  );
  await page.route('**/api/simulations/' + id + '/versions/version1', (route) =>
    route.fulfill({ json: { ...version, sourceCode: '# model' } })
  );
  await page.route('**/api/simulations/' + id + '/runs*', (route) =>
    route.fulfill({ json: { items: [], nextCursor: null } })
  );
  await page.route('**/api/sweeps/' + sweepId, (route) =>
    route.fulfill({
      json: {
        id: sweepId,
        simulationId: id,
        status: 'queued',
        total: 2,
        done: 0,
        failed: 0,
        createdAtUtc: '2026-10-15T12:00:00Z',
        spec: { axes: { n: [1, 2] }, seeds: 1, mode: 'grid', kind: 'quick', metrics: [] },
      },
    })
  );
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  });
  const url = `/simulations/${id}?sweep=${sweepId}`;
  await page.goto(url);
  const dialog = page.getByTestId('sweep-dialog');
  await expect(dialog.getByTestId('sweep-audience')).toHaveText('Workspace only');
  await dialog.getByRole('button', { name: 'Copy sweep link' }).click();
  const fallback = dialog.getByTestId('manual-copy');
  await expect(fallback).toHaveValue(new URL(page.url()).origin + url);
  await fallback.click();
  expect(
    await fallback.evaluate(
      (el: HTMLInputElement) => el.selectionEnd === el.value.length && el.selectionStart === 0
    )
  ).toBe(true);
  await expect(fallback).toBeInViewport({ ratio: 1 });
  await dialog.getByTestId('close-dialog').click();
  await page.getByRole('button', { name: 'Copy public simulation link' }).click();
  await expect(page.getByTestId('manual-copy')).toHaveValue(
    new URL(page.url()).origin + '/simulations/' + id + '?version=1'
  );
});
