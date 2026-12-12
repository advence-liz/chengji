import type { Conversation, ConversationDetail, ConversationMessage } from '../../../packages/core/src/index.ts';

export type ConversationApi = <T>(path: string, init?: RequestInit) => Promise<T>;
export type TurnResources = { contextNoteIds?: string[]; contextFileIds?: string[]; contextFolderIds?: string[]; contextAssetIds?: string[]; skillId?: string | null; allowWorkspaceWrites?: boolean };
export type PendingTurn = TurnResources & { conversationId: string; requestId: string; content: string; noteId: string | null; noteTitle?: string | null; creating: boolean; retry?: boolean };
export function turnResources(turn: TurnResources): TurnResources {
  return Object.fromEntries(['contextNoteIds', 'contextFileIds', 'contextFolderIds', 'contextAssetIds', 'skillId', 'allowWorkspaceWrites'].filter(key => turn[key as keyof TurnResources] !== undefined).map(key => [key, turn[key as keyof TurnResources]]));
}
export type ResourceKey = 'contextNoteIds' | 'contextFileIds' | 'contextFolderIds' | 'contextAssetIds';
export function toggleTurnResource(current: TurnResources, key: ResourceKey, id: string): TurnResources {
  const values = current[key] ?? [];
  if (values.includes(id)) return { ...current, [key]: values.filter(value => value !== id) };
  const count = (['contextNoteIds', 'contextFileIds', 'contextFolderIds', 'contextAssetIds'] as const).reduce((sum, name) => sum + (current[name]?.length ?? 0), 0);
  if (count >= 10) throw new Error('每轮最多选择 10 项资料');
  return { ...current, [key]: [...values, id] };
}
export function backgroundTaskBody(id: string, turn: PendingTurn) {
  return { id, conversationId: turn.conversationId, requestId: turn.requestId, content: turn.content, noteId: turn.noteId, create: turn.creating, contextNoteIds: turn.contextNoteIds ?? [], contextFileIds: turn.contextFileIds ?? [], contextFolderIds: turn.contextFolderIds ?? [], contextAssetIds: turn.contextAssetIds ?? [], skillId: turn.skillId ?? null, allowWorkspaceWrites: turn.allowWorkspaceWrites ?? false };
}
export function taskLabel(task: { status: string; cancelRequested?: boolean }): string {
  if (task.cancelRequested && ['queued', 'running', 'waiting_approval', 'waiting_input'].includes(task.status)) return '已请求停止，正在结束';
  return ({ queued: '排队中', running: '执行中', waiting_approval: '等待批准', waiting_input: '等待补充信息', completed: '已完成', failed: '未完成', cancelled: '已停止', unknown: '状态待核实' } as Record<string, string>)[task.status] ?? '状态待核实';
}
export class ApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

export async function sendConversationTurn(api: ConversationApi, turn: PendingTurn, reconcileFirst = false): Promise<ConversationDetail> {
  if (reconcileFirst) {
    try {
      const saved = await api<ConversationDetail>(`/api/conversations/${turn.conversationId}`);
      if (saved.messages.some((item) => item.requestId === turn.requestId)) return saved;
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
    }
  }
  const body = turn.creating
    ? { id: turn.conversationId, noteId: turn.noteId, content: turn.content, requestId: turn.requestId, ...turnResources(turn) }
    : { content: turn.content, requestId: turn.requestId, ...(turn.retry ? { retry: true } : {}), ...turnResources(turn) };
  return api<ConversationDetail>(turn.creating ? '/api/conversations' : `/api/conversations/${turn.conversationId}/messages`, { method: 'POST', body: JSON.stringify(body) });
}

export function retryableReply(detail: ConversationDetail): ConversationMessage | undefined {
  const last = detail.messages.at(-1);
  return !detail.messages.some((item) => item.status === 'running') && last?.role === 'assistant' && last.status === 'failed' ? last : undefined;
}

export function retryContent(detail: ConversationDetail, reply: ConversationMessage): string | undefined {
  return detail.messages.find((item) => item.role === 'user' && item.requestId === reply.requestId)?.content;
}

export function mergeConversationPage(current: Conversation[], incoming: Conversation[]): Conversation[] {
  const rows = new Map<string, Conversation>();
  for (const item of [...current, ...incoming]) {
    const existing = rows.get(item.id);
    if (!existing || existing.updatedAt <= item.updatedAt) rows.set(item.id, item);
  }
  return [...rows.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
}

export function referenceLabel(detail: ConversationDetail | null, note: { title: string } | null): string {
  if (detail) return detail.conversation.noteId ? `参考笔记：${detail.conversation.noteTitle ?? '原笔记'}` : '未关联笔记';
  return note ? `参考笔记：${note.title}` : '未关联笔记';
}
