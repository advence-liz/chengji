import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createApp } from './app.ts';
import { registerAgentRoutes } from './agent-routes.ts';
import { ConversationStore } from './conversation-store.ts';
import { textToDocument } from '../../../packages/core/src/index.ts';

let db: PGlite; let pool: Pool; let directory: string; let app: Awaited<ReturnType<typeof createApp>>;
const headers = { origin: 'app://notes' };
let model = fakeModel();
const open = () => createApp({ pool, dataDir: directory, localIdentity: { id: 'durable-owner', name: 'Test', email: 'local@example.test' }, registerRoutes: (app, services) => registerAgentRoutes(app, services, async () => model) });
beforeAll(async () => { directory = await mkdtemp(join(tmpdir(), 'ai-notes-run-')); db = new PGlite(); await db.waitReady; pool = new Pool({ ...createPgConfig(db), max: 1, idleTimeoutMillis: 0 }); app = await open(); }, 60_000);
afterAll(async () => { await app?.close(); await pool?.end(); await db?.close(); await rm(directory, { recursive: true, force: true }); });
it('persists approval across app restart and commits the exact resumed turn once', async () => {
  const note = (await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: 'original', document: textToDocument('original') } })).json();
  model = fakeModel().respondWithTools([{ name: 'create_note', args: { title: 'created once', document: textToDocument('new') } }]).respondWithTools([{ name: 'trash_note', args: { id: note.id, baseRevision: note.revision } }]);
  const input = { id: randomUUID(), requestId: randomUUID(), noteId: null, content: '新建一份，然后删除指定笔记', allowWorkspaceWrites: true };
  const first = await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: input });
  expect(first.statusCode, first.body).toBe(201);
  expect(first.json().messages.at(-1)).toMatchObject({ status: 'waiting_approval' });
  expect((await pool.query('SELECT deleted_at FROM notes WHERE id=$1', [note.id])).rows[0].deleted_at).toBeNull();
  const runs = (await app.inject({ url: `/api/runs?requestId=${input.requestId}`, headers })).json().items;
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ status: 'waiting_approval', pending: { value: { tool: 'trash_note', args: { id: note.id, baseRevision: note.revision } } } });
  const blocked = await app.inject({ method: 'POST', url: `/api/conversations/${input.id}/messages`, headers, payload: { requestId: randomUUID(), content: 'parallel' } });
  expect(blocked.statusCode).toBe(409);
  const streamUrl=`/api/conversations/${input.id}/requests/${input.requestId}/stream`;
  const pausedStream=await app.inject({url:streamUrl,headers});
  expect(pausedStream.statusCode).toBe(200);
  expect(pausedStream.body).toContain('waiting_approval');
  const pauseCursor=Number((await pool.query('SELECT max(seq) AS seq FROM agent_stream_events WHERE request_id=$1',[input.requestId])).rows[0].seq);
  await app.close();
  model = fakeModel().respond(new AIMessage('已按批准完成。'));
  app = await open();
  const resumed = await app.inject({ method: 'POST', url: `/api/runs/${runs[0].id}/resume`, headers, payload: { pendingId: runs[0].pending.id, decision: 'approve' } });
  expect(resumed.statusCode, resumed.body).toBe(202);
  await vi.waitFor(async () => { expect((await app.inject({ url: `/api/runs/${runs[0].id}`, headers })).json().status).toBe('completed'); }, { timeout: 10_000 });
  const detail = (await app.inject({ url: `/api/conversations/${input.id}`, headers })).json();
  expect(detail.messages).toHaveLength(2);
  expect(detail.messages.at(-1)).toMatchObject({ status: 'completed', content: '已按批准完成。' });
  expect((await pool.query("SELECT id FROM notes WHERE title='created once'")).rowCount).toBe(1);
  expect((await pool.query('SELECT deleted_at FROM notes WHERE id=$1', [note.id])).rows[0].deleted_at).not.toBeNull();
  expect(model.callCount).toBe(1);
  const resumedStream=await app.inject({url:`${streamUrl}?after=${pauseCursor}`,headers});
  expect(resumedStream.statusCode).toBe(200);
  expect(resumedStream.body).toContain('turn_started');
  expect(resumedStream.body).toContain('completed');
  expect(resumedStream.body).not.toContain('waiting_approval');
  expect(resumedStream.body).not.toContain(`id: ${pauseCursor}\n`);
  expect(model.callCount).toBe(1);
  expect((await app.inject({ method: 'POST', url: `/api/runs/${runs[0].id}/resume`, headers, payload: { pendingId: runs[0].pending.id, decision: 'approve' } })).statusCode).toBe(409);
});

