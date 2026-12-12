import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { fakeModel } from '@langchain/core/testing';
import * as agent from '../../../packages/agent/src/index.ts';
import type { WorkerExecution } from '../../../packages/core/src/tasks.ts';
import { migrateNotes } from './store.ts';
import { ConversationStore, migrateConversationMemory } from './conversation-store.ts';
import { AgentRunStore, migrateAgentRuns } from './agent-runs.ts';
import { migrateAgentCheckpoints } from './agent-checkpoints.ts';
import { createConversationTurn } from './conversation-turn.ts';

let db: PGlite; let pool: Pool; let store: ConversationStore; let runs: AgentRunStore;
const owner = 'worker-owner';
beforeAll(async () => {
  db = new PGlite(); await db.waitReady;
  pool = new Pool({ ...createPgConfig(db), max: 1, idleTimeoutMillis: 0 });
  await migrateNotes(pool); await migrateConversationMemory(pool); await migrateAgentRuns(pool); await migrateAgentCheckpoints(pool);
  store = new ConversationStore(pool); runs = new AgentRunStore(pool);
}, 60_000);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await pool?.end(); await db?.close(); });
async function source() {
  const id = randomUUID(); const claim = (await store.claim(owner, id, { requestId: randomUUID(), content: 'research' }, { noteId: null }))!;
  return { id, claim };
}
function worker(): WorkerExecution { return { workerId: randomUUID(), status: 'running', startedAt: new Date().toISOString() }; }
async function snapshot(id: string) { return (await store.detail(owner, id)).messages.at(-1)!; }

it('persists live workers, deduplicates, caps four, keeps terminal summaries across detail/archive/reopen without write receipts', async () => {
  const { id, claim } = await source(); const first = worker();
  expect(await store.recordWorker?.(owner, id, claim, first) ?? false).toBe(true);
  await store.recordWorker(owner, id, claim, first);
  expect(await snapshot(id)).toMatchObject({ status: 'running', content: '', workers: [first] });
  const completed = { ...first, status: 'completed' as const, finishedAt: new Date().toISOString(), summary: 'Useful findings' };
  await store.recordWorker(owner, id, claim, completed);
  await store.recordWorker(owner, id, claim, first);
  await store.recordWorker(owner, id, claim, { ...completed, status: 'failed', summary: 'late' });
  for (let i = 0; i < 4; i++) await store.recordWorker(owner, id, claim, worker());
  expect((await snapshot(id)).workers).toHaveLength(4);
  expect((await snapshot(id)).workers?.[0]).toEqual(completed);
  expect((await store.archive(owner, id)).items.at(-1)?.workers?.[0]).toEqual(completed);
  expect((await new ConversationStore(pool).detail(owner, id)).messages.at(-1)?.workers?.[0]).toEqual(completed);
  expect((await snapshot(id)).businessResults).toBeUndefined();
});

