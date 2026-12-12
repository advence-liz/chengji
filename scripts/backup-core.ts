import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, join, parse, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { Client, type ClientConfig } from 'pg';
import { z } from 'zod';
import { databaseConnectionOptions } from '../apps/api/src/database-config.ts';

export type BackupOptions = { databaseUrl: string; dataDir: string; outputDir: string; container?: string; timeoutMs?: number; signal?: AbortSignal };
export type RestoreOptions = { databaseUrl: string; backupDir: string; targetDatabase: string; targetDataDir: string; container?: string; timeoutMs?: number; signal?: AbortSignal };
type Result = { files: number; bytes: number };
const objectKey = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const restoreDatabase = /^ai_notes_restore_[0-9a-f]{32}$/;
const restoreDirectory = /^ai-notes-restore-[0-9a-f]{32}$/;
const fileSchema = z.object({ path: z.string().max(200), size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
type FileRecord = z.infer<typeof fileSchema>;
const manifestSchema = z.object({
  version: z.literal(1),
  consistency: z.literal('postgres-exported-snapshot+referenced-immutable-assets'),
  snapshot: z.string().regex(/^[0-9A-Fa-f]+-[0-9A-Fa-f]+-\d+$/),
  createdAt: z.iso.datetime(),
  files: z.array(fileSchema).min(1).max(100_000),
}).strict();
class SafeError extends Error {}
function fail(message: string): never { throw new SafeError(message); }
let active = false;

export function backupConnectionOptions(databaseUrl: string): ClientConfig {
  try {
    const transport = databaseConnectionOptions(databaseUrl);
    const url = new URL(transport.connectionString);
    const database = decodeURIComponent(url.pathname.slice(1));
    if (!/^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$/.test(database)) fail('Database name must be a plain PostgreSQL identifier, not a connection string');
    return { host: url.hostname, port: Number(url.port || 5432), user: decodeURIComponent(url.username) || 'postgres', password: decodeURIComponent(url.password), database, ssl: transport.ssl ?? false, enableChannelBinding: transport.enableChannelBinding };
  } catch (error) { if (error instanceof SafeError) throw error; fail('Invalid database configuration; use a direct PostgreSQL connection with supported TLS parameters'); }
}

type Operation = { signal: AbortSignal; remaining(): number; config: ClientConfig; client: Client; container?: string };
async function operation<T>(options: { databaseUrl: string; container?: string; timeoutMs?: number; signal?: AbortSignal }, action: (context: Operation) => Promise<T>): Promise<T> {
  if (active) fail('A backup/restore operation is already active in this process');
  const timeout = options.timeoutMs ?? 120_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 1_800_000) fail('Timeout must be between 1 and 1800000 milliseconds');
  if (options.container && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(options.container)) fail('Invalid PostgreSQL container name');
  const config = backupConnectionOptions(options.databaseUrl);
  const signal = AbortSignal.any([AbortSignal.timeout(timeout), ...(options.signal ? [options.signal] : [])]);
  const deadline = Date.now() + timeout;
  const remaining = () => { signal.throwIfAborted(); return Math.max(1, deadline - Date.now()); };
  const client = new Client({ ...config, connectionTimeoutMillis: Math.min(5000, timeout), query_timeout: timeout, statement_timeout: timeout, lock_timeout: Math.min(5000, timeout), idle_in_transaction_session_timeout: timeout });
  client.on('error', () => { /* Errors are reported below, never with connection details. */ });
  const abort = () => { void client.end().catch(() => {}); };
  active = true;
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    return await action({ signal, remaining, config, client, container: options.container });
  } catch (error) {
    if (signal.aborted) fail('Backup/restore cancelled or wall-clock timeout exceeded; new restore targets may be incomplete');
    if (error instanceof SafeError) throw error;
    // pg, filesystem and child-process exceptions can contain secrets or SQL/data.
    fail('Backup/restore failed; check local PostgreSQL tools, permissions and input files. New restore targets may be incomplete');
  } finally {
    signal.removeEventListener('abort', abort);
    await client.end().catch(() => {});
    active = false;
  }
}