it('rejects a pending edit without side effects and retains the original user message', async () => {
  const note = (await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: 'keep', document: textToDocument('preserve') } })).json();
  model = fakeModel().respondWithTools([{ name: 'trash_note', args: { id: note.id, baseRevision: 1 } }]);
  const input = { id: randomUUID(), requestId: randomUUID(), noteId: null, content: '删除前确认', allowWorkspaceWrites: true };
  await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: input });
  const run = (await app.inject({ url: `/api/runs?requestId=${input.requestId}`, headers })).json().items[0];
  model = fakeModel().respond(new AIMessage('已拒绝，未删除。'));
  await app.inject({ method: 'POST', url: `/api/runs/${run.id}/resume`, headers, payload: { pendingId: run.pending.id, decision: 'reject' } });
  await vi.waitFor(async () => { expect((await app.inject({ url: `/api/runs/${run.id}`, headers })).json().status).toBe('completed'); });
  expect((await pool.query('SELECT revision,deleted_at FROM notes WHERE id=$1', [note.id])).rows[0]).toMatchObject({ revision: 1, deleted_at: null });
  const detail = (await app.inject({ url: `/api/conversations/${input.id}`, headers })).json();
  expect(detail.messages.map((message: { content: string }) => message.content)).toEqual([input.content, '已拒绝，未删除。']);
  expect(detail.messages.at(-1).businessResults).toContainEqual(expect.objectContaining({ tool: 'trash_note', data: expect.objectContaining({ outcome: 'rejected' }) }));
});

it.skipIf(!process.env.AI_NOTES_SEMANTIC_MODEL_DIR)('runs the read-only semantic tool through the real shared offline service and archives source receipts', async () => {
  const note = (await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: '出游计划', document: textToDocument('选择青年旅舍和公交，提前买特价车票，可以控制旅游预算。') } })).json();
  model = fakeModel().respondWithTools([{ name: 'semantic_search', args: { query: '这次出行我不想花太多钱', kind: 'note', limit: 3 } }]).respond(new AIMessage('找到了节省旅行开销的笔记。'));
  const input = { id: randomUUID(), requestId: randomUUID(), noteId: null, content: '查找节省旅行开销的内容' };
  const response = await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: input });
  expect(response.statusCode, response.body).toBe(201);
  const assistant = response.json().messages.at(-1);
  expect(assistant.status).toBe('completed');
  expect(assistant.businessResults).toContainEqual(expect.objectContaining({ tool: 'semantic_search', data: expect.objectContaining({ mode: 'semantic', items: expect.arrayContaining([expect.objectContaining({ source: expect.objectContaining({ id: note.id }), score: expect.any(Number) })]) }) }));
  expect((await pool.query('SELECT revision FROM notes WHERE id=$1', [note.id])).rows[0].revision).toBe(1);
});

it('records real background workspace failure progress and diagnostics without losing the original error', async () => {
  const privateInstruction = 'synthetic-private-background-instruction';
  const privateSource = 'synthetic-private-background-source';
  const note = (await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: 'background-source', document: textToDocument(privateSource) } })).json();
  model = fakeModel().respondWithTools([{ name: 'rename_note', args: { id: note.id, baseRevision: note.revision + 1, title: 'must-not-rename' } }]).respond(new AIMessage('资料操作失败，原笔记未修改。'));
  const task = { id: randomUUID(), conversationId: randomUUID(), requestId: randomUUID(), content: privateInstruction, noteId: null, create: true, allowWorkspaceWrites: true };
  const submitted = await app.inject({ method: 'POST', url: '/api/tasks', headers, payload: task });
  expect(submitted.statusCode, submitted.body).toBe(202);
  await vi.waitFor(async () => { expect((await app.inject({ url: `/api/tasks/${task.id}`, headers })).json().status).toBe('completed'); }, { timeout: 10_000 });
  const detail = (await app.inject({ url: `/api/conversations/${task.conversationId}`, headers })).json();
  expect(detail.messages.at(-1).businessResults).toContainEqual(expect.objectContaining({ tool: 'rename_note', data: expect.objectContaining({ outcome: 'failed', code: 'REVISION_CONFLICT' }) }));
  const events = (await app.inject({ url: `/api/tasks/${task.id}/events`, headers })).json().items;
  expect(events).toContainEqual(expect.objectContaining({ kind: 'result', text: '工具失败：rename_note' }));
  const diagnostics = (await app.inject({ url: `/api/runtime/diagnostics?requestId=${task.requestId}`, headers })).json().items;
  const run = (await app.inject({ url: `/api/runs?requestId=${task.requestId}`, headers })).json().items[0];
  expect(diagnostics).toContainEqual(expect.objectContaining({ requestId: task.requestId, runId: run.id, stage: 'tool', toolName: 'rename_note', errorCode: 'REVISION_CONFLICT' }));
  const recorded = JSON.stringify({ events, diagnostics });
  expect(recorded).not.toContain(privateInstruction);
  expect(recorded).not.toContain(privateSource);
  expect((await app.inject({ url: `/api/notes/${note.id}`, headers })).json()).toMatchObject({ title: 'background-source', revision: note.revision });
});

