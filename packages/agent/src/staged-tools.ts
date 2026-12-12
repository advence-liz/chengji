import { isAIMessage, isToolMessage, type BaseMessage } from '@langchain/core/messages';
import { delegationResultSchema } from './delegation-tools.ts';
import { noteActionSchema, type BusinessResult } from '../../core/src/index.ts';

export function restoredToolState(messages: BaseMessage[]) {
  const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
  for (const message of messages) if (isAIMessage(message)) for (const call of message.tool_calls ?? []) if (call.id) calls.set(call.id, { name: call.name, args: call.args });
  const staged: Record<string, unknown> = {};
  const businessResults: BusinessResult[] = [];
  let searches = 0;
  for (const message of messages) {
    if (!isToolMessage(message) || message.status === 'error') continue;
    const call = calls.get(message.tool_call_id);
    if (!call || call.name !== message.name || typeof message.content !== 'string') continue;
    let data: unknown;
    try { data = JSON.parse(message.content); } catch { continue; }
    if (call.name === 'search_personal_memories') searches++;
    if (['append_to_note', 'undo_note_append'].includes(call.name)) {
      const value = data as { staged?: { noteAction?: unknown } };
      if (value.staged?.noteAction) staged.noteAction = noteActionSchema.parse(value.staged.noteAction);
    } else if (call.name === 'propose_note_changes' || call.name === 'suggest_personal_memory') {
      const value = data as { staged?: Record<string, unknown> };
      if (value.staged) Object.assign(staged, value.staged);
    } else if (call.name === 'update_working_state') {
      const patch = call.args as { conditions: Record<string, string | null>; progress: string | null };
      const previous = staged.workingUpdate as { conditions: Record<string, string | null> } | undefined;
      staged.workingUpdate = { conditions: { ...previous?.conditions, ...patch.conditions }, progress: patch.progress };
      businessResults.push({ tool: call.name, query: call.args, data: { scope: 'conversation' } });
    } else if (call.name === 'delegate_task') {
      const result = delegationResultSchema.safeParse(data);
      if (result.success) businessResults.push(...result.data.reads);
    } else if (call.name !== 'ask_user') {
      if (call.name === 'search_personal_memories' && data && typeof data === 'object' && 'memories' in data) data = { memories: data.memories };
      businessResults.push({ tool: call.name, query: call.args, data });
    }
  }
  return { staged, businessResults, searches };
}
