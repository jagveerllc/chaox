import { collectCspViolations } from './support/env';
import { test, expect } from './support/test';

test.describe('App shell', () => {
  test('opens the personal workspace, without CSP violations', async ({
    page,
    person,
    baseURL,
  }) => {
    const violations = collectCspViolations(page);
    await page.goto('/');
    await page.waitForURL(`${baseURL}/w/${person.slug}/simulations`);
    await expect(page).toHaveTitle(/Chaox/i);
    await expect(page.locator('nav').first()).toBeVisible();
    expect(violations).toEqual([]);
  });

  test('has no marketing, docs or legal pages of its own', async ({ page, baseURL }) => {
    for (const path of ['/about', '/docs', '/docs/getting-started', '/privacy', '/terms']) {
      await page.goto(path);
      await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
      expect(page.url()).toBe(`${baseURL}${path}`);
    }
  });
});
