import * as nativeState from './conversation-state.ts';
import { describe, expect, it } from 'vitest';
import type { Conversation, ConversationDetail, ConversationMessage } from '../../../packages/core/src/index.ts';
import { ApiError, mergeConversationPage, referenceLabel, retryableReply, retryContent, sendConversationTurn, type ConversationApi, type PendingTurn } from './conversation-state.ts';

const conversation: Conversation = { id: 'session', title: '旅行', noteId: 'original-note', noteTitle: '原旅行计划', createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z' };
const item = (id: string, role: 'user' | 'assistant', status: ConversationMessage['status'], requestId = id): ConversationMessage => ({ id, role, status, requestId, content: `${id} content`, error: null, proposal: null, createdAt: conversation.createdAt });
const detail = (...messages: ConversationMessage[]): ConversationDetail => ({ conversation, messages });

describe('native durable conversation state', () => {
  it('caps selected sources across all resource kinds and removes an existing selection', () => {
    expect(nativeState.toggleTurnResource).toBeTypeOf('function');
    const selected = { contextNoteIds: Array.from({ length: 9 }, (_, i) => String(i)), contextFileIds: ['one'] };
    expect(() => nativeState.toggleTurnResource(selected, 'contextAssetIds', 'extra')).toThrow('10');
    expect(nativeState.toggleTurnResource(selected, 'contextFileIds', 'one').contextFileIds).toEqual([]);
    expect(nativeState.toggleTurnResource({}, 'contextFolderIds', 'folder').contextFolderIds).toEqual(['folder']);
    expect(selected.contextFileIds).toEqual(['one']);
  });
  it('keeps one background task identity and the original options for uncertain submission', () => {
    expect(nativeState.backgroundTaskBody).toBeTypeOf('function');
    const turn = { conversationId: 'session', requestId: 'request', content: '整理资料', noteId: null, creating: true, contextFileIds: ['file'], allowWorkspaceWrites: true };
    expect(nativeState.backgroundTaskBody('task-one', turn)).toEqual({ id: 'task-one', conversationId: 'session', requestId: 'request', content: '整理资料', noteId: null, create: true, contextNoteIds: [], contextFileIds: ['file'], contextFolderIds: [], contextAssetIds: [], skillId: null, allowWorkspaceWrites: true });
    expect(nativeState.backgroundTaskBody('task-one', turn)).toEqual(nativeState.backgroundTaskBody('task-one', turn));
  });
  it('labels approval/input waits and unknown future states without claiming completion', () => {
    expect(nativeState.taskLabel).toBeTypeOf('function');
    expect(nativeState.taskLabel({ status: 'waiting_approval', cancelRequested: false })).toBe('等待批准');
    expect(nativeState.taskLabel({ status: 'waiting_input', cancelRequested: false })).toBe('等待补充信息');
    expect(nativeState.taskLabel({ status: 'running', cancelRequested: true })).toBe('已请求停止，正在结束');
    expect(nativeState.taskLabel({ status: 'new-future-state', cancelRequested: false })).toBe('状态待核实');
  });
  it('never silently changes a saved conversation reference when another note opens', () => {
    expect(referenceLabel(detail(), { title: '其他笔记' })).toBe('参考笔记：原旅行计划');
    expect(referenceLabel({ conversation: { ...conversation, noteId: null, noteTitle: null }, messages: [] }, { title: '其他笔记' })).toBe('未关联笔记');
    expect(referenceLabel(null, { title: '新上下文' })).toBe('参考笔记：新上下文');
  });
  it('retries only the final failed assistant turn, never an older error or active generation', () => {
    const failed = item('failed', 'assistant', 'failed');
    expect(retryableReply(detail(failed))).toEqual(failed);
    expect(retryableReply(detail(failed, item('new-user', 'user', 'completed'), item('running', 'assistant', 'running')))).toBeUndefined();
    expect(retryableReply(detail(failed, item('done', 'assistant', 'completed')))).toBeUndefined();
    expect(retryableReply(detail(item('bad-user', 'user', 'failed')))).toBeUndefined();
    expect(retryableReply(detail(item('earlier-active', 'assistant', 'running'), failed))).toBeUndefined();
  });
  it('reuses the original user content and request id rather than adding a duplicate turn', () => {
    const failed = item('failed', 'assistant', 'failed', 'request');
    const user = { ...item('user', 'user', 'completed', 'request'), content: '请保留原请求' };
    expect(retryContent(detail(failed, user), failed)).toBe('请保留原请求');
    expect(retryContent(detail(item('other', 'user', 'completed')), failed)).toBeUndefined();
  });
  it('merges history pages without duplicate sessions and uses the latest row', () => {
    const updated = { ...conversation, title: '新标题', updatedAt: '2026-12-10T01:00:00.000Z' };
    const older = { ...conversation, id: 'older', updatedAt: '2026-12-09T00:00:00.000Z' };
    expect(mergeConversationPage([conversation], [older, updated])).toEqual([updated, older]);
    expect(mergeConversationPage([updated], [conversation, older])).toEqual([updated, older]);
  });
  it('creates the first turn atomically with its fixed reference and ids', async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const api: ConversationApi = async <T,>(path: string, init?: RequestInit) => { calls.push([path, init]); return detail() as T; };
    const turn: PendingTurn = { conversationId: 'new-id', requestId: 'request', content: '计划旅行', noteId: 'note', creating: true };
    await sendConversationTurn(api, turn);
    expect(calls[0][0]).toBe('/api/conversations');
    expect(JSON.parse(calls[0][1]!.body as string)).toEqual({ id: 'new-id', requestId: 'request', content: '计划旅行', noteId: 'note' });
  });
  it('sends the exact selected resources, method and per-turn grant on create and retry', async () => {
    const calls: RequestInit[] = [];
    const api: ConversationApi = async <T,>(_path: string, init?: RequestInit) => { calls.push(init!); return detail() as T; };
    const options = { contextNoteIds: ['note-one'], contextFileIds: ['file-one'], contextFolderIds: ['folder-one'], contextAssetIds: ['asset-one'], skillId: 'method-one', allowWorkspaceWrites: true };
    const turn = { conversationId: 'new-id', requestId: 'request', content: '比较资料', noteId: null, creating: true, ...options };
    await sendConversationTurn(api, turn);
    expect(JSON.parse(calls[0].body as string)).toMatchObject(options);
    await sendConversationTurn(api, { ...turn, creating: false, retry: true });
    expect(JSON.parse(calls[1].body as string)).toEqual({ content: turn.content, requestId: turn.requestId, retry: true, ...options });
    expect(turn).toMatchObject(options);
  });
  it('checks uncertain results before replaying and never duplicates an already persisted turn', async () => {
    const calls: string[] = [];
    const saved = detail(item('user', 'user', 'completed', 'request'), item('running', 'assistant', 'running', 'request'));
    const api: ConversationApi = async <T,>(path: string, init?: RequestInit) => { calls.push(`${init?.method ?? 'GET'} ${path}`); return saved as T; };
    const result = await sendConversationTurn(api, { conversationId: 'session', requestId: 'request', content: '原文', noteId: null, creating: true }, true);
    expect(calls).toEqual(['GET /api/conversations/session']);
    expect(result).toEqual(saved);
  });
  it('does not replay when checking an uncertain result itself fails', async () => {
    const calls: string[] = [];
    const api: ConversationApi = async <T,>(path: string, init?: RequestInit): Promise<T> => { calls.push(init?.method ?? 'GET'); throw new ApiError(path, 503); };
    await expect(sendConversationTurn(api, { conversationId: 'session', requestId: 'request', content: '原文', noteId: null, creating: true }, true)).rejects.toThrow();
    expect(calls).toEqual(['GET']);
  });
  it('replays a missing first request with the same ids and retries only an existing turn', async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const api: ConversationApi = async <T,>(path: string, init?: RequestInit) => { calls.push([path, init]); if (!init) throw new ApiError('未找到', 404); return detail() as T; };
    const turn: PendingTurn = { conversationId: 'session', requestId: 'original-request', content: '原文', noteId: null, creating: true };
    await sendConversationTurn(api, turn, true);
    expect(calls.map(([path, init]) => `${init?.method ?? 'GET'} ${path}`)).toEqual(['GET /api/conversations/session', 'POST /api/conversations']);
    expect(JSON.parse(calls[1][1]!.body as string).requestId).toBe('original-request');
    await sendConversationTurn(api, { ...turn, creating: false, retry: true });
    expect(JSON.parse(calls[2][1]!.body as string)).toEqual({ content: '原文', requestId: 'original-request', retry: true });
  });
});
