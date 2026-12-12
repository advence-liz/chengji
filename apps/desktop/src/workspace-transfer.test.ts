import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../../api/src/app.ts';
import { ConversationStore } from '../../api/src/conversation-store.ts';
import { PersonalMemoryStore } from '../../api/src/personal-memory.ts';
import { textToDocument, type ConversationWorkingState, type Note } from '../../../packages/core/src/index.ts';
import { backupWorkspace, restoreWorkspace } from './workspace-transfer.ts';
import { transferDesktopData, transferEnvironment } from '../../../scripts/desktop-data.ts';

let directory: string;
beforeEach(async () => { directory = await realpath(await mkdtemp(join(tmpdir(), 'ai-notes-transfer-'))); vi.stubEnv('AI_NOTES_ENABLE_MODEL', '0'); });
afterEach(async () => { vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); });
async function fixture() {
  const profile = join(directory, 'source');
  await mkdir(join(profile, 'workspace', 'postgres'), { recursive: true });
  await mkdir(join(profile, 'workspace', 'assets'));
  await writeFile(join(profile, 'workspace', 'postgres', 'data'), 'closed database');
  await writeFile(join(profile, 'workspace', 'assets', 'image'), Buffer.from([0, 1, 2, 255]));
  const backup = join(directory, 'backup');
  return { profile, backup, destination: join(directory, 'destination') };
}

