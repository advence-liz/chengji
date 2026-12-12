import { describe, expect, it, vi } from 'vitest';
import * as persist from './client.ts';
import { textToDocument } from './document.ts';
import { createApi, loadProviders, validateUpload, type Api, type Asset, type PendingMedia as Pending } from './client.ts';

describe('save draft failure retention', () => {
  const note = { id: 'one', title: 'first', revision: 3, document: textToDocument('old') };
  const asset = { id: '845c6450-b6c1-40f8-ad20-dd1b65cc9f47', url: '/api/assets/845c6450-b6c1-40f8-ad20-dd1b65cc9f47', mime: 'audio/mp4', name: 'recording.m4a', size: 15 };
  const file = { uri: 'file:///recording.m4a', name: 'recording.m4a', mime: 'audio/mp4', size: 15 };
  it('keeps the local recording and successful upload after save fails; retry never reuploads', async () => {
    const pending: Pending[] = [{ file }];
    const api = vi.fn().mockResolvedValueOnce(asset).mockRejectedValueOnce(new Error('offline'));
    const draft = { note, title: 'edited', text: 'unsaved draft', addition: '', pending };
    const uploaded = (index: number, value: Asset) => { pending[index] = { ...pending[index], asset: value }; };
    expect(persist.saveNoteDraft).toBeTypeOf('function');
    await expect(persist.saveNoteDraft(draft, api as Api, () => 'one', uploaded, () => new Blob(['synthetic recording'], { type: 'audio/mp4', lastModified: 0 }))).rejects.toThrow('offline');
    expect(pending[0]).toEqual({ file, asset }); expect(draft.text).toBe('unsaved draft'); expect(note.revision).toBe(3);
    api.mockReset().mockResolvedValue({ ...note, revision: 4 });
    await persist.saveNoteDraft(draft, api as Api, () => 'one', uploaded, () => new Blob(['synthetic recording'], { type: 'audio/mp4', lastModified: 0 }));
    expect(api).toHaveBeenCalledTimes(1);
    const body = JSON.parse(api.mock.calls[0]![1].body);
    expect(body.baseRevision).toBe(3); expect(body.document.content[0]).toEqual(textToDocument('unsaved draft').content![0]);
    expect(body.document.content[1].attrs.src).toBe(asset.url);
  });
  it('uses a real Blob part, not legacy URI objects rejected by Expo SDK58 fetch', async () => {
    const api = vi.fn().mockResolvedValueOnce(asset).mockResolvedValueOnce({ ...note, revision: 4 });
    await persist.saveNoteDraft({ note, title: note.title, text: 'draft', addition: '', pending: [{ file }] }, api as Api, () => 'one', () => {}, () => new Blob(['synthetic recording'], { type: 'audio/mp4', lastModified: 0 }));
    const body = api.mock.calls[0]![1].body as { get(name: string): unknown };
    expect(body.get('file')).toBeInstanceOf(Blob);
  });
  it('normalizes M4A metadata without File.slice or constructing unsupported native binary Blobs', async () => {
    const bytes = vi.fn(async () => new Uint8Array([1, 2, 3]));
    const slice = vi.fn(() => { throw new Error('Native binary Blob not supported'); });
    const source = { type: 'audio/x-m4a', size: 3, bytes, slice } as unknown as Blob;
    const part = persist.canonicalUploadPart(source, file);
    expect(part.type).toBe('audio/mp4'); expect(part.name).toBe('recording.m4a');
    expect(await part.bytes()).toEqual(new Uint8Array([1, 2, 3]));
    expect(slice).not.toHaveBeenCalled();
  });
  it('does not PATCH another note if selection changes during upload', async () => {
    let current = 'one';
    const api = vi.fn().mockImplementation(async () => { current = 'two'; return asset; });
    expect(persist.saveNoteDraft).toBeTypeOf('function');
    await expect(persist.saveNoteDraft({ note, title: note.title, text: 'draft', addition: '', pending: [{ file }] }, api as Api, () => current, () => {}, () => new Blob(['synthetic recording'], { type: 'audio/mp4', lastModified: 0 }))).rejects.toThrow('笔记');
    expect(api).toHaveBeenCalledTimes(1);
  });
});

