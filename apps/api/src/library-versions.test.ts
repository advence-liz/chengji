import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from './app.ts';
import { replaceLibraryText } from './library.ts';
import { transaction } from './store.ts';
import type { LibraryFile } from '../../../packages/core/src/library.ts';

const headers = { origin: 'app://notes' };
let directory: string;
let database: PGlite | undefined;
let admin: Pool | undefined;
const databaseName = `file_versions_test_${randomUUID().replaceAll('-', '')}`;
let pool: Pool;
let alice: Awaited<ReturnType<typeof createApp>>;
let bob: Awaited<ReturnType<typeof createApp>>;
function multipart(name: string, text: string | Buffer, mime = 'text/plain') {
  const boundary = `versions-${randomUUID()}`;
  return { headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`), Buffer.isBuffer(text) ? text : Buffer.from(text), Buffer.from(`\r\n--${boundary}--\r\n`)]) };
}
async function upload(name = 'editable.md', text = 'original 7319', mime = 'text/markdown') {
  const response = await alice.inject({ method: 'POST', url: '/api/library/files', ...multipart(name, text, mime) });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<LibraryFile>();
}
async function edit(file: LibraryFile, text: string) {
  return alice.inject({ method: 'POST', url: `/api/library/files/${file.id}/content`, headers, payload: { baseRevision: file.revision, text } });
}
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-library-versions-'));
  if (process.env.AI_NOTES_LIBRARY_VERSIONS_POSTGRES === '1') {
    const url = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
    admin = new Pool({ connectionString: url.toString() });
    await admin.query(`CREATE DATABASE ${databaseName}`);
    url.pathname = `/${databaseName}`;
    pool = new Pool({ connectionString: url.toString(), max: 4, idleTimeoutMillis: 0 });
  } else {
    database = new PGlite(); await database.waitReady;
    pool = new Pool({ ...createPgConfig(database), max: 1, idleTimeoutMillis: 0 });
  }
  alice = await createApp({ pool, dataDir: directory, localIdentity: { id: 'versions-alice', name: 'Alice', email: 'alice@device.invalid' } });
  bob = await createApp({ pool, dataDir: directory, localIdentity: { id: 'versions-bob', name: 'Bob', email: 'bob@device.invalid' } });
}, 60_000);
afterAll(async () => {
  await alice?.close(); await bob?.close(); await pool?.end(); await database?.close();
  if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`); await admin.end(); }
  if (directory) await rm(directory, { recursive: true, force: true });
});

it('edits raw text without destroying originals, restores as a new revision and downloads immutable history', async () => {
  const file = await upload();
  const changed = await edit(file, 'edited 8426');
  expect(changed.statusCode, changed.body).toBe(200);
  const current = changed.json<LibraryFile>();
  expect(current).toMatchObject({ revision: 2, text: 'edited 8426', name: file.name });
  const versions = await alice.inject({ url: `/api/library/files/${file.id}/versions`, headers });
  expect(versions.statusCode, versions.body).toBe(200);
  expect(versions.json().items.map((item: { revision: number }) => item.revision)).toEqual([2, 1]);
  const original = await alice.inject({ url: `/api/library/files/${file.id}/versions/1/content`, headers });
  expect(original.statusCode).toBe(200); expect(original.body).toBe('original 7319');
  expect(original.headers['content-disposition']).toMatch(/^attachment;/); expect(original.headers['x-content-type-options']).toBe('nosniff');
  const restored = await alice.inject({ method: 'POST', url: `/api/library/files/${file.id}/versions/1/restore`, headers, payload: { baseRevision: current.revision } });
  expect(restored.statusCode, restored.body).toBe(200); expect(restored.json()).toMatchObject({ revision: 3, text: 'original 7319' });
  expect((await alice.inject({ url: `/api/library/files/${file.id}/content`, headers })).body).toBe('original 7319');
  expect((await alice.inject({ url: `/api/library/files/${file.id}/versions/2/content`, headers })).body).toBe('edited 8426');
});

it('rejects stale edits and restores without writing orphan originals', async () => {
  const file = await upload(); const changed = await edit(file, 'winning edit'); expect(changed.statusCode).toBe(200);
  const before = (await readdir(join(directory, 'library'))).sort();
  expect((await edit(file, 'must not replace')).statusCode).toBe(409);
  expect((await alice.inject({ method: 'POST', url: `/api/library/files/${file.id}/versions/1/restore`, headers, payload: { baseRevision: 1 } })).statusCode).toBe(409);
  expect((await readdir(join(directory, 'library'))).sort()).toEqual(before);
  expect((await alice.inject({ url: `/api/library/files/${file.id}/content`, headers })).body).toBe('winning edit');
});

