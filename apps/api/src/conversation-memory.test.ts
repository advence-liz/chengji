import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConversationStore, migrateConversationMemory, type ClaimedTurn } from './conversation-store.ts';
import { migrateNotes, NotesStore } from './store.ts';
import { migratePersonalMemory, PersonalMemoryStore } from './personal-memory.ts';
import { textToDocument, type ConversationWorkingState as State, type ConversationArchivePage as Archive } from '../../../packages/core/src/index.ts';
import type { ConversationReply } from '../../../packages/agent/src/index.ts';
const database = `conversation_memory_${randomUUID().replaceAll('-', '')}`;
const url = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: url.toString() });
url.pathname = `/${database}`;
const pool = new Pool({ connectionString: url.toString() });
const alice = `memory-owner-${randomUUID()}`;
const bob = `memory-other-${randomUUID()}`;
const store = new ConversationStore(pool);

async function start(content = '开始', noteId: string | null = null) {
  const id = randomUUID();
  const claim = (await store.claim(alice, id, { content, requestId: randomUUID() }, { noteId }))!;
  return { id, claim };
}
async function snapshot(id: string, content: string): Promise<State> {
  const detail = await store.detail(alice, id);
  const messages = detail.messages.map((message) => message.status === 'running' ? { ...message, status: 'completed' as const, content } : message);
  return { summary: messages.length > 10 ? '先前确认：第一轮出发地为上海。' : '', conditions: { departure: '上海', destination: '京都' }, progress: '正在比较路线', recent: messages.slice(-10), throughMessageId: messages.at(-1)!.id };
}
async function complete(id: string, claim: ClaimedTurn | null, content: string, state: State, extra: Partial<ConversationReply> = {}) {
  await store.complete(alice, id, claim!, { content, ...extra }, state);
}

