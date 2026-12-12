import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  outputDir: './test-results/web',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  workers: 1,
  use: { baseURL: process.env.AI_NOTES_WEB_URL ?? 'http://127.0.0.1:4318', channel: process.env.AI_NOTES_TEST_BROWSER ?? 'chromium', screenshot: 'only-on-failure', trace: 'off' },
});