it('enforces ownership and trash checks on every history and editing endpoint', async () => {
  const file = await upload();
  for (const suffix of ['/versions', '/versions/1', '/versions/1/content', '/source']) expect((await bob.inject({ url: `/api/library/files/${file.id}${suffix}`, headers })).statusCode).toBe(404);
  expect((await bob.inject({ method: 'POST', url: `/api/library/files/${file.id}/content`, headers, payload: { baseRevision: 1, text: 'stolen' } })).statusCode).toBe(404);
  expect((await bob.inject({ method: 'POST', url: `/api/library/files/${file.id}/versions/1/restore`, headers, payload: { baseRevision: 1 } })).statusCode).toBe(404);
  const trashed = await alice.inject({ method: 'DELETE', url: `/api/library/files/${file.id}`, headers, payload: { baseRevision: 1 } });
  expect(trashed.statusCode).toBe(200);
  expect((await edit(trashed.json<LibraryFile>(), 'trash write')).statusCode).toBe(409);
  expect((await alice.inject({ method: 'POST', url: `/api/library/files/${file.id}/versions/1/restore`, headers, payload: { baseRevision: 2 } })).statusCode).toBe(409);
});

it('edits HTML source rather than its stripped extraction and never serves active history', async () => {
  const raw = '<h1>Raw source</h1><script>notExecuted()</script>';
  const file = await upload('page.html', raw, 'text/html');
  const source = await alice.inject({ url: `/api/library/files/${file.id}/source`, headers });
  expect(source.statusCode, source.body).toBe(200); expect(source.json()).toMatchObject({ text: raw, revision: 1 });
  const changed = await edit(file, '<p>New source</p><script>stillNotExecuted()</script>');
  expect(changed.statusCode).toBe(200); expect(changed.json().text).toContain('New source'); expect(changed.json().text).not.toContain('stillNotExecuted');
  const original = await alice.inject({ url: `/api/library/files/${file.id}/versions/1/content`, headers });
  expect(original.body).toBe(raw); expect(original.headers['content-type']).toBe('application/octet-stream');
});

it('does not convert arbitrary binary originals to text and bounds text edits', async () => {
  const file = await upload('picture.png', 'binary', 'image/png');
  expect((await edit(file, 'text pretending to be image')).statusCode).toBe(409);
  expect((await alice.inject({ url: `/api/library/files/${file.id}/source`, headers })).statusCode).toBe(409);
  const text = await upload();
  expect((await edit(text, 'bad\u0000text')).statusCode).toBe(400);
  expect((await edit(text, 'x'.repeat(1024 * 1024 + 1))).statusCode).toBe(413);
});

it('lazy snapshots generated or pre-existing files and permanently deletes all original versions', async () => {
  const file = await upload();
  await pool.query('DELETE FROM library_file_versions WHERE file_id=$1', [file.id]);
  expect((await edit(file, 'new generated body')).statusCode).toBe(200);
  const keys = (await pool.query('SELECT object_key FROM library_file_versions WHERE file_id=$1', [file.id])).rows;
  expect(keys).toHaveLength(2);
  const trashed = await alice.inject({ method: 'DELETE', url: `/api/library/files/${file.id}`, headers, payload: { baseRevision: 2 } });
  expect(trashed.statusCode).toBe(200);
  expect((await alice.inject({ method: 'DELETE', url: `/api/library/files/${file.id}/permanent`, headers, payload: { baseRevision: 3 } })).statusCode).toBe(204);
  for (const row of keys) await expect(readFile(join(directory, 'library', String(row.object_key)))).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await pool.query('SELECT 1 FROM library_file_versions WHERE file_id=$1', [file.id])).rowCount).toBe(0);
});

it('replaces binary originals with revision protection while preserving old bytes', async () => {
  const file = await upload('scan.pdf', '%PDF-1.7\nold invalid fixture', 'application/pdf');
  const replacement = await alice.inject({ method: 'POST', url: `/api/library/files/${file.id}/replacement?baseRevision=1`, ...multipart('scan-new.pdf', '%PDF-1.7\nnew invalid fixture', 'application/pdf') });
  expect(replacement.statusCode, replacement.body).toBe(200); expect(replacement.json()).toMatchObject({ revision: 2, name: 'scan-new.pdf', extraction: 'unavailable' });
  expect((await alice.inject({ url: `/api/library/files/${file.id}/versions/1/content`, headers })).body).toContain('old invalid fixture');
  expect((await alice.inject({ url: `/api/library/files/${file.id}/content`, headers })).body).toContain('new invalid fixture');
  expect((await alice.inject({ method: 'POST', url: `/api/library/files/${file.id}/replacement?baseRevision=1`, ...multipart('must-not-save.pdf', 'stale', 'application/pdf') })).statusCode).toBe(409);
});

it('cancels the shared transactional edit helper without leaving versions or orphan bytes', async () => {
  const file = await upload();
  const before = (await readdir(join(directory, 'library'))).sort();
  const controller = new AbortController();
  const created: string[] = [];
  await expect(transaction(pool, client => replaceLibraryText(client, directory, 'versions-alice', file.id, { baseRevision: 1, text: 'must roll back' }, {
    signal: controller.signal,
    onCreated(path) { created.push(path); controller.abort(); },
  }), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(created).toHaveLength(1);
  expect((await readdir(join(directory, 'library'))).sort()).toEqual(before);
  expect((await pool.query('SELECT revision,text FROM library_files WHERE id=$1', [file.id])).rows[0]).toEqual({ revision: 1, text: 'original 7319' });
  expect((await pool.query('SELECT revision FROM library_file_versions WHERE file_id=$1', [file.id])).rows).toEqual([{ revision: 1 }]);
});
