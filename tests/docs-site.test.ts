import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import { checksForModule, moduleCatalog } from '../scripts/maintain.ts';
import { verificationSteps } from '../scripts/verify.ts';

const root = process.cwd();
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
it('includes documentation in the executable maintenance and full verification catalog', () => {
  expect(moduleCatalog.some(module => module.id === 'docs')).toBe(true);
  expect(verificationSteps.find(step => step.id === 'docs-build')?.args).toEqual(['docs:build']);
  expect(verificationSteps.find(step => step.id === 'docs-browser')?.args).toEqual(['exec', 'node', 'scripts/docs-smoke.mjs']);
  expect(verificationSteps.find(step => step.id === 'unit')?.flows).toContain('documentation-site');
  expect(checksForModule('docs').map(step => step.id)).toEqual(['docs-tests', 'docs-build', 'docs-browser', 'lint']);
});
it('provides a maintained local documentation build and preview entry', () => {
  expect(pkg.scripts['docs:build']).toBe('vitepress build doc');
  expect(pkg.scripts['docs:dev']).toBe('vitepress dev doc --host 127.0.0.1');
  expect(pkg.scripts['docs:preview']).toBe('vitepress preview doc --host 127.0.0.1');
  expect(pkg.devDependencies.vitepress).toBe('1.6.4');
});

it('separates the product handbook from comprehensive technical documentation', () => {
  const required = ['doc/index.md', 'doc/guide/index.md', 'doc/technical/index.md', 'doc/.vitepress/config.mts'];
  expect(required.filter(path => !existsSync(join(root, path))), 'Every reader needs a stable documentation entry').toEqual([]);
});

it('publishes bilingual public documentation through a pinned project-prefix Pages workflow', () => {
  const configPath = join(root, 'doc/.vitepress/config.mts');
  expect(existsSync(configPath), 'Project-prefix configuration must exist').toBe(true);
  const config = readFileSync(configPath, 'utf8');
  expect(config).toContain('DOCS_BASE');
  expect(config).toContain("outDir: '../dist/docs'");
  expect(config).toContain("cacheDir: '../.data/docs-cache'");
  expect(config).toContain("provider: 'local'");
  expect(config).toContain('澄记 Chengji');
  expect(config).toContain('locales');
  expect(config).toContain('/en/');
  expect(config).not.toContain('ignoreDeadLinks: true');
  expect(config).not.toContain('noindex');
  expect(existsSync(join(root, 'doc/en/index.md')), 'English landing page must exist').toBe(true);
  expect(existsSync(join(root, 'doc/en/quick-start.md')), 'English quick start must exist').toBe(true);
  const workflowPath = join(root, '.github/workflows/pages.yml');
  expect(existsSync(workflowPath), 'Public documentation workflow must exist').toBe(true);
  const workflow = parse(readFileSync(workflowPath, 'utf8'));
  expect(workflow.permissions).toEqual({ contents: 'read', pages: 'write', 'id-token': 'write' });
  const build = workflow.jobs.build.steps as { uses?: string; run?: string; with?: Record<string, string>; env?: Record<string, string> }[];
  expect(build.some(step => step.uses?.startsWith('actions/upload-pages-artifact@') && step.with?.path === 'dist/docs')).toBe(true);
  expect(build.some(step => step.run?.includes('pnpm docs:build') && step.env?.DOCS_BASE?.includes('github.event.repository.name'))).toBe(true);
});
