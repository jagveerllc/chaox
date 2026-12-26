import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: 'test/e2e',
  testMatch: '*.spec.ts',
  timeout: 60_000,
  fullyParallel: true,
  forbidOnly: !!process.env['CI'],
  retries: process.env['CI'] ? 1 : 0,
  reporter: process.env['CI'] ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: { ...devices['Desktop Chrome'], headless: true, trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', testIgnore: /perf\.spec\.ts/ },
    // Timing runs alone, after everything else.
    { name: 'perf', testMatch: /perf\.spec\.ts/, dependencies: ['chromium'] },
  ],
});