it('refuses a live orphan runtime before writing backup output, and allows backup only after it exits', async () => {
  const { profile, backup } = await fixture();
  const worker = spawn(process.execPath, ['-e', 'process.stdout.write("ready\\n");setInterval(()=>{},1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await once(worker.stdout!, 'data');
    await writeFile(join(profile, 'runtime-worker.pid'), `${worker.pid}\n`, { mode: 0o600 });
    await expect(backupWorkspace(profile, backup)).rejects.toThrow('runtime');
    await expect(lstat(backup)).rejects.toMatchObject({ code: 'ENOENT' });
    const exited = once(worker, 'exit'); worker.kill(); await exited;
    await expect(backupWorkspace(profile, backup)).resolves.toMatchObject({ version: 1 });
    await expect(lstat(join(backup, 'runtime-worker.pid'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { if (worker.exitCode === null && worker.signalCode === null) { const exited = once(worker, 'exit'); worker.kill(); await exited; } }
});

it('copies only workspace data and verifies complete checksums before restoring to a new workspace', async () => {
  const { profile, backup, destination } = await fixture();
  await writeFile(join(profile, 'Cookies'), 'synthetic browser session');
  await writeFile(join(profile, '.env'), 'synthetic configuration, not a credential');
  await mkdir(join(profile, 'file-history')); await writeFile(join(profile, 'file-history', 'authorization'), 'synthetic authorization');
  const manifest = await backupWorkspace(profile, backup);
  expect(manifest.files.map(file => file.path)).toEqual(['assets/image', 'postgres/data']);
  await mkdir(destination);
  expect(await restoreWorkspace(backup, destination)).toEqual(manifest);
  expect(await readFile(join(destination, 'workspace', 'assets', 'image'))).toEqual(Buffer.from([0, 1, 2, 255]));
  for (const excluded of ['Cookies', '.env', 'file-history']) await expect(lstat(join(destination, excluded))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(backupWorkspace(profile, backup)).rejects.toMatchObject({ code: 'EEXIST' });
  await expect(restoreWorkspace(backup, destination)).rejects.toThrow('never overwritten');
});

it('refuses restore while a previous worker is alive even before its workspace has been created', async () => {
  const { profile, backup, destination } = await fixture();
  await backupWorkspace(profile, backup);
  await mkdir(destination);
  await writeFile(join(destination, 'runtime-worker.pid'), `${process.pid}\n`);
  await expect(restoreWorkspace(backup, destination)).rejects.toThrow('still active');
  await expect(lstat(join(destination, 'workspace'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each(['checksum', 'traversal', 'absolute', 'duplicate', 'version', 'extra', 'symlink'] as const)('rejects %s before creating a destination workspace', async corruption => {
  const { profile, backup, destination } = await fixture();
  const manifest = await backupWorkspace(profile, backup);
  if (corruption === 'checksum') await writeFile(join(backup, 'workspace', 'assets', 'image'), 'tampered');
  if (corruption === 'traversal') manifest.files[0].path = '../outside';
  if (corruption === 'absolute') manifest.files[0].path = '/outside';
  if (corruption === 'duplicate') manifest.files.push(manifest.files[0]);
  if (corruption === 'version') Object.assign(manifest, { version: 2 });
  if (corruption === 'extra') await writeFile(join(backup, 'unexpected'), 'unlisted');
  if (corruption === 'symlink') await symlink(join(backup, 'manifest.json'), join(backup, 'unexpected-link'));
  await writeFile(join(backup, 'manifest.json'), JSON.stringify(manifest));
  await mkdir(destination);
  await expect(restoreWorkspace(backup, destination)).rejects.toThrow();
  await expect(lstat(join(destination, 'workspace'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects nested destinations and source or target symlinks', async () => {
  const { profile, backup } = await fixture();
  await expect(backupWorkspace(profile, join(profile, 'nested'))).rejects.toThrow('outside');
  await symlink(join(profile, 'workspace', 'postgres', 'data'), join(profile, 'workspace', 'linked'));
  await expect(backupWorkspace(profile, backup)).rejects.toThrow('symbolic links');
  await rm(join(profile, 'workspace', 'linked'));
  await symlink(profile, join(directory, 'source-link'));
  await expect(backupWorkspace(join(directory, 'source-link'), backup)).rejects.toThrow('symbolic links');
  await symlink(directory, join(directory, 'target-link'));
  await expect(backupWorkspace(profile, join(directory, 'target-link', 'backup'))).rejects.toThrow('symbolic links');
});

it('refuses unrecognized workspace configuration files instead of copying them into a backup', async () => {
  const { profile, backup } = await fixture();
  await writeFile(join(profile, 'workspace', '.env'), 'synthetic configuration, not a credential');
  await expect(backupWorkspace(profile, backup)).rejects.toThrow('Unexpected workspace entry');
  await expect(lstat(backup)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each(['configuration-file', 'unknown-directory'] as const)('rejects a %s in a constructed manifest before restoring', async entry => {
  const { profile, backup, destination } = await fixture();
  const manifest = await backupWorkspace(profile, backup);
  if (entry === 'configuration-file') {
    manifest.files[0].path = '.env';
    await writeFile(join(backup, 'workspace', '.env'), Buffer.from([0, 1, 2, 255]));
    await rm(join(backup, 'workspace', 'assets', 'image'));
  } else {
    manifest.directories.push('credentials');
    await mkdir(join(backup, 'workspace', 'credentials'));
  }
  await writeFile(join(backup, 'manifest.json'), JSON.stringify(manifest));
  await mkdir(destination);
  await expect(restoreWorkspace(backup, destination)).rejects.toThrow('Unexpected workspace entry');
  await expect(lstat(join(destination, 'workspace'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each(['checksum', 'unlisted', 'symlink', 'hardlink', 'configuration', 'traversal'] as const)('rejects %s corruption of library originals before creating a restored workspace', async corruption => {
  const { profile, backup, destination } = await fixture();
  const key = randomUUID();
  await mkdir(join(profile, 'workspace', 'library'));
  await writeFile(join(profile, 'workspace', 'library', key), Buffer.from([0, 255, 3, 128]));
  const manifest = await backupWorkspace(profile, backup);
  const original = join(backup, 'workspace', 'library', key);
  if (corruption === 'checksum') await writeFile(original, 'tampered');
  if (corruption === 'unlisted') await writeFile(join(backup, 'workspace', 'library', randomUUID()), 'unlisted');
  if (corruption === 'symlink' || corruption === 'hardlink') {
    await rm(original);
    const source = join(backup, 'workspace', 'assets', 'image');
    if (corruption === 'symlink') await symlink(source, original);
    else await link(source, original);
  }
  if (corruption === 'configuration' || corruption === 'traversal') {
    const entry = manifest.files.find(file => file.path === `library/${key}`)!;
    entry.path = corruption === 'configuration' ? 'library/.env.local' : 'library/../../outside';
  }
  await writeFile(join(backup, 'manifest.json'), JSON.stringify(manifest));
  await mkdir(destination);
  await expect(restoreWorkspace(backup, destination)).rejects.toThrow();
  await expect(lstat(join(destination, 'workspace'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('does not propagate model, database, auth, Node injection or tracing credentials into the migration process', () => {
  const env = transferEnvironment({ PATH: '/fixture/bin', HOME: '/fixture/home', DEEPSEEK_API_KEY: 'synthetic-model', ANTHROPIC_API_KEY: 'synthetic-provider', AI_NOTES_DATABASE_URL: 'synthetic-db', NODE_OPTIONS: '--require=synthetic', AI_NOTES_DESKTOP_SERVICE_URL: 'https://untrusted.invalid', LANGCHAIN_TRACING: '1' });
  expect(env).toEqual({ PATH: '/fixture/bin', HOME: '/fixture/home', AI_NOTES_ENABLE_MODEL: '0', LANGSMITH_TRACING: 'false', LANGSMITH_TRACING_V2: 'false', LANGCHAIN_TRACING_V2: 'false', OTEL_ENABLED: 'false', LANGSMITH_OTEL_ENABLED: 'false', LANGCHAIN_OTEL_ENABLED: 'false' });
});

it('rejects restoring into an existing profile before launching an application', async () => {
  const { profile, backup } = await fixture();
  await expect(transferDesktopData(['restore', '--app', '/unused.app', '--profile', profile, '--from', backup])).rejects.toThrow('must not exist');
});

it('preserves a real closed PGlite database, original versions, append/undo receipts, checkpoint, private binary asset and personal memory across new directories', async () => {
  const profile = join(directory, 'source'); const restoredProfile = join(directory, 'restored');
  const origin = { origin: 'app://notes' }; const userId = 'desktop-local'; const conversationId = randomUUID(); const assetId = randomUUID(); const objectKey = randomUUID();
  let database: PGlite | undefined; let pool: Pool | undefined; let app: Awaited<ReturnType<typeof createApp>> | undefined;
  async function open(profile: string) {
    const dataDir = join(profile, 'workspace');
    await mkdir(dataDir, { recursive: true });
    database = new PGlite(join(dataDir, 'postgres')); await database.waitReady;
    pool = new Pool({ ...createPgConfig(database), max: 1, idleTimeoutMillis: 0 });
    app = await createApp({ pool, dataDir, localIdentity: { id: userId, name: 'Migration fixture', email: 'local@device.invalid' } });
  }
  async function close() { await app?.close(); app = undefined; await pool?.end(); pool = undefined; await database?.close(); database = undefined; }
  try {
    await open(profile);
    const note = (await app!.inject({ method: 'POST', url: '/api/notes', headers: origin, payload: { title: 'Private source', document: textToDocument('Original content') } })).json<Note>();
    const store = new ConversationStore(pool!);
    const claim = (await store.claim(userId, conversationId, { requestId: randomUUID(), content: 'Append fixture content' }, { noteId: note.id }))!;
    const state: ConversationWorkingState = { summary: 'Synthetic progress', conditions: { destination: 'Kyoto' }, progress: 'Recorded', recent: [], throughMessageId: null };
    await store.complete(userId, conversationId, claim, { content: 'Append fixture receipt', noteAction: { kind: 'append', document: textToDocument('New paragraph'), summary: 'Synthetic addition' } }, state);
    await store.undoAppend(userId, conversationId, claim.assistantId);
    const memory = await new PersonalMemoryStore(pool!).create(userId, { key: 'Synthetic travel preference', value: 'Museums' });
    const bytes = Buffer.from([137, 80, 78, 71, 0, 255]);
    await pool!.query('INSERT INTO assets(id,user_id,name,mime,size,object_key) VALUES($1,$2,$3,$4,$5,$6)', [assetId, userId, 'fixture.png', 'image/png', bytes.length, objectKey]);
    await writeFile(join(profile, 'workspace', 'assets', objectKey), bytes);
    const original = Buffer.from([37, 80, 68, 70, 45, 49, 46, 55, 10, 0, 255, 128]);
    const boundary = `migration-${randomUUID()}`;
    const uploaded = await app!.inject({ method: 'POST', url: '/api/library/files', headers: { ...origin, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="private-reference.pdf"\r\nContent-Type: application/pdf\r\n\r\n`), original, Buffer.from(`\r\n--${boundary}--\r\n`)]) });
    expect(uploaded.statusCode, uploaded.body).toBe(201);
    const libraryFile = uploaded.json<{ id: string }>();
    const libraryRow = await pool!.query('SELECT object_key FROM library_files WHERE id=$1', [libraryFile.id]);
    const libraryPath = `library/${String(libraryRow.rows[0].object_key)}`;
    expect(await readFile(join(profile, 'workspace', libraryPath))).toEqual(original);
    const expectedNote = (await app!.inject({ url: `/api/notes/${note.id}`, headers: origin })).json<Note>();
    const expectedMessages = await store.detail(userId, conversationId);
    await close();
    const backup = join(directory, 'backup');
    const manifest = await backupWorkspace(profile, backup);
    expect(manifest.directories).toContain('library');
    expect(manifest.files).toContainEqual(expect.objectContaining({ path: libraryPath, size: original.length }));
    expect(await readFile(join(backup, 'workspace', libraryPath))).toEqual(original);
    await mkdir(restoredProfile); await restoreWorkspace(backup, restoredProfile);
    expect(await readFile(join(restoredProfile, 'workspace', libraryPath))).toEqual(original);
    await open(restoredProfile);
    expect((await app!.inject({ url: `/api/notes/${note.id}`, headers: origin })).json()).toEqual(expectedNote);
    expect((await app!.inject({ url: `/api/notes/${note.id}/versions`, headers: origin })).json()).toHaveLength(3);
    expect(await new ConversationStore(pool!).detail(userId, conversationId)).toEqual(expectedMessages);
    expect(expectedMessages.messages[1].noteChange).toMatchObject({ kind: 'append', undoneBy: 'user' });
    expect((await new ConversationStore(pool!).workingState(userId, conversationId)).state).toEqual(state);
    expect(await new PersonalMemoryStore(pool!).list(userId)).toEqual([memory]);
    expect((await app!.inject({ url: `/api/assets/${assetId}`, headers: origin })).rawPayload).toEqual(bytes);
    expect((await app!.inject({ url: `/api/library/files/${libraryFile.id}`, headers: origin })).json()).toEqual(uploaded.json());
    const downloaded = await app!.inject({ url: `/api/library/files/${libraryFile.id}/content`, headers: origin });
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.rawPayload).toEqual(original);
    expect(expectedNote).toMatchObject({ revision: 3, document: textToDocument('Original content') });
  } finally { await close(); }
}, 60_000);