it('atomically fences user, conversation, request, attempt, expired message lease and terminal parents', async () => {
  const { id, claim } = await source(); const w = worker();
  for (const [uid, cid, current] of [ ['other', id, claim], [owner, randomUUID(), claim], [owner, id, { ...claim, requestId: randomUUID() }], [owner, id, { ...claim, attempt: randomUUID() }] ] as const) {
    expect(await store.recordWorker(uid, cid, current, w)).toBe(false);
  }
  await pool.query("UPDATE agent_messages SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [claim.assistantId]);
  expect(await store.recordWorker(owner, id, claim, w)).toBe(false);
  expect((await snapshot(id)).workers ?? []).toEqual([]);
  expect(await store.recordWorker(owner, id, claim, w)).toBe(false);
});

it('requires matching live agent run binding whenever a run exists and rejects stale/foreign/terminal/expired bindings', async () => {
  const { id, claim } = await source(); const run = await runs.begin(owner, id, claim.requestId); const w = worker();
  expect(await store.recordWorker(owner, id, claim, w)).toBe(false);
  expect(await store.recordWorker(owner, id, claim, w, { id: run.run.id, token: randomUUID() })).toBe(false);
  expect(await store.recordWorker(owner, id, claim, w, { id: randomUUID(), token: run.token })).toBe(false);
  expect(await store.recordWorker(owner, id, claim, w, { id: run.run.id, token: run.token })).toBe(true);
  await runs.finish(owner, run.run.id, run.token, { status: 'completed' });
  expect(await store.recordWorker(owner, id, claim, { ...w, status: 'completed' }, { id: run.run.id, token: run.token })).toBe(false);
  const next = await source(); const expired = await runs.begin(owner, next.id, next.claim.requestId);
  await pool.query("UPDATE agent_runs SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [expired.run.id]);
  expect(await store.recordWorker(owner, next.id, next.claim, worker(), { id: expired.run.id, token: expired.token })).toBe(false);
  expect(await store.recordWorker(owner, next.id, next.claim, worker(), { id: run.run.id, token: run.token })).toBe(false);
});

it.each(['cancel', 'fail', 'expire', 'archive-expire', 'claim-expire'] as const)('terminates only running workers on parent %s and preserves successful summaries', async action => {
  const { id, claim } = await source(); const good = { ...worker(), status: 'completed' as const, summary: 'retained' }; const pending = worker();
  await store.recordWorker(owner, id, claim, good); await store.recordWorker(owner, id, claim, pending);
  if (action === 'cancel') await store.cancelRequest(owner, id, claim.requestId);
  else if (action === 'fail') await store.fail(owner, id, claim, 'failed');
  else {
    await pool.query("UPDATE agent_messages SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [claim.assistantId]);
    if (action === 'archive-expire') await store.archive(owner, id);
    if (action === 'claim-expire') await store.claim(owner, id, { requestId: randomUUID(), content: 'next' });
  }
  const message = (await store.detail(owner, id)).messages.find(m => m.id === claim.assistantId)!;
  expect(message.workers?.[0]).toEqual(good);
  expect(message.workers?.[1]).toMatchObject({ status: action === 'cancel' ? 'cancelled' : 'failed', finishedAt: expect.any(String) });
  expect(await store.recordWorker(owner, id, claim, { ...pending, status: 'completed' })).toBe(false);
});

it('does not terminate workers while waiting for approval/input', async () => {
  for (const status of ['waiting_approval', 'waiting_input'] as const) {
    const { id, claim } = await source(); const w = worker(); await store.recordWorker(owner, id, claim, w);
    await store.pause(owner, id, claim, status);
    expect((await snapshot(id)).workers).toEqual([w]);
    expect(await store.recordWorker(owner, id, claim, { ...w, status: 'completed' })).toBe(false);
  }
});

it('migrates old messages to empty worker arrays idempotently without erasing snapshots', async () => {
  const { id, claim } = await source();
  expect((await pool.query('SELECT workers FROM agent_messages WHERE id=$1', [claim.assistantId])).rows[0].workers).toEqual([]);
  const w = worker(); await store.recordWorker(owner, id, claim, w);
  await migrateConversationMemory(pool); await migrateConversationMemory(pool);
  expect((await snapshot(id)).workers).toEqual([w]);
});

it('adds workers to actual legacy messages before any memory migration', async () => {
  const legacy = new PGlite(); await legacy.waitReady;
  const oldPool = new Pool({ ...createPgConfig(legacy), max: 1, idleTimeoutMillis: 0 });
  try {
    await migrateNotes(oldPool);
    const id = randomUUID(); const messageId = randomUUID();
    await oldPool.query('INSERT INTO agent_conversations(id,user_id,title) VALUES($1,$2,$3)', [id, owner, 'old']);
    await oldPool.query("INSERT INTO agent_messages(id,conversation_id,request_id,role,content,status) VALUES($1,$2,$3,'assistant','legacy answer','completed')", [messageId, id, randomUUID()]);
    await migrateConversationMemory(oldPool); await migrateConversationMemory(oldPool);
    expect((await oldPool.query('SELECT workers FROM agent_messages WHERE id=$1', [messageId])).rows[0].workers).toEqual([]);
    expect((await new ConversationStore(oldPool).detail(owner, id)).messages[0].content).toBe('legacy answer');
  } finally { await oldPool.end(); await legacy.close(); }
});

it('rejects malformed or model-supplied ownership and refuses stale attempts after retry', async () => {
  const { id, claim } = await source(); const w = worker();
  expect(await store.recordWorker(owner, id, claim, { ...w, summary: 'x'.repeat(2001) })).toBe(false);
  expect(await store.recordWorker(owner, id, claim, { ...w, ownerToken: randomUUID() } as WorkerExecution)).toBe(false);
  await store.recordWorker(owner, id, claim, w);
  await store.fail(owner, id, claim, 'retry');
  const next = (await store.claim(owner, id, { requestId: claim.requestId, content: claim.content, retry: true }))!;
  expect(await store.recordWorker(owner, id, claim, { ...w, status: 'completed' })).toBe(false);
  expect(await store.recordWorker(owner, id, next, { ...w, status: 'completed' })).toBe(false);
  expect((await snapshot(id)).workers?.[0].status).toBe('failed');
});

it('still forwards worker observations rejected after cancellation', async () => {
  const { id, claim } = await source(); const forwarded = vi.fn(async () => {}); const w = worker();
  vi.spyOn(agent, 'generateConversationReply').mockImplementation(async options => {
    await store.cancelRequest(owner, id, claim.requestId);
    await options.onEvent?.({ kind: 'worker', text: 'late', worker: w });
    return { content: 'late answer' };
  });
  const execute = createConversationTurn({ store, runs, memories: { search: async () => [] }, modelFactory: async () => fakeModel(), acquireAgentPermit: async () => async () => {}, getNote: async () => null });
  await execute(owner, id, claim, undefined, false, { onEvent: forwarded });
  expect(forwarded).toHaveBeenCalledTimes(1);
  expect(await snapshot(id)).toMatchObject({ status: 'failed', content: '' });
  expect((await snapshot(id)).workers ?? []).toEqual([]);
});

it('records foreground events immediately with real run binding and still forwards background observations', async () => {
  const { id, claim } = await source(); const w = worker(); const forwarded = vi.fn(async () => {});
  vi.spyOn(agent, 'generateConversationReply').mockImplementation(async options => {
    await options.onEvent?.({ kind: 'worker', text: 'started', worker: w });
    expect((await snapshot(id)).workers).toEqual([w]);
    await options.onEvent?.({ kind: 'worker', text: 'done', worker: { ...w, status: 'completed', summary: 'research done' } });
    return { content: 'Answer' };
  });
  const execute = createConversationTurn({ store, runs, memories: { search: async () => [] }, modelFactory: async () => fakeModel(), acquireAgentPermit: async () => async () => {}, getNote: async () => null });
  await execute(owner, id, claim, undefined, false, { onEvent: forwarded });
  expect(forwarded).toHaveBeenCalledTimes(2);
  expect(await snapshot(id)).toMatchObject({ status: 'completed', content: 'Answer', workers: [{ ...w, status: 'completed', summary: 'research done' }] });
});
