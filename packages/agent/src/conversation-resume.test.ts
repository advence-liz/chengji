import { randomUUID } from 'node:crypto';
import { AIMessage, isToolMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { MemorySaver } from '@langchain/langgraph';
import { expect, it, vi } from 'vitest';
import { textToDocument, type Note } from '../../core/src/index.ts';
import { generateConversationReply } from './index.ts';

it('does not inject a disabled clarification tool into durable execution', async () => {
  const model = fakeModel().respond(new AIMessage('reply'));
  const bind = vi.spyOn(model, 'bindTools');
  await generateConversationReply({ model, note: null, history: [], instruction: 'answer', disabledTools: ['ask_user'], durable: { checkpointer: new MemorySaver(), threadId: randomUUID() } });
  expect(bind.mock.calls[0][0].map(entry => entry.name)).not.toContain('ask_user');
});

it('rejects aggregate context overflow before invoking the model or dropping user conditions', async () => {
  const model = fakeModel().respond(new AIMessage('不应调用'));
  const history = Array.from({ length: 24 }, () => ({ id: randomUUID(), requestId: randomUUID(), role: 'user' as const, content: '资料'.repeat(3000), status: 'completed' as const, createdAt: '', error: null, proposal: null }));
  await expect(generateConversationReply({ model, instruction: '保留所有条件', note: null, history })).rejects.toMatchObject({ code: 'CONTEXT_WINDOW_EXCEEDED' });
  expect(model.callCount).toBe(0);
});

it('preserves staged append, working changes, memory suggestion and real receipts across clarification restart', async () => {
  const note: Note = { id: randomUUID(), title: 'trip', document: textToDocument('original'), revision: 1, folderId: null, starred: false, createdAt: '', updatedAt: '', deletedAt: null };
  const checkpointer = new MemorySaver(); const threadId = randomUUID();
  const workspace = { execute: vi.fn(async () => ({ outcome: 'succeeded', items: [] })) };
  const input = { instruction: '整理旅行笔记并问清日期', note, history: [], workspace, workingState: { summary: '', conditions: {}, progress: null, recent: [], throughMessageId: null } };
  const model = fakeModel()
    .respond(new AIMessage({ content: '', tool_calls: [{ id: 'append', name: 'append_to_note', args: { document: textToDocument('added once'), summary: 'add trip' } }] }))
    .respond(new AIMessage({ content: '', tool_calls: [{ id: 'working', name: 'update_working_state', args: { conditions: { city: '京都' }, progress: '确认日期' } }] }))
    .respond(new AIMessage({ content: '', tool_calls: [{ id: 'memory', name: 'suggest_personal_memory', args: { key: '旅行', value: '博物馆', reason: '明确偏好' } }] }))
    .respond(new AIMessage({ content: '', tool_calls: [{ id: 'list', name: 'list_notes', args: { limit: 2 } }] }))
    .respond(new AIMessage({ content: '', tool_calls: [{ id: 'ask', name: 'ask_user', args: { question: '哪天出发？' } }] }));
  let pending: { pending: { id: string }; messages: unknown[] } | undefined;
  try { await generateConversationReply({ ...input, model, durable: { checkpointer, threadId } } as Parameters<typeof generateConversationReply>[0]); }
  catch (error) { pending = (error as { suspension?: typeof pending }).suspension; }
  expect(pending, 'runtime must pause without committing or losing staged tool messages').toBeDefined();
  if (!pending) throw new Error('Expected durable suspension');
  expect(pending.messages.filter(message => isToolMessage(message as never))).toHaveLength(4);
  const resumed = fakeModel().respond(new AIMessage('已整理，周六出发。'));
  const result = await generateConversationReply({ ...input, model: resumed, durable: { checkpointer, threadId, existingToolMessages: pending.messages, resume: { pendingId: pending.pending.id, answer: '周六' } } } as Parameters<typeof generateConversationReply>[0]);
  expect(result).toMatchObject({ content: '已整理，周六出发。', noteAction: { kind: 'append', document: textToDocument('added once'), summary: 'add trip' }, workingUpdate: { conditions: { city: '京都' }, progress: '确认日期' }, memorySuggestion: { key: '旅行', value: '博物馆' } });
  expect(result.businessResults?.filter(result => result.tool === 'list_notes')).toHaveLength(1);
  expect(result.businessResults?.filter(result => result.tool === 'update_working_state')).toHaveLength(1);
  expect(workspace.execute).toHaveBeenCalledTimes(1);
  expect(resumed.callCount).toBe(1);
});
