import { collectCspViolations } from './support/env';
import { test, expect, signInOnPage } from './support/test';

/** Signing in with OpenID Connect (code and PKCE) and out again, and what stays open to visitors. */
test.describe('sign-in', () => {
  test.use({ signedIn: false });

  test('signs in, comes back to the page asked for, calls the API and signs out', async ({
    page,
    person,
    baseURL,
  }) => {
    const violations = collectCspViolations(page);
    await page.goto('/settings/api-keys');
    await page.waitForURL(`${baseURL}/signin?returnUrl=%2Fsettings%2Fapi-keys`);
    await expect(page.getByRole('heading', { name: 'Sign in to Chaox' })).toBeVisible();
    await signInOnPage(page, person.username);
    await page.waitForURL(`${baseURL}/settings/api-keys`);
    await expect(page.getByRole('heading', { level: 1, name: 'API keys' })).toBeVisible();
    // The list comes from the API, which needs the token.
    await expect(page.getByTestId('new-api-key')).toBeEnabled();

    await page.getByTestId('user-menu').click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await page.waitForURL(`${baseURL}/simulations`);
    await expect(page.getByRole('button', { name: 'Sign in', exact: true }).first()).toBeVisible();
    expect(violations).toEqual([]);
  });

  test('visitors start with the public simulations, without signing in', async ({
    page,
    baseURL,
  }) => {
    await page.goto('/');
    await expect(page).toHaveURL(`${baseURL}/simulations`);
    await expect(page.getByRole('button', { name: 'Sign in', exact: true }).first()).toBeVisible();
  });
});
