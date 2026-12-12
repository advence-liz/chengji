import { fakeModel } from '@langchain/core/testing';
import { agentPromptCatalog } from '../../../packages/agent/src/index.ts';
import { defaultRuntimeConfig, type RuntimeSnapshot } from './runtime-management.ts';
import { migrateAgentRuns } from './agent-runs.ts';
import { registerAgentRoutes } from './agent-routes.ts';
import type { ApiServices } from './app.ts';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import Fastify, { type FastifyInstance } from 'fastify';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { DomainError, textToDocument } from '../../../packages/core/src/index.ts';
import type { SelectionGeneration } from '../../../packages/agent/src/selection-proposal.ts';
import { migrateNotes, NotesStore } from './store.ts';
import { migrateSelectionProposals, registerSelectionProposalRoutes } from './selection-proposals.ts';

let database: PGlite;
let pool: Pool;
let notes: NotesStore;
const owner = 'selection-owner';
const paragraph = (text: string) => textToDocument(text).content![0];
const generate = vi.fn(async ({ anchors }: SelectionGeneration) => ({ summary: 'only selected', edits: anchors.map(anchor => ({ ...anchor, after: [paragraph('rewritten block')] })) }));
const release = vi.fn(async () => {});
let controller: AbortController;
let app: FastifyInstance;
let services: ApiServices;
beforeAll(async () => {
  database = new PGlite(); await database.waitReady;
  pool = new Pool({ ...createPgConfig(database), max: 1, idleTimeoutMillis: 0 });
  await migrateNotes(pool); await migrateSelectionProposals(pool); await migrateAgentRuns(pool);
  notes = new NotesStore(pool);
}, 60_000);
beforeEach(async () => {
  vi.restoreAllMocks(); generate.mockClear(); release.mockClear(); controller = new AbortController();
  app = Fastify();
  app.setErrorHandler((error, _request, reply) => reply.code(error instanceof DomainError ? error.status : 400).send({ code: (error as DomainError).code, error: (error as Error).message }));
  services = { pool, dataDir: '', requireUser: async request => String(request.headers['x-user'] ?? owner), requestSignal: () => controller.signal, getNote: (uid, id) => notes.getNote(uid, id), createProposal: () => { throw new Error('full replacement forbidden'); }, acquireAgentPermit: async () => release };
  await registerSelectionProposalRoutes(app, services, generate);
});
afterEach(async () => { await app?.close(); });
afterAll(async () => { await pool?.end(); await database?.close(); });
async function source() {
  const note = await notes.create(owner, { title: 'local source', document: textToDocument('unchanged before\nselected block\nunchanged after') });
  return { note, body: { baseRevision: note.revision, instruction: 'shorten', anchors: [{ path: [1], before: note.document.content![1] }] } };
}
async function propose(noteId: string, body: Record<string, unknown>, user = owner) {
  return app.inject({ method: 'POST', url: `/api/notes/${noteId}/selection-proposals`, headers: { 'x-user': user }, payload: body });
}
async function accept(noteId: string, id: string, user = owner) {
  return app.inject({ method: 'POST', url: `/api/notes/${noteId}/selection-proposals/${id}/accept`, headers: { 'x-user': user }, payload: {} });
}

it('generates without writing and atomically applies only the anchored block after confirmation, with replay', async () => {
  const { note, body } = await source();
  const response = await propose(note.id, body);
  expect(response.statusCode).toBe(201);
  expect(await notes.getNote(owner, note.id)).toEqual(note);
  expect(generate.mock.calls.at(-1)?.[0]).toMatchObject({ anchors: body.anchors, instruction: 'shorten' });
  expect(generate.mock.calls.at(-1)?.[0]).not.toHaveProperty('note');
  const result = await accept(note.id, response.json().id);
  expect(result.statusCode).toBe(200);
  expect(result.json()).toMatchObject({ revision: 2, document: textToDocument('unchanged before\nrewritten block\nunchanged after') });
  expect((await accept(note.id, response.json().id)).json()).toEqual(result.json());
  expect((await pool.query('SELECT revision FROM note_versions WHERE note_id=$1 ORDER BY revision', [note.id])).rows).toEqual([{ revision: 1 }, { revision: 2 }]);
});

