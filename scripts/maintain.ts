import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireVerificationSlot, manualChecks, verificationEnvironment, verificationSteps, type StepResult, type VerificationStep } from './verify.ts';

type Module = { id: string; sources: string[]; check: string; launch: string[]; build: string[]; operations: string[]; requirements: string[] };
export const moduleCatalog: Module[] = [
  { id: 'docs', sources: ['doc', 'tests/docs-site.test.ts', '.github/workflows/pages.yml'], check: 'pnpm maintain check docs', launch: ['pnpm docs:dev', 'pnpm docs:preview'], build: ['pnpm docs:build'], operations: ['DOCS_BASE=/chengji/ pnpm docs:build'], requirements: ['Documentation builds are static and do not connect to business data or models', 'GitHub Pages deployment requires Pages to be enabled for the repository and published only from the dedicated workflow'] },
  { id: 'core', sources: ['packages/core', 'packages/local-files'], check: 'pnpm maintain check core', launch: [], build: ['pnpm typecheck'], operations: ['pnpm cli --help'], requirements: ['Original-file writes require an explicitly authorized directory and proposal confirmation; no automatic file replacement'] },
  { id: 'api', sources: ['apps/api/src', 'tests/api'], check: 'pnpm maintain check api', launch: ['pnpm local', 'pnpm dev'], build: ['docker build -t ai-notes:local .'], operations: ['pnpm db:migrate', 'pnpm backup --help', 'pnpm restore --help'], requirements: ['Docker PostgreSQL and stable runtime auth credentials; migrations and restores are not automatically reversible', 'Real GitHub OAuth and external Neon TLS require separate configured-resource acceptance'] },
  { id: 'agent', sources: ['packages/agent'], check: 'pnpm maintain check agent', launch: ['pnpm local'], build: ['pnpm typecheck'], operations: ['pnpm exec tsx scripts/evaluate-agent.ts'], requirements: ['Default checks use synthetic models with paid calls disabled', 'Real DeepSeek evaluation requires explicit authorization and --paid; configuration preflight is not a model evaluation'] },
  { id: 'web', sources: ['apps/web/src', 'tests/e2e'], check: 'pnpm maintain check web', launch: ['pnpm local', 'pnpm dev'], build: ['pnpm package:web'], operations: ['.github/workflows/package.yml', 'render.yaml'], requirements: ['Browser checks require the configured Playwright browser (pnpm bootstrap, pnpm run doctor) and isolated local PostgreSQL', 'Web assets need the same-origin API; artifact creation does not prove a cloud deployment is healthy'] },
  { id: 'cli', sources: ['apps/cli/src'], check: 'pnpm maintain check cli', launch: ['pnpm cli --help'], build: ['pnpm typecheck'], operations: ['pnpm cli --help'], requirements: ['Node/pnpm dependencies and an explicitly selected local workspace; model upload and writes require separate consent'] },
  { id: 'desktop', sources: ['apps/desktop/src', 'apps/desktop/resources'], check: 'pnpm maintain check desktop', launch: ['pnpm desktop'], build: ['pnpm desktop:build', 'pnpm desktop:package'], operations: ['pnpm desktop:data --help', '.github/workflows/package.yml'], requirements: ['Development bundles are unsigned and not notarized; signing, distribution and upgrades need separate acceptance', ...manualChecks.find(check => check.id === 'desktop')!.requirements] },
  { id: 'mobile', sources: ['apps/mobile/App.tsx', 'apps/mobile/src', 'apps/mobile/acceptance'], check: 'pnpm maintain check mobile', launch: ['pnpm --dir apps/mobile start'], build: ['pnpm --dir apps/mobile android', 'pnpm --dir apps/mobile ios'], operations: ['pnpm native:doctor --platform android', 'pnpm native:doctor --platform ios'], requirements: ['Install the independent apps/mobile lockfile; Expo Go UI validation is not a signed release build', ...manualChecks.filter(check => check.id === 'android' || check.id === 'ios').flatMap(check => check.requirements)] },
  { id: 'operations', sources: ['scripts', 'infra', '.github/workflows', 'Dockerfile', 'render.yaml'], check: 'pnpm maintain check operations', launch: ['pnpm local'], build: ['docker build -t ai-notes:local .'], operations: ['pnpm bootstrap', 'pnpm run doctor', 'pnpm test:context', 'pnpm desktop:data --help', 'python3 -I scripts/artifact-acceptance/pipeline.py --help', 'pnpm local:status', 'pnpm local:rebuild', 'pnpm verify --list', 'pnpm backup --help', 'pnpm restore --help', '.github/workflows/package.yml'], requirements: ['Cloud releases, publishing, pushes and paid resources require explicit user authorization', 'Back up database plus immutable referenced assets before stateful changes; restore only to new targets, never overwrite retained data', 'GitHub Actions artifacts and Render configuration are not evidence that remote CI or a production deployment has run'] },
];