it('reports current runtime-disabled Skill dependencies in the catalog and preserves execution rejection', async () => {
  const definition = (await app.inject({ method: 'POST', url: '/api/skill-packages/import', headers, payload: { format: 'ai-notes-skill-package', version: 1, manifest: { name: 'read files', instructions: 'Read the selected files.', requiresTools: ['read_file'] }, resources: [] } })).json();
  expect((await app.inject({ method: 'POST', url: `/api/skill-packages/${definition.id}/install`, headers })).statusCode).toBe(200);
  const catalog = async () => (await app.inject({ url: '/api/skill-packages', headers })).json().find((item: { id: string }) => item.id === definition.id);
  expect((await catalog()).availability).toEqual({ available: true, reasons: [] });
  const previous = (await app.inject({ url: '/api/runtime', headers })).json();
  expect((await app.inject({ method: 'PATCH', url: '/api/runtime', headers, payload: { baseVersion: previous.version, disabledTools: ['read_file'] } })).statusCode).toBe(200);
  try {
    expect((await catalog()).availability).toEqual({ available: false, reasons: ['本轮工具不可用：read_file'] });
    const rejected = await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id: randomUUID(), requestId: randomUUID(), noteId: null, content: 'read a file', skillPackageId: definition.id } });
    expect(rejected.statusCode, rejected.body).toBe(409);
    expect(rejected.json().code).toBe('SKILL_UNAVAILABLE');
  } finally {
    const current = (await app.inject({ url: '/api/runtime', headers })).json();
    await app.inject({ method: 'PATCH', url: '/api/runtime', headers, payload: { baseVersion: current.version, disabledTools: previous.disabledTools } });
  }
});

it('applies the frozen context budget to pre-execution summary calls and retains the archive on retry', async () => {
  const store = new ConversationStore(pool);
  const conversationId = randomUUID();
  const original = 'synthetic-long-original-history-'.repeat(160);
  for (let index = 0; index < 6; index++) {
    const claim = await store.claim('durable-owner', conversationId, { requestId: randomUUID(), content: original }, index === 0 ? { noteId: null } : undefined);
    await store.complete('durable-owner', conversationId, claim!, { content: `archived-answer-${index}` });
  }
  const previous = (await app.inject({ url: '/api/runtime', headers })).json();
  const configured = await app.inject({ method: 'PATCH', url: '/api/runtime', headers, payload: { baseVersion: previous.version, config: { ...previous.config, maxInputTokens: 1024, maxOutputTokens: 256 } } });
  expect(configured.statusCode, configured.body).toBe(200);
  const input = { requestId: randomUUID(), content: 'Continue the archived task.' };
  model = fakeModel().respond(new AIMessage('must not reach summary model'));
  try {
    const response = await app.inject({ method: 'POST', url: `/api/conversations/${conversationId}/messages`, headers, payload: input });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json().messages.at(-1).status).toBe('failed');
    expect(model.callCount).toBe(0);
    const current = (await app.inject({ url: '/api/runtime', headers })).json();
    expect((await app.inject({ method: 'PATCH', url: '/api/runtime', headers, payload: { baseVersion: current.version, config: previous.config } })).statusCode).toBe(200);
    model = fakeModel().respond(new AIMessage('must not switch to a larger live budget'));
    const retried = await app.inject({ method: 'POST', url: `/api/conversations/${conversationId}/messages`, headers, payload: { ...input, retry: true } });
    expect(retried.statusCode, retried.body).toBe(200);
    expect(retried.json().messages.at(-1).status).toBe('failed');
    expect(model.callCount).toBe(0);
    const detail = await store.detail('durable-owner', conversationId);
    expect(detail.messages.filter(message => message.role === 'user' && message.content === original)).toHaveLength(6);
    expect(detail.messages.filter(message => message.role === 'assistant' && message.status === 'completed')).toHaveLength(6);
    expect((await pool.query('SELECT state FROM agent_working_checkpoints WHERE conversation_id=$1', [conversationId])).rowCount).toBe(0);
  } finally {
    const current = (await app.inject({ url: '/api/runtime', headers })).json();
    await app.inject({ method: 'PATCH', url: '/api/runtime', headers, payload: { baseVersion: current.version, config: previous.config } });
  }
});

