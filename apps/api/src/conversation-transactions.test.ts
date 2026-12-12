import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { textToDocument } from '../../../packages/core/src/index.ts';
import { migrateNotes, NotesStore } from './store.ts';
import { migrateConversationMemory, ConversationStore } from './conversation-store.ts';
import { migrateAgentRuns, AgentRunStore } from './agent-runs.ts';
import { migrateAgentCheckpoints } from './agent-checkpoints.ts';
import { createConversationTurn } from './conversation-turn.ts';

let database: PGlite;
let pool: Pool;
let store: ConversationStore;
let notes: NotesStore;
let runs: AgentRunStore;
const owner = 'atomic-conversation-owner';
beforeAll(async () => {
  database = new PGlite(); await database.waitReady;
  pool = new Pool({ ...createPgConfig(database), max: 1, idleTimeoutMillis: 0 });
  await migrateNotes(pool); await migrateConversationMemory(pool); await migrateAgentRuns(pool); await migrateAgentCheckpoints(pool);
  store = new ConversationStore(pool); notes = new NotesStore(pool); runs = new AgentRunStore(pool);
}, 60_000);
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { await pool?.end(); await database?.close(); });
function execute(model: ReturnType<typeof fakeModel>) {
  return createConversationTurn({ store, runs, memories: { search: async () => [] }, modelFactory: async () => model, acquireAgentPermit: async () => async () => {}, getNote: (uid, id) => notes.getNote(uid, id) });
}
async function source() {
  const note = await notes.create(owner, { title: 'atomic original', document: textToDocument('original') });
  const id = randomUUID();
  const claim = (await store.claim(owner, id, { requestId: randomUUID(), content: 'append safely' }, { noteId: note.id }))!;
  return { note, id, claim };
}

it('marks a claimed message failed when runtime compatibility validation rejects before model creation', async () => {
  const { id,claim }=await source();
  const modelFactory=vi.fn(async()=>fakeModel());
  const run=createConversationTurn({store,runs,memories:{search:async()=>[]},modelFactory,acquireAgentPermit:async()=>async()=>{},getNote:(uid,noteId)=>notes.getNote(uid,noteId),turnOptions:async()=>{throw new Error('incompatible runtime');}});
  await run(owner,id,claim).catch(()=>undefined);
  expect(modelFactory).not.toHaveBeenCalled();
  expect((await store.detail(owner,id)).messages.at(-1)?.status).toBe('failed');
});

it.each(['append', 'undo'] as const)('rejects a staged %s if another instance cancelled the run after its final fence', async kind => {
  const { note, id, claim: first } = await source();
  let claim = first;
  if (kind === 'undo') {
    await store.complete(owner, id, claim, { content: 'first append', noteAction: { kind: 'append', document: textToDocument('keep appended'), summary: 'original append' } });
    claim = (await store.claim(owner, id, { requestId: randomUUID(), content: '撤回追加' }))!;
  }
  const before = await notes.getNote(owner, note.id);
  const complete = store.complete.bind(store);
  vi.spyOn(store, 'complete').mockImplementation(async (...args) => {
    const [run] = await runs.list(owner, claim.requestId);
    await runs.cancel(owner, run.id);
    return complete(...args);
  });
  const model = kind === 'undo'
    ? fakeModel().respondWithTools([{ name: 'undo_note_append', args: {} }]).respond(new AIMessage('undo staged'))
    : fakeModel().respondWithTools([{ name: 'append_to_note', args: { document: textToDocument('must not append'), summary: 'new append' } }]).respond(new AIMessage('append staged'));
  await execute(model)(owner, id, claim);
  expect(await notes.getNote(owner, note.id)).toEqual(before);
  expect((await runs.list(owner, claim.requestId))[0].status).toBe('cancelled');
  expect((await store.detail(owner, id)).messages.at(-1)?.status).toBe('failed');
});

it('does not commit the staged note action if finishing the run fails', async () => {
  const { note, id, claim } = await source();
  const finish = runs.finish.bind(runs);
  vi.spyOn(runs, 'finish').mockImplementation(async (...args) => {
    if (args[3].status === 'completed') {
      await finish(...args);
      throw new Error('injected completed run persistence failure');
    }
    return finish(...args);
  });
  const model = fakeModel().respond(new AIMessage('must not persist this appended answer'));
  await execute(model)(owner, id, claim);
  expect(await notes.getNote(owner, note.id)).toEqual(note);
  expect((await store.detail(owner, id)).messages.at(-1)?.status).toBe('failed');
});

it('does not leave a message waiting if persisting the suspended run fails', async () => {
  const { id, claim } = await source();
  const finish = runs.finish.bind(runs);
  vi.spyOn(runs, 'finish').mockImplementation(async (...args) => {
    if (args[3].status === 'waiting_input') {
      await finish(...args);
      throw new Error('injected pending persistence failure');
    }
    return finish(...args);
  });
  const model = fakeModel().respondWithTools([{ name: 'ask_user', args: { question: '哪天出发？' } }]);
  await execute(model)(owner, id, claim).catch(() => undefined);
  expect((await store.detail(owner, id)).messages.at(-1)?.status).toBe('failed');
  expect((await runs.list(owner, claim.requestId))[0].status).toBe('failed');
});

it('rolls the run update back when its message attempt was replaced', async () => {
  const { note, id, claim } = await source();
  const execution = await runs.begin(owner, id, claim.requestId);
  await pool.query('UPDATE agent_messages SET attempt=$2 WHERE id=$1', [claim.assistantId, randomUUID()]);
  await expect(store.complete(owner, id, claim, { content: 'stale completion' }, undefined, undefined, client => runs.finish(owner, execution.run.id, execution.token, { status: 'completed' }, client))).rejects.toMatchObject({ code: 'TURN_LEASE_LOST' });
  expect((await runs.get(owner, execution.run.id)).status).toBe('running');
  expect(await notes.getNote(owner, note.id)).toEqual(note);
});

it('commits completed message and run through the same borrowed client', async () => {
  const { id, claim } = await source();
  const finish = vi.spyOn(runs, 'finish');
  await execute(fakeModel().respond(new AIMessage('saved once')))(owner, id, claim);
  const completed = finish.mock.calls.find(call => call[3].status === 'completed');
  expect(completed).toHaveLength(5);
  expect(completed?.[4]).toHaveProperty('query');
  expect((await runs.list(owner, claim.requestId))[0].status).toBe('completed');
  expect((await store.detail(owner, id)).messages.at(-1)?.status).toBe('completed');
});
