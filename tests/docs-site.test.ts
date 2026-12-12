import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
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

it('keeps documentation deployable under a project prefix without enabling public publishing', () => {
  const configPath = join(root, 'doc/.vitepress/config.mts');
  expect(existsSync(configPath), 'Project-prefix configuration must exist').toBe(true);
  const config = readFileSync(configPath, 'utf8');
  expect(config).toContain('DOCS_BASE');
  expect(config).toContain("outDir: '../dist/docs'");
  expect(config).toContain("cacheDir: '../.data/docs-cache'");
  expect(config).toContain("provider: 'local'");
  expect(config).not.toContain('ignoreDeadLinks: true');
  expect(existsSync(join(root, '.github/workflows/pages.yml')), 'Public deployment requires a separate decision').toBe(false);
});
