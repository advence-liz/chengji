import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflow = () => existsSync('.github/workflows/package.yml') ? parse(readFileSync('.github/workflows/package.yml', 'utf8')) : { jobs: {}, on: {} };
const revision = 'a'.repeat(40);

describe('downloadable package workflow', () => {
  it('smokes the actual Windows x64 executable before making a development ZIP available', () => {
    const config = parse(readFileSync('.github/workflows/windows-desktop.yml', 'utf8'));
    const job = config.jobs.windows;
    expect(job['runs-on']).toBe('windows-2025');
    expect(job.env.AI_NOTES_ENABLE_MODEL).toBe('0');
    const steps = job.steps as { id?: string; run?: string; env?: Record<string, string>; if?: string }[];
    const build = steps.findIndex(step => step.run === 'pnpm desktop:package');
    const smoke = steps.findIndex(step => step.run === 'pnpm exec tsx apps/desktop/src/windows.smoke.ts');
    const upload = steps.findIndex(step => step.id === 'release-artifact');
    expect(build).toBeGreaterThanOrEqual(0);
    expect(smoke).toBeGreaterThan(build);
    const migration = steps.findIndex(step => step.run === 'pnpm exec tsx apps/desktop/src/migration.smoke.ts');
    expect(migration).toBeGreaterThan(smoke);
    expect(upload).toBeGreaterThan(migration);
    expect(steps[migration]?.env?.AI_NOTES_DESKTOP_PACKAGE).toBe('${{ steps.bundle.outputs.exe }}');
    expect(steps[smoke]?.env?.AI_NOTES_DESKTOP_PACKAGE).toBe('${{ steps.bundle.outputs.exe }}');
    expect(steps[upload]?.if).toBeUndefined();
  });
  it('automatically packages main pushes through one verification chain while keeping pull-request checks', () => {
    expect(workflow().on.push?.branches).toEqual(['main']);
    const verification = parse(readFileSync('.github/workflows/verify.yml', 'utf8'));
    expect(verification.on).toHaveProperty('pull_request');
    expect(verification.on).toHaveProperty('workflow_call');
    expect(verification.on).not.toHaveProperty('push');
  });

  it('binds the backup container only to the verification step where the job context is available', () => {
    const config = parse(readFileSync('.github/workflows/verify.yml', 'utf8'));
    const verification = config.jobs.verify;
    expect(verification.env).not.toHaveProperty('AI_NOTES_BACKUP_CONTAINER');
    const step = verification.steps.find((entry: { run?: string }) => entry.run === 'pnpm verify');
    expect(step.env).toHaveProperty('AI_NOTES_BACKUP_CONTAINER', '${{ job.services.postgres.id }}');
  });

  it('installs Electron explicitly before the project doctor on a fresh pnpm runner', () => {
    const config = parse(readFileSync('.github/workflows/verify.yml', 'utf8'));
    const steps = config.jobs.verify.steps as { run?: string }[];
    const installer = steps.findIndex(step => step.run === 'node node_modules/electron/install.js');
    const doctor = steps.findIndex(step => step.run === 'pnpm run doctor');
    expect(installer).toBeGreaterThan(steps.findIndex(step => step.run === 'pnpm install --frozen-lockfile'));
    expect(doctor).toBeGreaterThan(installer);
  });

  it('requires reusable full verification before desktop or web packaging and never publishes externally', () => {
    const config = workflow();
    expect(config.on).toHaveProperty('workflow_dispatch');
    expect(config.on.push?.tags).toContain('v*');
    expect(config.permissions).toEqual({ contents: 'read' });
    expect(config.concurrency).toMatchObject({ 'cancel-in-progress': true });
    expect(config.jobs.verify).toMatchObject({ uses: './.github/workflows/verify.yml' });
    for (const name of ['web', 'desktop']) {
      expect(config.jobs[name]).toMatchObject({ needs: 'verify' });
      expect(config.jobs[name]['timeout-minutes']).toBeGreaterThan(0);
      const uses = config.jobs[name].steps.filter((step: { uses?: string }) => step.uses).map((step: { uses: string }) => step.uses);
      expect(uses.every((value: string) => /@[a-f0-9]{40}$/.test(value))).toBe(true);
      const upload = config.jobs[name].steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/upload-artifact@'));
      expect(upload.if).not.toBe('always()');
      expect(upload.with['if-no-files-found']).toBe('error');
    }
    const text = JSON.stringify(config);
    expect(text).not.toMatch(/secrets\.|docker push|gh release|pull_request_target/);
    expect(readFileSync('.github/workflows/verify.yml', 'utf8')).toContain('workflow_call:');
  });

  it('builds both macOS architectures, validates the actual bundle, and uploads only zipped apps and checksums', () => {
    const desktop = workflow().jobs.desktop;
    expect(desktop?.strategy.matrix.include).toEqual([
      { runner: 'macos-15', arch: 'arm64' },
      { runner: 'macos-15-intel', arch: 'x64' },
    ]);
    const runs = desktop.steps.map((step: { run?: string }) => step.run ?? '').join('\n');
    expect(runs).toContain('pnpm desktop:package');
    expect(runs).toContain('apps/desktop/src/native.smoke.ts');
    expect(runs).not.toContain('--web');
    expect(runs).not.toContain('--paid');
    expect(runs).toContain('ditto -c -k');
    expect(runs).toContain('shasum -a 256');
    expect(runs).toContain('unsigned');
    expect(runs).toContain('not notarized');
    expect(desktop.env.AI_NOTES_ENABLE_MODEL).toBe('0');
    const upload = desktop.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/upload-artifact@'));
    expect(upload.with.path.trim().split('\n')).toEqual(['dist/desktop-artifacts/*.zip', 'dist/desktop-artifacts/SHA256SUMS']);
  });

  it('gates both macOS artifacts on standalone UI acceptance before archiving while retaining original-file safety', () => {
    const desktop = workflow().jobs.desktop;
    const steps = desktop.steps as { id?: string; run?: string; env?: Record<string, string> }[];
    const standaloneRuns = steps.filter(step => step.run?.includes('apps/desktop/src/standalone.smoke.ts'));
    expect(standaloneRuns.map(step => step.run)).toEqual(['pnpm exec tsx apps/desktop/src/standalone.smoke.ts --credentials']);
    const standalone = steps.findIndex(step => step.run === 'pnpm exec tsx apps/desktop/src/standalone.smoke.ts --credentials');
    const native = steps.findIndex(step => step.run === 'pnpm exec tsx apps/desktop/src/native.smoke.ts');
    const archive = steps.findIndex(step => step.run?.includes('ditto -c -k'));
    expect(standalone).toBeGreaterThan(steps.findIndex(step => step.id === 'bundle'));
    expect(native).toBeGreaterThan(standalone);
    expect(archive).toBeGreaterThan(native);
    expect(steps[standalone].env).toEqual({ AI_NOTES_DESKTOP_PACKAGE: '${{ steps.bundle.outputs.app }}' });
    expect(desktop.env.AI_NOTES_ENABLE_MODEL).toBe('0');
    expect(desktop.env).not.toHaveProperty('AI_NOTES_DESKTOP_SERVICE_URL');
    expect(steps[standalone].run).not.toMatch(/--model|--paid|SERVICE_URL/);
    const summary = steps[archive].run!;
    expect(summary).toContain('without a remote API, Docker or login');
    expect(summary).toContain('optional remote-service mode');
  });

  it('validates closed-workspace migration using the actual package on both Mac runners before archiving', () => {
    const steps = workflow().jobs.desktop.steps as { run?: string; env?: Record<string, string> }[];
    const migration = steps.findIndex(step => step.run === 'pnpm exec tsx apps/desktop/src/migration.smoke.ts');
    expect(migration).toBeGreaterThan(steps.findIndex(step => step.run === 'pnpm desktop:package'));
    expect(migration).toBeLessThan(steps.findIndex(step => step.run?.includes('ditto -c -k')));
    expect(steps[migration]?.env).toEqual({ AI_NOTES_DESKTOP_PACKAGE: '${{ steps.bundle.outputs.app }}' });
  });

  it('gates both Mac packages on the real operating-system credential user journey without paid models', () => {
    const desktop = workflow().jobs.desktop;
    const steps = desktop.steps as { run?: string; env?: Record<string, string> }[];
    const credentials = steps.findIndex(step => step.run === 'pnpm exec tsx apps/desktop/src/standalone.smoke.ts --credentials');
    expect(credentials).toBeGreaterThan(steps.findIndex(step => step.run === 'pnpm desktop:package'));
    expect(credentials).toBeLessThan(steps.findIndex(step => step.run?.includes('ditto -c -k')));
    expect(steps[credentials]?.env).toEqual({ AI_NOTES_DESKTOP_PACKAGE: '${{ steps.bundle.outputs.app }}' });
    expect(desktop.env.AI_NOTES_ENABLE_MODEL).toBe('0');
    const driver = readFileSync('scripts/artifact-acceptance/desktop-runtime.mjs', 'utf8');
    expect(driver).toContain("'--credentials'");
    expect(driver).toContain("'apps/desktop/src/migration.smoke.ts'");
  });

  it('builds a complete Web service image and static bundle as downloadable files, not just frontend source', () => {
    const web = workflow().jobs.web;
    expect(web?.steps.map((step: { run?: string }) => step.run ?? '').join('\n')).toContain('pnpm exec tsx scripts/package-web.ts');
    const upload = web.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/upload-artifact@'));
    expect(upload.with.path.trim().split('\n')).toEqual([
      'dist/web-package-*/ai-notes-web-static.tar.gz',
      'dist/web-package-*/ai-notes-web-image.tar',
      'dist/web-package-*/manifest.json',
      'dist/web-package-*/SHA256SUMS',
    ]);
  });
});

