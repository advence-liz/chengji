import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import browserConfig, { e2eWorkerCount } from '../playwright.config.ts';

const root = resolve(import.meta.dirname, '..');
const e2eDirectory = resolve(root, 'tests/e2e');

describe('parallel Playwright isolation', () => {
  it('assigns each browser spec its own hard-coded local API port', () => {
    const owners = new Map<string, string>();
    const collisions: string[] = [];
    for (const name of readdirSync(e2eDirectory).filter(file => file.endsWith('.spec.ts')).sort()) {
      const source = readFileSync(resolve(e2eDirectory, name), 'utf8');
      const ports = new Set([...source.matchAll(/baseURL\s*=\s*['"`]http:\/\/127\.0\.0\.1:(\d+)/g)].map(match => match[1]));
      for (const port of ports) {
        const owner = owners.get(port);
        if (owner && owner !== name) collisions.push(`${port}: ${owner} / ${name}`);
        else owners.set(port, name);
      }
    }
    expect(collisions).toEqual([]);
  });

  it('parallelizes independent spec files with a bounded worker count', () => {
    expect(e2eWorkerCount(8)).toBeGreaterThan(1);
    expect(e2eWorkerCount(8)).toBeLessThanOrEqual(3);
    expect(e2eWorkerCount(1)).toBe(1);
    expect(e2eWorkerCount(8, '2')).toBe(2);
    expect(browserConfig.workers).toBe(e2eWorkerCount());
  });
});
