import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { fakeModel } from '@langchain/core/testing';
import { AIMessage } from '@langchain/core/messages';
import { createApp } from './app.ts';
import { registerAgentRoutes } from './agent-routes.ts';
import { bindTurnOptions, loadTurnOptions } from './workspace-service.ts';
import { textToDocument } from '../../../packages/core/src/index.ts';

let db: PGlite; let pool: Pool; let app: Awaited<ReturnType<typeof createApp>>; let directory: string;
const owner = 'conversation-controls-owner';
const headers = { origin: 'app://notes' };
let lastModel = fakeModel();
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-conversation-controls-'));
  db = new PGlite(); await db.waitReady;
  pool = new Pool({ ...createPgConfig(db), max: 1 });
  app = await createApp({ pool, dataDir: directory, localIdentity: { id: owner, name: 'Test', email: 'test@device.invalid' }, registerRoutes(instance, services) { registerAgentRoutes(instance, services, async () => { lastModel = fakeModel().respond(new AIMessage('合成回复')); return lastModel; }); } });
});
afterAll(async () => { await app?.close(); await pool?.end(); await db?.close(); if (directory) await rm(directory, { recursive: true, force: true }); });
async function conversation() {
  const payload = { id: randomUUID(), requestId: randomUUID(), noteId: null, content: '会话管理' };
  const response = await app.inject({ method: 'POST', url: '/api/conversations', headers, payload });
  expect(response.statusCode, response.body).toBe(201);
  return response.json().conversation as { id: string; title: string; updatedAt: string };
}
it('renames with a current timestamp, rejects stale changes and soft-deletes without losing the archive', async () => {
  const source = await conversation();
  const renamed = await app.inject({ method: 'PATCH', url: `/api/conversations/${source.id}`, headers, payload: { title: '新的会话名', baseUpdatedAt: source.updatedAt } });
  expect(renamed.statusCode, renamed.body).toBe(200);
  expect(renamed.json()).toMatchObject({ id: source.id, title: '新的会话名' });
  expect((await app.inject({ method: 'PATCH', url: `/api/conversations/${source.id}`, headers, payload: { title: '旧页覆盖', baseUpdatedAt: source.updatedAt } })).statusCode).toBe(409);
  const missing = await app.inject({ method: 'DELETE', url: `/api/conversations/${randomUUID()}`, headers, payload: { baseUpdatedAt: renamed.json().updatedAt } });
  expect(missing.statusCode).toBe(404);
  const deleted = await app.inject({ method: 'DELETE', url: `/api/conversations/${source.id}`, headers, payload: { baseUpdatedAt: renamed.json().updatedAt } });
  expect(deleted.statusCode, deleted.body).toBe(204);
  expect((await app.inject({ url: `/api/conversations/${source.id}`, headers })).statusCode).toBe(404);
  expect((await app.inject({ url: '/api/conversations', headers })).json().items.some((item: { id: string }) => item.id === source.id)).toBe(false);
  expect((await pool.query('SELECT count(*)::int AS count FROM agent_messages WHERE conversation_id=$1', [source.id])).rows[0].count).toBe(2);
  const retry = await app.inject({ method: 'POST', url: `/api/conversations/${source.id}/messages`, headers, payload: { requestId: randomUUID(), content: '不可复活' } });
  expect(retry.statusCode).toBe(404);
});
it('cannot delete a conversation with queued work or a live reply', async () => {
  const source = await conversation();
  await pool.query("UPDATE agent_messages SET status='running',lease_expires_at=now()+interval '120 seconds' WHERE conversation_id=$1 AND role='assistant'", [source.id]);
  expect((await app.inject({ method: 'DELETE', url: `/api/conversations/${source.id}`, headers, payload: { baseUpdatedAt: source.updatedAt } })).statusCode).toBe(409);
  await pool.query("UPDATE agent_messages SET status='completed' WHERE conversation_id=$1", [source.id]);
  await pool.query("INSERT INTO background_tasks(id,user_id,conversation_id,request_id,input,status) VALUES($1,$2,$3,$4,'{}','queued')", [randomUUID(), owner, source.id, randomUUID()]);
  expect((await app.inject({ method: 'DELETE', url: `/api/conversations/${source.id}`, headers, payload: { baseUpdatedAt: source.updatedAt } })).statusCode).toBe(409);
  await pool.query("UPDATE background_tasks SET status='cancelled' WHERE conversation_id=$1", [source.id]);
});
it('binds owned files, folders and attachments immutably and reloads bounded source metadata', async () => {
  const fileId = randomUUID(), folderId = randomUUID(), assetId = randomUUID(), noteId = randomUUID();
  await pool.query('INSERT INTO folders(id,user_id,name) VALUES($1,$2,$3)', [folderId, owner, '资料目录']);
  await pool.query("INSERT INTO library_files(id,user_id,name,mime,size,object_key,folder_id,text,extraction) VALUES($1,$2,'报告.txt','text/plain',10,$3,$4,'预算7319','ready')", [fileId, owner, randomUUID(), folderId]);
  await pool.query("INSERT INTO assets(id,user_id,name,mime,size,object_key) VALUES($1,$2,'图片.png','image/png',10,$3)", [assetId, owner, randomUUID()]);
  await pool.query('INSERT INTO notes(id,user_id,title,document) VALUES($1,$2,$3,$4)', [noteId, owner, '含附件笔记', JSON.stringify({ type: 'doc', content: [...textToDocument('图片所属正文').content!, { type: 'image', attrs: { src: `/api/assets/${assetId}` } }] })]);
  const conversationId = randomUUID(), requestId = randomUUID();
  const options = { contextFileIds: [fileId], contextFolderIds: [folderId], contextAssetIds: [assetId] };
  await bindTurnOptions(pool, owner, conversationId, requestId, '比较资料', options);
  const loaded = await loadTurnOptions(pool, owner, requestId);
  expect(loaded).toMatchObject({ allowWorkspaceWrites: false, contextSources: [
    { source: { kind: 'file', id: fileId, title: '报告.txt', revision: 1 }, text: '预算7319', extraction: 'ready' },
    { source: { kind: 'folder', id: folderId, title: '资料目录' } },
    { source: { kind: 'asset', id: assetId, title: '图片.png' }, extraction: 'unavailable', relatedNotes: [{ id: noteId, title: '含附件笔记' }] },
  ] });
  expect(JSON.stringify(loaded)).not.toContain('图片内容已读取');
  await expect(bindTurnOptions(pool, owner, conversationId, requestId, '比较资料', { contextFileIds: [] })).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
  await pool.query('UPDATE library_files SET deleted_at=now() WHERE id=$1', [fileId]);
  await expect(loadTurnOptions(pool, owner, requestId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(bindTurnOptions(pool, 'other-owner', randomUUID(), randomUUID(), '窃取', options)).rejects.toMatchObject({ code: 'NOT_FOUND' });
});
it('passes real bounded file sources through the endpoint into the synthetic model envelope', async () => {
  const fileId = randomUUID();
  await pool.query("INSERT INTO library_files(id,user_id,name,mime,size,object_key,text,extraction) VALUES($1,$2,'模型参考.txt','text/plain',8000,$3,$4,'ready')", [fileId, owner, randomUUID(), '预算7319' + '甲'.repeat(8000)]);
  const response = await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id: randomUUID(), requestId: randomUUID(), noteId: null, content: '引用我的文档', contextFileIds: [fileId] } });
  expect(response.statusCode, response.body).toBe(201);
  expect(response.json().messages.at(-1).status).toBe('completed');
  const messages = lastModel.calls[0].messages;
  const envelope = JSON.parse(String(messages.findLast(message => message.type === 'human')!.content));
  expect(envelope.contexts).toMatchObject([{ source: { kind: 'file', id: fileId, title: '模型参考.txt', revision: 1 }, extraction: 'ready', truncated: true }]);
  expect(envelope.contexts[0].text).toHaveLength(6000);
  expect(envelope.contexts[0].text).toContain('预算7319');
});
it('does not reveal or mutate another owner’s conversation through history management', async () => {
  const source = await conversation();
  await pool.query('UPDATE agent_conversations SET user_id=$2 WHERE id=$1', [source.id, 'another-owner']);
  for (const method of ['PATCH', 'DELETE'] as const) {
    const response = await app.inject({ method, url: `/api/conversations/${source.id}`, headers, payload: { baseUpdatedAt: source.updatedAt, ...(method === 'PATCH' ? { title: '不可更名' } : {}) } });
    expect(response.statusCode).toBe(404);
  }
  expect((await pool.query('SELECT title,deleted_at FROM agent_conversations WHERE id=$1', [source.id])).rows[0]).toEqual({ title: source.title, deleted_at: null });
});
it('rejects more than ten combined context sources without persisting a partial grant', async () => {
  const requestId = randomUUID();
  const response = await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id: randomUUID(), requestId, noteId: null, content: '过多资料', contextNoteIds: Array.from({ length: 6 }, () => randomUUID()), contextFileIds: Array.from({ length: 5 }, () => randomUUID()) } });
  expect(response.statusCode).toBe(400);
  expect((await pool.query('SELECT 1 FROM agent_turn_options WHERE request_id=$1', [requestId])).rowCount).toBe(0);
});
