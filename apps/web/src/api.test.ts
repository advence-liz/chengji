import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, getNote, request } from './api';

afterEach(() => vi.unstubAllGlobals());

describe('same-origin API boundary', () => {
  it('sends cookies and JSON with a bounded abortable request', async () => {
    const fetcher = vi.fn(async () => new Response('{"ok":true}'));
    vi.stubGlobal('fetch', fetcher);
    await expect(request('/api/notes', { method: 'POST', body: '{}' })).resolves.toEqual({ ok: true });
    const options = (fetcher.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(options.credentials).toBe('same-origin');
    expect(new Headers(options.headers).get('Content-Type')).toBe('application/json');
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it('preserves caller cancellation alongside the time limit', async () => {
    const fetcher = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetcher);
    const controller = new AbortController();
    await request('/api/notes', { signal: controller.signal });
    const options = (fetcher.mock.calls[0] as unknown as [string, RequestInit])[1];
    controller.abort();
    expect(options.signal?.aborted).toBe(true);
  });

  it.each([
    { deletedAt: null, path: '/api/notes/note-id' },
    { deletedAt: '2026-12-10T00:00:00Z', path: '/api/notes/note-id?trash=1' },
  ])('opens the correct read-only detail scope for deletedAt=$deletedAt', async ({ deletedAt, path }) => {
    const fetcher = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetcher);
    await getNote({ id: 'note-id', deletedAt });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(path, expect.objectContaining({ credentials: 'same-origin' }));
  });

  it('surfaces a disabled model response instead of fabricating a proposal', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"message":"模型尚未配置"}', { status: 503 })));
    await expect(request('/api/notes/id/agent')).rejects.toMatchObject({ message: '模型尚未配置', status: 503 });
    await expect(request('/api/notes/id/agent')).rejects.toBeInstanceOf(ApiError);
  });
});