describe('Web package assembly', () => {
  async function fixture(options: { fail?: string; invalid?: 'symlink' | 'secret'; platform?: string } = {}) {
    const root = await mkdtemp(join(tmpdir(), 'ai-notes-web-package-test-'));
    const commands: { command: string; args: string[] }[] = [];
    await writeFile(join(root, 'package.json'), JSON.stringify({ version: '0.1.0' }));
    await writeFile(join(root, '.env'), 'SYNTHETIC_PRIVATE_VALUE=must-not-ship');
    await mkdir(join(root, 'apps/web/dist'), { recursive: true });
    await writeFile(join(root, 'apps/web/dist/index.html'), 'stale-host-build');
    const run = async (command: string, args: string[]) => {
      commands.push({ command, args });
      const operation = command === 'docker' ? args[0] : command;
      if (operation === options.fail) throw new Error(`synthetic ${operation} failure`);
      if (command === 'docker' && args[0] === 'cp') {
        const web = args[2];
        await mkdir(join(web, 'assets'), { recursive: true });
        await writeFile(join(web, 'index.html'), '<main>same-image-static</main>');
        await writeFile(join(web, 'assets/app.js'), 'console.log("same-image")');
        if (options.invalid === 'symlink') await symlink(join(root, 'package.json'), join(web, 'leak.json'));
        if (options.invalid === 'secret') await writeFile(join(web, '.env'), 'synthetic-private-value');
      }
      if (command === 'tar') await writeFile(args[1], await readFile(join(args[3], 'index.html')));
      if (command === 'docker' && args[0] === 'save') await writeFile(args[2], 'synthetic-docker-image');
      return command === 'docker' && args[0] === 'image' ? `${options.platform ?? 'linux/amd64'}\n` : '';
    };
    return { root, commands, run };
  }

  it('builds once and archives static bytes from that same stopped image container, never stale host output', async () => {
    const { packageWeb } = await import('../scripts/package-web.ts');
    const { root, commands, run } = await fixture();
    try {
      const result = await packageWeb({ root, revision, dirty: true, run });
      expect(commands.map(step => [step.command, step.args[0]])).toEqual([['docker', 'build'], ['docker', 'image'], ['docker', 'create'], ['docker', 'cp'], ['tar', '-czf'], ['docker', 'save'], ['docker', 'rm']]);
      const container = commands.find(step => step.args[0] === 'create')!.args[2];
      expect(container).toMatch(/^ai-notes-web-export-[a-f0-9-]{36}$/);
      const image = commands.find(step => step.command === 'docker' && step.args[0] === 'build')!.args[2];
      expect(image).toMatch(new RegExp(`^ai-notes:web-${revision}-[a-f0-9-]{36}$`));
      expect(commands.find(step => step.args[0] === 'create')?.args).toEqual(['create', '--name', container, image]);
      expect(commands.find(step => step.args[0] === 'cp')?.args).toEqual(['cp', `${container}:/app/apps/web/dist/.`, join(result.output, 'static')]);
      expect(commands.find(step => step.command === 'tar')?.args).toEqual(['-czf', join(result.output, 'ai-notes-web-static.tar.gz'), '-C', join(result.output, 'static'), ...(process.platform === 'darwin' ? ['--no-mac-metadata'] : []), '.']);
      expect(commands.at(-1)?.args).toEqual(['rm', container]);
      expect(await readFile(join(result.output, 'ai-notes-web-static.tar.gz'), 'utf8')).toBe('<main>same-image-static</main>');
      expect(await readFile(join(root, 'apps/web/dist/index.html'), 'utf8')).toBe('stale-host-build');
      const { readdir } = await import('node:fs/promises');
      expect((await readdir(result.output)).sort()).toEqual(['SHA256SUMS', 'ai-notes-web-image.tar', 'ai-notes-web-static.tar.gz', 'manifest.json']);
      const manifest = JSON.parse(await readFile(join(result.output, 'manifest.json'), 'utf8'));
      expect(manifest).toMatchObject({ version: '0.1.0', revision, dirty: true, image, platform: 'linux/amd64', published: false });
      expect(JSON.stringify(manifest)).not.toContain('SYNTHETIC_PRIVATE_VALUE');
      const sums = await readFile(join(result.output, 'SHA256SUMS'), 'utf8');
      for (const file of ['ai-notes-web-static.tar.gz', 'ai-notes-web-image.tar', 'manifest.json']) {
        expect(sums).toContain(`${createHash('sha256').update(await readFile(join(result.output, file))).digest('hex')}  ${file}\n`);
      }
      expect(sums.trim().split('\n')).toHaveLength(3);
      expect(resolve(result.output).startsWith(join(root, 'dist', 'web-package-'))).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('keeps same-revision concurrent exports bound to their own image bytes', async () => {
    const { packageWeb } = await import('../scripts/package-web.ts');
    const { root, run: baseRun } = await fixture();
    const images = new Map<string, string>();
    const containers = new Map<string, string>();
    let firstContainer = '';
    let created!: () => void; let built!: () => void;
    const firstCreated = new Promise<void>(resolve => { created = resolve; });
    const secondBuilt = new Promise<void>(resolve => { built = resolve; });
    let builds = 0;
    const run = async (command: string, args: string[]) => {
      if (command === 'docker' && args[0] === 'build') {
        images.set(args[2], `image-${++builds}`);
        if (builds === 2) built();
      }
      if (command === 'docker' && args[0] === 'create') {
        containers.set(args[2], images.get(args[3])!);
        if (!firstContainer) { firstContainer = args[2]; created(); }
      }
      if (command === 'docker' && args[0] === 'cp' && args[1].startsWith(`${firstContainer}:`)) await secondBuilt;
      const result = await baseRun(command, args);
      if (command === 'docker' && args[0] === 'cp') await writeFile(join(args[2], 'index.html'), containers.get(args[1].split(':')[0])!);
      if (command === 'docker' && args[0] === 'save') await writeFile(args[2], images.get(args[3])!);
      return result;
    };
    try {
      const first = packageWeb({ root, revision, dirty: true, run });
      await firstCreated;
      const results = await Promise.all([first, packageWeb({ root, revision, dirty: true, run })]);
      const tags = [];
      for (const result of results) {
        expect(await readFile(join(result.output, 'ai-notes-web-static.tar.gz'), 'utf8')).toBe(await readFile(join(result.output, 'ai-notes-web-image.tar'), 'utf8'));
        tags.push(JSON.parse(await readFile(join(result.output, 'manifest.json'), 'utf8')).image);
      }
      expect(new Set(tags).size).toBe(2);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('rejects invalid revisions before running any process', async () => {
    const { packageWeb } = await import('../scripts/package-web.ts');
    let ran = false;
    await expect(packageWeb({ root: process.cwd(), revision: 'main; private', dirty: false, run: async () => { ran = true; return ''; } })).rejects.toThrow('revision');
    expect(ran).toBe(false);
  });

  it.each(['symlink', 'secret'] as const)('rejects extracted %s outputs before archiving, removes only its container and discards partial output', async invalid => {
    const { packageWeb } = await import('../scripts/package-web.ts');
    const { root, commands, run } = await fixture({ invalid });
    try {
      await expect(packageWeb({ root, revision, dirty: false, run })).rejects.toThrow('regular public build');
      expect(commands.map(step => step.args[0])).toEqual(['build', 'image', 'create', 'cp', 'rm']);
      expect(commands.at(-1)?.args).toEqual(['rm', commands.find(step => step.args[0] === 'create')?.args[2]]);
      const { readdir } = await import('node:fs/promises');
      expect(await readdir(join(root, 'dist'))).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(['cp', 'tar', 'save', 'rm'])('does not leave successful-looking output after %s failure and always attempts exact cleanup', async fail => {
    const { packageWeb } = await import('../scripts/package-web.ts');
    const { root, commands, run } = await fixture({ fail });
    try {
      await expect(packageWeb({ root, revision, dirty: false, run })).rejects.toThrow(`synthetic ${fail} failure`);
      expect(commands.at(-1)?.args).toEqual(['rm', commands.find(step => step.args[0] === 'create')?.args[2]]);
      expect(commands.filter(step => step.args[0] === 'rm')).toHaveLength(1);
      const { readdir } = await import('node:fs/promises');
      expect(await readdir(join(root, 'dist'))).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('does not remove a container when create fails', async () => {
    const { packageWeb } = await import('../scripts/package-web.ts');
    const { root, commands, run } = await fixture({ fail: 'create' });
    try {
      await expect(packageWeb({ root, revision, dirty: false, run })).rejects.toThrow('synthetic create failure');
      expect(commands.map(step => step.args[0])).toEqual(['build', 'image', 'create']);
      const { readdir } = await import('node:fs/promises');
      expect(await readdir(join(root, 'dist'))).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('rejects unsupported image platforms before creating a container', async () => {
    const { packageWeb } = await import('../scripts/package-web.ts');
    const { root, commands, run } = await fixture({ platform: 'windows/amd64' });
    try {
      await expect(packageWeb({ root, revision, dirty: false, run })).rejects.toThrow('Only Linux');
      expect(commands.map(step => step.args[0])).toEqual(['build', 'image']);
      const { readdir } = await import('node:fs/promises');
      expect(await readdir(join(root, 'dist'))).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