/** Reject symlinks in every existing component, not just the leaf. Parents must exist. */
async function safePath(input: string, leaf: 'directory' | 'file' | 'new'): Promise<string> {
  const path = resolve(input);
  const root = parse(path).root;
  const parts = path.slice(root.length).split('/').filter(Boolean);
  let current = root;
  for (let index = 0; index < parts.length; index++) {
    current = join(current, parts[index]);
    let info;
    try { info = await lstat(current); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && index === parts.length - 1 && leaf === 'new') return path;
      fail('Required asset/file or parent directory is missing');
    }
    if (info.isSymbolicLink()) fail('Symbolic links are not allowed in backup/restore paths');
    if (index < parts.length - 1 || leaf === 'directory') {
      if (!info.isDirectory()) fail('Expected a real directory');
    } else if (leaf === 'new') fail('Destination already exists; refusing to overwrite');
    else if (!info.isFile()) fail('Expected a regular file');
  }
  if (leaf === 'new') fail('Destination already exists; refusing to overwrite');
  return path;
}

/** Stream serially with O_NOFOLLOW; detect changes while reading immutable originals. */
async function inspectFile(path: string, context: Operation, destination?: string): Promise<Omit<FileRecord, 'path'>> {
  context.signal.throwIfAborted();
  await safePath(path, 'file');
  const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let output: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const before = await source.stat();
    if (!before.isFile()) fail('Expected a regular asset/file');
    const hash = createHash('sha256'); let size = 0;
    if (destination) {
      await safePath(destination, 'new');
      output = await open(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    }
    // Bounded I/O checks cancellation without retaining FileHandle stream refs.
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      context.signal.throwIfAborted();
      const { bytesRead } = await source.read(buffer);
      if (!bytesRead) break;
      size += bytesRead; hash.update(buffer.subarray(0, bytesRead));
      if (output) {
        let offset = 0;
        while (offset < bytesRead) {
          context.signal.throwIfAborted();
          const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset);
          if (!bytesWritten) fail('Unable to write backup asset/file');
          offset += bytesWritten;
        }
      }
    }
    await output?.sync();
    const after = await source.stat();
    if (before.size !== size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) fail('Asset/file changed while reading; immutable originals are required');
    context.signal.throwIfAborted();
    return { size, sha256: hash.digest('hex') };
  } finally { await output?.close(); await source.close(); }
}

