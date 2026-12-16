import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migratePersonalMemory, PersonalMemoryStore } from './personal-memory.ts';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { ConversationStore, migrateConversationMemory } from './conversation-store.ts';
import { createConversationTurn } from './conversation-turn.ts';
import { localAgentPermit } from './agent-permit.ts';
import { migrateNotes } from './store.ts';

const database = `personal_memory_test_${randomUUID().replaceAll('-', '')}`;
const url = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: url.toString() });
url.pathname = `/${database}`;
const pool = new Pool({ connectionString: url.toString() });
const store = new PersonalMemoryStore(pool);
const owner = () => randomUUID();

describe.sequential('personal memory with real Postgres', () => {
  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${database}`);
    await migratePersonalMemory(pool);
    await migrateNotes(pool);
    await migrateConversationMemory(pool);
  });
  afterAll(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${database}`);
    await admin.end();
  });

  it('persists explicitly saved memories across repository and connection restarts', async () => {
    const userId = owner();
    const memory = await store.create(userId, { key: ' 常用出发地 ', value: ' 上海 ' });
    expect(memory).toMatchObject({ key: '常用出发地', value: '上海', revision: 1 });
    const restartedPool = new Pool({ connectionString: url.toString() });
    try {
      expect(await new PersonalMemoryStore(restartedPool).list(userId)).toEqual([memory]);
    } finally { await restartedPool.end(); }
  });

  it('uses only confirmed Store values across conversations, refreshes corrections and forgets without erasing history', async () => {
    const userId = owner();
    const conversations = new ConversationStore(pool);
    const suggestion = { key: '旅行偏好', value: '优先博物馆', reason: '用户明确要求记住' };
    let model = fakeModel().respondWithTools([{ name: 'suggest_personal_memory', args: suggestion }]).respond(new AIMessage('请确认记忆。'));
    const execute = createConversationTurn({ store: conversations, memories: store, modelFactory: async () => model, acquireAgentPermit: localAgentPermit(), getNote: async () => null });
    async function turn(id: string, content: string, create = false) {
      const claim = await conversations.claim(userId, id, { content, requestId: randomUUID() }, create ? { noteId: null } : undefined);
      const detail = await execute(userId, id, claim);
      expect(detail.messages.at(-1)?.status).toBe('completed');
      return detail.messages.at(-1)!;
    }
    const firstId = randomUUID();
    expect(await turn(firstId, '请记住我的旅行偏好是优先博物馆', true)).toMatchObject({ memorySuggestion: suggestion });
    expect(await store.list(userId)).toEqual([]);
    const recallId = randomUUID();
    const searchModel = () => fakeModel().respondWithTools([{ name: 'search_personal_memories', args: { query: '旅行偏好' } }]).respond(new AIMessage('已完成查询。'));
    const recalled = (memories: { key: string; value: string }[]) => ({ tool: 'search_personal_memories', query: { query: '旅行偏好' }, data: { memories } });
    model = searchModel();
    expect((await turn(recallId, '查我的旅行偏好', true)).businessResults).toContainEqual(recalled([]));

    // Explicit confirmation is the only Store write; model suggestions never write it.
    const saved = await store.create(userId, { key: suggestion.key, value: suggestion.value });
    model = searchModel();
    expect((await turn(recallId, '现在查我的旅行偏好')).businessResults).toContainEqual(recalled([{ key: saved.key, value: saved.value }]));
    const corrected = await store.update(userId, saved.id, { key: saved.key, value: '优先公园', baseRevision: saved.revision });
    const correctedId = randomUUID();
    model = searchModel();
    expect((await turn(correctedId, '更正后查我的旅行偏好', true)).businessResults).toContainEqual(recalled([{ key: corrected.key, value: corrected.value }]));
    const instruction = '这次优先博物馆，不按以前的公园偏好，也不要修改长期记忆';
    model = searchModel();
    expect((await turn(correctedId, instruction)).businessResults).toContainEqual(recalled([{ key: corrected.key, value: corrected.value }]));
    const envelope = JSON.parse(String(model.calls[0].messages.at(-1)!.content));
    expect(envelope.instruction).toBe(instruction);
    expect(JSON.stringify(model.calls.at(-1))).toContain('Current user statements override remembered preferences.');
    expect(await store.list(userId)).toEqual([corrected]);

    await store.delete(userId, corrected.id, corrected.revision);
    model = searchModel();
    expect((await turn(randomUUID(), '忘记后查我的旅行偏好', true)).businessResults).toContainEqual(recalled([]));
    // A prior conversation retains its historical receipt, not a live Store value.
    expect((await conversations.detail(userId, recallId)).messages.at(-1)?.businessResults).toContainEqual(recalled([{ key: saved.key, value: saved.value }]));
    expect(await store.list(userId)).toEqual([]);
  });

  it('isolates users and refuses stale updates or deletes without changing saved values', async () => {
    const userId = owner(); const other = owner();
    const saved = await store.create(userId, { key: '交通偏好', value: '优先火车' });
    expect(await store.list(other)).toEqual([]);
    expect(await store.search(other, '交通')).toEqual([]);
    await expect(store.update(other, saved.id, { key: saved.key, value: '飞机', baseRevision: 1 })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    await expect(store.delete(other, saved.id, 1)).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    const updated = await store.update(userId, saved.id, { key: ' 交通偏好 ', value: ' 优先步行 ', baseRevision: 1 });
    expect(updated).toMatchObject({ id: saved.id, key: '交通偏好', value: '优先步行', revision: 2, createdAt: saved.createdAt });
    await expect(store.update(userId, saved.id, { key: '交通偏好', value: '旧版本', baseRevision: 1 })).rejects.toMatchObject({ code: 'REVISION_CONFLICT', status: 409 });
    await expect(store.delete(userId, saved.id, 1)).rejects.toMatchObject({ code: 'REVISION_CONFLICT', status: 409 });
    expect(await store.list(userId)).toEqual([updated]);
    await store.delete(userId, saved.id, 2);
    expect(await store.list(userId)).toEqual([]);
    expect(await store.search(userId, '步行')).toEqual([]);
    await expect(store.delete(userId, saved.id, 2)).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
  });

  it('has one winning writer for concurrent updates and rejects duplicate per-user keys', async () => {
    const userId = owner();
    const first = await store.create(userId, { key: '常用出发地', value: '上海' });
    const second = await store.create(userId, { key: '饮食偏好', value: '素食' });
    await expect(store.create(userId, { key: ' 常用出发地 ', value: '北京' })).rejects.toMatchObject({ code: 'MEMORY_KEY_CONFLICT', status: 409 });
    await expect(store.update(userId, second.id, { key: '常用出发地', value: '合并', baseRevision: 1 })).rejects.toMatchObject({ code: 'MEMORY_KEY_CONFLICT', status: 409 });
    expect((await store.list(userId)).find((memory) => memory.id === second.id)).toEqual(second);
    const writers = await Promise.allSettled([
      store.update(userId, first.id, { key: first.key, value: '北京', baseRevision: 1 }),
      store.update(userId, first.id, { key: first.key, value: '杭州', baseRevision: 1 }),
    ]);
    expect(writers.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(writers.find((result) => result.status === 'rejected')).toMatchObject({ reason: { code: 'REVISION_CONFLICT', status: 409 } });
    expect(await store.create(owner(), { key: first.key, value: '其他人' })).toMatchObject({ key: first.key });
  });

  it('returns only relevant Chinese and English matches and treats LIKE wildcards literally', async () => {
    const userId = owner();
    const departure = await store.create(userId, { key: '常用出发地', value: '上海虹桥' });
    const preference = await store.create(userId, { key: 'food preference', value: 'Vegetarian meals' });
    await store.create(userId, { key: '工作时间', value: '周一至周五' });
    expect(await store.search(userId, ' 上海 ')).toEqual([departure]);
    expect(await store.search(userId, 'VEGETARIAN')).toEqual([preference]);
    expect(await store.search(userId, 'food')).toEqual([preference]);
    expect(await store.search(userId, '无关查询')).toEqual([]);
    expect(await store.search(userId, '%')).toEqual([]);
    expect(await store.search(userId, '_')).toEqual([]);
    expect(await store.search(userId, "' OR 1=1 --")).toEqual([]);
    for (let index = 0; index < 8; index++) await store.create(userId, { key: `旅行偏好${index}`, value: `上海出发的安排${index}` });
    const results = await store.search(userId, '上海');
    expect(results).toHaveLength(5);
    expect(results.every((memory) => memory.value.includes('上海'))).toBe(true);
  });

  it('enforces length validation and rejects common credential forms without persisting them', async () => {
    const userId = owner();
    for (const input of [{ key: '', value: 'value' }, { key: ' ', value: 'value' }, { key: 'x'.repeat(81), value: 'value' }, { key: 'key', value: ' ' }, { key: 'key', value: 'x'.repeat(1001) }]) {
      await expect(store.create(userId, input)).rejects.toBeDefined();
    }
    for (const input of [
      { key: '登录密码', value: 'synthetic-not-a-real-secret' },
      { key: '支付口令', value: 'synthetic-not-a-real-secret' },
      { key: '服务访问令牌', value: 'synthetic-not-a-real-secret' },
      { key: '网页登录密钥', value: 'synthetic-not-a-real-secret' },
      { key: '服务登录', value: 'password=synthetic-not-a-real-secret' },
      { key: 'API key', value: 'synthetic-not-a-real-secret' },
      { key: 'AI_NOTES_ANTHROPIC_API_KEY', value: 'synthetic-not-a-real-secret' },
      { key: '部署变量', value: 'ANTHROPIC_API_KEY=synthetic-not-a-real-secret' },
      { key: '部署偏好', value: 'api_key: synthetic-not-a-real-secret' },
      { key: '认证', value: 'Authorization: Bearer synthetic-not-a-real-secret' },
      { key: '密钥', value: ['-----BEGIN', 'PRIVATE', 'KEY-----', 'synthetic', '-----END', 'PRIVATE', 'KEY-----'].join(' ') },
      { key: '私人模型', value: ['sk', 'ant', 'api03', 'synthetic-key-for-validation-only'].join('-') },
    ]) await expect(store.create(userId, input)).rejects.toMatchObject({ code: 'MEMORY_SENSITIVE' });
    expect(await store.list(userId)).toEqual([]);
    const maximum = await store.create(userId, { key: 'k'.repeat(80), value: 'v'.repeat(1000) });
    await expect(store.update(userId, maximum.id, { key: maximum.key, value: 'token=synthetic-not-a-real-secret', baseRevision: 1 })).rejects.toMatchObject({ code: 'MEMORY_SENSITIVE' });
    await expect(store.update(userId, maximum.id, { key: maximum.key, value: 'valid', baseRevision: 0 })).rejects.toBeDefined();
    await expect(store.search(userId, ' ')).rejects.toBeDefined();
    await expect(store.search(userId, 'x'.repeat(161))).rejects.toBeDefined();
    expect(await store.list(userId)).toEqual([maximum]);
  });

  it('caps each account at one hundred entries even across concurrent repository instances', async () => {
    const userId = owner();
    await Promise.all(Array.from({ length: 99 }, (_, index) => store.create(userId, { key: `偏好${index}`, value: `内容${index}` })));
    const otherInstance = new PersonalMemoryStore(pool);
    const final = await Promise.allSettled([
      store.create(userId, { key: '第100条A', value: 'A' }),
      otherInstance.create(userId, { key: '第100条B', value: 'B' }),
    ]);
    expect(final.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(final.find((result) => result.status === 'rejected')).toMatchObject({ reason: { code: 'MEMORY_LIMIT', status: 409 } });
    const memories = await store.list(userId);
    expect(memories).toHaveLength(100);
    await store.delete(userId, memories[0].id, memories[0].revision);
    expect(await store.create(userId, { key: '删除后可保存', value: '不再超额' })).toMatchObject({ revision: 1 });
    expect(await store.list(userId)).toHaveLength(100);
  });
});
