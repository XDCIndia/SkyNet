import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright config — Sprint 7 Day 2 (a11y-axe job, #149)
 * Only Chromium needed for axe accessibility scans.
 */
export default defineConfig({
  testDir: './tests',
  timeout: 30_000,
  retries: process.env.CI ? 1 : 0,
  workers: 1, // axe scans are sequential by design
  reporter: [['list'], ['github']],

  use: {
    baseURL: process.env.BASE_URL || 'http://localhost:3005',
    trace: 'on-first-retry',
  },

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
