import { existsSync, watch } from 'node:fs';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const entrypoint = resolve('scripts/setup.ts');
type Command = { id: string; command: string; args: string[]; cwd: string; timeout: number };
const absent = {
  bootstrapPlan: (_root: string): Command[] => [],
  assertRuntime: (_version: string, _platform = 'darwin') => {},
  setupEnvironment: (_parent: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({}),
  runBootstrap: async (_root: string, _execute: (command: Command) => Promise<void>) => {},
  checkKnowledge: async (_root: string): Promise<string[]> => [],
  runDoctor: async (_options: { directory?: string; structural?: boolean } = {}) => ({ passed: true, scope: '', checks: [] as { id: string; status: string; detail: string }[] }),
};
const setup: typeof absent = existsSync(entrypoint) ? await import(entrypoint) : absent;
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function project() {
  const root = await mkdtemp(join(tmpdir(), 'ai-notes-setup-'));
  directories.push(root);
  await mkdir(join(root, '.claude/skills/ai-notes-maintain'), { recursive: true });
  await writeFile(join(root, 'CLAUDE.md'), '# Project\n[Maintain](.claude/skills/ai-notes-maintain/SKILL.md)\n');
  await writeFile(join(root, '.claude/skills/ai-notes-maintain/SKILL.md'), '---\nname: ai-notes-maintain\ndescription: Maintain this project.\n---\n# Maintenance\n');
  return root;
}

describe('new-machine setup', () => {
  it('provides a serial lockfile install and non-privileged browser bootstrap without requiring tsx', () => {
    const steps = setup.bootstrapPlan(resolve('.'));
    expect(steps.map(step => step.id)).toEqual(['root-dependencies', 'mobile-dependencies', 'electron', 'browser']);
    expect(steps[0].args).toEqual(['install', '--frozen-lockfile']);
    expect(steps[1].args).toEqual(['--dir', 'apps/mobile', 'install', '--frozen-lockfile']);
    expect(steps[2]).toMatchObject({ command: process.execPath, args: ['node_modules/electron/install.js'] });
    expect(steps[3].args).toEqual(['exec', 'playwright', 'install', 'chromium']);
    expect(steps.every(step => step.timeout > 0 && !step.args.includes('--with-deps') && !step.args.includes('sudo'))).toBe(true);
  });

  it('accepts supported Node 24 and rejects other runtimes or unsupported native Windows', () => {
    expect(() => setup.assertRuntime('24.22.1')).not.toThrow();
    expect(() => setup.assertRuntime('23.9.0')).toThrow('Node.js 24');
    expect(() => setup.assertRuntime('25.0.0')).toThrow('Node.js 24');
    expect(() => setup.assertRuntime('24.22.1', 'win32')).toThrow('macOS or Linux');
  });

  it('does not forward model, database, Node injection or arbitrary inherited credentials', () => {
    const parent = { PATH: '/bin', HOME: '/synthetic/home', LANG: 'en_US.UTF-8', DEEPSEEK_API_KEY: 'synthetic', NODE_OPTIONS: '--require synthetic', NPM_CONFIG_USERCONFIG: '/synthetic/config', DOCKER_HOST: 'tcp://private.invalid', CUSTOM_SECRET: 'synthetic' };
    const env = setup.setupEnvironment(parent);
    expect(env).toMatchObject({ PATH: '/bin', HOME: '/synthetic/home', LANG: 'en_US.UTF-8', AI_NOTES_ENABLE_MODEL: '0', LANGSMITH_TRACING: 'false' });
    for (const name of ['DEEPSEEK_API_KEY', 'NODE_OPTIONS', 'NPM_CONFIG_USERCONFIG', 'DOCKER_HOST', 'CUSTOM_SECRET']) expect(env[name]).toBeUndefined();
    expect(parent.DEEPSEEK_API_KEY).toBe('synthetic');
  });

  it('stops on installation failure without running subsequent commands', async () => {
    const actual: string[] = [];
    await expect(setup.runBootstrap(resolve('.'), async step => { actual.push(step.id); throw new Error('synthetic installation failure'); })).rejects.toThrow('synthetic installation failure');
    expect(actual).toEqual(['root-dependencies']);
  });

  it('labels structural inspection separately and fails missing lockfiles instead of claiming machine readiness', async () => {
    const root = await project();
    await writeFile(join(root, 'package.json'), JSON.stringify({ packageManager: 'pnpm@10.33.0' }));
    const report = await setup.runDoctor({ directory: root, structural: true });
    expect(report.passed).toBe(false);
    expect(report.scope).toBe('structure-only');
    expect(report.checks).toContainEqual(expect.objectContaining({ id: 'lockfiles', status: 'failed' }));
    expect(report.checks.some(check => check.id === 'browser')).toBe(false);
  });

  it('returns successful output without signaling a process and removes cancellation listeners', async () => {
    const { executeSetupCommand } = await import('../scripts/setup.ts');
    const listeners = ['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal));
    const kill = vi.spyOn(process, 'kill');
    try {
      await expect(executeSetupCommand({ id: 'success-fixture', command: process.execPath, args: ['-e', 'process.stdout.write("ready")'], cwd: resolve('.'), timeout: 5000 })).resolves.toBe('ready');
      expect(kill).not.toHaveBeenCalled();
      expect(['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal))).toEqual(listeners);
    } finally { kill.mockRestore(); }
  });

  it('enforces a wall-clock deadline on the child command', async () => {
    const { executeSetupCommand } = await import('../scripts/setup.ts');
    await expect(executeSetupCommand({ id: 'deadline-fixture', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], cwd: resolve('.'), timeout: 75 })).rejects.toThrow('exceeded its deadline');
  });

  it('reaps a TERM-resistant grandchild with ignored stdio after its group leader closes on deadline', async () => {
    const { executeSetupCommand } = await import('../scripts/setup.ts');
    const root = await project();
    const pidFile = join(root, 'grandchild.pid');
    let pid = 0;
    const ready = new Promise<void>((accept, reject) => {
      const timer = setTimeout(() => { watcher.close(); reject(new Error('Grandchild fixture did not start')); }, 5000);
      const watcher = watch(root, () => { void readFile(pidFile, 'utf8').then(value => { pid = Number(value); if (pid > 0) { clearTimeout(timer); watcher.close(); accept(); } }).catch(() => undefined); });
    });
    const grandchild = `import {writeFileSync} from 'node:fs'; process.on('SIGTERM',()=>{}); writeFileSync(${JSON.stringify(pidFile)},String(process.pid)); setInterval(()=>{},1000);`;
    const leader = `import {spawn} from 'node:child_process'; spawn(process.execPath,['--input-type=module','-e',${JSON.stringify(grandchild)}],{stdio:'ignore'}); setInterval(()=>{},1000);`;
    const rejected = expect(executeSetupCommand({ id: 'grandchild-deadline', command: process.execPath, args: ['--input-type=module', '-e', leader], cwd: root, timeout: 2000 })).rejects.toThrow('exceeded its deadline');
    try {
      await ready;
      await rejected;
      await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }, { timeout: 1500 }).toBe(false);
    } finally {
      if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* The fixture was already reaped. */ } }
    }
  }, 8000);

  it('interrupts and reaps only the child command owned by the setup process', async () => {
    const root = await project();
    const pidFile = join(root, 'owned.pid');
    let pid = 0;
    const ready = new Promise<void>((accept, reject) => {
      const timer = setTimeout(() => { watcher.close(); reject(new Error('Owned fixture did not start')); }, 5000);
      const watcher = watch(root, () => { void readFile(pidFile, 'utf8').then(value => { pid = Number(value); if (pid > 0) { clearTimeout(timer); watcher.close(); accept(); } }).catch(() => undefined); });
    });
    const source = `import { executeSetupCommand } from ${JSON.stringify(pathToFileURL(entrypoint).href)}; await executeSetupCommand({id:'owned',command:process.execPath,args:['--input-type=module','-e',${JSON.stringify(`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(pidFile)},String(process.pid)); setInterval(()=>{},1000);`)}],cwd:${JSON.stringify(root)},timeout:10000});`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: 'ignore', env: setup.setupEnvironment() });
    const closed = new Promise(resolveClose => child.once('close', resolveClose));
    try {
      await ready;
      child.kill('SIGTERM');
      await closed;
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      child.kill('SIGKILL');
      if (pid) { try { process.kill(-pid, 'SIGKILL'); } catch { /* The fixture was already reaped. */ } }
    }
  });

  it('accepts valid project-relative maintenance knowledge and rejects broken or escaping links', async () => {
    const root = await project();
    expect(await setup.checkKnowledge(root)).toEqual([]);
    await writeFile(join(root, 'CLAUDE.md'), '# Project\n[Missing](missing.md)\n[Escaping](../outside.md)\n');
    expect((await setup.checkKnowledge(root)).join('\n')).toContain('Broken project link');
  });

  it('parses skill metadata semantically and rejects duplicate keys, mismatched names and machine paths', async () => {
    const root = await project();
    const file = join(root, '.claude/skills/ai-notes-maintain/SKILL.md');
    await writeFile(file, '---\nname: ai-notes-maintain\nname: duplicate\ndescription: Maintain.\n---\nBody\n');
    expect((await setup.checkKnowledge(root)).join('\n')).toContain('Invalid skill metadata');
    await writeFile(file, '---\nname: different-name\ndescription: Maintain.\n---\nBody\n');
    expect((await setup.checkKnowledge(root)).join('\n')).toContain('Skill name differs');
    const syntheticHomePath = ['', 'Users', 'synthetic', 'private-tool'].join('/');
    await writeFile(file, `---\nname: ai-notes-maintain\ndescription: Maintain.\n---\nRequires ${syntheticHomePath}\n`);
    expect((await setup.checkKnowledge(root)).join('\n')).toContain('Machine-specific');
  });
});
