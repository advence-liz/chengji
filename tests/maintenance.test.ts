import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';
import type { VerificationStep } from '../scripts/verify.ts';

const entrypoint = resolve('scripts/maintain.ts');
const missing = {
  moduleCatalog: [] as { id: string; sources: string[]; check: string; launch: string[]; build: string[]; operations: string[]; requirements: string[] }[],
  checksForModule: (_module: string): VerificationStep[] => [],
  runModuleChecks: async (_module: string, _execute: (step: VerificationStep, env: NodeJS.ProcessEnv) => Promise<number>, _parent: NodeJS.ProcessEnv = {}) => ({ passed: true, steps: [] as { id: string; status: string; exitCode?: number }[] }),
};
const maintenance: typeof missing = existsSync(entrypoint) ? await import(entrypoint) : missing;

describe('module maintenance contract', () => {
  it('excludes downloaded acceptance artifacts from lint without excluding application or acceptance source', async () => {
    const eslint = new ESLint();
    expect(await eslint.isPathIgnored('test-results/downloaded/assets/index-synthetic.js')).toBe(true);
    expect(await eslint.isPathIgnored('apps/web/src/App.tsx')).toBe(false);
    expect(await eslint.isPathIgnored('apps/desktop/src/standalone.smoke.ts')).toBe(false);
  });
  it('maps every module to real sources, explicit checks, startup/build and operational boundaries', () => {
    expect(maintenance.moduleCatalog.map(module => module.id)).toEqual(['docs', 'core', 'api', 'agent', 'web', 'cli', 'desktop', 'mobile', 'operations']);
    for (const module of maintenance.moduleCatalog) {
      expect(module.check).toBe(`pnpm maintain check ${module.id}`);
      expect(module.sources.length).toBeGreaterThan(0);
      expect(module.sources.every(source => existsSync(resolve(source)))).toBe(true);
      expect(module.requirements.length).toBeGreaterThan(0);
      expect(module.launch.length + module.build.length + module.operations.length).toBeGreaterThan(0);
      const steps = maintenance.checksForModule(module.id);
      expect(steps.length).toBeGreaterThan(0);
      expect(steps.some(step => step.args.includes('--paid'))).toBe(false);
    }
  });

  it('includes local runtime business contracts in desktop checks and distinguishes independent and remote entrypoints', () => {
    expect(maintenance.checksForModule('desktop')[0].args).toEqual(expect.arrayContaining(['tests/api/desktop-local.test.ts', 'tests/api/runtime-parity.test.ts', 'tests/api/conversation-cancel.test.ts', 'tests/desktop-stream-ipc.test.ts']));
    const desktop = maintenance.moduleCatalog.find(module => module.id === 'desktop')!;
    expect(desktop.requirements.join(' ')).toContain('apps/desktop/src/standalone.smoke.ts');
    expect(desktop.requirements.join(' ')).toContain('without remote API, Docker or login');
    expect(desktop.requirements.join(' ')).toContain('Optional remote-service mode');
  });

  it('exposes reproducible setup, context, migration and artifact checks in the operations catalog', () => {
    const operations = maintenance.moduleCatalog.find(module => module.id === 'operations')!;
    expect(operations.operations).toEqual(expect.arrayContaining(['pnpm bootstrap', 'pnpm run doctor', 'pnpm test:context', 'pnpm desktop:data --help']));
    expect(maintenance.checksForModule('operations')[0].args).toEqual(expect.arrayContaining(['tests/setup.test.ts', 'tests/portability.test.ts']));
    expect(maintenance.moduleCatalog.find(module => module.id === 'desktop')?.operations).toContain('pnpm desktop:data --help');
  });

  it('uses the existing isolated full verifier for all rather than recursively enumerating modules', () => {
    expect(maintenance.checksForModule('all').map(step => step.args)).toEqual([['verify']]);
  });

  it('rejects unknown module names instead of accepting arbitrary commands', async () => {
    expect(() => maintenance.checksForModule('web; touch /tmp/not-authorized')).toThrow('Unknown module');
    await expect(maintenance.runModuleChecks('unknown', async () => 0)).rejects.toThrow('Unknown module');
  });

  it('runs module checks serially with paid, production and OAuth credentials removed', async () => {
    const parent = { PATH: '/bin', DEEPSEEK_API_KEY: 'synthetic-private', AI_NOTES_ENABLE_MODEL: '1', AI_NOTES_DATABASE_URL: 'postgres://production.example.test/private', AI_NOTES_GITHUB_CLIENT_SECRET: 'synthetic-oauth' };
    const actual: string[] = [];
    let running = false;
    const result = await maintenance.runModuleChecks('agent', async (step, env) => {
      expect(running).toBe(false); running = true;
      expect(env.AI_NOTES_ENABLE_MODEL).toBe('0');
      expect(env.DEEPSEEK_API_KEY).toBeUndefined();
      expect(env.AI_NOTES_DATABASE_URL).toBeUndefined();
      expect(env.AI_NOTES_GITHUB_CLIENT_SECRET).toBeUndefined();
      expect(env.LANGSMITH_TRACING).toBe('false');
      await Promise.resolve(); actual.push(step.id); running = false; return 0;
    }, parent);
    expect(actual).toEqual(maintenance.checksForModule('agent').map(step => step.id));
    expect(actual.length).toBeGreaterThan(0);
    expect(result.passed).toBe(true);
    expect(result.steps.every(step => step.status === 'passed')).toBe(true);
    expect(parent.DEEPSEEK_API_KEY).toBe('synthetic-private');
  });

  it('stops at a failed command and marks later module checks skipped', async () => {
    const actual: string[] = [];
    const result = await maintenance.runModuleChecks('desktop', async step => { actual.push(step.id); return 9; });
    expect(result.passed).toBe(false);
    expect(actual).toHaveLength(1);
    expect(result.steps[0]).toMatchObject({ status: 'failed', exitCode: 9 });
    expect(result.steps.slice(1).length).toBeGreaterThan(0);
    expect(result.steps.slice(1).every(step => step.status === 'skipped')).toBe(true);
  });

  it('reuses the existing mobile and browser gates, including their build prerequisites', () => {
    expect(maintenance.checksForModule('mobile').map(step => step.id)).toEqual(['mobile', 'native-driver', 'mobile-types', 'mobile-lint']);
    const web = maintenance.checksForModule('web').map(step => step.id);
    expect(web.indexOf('web-build')).toBeGreaterThanOrEqual(0);
    expect(web.indexOf('web-browser')).toBeGreaterThan(web.indexOf('web-build'));
    expect(maintenance.checksForModule('operations')[0].args).toEqual(expect.arrayContaining(['tests/backup.test.ts', 'tests/deployment.test.ts', 'tests/local-launcher.test.ts', 'tests/dev-launcher.test.ts', 'tests/packaging-workflow.test.ts', 'tests/maintenance.test.ts']));
  });
});
