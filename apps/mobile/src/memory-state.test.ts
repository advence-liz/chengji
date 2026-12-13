import { describe, expect, it } from 'vitest';
import type { ConversationMessage, PersonalMemory } from '../../../packages/core/src/index.ts';
import { ApiError, type ConversationApi } from './conversation-state.ts';
import { deletePersonalMemory, memoryDraftError, mergeArchivedMessages, savePersonalMemory } from './memory-state.ts';

const memory: PersonalMemory = { id: 'memory', key: '出发地', value: '上海', revision: 3, createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z' };
const message = (id: string, time: string): ConversationMessage => ({ id, requestId: id, role: 'assistant', content: id, status: 'completed', error: null, proposal: null, createdAt: time });

describe('native personal memory and business archive state', () => {
  it('never saves a deletion suggestion as a new personal memory', async () => {
    let writes = 0;
    const api: ConversationApi = async <T,>(): Promise<T> => { writes++; return memory as T; };
    const suggestion = { action: 'delete' as const, key: '旅行偏好', value: '公园', reason: '明确忘记' };
    await expect(savePersonalMemory(api, suggestion, null)).rejects.toThrow('删除建议不能保存');
    expect(writes).toBe(0);
  });
  it('rejects whitespace and oversized memory fields before a write', () => {
    expect(memoryDraftError({ key: '  ', value: '上海' })).not.toBeNull();
    expect(memoryDraftError({ key: '出发地', value: ' \n' })).not.toBeNull();
    expect(memoryDraftError({ key: 'a'.repeat(81), value: 'value' })).not.toBeNull();
    expect(memoryDraftError({ key: 'key', value: 'a'.repeat(1001) })).not.toBeNull();
    expect(memoryDraftError({ key: ' 出发地 ', value: ' 上海 ' })).toBeNull();
  });
  it('creates only confirmed key/value fields, never a suggestion reason or a conversation id', async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const api: ConversationApi = async <T,>(path: string, init?: RequestInit) => { calls.push([path, init]); return memory as T; };
    const suggestion = { key: ' 出发地 ', value: ' 上海 ', reason: '这是一个尚未自动保存的建议' };
    await savePersonalMemory(api, suggestion, null);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe('/api/memories');
    expect(calls[0][1]?.method).toBe('POST');
    expect(JSON.parse(calls[0][1]!.body as string)).toEqual({ key: '出发地', value: '上海' });
  });
  it('patches the exact edited revision instead of creating a second record', async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const api: ConversationApi = async <T,>(path: string, init?: RequestInit) => { calls.push([path, init]); return { ...memory, revision: 4 } as T; };
    await savePersonalMemory(api, { key: ' 出发地 ', value: ' 杭州 ' }, memory);
    expect(calls[0][0]).toBe('/api/memories/memory');
    expect(calls[0][1]?.method).toBe('PATCH');
    expect(JSON.parse(calls[0][1]!.body as string)).toEqual({ key: '出发地', value: '杭州', baseRevision: 3 });
  });
  it('does not retry or overwrite a conflict with a different revision', async () => {
    const calls: string[] = [];
    const conflict = new ApiError('个人记忆已有新版本，请刷新后再操作', 409);
    const api: ConversationApi = async <T,>(path: string): Promise<T> => { calls.push(path); throw conflict; };
    await expect(savePersonalMemory(api, { key: '出发地', value: '杭州' }, memory)).rejects.toBe(conflict);
    expect(calls).toEqual(['/api/memories/memory']);
  });
  it('deletes with the visible revision and accepts an empty successful response', async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const api: ConversationApi = async <T,>(path: string, init?: RequestInit) => { calls.push([path, init]); return undefined as T; };
    await expect(deletePersonalMemory(api, memory)).resolves.toBeUndefined();
    expect(calls[0][0]).toBe('/api/memories/memory');
    expect(calls[0][1]?.method).toBe('DELETE');
    expect(calls[0][1]?.body).toBe(JSON.stringify({ baseRevision: 3 }));
  });
  it('prepends earlier archive pages chronologically without losing structured business results', () => {
    const first = { ...message('first', '2026-12-09T00:00:00.000Z'), businessResults: [{ tool: 'flight_search', query: { to: '京都' }, data: [{ id: 'synthetic-flight' }] }] };
    const second = message('second', '2026-12-10T00:00:00.000Z');
    const third = message('third', '2026-12-10T01:00:00.000Z');
    expect(mergeArchivedMessages([second, third], [first, second])).toEqual([first, second, third]);
  });
  it('preserves server order within timestamp ties when prepending and deduplicating archive pages', () => {
    const time = '2026-12-10T00:00:00.000Z';
    const firstUser = { ...message('ffffffff-0000-4000-8000-000000000001', time), role: 'user' as const };
    const firstAssistant = message('00000000-0000-4000-8000-000000000002', time);
    const secondUser = { ...message('eeeeeeee-0000-4000-8000-000000000003', time), role: 'user' as const };
    const secondAssistant = message('11111111-0000-4000-8000-000000000004', time);
    expect(mergeArchivedMessages([secondUser, secondAssistant], [firstUser, firstAssistant, secondUser]))
      .toEqual([firstUser, firstAssistant, secondUser, secondAssistant]);
  });
});