const unit = (id: string, ...paths: string[]): VerificationStep => ({ id: `${id}-tests`, label: `${id} module tests`, args: ['exec', 'vitest', 'run', ...paths], flows: [id] });
const gate = (id: string) => verificationSteps.find(step => step.id === id)!;
export function checksForModule(id: string): VerificationStep[] {
  if (id === 'all') return [{ id: 'all', label: 'Full non-paid project verification', args: ['verify'], flows: [] }];
  const module = moduleCatalog.find(module => module.id === id);
  if (!module) throw new Error('Unknown module; use pnpm maintain --list');
  if (id === 'mobile') return ['mobile', 'native-driver', 'mobile-types', 'mobile-lint'].map(gate);
  if (id === 'docs') return [unit('docs', 'tests/docs-site.test.ts', 'tests/project-privacy.test.ts'), gate('docs-build'), gate('docs-browser'), gate('lint')];
  const tests: Record<string, VerificationStep> = {
    core: unit('core', 'packages/core', 'packages/local-files'),
    api: unit('api', 'apps/api/src', 'tests/api'),
    agent: unit('agent', 'packages/agent'),
    cli: unit('cli', 'apps/cli/src'),
    desktop: unit('desktop', 'apps/desktop/src', 'tests/desktop-package.test.ts', 'tests/api/desktop-local.test.ts', 'tests/api/runtime-parity.test.ts', 'tests/api/conversation-cancel.test.ts', 'tests/desktop-stream-ipc.test.ts'),
    operations: unit('operations', 'tests/backup.test.ts', 'tests/deployment.test.ts', 'tests/local-launcher.test.ts', 'tests/dev-launcher.test.ts', 'tests/packaging-workflow.test.ts', 'tests/verification.test.ts', 'tests/maintenance.test.ts', 'tests/setup.test.ts', 'tests/portability.test.ts'),
  };
  if (id === 'web') return [gate('types'), gate('lint'), gate('web-build'), gate('web-browser')];
  return [tests[id], ...(id === 'core' ? [gate('local-files')] : []), gate('types'), gate('lint')];
}

export async function runModuleChecks(id: string, execute: (step: VerificationStep, env: NodeJS.ProcessEnv) => Promise<number>, parent: NodeJS.ProcessEnv = process.env, record: (steps: StepResult[]) => void = () => {}) {
  const commands = checksForModule(id);
  const env = verificationEnvironment(parent);
  const steps: StepResult[] = commands.map(step => ({ id: step.id, status: 'skipped' }));
  for (const [index, command] of commands.entries()) {
    steps[index] = { id: command.id, status: 'running' }; record(steps);
    let exitCode: number;
    try { exitCode = await execute(command, env); } catch { exitCode = 1; }
    steps[index] = { id: command.id, status: exitCode === 0 ? 'passed' : 'failed', exitCode }; record(steps);
    if (exitCode !== 0) return { passed: false, steps };
  }
  return { passed: true, steps };
}

async function main(args: string[]) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  if (!args.length || (args.length === 1 && args[0] === '--list')) {
    console.log(JSON.stringify({ root, modules: moduleCatalog.map(module => ({ ...module, checks: checksForModule(module.id) })), all: 'pnpm maintain check all', modelCallsAllowed: false }, null, 2));
    return;
  }
  if (args.length !== 2 || args[0] !== 'check') throw new Error('Usage: pnpm maintain [--list | check <module|all>]');
  const id = args[1];
  checksForModule(id);
  const slot = id === 'all' ? undefined : await acquireVerificationSlot();
  try {
    mkdirSync(resolve(root, 'test-results'), { recursive: true });
    const output = mkdtempSync(resolve(root, 'test-results/maintain-'));
    const report = resolve(output, 'report.json');
    const result = await runModuleChecks(id, async (step, env) => {
      console.log(`RUN ${step.id}: ${step.label}`);
      const args = step.id === 'web-browser' ? [...step.args, `--output=${resolve(output, 'browser')}`] : step.args;
      const child = spawnSync('pnpm', args, { cwd: root, env, shell: false, stdio: 'inherit', timeout: 600_000 });
      const code = child.status ?? 1;
      console.log(`${code === 0 ? 'PASS' : 'FAIL'} ${step.id}`);
      return code;
    }, process.env, steps => writeFileSync(report, JSON.stringify({ module: id, modelCallsAllowed: false, steps }, null, 2)));
    console.log(`${result.passed ? 'PASS' : 'FAIL'} module checks. GUI, model, signing and deployment acceptance remain separate. Report: ${report}`);
    process.exitCode = result.passed ? 0 : 1;
  } finally { await slot?.release(); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)); } catch (error) { console.error(error instanceof Error ? error.message : 'Module checks failed'); process.exitCode = 1; }
}
