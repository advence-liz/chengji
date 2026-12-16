import { availableParallelism } from 'node:os';
import { defineConfig } from '@playwright/test';

export function e2eWorkerCount(parallelism = availableParallelism(), override = process.env.AI_NOTES_E2E_WORKERS) {
  const requested = override === undefined || override === '' ? NaN : Number(override);
  if (Number.isFinite(requested) && requested >= 1) return Math.floor(requested);
  return Math.min(3, Math.max(1, parallelism - 1));
}

export default defineConfig({
  testDir: './tests/e2e',
  outputDir: './test-results/web',
  timeout: 90_000,
  expect: { timeout: 20_000 },
  workers: e2eWorkerCount(),
  use: { baseURL: process.env.AI_NOTES_WEB_URL ?? 'http://127.0.0.1:4318', channel: process.env.AI_NOTES_TEST_BROWSER ?? 'chromium', screenshot: 'only-on-failure', trace: 'off' },
});
