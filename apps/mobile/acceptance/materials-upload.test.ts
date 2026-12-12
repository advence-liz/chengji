import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MaterialsScreen } from '../src/MaterialsScreen.tsx';
import type { Api } from '../src/client.ts';
import type { Material } from '../../../packages/core/src/materials.ts';
import * as Sharing from 'expo-sharing';
import { fetch as expoFetch } from 'expo/fetch';

const native = vi.hoisted(() => ({
  platform: { OS: 'android' },
  actions: new Map<string, () => void>(),
  disabledActions: new Set<string>(),
  selected: 'content://com.android.providers.downloads.documents/document/12',
  inaccessibleCache: 'file:///data/user/0/host.exp.exponent/cache/DocumentPicker/report.txt',
  scopedCache: 'file:///app/experience/cache/DocumentPicker/report.txt',
  bytes: new TextEncoder().encode('Synthetic document from the native picker.'),
  pick: vi.fn(),
  initialItems: [] as Material[],
  stateIndex: 0,
  states: [] as unknown[],
  refIndex: 0,
  refs: [] as { current: unknown }[],
  alert: vi.fn(),
  directories: new Set<string>(),
  removedDirectories: vi.fn(),
  write: vi.fn(),
  reportError: vi.fn((error: Error) => error.message),
}));
vi.mock('react', async importOriginal => {
  const react = await importOriginal<typeof import('react')>();
  // Keep hook slots between explicit renders so native actions can be exercised after failures.
  // Effects/native bridges remain synthetic; this is not device acceptance.
  return { ...react, useState: (initial: unknown) => {
    const index = native.stateIndex++;
    if (!(index in native.states)) native.states[index] = index === 0 && native.initialItems.length ? native.initialItems : initial;
    return [native.states[index], (value: unknown) => { native.states[index] = typeof value === 'function' ? value(native.states[index]) : value; }];
  }, useRef: (initial: unknown) => {
    const index = native.refIndex++; return native.refs[index] ??= { current: initial };
  } };
});
vi.mock('react-native', () => {
  const container = ({ children }: { children?: ReactNode }) => children;
  return { Platform: native.platform, ScrollView: container, Text: container, TextInput: () => null, View: container, ActivityIndicator: () => null, Alert: { alert: native.alert } };
});
vi.mock('expo', () => ({ uuid: { v4: () => crypto.randomUUID() } }));
vi.mock('expo-document-picker', () => ({ getDocumentAsync: native.pick }));
vi.mock('expo-file-system', () => {
  class File {
    size = native.bytes.length;
    uri: string;
    exists = false;
    constructor(...parts: (string | { uri: string })[]) {
      const [parent, ...rest] = parts.map(part => typeof part === 'string' ? part : part.uri);
      this.uri = rest.length ? [parent.replace(/\/$/, ''), ...rest].join('/') : parent;
    }
    async bytes() {
      if (this.uri === native.inaccessibleCache) throw new Error("Missing 'READ' permission for accessing the file.");
      return native.bytes;
    }
    create() { this.exists = true; }
    delete() { this.exists = false; }
    writableStream() { return new WritableStream({ write: bytes => native.write(bytes) }); }
  }
  return {
    File,
    Directory: class {
      uri: string;
      constructor(parent: string, name: string) { this.uri = `${parent.replace(/\/$/, '')}/${name}`; }
      get exists() { return native.directories.has(this.uri); }
      create() { native.directories.add(this.uri); }
      createFile(name: string) {
        if (native.platform.OS === 'android' && (!name || ['.', '..'].includes(name) || /[/\\]/.test(name) || name.includes('\0'))) throw new Error('Invalid child name');
        const file = new File(this.uri, encodeURIComponent(name)); file.create(); return file;
      }
      delete() { native.directories.delete(this.uri); native.removedDirectories(this.uri); }
    },
    Paths: { cache: 'file:///app/experience/cache/' },
  };
});
vi.mock('expo-sharing', () => ({ isAvailableAsync: vi.fn(), shareAsync: vi.fn() }));
vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));
vi.mock('../src/WorkspaceUI.tsx', () => ({
  Action: ({ label, onPress, disabled }: { label: string; onPress(): void; disabled?: boolean }) => { native.actions.set(label, onPress); if (disabled) native.disabledActions.add(label); else native.disabledActions.delete(label); return null; },
  message: native.reportError,
  ui: {},
}));
afterEach(() => { vi.unstubAllGlobals(); native.actions.clear(); native.disabledActions.clear(); native.initialItems = []; native.stateIndex = 0; native.refIndex = 0; native.states = []; native.refs = []; native.directories.clear(); vi.clearAllMocks(); });

