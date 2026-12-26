import { stubGitHub } from './support/github';
import { test, expect } from './support/test';

const LINK = 'https://github.com/ada/models/blob/main/sims/birds.py';
const PAGE = '/github/ada/models/blob/main/sims/birds.py';
const CODE = `"""Birds from a file"""
import chaox as cx

BIRDS = cx.data("birds.csv").read_text().split()


def setup(sim):
    pass


def step(sim, dt):
    cx.metric("birds", len(BIRDS))
`;
const FILES = {
  'ada/models/main/sims/birds.py': CODE,
  'ada/models/main/sims/data/birds.csv': 'robin\nwren\n',
};

/** Python files on GitHub: a new simulation from a link, the latest version later, and the page that opens one. */
test.describe('GitHub', () => {
  test('a new simulation from a link, and its latest version', async ({ page, person }) => {
    const files: Record<string, string> = { ...FILES };
    await stubGitHub(page, files);
    await page.goto(`/w/${person.slug}/simulations`);
    await page.getByTestId('create-simulation').click();
    await page.getByTestId('start-github').click();
    await page.getByTestId('new-link').fill(LINK);
    await expect(page.getByTestId('github-found')).toContainText('birds.csv');
    await expect(page.getByTestId('new-name')).toHaveValue('Birds from a file');
    await page.getByTestId('create').click();

    await expect(page.getByRole('heading', { level: 1, name: 'Birds from a file' })).toBeVisible();
    await page.getByTestId('run').click();
    await expect(page.getByTestId('run-status')).toContainText('Completed', { timeout: 150_000 });

    files['ada/models/main/sims/birds.py'] = CODE.replace('"birds"', '"flock size"');
    await page.getByRole('tab', { name: 'Info' }).click();
    await expect(page.getByTestId('from-github')).toHaveAttribute('href', LINK);
    await page.getByTestId('github-latest').click();
    await expect(page.locator('.cm-content').first()).toContainText('"flock size"');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Unsaved')).toHaveCount(0);

    // Nothing is newer now.
    await page.getByTestId('github-latest').click();
    await expect(page.getByText('This is the latest version.')).toBeVisible();
  });

  test('the page of a file runs nothing until Run, and saves a copy', async ({ page, person }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stubGitHub(page, FILES);
    await page.goto(PAGE);
    await expect(page.getByText("Chaox hasn't checked its code")).toBeVisible();
    await expect(page.locator('iframe')).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    ).toBeLessThanOrEqual(0);

    await page.getByTestId('run').click();
    await expect(page.getByTestId('run-status')).toContainText('Completed', { timeout: 150_000 });

    await page.getByTestId('save-copy').click();
    await expect(page).toHaveURL(new RegExp(`/w/${person.slug}/simulations/[0-9a-f-]{36}$`));
    const id = page.url().split('/').pop();
    const saved = await (await person.api.get(`/api/simulations/${id}`)).json();
    expect(saved).toMatchObject({ gitHubUrl: LINK, isPublic: false, currentSourceCode: CODE });
    expect(saved.versions[0].dataFiles).toMatchObject([{ name: 'birds.csv' }]);
  });

  test('a visitor signs in first, and the badge is there', async ({ visitor: page }) => {
    const asked = await stubGitHub(page, FILES);
    await page.goto(PAGE);
    await expect(page.getByTestId('github-signed-out')).toContainText('ada/models');
    expect(asked).toEqual([]);

    const badge = await page.request.get('/open-in-chaox.svg');
    expect(badge.headers()['content-type']).toContain('image/svg+xml');
  });
});