it('refuses foreign notes, forged anchors and duplicate selections before invoking the generator', async () => {
  const { note, body } = await source();
  expect((await propose(note.id, body, 'foreign')).statusCode).toBe(404);
  expect((await propose(note.id, { ...body, anchors: [{ path: [1], before: paragraph('forged') }] })).statusCode).toBe(409);
  expect((await propose(note.id, { ...body, anchors: [body.anchors[0], body.anchors[0]] })).statusCode).toBe(409);
  expect(generate).not.toHaveBeenCalled();
});

it('refuses stale or expired candidates and foreign acceptance without overwriting newer content', async () => {
  const { note, body } = await source();
  const proposal = (await propose(note.id, body)).json();
  expect((await accept(note.id, proposal.id, 'foreign')).statusCode).toBe(404);
  await notes.update(owner, note.id, { baseRevision: 1, document: textToDocument('newer draft') });
  expect((await accept(note.id, proposal.id)).statusCode).toBe(409);
  expect((await notes.getNote(owner, note.id)).document).toEqual(textToDocument('newer draft'));
  const other = await source();
  const expired = (await propose(other.note.id, other.body)).json();
  await pool.query("UPDATE selection_proposals SET expires_at=now()-interval '1 second' WHERE id=$1", [expired.id]);
  expect((await accept(other.note.id, expired.id)).statusCode).toBe(409);
});

it('times out promptly while retaining the execution permit until late generation settles', async () => {
  const { note, body } = await source();
  let finish!: (value: Awaited<ReturnType<typeof generate>>) => void;
  generate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const response = propose(note.id, body);
  await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
  controller.abort(new DOMException('test timeout', 'TimeoutError'));
  expect((await response).statusCode).toBe(504);
  expect(release).not.toHaveBeenCalled();
  finish({ summary: 'late', edits: body.anchors.map(anchor => ({ ...anchor, after: [paragraph('must not persist')] })) });
  await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  expect((await pool.query('SELECT id FROM selection_proposals WHERE note_id=$1', [note.id])).rowCount).toBe(0);
});

it('rolls back a confirmed candidate when cancellation arrives during final media validation', async () => {
  const { note, body } = await source();
  const proposal = (await propose(note.id, body)).json();
  const validate = NotesStore.prototype.validateDocument;
  vi.spyOn(NotesStore.prototype, 'validateDocument').mockImplementation(async function (this: NotesStore, ...args) {
    await validate.apply(this, args); controller.abort(new DOMException('cancelled', 'AbortError'));
  });
  expect((await accept(note.id, proposal.id)).statusCode).not.toBe(200);
  expect((await notes.getNote(owner, note.id)).revision).toBe(1);
  expect((await pool.query('SELECT status FROM selection_proposals WHERE id=$1', [proposal.id])).rows[0].status).toBe('pending');
});

async function managed(snapshot: RuntimeSnapshot, factory?: Parameters<typeof registerAgentRoutes>[2]) {
  await app.close(); app = Fastify();
  app.setErrorHandler((error, _request, reply) => reply.code(error instanceof DomainError ? error.status : 400).send({ code: (error as DomainError).code, error: (error as Error).message }));
  const getSnapshot = vi.fn(async () => snapshot);
  services.runtimeManagement = { snapshot: getSnapshot } as unknown as ApiServices['runtimeManagement'];
  if (factory) await registerAgentRoutes(app, services, factory);
  else await registerSelectionProposalRoutes(app, services, generate);
  return getSnapshot;
}
const runtime = (): RuntimeSnapshot => ({ version: 7, config: { ...defaultRuntimeConfig, model: 'fixture-selection', interactiveBudgetMs: 120_000 }, disabledTools: [], prompts: agentPromptCatalog.snapshot(7, { proposal: 'API_PINNED_SELECTION' }) });

it('refuses disabled selection editing before acquiring a permit or constructing a model', async () => {
  const snapshot = runtime(); snapshot.disabledTools = ['propose_selected_changes'];
  const factory = vi.fn(async () => fakeModel());
  const getSnapshot = await managed(snapshot, factory);
  const permit = vi.spyOn(services, 'acquireAgentPermit');
  const { note, body } = await source();
  const response = await propose(note.id, body);
  expect(response.statusCode, response.body).toBe(403);
  expect(response.json().code).toBe('TOOL_DISABLED');
  expect(getSnapshot).toHaveBeenCalledExactlyOnceWith(owner);
  expect(permit).not.toHaveBeenCalled(); expect(factory).not.toHaveBeenCalled();
});

