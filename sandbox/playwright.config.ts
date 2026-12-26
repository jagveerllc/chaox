import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.SANDBOX_TEST_PORT ?? 17715);

// Chromium only (bundled, headless). The server serves dist/, so run `npm run vendor && npm run build` first.
export default defineConfig({
  testDir: 'test',
  testMatch: '*.spec.ts',
  timeout: 90_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    ...devices['Desktop Chrome'],
    headless: true,
  },
  webServer: {
    command: 'node test/server.mjs',
    url: `http://127.0.0.1:${port}/host/index.html`,
    reuseExistingServer: !process.env.CI,
    env: { SANDBOX_TEST_PORT: String(port) },
  },
});
