import { createHash } from 'node:crypto';
import { constants, lstatSync, readFileSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

export const runtimePidFile = (profile: string) => join(profile, 'runtime-worker.pid');
export function assertRuntimeStopped(profile: string) {
  const marker = runtimePidFile(profile);
  let value: string;
  try {
    const stat = lstatSync(marker);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32) throw new Error('Invalid runtime PID marker');
    value = readFileSync(marker, 'utf8');
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  if (!/^[1-9]\d*\n?$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('Invalid runtime PID marker');
  try { process.kill(Number(value), 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return; throw new Error('Cannot confirm previous runtime has stopped'); }
  throw new Error('Previous runtime is still active; wait for it to exit');
}


const manifestSchema = z.object({
  format: z.literal('ai-notes-desktop-workspace'), version: z.literal(1), database: z.literal('pglite-0.6.3'),
  directories: z.array(z.string().min(1).max(4096)).min(1).max(100_000),
  files: z.array(z.object({ path: z.string().min(1).max(4096), size: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).min(1).max(100_000),
}).strict();
type Manifest = z.infer<typeof manifestSchema>;
const fail = (message: string): never => { throw new Error(message); };

async function safeAncestors(input: string, missing = false) {
  let current = resolve(input);
  while (true) {
    const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => { if (missing && error.code === 'ENOENT') return null; throw error; });
    if (stat?.isSymbolicLink()) fail('Workspace transfer refuses symbolic links');
    if (stat && current !== resolve(input) && !stat.isDirectory()) fail('Workspace transfer requires real directories');
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}
function filePath(value: string) {
  if (isAbsolute(value) || value.includes('\\') || value.split('/').some(segment => !segment || segment === '.' || segment === '..')) fail('Invalid backup relative path');
  return value;
}
function workspacePath(value: string) {
  filePath(value);
  if (!['postgres', 'assets', 'library'].includes(value.split('/')[0]) || value.split('/').some(part => part === '.env' || part.startsWith('.env.'))) fail('Unexpected workspace entry; only database, assets and library originals are transferable');
  return value;
}
async function listFiles(directory: string, prefix = '', directories: string[] = []): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    filePath(name);
    if (entry.isDirectory()) { directories.push(name); result.push(...await listFiles(join(directory, entry.name), name, directories)); }
    else if (entry.isFile()) result.push(name);
    else fail('Workspace transfer refuses symbolic links and special files');
    if (result.length > 100_000 || directories.length > 100_000) fail('Workspace contains too many entries');
  }
  return result.sort();
}
async function fingerprint(file: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1) fail('Workspace transfer requires regular non-linked files');
  const descriptor = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  const hash = createHash('sha256');
  let size = 0;
  try {
    for await (const bytes of descriptor.createReadStream({ autoClose: false })) { signal?.throwIfAborted(); hash.update(bytes); size += bytes.length; }
  } finally { await descriptor.close(); }
  if (size !== stat.size) fail('Workspace file changed during transfer');
  return { size, sha256: hash.digest('hex') };
}
async function exclusiveCopy(source: string, target: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await copyFile(source, target, constants.COPYFILE_EXCL);
  await chmod(target, 0o600);
  return fingerprint(target, signal);
}

export async function backupWorkspace(profile: string, destination: string, signal?: AbortSignal): Promise<Manifest> {
  const source = resolve(profile, 'workspace');
  const output = resolve(destination);
  await safeAncestors(source); await safeAncestors(output, true);
  assertRuntimeStopped(resolve(profile));
  const nested = relative(resolve(profile), output);
  if (nested === '' || (!nested.startsWith(`..${sep}`) && nested !== '..' && !isAbsolute(nested))) fail('Backup must be outside the source profile');
  if (!(await lstat(join(source, 'postgres'))).isDirectory()) fail('No desktop database workspace to back up');
  const directories: string[] = [];
  const files = await listFiles(source, '', directories);
  for (const directory of directories) workspacePath(directory);
  for (const file of files) { workspacePath(file); if (!file.includes('/')) fail('Unexpected workspace entry; data roots must be directories'); }
  if (!files.some(file => file.startsWith('postgres/'))) fail('No desktop database workspace to back up');
  await mkdir(output, { mode: 0o700 });
  for (const directory of directories) await mkdir(join(output, 'workspace', directory), { recursive: true, mode: 0o700 });
  const manifest: Manifest = { format: 'ai-notes-desktop-workspace', version: 1, database: 'pglite-0.6.3', directories: directories.sort(), files: [] };
  for (const path of files) {
    const original = await fingerprint(join(source, path), signal);
    const saved = await exclusiveCopy(join(source, path), join(output, 'workspace', path), signal);
    if (original.size !== saved.size || original.sha256 !== saved.sha256) fail('Workspace changed during backup');
    manifest.files.push({ path, ...saved });
  }
  manifestSchema.parse(manifest);
  signal?.throwIfAborted();
  await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600 });
  return manifest;
}

export async function restoreWorkspace(backup: string, profile: string, signal?: AbortSignal): Promise<Manifest> {
  const source = resolve(backup);
  const destination = resolve(profile, 'workspace');
  await safeAncestors(source); await safeAncestors(destination, true);
  assertRuntimeStopped(resolve(profile));
  const existing = await lstat(destination).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
  if (existing) fail('Restore requires a new workspace; existing data is never overwritten');
  const manifestFile = join(source, 'manifest.json');
  const manifestStat = await lstat(manifestFile);
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || manifestStat.size > 32_000_000) fail('Invalid workspace backup manifest');
  const manifest = manifestSchema.parse(JSON.parse(await readFile(manifestFile, 'utf8')));
  const seen = new Set<string>();
  for (const directory of manifest.directories) { workspacePath(directory); if (seen.has(directory)) fail('Duplicate backup path'); seen.add(directory); }
  for (const file of manifest.files) { workspacePath(file.path); if (!file.path.includes('/')) fail('Unexpected workspace entry; data roots must be directories'); if (seen.has(file.path)) fail('Duplicate backup path'); seen.add(file.path); }
  const directories: string[] = [];
  const paths = await listFiles(source, '', directories);
  const expected = ['manifest.json', ...manifest.files.map(file => `workspace/${file.path}`)].sort();
  const expectedDirectories = ['workspace', ...manifest.directories.map(path => `workspace/${path}`)].sort();
  if (JSON.stringify(paths) !== JSON.stringify(expected) || JSON.stringify(directories.sort()) !== JSON.stringify(expectedDirectories) || !manifest.files.some(file => file.path.startsWith('postgres/'))) fail('Backup files do not match the manifest');
  for (const file of manifest.files) {
    const actual = await fingerprint(join(source, 'workspace', file.path), signal);
    if (actual.size !== file.size || actual.sha256 !== file.sha256) fail('Backup checksum mismatch');
  }
  signal?.throwIfAborted();
  await mkdir(destination, { mode: 0o700 });
  for (const directory of manifest.directories) await mkdir(join(destination, directory), { recursive: true, mode: 0o700 });
  for (const file of manifest.files) {
    const actual = await exclusiveCopy(join(source, 'workspace', file.path), join(destination, file.path), signal);
    if (actual.size !== file.size || actual.sha256 !== file.sha256) fail('Backup changed during restore; new workspace is incomplete');
  }
  return manifest;
}