describe('private native preview downloads', () => {
  it.each([['audio/mp4', '.m4a'], ['audio/wav', '.wav'], ['audio/mpeg', '.mp3'], ['image/png', '.png']])('preserves a native-readable cache suffix from response MIME %s', async (mime, extension) => {
    const sink = { write: async () => {}, close: async () => {}, abort: async () => {} };
    const openSink = vi.fn(() => sink);
    const request = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': `${mime}; charset=binary` } }));
    await persist.fetchPrivateMedia('https://notes.test', '/api/assets/845c6450-b6c1-40f8-ad20-dd1b65cc9f47', mime.startsWith('image/') ? 'image' : 'audio', () => '', request, openSink, new AbortController().signal);
    expect(openSink).toHaveBeenCalledWith(extension);
  });
  it('downloads through the explicit cookie transport, never a native shared cookie jar', async () => {
    const request = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } }));
    const chunks: number[] = [];
    const sink = { write: vi.fn(async (bytes: Uint8Array) => { chunks.push(...bytes); }), close: vi.fn(async () => {}), abort: vi.fn(async () => {}) };
    await persist.fetchPrivateMedia('https://notes.test', '/api/assets/845c6450-b6c1-40f8-ad20-dd1b65cc9f47', 'image', () => 'session=synthetic', request, () => sink, new AbortController().signal);
    expect(chunks).toEqual([1, 2, 3]); expect(sink.close).toHaveBeenCalledOnce();
    const options = request.mock.calls[0]![1];
    expect(options.credentials).toBe('omit'); expect(new Headers(options.headers).get('cookie')).toBe('session=synthetic');
    expect(request.mock.calls[0]![0]).not.toContain('session');
  });
  it('fails closed on foreign URLs, expired sessions, wrong types and oversized media', async () => {
    const sink = { write: vi.fn(async () => {}), close: vi.fn(async () => {}), abort: vi.fn(async () => {}) };
    const request = vi.fn();
    await expect(persist.fetchPrivateMedia('https://notes.test', 'https://outside.test/photo', 'image', () => '', request, () => sink, new AbortController().signal)).rejects.toThrow('不安全');
    expect(request).not.toHaveBeenCalled();
    for (const response of [new Response('', { status: 401 }), new Response('data', { headers: { 'content-type': 'text/html' } }), new Response('data', { headers: { 'content-type': 'image/png', 'content-length': String(21 * 1024 * 1024) } })]) {
      request.mockResolvedValueOnce(response);
      await expect(persist.fetchPrivateMedia('https://notes.test', '/api/assets/845c6450-b6c1-40f8-ad20-dd1b65cc9f47', 'image', () => '', request, () => sink, new AbortController().signal)).rejects.toThrow();
    }
    expect(sink.write).not.toHaveBeenCalled();
  });
  it('limits private downloads to two, queues with backpressure, and releases slots', async () => {
    const gates: (() => void)[] = [];
    const request = vi.fn().mockImplementation(() => new Promise<Response>((resolve) => { gates.push(() => resolve(new Response('png', { headers: { 'content-type': 'image/png' } }))); }));
    const sink = () => ({ write: async () => {}, close: async () => {}, abort: async () => {} });
    const downloads = Array.from({ length: 4 }, () => persist.fetchPrivateMedia('https://notes.test', '/api/assets/845c6450-b6c1-40f8-ad20-dd1b65cc9f47', 'image', () => '', request, sink, new AbortController().signal));
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    gates.shift()!(); gates.shift()!();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
    gates.shift()!(); gates.shift()!();
    await Promise.all(downloads);
  });
});

