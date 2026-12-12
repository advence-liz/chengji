import { expect, it } from 'vitest';
import type { ConversationDetail } from '../../../packages/core/src/index';
import { conversationRequest, recordedTurn } from './conversation-send';
import * as requests from './conversation-send';

const turn = { requestId: 'request', content: 'hello', noteId: 'note', create: true };
it('does not confuse an idempotent replay with a server-side failed turn retry', () => {
  const [path, create] = conversationRequest('id', turn, false);
  expect(path).toBe('/api/conversations?view=recent');
  expect(JSON.parse(String(create.body))).toEqual({ id: 'id', noteId: 'note', content: 'hello', requestId: 'request' });
  const [followup, retry] = conversationRequest('id', { ...turn, create: false }, true);
  expect(followup).toBe('/api/conversations/id/messages?view=recent');
  expect(JSON.parse(String(retry.body))).toEqual({ content: 'hello', requestId: 'request', retry: true });
});

it('preserves per-turn context, skill and explicit write authorization for create, follow-up and retry', () => {
  const options = { contextNoteIds: ['note-a', 'note-b'], contextFileIds: ['file-a'], contextFolderIds: ['folder-a'], contextAssetIds: ['asset-a'], skillId: 'skill-a', allowWorkspaceWrites: true };
  const pending = { ...turn, ...options };
  for (const create of [true, false]) for (const retry of [true, false]) {
    const [, request] = conversationRequest('id', { ...pending, create }, retry);
    expect(JSON.parse(String(request.body))).toMatchObject(options);
  }
  expect(pending).toEqual({ ...turn, ...options });
});

it('queues a background turn with durable task and request identities without changing original permissions', () => {
  expect(requests).toHaveProperty('backgroundTaskRequest');
  const createTask = (requests as unknown as { backgroundTaskRequest(taskId: string, conversationId: string, payload: typeof turn & { allowWorkspaceWrites: boolean; contextNoteIds: string[]; skillId: string }): [string, RequestInit] }).backgroundTaskRequest;
  const original = { ...turn, contextNoteIds: ['note-a'], skillId: 'skill-a', allowWorkspaceWrites: false };
  const [path, init] = createTask('task-a', 'conversation-a', original);
  expect(path).toBe('/api/tasks');
  expect(init.method).toBe('POST');
  expect(JSON.parse(String(init.body))).toEqual({ id: 'task-a', conversationId: 'conversation-a', ...original });
  expect(createTask('task-a', 'conversation-a', original)).toEqual([path, init]);
  expect(original.allowWorkspaceWrites).toBe(false);
});

it('keeps package identity, explicit automatic matching and selected material scope immutable across transports', () => {
  const pending = { ...turn, skillPackageId: 'package-id', autoSkill: false, materialScope: 'selected' as const, contextNoteIds: ['allowed-note'] };
  const before = JSON.stringify(pending);
  for (const create of [true, false]) for (const retry of [true, false]) {
    const [, init] = conversationRequest('conversation', { ...pending, create }, retry);
    expect(JSON.parse(String(init.body))).toMatchObject({ skillPackageId: 'package-id', autoSkill: false, materialScope: 'selected', contextNoteIds: ['allowed-note'] });
  }
  expect(JSON.parse(String(requests.backgroundTaskRequest('task', 'conversation', pending)[1].body))).toMatchObject(pending);
  expect(JSON.stringify(pending)).toBe(before);
});
it('reconciles an uncertain send only against the recorded request and original content', () => {
  const message = { id: 'message', role: 'user', requestId: 'request', content: 'hello', status: 'completed', error: null, proposal: null, createdAt: '' } as const;
  const detail: ConversationDetail = { conversation: { id: 'id', noteId: 'note', title: '', noteTitle: null, createdAt: '', updatedAt: '' }, messages: [message] };
  expect(recordedTurn(detail, turn)).toBe(true);
  const failed = { ...message, role: 'assistant' as const, status: 'failed' as const };
  const completed = { ...failed, status: 'completed' as const };
  const response = (assistant: ConversationDetail['messages'][number]) => ({ ...detail, messages: [message, assistant] });
  expect(recordedTurn(response(failed), turn, true)).toBe(false);
  expect(recordedTurn(response(completed), turn, true)).toBe(true);
  expect(recordedTurn(detail, { ...turn, content: 'changed' })).toBe(false);
  expect(recordedTurn(detail, { ...turn, requestId: 'other' })).toBe(false);
});
