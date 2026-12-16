import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { fakeModel } from '@langchain/core/testing';
import { AIMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import { registerAgentRoutes } from '../../apps/api/src/agent-routes.ts';
import { ConversationStore } from '../../apps/api/src/conversation-store.ts';
import { PersonalMemoryStore } from '../../apps/api/src/personal-memory.ts';
import type { ConversationReply } from '../../packages/agent/src/index.ts';
import { textToDocument, type Asset, type ConversationArchivePage, type ConversationDetail, type ConversationWorkingState, type DocumentNode, type Note, type PersonalMemory, type Proposal } from '../../packages/core/src/index.ts';

const databaseUrl = process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes';

describe.each(['cloud', 'local'] as const)('%s runtime business parity with a synthetic model, not real-model evaluation', (mode) => {
  const databaseName = `runtime_parity_${randomUUID().replaceAll('-', '')}`;
  const secret = randomUUID() + randomUUID();
  const url = new URL(databaseUrl);
  url.pathname = `/${databaseName}`;
  let directory: string;
  let admin: Pool | undefined;
  let database: PGlite | undefined;
  let pool: Pool;
  let app: Awaited<ReturnType<typeof createApp>>;
  let cookie = '';
  let userId = 'desktop-local';
  const syntheticModel = async () => fakeModel().respond(new AIMessage('Synthetic reply; no model network request.'));
  let modelFactory: () => Promise<BaseChatModel> = syntheticModel;
  const headers = () => ({ origin: mode === 'local' ? 'app://notes' : 'http://127.0.0.1:4317', cookie });
  const request = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: object) => app.inject({ method, url: path, headers: headers(), ...(payload === undefined ? {} : { payload }) });
  afterEach(() => { modelFactory = syntheticModel; });

  async function open() {
    if (mode === 'local') {
      database = new PGlite(join(directory, 'postgres'));
      await database.waitReady;
      pool = new Pool({ ...createPgConfig(database), max: 1, connectionTimeoutMillis: 500, idleTimeoutMillis: 0 });
    } else {
      pool = new Pool({ connectionString: url.toString(), connectionTimeoutMillis: 2000 });
    }
    app = await createApp({
      pool, dataDir: directory, authSecret: secret, allowSignUp: true,
      ...(mode === 'local' ? { localIdentity: { id: 'desktop-local', name: 'Local parity test', email: 'local@device.invalid' } } : {}),
      registerRoutes: (instance, services) => registerAgentRoutes(instance, services, () => modelFactory()),
    });
  }

  async function close() {
    await app?.close();
    await pool?.end();
    await database?.close();
    database = undefined;
  }

  async function createNote() {
    const response = await app.inject({ method: 'POST', url: '/api/notes', headers: headers(), payload: { title: 'Parity source', document: textToDocument('Original private note') } });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<Note>();
  }

  async function snapshot(store: ConversationStore, id: string, content: string): Promise<ConversationWorkingState> {
    const detail = await store.detail(userId, id);
    const messages = detail.messages.map(message => message.status === 'running' ? { ...message, status: 'completed' as const, content } : message);
    return { summary: 'Synthetic archived travel decisions', conditions: { destination: 'Kyoto' }, progress: 'Compare routes', recent: messages.slice(-10), throughMessageId: messages.at(-1)!.id };
  }

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), `ai-notes-parity-${mode}-`));
    if (mode === 'cloud') {
      admin = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 2000 });
      await admin.query(`CREATE DATABASE ${databaseName}`);
    }
    await open();
    if (mode === 'cloud') {
      const response = await app.inject({ method: 'POST', url: '/api/auth/sign-up/email', headers: headers(), payload: { email: `parity-${randomUUID()}@example.test`, password: randomUUID(), name: 'Cloud parity test' } });
      expect(response.statusCode, response.body).toBe(200);
      cookie = response.cookies.map(entry => `${entry.name}=${entry.value}`).join('; ');
      userId = response.json<{ user: { id: string } }>().user.id;
    }
  }, 60_000);

  afterAll(async () => {
    await close();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      await admin.end();
    }
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('claims a conversation linked to an owned note without acquiring a second transaction connection', async () => {
    const note = await createNote();
    await expect(new ConversationStore(pool).claim(userId, randomUUID(), { requestId: randomUUID(), content: 'Discuss this note' }, { noteId: note.id })).resolves.toMatchObject({ created: true, content: 'Discuss this note' });
  });

  it('appends a note turn atomically once, preserving the original title, formatting and media', async () => {
    const assetId = randomUUID();
    await pool.query('INSERT INTO assets(id,user_id,name,mime,size,object_key) VALUES($1,$2,$3,$4,1,$5)', [assetId, userId, 'retained.png', 'image/png', randomUUID()]);
    const document: DocumentNode = { type: 'doc', content: [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Original heading' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'Original private note', marks: [{ type: 'bold' }] }] }, { type: 'image', attrs: { src: `/api/assets/${assetId}` } }] };
    const created = await request('POST', '/api/notes', { title: 'Keep original title', document });
    expect(created.statusCode, created.body).toBe(201);
    const note = created.json<Note>();
    const store = new ConversationStore(pool);
    const id = randomUUID();
    const turn = { requestId: randomUUID(), content: 'Add the rain plan' };
    const claim = (await store.claim(userId, id, turn, { noteId: note.id }))!;
    const reply = { content: '已整理雨天安排。', noteAction: { kind: 'append' as const, document: textToDocument('New rain plan'), summary: '增加雨天安排' } };
    const state = await snapshot(store, id, reply.content);
    await store.complete(userId, id, claim, reply, state);
    const updated = (await request('GET', `/api/notes/${note.id}`)).json<Note>();
    expect(updated).toMatchObject({ title: note.title, revision: 2, document: { ...document, content: [...document.content!, ...reply.noteAction.document.content!] } });
    const detail = await store.detail(userId, id);
    expect(detail.messages.at(-1)).toMatchObject({ status: 'completed', proposal: null, noteChange: { kind: 'append', noteId: note.id, beforeRevision: 1, revision: 2, summary: '增加雨天安排' } });
    expect((await store.workingState(userId, id)).state?.recent.at(-1)).toMatchObject({ noteChange: { kind: 'append', revision: 2 } });
    await store.complete(userId, id, claim, reply, state);
    await expect(store.claim(userId, id, turn, { noteId: note.id })).resolves.toBeNull();
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>()).toEqual(updated);
    expect((await request('GET', `/api/notes/${note.id}/versions`)).json<unknown[]>()).toHaveLength(2);
  });

  it('appends onto the latest saved note instead of overwriting edits made during generation', async () => {
    const note = await createNote();
    const store = new ConversationStore(pool);
    const id = randomUUID();
    const claim = (await store.claim(userId, id, { requestId: randomUUID(), content: 'Append a plan' }, { noteId: note.id }))!;
    const manual = await request('PATCH', `/api/notes/${note.id}`, { baseRevision: 1, title: 'Manual title', document: textToDocument('Manual edit during generation') });
    expect(manual.statusCode).toBe(200);
    const reply = { content: 'Added plan', noteAction: { kind: 'append' as const, document: textToDocument('New plan'), summary: 'Append plan' } };
    await store.complete(userId, id, claim, reply);
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>()).toMatchObject({ title: 'Manual title', revision: 3, document: { type: 'doc', content: [...textToDocument('Manual edit during generation').content!, ...textToDocument('New plan').content!] } });
  });

  it('undoes only the recorded append, keeps later manual additions and is idempotent after reopening', async () => {
    const note = await createNote();
    const store = new ConversationStore(pool);
    const id = randomUUID();
    const claim = (await store.claim(userId, id, { requestId: randomUUID(), content: 'Append plan' }, { noteId: note.id }))!;
    await store.complete(userId, id, claim, { content: 'Added', noteAction: { kind: 'append' as const, document: textToDocument('AI addition'), summary: 'AI addition' } });
    const appended = (await request('GET', `/api/notes/${note.id}`)).json<Note>();
    const manual = await request('PATCH', `/api/notes/${note.id}`, { baseRevision: appended.revision, title: 'Manual title retained', document: { ...appended.document, content: [...appended.document.content!, ...textToDocument('Later manual addition').content!] } });
    expect(manual.statusCode).toBe(200);
    const undone = await request('POST', `/api/conversations/${id}/messages/${claim.assistantId}/undo`);
    expect(undone.statusCode, undone.body).toBe(200);
    expect(undone.json<ConversationDetail>().messages.at(-1)).toMatchObject({ noteChange: { kind: 'append', undoneBy: expect.any(String) } });
    const restored = (await request('GET', `/api/notes/${note.id}`)).json<Note>();
    expect(restored).toMatchObject({ title: 'Manual title retained', revision: 4, document: { ...note.document, content: [...note.document.content!, ...textToDocument('Later manual addition').content!] } });
    await close(); await open();
    const repeated = await request('POST', `/api/conversations/${id}/messages/${claim.assistantId}/undo`);
    expect(repeated.statusCode, repeated.body).toBe(200);
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>()).toEqual(restored);
    expect((await request('GET', `/api/notes/${note.id}/versions`)).json<unknown[]>()).toHaveLength(4);
  });

  it('refuses unsafe undo, another conversation target and undo while a turn is running', async () => {
    const note = await createNote();
    const store = new ConversationStore(pool);
    const id = randomUUID();
    const first = (await store.claim(userId, id, { requestId: randomUUID(), content: 'Append' }, { noteId: note.id }))!;
    await store.complete(userId, id, first, { content: 'Added', noteAction: { kind: 'append' as const, document: textToDocument('AI text'), summary: 'AI text' } });
    const other = randomUUID();
    const foreign = (await store.claim(userId, other, { requestId: randomUUID(), content: 'Other conversation' }, { noteId: note.id }))!;
    await store.complete(userId, other, foreign, { content: 'No change' });
    expect((await request('POST', `/api/conversations/${other}/messages/${first.assistantId}/undo`)).statusCode).toBe(404);
    const running = (await store.claim(userId, id, { requestId: randomUUID(), content: 'Still working' }))!;
    expect((await request('POST', `/api/conversations/${id}/messages/${first.assistantId}/undo`)).statusCode).toBe(409);
    await store.fail(userId, id, running, 'Synthetic interrupted turn');
    const manual = await request('PATCH', `/api/notes/${note.id}`, { baseRevision: 2, document: textToDocument('User replaced and edited the appended region') });
    expect(manual.statusCode).toBe(200);
    const conflict = await request('POST', `/api/conversations/${id}/messages/${first.assistantId}/undo`);
    expect(conflict.statusCode, conflict.body).toBe(409);
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>()).toEqual(manual.json<Note>());
    expect((await store.detail(userId, id)).messages[1]).not.toHaveProperty('noteChange.undoneBy');
  });

  it('rolls back note writes and append receipts together when publishing the checkpoint fails', async () => {
    const note = await createNote();
    const store = new ConversationStore(pool);
    const id = randomUUID();
    const claim = (await store.claim(userId, id, { requestId: randomUUID(), content: 'Atomic append' }, { noteId: note.id }))!;
    const state = { ...await snapshot(store, id, 'Added'), summary: 'reject-append-checkpoint' };
    const reply = { content: 'Added', noteAction: { kind: 'append' as const, document: textToDocument('Must roll back'), summary: 'Must roll back' } };
    await pool.query("ALTER TABLE agent_working_checkpoints ADD CONSTRAINT reject_append_checkpoint CHECK(state->>'summary'<>'reject-append-checkpoint')");
    try {
      await expect(store.complete(userId, id, claim, reply, state)).rejects.toMatchObject({ code: '23514' });
      expect((await request('GET', `/api/notes/${note.id}`)).json<Note>()).toEqual(note);
      expect((await request('GET', `/api/notes/${note.id}/versions`)).json<unknown[]>()).toHaveLength(1);
      expect((await store.detail(userId, id)).messages.at(-1)).toMatchObject({ status: 'running' });
      expect((await store.detail(userId, id)).messages.at(-1)).not.toHaveProperty('noteChange');
    } finally { await pool.query('ALTER TABLE agent_working_checkpoints DROP CONSTRAINT reject_append_checkpoint'); }
    await store.complete(userId, id, claim, reply, { ...state, summary: 'Committed' });
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>().revision).toBe(2);
  });

  it('routes automatic append and natural-language undo through the same durable business transaction', async () => {
    const note = await createNote();
    modelFactory = async () => fakeModel().respond(new AIMessage('New itinerary content'));
    const input = { id: randomUUID(), noteId: note.id, requestId: randomUUID(), content: 'Add the itinerary' };
    const added = await request('POST', '/api/conversations', input);
    expect(added.statusCode, added.body).toBe(201);
    expect(added.json<ConversationDetail>().messages.at(-1)).toMatchObject({ status: 'completed', noteChange: { kind: 'append', noteId: note.id } });
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>().document.content).toEqual([...note.document.content!, ...textToDocument('New itinerary content').content!]);
    modelFactory = async () => fakeModel().respondWithTools([{ name: 'undo_note_append', args: {} }]).respond(new AIMessage('已撤回本次追加。'));
    const turn = { requestId: randomUUID(), content: '不满意，撤回刚才追加的内容' };
    const undone = await request('POST', `/api/conversations/${input.id}/messages`, turn);
    expect(undone.statusCode, undone.body).toBe(201);
    expect(undone.json<ConversationDetail>().messages.at(-1)).toMatchObject({ status: 'completed', noteChange: { kind: 'undo', undoOf: added.json<ConversationDetail>().messages.at(-1)!.id } });
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>()).toMatchObject({ title: note.title, document: note.document, revision: 3 });
    expect((await request('POST', `/api/conversations/${input.id}/messages`, turn)).statusCode).toBe(200);
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>().revision).toBe(3);
    modelFactory = async () => fakeModel().respond(new AIMessage('Independent chat, no note write'));
    const independent = await request('POST', '/api/conversations', { id: randomUUID(), noteId: null, requestId: randomUUID(), content: 'Just chat' });
    expect(independent.json<ConversationDetail>().messages.at(-1)).toMatchObject({ status: 'completed' });
    expect(independent.json<ConversationDetail>().messages.at(-1)).not.toHaveProperty('noteChange');
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>().revision).toBe(3);
  });

  it('fences stale append attempts and rolls back an undo together with its receipt on checkpoint failure', async () => {
    const note = await createNote();
    const store = new ConversationStore(pool);
    const id = randomUUID();
    const turn = { requestId: randomUUID(), content: 'Append once after retry' };
    const stale = (await store.claim(userId, id, turn, { noteId: note.id }))!;
    const append: ConversationReply = { content: 'Added', noteAction: { kind: 'append', document: textToDocument('Retain unless undo commits'), summary: 'Retain unless undo commits' } };
    await pool.query("UPDATE agent_messages SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [stale.assistantId]);
    await store.detail(userId, id);
    const current = (await store.claim(userId, id, { ...turn, retry: true }))!;
    await store.complete(userId, id, stale, append);
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>()).toEqual(note);
    await store.complete(userId, id, current, append);
    const appended = (await request('GET', `/api/notes/${note.id}`)).json<Note>();
    const undo = (await store.claim(userId, id, { requestId: randomUUID(), content: 'Undo it' }))!;
    const action: ConversationReply = { content: 'Undo staged', noteAction: { kind: 'undo', messageId: current.assistantId } };
    const state = { ...await snapshot(store, id, action.content), summary: 'reject-undo-checkpoint' };
    await pool.query("ALTER TABLE agent_working_checkpoints ADD CONSTRAINT reject_undo_checkpoint CHECK(state->>'summary'<>'reject-undo-checkpoint')");
    try {
      await expect(store.complete(userId, id, undo, action, state)).rejects.toMatchObject({ code: '23514' });
      expect((await request('GET', `/api/notes/${note.id}`)).json<Note>()).toEqual(appended);
      expect((await store.detail(userId, id)).messages[1].noteChange?.undoneBy).toBeUndefined();
      expect((await request('GET', `/api/notes/${note.id}/versions`)).json<unknown[]>()).toHaveLength(2);
    } finally { await pool.query('ALTER TABLE agent_working_checkpoints DROP CONSTRAINT reject_undo_checkpoint'); }
    await store.complete(userId, id, undo, action, { ...state, summary: 'Committed undo' });
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>()).toMatchObject({ revision: 3, document: note.document });
    expect((await store.detail(userId, id)).messages[1].noteChange?.undoneBy).toBe(undo.assistantId);
  });

  it('does not let an unlinked conversation, foreign owner, trashed note or mixed action change a note', async () => {
    const note = await createNote();
    const store = new ConversationStore(pool);
    const id = randomUUID();
    const claim = (await store.claim(userId, id, { requestId: randomUUID(), content: 'Append content' }, { noteId: note.id }))!;
    const append: ConversationReply = { content: 'Added', noteAction: { kind: 'append', document: textToDocument('New content'), summary: 'New content' } };
    await expect(store.complete(`foreign-${randomUUID()}`, id, claim, append)).rejects.toMatchObject({ status: 404 });
    await expect(store.complete(userId, id, claim, { ...append, proposal: { baseRevision: 1, title: 'Must not replace', document: textToDocument('Replacement'), summary: 'Conflicting action' } })).rejects.toMatchObject({ code: 'DUPLICATE_NOTE_ACTION' });
    const standalone = randomUUID();
    const unlinked = (await store.claim(userId, standalone, { requestId: randomUUID(), content: 'Unlinked' }, { noteId: null }))!;
    await expect(store.complete(userId, standalone, unlinked, append)).rejects.toMatchObject({ status: 404 });
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>()).toEqual(note);
    await request('DELETE', `/api/notes/${note.id}`);
    await expect(store.complete(userId, id, claim, append)).rejects.toMatchObject({ status: 404 });
    expect((await store.detail(userId, id)).messages.at(-1)).toMatchObject({ status: 'running' });
    expect((await pool.query('SELECT count(*)::int AS count FROM note_versions WHERE note_id=$1', [note.id])).rows[0].count).toBe(2);
  });

  it('rolls back an append cancelled while waiting for a connection or note lock', async () => {
    const note = await createNote();
    const store = new ConversationStore(pool);
    const id = randomUUID();
    const claim = (await store.claim(userId, id, { requestId: randomUUID(), content: 'Cancelled append' }, { noteId: note.id }))!;
    const controller = new AbortController();
    const blocker = await pool.connect();
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM notes WHERE id=$1 FOR UPDATE', [note.id]);
    const reply: ConversationReply = { content: 'Must not commit', noteAction: { kind: 'append', document: textToDocument('Must not commit'), summary: 'Cancelled append' } };
    const pending = store.complete(userId, id, claim, reply, undefined, controller.signal);
    const result = pending.then(() => 'committed', error => error.name as string);
    try {
      await expect.poll(async () => mode === 'local' ? pool.waitingCount > 0 : Number((await pool.query("SELECT count(*) AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT n.* FROM notes n JOIN agent_conversations%'")).rows[0].count) > 0).toBe(true);
      controller.abort();
    } finally { await blocker.query('ROLLBACK'); blocker.release(); }
    expect(await result).toBe('AbortError');
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>()).toEqual(note);
    expect((await store.detail(userId, id)).messages.at(-1)).toMatchObject({ status: 'running', content: '' });
  });

  it('finds visible note content through quick lookup', async () => {
    const phrase = `quick-visible-${randomUUID()}`;
    const created = await request('POST', '/api/notes', { title: 'Quick lookup parity', document: textToDocument(phrase) });
    expect(created.statusCode, created.body).toBe(201);
    const { id, title, updatedAt } = created.json<Note>();
    const found = await request('GET', `/api/notes/lookup?q=${phrase}`);
    expect(found.statusCode, found.body).toBe(200);
    expect(found.json()).toEqual([{ id, title, updatedAt }]);
  });

  it('serializes stale note revisions, restores history as a new version and preserves trash semantics', async () => {
    const note = await createNote();
    const updates = await Promise.all(['First edit', 'Second edit'].map(title => request('PATCH', `/api/notes/${note.id}`, { title, baseRevision: 1 })));
    expect(updates.map(response => response.statusCode).sort()).toEqual([200, 409]);
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>().revision).toBe(2);
    const versions = await request('GET', `/api/notes/${note.id}/versions`);
    expect(versions.statusCode, versions.body).toBe(200);
    expect(versions.json<{ revision: number }[]>().map(version => version.revision)).toEqual([2, 1]);
    expect((await request('POST', `/api/notes/${note.id}/versions/1/restore`, { baseRevision: 1 })).statusCode).toBe(409);
    const restored = await request('POST', `/api/notes/${note.id}/versions/1/restore`, { baseRevision: 2 });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json<Note>()).toMatchObject({ title: note.title, document: note.document, revision: 3 });
    expect((await request('DELETE', `/api/notes/${note.id}`)).statusCode).toBe(200);
    expect((await request('GET', `/api/notes/${note.id}`)).statusCode).toBe(404);
    expect((await request('GET', '/api/notes')).json<Note[]>().some(entry => entry.id === note.id)).toBe(false);
    expect((await request('GET', '/api/notes?trash=1')).json<Note[]>().some(entry => entry.id === note.id)).toBe(true);
    const trashed = (await request('GET', `/api/notes/${note.id}?trash=1`)).json<Note>();
    expect(trashed.deletedAt).not.toBeNull();
    expect((await request('PATCH', `/api/notes/${note.id}`, { title: 'Cannot edit trash', baseRevision: trashed.revision })).statusCode).toBe(404);
    const untrashed = await request('POST', `/api/notes/${note.id}/restore`);
    expect(untrashed.statusCode, untrashed.body).toBe(200);
    expect(untrashed.json<Note>()).toMatchObject({ deletedAt: null, title: note.title });
  });

  it('accepts a proposal concurrently exactly once and refuses a stale proposal without losing a manual edit', async () => {
    const note = await createNote();
    const created = await request('POST', `/api/notes/${note.id}/proposals`, { baseRevision: 1, title: 'Confirmed proposal', document: textToDocument('Proposed text'), summary: 'Synthetic proposal' });
    expect(created.statusCode, created.body).toBe(201);
    const proposal = created.json<Proposal>();
    const accepted = await Promise.all(Array.from({ length: 3 }, () => request('POST', `/api/proposals/${proposal.id}/accept`, { baseRevision: 1 })));
    expect(accepted.map(response => response.statusCode)).toEqual([200, 200, 200]);
    expect(accepted.map(response => response.json<Note>())).toEqual(Array.from({ length: 3 }, () => accepted[0].json<Note>()));
    expect(accepted[0].json<Note>().revision).toBe(2);
    expect((await pool.query('SELECT count(*)::int AS count FROM note_versions WHERE note_id=$1', [note.id])).rows[0].count).toBe(2);
    const pending = await request('POST', `/api/notes/${note.id}/proposals`, { baseRevision: 2, title: 'Now stale', document: textToDocument('Must not overwrite'), summary: 'Old snapshot' });
    expect(pending.statusCode, pending.body).toBe(201);
    const manual = await request('PATCH', `/api/notes/${note.id}`, { baseRevision: 2, title: 'Manual revision' });
    expect(manual.statusCode).toBe(200);
    expect((await request('POST', `/api/proposals/${pending.json<Proposal>().id}/accept`, { baseRevision: 2 })).statusCode).toBe(409);
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>()).toMatchObject({ revision: 3, title: 'Manual revision' });
    expect((await request('POST', `/api/proposals/${proposal.id}/accept`, { baseRevision: 1 })).json<Note>()).toEqual(accepted[0].json<Note>());
  });

  it('preserves private PNG and WAV multipart bytes, note references and content types across a full reopen', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
    const wav = Buffer.alloc(48);
    wav.write('RIFF', 0); wav.writeUInt32LE(40, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write('data', 36); wav.writeUInt32LE(4, 40); wav.writeInt16LE(1200, 44); wav.writeInt16LE(-1200, 46);
    const uploads: { asset: Asset; bytes: Buffer; mime: string }[] = [];
    for (const [filename, mime, bytes] of [['pixel.png', 'image/png', png], ['voice.wav', 'audio/wav', wav]] as const) {
      const boundary = `parity-${randomUUID()}`;
      const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]);
      const response = await app.inject({ method: 'POST', url: '/api/assets', headers: { ...headers(), 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
      expect(response.statusCode, response.body).toBe(201);
      const asset = response.json<Asset>();
      expect(asset).toMatchObject({ name: filename, mime, size: bytes.length });
      const fetched = await request('GET', asset.url);
      expect(fetched.statusCode).toBe(200);
      expect(fetched.rawPayload).toEqual(bytes);
      expect(fetched.headers['content-type']).toContain(mime);
      uploads.push({ asset, bytes, mime });
    }
    const document: DocumentNode = { type: 'doc', content: uploads.map(({ asset }, index) => ({ type: index ? 'audio' : 'image', attrs: { src: asset.url } })) };
    const saved = await request('POST', '/api/notes', { title: 'Private media', document });
    expect(saved.statusCode, saved.body).toBe(201);
    const note = saved.json<Note>();
    let otherApp: typeof app | undefined;
    try {
      let otherCookie = '';
      if (mode === 'local') otherApp = await createApp({ pool, dataDir: directory, localIdentity: { id: `other-${randomUUID()}`, name: 'Other local profile', email: 'other@device.invalid' } });
      else {
        const signup = await request('POST', '/api/auth/sign-up/email', { email: `other-${randomUUID()}@example.test`, password: randomUUID(), name: 'Other parity owner' });
        expect(signup.statusCode, signup.body).toBe(200);
        otherCookie = signup.cookies.map(entry => `${entry.name}=${entry.value}`).join('; ');
      }
      for (const { asset } of uploads) {
        const response = await (otherApp ?? app).inject({ url: asset.url, headers: { ...headers(), cookie: otherCookie } });
        expect(response.statusCode).toBe(404);
      }
      const stolen = await (otherApp ?? app).inject({ method: 'POST', url: '/api/notes', headers: { ...headers(), cookie: otherCookie }, payload: { title: 'Unauthorized references', document } });
      expect(stolen.statusCode).toBe(400);
    } finally { await otherApp?.close(); }
    await close();
    await open();
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>().document).toEqual(document);
    for (const { asset, bytes, mime } of uploads) {
      const response = await request('GET', asset.url);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.rawPayload).toEqual(bytes);
      expect(response.headers['content-type']).toContain(mime);
    }
  });

  it('creates, searches and revision-checks confirmed personal memories without cross-user leakage', async () => {
    const created = await request('POST', '/api/memories', { key: 'Departure preference', value: 'Shanghai museums' });
    expect(created.statusCode, created.body).toBe(201);
    const memory = created.json<PersonalMemory>();
    const store = new PersonalMemoryStore(pool);
    expect(await store.search(userId, 'Shanghai')).toEqual([memory]);
    expect(await store.search(`other-${randomUUID()}`, 'Shanghai')).toEqual([]);
    const updated = await request('PATCH', `/api/memories/${memory.id}`, { baseRevision: 1, key: memory.key, value: 'Hangzhou museums' });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json<PersonalMemory>().revision).toBe(2);
    expect((await request('PATCH', `/api/memories/${memory.id}`, { baseRevision: 1, key: memory.key, value: 'Stale memory' })).statusCode).toBe(409);
    expect((await request('DELETE', `/api/memories/${memory.id}`, { baseRevision: 1 })).statusCode).toBe(409);
    expect(await store.search(userId, 'Hangzhou')).toEqual([updated.json<PersonalMemory>()]);
    expect((await request('DELETE', `/api/memories/${memory.id}`, { baseRevision: 2 })).statusCode).toBe(204);
    expect(await store.search(userId, 'Hangzhou')).toEqual([]);
  });

  it('enforces the one-hundred-memory limit when concurrent creates compete for the last slot', async () => {
    const owner = `quota-${randomUUID()}`;
    const store = new PersonalMemoryStore(pool);
    for (let index = 0; index < 99; index++) await store.create(owner, { key: `Preference ${index}`, value: 'Synthetic fixture' });
    const competing = await Promise.allSettled(Array.from({ length: 4 }, (_, index) => store.create(owner, { key: `Final preference ${index}`, value: 'Synthetic fixture' })));
    expect(competing.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = competing.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(rejected).toHaveLength(3);
    for (const result of rejected) expect(result.reason).toMatchObject({ code: 'MEMORY_LIMIT', status: 409 });
    expect(await store.list(owner)).toHaveLength(100);
    expect((await pool.query('SELECT count(*)::int AS count FROM personal_memories WHERE user_id=$1', [owner])).rows[0].count).toBe(100);
  });

  it('atomically publishes a linked reply, proposal, results, automatic memory update and checkpoint exactly once', async () => {
    const note = await createNote();
    const store = new ConversationStore(pool);
    const id = randomUUID();
    const turn = { requestId: randomUUID(), content: 'Prepare a revision and remember my preference' };
    const claim = (await store.claim(userId, id, turn, { noteId: note.id }))!;
    expect(claim).not.toBeNull();
    const reply: ConversationReply = {
      content: 'Synthetic answer awaiting confirmation',
      proposal: { baseRevision: 1, title: 'Pending suggestion', document: textToDocument('Unapplied proposal'), summary: 'Synthetic rewrite' },
      businessResults: [{ tool: 'synthetic_lookup', query: { destination: 'Kyoto' }, data: { fixture: true, route: 'SYNTHETIC-1' } }],
      memorySuggestion: { key: 'Travel preference', value: 'Museums', reason: 'Synthetic durable preference' },
    };
    const state = await snapshot(store, id, reply.content);
    await store.complete(userId, id, claim, reply, state);
    const detail = await store.detail(userId, id);
    expect(detail.messages).toHaveLength(2);
    expect(detail.messages[1]).toMatchObject({ status: 'completed', content: reply.content, businessResults: reply.businessResults, memorySuggestion: { ...reply.memorySuggestion, result: { status: 'applied', operation: 'created' } }, proposal: { status: 'pending', baseRevision: 1, document: reply.proposal!.document } });
    expect((await store.workingState(userId, id)).state).toMatchObject({ summary: state.summary, conditions: state.conditions, progress: state.progress, throughMessageId: claim.assistantId });
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>()).toEqual(note);
    expect(await new PersonalMemoryStore(pool).list(userId)).toEqual([expect.objectContaining({ key: reply.memorySuggestion!.key, value: reply.memorySuggestion!.value, revision: 1 })]);
    await store.complete(userId, id, claim, { ...reply, content: 'Must not overwrite' }, { ...state, summary: 'Must not overwrite' });
    expect((await store.detail(userId, id)).messages).toEqual(detail.messages);
    expect((await pool.query('SELECT id FROM proposals WHERE note_id=$1', [note.id])).rowCount).toBe(1);
    await expect(store.claim(userId, id, turn, { noteId: note.id })).resolves.toBeNull();
    await expect(store.claim(userId, id, { ...turn, content: 'Different request content' })).rejects.toMatchObject({ code: 'REQUEST_CONFLICT', status: 409 });
  });

  it('rolls back all published artifacts on checkpoint failure while preserving the prior checkpoint and pending turn', async () => {
    const note = await createNote();
    const store = new ConversationStore(pool);
    const id = randomUUID();
    const first = (await store.claim(userId, id, { requestId: randomUUID(), content: 'Initial committed turn' }, { noteId: note.id }))!;
    await store.complete(userId, id, first, { content: 'Initial answer' }, await snapshot(store, id, 'Initial answer'));
    const original = (await store.workingState(userId, id)).state;
    const next = (await store.claim(userId, id, { requestId: randomUUID(), content: 'Must publish atomically' }))!;
    const state = { ...await snapshot(store, id, 'Must roll back'), summary: 'runtime-parity-reject' };
    await pool.query("ALTER TABLE agent_working_checkpoints ADD CONSTRAINT runtime_parity_reject CHECK(state->>'summary'<>'runtime-parity-reject')");
    try {
      await expect(store.complete(userId, id, next, {
        content: 'Must roll back',
        proposal: { baseRevision: 1, title: 'Not published', document: textToDocument('Not published'), summary: 'Atomicity fixture' },
        businessResults: [{ tool: 'synthetic_lookup', query: {}, data: ['not published'] }],
        memorySuggestion: { key: 'Not published', value: 'Museums', reason: 'Atomicity fixture' },
      }, state)).rejects.toMatchObject({ code: '23514' });
      const failed = (await store.detail(userId, id)).messages.at(-1)!;
      expect(failed).toMatchObject({ id: next.assistantId, status: 'running', content: '', proposal: null });
      expect(failed.businessResults).toBeUndefined();
      expect(failed.memorySuggestion).toBeUndefined();
      expect((await new PersonalMemoryStore(pool).list(userId)).some(memory => memory.key === 'Not published')).toBe(false);
      expect((await pool.query('SELECT id FROM proposals WHERE note_id=$1', [note.id])).rowCount).toBe(0);
      expect((await store.workingState(userId, id)).state).toEqual(original);
    } finally { await pool.query('ALTER TABLE agent_working_checkpoints DROP CONSTRAINT runtime_parity_reject'); }
    await store.complete(userId, id, next, { content: 'Recovered after rollback' }, { ...state, summary: 'Recovered' });
    expect((await store.detail(userId, id)).messages.at(-1)).toMatchObject({ status: 'completed', content: 'Recovered after rollback' });
  });

  it('fences expired attempts and retains failed messages while allowing only the current retry to publish', async () => {
    const store = new ConversationStore(pool);
    const id = randomUUID();
    const turn = { requestId: randomUUID(), content: 'Retry this turn' };
    const old = (await store.claim(userId, id, turn, { noteId: null }))!;
    await pool.query("UPDATE agent_messages SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [old.assistantId]);
    expect((await store.detail(userId, id)).messages.at(-1)).toMatchObject({ status: 'failed' });
    const current = (await store.claim(userId, id, { ...turn, retry: true }))!;
    expect(current.attempt).not.toBe(old.attempt);
    await store.complete(userId, id, old, { content: 'Stale answer' }, await snapshot(store, id, 'Stale answer'));
    expect((await store.workingState(userId, id)).state).toBeNull();
    expect((await store.detail(userId, id)).messages.at(-1)).toMatchObject({ status: 'running', content: '' });
    await store.complete(userId, id, current, { content: 'Current retry answer' }, await snapshot(store, id, 'Current retry answer'));
    await store.fail(userId, id, old, 'Stale error');
    const detail = await store.detail(userId, id);
    expect(detail.messages).toHaveLength(2);
    expect(detail.messages.at(-1)).toMatchObject({ status: 'completed', content: 'Current retry answer', error: null });
  });

  it('pages the complete message archive without loss or duplication and rejects foreign owners and malformed cursors', async () => {
    const store = new ConversationStore(pool);
    const id = randomUUID();
    const claim = (await store.claim(userId, id, { requestId: randomUUID(), content: 'Oldest original message' }, { noteId: null }))!;
    await store.complete(userId, id, claim, { content: 'Oldest original answer' });
    await pool.query("WITH turns AS MATERIALIZED (SELECT gen_random_uuid() AS request_id,n FROM generate_series(1,52) n) INSERT INTO agent_messages(id,conversation_id,request_id,role,content,status) SELECT gen_random_uuid(),$1,request_id,role,'synthetic-archive-'||n||'-'||role,'completed' FROM turns CROSS JOIN (VALUES ('user'),('assistant')) AS roles(role) ORDER BY n,role DESC", [id]);
    const pages: ConversationArchivePage[] = [];
    let cursor: string | null = null;
    do {
      const response = await request('GET', `/api/conversations/${id}/archive${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
      expect(response.statusCode, response.body).toBe(200);
      const page = response.json<ConversationArchivePage>();
      expect(page.items.length).toBeGreaterThan(0);
      expect(page.items.length).toBeLessThanOrEqual(50);
      pages.unshift(page);
      cursor = page.nextCursor;
      expect(pages.length).toBeLessThanOrEqual(3);
    } while (cursor);
    const messages = pages.flatMap(page => page.items);
    expect(pages.map(page => page.items.length)).toEqual([6, 50, 50]);
    expect(messages).toEqual((await store.detail(userId, id)).messages);
    expect(new Set(messages.map(message => message.id)).size).toBe(106);
    expect(messages[0].content).toBe('Oldest original message');
    await expect(store.archive(`other-${randomUUID()}`, id)).rejects.toMatchObject({ status: 404 });
    for (const invalid of ['invalid', Buffer.from('-1').toString('base64url'), Buffer.from('1 OR 1=1').toString('base64url')]) {
      expect((await request('GET', `/api/conversations/${id}/archive?cursor=${encodeURIComponent(invalid)}`)).statusCode).toBe(400);
    }
  });

  it('routes a synthetic note-agent result through the same guarded proposal service without applying it', async () => {
    const note = await createNote();
    const model = fakeModel().respondWithTools([{ name: 'propose_note_changes', args: { title: 'Synthetic direct proposal', document: textToDocument('Unapplied direct agent result'), summary: 'Deterministic direct-agent fixture' } }]).respond(new AIMessage('Await explicit confirmation.'));
    modelFactory = async () => model;
    const response = await request('POST', `/api/notes/${note.id}/agent`, { instruction: 'Propose a rewritten note without applying it' });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json<Proposal>()).toMatchObject({ noteId: note.id, baseRevision: 1, title: 'Synthetic direct proposal', status: 'pending' });
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>()).toEqual(note);
    expect((await pool.query('SELECT id FROM proposals WHERE note_id=$1', [note.id])).rowCount).toBe(1);
    expect(model.calls).toHaveLength(2);
  });

  it('executes a synthetic tool-backed agent without changing the source and applies personal memory automatically', async () => {
    const note = await createNote();
    const model = fakeModel().respondWithTools([
      { name: 'propose_note_changes', args: { title: 'Synthetic agent proposal', document: textToDocument('Pending agent text'), summary: 'Deterministic tool fixture' } },
      { name: 'update_working_state', args: { conditions: { destination: 'Kyoto' }, progress: 'Await confirmation' } },
      { name: 'suggest_personal_memory', args: { key: 'Synthetic museum preference', value: 'Prefer museums', reason: 'Synthetic durable preference' } },
    ]).respond(new AIMessage('Synthetic proposal and confirmation; memory updated automatically.'));
    modelFactory = async () => model;
    const input = { id: randomUUID(), noteId: note.id, requestId: randomUUID(), content: 'Edit the note and remember my museum preference' };
    const response = await request('POST', '/api/conversations', input);
    expect(response.statusCode, response.body).toBe(201);
    const detail = response.json<ConversationDetail>();
    expect(detail.messages.at(-1)).toMatchObject({ status: 'completed', content: 'Synthetic proposal and confirmation; memory updated automatically.', proposal: { status: 'pending', baseRevision: 1 }, memorySuggestion: { key: 'Synthetic museum preference', value: 'Prefer museums', result: { status: 'applied', operation: 'created' } } });
    expect(detail.messages.at(-1)!.businessResults).toEqual([{ tool: 'update_working_state', query: { conditions: { destination: 'Kyoto' }, progress: 'Await confirmation' }, data: { scope: 'conversation' } }]);
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>()).toEqual(note);
    expect((await request('GET', '/api/memories')).json<PersonalMemory[]>()).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'Synthetic museum preference', value: 'Prefer museums', revision: 1 })]));
    const repeated = await request('POST', '/api/conversations', input);
    expect(repeated.statusCode, repeated.body).toBe(200);
    expect(repeated.json<ConversationDetail>()).toEqual(detail);
    expect(model.calls).toHaveLength(2);
  });

  it('reopens an interrupted claimed turn and retries without accepting a stale attempt', async () => {
    const id = randomUUID();
    const turn = { requestId: randomUUID(), content: 'Interrupted synthetic turn' };
    const stale = (await new ConversationStore(pool).claim(userId, id, turn, { noteId: null }))!;
    await close();
    await open();
    let calls = 0;
    modelFactory = async () => { calls++; return syntheticModel(); };
    const replay = await request('POST', '/api/conversations', { id, noteId: null, ...turn });
    expect(replay.statusCode).toBe(200);
    expect(replay.json<ConversationDetail>().messages.at(-1)?.status).toBe('running');
    expect(calls).toBe(0);
    await pool.query("UPDATE agent_messages SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [stale.assistantId]);
    const retry = await request('POST', `/api/conversations/${id}/messages`, { ...turn, retry: true });
    expect(retry.statusCode, retry.body).toBe(200);
    const store = new ConversationStore(pool);
    await store.complete(userId, id, stale, { content: 'Stale write' });
    expect(calls).toBe(1);
    expect((await store.detail(userId, id)).messages.map(message => message.content)).toEqual([turn.content, 'Synthetic reply; no model network request.']);
  }, 60_000);

  it('reopens all three durable memory layers and retrieves confirmed personal memory in a new synthetic conversation', async () => {
    const created = await request('POST', '/api/memories', { key: 'Persistent departure', value: 'Shanghai parity fixture' });
    expect(created.statusCode, created.body).toBe(201);
    const memory = created.json<PersonalMemory>();
    const note = await createNote();
    modelFactory = async () => fakeModel()
      .respondWithTools([{ name: 'update_working_state', args: { conditions: { destination: 'Kyoto', budget: '8000' }, progress: 'Await dates' } }])
      .respond(new AIMessage('Synthetic itinerary answer.'))
      .respond(new AIMessage('Synthetic summary: Kyoto budget 8000.'));
    const id = randomUUID();
    const initial = await request('POST', '/api/conversations', { id, noteId: note.id, requestId: randomUUID(), content: 'Initial Kyoto request, budget 8000' });
    expect(initial.statusCode, initial.body).toBe(201);
    expect(initial.json<ConversationDetail>().messages.at(-1)?.status).toBe('completed');
    for (let round = 1; round < 7; round++) {
      const response = await request('POST', `/api/conversations/${id}/messages`, { requestId: randomUUID(), content: `Synthetic follow-up ${round}` });
      expect(response.statusCode, response.body).toBe(201);
      expect(response.json<ConversationDetail>().messages.at(-1)?.status, response.body).toBe('completed');
    }
    const original = await new ConversationStore(pool).workingState(userId, id);
    expect(original.state).toMatchObject({ summary: 'Synthetic summary: Kyoto budget 8000.', conditions: { destination: 'Kyoto', budget: '8000' }, progress: 'Await dates' });
    expect(original.state!.recent).toHaveLength(10);
    expect(original.messages).toHaveLength(10);
    const originalDetail = (await request('GET', `/api/conversations/${id}`)).json<ConversationDetail>();
    expect(originalDetail.messages).toHaveLength(14);
    const writtenNote = (await request('GET', `/api/notes/${note.id}`)).json<Note>();
    expect(writtenNote.document.content).toEqual([...note.document.content!, ...Array.from({ length: 7 }, () => textToDocument('Synthetic itinerary answer.').content![0])]);
    expect(writtenNote.revision).toBe(8);
    await close();
    await open();
    expect(app.server.listening).toBe(false);
    expect((await request('GET', `/api/notes/${note.id}`)).json<Note>()).toEqual(writtenNote);
    expect((await request('GET', `/api/conversations/${id}`)).json<ConversationDetail>()).toEqual(originalDetail);
    expect((await new ConversationStore(pool).workingState(userId, id))).toEqual(original);
    expect((await request('GET', '/api/memories')).json<PersonalMemory[]>()).toContainEqual(memory);
    const model = fakeModel().respondWithTools([{ name: 'search_personal_memories', args: { query: 'Persistent departure' } }]).respond(new AIMessage('Synthetic retrieval saw the confirmed Shanghai fixture.'));
    modelFactory = async () => model;
    const next = await request('POST', '/api/conversations', { id: randomUUID(), noteId: null, requestId: randomUUID(), content: 'Retrieve my confirmed departure preference' });
    expect(next.statusCode, next.body).toBe(201);
    expect(next.json<ConversationDetail>().messages.at(-1)).toMatchObject({ status: 'completed', content: 'Synthetic retrieval saw the confirmed Shanghai fixture.' });
    expect(model.calls).toHaveLength(2);
    expect(JSON.stringify(model.calls[0])).not.toContain(memory.value);
    expect(JSON.stringify(model.calls[1])).toContain(memory.value);
  }, 60_000);
});