describe('native transport and auth capabilities', () => {
  it('streams originals with private authentication and refuses oversized bodies before opening a sink', async () => {
    expect(persist.fetchMaterialOriginal).toBeTypeOf('function');
    const source = { kind: 'file', id: '845c6450-b6c1-40f8-ad20-dd1b65cc9f47' };
    const sink = { write: vi.fn(), close: vi.fn(), abort: vi.fn() };
    const open = vi.fn(() => sink);
    const request = vi.fn().mockResolvedValue(new Response('safe', { headers: { 'content-type': 'text/html' } }));
    await persist.fetchMaterialOriginal('https://notes.test', source, () => 'session=one', request, open, new AbortController().signal);
    expect(request.mock.calls[0][0]).toBe(`https://notes.test/api/library/files/${source.id}/content`);
    expect(request.mock.calls[0][1]).toMatchObject({ credentials: 'omit', redirect: 'error', headers: { Cookie: 'session=one' } });
    expect(sink.close).toHaveBeenCalledOnce();
    open.mockClear();
    request.mockResolvedValue(new Response('oversized', { headers: { 'content-length': String(201 * 1024 * 1024) } }));
    await expect(persist.fetchMaterialOriginal('https://notes.test', source, () => '', request, open, new AbortController().signal)).rejects.toThrow('大小');
    expect(open).not.toHaveBeenCalled();
  });
  it('constructs only owned API original paths and refuses injected URLs or unsupported source kinds', () => {
    expect(persist.materialOriginalPath).toBeTypeOf('function');
    const id = '845c6450-b6c1-40f8-ad20-dd1b65cc9f47';
    expect(persist.materialOriginalPath({ kind: 'file', id })).toBe(`/api/library/files/${id}/content`);
    expect(persist.materialOriginalPath({ kind: 'asset', id })).toBe(`/api/assets/${id}`);
    for (const source of [{ kind: 'file', id: '../other' }, { kind: 'asset', id: 'https://outside.test' }, { kind: 'note', id }]) expect(() => persist.materialOriginalPath(source)).toThrow('原件');
  });
  it('validates generic document uploads without allowing remote local-file substitutes or oversized originals', () => {
    expect(persist.validateLibraryUpload).toBeTypeOf('function');
    const input = { uri: 'file:///cache/report.pdf', name: 'report.pdf', mime: 'application/pdf', size: 10 };
    expect(persist.validateLibraryUpload(input)).toEqual(input);
    for (const file of [{ ...input, uri: 'https://outside.test/report.pdf' }, { ...input, size: 20 * 1024 * 1024 + 1 }, { ...input, name: '../report.pdf' }, { ...input, size: 0 }]) expect(() => persist.validateLibraryUpload(file)).toThrow();
  });
  it.each([['audio/x-m4a', 'audio/mp4'], ['audio/x-wav', 'audio/wav']])('accepts native picker MIME alias %s without mutating the selected file', (mime, canonical) => {
    const selected = { uri: 'file:///synthetic-audio', name: 'synthetic-audio', mime, size: 15 };
    expect(validateUpload(selected).mime).toBe(canonical);
    expect(selected.mime).toBe(mime);
    expect(() => validateUpload({ ...selected, mime: 'application/octet-stream' })).toThrow('请选择');
  });
  it('uploads multipart with the current auth cookie and no JSON content type', async () => {
    const request = vi.fn().mockResolvedValue(Response.json({ id: 'asset' }, { status: 201 }));
    const getCookie = vi.fn().mockResolvedValue('session=synthetic');
    const api = createApi('https://notes.test', getCookie, request);
    const body = new FormData(); body.append('file', new Blob(['image']));
    await api('/api/assets', { method: 'POST', body });
    const options = request.mock.calls[0]![1] as RequestInit;
    expect(new Headers(options.headers).get('content-type')).toBe(null);
    expect(new Headers(options.headers).get('cookie')).toBe('session=synthetic');
    expect(options.body).toBe(body); expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.credentials).toBe('omit'); expect(getCookie).toHaveBeenCalledOnce();
  });
  it('propagates caller cancellation to the authenticated transport', async () => {
    const parent = new AbortController();
    const request = vi.fn().mockImplementation(async (_url, init: RequestInit) => {
      parent.abort();
      expect(init.signal?.aborted).toBe(true);
      return Response.json({});
    });
    await createApi('https://notes.test', () => '', request)('/api/materials', { signal: parent.signal });
  });
  it('does not issue a request when its caller already cancelled', async () => {
    const parent = new AbortController(); parent.abort();
    const request = vi.fn().mockResolvedValue(Response.json({}));
    await expect(createApi('https://notes.test', () => '', request)('/api/materials', { signal: parent.signal })).rejects.toThrow('取消');
    expect(request).not.toHaveBeenCalled();
  });
  it('still sends JSON for note saves', async () => {
    const request = vi.fn().mockResolvedValue(Response.json({}));
    await createApi('https://notes.test', () => '', request)('/api/notes/id', { method: 'PATCH', body: '{}' });
    expect(new Headers(request.mock.calls[0]![1].headers).get('content-type')).toBe('application/json');
  });
  it('loads server providers instead of assuming email login is allowed', async () => {
    const api = vi.fn().mockResolvedValue({ github: true, emailPassword: false });
    expect(await loadProviders(api as Api)).toEqual({ github: true, emailPassword: false });
    expect(api).toHaveBeenCalledWith('/api/auth/providers');
  });
  it('surfaces provider failures and malformed responses; never falls back to email', async () => {
    await expect(loadProviders(vi.fn().mockRejectedValue(new Error('offline')) as Api)).rejects.toThrow('offline');
    for (const value of [null, {}, { github: 'yes', emailPassword: true }, { github: false, emailPassword: false }]) {
      await expect(loadProviders(vi.fn().mockResolvedValue(value) as Api)).rejects.toThrow();
    }
  });
  it('rejects unsupported, oversized, empty, and remote upload sources before requests', () => {
    const valid = { uri: 'file:///cache/photo.png', name: 'photo.png', mime: 'image/png', size: 10 };
    expect(validateUpload(valid)).toEqual(valid);
    for (const file of [{ ...valid, mime: 'image/svg+xml' }, { ...valid, size: 20 * 1024 * 1024 + 1 }, { ...valid, size: 0 }, { ...valid, size: NaN }, { ...valid, uri: 'https://outside.test/image.png' }, { ...valid, mime: 'audio/mp4', size: 200 * 1024 * 1024 + 1 }]) expect(() => validateUpload(file)).toThrow();
  });
  it('keeps transport errors as failures, including revision conflicts and aborts', async () => {
    const request = vi.fn().mockResolvedValue(Response.json({ error: 'conflict' }, { status: 409 }));
    await expect(createApi('https://notes.test', () => '', request)('/api/notes/one', { method: 'PATCH', body: '{}' })).rejects.toThrow('草稿仍保留');
    const abort = vi.fn().mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    await expect(createApi('https://notes.test', () => '', abort)('/api/assets')).rejects.toThrow('连接超时');
  });
});