describe.sequential('durable conversation working state and complete archive', () => {
  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${database}`);
    await migrateNotes(pool);
    await migrateConversationMemory(pool);
    await migratePersonalMemory(pool);
  });
  afterAll(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${database}`);
    await admin.end();
  });

  it('persists an automatic forget result and historical query across database reconnection', async () => {
    const { id, claim } = await start('忘记旅行偏好');
    const memories = new PersonalMemoryStore(pool);
    await memories.create(alice, { key: '旅行偏好', value: '公园' });
    const memorySuggestion = { action: 'delete' as const, key: '旅行偏好', value: '公园', reason: '明确忘记' };
    const businessResults = [{ tool: 'search_personal_memories', query: { query: '旅行偏好' }, data: { memories: [{ key: '旅行偏好', value: '公园' }] } }];
    await store.complete(alice, id, claim, { content: '已忘记。', memorySuggestion, businessResults });
    expect(await memories.list(alice)).toEqual([]);
    const reopened = new Pool({ connectionString: url.toString() });
    try {
      const restored = new ConversationStore(reopened);
      const expected = { ...memorySuggestion, result: { status: 'applied', operation: 'deleted', message: expect.stringContaining('删除'), previousValue: '公园' } };
      expect((await restored.detail(alice, id)).messages.at(-1)).toMatchObject({ memorySuggestion: expected, businessResults });
      expect((await restored.archive(alice, id)).items.at(-1)).toMatchObject({ memorySuggestion: expected, businessResults });
      await expect(restored.detail(bob, id)).rejects.toMatchObject({ status: 404 });
    } finally { await reopened.end(); }
  });

  it('persists five complete turns and rolling summary across database reconnection without deleting the archive', async () => {
    const { id, claim } = await start('第一轮出发地为上海');
    let current = claim;
    let expected!: State;
    for (let turn = 1; turn <= 6; turn++) {
      if (turn > 1) current = (await store.claim(alice, id, { requestId: randomUUID(), content: `第${turn}轮继续` }))!;
      expected = await snapshot(id, `第${turn}轮回复`);
      await complete(id, current, `第${turn}轮回复`, expected);
    }
    const reopened = new Pool({ connectionString: url.toString() });
    try {
      const reloaded = new ConversationStore(reopened);
      const restored = await reloaded.workingState(alice, id);
      expect(restored?.state).toEqual(expected);
      expect(restored?.state?.recent).toHaveLength(10);
      expect(restored?.messages).toHaveLength(10);
      expect((await reloaded.archive(alice, id)).items[0].content).toBe('第一轮出发地为上海');
    } finally { await reopened.end(); }
  });

  it('fences expired and superseded attempts from replacing the checkpoint or writing business results', async () => {
    const { id, claim } = await start();
    const initial = await snapshot(id, '有效起点');
    await complete(id, claim, '有效起点', initial);
    const turn = { requestId: randomUUID(), content: '第二轮' };
    const stale = (await store.claim(alice, id, turn))!;
    await pool.query("UPDATE agent_messages SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [stale.assistantId]);
    await store.detail(alice, id);
    const retry = (await store.claim(alice, id, { ...turn, retry: true }))!;
    const next = await snapshot(id, '有效重试');
    await complete(id, stale, '迟到的错误回复', { ...next, summary: '不应写入' }, { businessResults: [{ tool: 'flight_search', query: { to: '京都' }, data: ['old'] }] });
    expect((await store.workingState(alice, id))?.state).toEqual(initial);
    await complete(id, retry, '有效重试', next, { businessResults: [{ tool: 'flight_search', query: { to: '京都' }, data: [{ flight: 'SYNTHETIC-1' }] }], memorySuggestion: { key: '出发地', value: '上海', reason: '自动记录偏好' } });
    await complete(id, stale, '晚到再次覆盖', { ...next, summary: '依然不应写入' });
    const restored = await store.workingState(alice, id);
    expect(restored?.state?.summary).toBe(next.summary);
    const last = (await store.detail(alice, id)).messages.at(-1);
    expect(last).toMatchObject({ content: '有效重试', businessResults: [{ tool: 'flight_search', query: { to: '京都' }, data: [{ flight: 'SYNTHETIC-1' }] }], memorySuggestion: { key: '出发地', value: '上海', reason: '自动记录偏好' } });
  });

  it('pages all original business messages without duplication and isolates another user', async () => {
    const { id, claim } = await start('永久保留第一条');
    await store.complete(alice, id, claim, { content: '第一条回复' });
    await pool.query("WITH turns AS MATERIALIZED (SELECT gen_random_uuid() AS request_id,n FROM generate_series(1,52) n) INSERT INTO agent_messages(id,conversation_id,request_id,role,content,status) SELECT gen_random_uuid(),$1,request_id,role,'archive-'||n||'-'||role,'completed' FROM turns CROSS JOIN (VALUES ('user'),('assistant')) AS roles(role) ORDER BY n,role DESC", [id]);
    const pages: Archive[] = [];
    let cursor: string | undefined;
    do {
      const page = await store.archive(alice, id, cursor);
      expect(page?.items.length).toBeGreaterThan(0);
      expect(page!.items.length).toBeLessThanOrEqual(50);
      pages.unshift(page!);
      cursor = page!.nextCursor ?? undefined;
    } while (cursor);
    const messages = pages.flatMap((page) => page.items);
    expect(messages).toEqual((await store.detail(alice, id)).messages);
    expect(new Set(messages.map((message) => message.id)).size).toBe(106);
    await expect(store.archive(bob, id)).rejects.toMatchObject({ status: 404 });
    await expect(store.workingState(bob, id)).rejects.toMatchObject({ status: 404 });
    for (const invalid of ['not-base64', Buffer.from('1 OR 1=1').toString('base64url'), Buffer.from('-5').toString('base64url'), Buffer.from('999999999999999999999999').toString('base64url')]) {
      await expect(store.archive(alice, id, invalid)).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
    }
  });

  it('reconstructs missing checkpoints only from complete pairs and excludes the active request', async () => {
    const { id, claim } = await start('已完成');
    await store.complete(alice, id, claim, { content: '已完成回复' });
    const failed = (await store.claim(alice, id, { requestId: randomUUID(), content: '失败回合' }))!;
    await store.fail(alice, id, failed, '失败');
    const running = (await store.claim(alice, id, { requestId: randomUUID(), content: '当前回合' }))!;
    const memory = await store.workingState(alice, id, running.requestId);
    expect(memory?.state).toBeNull();
    expect(memory?.messages.map((message) => message.content)).toEqual(['已完成', '已完成回复']);
    expect((await store.detail(alice, id)).messages).toHaveLength(6);
  });

  it('hydrates recent proposal outcomes from current business data rather than stale checkpoint copies', async () => {
    const note = await new NotesStore(pool).create(alice, { title: '参考', document: textToDocument('原文') });
    const { id, claim } = await start('调整笔记', note.id);
    const state = await snapshot(id, '请确认');
    await complete(id, claim, '请确认', state, { proposal: { baseRevision: 1, title: '调整', document: textToDocument('调整后'), summary: '更改安排' } });
    const proposal = (await store.detail(alice, id)).messages.at(-1)!.proposal!;
    await new NotesStore(pool).rejectProposal(alice, proposal.id);
    const restored = await store.workingState(alice, id);
    expect(restored?.state?.recent.at(-1)?.proposal).toMatchObject({ id: proposal.id, status: 'rejected' });
  });

  it('rolls back the reply, proposal and business results together if checkpoint publication fails', async () => {
    const note = await new NotesStore(pool).create(alice, { title: '事务参考', document: textToDocument('原文') });
    const { id, claim } = await start('事务起点', note.id);
    const initial = await snapshot(id, '原状态');
    await complete(id, claim, '原状态', initial);
    const next = (await store.claim(alice, id, { requestId: randomUUID(), content: '事务更新' }))!;
    const state = { ...await snapshot(id, '新回复'), summary: 'reject-checkpoint-transaction' };
    await pool.query("ALTER TABLE agent_working_checkpoints ADD CONSTRAINT checkpoint_test_reject CHECK (state->>'summary' <> 'reject-checkpoint-transaction')");
    try {
      await expect(complete(id, next, '新回复', state, {
        proposal: { baseRevision: 1, title: '事务建议', document: textToDocument('不应发布'), summary: '原子发布' },
        businessResults: [{ tool: 'synthetic_query', query: {}, data: ['不应发布'] }],
      })).rejects.toMatchObject({ code: '23514' });
      expect((await store.detail(alice, id)).messages.at(-1)).toMatchObject({ content: '', status: 'running', proposal: null });
      expect((await pool.query('SELECT id FROM proposals WHERE note_id=$1', [note.id])).rowCount).toBe(0);
      expect((await store.workingState(alice, id)).state).toEqual(initial);
    } finally { await pool.query('ALTER TABLE agent_working_checkpoints DROP CONSTRAINT checkpoint_test_reject'); }
  });

  it('reads only the checkpoint window for a long conversation without truncating its archive', async () => {
    const { id, claim } = await start();
    await store.complete(alice, id, claim, { content: 'start' });
    for (let i = 0; i < 100; i++) {
      const next = (await store.claim(alice, id, { requestId: randomUUID(), content: `turn ${i}` }))!;
      await store.complete(alice, id, next, { content: 'reply' });
    }
    const last = (await store.claim(alice, id, { requestId: randomUUID(), content: 'anchor' }))!;
    const state = await snapshot(id, 'saved anchor');
    await complete(id, last, 'saved anchor', state);
    const delta = (await store.claim(alice, id, { requestId: randomUUID(), content: 'delta' }))!;
    await store.complete(alice, id, delta, { content: 'delta reply' });
    const active = (await store.claim(alice, id, { requestId: randomUUID(), content: 'active' }))!;
    const context = await store.workingState(alice, id, active.requestId);
    expect(context.messages).toHaveLength(12);
    expect(context.messages.at(-1)?.content).toBe('delta reply');
    expect(context.state?.recent).toEqual(state.recent);
    expect((await store.archive(alice, id)).nextCursor).not.toBeNull();
  });

  it('continues beyond one hundred turns and the old total character budget without deleting history', async () => {
    const { id, claim } = await start('长会话第一条');
    await store.complete(alice, id, claim, { content: 'x'.repeat(240_001) });
    await pool.query("WITH turns AS MATERIALIZED (SELECT gen_random_uuid() AS request_id FROM generate_series(1,99)) INSERT INTO agent_messages(id,conversation_id,request_id,role,content,status) SELECT gen_random_uuid(),$1,request_id,role,'历史仍在','completed' FROM turns CROSS JOIN (VALUES ('user'),('assistant')) AS roles(role)", [id]);
    const next = await store.claim(alice, id, { requestId: randomUUID(), content: '第一百零一轮' });
    expect(next?.created).toBe(true);
    expect((await store.detail(alice, id)).messages).toHaveLength(202);
  });
});
