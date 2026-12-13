import type { ConversationMessage, PersonalMemory } from '../../../packages/core/src/index.ts';
import type { ConversationApi } from './conversation-state.ts';

export type MemoryDraft = { action?: 'save' | 'delete'; key: string; value: string };
export function memoryDraftError(draft: MemoryDraft): string | null {
  if (!draft.key.trim() || !draft.value.trim()) return '请填写名称和内容';
  if (draft.key.trim().length > 80) return '名称最多 80 字';
  if (draft.value.trim().length > 1000) return '内容最多 1000 字';
  return null;
}
export async function savePersonalMemory(api: ConversationApi, draft: MemoryDraft, editing: PersonalMemory | null): Promise<PersonalMemory> {
  if (draft.action === 'delete') throw new Error('删除建议不能保存，请在个人记忆中核对并删除。');
  const error = memoryDraftError(draft);
  if (error) throw new Error(error);
  const body = { key: draft.key.trim(), value: draft.value.trim(), ...(editing ? { baseRevision: editing.revision } : {}) };
  return api<PersonalMemory>(editing ? `/api/memories/${editing.id}` : '/api/memories', { method: editing ? 'PATCH' : 'POST', body: JSON.stringify(body) });
}
export async function deletePersonalMemory(api: ConversationApi, memory: PersonalMemory): Promise<void> {
  return api<void>(`/api/memories/${memory.id}`, { method: 'DELETE', body: JSON.stringify({ baseRevision: memory.revision }) });
}
export function mergeArchivedMessages(current: ConversationMessage[], older: ConversationMessage[]): ConversationMessage[] {
  return [...new Map([...older, ...current].map((item) => [item.id, item])).values()];
}