describe('native material uploads', () => {
  it.each(['android', 'ios'])('reads only the picker-authorized document on %s', async platform => {
    native.platform.OS = platform;
    native.pick.mockImplementation(async ({ copyToCacheDirectory }: { copyToCacheDirectory: boolean }) => ({
      canceled: false,
      assets: [{ uri: copyToCacheDirectory ? platform === 'android' ? native.inaccessibleCache : native.scopedCache : native.selected, name: 'report.txt', mimeType: 'text/plain', size: native.bytes.length }],
    }));
    vi.stubGlobal('FormData', class {
      parts = new Map<string, unknown>();
      append(name: string, part: unknown) { this.parts.set(name, part); }
      get(name: string) { return this.parts.get(name); }
    });
    let uploaded: Uint8Array | undefined;
    const api = vi.fn(async (_path: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const part = (init.body as unknown as { get(name: string): { bytes(): Promise<Uint8Array> } }).get('file');
        uploaded = await part.bytes();
        return {};
      }
      return { items: [], nextOffset: null };
    });
    renderToStaticMarkup(createElement(MaterialsScreen, { api: api as Api, baseURL: 'https://notes.test', getCookie: () => '', onClose() {}, async onOpenNote() {} }));
    native.actions.get('上传文档（20 MB 内）')!();
    await vi.waitFor(() => expect(uploaded).toEqual(native.bytes));
    expect(native.pick).toHaveBeenCalledWith({ copyToCacheDirectory: platform !== 'android', multiple: false });
    const posted = api.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(posted[0]).toMatch(/^\/api\/library\/files\?requestId=[0-9a-f-]{36}$/);
    expect(posted[1]?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('uncertain ordinary upload receipts', () => {
  it.each(['completed', 'receiving', 'processing', 'unknown', 'failed', 'cancelled', 'missing', 'offline'])('reconciles %s before reusing the selected upload', async receipt => {
    native.platform.OS = 'android';
    native.pick.mockResolvedValue({ canceled: false, assets: [{ uri: native.selected, name: 'report.txt', mimeType: 'text/plain', size: native.bytes.length }] });
    const posts: string[] = []; const checks: string[] = [];
    const api = vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') { posts.push(path); throw new Error('Lost upload response'); }
      if (path.startsWith('/api/library/uploads/')) {
        checks.push(path);
        if (receipt === 'offline') throw new Error('Receipt connection unavailable');
        if (receipt === 'missing') throw Object.assign(new Error('Not found'), { status: 404 });
        return { status: receipt, fileId: receipt === 'completed' ? 'saved-original' : null };
      }
      return { items: [], nextOffset: null };
    });
    renderToStaticMarkup(createElement(MaterialsScreen, { api: api as Api, baseURL: 'https://notes.test', getCookie: () => '', onClose() {}, async onOpenNote() {} }));
    native.actions.get('上传文档（20 MB 内）')!();
    await vi.waitFor(() => expect(native.reportError).toHaveBeenCalledOnce());
    native.actions.get('上传文档（20 MB 内）')!();
    await vi.waitFor(() => expect(checks).toHaveLength(1));
    const retryable = ['unknown', 'failed', 'missing'].includes(receipt);
    await vi.waitFor(() => expect(posts).toHaveLength(retryable ? 2 : 1));
    expect(native.pick).toHaveBeenCalledOnce();
    const id = new URL(posts[0], 'https://notes.test').searchParams.get('requestId');
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(checks[0]).toBe(`/api/library/uploads/${id}`);
    if (retryable) expect(posts[1]).toBe(posts[0]);
  });
  it.each(['completed', 'cancelled', 'offline'])('cancels an in-flight upload visibly and retains uncertainty for %s', async finalStatus => {
    native.platform.OS = 'android';
    native.pick.mockResolvedValue({ canceled: false, assets: [{ uri: native.selected, name: 'report.txt', mimeType: 'text/plain', size: native.bytes.length }] });
    let postSignal: AbortSignal | undefined; const posts: string[] = [];
    const api = vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posts.push(path); postSignal = init.signal!;
        return new Promise((_resolve, reject) => postSignal!.addEventListener('abort', () => reject(new Error('Upload wait aborted')), { once: true }));
      }
      if (init?.method === 'DELETE') {
        if (finalStatus === 'offline') throw new Error('Cancellation response lost');
        return { status: finalStatus, fileId: finalStatus === 'completed' ? 'saved-original' : null };
      }
      if (path.startsWith('/api/library/uploads/')) return { status: 'completed', fileId: 'saved-original' };
      return { items: [], nextOffset: null };
    });
    const render = () => { native.stateIndex = 0; native.refIndex = 0; native.actions.clear(); return renderToStaticMarkup(createElement(MaterialsScreen, { api: api as Api, baseURL: 'https://notes.test', getCookie: () => '', onClose() {}, async onOpenNote() {} })); };
    render(); native.actions.get('上传文档（20 MB 内）')!();
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(render()).toContain('本次上传：report.txt');
    native.actions.get('取消本次上传')!();
    await vi.waitFor(() => expect(api.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(true));
    expect(postSignal!.aborted).toBe(true);
    await vi.waitFor(() => expect(render()).toContain(finalStatus === 'completed' ? '取消没有删除已完成原件' : finalStatus === 'cancelled' ? '服务端已取消上传' : '服务端结果仍待核查'));
    if (finalStatus !== 'completed') {
      await vi.waitFor(() => { render(); expect(native.disabledActions.has('放弃本次选择')).toBe(false); });
      expect(native.actions.has('放弃本次选择')).toBe(true);
      if (finalStatus === 'offline') {
        native.actions.get('核查并重试本次上传')!();
        await vi.waitFor(() => expect(render()).toContain('未重复上传'));
        expect(posts).toHaveLength(1);
      } else {
        native.actions.get('放弃本次选择')!();
        const choices = native.alert.mock.calls.at(-1)![2] as { text: string; onPress?(): void }[];
        choices.find(choice => choice.text === '放弃选择')!.onPress!();
        render(); expect(native.actions.has('上传文档（20 MB 内）')).toBe(true);
        expect(native.removedDirectories).not.toHaveBeenCalled();
      }
    }
    expect(native.pick).toHaveBeenCalledOnce();
  });
});

