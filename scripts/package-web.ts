import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export type WebCommand = (command: string, args: string[]) => Promise<string>;
const project = fileURLToPath(new URL('..', import.meta.url));
const execute = promisify(execFile);
const deliveryFiles = ['ai-notes-web-static.tar.gz', 'ai-notes-web-image.tar', 'manifest.json'];

function packageEnvironment(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { AI_NOTES_ENABLE_MODEL: '0', LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false' };
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'CI']) if (parent[key] !== undefined) env[key] = parent[key];
  return env;
}
async function validatePublicBuild(directory: string): Promise<void> {
  if (!(await lstat(directory)).isDirectory()) throw new Error('Web artifacts must be a regular public build');
  for (const entry of await readdir(directory)) {
    const target = join(directory, entry);
    const info = await lstat(target);
    if (entry.startsWith('.') || /\.(?:pem|key)$/i.test(entry) || info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) throw new Error('Web artifacts must be a regular public build');
    if (info.isDirectory()) await validatePublicBuild(target);
  }
}
async function checksum(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
export async function packageWeb(options: { root: string; revision: string; dirty: boolean; run?: WebCommand }): Promise<{ output: string }> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(options.revision)) throw new Error('A full lowercase Git revision is required');
  const root = resolve(options.root);
  const env = packageEnvironment(process.env);
  const run: WebCommand = options.run ?? (async (command, args) => {
    const result = await execute(command, args, { cwd: root, env, timeout: 600_000, signal: AbortSignal.timeout(600_000), maxBuffer: 16 * 1024 * 1024 });
    if (result.stderr) process.stderr.write(result.stderr);
    return result.stdout;
  });
  const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) throw new Error('A package version is required');
  await mkdir(join(root, 'dist'), { recursive: true });
  const output = await mkdtemp(join(root, 'dist', 'web-package-'));
  const attempt = randomUUID();
  const image = `ai-notes:web-${options.revision}-${attempt}`;
  try {
    await run('docker', ['build', '--tag', image, '--file', join(root, 'Dockerfile'), root]);
    const platform = (await run('docker', ['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', image])).trim();
    if (!/^linux\/(?:amd64|arm64)$/.test(platform)) throw new Error('Only Linux amd64/arm64 Web service images are supported');
    const web = join(output, 'static');
    const container = `ai-notes-web-export-${attempt}`;
    await mkdir(web);
    await run('docker', ['create', '--name', container, image]);
    try {
      await run('docker', ['cp', `${container}:/app/apps/web/dist/.`, web]);
      await validatePublicBuild(web);
      if (!(await lstat(join(web, 'index.html'))).isFile()) throw new Error('Web artifacts must be a regular public build');
      await run('tar', ['-czf', join(output, deliveryFiles[0]), '-C', web, ...(process.platform === 'darwin' ? ['--no-mac-metadata'] : []), '.']);
      await run('docker', ['save', '--output', join(output, deliveryFiles[1]), image]);
    } finally { await run('docker', ['rm', container]); }
    await rm(web, { recursive: true });
    await writeFile(join(output, 'manifest.json'), JSON.stringify({ version, revision: options.revision, dirty: options.dirty, image, platform, published: false, files: deliveryFiles.slice(0, 2), staticRequiresSameOriginApi: true, runtimeConfiguration: 'Provide database, stable auth secret, private asset storage and optional model/OAuth credentials only at runtime' }, null, 2));
    const sums = await Promise.all(deliveryFiles.map(async file => `${await checksum(join(output, file))}  ${file}\n`));
    await writeFile(join(output, 'SHA256SUMS'), sums.join(''));
    return { output };
  } catch (error) { await rm(output, { recursive: true, force: true }); throw error; }
}
async function main() {
  if (process.argv.length > 2) throw new Error('Usage: tsx scripts/package-web.ts');
  const env = packageEnvironment(process.env);
  const revision = process.env.GITHUB_SHA ?? (await execute('git', ['rev-parse', 'HEAD'], { cwd: project, env, timeout: 15_000 })).stdout.trim();
  const dirty = Boolean((await execute('git', ['status', '--porcelain'], { cwd: project, env, timeout: 15_000 })).stdout.trim());
  const result = await packageWeb({ root: project, revision, dirty });
  console.log(JSON.stringify({ ...result, published: false, instructions: 'Verify SHA256SUMS; docker load --input ai-notes-web-image.tar; configure runtime environment and persistent database/assets before starting the image. The static archive alone does not include the API.' }, null, 2));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); } catch { console.error('Web packaging failed; no artifact was published or production service changed'); process.exitCode = 1; }
}
