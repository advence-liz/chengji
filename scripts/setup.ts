import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

type SetupCommand = { id: string; command: string; args: string[]; cwd: string; timeout: number };
type Check = { id: string; status: 'passed' | 'failed' | 'warning'; detail: string };
const root = fileURLToPath(new URL('..', import.meta.url));

export function assertRuntime(version = process.versions.node, platform: string = process.platform) {
  if (Number(version.split('.')[0]) !== 24) throw new Error('Use Node.js 24; nvm install && nvm use');
  if (!['darwin', 'linux'].includes(platform)) throw new Error('Setup supports macOS or Linux; use Linux/WSL2 on Windows');
}

export function setupEnvironment(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'CI', 'DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR']
    .filter(name => parent[name] !== undefined).map(name => [name, parent[name]]));
  return { ...environment, AI_NOTES_ENABLE_MODEL: '0', LANGSMITH_TRACING: 'false', LANGSMITH_TRACING_V2: 'false', LANGCHAIN_TRACING_V2: 'false', OTEL_ENABLED: 'false', LANGSMITH_OTEL_ENABLED: 'false', LANGCHAIN_OTEL_ENABLED: 'false' };
}

export function bootstrapPlan(directory: string): SetupCommand[] {
  return [
    { id: 'root-dependencies', command: 'pnpm', args: ['install', '--frozen-lockfile'], cwd: directory, timeout: 600_000 },
    { id: 'mobile-dependencies', command: 'pnpm', args: ['--dir', 'apps/mobile', 'install', '--frozen-lockfile'], cwd: directory, timeout: 600_000 },
    { id: 'electron', command: process.execPath, args: ['node_modules/electron/install.js'], cwd: directory, timeout: 180_000 },
    { id: 'browser', command: 'pnpm', args: ['exec', 'playwright', 'install', 'chromium'], cwd: directory, timeout: 300_000 },
  ];
}

