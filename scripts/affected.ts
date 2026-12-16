import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verificationEnvironment } from './verify.ts';

const defaultRoot = fileURLToPath(new URL('..', import.meta.url));
const specPath = (name: string) => `tests/e2e/${name}.spec.ts`;
const conversationSpecs = [
  'agent', 'background-tasks', 'chat-workers', 'conversation-controls', 'conversations',
  'markdown-chat', 'memory', 'schedule-verification', 'streaming-chat', 'workspace-agent',
].map(specPath);

export type AffectedPlan = {
  changed: string[];
  unitFiles: string[];
  relatedSources: string[];
  e2eSpecs: string[];
  notes: string[];
};
export type AffectedOptions = { base: string; dryRun: boolean; unitOnly: boolean; e2eOnly: boolean; checks: boolean };

type E2eRule = { pattern: RegExp; specs: string[] | 'all' };
const webRules: E2eRule[] = [
  { pattern: /^apps\/web\/src\/(assistant\.tsx|conversation-send\.[^/]+|agent-[^/]+|stream-reply\.[^/]+|worker-[^/]+|schedule-verification\.[^/]+|markdown\.[^/]+|personal-memories\.[^/]+|personal-skills\.[^/]+|background-tasks\.[^/]+|runtime-management\.[^/]+|memory-confirmation\.css)$/, specs: conversationSpecs },
  { pattern: /^apps\/web\/src\/(editor\.[^/]+|save-queue\.[^/]+|selection-editing\.[^/]+|selection-editor\.tsx|document-diff\.[^/]+)$/, specs: ['workbench', 'selection-editing', 'file-organization', 'conversations', 'library'].map(specPath) },
  { pattern: /^apps\/web\/src\/(library\.[^/]+|library-[^/]+|visual-preview\.tsx)$/, specs: ['library', 'library-versions', 'workspace-agent', 'workbench', 'file-organization', 'selection-editing'].map(specPath) },
  { pattern: /^apps\/web\/src\/(file-navigation\.[^/]+|note-switcher\.[^/]+)$/, specs: ['workbench', 'file-organization', 'conversations', 'library'].map(specPath) },
  { pattern: /^apps\/web\/src\/triage\.(tsx|css)$/, specs: ['triage', 'workspace-agent'].map(specPath) },
  { pattern: /^apps\/web\/src\/(App\.tsx|main\.tsx|styles\.css)$/, specs: 'all' },
];
const apiRules: E2eRule[] = [
  { pattern: /^apps\/api\/src\/transcription(?:\.ts|-worker\.mjs)?$/, specs: [specPath('workbench')] },
  { pattern: /^apps\/api\/src\/(file-organization|note-routes)\.ts$/, specs: ['file-organization', 'workbench', 'conversations'].map(specPath) },
  { pattern: /^apps\/api\/src\/(library[^/]*|document-extraction[^/]*|semantic[^/]*)$/, specs: ['library', 'library-versions', 'workspace-agent'].map(specPath) },
  { pattern: /^apps\/api\/src\/triage-routes\.ts$/, specs: ['triage', 'workspace-agent'].map(specPath) },
  { pattern: /^apps\/api\/src\/(workspace-[^/]+|selection-proposals\.ts|skill-packages\.ts|runtime-management\.ts|generated-files\.[^/]+|proposal-runtime-config\.ts|materials\.ts)$/, specs: ['workspace-agent', 'conversations', 'conversation-controls', 'selection-editing'].map(specPath) },
  { pattern: /^apps\/api\/src\/(agent-[^/]+|conversation-[^/]+|background-[^/]+|durable-conversation\.ts|task-recovery\.ts|auth-policy\.ts)$/, specs: conversationSpecs },
  { pattern: /^apps\/api\/src\/(app\.ts|auth\.ts|auth-policy\.ts|database-config\.ts|store\.ts|static-web\.ts|main\.ts|migrate\.ts)$/, specs: 'all' },
];
const packageRules: E2eRule[] = [
  { pattern: /^packages\/agent\//, specs: conversationSpecs },
  { pattern: /^packages\/local-files\//, specs: ['workbench', 'file-organization', 'workspace-agent'].map(specPath) },
  { pattern: /^packages\/core\//, specs: 'all' },
];
const e2eRules = [...webRules, ...apiRules, ...packageRules];
const unitRules: { pattern: RegExp; files: string[] }[] = [
  { pattern: /^playwright\.config\.ts$/, files: ['tests/e2e-parallel.test.ts', 'tests/portability.test.ts'] },
  { pattern: /^vitest\.config\.ts$/, files: ['tests/unit-parallel.test.ts'] },
  { pattern: /^(package\.json|pnpm-lock\.yaml|tsconfig[^/]*\.json)$/, files: ['tests/portability.test.ts'] },
  { pattern: /^scripts\/verify\.ts$/, files: ['tests/verification.test.ts', 'tests/maintenance.test.ts'] },
  { pattern: /^scripts\/maintain\.ts$/, files: ['tests/maintenance.test.ts'] },
  { pattern: /^scripts\/affected\.ts$/, files: ['tests/affected.test.ts'] },
  { pattern: /^doc\/|^README\.md$/, files: ['tests/docs-site.test.ts'] },
  { pattern: /^(\.github\/|Dockerfile$|render\.yaml$)/, files: ['tests/portability.test.ts', 'tests/verification.test.ts'] },
];

export function parseAffectedArgs(args: string[]): AffectedOptions {
  const options: AffectedOptions = { base: 'HEAD', dryRun: false, unitOnly: false, e2eOnly: false, checks: true };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--base') {
      const base = args[++index];
      if (!base || base.startsWith('--')) throw new Error('--base 需要指定 Git ref');
      options.base = base;
    } else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--unit-only') options.unitOnly = true;
    else if (arg === '--e2e-only') options.e2eOnly = true;
    else if (arg === '--no-checks') options.checks = false;
    else throw new Error(`未知参数：${arg}`);
  }
  if (options.unitOnly && options.e2eOnly) throw new Error('--unit-only 与 --e2e-only 不能同时使用');
  return options;
}

function allE2eSpecs(root: string) {
  const directory = join(root, 'tests/e2e');
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter(file => file.endsWith('.spec.ts')).map(file => specPath(file.slice(0, -'.spec.ts'.length))).sort();
}
function isUnitTestFile(file: string) {
  return file.endsWith('.test.ts') && !file.startsWith('tests/e2e/') && !file.startsWith('apps/mobile/');
}
function isCodeFile(file: string) {
  return /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(file);
}
function fixtureSpecs(file: string, root: string, allSpecs: string[]) {
  const stem = basename(file, extname(file));
  const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?:^|[/'"])` + `(?:fixtures/)?${escaped}(?:\\.(?:ts|js|mjs))?['"]`);
  return allSpecs.filter(spec => {
    const path = join(root, spec);
    return existsSync(path) && pattern.test(readFileSync(path, 'utf8'));
  });
}

export function planAffected(changedFiles: string[], root = defaultRoot): AffectedPlan {
  const changed = [...new Set(changedFiles.map(file => file.replaceAll('\\', '/').replace(/^\.\//, '')))].filter(file => existsSync(join(root, file))).sort();
  const allSpecs = allE2eSpecs(root);
  const unitFiles = new Set<string>();
  const relatedSources = new Set<string>();
  const e2eSpecs = new Set<string>();
  const notes = new Set<string>();
  for (const file of changed) {
    if (file.startsWith('tests/e2e/') && file.endsWith('.spec.ts')) { e2eSpecs.add(file); continue; }
    if (isUnitTestFile(file)) { unitFiles.add(file); continue; }
    if (file.startsWith('apps/mobile/')) { notes.add(`Mobile 变更请运行 pnpm maintain check mobile 或对应设备验收：${file}`); continue; }
    for (const rule of unitRules) if (rule.pattern.test(file)) for (const test of rule.files) unitFiles.add(test);
    if (file.startsWith('tests/fixtures/')) {
      if (isCodeFile(file)) relatedSources.add(file);
      for (const spec of fixtureSpecs(file, root, allSpecs)) e2eSpecs.add(spec);
      continue;
    }
    const isApplicationSource = file.startsWith('apps/web/src/') || file.startsWith('apps/api/src/') || file.startsWith('packages/');
    if (isApplicationSource && isCodeFile(file)) relatedSources.add(file);
    let matchedE2e = false;
    for (const rule of e2eRules) {
      if (!rule.pattern.test(file)) continue;
      matchedE2e = true;
      if (rule.specs === 'all') for (const spec of allSpecs) e2eSpecs.add(spec);
      else for (const spec of rule.specs) if (allSpecs.includes(spec)) e2eSpecs.add(spec);
    }
    if (isApplicationSource && !matchedE2e) {
      for (const spec of allSpecs) e2eSpecs.add(spec);
      notes.add(`未匹配到专门的 E2E 映射，保守运行全部浏览器测试：${file}`);
    }
  }
  return { changed, unitFiles: [...unitFiles].sort(), relatedSources: [...relatedSources].sort(), e2eSpecs: [...e2eSpecs].sort(), notes: [...notes] };
}

function collectChangedFiles(root: string, base: string) {
  const git = (args: string[]) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${args.join(' ')} failed`);
    return result.stdout;
  };
  const tracked = git(['diff', '--name-only', '--diff-filter=ACMR', base]).split('\n');
  const untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n');
  return [...new Set([...tracked, ...untracked].map(line => line.trim()).filter(Boolean))].sort();
}

function runStep(label: string, args: string[], env: NodeJS.ProcessEnv, root: string) {
  console.log(`\n▶ ${label}: pnpm ${args.join(' ')}`);
  const result = spawnSync('pnpm', args, { cwd: root, env, stdio: 'inherit', timeout: 1_200_000 });
  if (result.status === 0) return true;
  console.error(`\n✗ ${label} failed (exit ${result.status ?? 1}${result.signal ? `, signal ${result.signal}` : ''})`);
  return false;
}

async function main(args: string[]) {
  const root = defaultRoot;
  const options = parseAffectedArgs(args);
  const changed = collectChangedFiles(root, options.base);
  if (!changed.length) { console.log(`No changed files against ${options.base}; nothing to run.`); return; }
  const plan = planAffected(changed, root);
  console.log(`Changed files (${plan.changed.length}):\n${plan.changed.map(file => `  ${file}`).join('\n')}`);
  console.log(`\nExplicit unit tests (${plan.unitFiles.length}): ${plan.unitFiles.join(', ') || 'none'}`);
  console.log(`Related-source inputs for Vitest (${plan.relatedSources.length}): ${plan.relatedSources.join(', ') || 'none'}`);
  console.log(`E2E specs (${plan.e2eSpecs.length}): ${plan.e2eSpecs.join(', ') || 'none'}`);
  for (const note of plan.notes) console.log(`NOTE: ${note}`);
  if (options.dryRun) return;
  const env = verificationEnvironment(process.env);
  const checks = options.checks ? ['typecheck', 'lint'] : [];
  for (const check of checks) if (!runStep(check, [check], env, root)) { process.exitCode = 1; return; }
  if (!options.e2eOnly) {
    if (plan.unitFiles.length && !runStep('affected unit tests', ['exec', 'vitest', 'run', ...plan.unitFiles], env, root)) { process.exitCode = 1; return; }
    if (plan.relatedSources.length && !runStep('related unit tests', ['exec', 'vitest', 'related', '--run', '--passWithNoTests', ...plan.relatedSources], env, root)) { process.exitCode = 1; return; }
  }
  if (!options.unitOnly && plan.e2eSpecs.length) {
    if (!runStep('build Web', ['build'], env, root)) { process.exitCode = 1; return; }
    if (!runStep('affected browser tests', ['test:e2e', ...plan.e2eSpecs], env, root)) { process.exitCode = 1; return; }
  }
  const ranTests = !options.e2eOnly && (plan.unitFiles.length > 0 || plan.relatedSources.length > 0) || (!options.unitOnly && plan.e2eSpecs.length > 0);
  console.log(ranTests ? '\nPASS affected checks.' : '\nPASS affected typecheck/lint; no root tests selected (follow notes above).');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