it('checks the frozen summary budget again after model execution before publishing working state', async () => {
  const store = new ConversationStore(pool);
  const conversationId = randomUUID();
  for (let index = 0; index < 5; index++) {
    const claim = await store.claim('durable-owner', conversationId, { requestId: randomUUID(), content: 'synthetic-archive-'.repeat(300) }, index === 0 ? { noteId: null } : undefined);
    await store.complete('durable-owner', conversationId, claim!, { content: `archived-answer-${index}` });
  }
  const previous = (await app.inject({ url: '/api/runtime', headers })).json();
  const template = '{{policy}}' + 'synthetic-summary-policy-'.repeat(2300);
  expect((await app.inject({ method: 'PATCH', url: '/api/runtime', headers, payload: { baseVersion: previous.version, prompts: { 'working-summary': template }, config: { ...previous.config, maxInputTokens: 64_000, maxOutputTokens: 8192 } } })).statusCode).toBe(200);
  model = fakeModel().respond(new AIMessage('completed model answer'));
  try {
    const response = await app.inject({ method: 'POST', url: `/api/conversations/${conversationId}/messages`, headers, payload: { requestId: randomUUID(), content: 'Continue.' } });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json().messages.at(-1).status).toBe('failed');
    expect(model.callCount).toBe(1);
    const detail = await store.detail('durable-owner', conversationId);
    expect(detail.messages.filter(message => message.role === 'assistant' && message.status === 'completed')).toHaveLength(5);
    expect((await pool.query('SELECT state FROM agent_working_checkpoints WHERE conversation_id=$1', [conversationId])).rowCount).toBe(0);
  } finally {
    const current = (await app.inject({ url: '/api/runtime', headers })).json();
    await app.inject({ method: 'PATCH', url: '/api/runtime', headers, payload: { baseVersion: current.version, config: previous.config, prompts: previous.prompts.templates } });
  }
});

it('resumes a background clarification without adding an attempt or losing its staged append', async () => {
  const note = (await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: 'trip', document: textToDocument('original') } })).json();
  model = fakeModel().respondWithTools([{ name: 'append_to_note', args: { document: textToDocument('staged once'), summary: 'append once' } }]).respondWithTools([{ name: 'ask_user', args: { question: '哪天出发？' } }]);
  const task = { id: randomUUID(), conversationId: randomUUID(), requestId: randomUUID(), content: '整理行程并确认日期', noteId: note.id, create: true };
  const submitted = await app.inject({ method: 'POST', url: '/api/tasks', headers, payload: task });
  expect(submitted.statusCode, submitted.body).toBe(202);
  await vi.waitFor(async () => { expect((await app.inject({ url: `/api/tasks/${task.id}`, headers })).json().status).toBe('waiting_input'); }, { timeout: 10_000 });
  const run = (await app.inject({ url: `/api/runs?requestId=${task.requestId}`, headers })).json().items[0];
  expect((await pool.query('SELECT revision FROM notes WHERE id=$1', [note.id])).rows[0].revision).toBe(1);
  model = fakeModel().respond(new AIMessage('周六出发。'));
  expect((await app.inject({ method: 'POST', url: `/api/runs/${run.id}/resume`, headers, payload: { pendingId: run.pending.id, answer: '周六' } })).statusCode).toBe(202);
  await vi.waitFor(async () => { expect((await app.inject({ url: `/api/tasks/${task.id}`, headers })).json()).toMatchObject({ status: 'completed', attempt: 1 }); }, { timeout: 10_000 });
  const saved = (await app.inject({ url: `/api/notes/${note.id}`, headers })).json();
  expect(saved.revision).toBe(2);
  expect(saved.document.content).toEqual([...textToDocument('original').content!, ...textToDocument('staged once').content!]);
});