async function pgTool(context: Operation, tool: 'pg_dump' | 'pg_restore', args: string[], file: string, database: string) {
  const remaining = context.remaining();
  const config = context.config;
  const applicationName = `ai-notes-backup-${randomUUID()}`;
  const env: NodeJS.ProcessEnv = {
    // Do not inherit app secrets, PG service files/options or a different PGDATABASE.
    PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C',
    PGHOST: context.container ? '127.0.0.1' : String(config.host),
    PGPORT: context.container ? '5432' : String(config.port),
    PGUSER: String(config.user), PGPASSWORD: String(config.password ?? ''), PGDATABASE: database, PGAPPNAME: applicationName,
    PGSSLMODE: context.container || !config.ssl ? 'disable' : 'verify-full',
    PGCHANNELBINDING: config.enableChannelBinding && !context.container ? 'require' : 'prefer',
    PGCONNECT_TIMEOUT: String(Math.max(1, Math.ceil(Math.min(5000, remaining) / 1000))), PGPASSFILE: '/dev/null',
    PGOPTIONS: `-c statement_timeout=${remaining} -c lock_timeout=${Math.min(5000, remaining)}`,
  };
  const command = context.container ? 'docker' : tool;
  const commandArgs = context.container ? ['exec', '-i', ...Object.keys(env).filter(key => key.startsWith('PG')).flatMap(key => ['-e', key]), context.container, 'timeout', '-s', 'KILL', String(remaining / 1000), tool, ...args] : args;
  const handle = await open(file, tool === 'pg_dump' ? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW : constants.O_RDONLY | constants.O_NOFOLLOW, 0o600);
  try {
    await new Promise<void>((done, reject) => {
      const child = spawn(command, commandArgs, { env, signal: context.signal, killSignal: 'SIGKILL', stdio: tool === 'pg_dump' ? ['ignore', handle.fd, 'ignore'] : [handle.fd, 'ignore', 'ignore'] });
      child.once('error', () => reject(new SafeError('PostgreSQL tool could not run; install matching pg_dump/pg_restore or set AI_NOTES_PG_CONTAINER')));
      child.once('close', code => code === 0 ? done() : reject(new SafeError('PostgreSQL dump/restore tool failed (details suppressed to protect database contents)')));
    });
    if (tool === 'pg_dump') await handle.sync();
    context.signal.throwIfAborted();
  } finally {
    await handle.close();
    if (context.signal.aborted) {
      // Docker CLI cancellation leaves pg_dump alive: kill only this unique session, with container timeout as a race backstop.
      const cleanup = new Client({ ...config, database, connectionTimeoutMillis: 1000, query_timeout: 1000, statement_timeout: 1000 });
      cleanup.on('error', () => {});
      try {
        await cleanup.connect();
        await cleanup.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND application_name=$2 AND pid<>pg_backend_pid()', [database, applicationName]);
      } catch { /* The independent container/libpq timeout still bounds the tool. */ }
      finally { await cleanup.end().catch(() => {}); }
    }
  }
}

async function lock(context: Operation, kind: string) {
  await context.client.connect();
  const result = await context.client.query('SELECT pg_try_advisory_lock(184926, hashtext($1)) AS locked', [`ai-notes:${kind}`]);
  if (!result.rows[0].locked) fail('Another backup/restore operation holds the database lock; try again later');
}
function counts(files: FileRecord[]): Result {
  const bytes = files.reduce((sum, file) => sum + file.size, 0);
  if (!Number.isSafeInteger(bytes)) fail('Backup size exceeds supported range');
  return { files: files.length, bytes };
}

async function referencedLibraryOriginals(client: Client) {
  const tables = (await client.query("SELECT to_regclass('public.library_files') AS files, to_regclass('public.library_file_versions') AS versions")).rows[0];
  if (!tables.files) return [];
  const query = tables.versions
    ? 'SELECT object_key,size FROM library_files UNION SELECT object_key,size FROM library_file_versions ORDER BY object_key'
    : 'SELECT DISTINCT object_key,size FROM library_files ORDER BY object_key';
  return (await client.query<{ object_key: string; size: string }>(query)).rows;
}

