import { describe, expect, it } from 'vitest';
import vitestConfig, { unitWorkerCount } from '../vitest.config.ts';

describe('parallel unit test isolation', () => {
  it('runs independent unit test files concurrently with a bounded worker count', () => {
    expect(vitestConfig.test?.fileParallelism).toBe(true);
    expect(unitWorkerCount(8)).toBeGreaterThan(1);
    expect(unitWorkerCount(8)).toBeLessThanOrEqual(4);
    expect(unitWorkerCount(1)).toBe(1);
    expect(unitWorkerCount(8, '2')).toBe(2);
    expect(vitestConfig.test?.maxWorkers).toBe(unitWorkerCount());
  });
});
