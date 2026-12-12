import type { Note } from '../../../packages/core/src/index';

export class ApiError extends Error {
  constructor(message: string, public status: number, public code?: string) { super(message); }
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData)) headers.set('Content-Type', 'application/json');
  const timeout = AbortSignal.timeout(120_000);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const response = await fetch(path, { ...init, signal, credentials: 'same-origin', headers });
  const text = await response.text();
  let payload: unknown;
  try { payload = text ? JSON.parse(text) : undefined; } catch { payload = undefined; }
  if (!response.ok) {
    const error = payload as { message?: string; error?: string; code?: string } | undefined;
    throw new ApiError(error?.message ?? error?.error ?? `请求失败（${response.status}）`, response.status, error?.code);
  }
  return payload as T;
}

export function getNote(note: Pick<Note, 'id' | 'deletedAt'>) {
  return request<Note>(`/api/notes/${note.id}${note.deletedAt ? '?trash=1' : ''}`);
}

export function errorMessage(error: unknown) {
  if (error instanceof DOMException && error.name === 'TimeoutError') return '请求超过 2 分钟，已停止等待。未保存的草稿仍保留，请检查服务端状态后重试。';
  if (error instanceof ApiError && error.status === 409) return '笔记已有新版本，当前草稿没有被覆盖。请另存草稿，或检查最新版本后重试。';
  if (error instanceof TypeError) return '连接中断。请检查本地服务或网络，未保存的内容仍保留在当前页面。';
  return error instanceof Error ? error.message : '操作未完成，请重试。';
}