export async function backup(options: BackupOptions): Promise<Result> {
  return operation(options, async context => {
    const dataDir = await safePath(options.dataDir, 'directory');
    const assetsDir = await safePath(join(dataDir, 'assets'), 'directory');
    const outputDir = await safePath(options.outputDir, 'new');
    if (outputDir.startsWith(`${dataDir}/`)) fail('Backup destination must be outside the source data directory');
    await lock(context, 'backup');
    // pg_dump and asset rows share one snapshot; originals must remain immutable, with no external deletion/GC.
    await context.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snapshot = String((await context.client.query('SELECT pg_export_snapshot() AS snapshot')).rows[0].snapshot);
    const library = await referencedLibraryOriginals(context.client);
    const assets = await context.client.query<{ object_key: string; size: string }>('SELECT object_key,size FROM assets ORDER BY object_key');
    await mkdir(outputDir, { mode: 0o700 });
    let complete = false;
    try {
      await mkdir(join(outputDir, 'assets'), { mode: 0o700 });
      await pgTool(context, 'pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--no-password', `--snapshot=${snapshot}`], join(outputDir, 'database.dump'), String(context.config.database));
      const files: FileRecord[] = [{ path: 'database.dump', ...await inspectFile(join(outputDir, 'database.dump'), context) }];
      for (const [directory, originals] of [['assets', assets.rows], ['library', library]] as const) {
        if (directory === 'library' && originals.length) await mkdir(join(outputDir, directory), { mode: 0o700 });
        for (const original of originals) {
          context.signal.throwIfAborted();
          if (!objectKey.test(original.object_key)) fail('Invalid original object key in database');
          const path = `${directory}/${original.object_key}`;
          const record = await inspectFile(join(directory === 'assets' ? assetsDir : join(dataDir, directory), original.object_key), context, join(outputDir, path));
          if (String(record.size) !== String(original.size)) fail('Original file size does not match database snapshot');
          files.push({ path, ...record });
        }
      }
      await context.client.query('COMMIT');
      context.signal.throwIfAborted();
      const manifest = manifestSchema.parse({ version: 1, consistency: 'postgres-exported-snapshot+referenced-immutable-assets', snapshot, createdAt: new Date().toISOString(), files });
      const result = counts(files);
      await writeFile(join(outputDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600, signal: context.signal });
      complete = true;
      return result;
    } finally {
      // Only the fresh directory this invocation created can be removed.
      if (!complete) await rm(outputDir, { recursive: true, force: true });
    }
  });
}

