import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { include: ['packages/**/*.test.ts', 'apps/**/*.test.ts', 'tests/**/*.test.ts'], exclude: ['**/node_modules/**', 'tests/e2e/**', 'apps/mobile/**'], testTimeout: 20000, hookTimeout: 30000, fileParallelism: false } });
