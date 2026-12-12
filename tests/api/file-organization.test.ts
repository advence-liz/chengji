import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import { textToDocument, type Folder, type Note } from '../../packages/core/src/index.ts';

const headers = { origin: 'app://notes' };
let database: PGlite;
let pool: Pool;
let app: Awaited<ReturnType<typeof createApp>>;
let directory: string;
const userId = 'file-organization-owner';

async function createNote(title: string, folderId: string | null = null, text = '正文') {
  const response = await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title, document: textToDocument(text), folderId } });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<Note>();
}
async function createFolder(name: string, parentId: string | null = null) {
  const response = await app.inject({ method: 'POST', url: '/api/folders', headers, payload: { name, parentId } });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<Folder>();
}
async function list(query: Record<string, string>) {
  const response = await app.inject({ url: `/api/notes?${new URLSearchParams(query)}`, headers });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<Note[]>();
}

describe.sequential('personal file organization with embedded PostgreSQL', () => {
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'ai-notes-file-organization-'));
    database = new PGlite();
    await database.waitReady;
    pool = new Pool({ ...createPgConfig(database), max: 1, idleTimeoutMillis: 0, connectionTimeoutMillis: 3000 });
    app = await createApp({ pool, dataDir: directory, localIdentity: { id: userId, name: '本地空间', email: 'local@device.invalid' } });
  }, 60_000);
  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await database?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('filters before stable pagination and never searches document attributes', async () => {
    const folder = await createFolder('筛选目录');
    const first = await createNote('分页B', folder.id, '可见词');
    const second = await createNote('分页A', folder.id, '其他');
    await createNote('分页根', null, '可见词');
    await pool.query('UPDATE notes SET starred=true WHERE id=$1', [second.id]);
    expect((await list({ folderId: folder.id, sort: 'title', limit: '1', offset: '1' })).map(note => note.id)).toEqual([first.id]);
    expect((await list({ folderId: folder.id, starred: '1' })).map(note => note.id)).toEqual([second.id]);
    expect((await list({ folderId: 'root', q: '分页' })).every(note => note.folderId === null)).toBe(true);
    expect((await list({ folderId: folder.id, q: '可见词' })).map(note => note.id)).toEqual([first.id]);
    expect(await list({ folderId: folder.id, q: 'paragraph' })).toEqual([]);
    expect(await list({ folderId: folder.id, updatedAfter: '2099-01-01T00:00:00Z' })).toEqual([]);
    expect(await list({ folderId: folder.id, updatedBefore: '2000-01-01T00:00:00Z' })).toEqual([]);
  });

  it('rejects invalid filters and pagination rather than silently ignoring them', async () => {
    for (const query of ['limit=501', 'offset=-1', 'folderId=invalid', 'starred=true', 'sort=unsafe', 'updatedAfter=bad', 'updatedAfter=2030-01-01T00:00:00Z&updatedBefore=2020-01-01T00:00:00Z']) {
      const response = await app.inject({ url: `/api/notes?${query}`, headers });
      expect(response.statusCode, query).toBe(400);
    }
  });

  it('renames and reparents folders while rejecting descendant and foreign parents', async () => {
    const root = await createFolder('原目录');
    const child = await createFolder('子目录', root.id);
    const updated = await app.inject({ method: 'PATCH', url: `/api/folders/${child.id}`, headers, payload: { name: '新目录', parentId: null } });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json()).toMatchObject({ name: '新目录', parentId: null });
    expect((await app.inject({ method: 'PATCH', url: `/api/folders/${child.id}`, headers, payload: { parentId: root.id } })).statusCode).toBe(200);
    const cycle = await app.inject({ method: 'PATCH', url: `/api/folders/${root.id}`, headers, payload: { parentId: child.id } });
    expect(cycle.statusCode, cycle.body).toBe(409);
    expect(cycle.json()).toMatchObject({ code: 'FOLDER_CYCLE' });
    const foreign = randomUUID();
    await pool.query('INSERT INTO folders(id,user_id,name) VALUES($1,$2,$3)', [foreign, 'other-user', '私有目录']);
    expect((await app.inject({ method: 'PATCH', url: `/api/folders/${root.id}`, headers, payload: { parentId: foreign } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PATCH', url: `/api/folders/${foreign}`, headers, payload: { name: '越权' } })).statusCode).toBe(404);
  });

  it('serializes competing reparent operations so at most one can form an edge', async () => {
    const left = await createFolder('并发左');
    const right = await createFolder('并发右');
    const responses = await Promise.all([
      app.inject({ method: 'PATCH', url: `/api/folders/${left.id}`, headers, payload: { parentId: right.id } }),
      app.inject({ method: 'PATCH', url: `/api/folders/${right.id}`, headers, payload: { parentId: left.id } }),
    ]);
    expect(responses.map(response => response.statusCode).sort()).toEqual([200, 409]);
  });

  it('reports each batch item independently and preserves versions and conflict protection', async () => {
    const folder = await createFolder('批量目标');
    const first = await createNote('批量成功');
    const stale = await createNote('批量冲突');
    await app.inject({ method: 'PATCH', url: `/api/notes/${stale.id}`, headers, payload: { title: '已有更新', baseRevision: 1 } });
    const missingId = randomUUID();
    const response = await app.inject({ method: 'POST', url: '/api/notes/batch', headers, payload: { action: 'move', folderId: folder.id, items: [{ id: first.id, baseRevision: 1 }, { id: stale.id, baseRevision: 1 }, { id: missingId, baseRevision: 1 }] } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ items: [
      { id: first.id, status: 'succeeded', note: { folderId: folder.id, revision: 2 } },
      { id: stale.id, status: 'failed', code: 'REVISION_CONFLICT' },
      { id: missingId, status: 'failed', code: 'NOT_FOUND' },
    ] });
    expect((await app.inject({ url: `/api/notes/${first.id}/versions`, headers })).json()).toHaveLength(2);
    const trashed = await app.inject({ method: 'POST', url: '/api/notes/batch', headers, payload: { action: 'trash', items: [{ id: first.id, baseRevision: 2 }] } });
    expect(trashed.json()).toMatchObject({ items: [{ status: 'succeeded', note: { revision: 3 } }] });
    const restored = await app.inject({ method: 'POST', url: '/api/notes/batch', headers, payload: { action: 'restore', items: [{ id: first.id, baseRevision: 3 }] } });
    expect(restored.json()).toMatchObject({ items: [{ status: 'succeeded', note: { deletedAt: null, revision: 4 } }] });
  });

  it('rejects duplicate or oversized batch inputs and requires a destination for moves', async () => {
    const item = { id: randomUUID(), baseRevision: 1 };
    for (const payload of [{ action: 'trash', items: [item, item] }, { action: 'trash', items: Array.from({ length: 101 }, () => ({ ...item, id: randomUUID() })) }, { action: 'move', items: [item] }]) {
      expect((await app.inject({ method: 'POST', url: '/api/notes/batch', headers, payload })).statusCode).toBe(400);
    }
  });

  it('denies foreign batch sources and destinations without changing either account', async () => {
    const own = await createNote('自己的笔记');
    const foreign = randomUUID();
    const folder = randomUUID();
    await pool.query('INSERT INTO folders(id,user_id,name) VALUES($1,$2,$3)', [folder, 'other-user', '私有目标']);
    await pool.query('INSERT INTO notes(id,user_id,title,document) VALUES($1,$2,$3,$4)', [foreign, 'other-user', '别人的笔记', JSON.stringify(textToDocument('私有正文'))]);
    for (const payload of [
      { action: 'move', folderId: folder, items: [{ id: own.id, baseRevision: 1 }] },
      { action: 'trash', items: [{ id: foreign, baseRevision: 1 }] },
    ]) {
      const response = await app.inject({ method: 'POST', url: '/api/notes/batch', headers, payload });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ items: [{ status: 'failed', code: 'NOT_FOUND' }] });
    }
    expect((await app.inject({ method: 'DELETE', url: `/api/notes/${foreign}/permanent`, headers, payload: { baseRevision: 1 } })).statusCode).toBe(404);
    expect((await pool.query('SELECT revision,deleted_at FROM notes WHERE id=$1', [foreign])).rows).toEqual([{ revision: 1, deleted_at: null }]);
    expect((await app.inject({ url: `/api/notes/${own.id}`, headers })).json()).toMatchObject({ revision: 1, folderId: null });
  });

  it('does not permanently delete a trashed note while its AI turn is running', async () => {
    const note = await createNote('运行中笔记');
    await app.inject({ method: 'DELETE', url: `/api/notes/${note.id}`, headers });
    const conversationId = randomUUID();
    await pool.query('INSERT INTO agent_conversations(id,user_id,title,note_id) VALUES($1,$2,$3,$4)', [conversationId, userId, note.title, note.id]);
    await pool.query("INSERT INTO agent_messages(id,conversation_id,request_id,role,status) VALUES($1,$2,$3,'assistant','running')", [randomUUID(), conversationId, randomUUID()]);
    const response = await app.inject({ method: 'DELETE', url: `/api/notes/${note.id}/permanent`, headers, payload: { baseRevision: 2 } });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json()).toMatchObject({ code: 'NOTE_IN_USE' });
    expect((await pool.query('SELECT id FROM notes WHERE id=$1', [note.id])).rowCount).toBe(1);
  });

  it('retains attachment bytes that may still be referenced by other notes or histories', async () => {
    const assetId = randomUUID();
    const objectKey = randomUUID();
    const bytes = Buffer.from('private attachment bytes');
    await writeFile(join(directory, 'assets', objectKey), bytes);
    await pool.query('INSERT INTO assets(id,user_id,name,mime,size,object_key) VALUES($1,$2,$3,$4,$5,$6)', [assetId, userId, 'attachment.png', 'image/png', bytes.length, objectKey]);
    const document = { type: 'doc', content: [{ type: 'image', attrs: { src: `/api/assets/${assetId}` } }] };
    const response = await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: '带附件', document } });
    expect(response.statusCode, response.body).toBe(201);
    const note = response.json<Note>();
    await app.inject({ method: 'DELETE', url: `/api/notes/${note.id}`, headers });
    const removed = await app.inject({ method: 'DELETE', url: `/api/notes/${note.id}/permanent`, headers, payload: { baseRevision: 2 } });
    expect(removed.statusCode, removed.body).toBe(200);
    expect((await pool.query('SELECT id FROM assets WHERE id=$1', [assetId])).rowCount).toBe(1);
    expect(await readFile(join(directory, 'assets', objectKey))).toEqual(bytes);
  });

  it('permanently deletes only a matching trash revision and retains conversation archives', async () => {
    const note = await createNote('永久删除');
    const proposal = await app.inject({ method: 'POST', url: `/api/notes/${note.id}/proposals`, headers, payload: { title: '建议', document: textToDocument('建议正文'), summary: '说明', baseRevision: 1 } });
    expect(proposal.statusCode, proposal.body).toBe(201);
    const conversationId = randomUUID();
    const messageId = randomUUID();
    await pool.query('INSERT INTO agent_conversations(id,user_id,title,note_id,note_title) VALUES($1,$2,$3,$4,$3)', [conversationId, userId, note.title, note.id]);
    await pool.query("INSERT INTO agent_messages(id,conversation_id,request_id,role,content,status,proposal_id,saved_note_id) VALUES($1,$2,$3,'assistant','已保存结果','completed',$4,$5)", [messageId, conversationId, randomUUID(), proposal.json<{ id: string }>().id, note.id]);
    const remove = (baseRevision: number) => app.inject({ method: 'DELETE', url: `/api/notes/${note.id}/permanent`, headers, payload: { baseRevision } });
    expect((await remove(1)).statusCode).toBe(409);
    await app.inject({ method: 'DELETE', url: `/api/notes/${note.id}`, headers });
    expect((await remove(1)).statusCode).toBe(409);
    const deleted = await remove(2);
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(deleted.json()).toEqual({ ok: true });
    expect((await app.inject({ url: `/api/notes/${note.id}?trash=1`, headers })).statusCode).toBe(404);
    const messages = await pool.query('SELECT content,proposal_id,saved_note_id FROM agent_messages WHERE id=$1', [messageId]);
    expect(messages.rows).toEqual([{ content: '已保存结果', proposal_id: null, saved_note_id: null }]);
    expect((await pool.query('SELECT note_id,note_title FROM agent_conversations WHERE id=$1', [conversationId])).rows).toEqual([{ note_id: null, note_title: '永久删除' }]);
  });
});