async function validateBackup(directory: string, context: Operation) {
  await safePath(join(directory, 'manifest.json'), 'file');
  const handle = await open(join(directory, 'manifest.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
  let raw: string;
  try {
    if ((await handle.stat()).size > 16 * 1024 * 1024) fail('Manifest exceeds size limit');
    raw = await handle.readFile({ encoding: 'utf8', signal: context.signal });
  } finally { await handle.close(); }
  let manifest: z.infer<typeof manifestSchema>;
  try { manifest = manifestSchema.parse(JSON.parse(raw)); } catch { fail('Invalid backup manifest'); }
  const paths = new Set<string>();
  for (const file of manifest.files) {
    if (file.path !== 'database.dump' && !/^(?:assets|library)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(file.path)) fail('Unsafe path in backup manifest');
    if (paths.has(file.path)) fail('Duplicate path in backup manifest');
    paths.add(file.path);
  }
  if (!paths.has('database.dump')) fail('Database dump is missing from manifest');
  // Exact inventory excludes links, unexpected directories and accidentally included runtime configuration.
  const entries = await readdir(directory);
  for (const entry of entries) if (!['assets', 'library', 'database.dump', 'manifest.json'].includes(entry)) fail('Unexpected unlisted backup entry');
  for (const name of ['assets', ...(entries.includes('library') ? ['library'] : [])]) {
    await safePath(join(directory, name), 'directory');
    for (const entry of await readdir(join(directory, name))) {
      context.signal.throwIfAborted();
      if (!paths.has(`${name}/${entry}`)) fail('Unexpected unlisted original file');
    }
  }
  for (const file of manifest.files) {
    const actual = await inspectFile(join(directory, file.path), context);
    if (actual.size !== file.size || actual.sha256 !== file.sha256) fail('Backup integrity check failed (size or SHA-256 checksum)');
  }
  counts(manifest.files);
  return manifest;
}

export async function restore(options: RestoreOptions): Promise<Result> {
  return operation(options, async context => {
    if (!restoreDatabase.test(options.targetDatabase)) fail('Target database must be ai_notes_restore_<32 lowercase UUID hex digits>');
    if (!restoreDirectory.test(basename(resolve(options.targetDataDir)))) fail('Target directory must be named ai-notes-restore-<32 lowercase UUID hex digits>');
    if (options.targetDatabase === context.config.database) fail('Target database must not be the connection database');
    const targetDir = await safePath(options.targetDataDir, 'new');
    const backupDir = await safePath(options.backupDir, 'directory');
    if (targetDir.startsWith(`${backupDir}/`)) fail('Target directory must be outside the backup');
    const manifest = await validateBackup(backupDir, context);
    await lock(context, 'restore');
    if ((await context.client.query('SELECT 1 FROM pg_database WHERE datname=$1', [options.targetDatabase])).rowCount) fail('Target database already exists; refusing to overwrite');
    await mkdir(targetDir, { mode: 0o700 });
    let databaseCreated = false;
    let complete = false;
    try {
      await mkdir(join(targetDir, 'assets'), { mode: 0o700 });
      if (manifest.files.some(file => file.path.startsWith('library/'))) await mkdir(join(targetDir, 'library'), { mode: 0o700 });
      // Restore a verified private copy, never a backup file that can change after validation.
      for (const file of manifest.files) {
        const destination = file.path === 'database.dump' ? join(targetDir, '.database.dump') : join(targetDir, file.path);
        const actual = await inspectFile(join(backupDir, file.path), context, destination);
        if (actual.size !== file.size || actual.sha256 !== file.sha256) fail('Backup integrity check failed while staging');
      }
      context.signal.throwIfAborted();
      // Strict identifiers and atomic CREATE prevent existing-target reuse; never --clean or DROP.
      await context.client.query(`CREATE DATABASE "${options.targetDatabase}" TEMPLATE template0`);
      databaseCreated = true;
      await pgTool(context, 'pg_restore', ['--no-owner', '--no-privileges', '--no-tablespaces', '--exit-on-error', '--single-transaction', '--no-password', `--dbname=${options.targetDatabase}`], join(targetDir, '.database.dump'), options.targetDatabase);
      const restored = new Client({ ...context.config, database: options.targetDatabase, connectionTimeoutMillis: Math.min(5000, context.remaining()), query_timeout: context.remaining() });
      restored.on('error', () => {});
      const abort = () => { void restored.end().catch(() => {}); };
      context.signal.addEventListener('abort', abort, { once: true });
      try {
        context.signal.throwIfAborted();
        await restored.connect();
        const assets = await restored.query<{ object_key: string; size: string }>('SELECT object_key,size FROM assets');
        const originals = new Map(manifest.files.filter(file => file.path.startsWith('assets/')).map(file => [file.path.slice(7), file]));
        if (assets.rows.length !== originals.size || assets.rows.some(asset => !objectKey.test(asset.object_key) || String(originals.get(asset.object_key)?.size) !== String(asset.size))) fail('Restored snapshot assets do not match the backup manifest');
        const library = await referencedLibraryOriginals(restored);
        const libraryOriginals = new Map(manifest.files.filter(file => file.path.startsWith('library/')).map(file => [file.path.slice(8), file]));
        if (library.length !== libraryOriginals.size || library.some(file => !objectKey.test(file.object_key) || String(libraryOriginals.get(file.object_key)?.size) !== String(file.size))) fail('Restored snapshot library originals do not match the backup manifest');
      } finally {
        context.signal.removeEventListener('abort', abort);
        await restored.end().catch(() => {});
      }
      context.signal.throwIfAborted();
      await rm(join(targetDir, '.database.dump'));
      complete = true;
      return counts(manifest.files);
    } finally {
      if (!complete && !databaseCreated) await rm(targetDir, { recursive: true, force: true });
      // Post-CREATE failures leave new UUID targets for inspection; never auto-DROP.
    }
  });
}

export function cliArguments(argv: string[], allowed: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index]; const value = argv[index + 1];
    if (!allowed.includes(key) || result[key] !== undefined || !value || value.startsWith('--')) fail('Invalid CLI arguments; use --help');
    result[key] = value;
  }
  return result;
}
export function required(value: string | undefined, name: string): string { if (!value) fail(`${name} is required`); return value; }
export function safeFailure(error: unknown): string { return error instanceof SafeError ? error.message : 'Backup/restore failed (details suppressed)'; }
export function cliSignal() {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort); process.once('SIGTERM', abort);
  return { signal: controller.signal, dispose() { process.off('SIGINT', abort); process.off('SIGTERM', abort); } };
}
