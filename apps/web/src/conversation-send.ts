import type { ConversationDetail } from '../../../packages/core/src/index';

export type TurnOptions = { contextNoteIds?: string[]; contextFileIds?: string[]; contextFolderIds?: string[]; contextAssetIds?: string[]; skillId?: string | null; skillPackageId?: string | null; autoSkill?: boolean; materialScope?: 'library' | 'selected'; allowWorkspaceWrites?: boolean };
export type PendingTurn = TurnOptions & { requestId: string; content: string; noteId: string | null; create: boolean };

export function conversationView(path: string, full: boolean) {
  return full ? path : `${path}?view=recent`;
}

export function conversationRequest(id: string, turn: PendingTurn, retry: boolean, full = false): [string, RequestInit] {
  const { create, noteId, content, requestId, ...options } = turn;
  return [conversationView(create ? '/api/conversations' : `/api/conversations/${id}/messages`, full), {
    method: 'POST', body: JSON.stringify({ ...(create ? { id, noteId } : {}), content, requestId, ...options, ...(!create && retry ? { retry: true } : {}) }),
  }];
}

export function backgroundTaskRequest(taskId: string, conversationId: string, turn: PendingTurn): [string, RequestInit] {
  return ['/api/tasks', { method: 'POST', body: JSON.stringify({ id: taskId, conversationId, ...turn }) }];
}

export function recordedTurn(detail: ConversationDetail, turn: PendingTurn, retry = false): boolean {
  const recorded = detail.messages.some(message => message.role === 'user' && message.requestId === turn.requestId && message.content === turn.content);
  return recorded && (!retry || detail.messages.some(message => message.role === 'assistant' && message.requestId === turn.requestId && message.status !== 'failed'));
}