describe('native material exports', () => {
  it.each(['android', 'ios'])('shares the original filename from an isolated directory and cleans up after dismissal on %s', async platform => {
    native.platform.OS = platform;
    const title = '会议记录 #1%.txt';
    native.initialItems = [{ kind: 'file', id: '11111111-1111-4111-8111-111111111111', title, mime: 'text/plain', size: native.bytes.length, folderId: null, revision: 1, updatedAt: '2026-12-11T00:00:00Z', deletedAt: null, excerpt: null, extraction: 'ready', locations: [] }];
    vi.mocked(Sharing.isAvailableAsync).mockResolvedValue(true);
    vi.mocked(expoFetch).mockImplementation(async () => new Response(native.bytes, { headers: { 'content-type': 'text/plain' } }));
    const dismissed = Promise.withResolvers<void>();
    vi.mocked(Sharing.shareAsync).mockImplementation(() => dismissed.promise);
    renderToStaticMarkup(createElement(MaterialsScreen, { api: vi.fn() as Api, baseURL: 'https://notes.test', getCookie: () => 'synthetic-cookie', onClose() {}, async onOpenNote() {} }));
    native.actions.get(`导出原件 ${title}`)!();
    try {
      await vi.waitFor(() => expect(Sharing.shareAsync).toHaveBeenCalledOnce());
      const uri = vi.mocked(Sharing.shareAsync).mock.calls[0][0];
      expect(decodeURIComponent(uri.split('/').at(-1)!)).toBe(title);
      expect(native.directories.size).toBe(1);
      expect(uri).toBe(`${[...native.directories][0]}/${encodeURIComponent(title)}`);
      expect(native.removedDirectories).not.toHaveBeenCalled();
      expect(native.write).toHaveBeenCalledWith(native.bytes);
    } finally { dismissed.resolve(); }
    await vi.waitFor(() => expect(native.removedDirectories).toHaveBeenCalledOnce());
    expect(native.directories.size).toBe(0);
  });

  it.each(['download', 'share', 'unsafe-name', 'backslash-name', 'empty-name', 'dot-name', 'control-name'])('isolates retained files when export rejects %s', async failure => {
    native.platform.OS = 'ios';
    const unsafeTitles = { 'unsafe-name': '../escape.txt', 'backslash-name': '..\\escape.txt', 'empty-name': '', 'dot-name': '..', 'control-name': 'report\n.txt' };
    const unsafe = !['download', 'share'].includes(failure);
    const title = unsafe ? unsafeTitles[failure as keyof typeof unsafeTitles] : 'report.txt';
    native.initialItems = [{ kind: 'file', id: '11111111-1111-4111-8111-111111111111', title, mime: 'text/plain', size: native.bytes.length, folderId: null, revision: 1, updatedAt: '2026-12-11T00:00:00Z', deletedAt: null, excerpt: null, extraction: 'ready', locations: [] }];
    const retainedDirectory = 'file:///app/experience/cache/retained'; native.directories.add(retainedDirectory);
    vi.mocked(Sharing.isAvailableAsync).mockResolvedValue(true);
    vi.mocked(expoFetch).mockImplementation(async () => new Response(native.bytes, { status: failure === 'download' ? 401 : 200 }));
    vi.mocked(Sharing.shareAsync).mockRejectedValue(new Error('Native Sharing failed'));
    renderToStaticMarkup(createElement(MaterialsScreen, { api: vi.fn() as Api, baseURL: 'https://notes.test', getCookie: () => 'synthetic-cookie', onClose() {}, async onOpenNote() {} }));
    native.actions.get(`导出原件 ${title}`)!();
    await vi.waitFor(() => expect(native.reportError).toHaveBeenCalledOnce());
    expect(native.removedDirectories).toHaveBeenCalledTimes(unsafe ? 0 : 1);
    expect([...native.directories]).toEqual([retainedDirectory]);
    if (failure !== 'share') expect(Sharing.shareAsync).not.toHaveBeenCalled();
    if (unsafe) {
      expect(native.reportError.mock.calls[0][0].message).toBe('原件名称不安全，已阻止导出');
      expect(expoFetch).not.toHaveBeenCalled();
    }
  });
});
