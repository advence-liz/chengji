import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

export function unitWorkerCount(parallelism = availableParallelism(), override = process.env.AI_NOTES_UNIT_WORKERS) {
  const requested = override === undefined || override === '' ? NaN : Number(override);
  if (Number.isFinite(requested) && requested >= 1) return Math.floor(requested);
  return Math.min(4, Math.max(1, parallelism - 1));
}

export default defineConfig({ test: { include: ['packages/**/*.test.ts', 'apps/**/*.test.ts', 'tests/**/*.test.ts'], exclude: ['**/node_modules/**', 'tests/e2e/**', 'apps/mobile/**'], testTimeout: 20000, hookTimeout: 30000, fileParallelism: true, maxWorkers: unitWorkerCount() } });
