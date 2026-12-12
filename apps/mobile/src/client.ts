import { ApiError } from './conversation-state.ts';
import { assertSaveTarget, mergeDraft, privateMediaPath, type DocumentNode, type Note } from './document.ts';
export type Providers = { github: boolean; emailPassword: boolean };
export type LocalMedia = { uri: string; name: string; mime: string; size: number };
export type Asset = { id: string; url: string; mime: string; name: string; size: number };
export type Api = <T>(path: string, init?: RequestInit) => Promise<T>;

export async function loadProviders(api: Api): Promise<Providers> {
  const value = await api<Providers>('/api/auth/providers');
  if (!value || typeof value.github !== 'boolean' || typeof value.emailPassword !== 'boolean' || (!value.github && !value.emailPassword)) throw new Error('无法读取可用登录方式，请重试或联系服务管理员');
  return value;
}
export function validateUpload(input: LocalMedia): LocalMedia {
  const file = { ...input, mime: input.mime === 'audio/x-m4a' ? 'audio/mp4' : input.mime === 'audio/x-wav' ? 'audio/wav' : input.mime };
  const allowed = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/webm'];
  if (!/^(file|content):\/\//.test(file.uri) || !allowed.includes(file.mime)) throw new Error('请选择本机 PNG/JPEG/GIF/WebP 图片或 MP3/M4A/WAV/OGG/WebM 音频');
  const limit = (file.mime.startsWith('image/') ? 20 : 200) * 1024 * 1024;
  if (!Number.isFinite(file.size) || file.size <= 0 || file.size > limit) throw new Error(`文件为空或超过 ${limit / 1024 / 1024} MB 限制`);
  return file;
}
export function materialOriginalPath(source: { kind: string; id: string }): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(source.id) || !['file', 'asset'].includes(source.kind)) throw new Error('原件地址不安全');
  return source.kind === 'file' ? `/api/library/files/${source.id}/content` : `/api/assets/${source.id}`;
}
export function validateLibraryUpload(input: LocalMedia): LocalMedia {
  if (!/^(file|content):\/\//.test(input.uri) || !input.name.trim() || /[/\\]/.test(input.name) || Array.from(input.name).some(character => character.charCodeAt(0) < 32) || input.name.length > 240) throw new Error('请选择名称有效的本机文档');
  if (!Number.isFinite(input.size) || input.size <= 0 || input.size > 20 * 1024 * 1024) throw new Error('文档为空或超过 20 MB 限制');
  return input;
}
export type UploadPart = { name: string; type: string; bytes(): Promise<Uint8Array> };
export function canonicalUploadPart(file: Blob, media: LocalMedia): UploadPart {
  // Expo SDK58 convertFormDataAsync explicitly supports File-like parts with bytes().
  // Preserve the native File reader; global RN Blob cannot construct ArrayBuffer parts.
  const native = file as Blob & { bytes?(): Promise<Uint8Array> };
  if (typeof native.bytes !== 'function') throw new Error('当前媒体文件无法读取；原文件仍保留，请重新选择后重试');
  const read = native.bytes.bind(native);
  return { name: media.name, type: media.mime, bytes: read };
}
export type PendingMedia = { file: LocalMedia; asset?: Asset };
export async function saveNoteDraft(draft: { note: Note; title: string; text: string; addition: string; pending: PendingMedia[] }, api: Api, currentId: () => string | undefined, onUploaded: (index: number, asset: Asset) => void, toBlob: (file: LocalMedia) => Blob): Promise<Note> {
  const original = draft.note;
  const checkNote = () => { if (currentId() !== original.id) throw new Error('当前笔记已切换；草稿未保存到其他笔记'); };
  const nodes: DocumentNode[] = [];
  checkNote();
  for (const [index, row] of draft.pending.entries()) {
    validateUpload(row.file);
    let asset = row.asset;
    if (!asset) {
      checkNote();
      const body = new FormData();
      // SDK58's Expo fetch accepts Blob/File, but explicitly rejects legacy { uri } parts.
      const file = toBlob(row.file);
      // Native MIME maps may call M4A audio/x-m4a; the API checks canonical MIME against magic bytes.
      body.append('file', file.type === row.file.mime ? file : canonicalUploadPart(file, row.file) as unknown as Blob);
      asset = await api<Asset>('/api/assets', { method: 'POST', body });
      checkNote();
      if (!privateMediaPath(asset.url) || !asset.mime.startsWith(row.file.mime.startsWith('image/') ? 'image/' : 'audio/')) throw new Error('上传响应不符合媒体契约；原文件仍保留');
      onUploaded(index, asset);
    }
    nodes.push({ type: row.file.mime.startsWith('image/') ? 'image' : 'audio', attrs: { src: asset.url, title: row.file.name, ...(row.file.mime.startsWith('image/') ? { alt: row.file.name } : {}) } });
  }
  checkNote();
  const updated = await api<Note>(`/api/notes/${original.id}`, { method: 'PATCH', body: JSON.stringify({ title: draft.title, baseRevision: original.revision, document: mergeDraft(original, draft.text, draft.addition, nodes) }) });
  assertSaveTarget(original, updated, currentId() ?? '');
  return updated;
}
type MediaReader = { read(): Promise<{ done?: boolean; value?: Uint8Array }>; cancel(): Promise<void> };
type BinaryFetch = (url: string, init: { headers: Record<string, string>; credentials: 'omit'; signal: AbortSignal; redirect: 'error' }) => Promise<{ ok: boolean; status: number; headers: { get(name: string): string | null }; body: { getReader(): MediaReader } | null }>;
type MediaSink = { write(bytes: Uint8Array): Promise<void>; close(): Promise<void>; abort(): Promise<void> };
let activePreviews = 0;
const previewWaiters: (() => void)[] = [];
async function previewSlot(signal: AbortSignal): Promise<() => void> {
  if (signal.aborted) throw new Error('媒体加载已取消');
  if (activePreviews >= 2) {
    if (previewWaiters.length >= 16) throw new Error('媒体较多，请逐个打开预览');
    await new Promise<void>((resolve, reject) => {
      const ready = () => { signal.removeEventListener('abort', cancel); resolve(); };
      const cancel = () => { const index = previewWaiters.indexOf(ready); if (index >= 0) previewWaiters.splice(index, 1); reject(new Error('媒体加载已取消')); };
      previewWaiters.push(ready); signal.addEventListener('abort', cancel, { once: true });
    });
  } else activePreviews++;
  return () => { const next = previewWaiters.shift(); if (next) next(); else activePreviews--; };
}
export async function fetchPrivateMedia(baseURL: string, path: string, kind: 'image' | 'audio', getCookie: () => string | Promise<string>, request: BinaryFetch, openSink: (extension: string) => MediaSink, parentSignal: AbortSignal): Promise<void> {
  if (!privateMediaPath(path)) throw new Error('媒体地址不安全，已阻止加载');
  const controller = new AbortController();
  const abort = () => controller.abort();
  parentSignal.addEventListener('abort', abort, { once: true });
  if (parentSignal.aborted) abort();
  const timer = setTimeout(abort, kind === 'image' ? 30_000 : 120_000);
  let release: (() => void) | undefined; let sink: MediaSink | undefined;
  let reader: MediaReader | undefined;
  try {
    release = await previewSlot(controller.signal);
    const cookie = await getCookie();
    const response = await request(`${baseURL}${path}`, { headers: { Cookie: cookie }, credentials: 'omit', signal: controller.signal, redirect: 'error' });
    if (!response.ok) throw new Error(response.status === 401 ? '媒体认证失败，请重新登录后再试' : `媒体读取失败 (${response.status})`);
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
    const extensions: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'audio/wav': '.wav', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/ogg': '.ogg', 'audio/webm': '.webm' };
    const extension = extensions[mime];
    if (!mime.startsWith(`${kind}/`) || !extension) throw new Error('媒体类型与笔记不一致');
    const max = (kind === 'image' ? 20 : 200) * 1024 * 1024;
    if (Number(response.headers.get('content-length')) > max) throw new Error('媒体超过预览大小限制');
    if (!response.body) throw new Error('媒体内容为空');
    sink = openSink(extension); reader = response.body.getReader();
    let size = 0;
    while (true) {
      const { value, done } = await reader.read(); if (done) break; if (!value) continue;
      size += value.byteLength; if (size > max) throw new Error('媒体超过预览大小限制');
      if (controller.signal.aborted) throw new Error('媒体加载已取消');
      await sink.write(value);
    }
    if (!size) throw new Error('媒体内容为空');
    await sink.close();
  } catch (error) { await reader?.cancel().catch(() => {}); await sink?.abort().catch(() => {}); throw error; }
  finally { clearTimeout(timer); parentSignal.removeEventListener('abort', abort); release?.(); }
}
export async function fetchMaterialOriginal(baseURL: string, source: { kind: string; id: string }, getCookie: () => string | Promise<string>, request: BinaryFetch, openSink: () => MediaSink, signal: AbortSignal): Promise<void> {
  const path = materialOriginalPath(source);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  const timer = setTimeout(cancel, 120_000);
  let release: (() => void) | undefined; let sink: MediaSink | undefined; let reader: MediaReader | undefined;
  try {
    release = await previewSlot(controller.signal);
    const cookie = await getCookie();
    if (controller.signal.aborted) throw new Error('下载已取消');
    const response = await request(`${baseURL}${path}`, { headers: { Cookie: cookie }, credentials: 'omit', redirect: 'error', signal: controller.signal });
    if (!response.ok) throw new Error(`原件读取失败 (${response.status})`);
    const max = (source.kind === 'file' ? 20 : 200) * 1024 * 1024;
    if (Number(response.headers.get('content-length')) > max) throw new Error('原件超过大小限制');
    if (!response.body) throw new Error('原件内容为空');
    sink = openSink(); reader = response.body.getReader(); let size = 0;
    while (true) {
      const { done, value } = await reader.read(); if (done) break; if (!value) continue;
      size += value.byteLength;
      if (size > max) throw new Error('原件超过大小限制');
      if (controller.signal.aborted) throw new Error('下载已取消');
      await sink.write(value);
    }
    if (!size || controller.signal.aborted) throw new Error('原件为空或下载已取消');
    await sink.close();
  } catch (error) { await reader?.cancel().catch(() => {}); await sink?.abort().catch(() => {}); throw error; }
  finally { clearTimeout(timer); signal.removeEventListener('abort', cancel); release?.(); }
}
export function createApi(baseURL: string, getCookie: () => string | Promise<string>, request: typeof fetch = fetch): Api {
  return async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const cookie = await getCookie();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    init.signal?.addEventListener('abort', cancel, { once: true });
    if (init.signal?.aborted) cancel();
    const timer = setTimeout(() => controller.abort(), path.startsWith('/api/conversations') && init.method === 'POST' ? 120_000 : 20_000);
    try {
      if (controller.signal.aborted) throw new Error('请求已取消；尚未发送。');
      const headers = new Headers(init.headers);
      if (typeof init.body === 'string' && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      if (init.body instanceof FormData) headers.delete('Content-Type');
      headers.set('Cookie', cookie);
      const response = await request(`${baseURL}${path}`, { ...init, credentials: 'omit', signal: controller.signal, headers });
      if (response.status === 204) return undefined as T;
      const value = await response.json();
      if (!response.ok) {
        if (response.status === 409 && path.startsWith('/api/notes/')) throw new ApiError('笔记已有新版本。当前草稿仍保留，请先复制草稿，再重新打开笔记合并；没有覆盖云端内容。', 409);
        if (response.status === 401) throw new ApiError('会话已过期。请先复制未保存的草稿，再退出并重新登录。', 401);
        throw new ApiError(value.error ?? value.message ?? `请求失败 (${response.status})`, response.status);
      }
      return value as T;
    } catch (error) { if (error instanceof Error && error.name === 'AbortError') throw new Error(init.signal?.aborted ? '已取消等待；服务端可能已受理，请检查结果后再试。' : '连接超时；草稿仍保留。保存结果可能未确定，请检查云端版本后再重试。'); throw error; }
    finally { clearTimeout(timer); init.signal?.removeEventListener('abort', cancel); }
  };
}
