import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright end-to-end tests for Chaox. They drive the real app and API next to the stand-in for Accounts:
 * test/e2e/README.md starts that stack.
 *
 * Environment:
 *   E2E_BASE_URL        App to test, e.g. http://localhost:8080 (docker compose).
 *                       When unset, `ng serve` is started on port 4200 and
 *                       proxies /api to http://localhost:5080.
 *   E2E_BROWSER_CHANNEL Use an installed browser instead of Playwright's,
 *                       e.g. `chrome`.
 *
 * @see https://playwright.dev/docs/test-configuration
 */
const baseURL = process.env['E2E_BASE_URL'] || 'http://localhost:4200';
const channel = process.env['E2E_BROWSER_CHANNEL'] || undefined;
const ci = !!process.env['CI'];

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: ci,
  // Runs load Python first and check on a server, which takes minutes on a busy machine. What a test waits for has its own
  // limit, so one that fails still fails soon.
  timeout: 5 * 60_000,
  retries: ci ? 2 : 0,
  workers: ci ? 1 : undefined,
  reporter: [['list'], ['html', { outputFolder: 'playwright-report', open: 'never' }]],
  use: {
    baseURL,
    actionTimeout: 30_000,
    navigationTimeout: 30_000,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], channel },
    },
  ],
  webServer: process.env['E2E_BASE_URL']
    ? undefined
    : {
        command: 'npm run start -- --port 4200',
        url: baseURL,
        reuseExistingServer: !ci,
        timeout: 120 * 1000,
      },
});