export async function executeSetupCommand(step: SetupCommand, environment = setupEnvironment()): Promise<string> {
  return new Promise((accept, reject) => {
    const child = spawn(step.command, step.args, { cwd: step.cwd, env: environment, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let failure: string | undefined;
    let escalation: Promise<void> | undefined;
    const terminate = (message: string) => {
      if (failure) return;
      failure = message;
      const pid = child.pid;
      if (pid) {
        try { process.kill(-pid, 'SIGTERM'); } catch { /* The owned process may have exited. */ }
        escalation = new Promise(resolveEscalation => setTimeout(() => {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* Already exited. */ }
          resolveEscalation();
        }, 1000));
      }
    };
    const interrupted = () => terminate(`${step.id} interrupted`);
    process.once('SIGINT', interrupted); process.once('SIGTERM', interrupted);
    const timer = setTimeout(() => terminate(`${step.id} exceeded its deadline`), step.timeout);
    const finished = async () => {
      clearTimeout(timer);
      await escalation;
      process.removeListener('SIGINT', interrupted); process.removeListener('SIGTERM', interrupted);
    };
    child.stdout.on('data', chunk => { output += String(chunk); if (output.length > 4_000_000) terminate(`${step.id} exceeded its output limit`); });
    child.stderr.resume();
    child.once('error', async () => { await finished(); reject(new Error(`${step.id} could not start; check the required executable`)); });
    child.once('close', async code => {
      await finished();
      if (failure || code !== 0) reject(new Error(failure ?? `${step.id} failed (exit ${code ?? 'signal'})`));
      else accept(output.trim());
    });
  });
}

export async function runBootstrap(directory: string, execute: (command: SetupCommand) => Promise<unknown> = executeSetupCommand) {
  for (const step of bootstrapPlan(directory)) await execute(step);
}

async function knowledgeFiles(directory: string) {
  const files = ['CLAUDE.md', '.claude/skills/ai-notes-maintain/SKILL.md'];
  const visit = async (path: string) => {
    for (const entry of await readdir(resolve(directory, path), { withFileTypes: true }).catch(() => [])) {
      const next = `${path}/${entry.name}`;
      if (entry.isSymbolicLink()) throw new Error(`Knowledge files must not be symlinks: ${next}`);
      if (entry.isDirectory()) await visit(next);
      else if ((path.startsWith('.claude/skills') && entry.name === 'SKILL.md') || (path.startsWith('.claude/rules') && entry.name.endsWith('.md'))) files.push(next);
    }
  };
  await visit('.claude/skills'); await visit('.claude/rules');
  return [...new Set(files)];
}

export async function checkKnowledge(directory: string): Promise<string[]> {
  const errors: string[] = [];
  const { parseDocument } = await import('yaml');
  for (const file of await knowledgeFiles(directory)) {
    let text: string;
    try { text = await readFile(resolve(directory, file), 'utf8'); }
    catch { errors.push(`Missing project knowledge: ${file}`); continue; }
    if (/\/(?:Users|home)\/|\/private\/tmp\/|[A-Za-z]:\\|~\/\.claude/.test(text)) errors.push(`Machine-specific dependency in ${file}`);
    if (file === 'CLAUDE.md' && text.split('\n').length > 200) errors.push('CLAUDE.md exceeds 200 lines');
    if (file.startsWith('.claude/')) {
      const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
      try {
        if (!match || !match[2].trim()) throw new Error();
        const parsed = parseDocument(match[1], { uniqueKeys: true });
        if (parsed.errors.length) throw new Error();
        const metadata: unknown = parsed.toJS();
        if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error();
        const value = metadata as Record<string, unknown>;
        const nonempty = (input: unknown): input is string => typeof input === 'string' && Boolean(input.trim());
        if (file.startsWith('.claude/rules/')) {
          if (Object.keys(value).some(key => key !== 'paths') || !(nonempty(value.paths) || (Array.isArray(value.paths) && value.paths.length && value.paths.every(nonempty)))) throw new Error();
        } else {
          if (!nonempty(value.name) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.name) || !nonempty(value.description)) throw new Error();
          if (value.name !== file.split('/').at(-2)) errors.push(`Skill name differs from directory: ${file}`);
        }
      } catch { errors.push(`Invalid ${file.startsWith('.claude/rules/') ? 'rule' : 'skill'} metadata: ${file}`); }
    }
    for (const [, target] of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      if (/^(https?:|#|mailto:)/.test(target)) continue;
      let destination: string;
      try { destination = decodeURIComponent(target.split('#')[0]); }
      catch { errors.push(`Broken project link in ${file}`); continue; }
      const path = resolve(dirname(resolve(directory, file)), destination);
      const local = relative(directory, path);
      if (isAbsolute(destination) || local === '..' || local.startsWith(`..${sep}`) || !existsSync(path)) errors.push(`Broken project link in ${file}: ${target}`);
    }
  }
  return errors;
}

export async function runDoctor(options: { directory?: string; structural?: boolean; browser?: string } = {}) {
  const directory = options.directory ?? root;
  const checks: Check[] = [];
  const check = async (id: string, action: () => Promise<string> | string, optional = false) => {
    try { checks.push({ id, status: 'passed', detail: await action() }); }
    catch (error) { checks.push({ id, status: optional ? 'warning' : 'failed', detail: error instanceof Error ? error.message : 'Check failed' }); }
  };
  await check('runtime', () => { assertRuntime(); return `Node ${process.versions.node}, ${process.platform}`; });
  const manifest = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8')) as { packageManager: string };
  await check('pnpm', async () => {
    const version = await executeSetupCommand({ id: 'pnpm-version', command: 'pnpm', args: ['--version'], cwd: directory, timeout: 10_000 });
    if (`pnpm@${version}` !== manifest.packageManager) throw new Error(`Use ${manifest.packageManager} from package.json`);
    return manifest.packageManager;
  });
  await check('lockfiles', () => {
    for (const file of ['pnpm-lock.yaml', 'apps/mobile/pnpm-lock.yaml']) if (!existsSync(resolve(directory, file))) throw new Error(`Missing ${file}`);
    return 'Root and Mobile lockfiles present';
  });
  await check('knowledge', async () => {
    const errors = await checkKnowledge(directory);
    if (errors.length) throw new Error(errors.join('; '));
    return 'Project metadata and relative links valid; no machine-specific knowledge dependency';
  });
  if (!options.structural) {
    await check('dependencies', () => {
      for (const file of ['node_modules/typescript/package.json', 'node_modules/@playwright/test/package.json', 'node_modules/electron/path.txt', 'apps/mobile/node_modules/typescript/package.json', 'apps/mobile/node_modules/expo/package.json']) if (!existsSync(resolve(directory, file))) throw new Error(`Missing ${file}; run pnpm bootstrap`);
      return 'Root, Mobile and Electron dependencies present';
    });
    await check('browser', async () => {
      const channel = options.browser ?? 'chromium';
      if (!['chromium', 'chrome'].includes(channel)) throw new Error('AI_NOTES_TEST_BROWSER must be chromium or chrome');
      const { chromium } = await import('@playwright/test');
      const browser = await chromium.launch({ channel, headless: true, timeout: 20_000, env: setupEnvironment() });
      try {
        const page = await browser.newPage();
        await page.setContent('<title>AI Notes doctor</title>');
        if (await page.title() !== 'AI Notes doctor') throw new Error('Browser page probe failed');
        return `${channel} ${browser.version()} launched, rendered and closed`;
      } finally { await browser.close(); }
    });
    await check('docker', async () => {
      const step = { id: 'docker-context', command: 'docker', args: ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], cwd: directory, timeout: 10_000 };
      const context = await executeSetupCommand(step);
      if (!context.startsWith('unix://')) throw new Error('Optional local Docker requires a Unix-socket context');
      const version = await executeSetupCommand({ ...step, id: 'docker-info', args: ['--host', context, 'info', '--format', '{{.ServerVersion}}'] });
      return `Local Docker ${version}; no containers changed`;
    }, true);
  }
  return { passed: checks.every(check => check.status !== 'failed'), scope: options.structural ? 'structure-only' : 'machine-readiness', checks, modelCallsAllowed: false, limitations: ['This is not an operating-system sandbox or a full verification run', 'Model choice, Desktop/device UI, production configuration and private-data restoration require separate acceptance'] };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!['bootstrap', 'doctor'].includes(command) || args.some(argument => argument !== '--structural') || (args.length && (command !== 'doctor' || args.length !== 1))) throw new Error('Usage: node scripts/setup.ts bootstrap | doctor [--structural]');
  const browser = process.env.AI_NOTES_TEST_BROWSER;
  process.env = setupEnvironment();
  assertRuntime();
  if (command === 'bootstrap') {
    const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')) as { packageManager: string };
    const version = await executeSetupCommand({ id: 'pnpm-version', command: 'pnpm', args: ['--version'], cwd: root, timeout: 10_000 });
    if (`pnpm@${version}` !== manifest.packageManager) throw new Error(`Use ${manifest.packageManager} from package.json`);
    await runBootstrap(root, async step => { console.log(`RUN ${step.id}`); await executeSetupCommand(step); console.log(`PASS ${step.id}`); });
    console.log('Bootstrap complete; no dotenv, production connection, account or model credential was created');
    return;
  }
  const report = await runDoctor({ structural: args.includes('--structural'), browser });
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.passed ? 0 : 1;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error instanceof Error ? error.message : 'Setup failed'); process.exitCode = 1; });
}
