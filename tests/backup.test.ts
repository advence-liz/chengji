import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile, mkdir, symlink, readdir, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../apps/api/src/app.ts';
import { ConversationStore } from '../apps/api/src/conversation-store.ts';
import { registerConversationRoutes } from '../apps/api/src/conversation-routes.ts';
import { backup, restore, backupConnectionOptions } from '../scripts/backup-core.ts';
import { textToDocument, type Note } from '../packages/core/src/index.ts';

const uuid = () => randomUUID().replaceAll('-', '');
const sourceDatabase = `backup_test_${uuid()}`;
const adminConnection = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/postgres');
adminConnection.pathname = '/postgres';
const adminUrl = adminConnection.toString();
const sourceUrl = new URL(adminUrl); sourceUrl.pathname = `/${sourceDatabase}`;
const admin = new Pool({ connectionString: adminUrl });
const pool = new Pool({ connectionString: sourceUrl.toString() });
const nativeTools = ['pg_dump', 'pg_restore'].every(tool => spawnSync(tool, ['--version'], { timeout: 5000, stdio: 'ignore' }).status === 0);
const container = process.env.AI_NOTES_BACKUP_CONTAINER || (nativeTools ? undefined : 'ai-notes-dev-postgres-1');
const restoredDatabases = new Set<string>();
let root: string; let dataDir: string; let backupDir: string;
let app: Awaited<ReturnType<typeof createApp>>;
let cookie: string; let userId: string; let note: Note; let conversationId: string;
const email = `backup-${uuid()}@example.test`;
const password = randomUUID();
const secret = randomUUID() + randomUUID();
const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const audio = Buffer.from('RIFF0000WAVEsynthetic-audio-bytes');
let imageUrl: string; let audioUrl: string;
const routes: Parameters<typeof createApp>[0] = { registerRoutes: (instance, services) => registerConversationRoutes(instance, services, async () => { throw new Error('No model is allowed in backup rehearsal'); }) };
function target() {
  const id = uuid(); const targetDatabase = `ai_notes_restore_${id}`;
  restoredDatabases.add(targetDatabase);
  return { databaseUrl: adminUrl, backupDir, targetDatabase, targetDataDir: join(root, `ai-notes-restore-${id}`), container };
}
async function upload(bytes: Buffer, name: string, mime: string) {
  const boundary = `backup-${uuid()}`;
  const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const response = await app.inject({ method: 'POST', url: '/api/assets', headers: { cookie, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ url: string }>().url;
}
async function copyBackup() {
  const outputDir = join(root, `backup-${uuid()}`);
  await backup({ databaseUrl: sourceUrl.toString(), dataDir, outputDir, container });
  return outputDir;
}
async function manifest(directory: string) { return JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')); }
async function changeManifest(directory: string, change: (value: Awaited<ReturnType<typeof manifest>>) => void) {
  const value = await manifest(directory); change(value);
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(value));
}

describe.sequential('consistent PostgreSQL and private attachment backup / safe restore', () => {
  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${sourceDatabase}`);
    root = await mkdtemp(join(await realpath(tmpdir()), 'ai-notes-backup-test-'));
    dataDir = join(root, 'source');
    app = await createApp({ pool, dataDir, authSecret: secret, ...routes });
    await pool.query('CREATE TABLE backup_rehearsal_boundary(id integer PRIMARY KEY)');
    const signup = await app.inject({ method: 'POST', url: '/api/auth/sign-up/email', headers: { origin: 'http://127.0.0.1:4317' }, payload: { email, password, name: 'Synthetic backup user' } });
    expect(signup.statusCode, signup.body).toBe(200);
    cookie = signup.cookies.map((entry) => `${entry.name}=${entry.value}`).join('; ');
    userId = signup.json().user.id;
    imageUrl = await upload(image, 'image.png', 'image/png');
    audioUrl = await upload(audio, 'audio.wav', 'audio/wav');
    const created = await app.inject({ method: 'POST', url: '/api/notes', headers: { cookie }, payload: { title: 'Synthetic backup note', document: { type: 'doc', content: [...textToDocument('Preserve me').content!, { type: 'image', attrs: { src: imageUrl } }, { type: 'audio', attrs: { src: audioUrl } }] } } });
    expect(created.statusCode, created.body).toBe(201); note = created.json<Note>();
    const memory = await app.inject({ method: 'POST', url: '/api/memories', headers: { cookie }, payload: { key: '出发地', value: '上海' } });
    expect(memory.statusCode, memory.body).toBe(201);
    conversationId = randomUUID();
    const conversations = new ConversationStore(pool);
    const claim = await conversations.claim(userId, conversationId, { content: 'Synthetic conversation', requestId: randomUUID() }, { noteId: note.id });
    expect(claim).not.toBeNull();
    // Persist all memory layers without invoking a model or provider.
    await conversations.complete(userId, conversationId, claim!, { content: 'Synthetic answer' }, { summary: 'Synthetic checkpoint summary', conditions: { departure: '上海' }, progress: 'Synthetic progress', recent: [], throughMessageId: claim!.assistantId });
    await writeFile(join(dataDir, 'runtime-config-must-not-be-copied'), 'synthetic-runtime-config-marker');
  }, 60_000);
  afterAll(async () => {
    await app?.close(); await pool.end();
    for (const database of restoredDatabases) await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin.query(`DROP DATABASE IF EXISTS ${sourceDatabase} WITH (FORCE)`); await admin.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('backs up and restores real notes, image/audio bytes, conversation and private memory without changing the source', async () => {
    backupDir = join(root, 'valid-backup');
    const before = (await pool.query('SELECT row_to_json(n) AS value FROM notes n ORDER BY id')).rows;
    const result = await backup({ databaseUrl: sourceUrl.toString(), dataDir, outputDir: backupDir, container });
    expect(result.files).toBe(3); // database.dump and two referenced originals
    const saved = await manifest(backupDir);
    expect(saved.consistency).toBe('postgres-exported-snapshot+referenced-immutable-assets');
    expect(saved.files).toHaveLength(3);
    expect(JSON.stringify(saved)).not.toContain(sourceUrl.toString());
    expect(JSON.stringify(saved)).not.toContain(secret);
    expect((await readdir(backupDir)).sort()).toEqual(['assets', 'database.dump', 'manifest.json']);
    const destination = target();
    expect(await restore(destination)).toMatchObject({ files: 3 });
    const url = new URL(adminUrl); url.pathname = `/${destination.targetDatabase}`;
    const restoredPool = new Pool({ connectionString: url.toString() });
    const restoredApp = await createApp({ pool: restoredPool, dataDir: destination.targetDataDir, authSecret: randomUUID() + randomUUID(), ...routes });
    try {
      const login = await restoredApp.inject({ method: 'POST', url: '/api/auth/sign-in/email', headers: { origin: 'http://127.0.0.1:4317' }, payload: { email, password } });
      expect(login.statusCode, login.body).toBe(200);
      const restoredCookie = login.cookies.map((entry) => `${entry.name}=${entry.value}`).join('; ');
      const headers = { cookie: restoredCookie };
      expect((await restoredApp.inject({ url: `/api/notes/${note.id}`, headers })).json()).toEqual(note);
      expect((await restoredApp.inject({ url: imageUrl, headers })).rawPayload).toEqual(image);
      expect((await restoredApp.inject({ url: audioUrl, headers })).rawPayload).toEqual(audio);
      expect((await restoredApp.inject(imageUrl)).statusCode).toBe(401);
      const memories = await restoredApp.inject({ url: '/api/memories', headers });
      expect(memories.json()).toMatchObject([{ key: '出发地', value: '上海' }]);
      const conversation = await restoredApp.inject({ url: `/api/conversations/${conversationId}`, headers });
      expect(conversation.statusCode, conversation.body).toBe(200);
      expect(conversation.json().messages.map((entry: { content: string }) => entry.content)).toEqual(['Synthetic conversation', 'Synthetic answer']);
      const checkpoint = await restoredApp.inject({ url: `/api/conversations/${conversationId}/working-state`, headers });
      expect(checkpoint.statusCode, checkpoint.body).toBe(200);
      expect(checkpoint.json()).toMatchObject({ summary: 'Synthetic checkpoint summary', conditions: { departure: '上海' }, progress: 'Synthetic progress' });
      expect((await pool.query('SELECT row_to_json(n) AS value FROM notes n ORDER BY id')).rows).toEqual(before);
      expect((await app.inject({ url: imageUrl, headers: { cookie } })).rawPayload).toEqual(image);
    } finally { await restoredApp.close(); await restoredPool.end(); }
  }, 60_000);

  it('runs the local CLIs end to end with environment-only connections and safe reports', async () => {
    const cwd = fileURLToPath(new URL('..', import.meta.url));
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, AI_NOTES_DATABASE_URL: sourceUrl.toString(), AI_NOTES_RESTORE_ADMIN_DATABASE_URL: adminUrl, AI_NOTES_PG_CONTAINER: container };
    const cli = (name: string, args: string[], environment = env) => spawnSync(process.execPath, ['--import', 'tsx', join(cwd, `scripts/${name}.ts`), ...args], { cwd, env: environment, encoding: 'utf8', timeout: 30_000 });
    for (const name of ['backup', 'restore']) {
      const help = cli(name, ['--help']);
      expect(help.status, help.stderr).toBe(0);
      expect(help.stdout).toContain('Usage:');
      expect(cli(name, ['--database-url', 'postgres://synthetic:never-print-this@invalid/ignored']).stderr).not.toContain('never-print-this');
    }
    const output = join(root, `cli-backup-${uuid()}`);
    const saved = cli('backup', ['--output', output, '--data-dir', dataDir]);
    expect(saved.status, saved.stderr).toBe(0);
    expect(JSON.parse(saved.stdout)).toMatchObject({ outputDir: output, files: 3 });
    expect(saved.stdout + saved.stderr).not.toContain(sourceUrl.toString());
    const destination = target();
    const recovered = cli('restore', ['--from', output, '--database', destination.targetDatabase, '--data-dir', destination.targetDataDir]);
    expect(recovered.status, recovered.stderr).toBe(0);
    expect(JSON.parse(recovered.stdout)).toMatchObject({ targetDataDir: destination.targetDataDir, files: 3 });
    const url = new URL(adminUrl); url.pathname = `/${destination.targetDatabase}`;
    const recoveredPool = new Pool({ connectionString: url.toString() });
    try { expect((await recoveredPool.query('SELECT title FROM notes WHERE id=$1', [note.id])).rows[0].title).toBe(note.title); }
    finally { await recoveredPool.end(); }
  }, 60_000);

  it('keeps dump and required originals on the exported snapshot while new attachments and notes commit', async () => {
    const blocker = await pool.connect();
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE backup_rehearsal_boundary IN ACCESS EXCLUSIVE MODE');
    const outputDir = join(root, `snapshot-backup-${uuid()}`);
    const pending = backup({ databaseUrl: sourceUrl.toString(), dataDir, outputDir, container, timeoutMs: 15_000 });
    void pending.catch(() => {});
    let lateNoteId: string;
    try {
      await expect.poll(async () => (await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND query='SELECT object_key,size FROM assets ORDER BY object_key' AND state='idle in transaction'", [sourceDatabase])).rowCount, { timeout: 3000, interval: 10 }).toBe(1);
      const lateAsset = await upload(image, 'after-snapshot.png', 'image/png');
      const created = await app.inject({ method: 'POST', url: '/api/notes', headers: { cookie }, payload: { title: 'Committed after exported snapshot', document: { type: 'doc', content: [{ type: 'image', attrs: { src: lateAsset } }] } } });
      expect(created.statusCode, created.body).toBe(201);
      lateNoteId = created.json<Note>().id;
    } finally { await blocker.query('ROLLBACK'); blocker.release(); }
    expect((await pending).files).toBe(3);
    const destination = { ...target(), backupDir: outputDir };
    await restore(destination);
    const url = new URL(adminUrl); url.pathname = `/${destination.targetDatabase}`;
    const restoredPool = new Pool({ connectionString: url.toString() });
    try {
      expect((await restoredPool.query('SELECT count(*)::int AS count FROM assets')).rows[0].count).toBe(2);
      expect((await restoredPool.query('SELECT 1 FROM notes WHERE id=$1', [lateNoteId!])).rowCount).toBe(0);
      expect((await pool.query('SELECT 1 FROM notes WHERE id=$1', [lateNoteId!])).rowCount).toBe(1);
    } finally { await restoredPool.end(); }
  });

  it('bounds wall-clock time, supports cancellation and rejects a second in-process backup', async () => {
    const blocker = await pool.connect();
    await blocker.query('BEGIN'); await blocker.query('LOCK TABLE backup_rehearsal_boundary IN ACCESS EXCLUSIVE MODE');
    try {
      const controller = new AbortController();
      const outputDir = join(root, `cancelled-backup-${uuid()}`);
      const pending = backup({ databaseUrl: sourceUrl.toString(), dataDir, outputDir, container, signal: controller.signal, timeoutMs: 5000 });
      void pending.catch(() => {});
      await expect.poll(async () => (await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND query='SELECT object_key,size FROM assets ORDER BY object_key' AND state='idle in transaction'", [sourceDatabase])).rowCount, { timeout: 3000, interval: 10 }).toBe(1);
      await expect.poll(async () => (await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND (application_name='pg_dump' OR application_name LIKE 'ai-notes-backup-%') AND wait_event_type='Lock'", [sourceDatabase])).rowCount, { timeout: 3000, interval: 10 }).toBe(1);
      await expect(copyBackup()).rejects.toThrow(/active|lock/i);
      controller.abort();
      await expect(pending).rejects.toThrow(/cancelled|timeout/i);
      await expect.poll(async () => (await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND (application_name='pg_dump' OR application_name LIKE 'ai-notes-backup-%')", [sourceDatabase])).rowCount, { timeout: 1000, interval: 10 }).toBe(0);
      await expect(lstat(outputDir)).rejects.toMatchObject({ code: 'ENOENT' });
      const timeoutDir = join(root, `timeout-backup-${uuid()}`);
      const started = Date.now();
      await expect(backup({ databaseUrl: sourceUrl.toString(), dataDir, outputDir: timeoutDir, container, timeoutMs: 200 })).rejects.toThrow(/timeout|cancelled/i);
      expect(Date.now() - started).toBeLessThan(3000);
      await expect(lstat(timeoutDir)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await blocker.query('ROLLBACK'); blocker.release(); }
  });

  it('rejects existing databases, existing directories, unsafe names, defaults and symlink ancestors', async () => {
    const existing = target();
    await admin.query(`CREATE DATABASE ${existing.targetDatabase}`);
    await expect(restore(existing)).rejects.toThrow(/exist/i);
    await expect(lstat(existing.targetDataDir)).rejects.toMatchObject({ code: 'ENOENT' });
    const directory = target(); await mkdir(directory.targetDataDir);
    await expect(restore(directory)).rejects.toThrow(/exist/i);
    for (const name of ['ainotes', 'postgres', sourceDatabase, 'ai_notes_restore_not-a-uuid']) await expect(restore({ ...target(), targetDatabase: name })).rejects.toThrow(/target/i);
    await expect(restore({ ...target(), targetDataDir: join(root, '.data') })).rejects.toThrow(/target/i);
    const link = join(root, 'linked'); await symlink(root, link);
    await expect(restore({ ...target(), targetDataDir: join(link, `ai-notes-restore-${uuid()}`) })).rejects.toThrow(/symbolic|symlink/i);
  });

  it.each(['database.dump', 'asset'])('rejects corrupted %s before creating a database or directory', async (entry) => {
    const directory = await copyBackup();
    const saved = await manifest(directory);
    const path = entry === 'asset' ? saved.files.find((file: { path: string }) => file.path.startsWith('assets/')).path : entry;
    await writeFile(join(directory, path), 'corrupted');
    const destination = { ...target(), backupDir: directory };
    await expect(restore(destination)).rejects.toThrow(/integrity|size|checksum/i);
    expect((await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [destination.targetDatabase])).rowCount).toBe(0);
    await expect(lstat(destination.targetDataDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['../outside', '/absolute', 'assets/../../outside', 'assets\\outside', 'assets//outside'])('rejects manifest traversal path %s', async (path) => {
    const directory = await copyBackup();
    await changeManifest(directory, (saved) => { saved.files[1].path = path; });
    await expect(restore({ ...target(), backupDir: directory })).rejects.toThrow(/manifest|path/i);
  });

  it('rejects duplicate paths, unlisted files and symlink files', async () => {
    const directory = await copyBackup();
    const original = await readFile(join(directory, 'manifest.json'), 'utf8');
    await changeManifest(directory, (saved) => { saved.files.push(saved.files[1]); });
    await expect(restore({ ...target(), backupDir: directory })).rejects.toThrow(/duplicate|manifest/i);
    await writeFile(join(directory, 'manifest.json'), original);
    await writeFile(join(directory, 'unexpected'), 'unlisted');
    await expect(restore({ ...target(), backupDir: directory })).rejects.toThrow(/unlisted|unexpected/i);
    await rm(join(directory, 'unexpected'));
    const path = (await manifest(directory)).files[1].path;
    await rm(join(directory, path)); await symlink(join(dataDir, 'runtime-config-must-not-be-copied'), join(directory, path));
    await expect(restore({ ...target(), backupDir: directory })).rejects.toThrow(/symbolic|symlink/i);
  });

  it('accepts direct Neon TLS parameters without disabling certificate verification or allowing pooled/override URLs', () => {
    const direct = 'postgresql://synthetic:synthetic@ep-example.eu-central-1.aws.neon.tech/example?sslmode=require&channel_binding=require';
    const options = backupConnectionOptions(direct);
    expect(options).toMatchObject({ host: 'ep-example.eu-central-1.aws.neon.tech', database: 'example', ssl: { rejectUnauthorized: true }, enableChannelBinding: true });
    expect(options.connectionString).toBeUndefined();
    for (const invalid of [direct.replace('ep-example.', 'ep-example-pooler.'), `${direct}&host=other.example.test`, `${direct}&sslcert=/untrusted/cert`, `${direct}&sslmode=disable`]) expect(() => backupConnectionOptions(invalid)).toThrow(/direct|configuration/i);
  });

  it('rejects database-name connection-string injection before touching PostgreSQL', async () => {
    const injected = new URL(sourceUrl);
    injected.pathname = '/dbname=postgres host=invalid.example.test';
    await expect(backup({ databaseUrl: injected.toString(), dataDir, outputDir: join(root, `injected-backup-${uuid()}`), container })).rejects.toThrow(/database name/i);
  });

  it('rejects same-size attachment checksum corruption', async () => {
    const directory = await copyBackup();
    const saved = await manifest(directory);
    const path = saved.files.find((file: { path: string }) => file.path.startsWith('assets/')).path;
    const bytes = await readFile(join(directory, path)); bytes[bytes.length - 1] ^= 255;
    await writeFile(join(directory, path), bytes);
    await expect(restore({ ...target(), backupDir: directory })).rejects.toThrow(/checksum|integrity/i);
  });

  it('rejects a self-consistent manifest that omits an original still referenced by the database', async () => {
    const directory = await copyBackup();
    const saved = await manifest(directory);
    const missing = saved.files.find((file: { path: string }) => file.path.startsWith('assets/'));
    await rm(join(directory, missing.path));
    await changeManifest(directory, (value) => { value.files = value.files.filter((file: { path: string }) => file.path !== missing.path); });
    await expect(restore({ ...target(), backupDir: directory })).rejects.toThrow(/snapshot asset|manifest/i);
  });

  it('fails closed for missing or symlinked source originals and existing backup destinations', async () => {
    const rows = await pool.query('SELECT object_key FROM assets ORDER BY id LIMIT 1');
    const path = join(dataDir, 'assets', rows.rows[0].object_key);
    const original = await readFile(path);
    try {
      await rm(path);
      await expect(copyBackup()).rejects.toThrow(/asset|file/i);
      await symlink(join(dataDir, 'runtime-config-must-not-be-copied'), path);
      await expect(copyBackup()).rejects.toThrow(/symbolic|symlink/i);
    } finally { await rm(path, { force: true }); await writeFile(path, original); }
    await expect(backup({ databaseUrl: sourceUrl.toString(), dataDir, outputDir: backupDir, container })).rejects.toThrow(/exist/i);
  });

  it('preserves library originals on server restore and rejects missing or corrupt library inventory', async () => {
    const boundary = `library-${uuid()}`;
    const bytes = Buffer.from('Private library original 7319');
    const uploaded = await app.inject({ method: 'POST', url: '/api/library/files', headers: { cookie, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="original.txt"\r\nContent-Type: text/plain\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]) });
    expect(uploaded.statusCode, uploaded.body).toBe(201);
    const file = uploaded.json<{ id: string }>();
    const directory = await copyBackup();
    const saved = await manifest(directory);
    const original = saved.files.find((entry: { path: string }) => entry.path.startsWith('library/'));
    expect(original, 'library original must accompany its database row').toBeDefined();
    expect(await readFile(join(directory, original.path))).toEqual(bytes);
    const destination = { ...target(), backupDir: directory };
    await restore(destination);
    const url = new URL(adminUrl); url.pathname = `/${destination.targetDatabase}`;
    const restoredPool = new Pool({ connectionString: url.toString() });
    const restoredApp = await createApp({ pool: restoredPool, dataDir: destination.targetDataDir, authSecret: randomUUID() + randomUUID(), ...routes });
    try {
      const login = await restoredApp.inject({ method: 'POST', url: '/api/auth/sign-in/email', headers: { origin: 'http://127.0.0.1:4317' }, payload: { email, password } });
      expect(login.statusCode, login.body).toBe(200);
      const restoredCookie = login.cookies.map(entry => `${entry.name}=${entry.value}`).join('; ');
      const downloaded = await restoredApp.inject({ url: `/api/library/files/${file.id}/content`, headers: { cookie: restoredCookie } });
      expect(downloaded.statusCode, downloaded.body).toBe(200);
      expect(downloaded.rawPayload).toEqual(bytes);
    } finally { await restoredApp.close(); await restoredPool.end(); }
    await writeFile(join(directory, original.path), Buffer.alloc(bytes.length, 120));
    await expect(restore({ ...target(), backupDir: directory })).rejects.toThrow(/checksum|integrity/i);
    await rm(join(directory, original.path));
    await changeManifest(directory, value => { value.files = value.files.filter((entry: { path: string }) => entry.path !== original.path); });
    await expect(restore({ ...target(), backupDir: directory })).rejects.toThrow(/library|manifest/i);
    const source = join(dataDir, original.path);
    try {
      await rm(source);
      await expect(copyBackup()).rejects.toThrow(/asset|file/i);
    } finally { await writeFile(source, bytes); }
  }, 60_000);

  it('backs up every immutable library revision once, restores historical downloads and rejects incomplete history', async () => {
    const boundary = `library-history-${uuid()}`;
    const originalBytes = Buffer.from('Original historical bytes 7319');
    const editedText = 'Second historical bytes 8420';
    const currentText = 'Current historical bytes 9531';
    const uploaded = await app.inject({ method: 'POST', url: '/api/library/files', headers: { cookie, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="history.txt"\r\nContent-Type: text/plain\r\n\r\n`), originalBytes, Buffer.from(`\r\n--${boundary}--\r\n`)]) });
    expect(uploaded.statusCode, uploaded.body).toBe(201);
    const file = uploaded.json<{ id: string; revision: number }>();
    const edit = await app.inject({ method: 'POST', url: `/api/library/files/${file.id}/content`, headers: { cookie }, payload: { baseRevision: file.revision, text: editedText } });
    expect(edit.statusCode, edit.body).toBe(200);
    const reverted = await app.inject({ method: 'POST', url: `/api/library/files/${file.id}/versions/${file.revision}/restore`, headers: { cookie }, payload: { baseRevision: edit.json().revision } });
    expect(reverted.statusCode, reverted.body).toBe(200);
    const current = await app.inject({ method: 'POST', url: `/api/library/files/${file.id}/content`, headers: { cookie }, payload: { baseRevision: reverted.json().revision, text: currentText } });
    expect(current.statusCode, current.body).toBe(200);
    const versions = (await pool.query<{ object_key: string; revision: number }>('SELECT object_key,revision FROM library_file_versions WHERE file_id=$1 ORDER BY revision', [file.id])).rows;
    expect(versions).toHaveLength(4);
    expect(versions[2].object_key).toBe(versions[0].object_key);
    const keys = new Set(versions.map(version => version.object_key));
    expect(keys.size).toBe(3);
    const directory = await copyBackup();
    const saved = await manifest(directory);
    const historicalFiles = saved.files.filter((entry: { path: string }) => keys.has(entry.path.slice(8)));
    expect(historicalFiles.map((entry: { path: string }) => entry.path).sort(), 'all historical originals must be inventoried, without duplicate restored references').toEqual([...keys].map(key => `library/${key}`).sort());
    const destination = { ...target(), backupDir: directory };
    await restore(destination);
    const url = new URL(adminUrl); url.pathname = `/${destination.targetDatabase}`;
    const restoredPool = new Pool({ connectionString: url.toString() });
    const restoredApp = await createApp({ pool: restoredPool, dataDir: destination.targetDataDir, authSecret: randomUUID() + randomUUID(), ...routes });
    try {
      const login = await restoredApp.inject({ method: 'POST', url: '/api/auth/sign-in/email', headers: { origin: 'http://127.0.0.1:4317' }, payload: { email, password } });
      expect(login.statusCode, login.body).toBe(200);
      const headers = { cookie: login.cookies.map(entry => `${entry.name}=${entry.value}`).join('; ') };
      for (const [index, bytes] of [originalBytes, Buffer.from(editedText), originalBytes, Buffer.from(currentText)].entries()) {
        const download = await restoredApp.inject({ url: `/api/library/files/${file.id}/versions/${versions[index].revision}/content`, headers });
        expect(download.statusCode, download.body).toBe(200);
        expect(download.rawPayload).toEqual(bytes);
        expect(download.headers['content-type']).toContain('application/octet-stream');
      }
      expect((await restoredApp.inject({ url: `/api/library/files/${file.id}/content`, headers })).rawPayload).toEqual(Buffer.from(currentText));
    } finally { await restoredApp.close(); await restoredPool.end(); }
    const historicalPath = `library/${versions[1].object_key}`;
    const historicalBytes = await readFile(join(directory, historicalPath));
    const corrupt = Buffer.from(historicalBytes); corrupt[0] ^= 255;
    await writeFile(join(directory, historicalPath), corrupt);
    await expect(restore({ ...target(), backupDir: directory })).rejects.toThrow(/checksum|integrity/i);
    await rm(join(directory, historicalPath));
    await changeManifest(directory, value => { value.files = value.files.filter((entry: { path: string }) => entry.path !== historicalPath); });
    await expect(restore({ ...target(), backupDir: directory })).rejects.toThrow(/library|manifest/i);
    const source = join(dataDir, historicalPath);
    try {
      await rm(source);
      await expect(copyBackup()).rejects.toThrow(/asset|file/i);
    } finally { await writeFile(source, historicalBytes); }
  }, 60_000);

  it('backs up and restores a legacy snapshot without a library history table', async () => {
    const legacy = { ...target(), backupDir: await copyBackup() };
    await restore(legacy);
    const legacyUrl = new URL(adminUrl); legacyUrl.pathname = `/${legacy.targetDatabase}`;
    const legacyPool = new Pool({ connectionString: legacyUrl.toString() });
    let originals: { object_key: string }[];
    try {
      await legacyPool.query('DROP TABLE library_file_versions');
      originals = (await legacyPool.query<{ object_key: string }>('SELECT DISTINCT object_key FROM library_files ORDER BY object_key')).rows;
    } finally { await legacyPool.end(); }
    const directory = join(root, `legacy-backup-${uuid()}`);
    await backup({ databaseUrl: legacyUrl.toString(), dataDir: legacy.targetDataDir, outputDir: directory, container });
    const saved = await manifest(directory);
    expect(saved.files.filter((entry: { path: string }) => entry.path.startsWith('library/')).map((entry: { path: string }) => entry.path).sort()).toEqual(originals.map(original => `library/${original.object_key}`).sort());
    const destination = { ...target(), backupDir: directory };
    await restore(destination);
    const restoredUrl = new URL(adminUrl); restoredUrl.pathname = `/${destination.targetDatabase}`;
    const restoredPool = new Pool({ connectionString: restoredUrl.toString() });
    try {
      expect((await restoredPool.query("SELECT to_regclass('public.library_file_versions') AS versions")).rows[0].versions).toBeNull();
      expect((await restoredPool.query('SELECT DISTINCT object_key FROM library_files ORDER BY object_key')).rows).toEqual(originals);
      for (const original of originals) expect(await readFile(join(destination.targetDataDir, 'library', original.object_key))).toEqual(await readFile(join(legacy.targetDataDir, 'library', original.object_key)));
    } finally { await restoredPool.end(); }
  }, 60_000);
});