it('pins one detached runtime snapshot across permit wait and model construction', async () => {
  const snapshot = runtime(); const original = structuredClone(snapshot);
  const { note, body } = await source();
  const model = fakeModel().respondWithTools([{ name: 'propose_selected_changes', args: { summary: 'selected', edits: [{ path: [1], after: [paragraph('managed candidate')] }] } }]);
  const factory = vi.fn(async () => model);
  const getSnapshot = await managed(snapshot, factory);
  vi.spyOn(services, 'acquireAgentPermit').mockImplementation(async () => {
    snapshot.config.model = 'changed-during-wait'; snapshot.config.maxInputTokens = 1024;
    snapshot.config.interactiveBudgetMs = 1;
    snapshot.prompts = agentPromptCatalog.snapshot(8, { proposal: 'NEW_TEMPLATE' });
    snapshot.disabledTools.push('propose_selected_changes'); return release;
  });
  const response = await propose(note.id, body);
  expect(response.statusCode, response.body).toBe(201);
  expect(getSnapshot).toHaveBeenCalledExactlyOnceWith(owner);
  expect(factory).toHaveBeenCalledExactlyOnceWith(original.config);
  expect(JSON.stringify(model.calls[0].messages[0].content)).toContain('API_PINNED_SELECTION');
  expect(await notes.getNote(owner, note.id)).toEqual(note);
  expect(release).toHaveBeenCalledOnce();
});

it('rejects a managed context overflow without saving a selection proposal', async () => {
  const snapshot = runtime(); snapshot.config.maxInputTokens = 1024; snapshot.config.maxOutputTokens = 256;
  const model = fakeModel().respondWithTools([{ name: 'propose_selected_changes', args: { summary: 'candidate', edits: [{ path: [1], after: [] }] } }]);
  await managed(snapshot, async () => model);
  const { note, body } = await source();
  const response = await propose(note.id, body);
  expect(response.statusCode, response.body).toBe(413);
  expect(response.json().code).toBe('CONTEXT_WINDOW_EXCEEDED'); expect(model.callCount).toBe(0);
  expect((await pool.query('SELECT id FROM selection_proposals WHERE note_id=$1', [note.id])).rowCount).toBe(0);
});

it('uses the managed execution lifetime and retains the permit until late generation settles', async () => {
  const snapshot = runtime(); snapshot.config.interactiveBudgetMs = 10_000;
  await managed(snapshot);
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const { note, body } = await source();
  let finish!: (value: Awaited<ReturnType<typeof generate>>) => void;
  generate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const response = propose(note.id, body);
  await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
  const observedBudgets = timeout.mock.calls.map(([budget]) => budget);
  controller.abort(new DOMException('test timeout', 'TimeoutError'));
  expect((await response).statusCode).toBe(504); expect(release).not.toHaveBeenCalled();
  finish({ summary: 'late', edits: body.anchors.map(anchor => ({ ...anchor, after: [] })) });
  await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  expect((await pool.query('SELECT id FROM selection_proposals WHERE note_id=$1', [note.id])).rowCount).toBe(0);
  expect(observedBudgets).toContain(10_000);
});

it('keeps the unconfigured fake-model factory path working without runtime management', async () => {
  await app.close(); app = Fastify();
  const model = fakeModel().respondWithTools([{ name: 'propose_selected_changes', args: { summary: 'selected', edits: [{ path: [1], after: [paragraph('fake candidate')] }] } }]);
  const factory = vi.fn(async () => model);
  await registerAgentRoutes(app, services, factory);
  const { note, body } = await source();
  const response = await propose(note.id, body);
  expect(response.statusCode, response.body).toBe(201);
  expect(factory).toHaveBeenCalledExactlyOnceWith();
  expect(await notes.getNote(owner, note.id)).toEqual(note);
});

it('makes the captured runtime configuration and prompt templates immutable for execution callbacks', async () => {
  await managed(runtime());
  const { note, body } = await source();
  const response = await propose(note.id, body);
  expect(response.statusCode, response.body).toBe(201);
  const input = generate.mock.calls.at(-1)![0] as SelectionGeneration & { runtimeConfig: object };
  expect(Object.isFrozen(input.runtimeConfig)).toBe(true);
  expect(Object.isFrozen(input.promptSnapshot)).toBe(true);
  expect(Object.isFrozen(input.promptSnapshot!.templates)).toBe(true);
});
