import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { Editor } from '@tiptap/react';
import { Check, ChevronRight, Download, FilePlus2, Folder as FolderIcon, FolderPlus, History, ImagePlus, Loader2, LogOut, Menu, MessageSquare, Mic, Monitor, Pencil, Plus, Search, Sparkles, Square, Star, Trash2, Upload, X } from 'lucide-react';
import { documentSchema, documentToText, textToDocument, type Asset, type DocumentNode, type Folder, type Note, type NoteVersion, type Proposal } from '../../../packages/core/src/index';
import { errorMessage, getNote, request } from './api';
import { NoteEditor, type AudioTranscriptionUpdate } from './editor';
import { SelectionEditing } from './selection-editor';
import { captureSelection, persistedAnchors, type SelectionSnapshot, type SelectionProposal } from './selection-editing';
import { Assistant } from './assistant';
import { mediaMimeKind, safeAssetUrl, SaveQueue, type SaveState } from './save-queue';
import { prepareTranscriptionAudio } from './transcription-audio';
import { createAuthClient } from 'better-auth/client';
import { electronProxyClient } from '@better-auth/electron/proxy';
import { DesktopSettings } from './desktop-settings';
import { TriageTool } from './triage';
import { NoteSwitcher } from './note-switcher';
import { LibraryWorkspace } from './library';
import { folderPath, folderTree, folderMoveTargets, noteListParams, noteMatchesView, mergeNotePage } from './file-navigation';
import './styles.css';
import './file-navigation.css';

const desktopAuth = window.location.protocol === 'app:' ? null : createAuthClient({ plugins: [electronProxyClient({ clientID: 'electron', protocol: { scheme: 'ainotes' }, callbackPath: '/auth/callback' })] });
function desktopQuery() {
  const params = new URLSearchParams(window.location.search);
  if (params.get('client_id') !== 'electron' || !/^[A-Za-z0-9_-]{16,128}$/.test(params.get('state') ?? '') || !/^[A-Za-z0-9_-]{43}$/.test(params.get('code_challenge') ?? '')) return '';
  return new URLSearchParams(['client_id', 'state', 'code_challenge'].map((key) => [key, params.get(key)!])).toString();
}
function DesktopReturn() {
  const [error, setError] = useState('');
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    let active = true;
    if (!desktopAuth) return;
    void (async () => {
      if (!desktopAuth.electron.getAuthorizationCode()) await request(`/api/auth/electron/transfer-user?${desktopQuery()}`, { method: 'POST', body: '{}' });
      if (active) timer = desktopAuth.ensureElectronRedirect();
    })().catch(() => { if (active) setError('无法返回桌面应用，请重新发起登录。'); });
    return () => { active = false; if (timer) clearInterval(timer); };
  }, []);
  return <div className="opening"><div className="brand-symbol">澄</div><p>正在返回桌面应用…</p>{error && <p role="alert" className="inline-error">{error}</p>}</div>;
}

type User = { name: string; email: string };
type Draft = { title: string; document: DocumentNode };
type View = 'all' | 'starred' | 'trash' | `folder:${string}`;
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const relativeDate = (value: string) => dateFormat.format(new Date(value));

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [checking, setChecking] = useState(true);
  const [localMode, setLocalMode] = useState(false);
  useEffect(() => { request<{ user: User; mode?: 'local' } | null>('/api/auth/get-session').then((session) => { setUser(session?.user ?? null); setLocalMode(session?.mode === 'local'); }).catch(() => setUser(null)).finally(() => setChecking(false)); }, []);
  if (checking) return <div className="opening"><div className="brand-symbol">澄</div><p>正在打开你的笔记空间…</p></div>;
  if (user && desktopAuth && (desktopQuery() || desktopAuth.electron.getAuthorizationCode())) return <DesktopReturn />;
  if (!user && window.location.protocol === 'app:') return <div className="opening" role="alert"><p>本地空间未能打开。数据仍保存在本机，请重新打开应用。</p><button className="primary-button" onClick={() => window.location.reload()}>重新连接本地空间</button></div>;
  return user ? <Workspace user={user} localMode={localMode} onLogout={() => setUser(null)} /> : <Auth onLogin={setUser} />;
}

function Auth({ onLogin }: { onLogin: (user: User) => void }) {
  const [register, setRegister] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(() => new URLSearchParams(window.location.search).has('error') ? 'GitHub 登录未完成，请确认账号获准访问后重试。' : '');
  const [providers, setProviders] = useState<{ github: boolean; emailPassword: boolean } | null>(null);
  const [configAttempt, setConfigAttempt] = useState(0);
  const [configError, setConfigError] = useState('');
  useEffect(() => {
    const failed = () => { setBusy(false); setError('桌面登录未完成，请重试。'); };
    window.addEventListener('ai-notes:auth-error', failed);
    return () => window.removeEventListener('ai-notes:auth-error', failed);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setConfigError('');
    request<{ github: boolean; emailPassword: boolean }>('/api/auth/providers', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) }).then((value) => {
      if (typeof value.github !== 'boolean' || typeof value.emailPassword !== 'boolean' || value.github === value.emailPassword) throw new Error('登录配置无效，请联系服务维护者。');
      if (!controller.signal.aborted) setProviders(value);
    }).catch(() => { if (!controller.signal.aborted) setConfigError('登录配置暂时不可用，请重试。'); });
    return () => controller.abort();
  }, [configAttempt]);
  async function githubLogin() {
    setBusy(true); setError('');
    try {
      const bridge = (window as Window & { requestAuth?: (options: { provider: 'github' }) => Promise<void> }).requestAuth;
      if (bridge) { await bridge({ provider: 'github' }); setBusy(false); return; }
      if (window.location.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)) throw new Error('GitHub 登录需要同源 HTTPS 站点，请使用安全地址访问。');
      const query = desktopQuery();
      const callbackURL = new URL(query ? `/?${query}` : '/', window.location.origin).href;
      const response = await request<{ url: string }>(`/api/auth/sign-in/social${query ? `?${query}` : ''}`, { method: 'POST', body: JSON.stringify({ provider: 'github', callbackURL, errorCallbackURL: callbackURL }) });
      const target = new URL(response.url);
      if (target.origin !== 'https://github.com' || target.pathname !== '/login/oauth/authorize' || target.username || target.password) throw new Error('登录跳转地址不安全，请检查服务端配置。');
      window.location.assign(target.href);
    } catch (reason) { setError(errorMessage(reason)); setBusy(false); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true); setError('');
    try {
      const body = { email: String(data.get('email')), password: String(data.get('password')), ...(register ? { name: String(data.get('name')) } : {}) };
      await request(`/api/auth/${register ? 'sign-up' : 'sign-in'}/email`, { method: 'POST', body: JSON.stringify(body) });
      const session = await request<{ user: User } | null>('/api/auth/get-session');
      if (!session?.user) throw new Error('登录会话未建立，请检查服务端配置后重试。');
      onLogin(session.user);
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  return <main className="auth-page">
    <section className="auth-story"><div className="wordmark"><span className="brand-symbol">澄</span><span>澄记</span></div><div><h1>想法有处安放，<br />记录可以生长。</h1><p>一份旅行计划，一次会议的细节。<br />把文字、图片和声音放在一起，<br />让 AI 帮你把想法整理成自己的笔记。</p></div><p className="private-note">个人空间 · 你的内容只属于你</p></section>
    <section className="auth-form-wrap"><form className="auth-form" onSubmit={(event) => void submit(event)}>
      <h2>{register ? '创建你的笔记空间' : '回到你的笔记'}</h2>
      <p className="muted">{providers?.github ? '使用获准的 GitHub 账号进入私人空间，无需授予仓库权限。' : register ? '创建个人账号，开始保存第一份记录。' : '登录后继续上次的想法。'}</p>
      {configError ? <><p className="inline-error" role="alert">{configError}</p><button type="button" className="text-button" onClick={() => setConfigAttempt((value) => value + 1)}>重试登录配置</button></> : !providers ? <p className="muted">正在加载登录方式…</p> : null}
      {error && <p className="inline-error" role="alert">{error}</p>}
      {providers?.github && <button type="button" className="primary-button auth-submit" disabled={busy} onClick={() => void githubLogin()}>{busy && <Loader2 className="spin" size={16} />}使用 GitHub 登录</button>}
      {providers?.emailPassword && <>
        {register && <label>称呼<input name="name" autoComplete="name" maxLength={80} placeholder="你的称呼" required /></label>}
        <label>邮箱<input name="email" type="email" autoComplete="email" placeholder="you@example.com" required /></label>
        <label>密码<input name="password" type="password" minLength={10} maxLength={128} autoComplete={register ? 'new-password' : 'current-password'} placeholder="至少 10 位字符" required /></label>
        <button className="primary-button auth-submit" disabled={busy}>{busy && <Loader2 className="spin" size={16} />}{register ? '创建空间' : '登录'}</button>
        <button type="button" className="text-button" disabled={busy} onClick={() => { setRegister(!register); setError(''); }}>{register ? '已有账号，前往登录' : '第一次来？创建个人账号'}</button>
      </>}
    </form></section>
  </main>;
}

function Workspace({ user, localMode, onLogout }: { user: User; localMode: boolean; onLogout: () => void }) {
  const [modelSettings, setModelSettings] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [notes, setNotes] = useState<Note[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [view, setView] = useState<View>('all');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<'updated' | 'title'>('updated');
  const [nextOffset, setNextOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchFolder, setBatchFolder] = useState('');
  const [batchResult, setBatchResult] = useState('');
  const [editingFolder, setEditingFolder] = useState<Folder | null>(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState<string | null>(null);
  const [active, setActive] = useState<Note | null>(null);
  const [title, setTitle] = useState('');
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [saveError, setSaveError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(true);
  const [sidebarScope, setSidebarScope] = useState<'notes' | 'agent'>('notes');
  const [conversationHistorySlot, setConversationHistorySlot] = useState<HTMLDivElement | null>(null);
  const [folderForm, setFolderForm] = useState(false);
  const [versions, setVersions] = useState<NoteVersion[] | null>(null);
  const [selectionSnapshot, setSelectionSnapshot] = useState<SelectionSnapshot | null>(null);
  const [editorEpoch, setEditorEpoch] = useState(0);
  const [noteRefreshEpoch, setNoteRefreshEpoch] = useState(0);
  const [recordingMode, setRecordingMode] = useState<'attachment' | 'dictation' | null>(null);
  const [recordingSource, setRecordingSource] = useState<'microphone' | 'tab'>('microphone');
  const recording = recordingMode !== null;
  const [recorded, setRecorded] = useState<File | null>(null);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [transcribing, setTranscribing] = useState(false);
  const editorRef = useRef<Editor | null>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const selectingNote = useRef(false);
  const activeIdRef = useRef<string | null>(null);
  const draftRef = useRef<Draft>({ title: '', document: textToDocument('') });
  const queueRef = useRef<SaveQueue<Draft, Note> | null>(null);
  const dirtyRef = useRef(false);
  const editorOperations = useRef(false);
  editorOperations.current = busy || recording || Boolean(recorded);
  const pendingNoteRefreshes = useRef(new Set<string>());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const audioInput = useRef<HTMLInputElement>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const onEditorReady = useCallback((editor: Editor | null) => { editorRef.current = editor; }, []);
  const listFilters = useRef({ view, query, sort });
  listFilters.current = { view, query, sort };
  const listRequest = useRef(0);
  const activeViewTitle = view === 'all' ? '全部笔记' : view === 'starred' ? '我的收藏' : view === 'trash' ? '回收站' : folders.find((folder) => `folder:${folder.id}` === view)?.name ?? '文件夹';
  const folderEntries = folderTree(folders);
  const currentFolder = view.startsWith('folder:') ? view.slice(7) : null;
  const breadcrumbs = currentFolder ? folderPath(folders, currentFolder) : [];

  const refreshNotes = useCallback(async (signal?: AbortSignal, offset = 0) => {
    const matchesFilters = () => { const current = listFilters.current; return current.view === view && current.query === query && current.sort === sort; };
    if (!matchesFilters()) return;
    const requestId = ++listRequest.current;
    const data = await request<Note[]>(`/api/notes?${noteListParams(view, query, sort, offset)}`, { signal });
    if (requestId !== listRequest.current || signal?.aborted || !matchesFilters()) return;
    setNotes(current => offset ? mergeNotePage(current, data) : data.map(note => {
      const newer = current.find(entry => entry.id === note.id && entry.revision > note.revision);
      return newer ?? note;
    }).filter(note => noteMatchesView(note, view, query)));
    setNextOffset(offset + data.length);
    if (!offset) setSelected(current => new Set([...current].filter(id => data.some(note => note.id === id))));
    setHasMore(data.length === 50);
  }, [query, view, sort]);
  useEffect(() => {
    const abort = new AbortController(); setLoading(true); setLoadingMore(false); setNotes([]); setSelected(new Set()); setBatchResult('');
    const timer = setTimeout(() => { refreshNotes(abort.signal).catch((reason: unknown) => { if (!abort.signal.aborted) setError(errorMessage(reason)); }).finally(() => { if (!abort.signal.aborted) setLoading(false); }); }, query ? 200 : 0);
    return () => { clearTimeout(timer); abort.abort(); ++listRequest.current; };
  }, [refreshNotes]);
  async function loadMore() {
    if (loading || loadingMore || busy) return;
    setLoadingMore(true);
    try { await refreshNotes(undefined, nextOffset); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setLoadingMore(false); }
  }
  useEffect(() => { request<Folder[]>('/api/folders').then(setFolders).catch((reason: unknown) => setError(errorMessage(reason))); }, []);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (dirtyRef.current || queueRef.current?.busy || recording || recorded || busy) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [recording, recorded, busy]);
  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(() => setRecordingSeconds((seconds) => seconds + 1), 1000);
    const limit = setTimeout(() => { if (recorderRef.current?.state === 'recording') { recorderRef.current.stop(); setError(recordingMode === 'dictation' ? '语音输入已达到 30 分钟上限，已结束并尝试转写。' : '录音已达到 30 分钟上限，请先保存这段录音。'); } }, 30 * 60 * 1000);
    return () => { clearInterval(timer); clearTimeout(limit); };
  }, [recording, recordingMode]);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); if (recorderRef.current?.state === 'recording') recorderRef.current.stop(); streamRef.current?.getTracks().forEach((track) => track.stop()); }, []);

  const upsert = useCallback((note: Note) => {
    setNotes((current) => {
      if (current.some(item => item.id === note.id && item.revision > note.revision)) return current;
      const filters = listFilters.current;
      const retained = current.filter(item => item.id !== note.id);
      if (noteMatchesView(note, filters.view, filters.query)) retained.push(note);
      return retained.sort((a, b) => filters.sort === 'title' ? a.title.localeCompare(b.title) || b.id.localeCompare(a.id) : b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
    });
  }, []);
  const openSnapshot = useCallback((note: Note) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    activeIdRef.current = note.id; draftRef.current = { title: note.title, document: note.document }; dirtyRef.current = false;
    setActive(note); setSelectionSnapshot(null); setTitle(note.title); setVersions(null); setDeleteConfirmation(null); setSaveError(''); setSaveState('saved'); setEditorEpoch((key) => key + 1); setSidebarOpen(false);
    queueRef.current = new SaveQueue<Draft, Note>(note, (draft, revision) => request<Note>(`/api/notes/${note.id}`, { method: 'PATCH', body: JSON.stringify({ ...draft, baseRevision: revision }) }), (saved) => {
      upsert(saved);
      if (activeIdRef.current === saved.id) setActive(saved);
    }, (state, reason) => {
      if (activeIdRef.current !== note.id) return;
      setSaveState(state === 'saved' && dirtyRef.current ? 'saving' : state);
      if (reason) setSaveError(errorMessage(reason));
      else if (state === 'saved') setSaveError('');
      if (state !== 'saving' && pendingNoteRefreshes.current.has(note.id)) queueMicrotask(() => setNoteRefreshEpoch(epoch => epoch + 1));
    });
  }, [upsert]);
  const onNoteChange = useCallback(async (noteId: string) => {
    pendingNoteRefreshes.current.add(noteId);
    const note = await request<Note>(`/api/notes/${noteId}`);
    upsert(note);
    if (activeIdRef.current !== noteId) { pendingNoteRefreshes.current.delete(noteId); return; }
    const queue = queueRef.current;
    if (!queue || note.revision <= queue.latest.revision) { pendingNoteRefreshes.current.delete(noteId); return; }
    if (dirtyRef.current || queue.busy || queue.pendingDraft !== undefined) {
      if (!queue.busy || dirtyRef.current || queue.pendingDraft !== undefined) pendingNoteRefreshes.current.delete(noteId);
      if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
      setSaveError('AI 已更新笔记，你的未保存草稿仍保留在编辑器中。请先另存为新笔记，再打开原笔记查看追加结果，避免覆盖任何内容。');
      setSaveState('error');
      return;
    }
    if (editorOperations.current) return;
    pendingNoteRefreshes.current.delete(noteId);
    openSnapshot(note);
  }, [openSnapshot, upsert]);
  useEffect(() => {
    if (busy || recording || recorded) return;
    for (const id of pendingNoteRefreshes.current) void onNoteChange(id).catch((reason: unknown) => setError(errorMessage(reason)));
  }, [busy, recording, recorded, onNoteChange, noteRefreshEpoch]);
  function enqueue() {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    if (!dirtyRef.current || !queueRef.current) return;
    dirtyRef.current = false;
    queueRef.current.push(structuredClone({ ...draftRef.current, title: draftRef.current.title.trim() || '未命名笔记' }));
  }
  function changed(patch: Partial<Draft>) {
    draftRef.current = { ...draftRef.current, ...patch }; dirtyRef.current = true; setSaveState('saving');
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(enqueue, 550);
  }
  async function flush() {
    enqueue();
    const note = await queueRef.current?.flush();
    return note ?? active;
  }
  async function startSelectionEdit() {
    try {
      ensureNoMedia();
      const editor = editorRef.current;
      if (!editor || !active) return;
      const anchors = captureSelection(editor.state.doc, editor.state.selection.from, editor.state.selection.to);
      if (!anchors.length || anchors.length > 20) throw new Error('请选择 1–20 个内容块后再进行局部编辑。');
      setBusy(true);
      const saved = await flush();
      if (saved && saved.id === activeIdRef.current) {
        setSelectionSnapshot({ noteId: saved.id, baseRevision: saved.revision, anchors: persistedAnchors(saved.document, anchors) });
      }
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function generateSelection(snapshot: SelectionSnapshot, instruction: string) {
    ensureNoMedia(); setBusy(true);
    try {
      const saved = await flush();
      if (!saved || saved.id !== snapshot.noteId || saved.revision !== snapshot.baseRevision) throw new Error('笔记已变化，请关闭局部编辑并重新选择；未应用任何候选修改。');
      return await request<SelectionProposal>(`/api/notes/${snapshot.noteId}/selection-proposals`, { method: 'POST', body: JSON.stringify({ baseRevision: snapshot.baseRevision, anchors: snapshot.anchors, instruction }) });
    } finally { setBusy(false); }
  }
  async function acceptSelection(snapshot: SelectionSnapshot, proposal: SelectionProposal) {
    ensureNoMedia(); setBusy(true);
    try {
      const current = await flush();
      if (!current || current.id !== snapshot.noteId || current.revision !== snapshot.baseRevision) throw new Error('笔记已变化，请关闭局部编辑并重新选择；未应用任何候选修改。');
      const saved = await request<Note>(`/api/notes/${snapshot.noteId}/selection-proposals/${proposal.id}/accept`, { method: 'POST', body: '{}' });
      upsert(saved); openSnapshot(saved); setSelectionSnapshot(null);
    } finally { setBusy(false); }
  }
  function ensureNoMedia() {
    if (recording || recorded) throw new Error('请先停止录音并保存，或明确放弃当前录音后再切换笔记。');
    if (busy) throw new Error('当前操作尚未完成，请稍候。');
  }
  async function selectNote(note: Pick<Note, 'id' | 'deletedAt'>): Promise<boolean> {
    if (busy || selectingNote.current) return false;
    selectingNote.current = true;
    try { ensureNoMedia(); setBusy(true); await flush(); openSnapshot(await getNote(note)); return true; }
    catch (reason) { setError(errorMessage(reason)); return false; } finally { selectingNote.current = false; setBusy(false); }
  }
  async function createNote(template?: 'travel' | 'meeting') {
    if (busy) return;
    try {
      ensureNoMedia(); setBusy(true); await flush();
      const initial = template === 'travel' ? { title: '新的旅行计划', text: '目的地与日期\n\n想去的地方\n\n每日安排\n\n交通与住宿\n\n待准备的事情' } : template === 'meeting' ? { title: '新的会议记录', text: '会议主题与日期\n\n讨论要点\n\n结论\n\n行动项\n\n补充材料' } : { title: '未命名笔记', text: '' };
      const note = await request<Note>('/api/notes', { method: 'POST', body: JSON.stringify({ title: initial.title, document: textToDocument(initial.text), folderId: view.startsWith('folder:') ? view.slice(7) : null }) });
      if (view === 'trash' || view === 'starred') setView('all');
      upsert(note); openSnapshot(note);
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function changeView(next: View) {
    if (busy) return;
    try { ensureNoMedia(); setBusy(true); await flush(); setView(next); setSidebarOpen(false); } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function mutateNote(change: Partial<Pick<Note, 'starred' | 'folderId'>>) {
    if (!active || busy) return;
    try { ensureNoMedia(); setBusy(true); const saved = await flush(); if (!saved) return; const result = await request<Note>(`/api/notes/${saved.id}`, { method: 'PATCH', body: JSON.stringify({ ...change, baseRevision: saved.revision }) }); upsert(result); openSnapshot(result); await refreshNotes(); } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function trashNote() {
    if (!active || busy) return;
    try { ensureNoMedia(); setBusy(true); await flush(); const id = active.id; await request(`/api/notes/${id}`, { method: 'DELETE' }); setNotes((items) => items.filter((item) => item.id !== id)); setActive(null); activeIdRef.current = null; queueRef.current = null; await refreshNotes(); } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function restoreNote(note: Note) {
    if (busy) return;
    try { ensureNoMedia(); setBusy(true); await flush(); await request(`/api/notes/${note.id}/restore`, { method: 'POST' }); if (active?.id === note.id) { setActive(null); activeIdRef.current = null; queueRef.current = null; } await refreshNotes(); } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function createFolder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = event.currentTarget; const name = String(new FormData(form).get('folder')).trim(); if (!name || busy) return;
    try {
      ensureNoMedia(); setBusy(true); await flush();
      const folder = await request<Folder>('/api/folders', { method: 'POST', body: JSON.stringify({ name, parentId: currentFolder }) });
      setFolders(items => [...items, folder]); setFolderForm(false); form.reset();
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function updateFolder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!editingFolder || busy) return;
    const data = new FormData(event.currentTarget);
    try {
      ensureNoMedia(); setBusy(true); await flush();
      const folder = await request<Folder>(`/api/folders/${editingFolder.id}`, { method: 'PATCH', body: JSON.stringify({ name: String(data.get('name')).trim(), parentId: String(data.get('parentId')) || null }) });
      setFolders(items => items.map(item => item.id === folder.id ? folder : item)); setEditingFolder(null);
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function organizeSelection(action: 'move' | 'trash' | 'restore') {
    if (busy || !selected.size) return;
    try {
      ensureNoMedia(); setBusy(true); setBatchResult('');
      const saved = await flush();
      const items = notes.filter(note => selected.has(note.id)).map(note => ({ id: note.id, baseRevision: saved?.id === note.id ? saved.revision : note.revision }));
      const result = await request<{ items: { id: string; status: 'succeeded' | 'failed'; note?: Note; error?: string }[] }>('/api/notes/batch', { method: 'POST', body: JSON.stringify({ action, items, ...(action === 'move' ? { folderId: batchFolder || null } : {}) }) });
      const succeeded = new Set(result.items.filter(item => item.status === 'succeeded').map(item => item.id));
      const failed = result.items.filter(item => item.status === 'failed');
      setSelected(current => new Set([...current].filter(id => !succeeded.has(id))));
      const activeOutcome = result.items.find(item => item.id === activeIdRef.current && item.status === 'succeeded');
      if (activeOutcome?.note && !activeOutcome.note.deletedAt) openSnapshot(activeOutcome.note);
      else if (activeOutcome) { setActive(null); activeIdRef.current = null; queueRef.current = null; }
      setBatchResult(`成功 ${succeeded.size} 项${failed.length ? `，失败 ${failed.length} 项：${failed.map(item => `${notes.find(note => note.id === item.id)?.title ?? item.id}（${item.error ?? '操作未完成'}）`).join('；')}` : ''}`);
      await refreshNotes();
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function permanentlyDelete(note: Note) {
    if (busy || deleteConfirmation !== note.id) return;
    try {
      ensureNoMedia(); setBusy(true); const saved = await flush();
      await request(`/api/notes/${note.id}/permanent`, { method: 'DELETE', body: JSON.stringify({ baseRevision: saved?.id === note.id ? saved.revision : note.revision }) });
      setActive(null); activeIdRef.current = null; queueRef.current = null; setDeleteConfirmation(null);
      setSelected(current => new Set([...current].filter(id => id !== note.id)));
      await refreshNotes();
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function deleteFolder(folder: Folder) {
    if (busy) return;
    try { ensureNoMedia(); setBusy(true); await flush(); await request(`/api/folders/${folder.id}`, { method: 'DELETE' }); setFolders((items) => items.filter((item) => item.id !== folder.id)); if (view === `folder:${folder.id}`) setView('all'); } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function attach(file: File) {
    if (busy) return;
    const kind = mediaMimeKind(file.type);
    if (!kind) { setError('暂不支持这种文件类型，请选择 PNG、JPEG、WebP、GIF 图片或音频文件。'); return; }
    const editor = editorRef.current;
    if (!active || !editor) return;
    const noteId = active.id; setBusy(true);
    try {
      const form = new FormData(); form.append('file', file);
      const asset = await request<Asset>('/api/assets', { method: 'POST', body: form });
      if (!safeAssetUrl(asset.url)) throw new Error('服务端返回了不受支持的附件地址，未插入笔记。');
      if (activeIdRef.current !== noteId) throw new Error('笔记已经切换，请回到原笔记后重新插入附件。');
      editor.chain().focus().insertContentAt(editor.state.selection.to, kind === 'image' ? { type: 'image', attrs: { src: asset.url, alt: file.name, title: file.name } } : { type: 'audio', attrs: { src: asset.url, title: file.name } }).run();
      await flush(); setRecorded(null);
      if (kind === 'audio') {
        setTranscribing(true);
        try {
          const prepared = await prepareTranscriptionAudio(file);
          const form = new FormData(); form.append('file', prepared);
          const transcription = await request<{ text: string; model: string }>(`/api/assets/${asset.id}/transcription`, { method: 'POST', body: form });
          const text = transcription.text.trim();
          if (!text) { setError('未识别到语音内容，录音已保留。'); return; }
          if (activeIdRef.current !== noteId) throw new Error('笔记已经切换，转写结果未插入。');
          let position = -1;
          editor.state.doc.descendants((node, pos) => { if (position < 0 && node.type.name === 'audio' && node.attrs.src === asset.url) position = pos; });
          if (position < 0) throw new Error('未找到刚插入的录音，转写结果未保存。');
          const nodeSize = editor.state.doc.nodeAt(position)?.nodeSize ?? 1;
          editor.chain().insertContentAt(position + nodeSize, { type: 'paragraph', content: [{ type: 'text', text: `转写：${text}` }] }).run();
          await flush();
        } catch (reason) {
          setError(`录音已保存，但自动转写失败：${errorMessage(reason)}`);
        } finally {
          setTranscribing(false);
        }
      }
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function transcribeAudioNode(src: string, position: number | null, update: AudioTranscriptionUpdate) {
    if (busy || recording || recorded || !active || active.deletedAt) { update({ busy: false }); return; }
    if (!safeAssetUrl(src)) { update({ busy: false, status: '录音地址不可用' }); return; }
    const editor = editorRef.current;
    if (!editor) { update({ busy: false, status: '转写失败' }); return; }
    const noteId = active.id;
    setBusy(true); setTranscribing(true); setError('');
    update({ busy: true, status: '正在转写…' });
    try {
      const response = await fetch(src, { credentials: 'same-origin' });
      if (!response.ok) throw new Error(`读取录音失败（${response.status}），请稍后重试。`);
      const prepared = await prepareTranscriptionAudio(await response.blob());
      const form = new FormData(); form.append('file', prepared);
      const transcription = await request<{ text: string; model: string }>(`/api/assets/${src.slice('/api/assets/'.length)}/transcription`, { method: 'POST', body: form });
      const text = transcription.text.trim();
      if (!text) {
        update({ busy: false, status: '未识别到语音内容' });
        setError('未识别到语音内容，原有内容未修改。');
        return;
      }
      if (activeIdRef.current !== noteId) throw new Error('笔记已经切换，转写结果未保存。');
      const doc = editor.state.doc;
      let targetPosition: number | null = null;
      if (position !== null && position >= 0) {
        const candidate = doc.nodeAt(position);
        if (candidate?.type.name === 'audio' && candidate.attrs.src === src) targetPosition = position;
      }
      if (targetPosition === null) {
        let offset = 0;
        for (let index = 0; index < doc.childCount; index++) {
          const child = doc.child(index);
          if (child.type.name === 'audio' && child.attrs.src === src) { targetPosition = offset; break; }
          offset += child.nodeSize;
        }
      }
      if (targetPosition === null) throw new Error('未找到对应录音，转写结果未保存。');
      const node = doc.nodeAt(targetPosition);
      if (!node || node.type.name !== 'audio') throw new Error('录音位置已变化，转写结果未保存。');
      const nextPosition = targetPosition + node.nodeSize;
      const nextNode = doc.nodeAt(nextPosition);
      const hasTranscript = nextNode?.type.name === 'paragraph' && nextNode.textContent.startsWith('转写：');
      const paragraph = { type: 'paragraph', content: [{ type: 'text', text: `转写：${text}` }] };
      if (hasTranscript && nextNode) editor.chain().insertContentAt({ from: nextPosition, to: nextPosition + nextNode.nodeSize }, paragraph).run();
      else editor.chain().insertContentAt(nextPosition, paragraph).run();
      await flush();
      update({ busy: false, status: hasTranscript ? '已更新转写' : '已转写' });
    } catch (reason) {
      update({ busy: false, status: '转写失败' });
      setError(`录音转写失败：${errorMessage(reason)}`);
    } finally { setTranscribing(false); setBusy(false); }
  }
  async function transcribeDictation(file: File) {
    const editor = editorRef.current;
    const noteId = activeIdRef.current;
    if (!editor || !noteId) { setRecorded(file); setError('当前没有打开的笔记，语音输入录音尚未保存。'); return; }
    setBusy(true); setTranscribing(true);
    try {
      const prepared = await prepareTranscriptionAudio(file);
      const form = new FormData(); form.append('file', prepared);
      const transcription = await request<{ text: string; model: string }>('/api/transcription', { method: 'POST', body: form });
      const text = transcription.text.trim();
      if (!text) { setError('未识别到语音内容，未插入文字。'); return; }
      if (activeIdRef.current !== noteId) { setError('笔记已经切换，语音输入结果未插入。'); return; }
      editor.chain().focus().insertContent(text).run();
      await flush();
    } catch (reason) {
      setRecorded(file);
      setError(`语音输入失败：${errorMessage(reason)} 录音尚未保存，可点击“保存到笔记”保留录音。`);
    } finally { setTranscribing(false); setBusy(false); }
  }
  async function startRecording(mode: 'attachment' | 'dictation' = 'attachment', source: 'microphone' | 'tab' = 'microphone') {
    if (busy || recording || recorded || !active) return;
    setBusy(true);
    try {
      let capture: MediaStream;
      if (source === 'tab') {
        if (!navigator.mediaDevices?.getDisplayMedia || typeof MediaRecorder === 'undefined') throw new Error(localMode ? '当前环境不支持录制屏幕或系统声音，仍可上传已有录音文件。' : '当前环境不支持录制标签页声音，仍可上传已有录音文件。');
        capture = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        if (!capture.getAudioTracks().length) {
          capture.getTracks().forEach((track) => track.stop());
          throw new Error(localMode ? '未获得系统声音。请选择屏幕或窗口并允许共享音频（Windows 支持系统声音回环；macOS 需要系统共享选择器支持的版本）。' : '未获得标签页音频。请在共享弹窗中选择“此浏览器标签页”，并勾选共享标签页音频。');
        }
      } else {
        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') throw new Error('当前环境不支持麦克风录制，仍可上传已有录音文件。');
        capture = await navigator.mediaDevices.getUserMedia({ audio: true });
      }
      streamRef.current = capture;
      const audioStream = source === 'tab' ? new MediaStream(capture.getAudioTracks()) : capture;
      const mime = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find((candidate) => MediaRecorder.isTypeSupported(candidate));
      const recorder = new MediaRecorder(audioStream, mime ? { mimeType: mime } : undefined);
      const chunks: BlobPart[] = [];
      recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
      recorder.onstop = () => {
        capture.getTracks().forEach((track) => track.stop()); streamRef.current = null; recorderRef.current = null; setRecordingMode(null);
        const type = recorder.mimeType.split(';')[0] || 'audio/webm';
        const extension = type === 'audio/mp4' ? 'm4a' : type === 'audio/ogg' ? 'ogg' : 'webm';
        if (!chunks.length) {
          if (mode === 'dictation') setError('没有采集到语音内容，未插入文字。');
          return;
        }
        const file = new File(chunks, `${mode === 'dictation' ? '语音输入' : '录音'}-${new Date().toISOString().replaceAll(':', '-')}.${extension}`, { type });
        if (mode === 'dictation') void transcribeDictation(file);
        else setRecorded(file);
      };
      recorder.onerror = () => { setError(mode === 'dictation' ? '语音输入被中断，未插入文字。' : '录音被中断，已采集片段会保留为待保存录音。'); if (recorder.state !== 'inactive') recorder.stop(); };
      recorderRef.current = recorder; setRecordingSeconds(0); setRecordingSource(source); setRecordingMode(mode); recorder.start(1000);
    } catch (reason) {
      streamRef.current?.getTracks().forEach((track) => track.stop()); streamRef.current = null;
      const message = source === 'tab'
        ? localMode
          ? '未授予屏幕或系统音频共享权限。请在系统弹窗中选择来源并允许共享音频；也可以直接上传录音文件。'
          : '未授予标签页或屏幕音频共享权限。请在弹窗中选择“此浏览器标签页”，并勾选共享标签页音频；也可以直接上传录音文件。'
        : '未取得麦克风权限。可以在系统设置中允许，或直接上传录音文件。';
      setError(reason instanceof DOMException && reason.name === 'NotAllowedError' ? message : errorMessage(reason));
    } finally { setBusy(false); }
  }
  async function acceptProposal(proposal: Proposal) {
    if (!active || busy || active.id !== proposal.noteId) throw new Error('请先打开参考笔记，再确认修改。');
    try {
      ensureNoMedia(); setBusy(true);
      const current = await flush();
      if (!current || current.revision !== proposal.baseRevision) throw new Error('当前笔记已有新内容，请基于最新版本重新生成建议。');
      const note = await request<Note>(`/api/proposals/${proposal.id}/accept`, { method: 'POST', body: JSON.stringify({ baseRevision: current.revision }) });
      upsert(note); openSnapshot(note);
    } finally { setBusy(false); }
  }
  async function saveReply(conversationId: string, messageId: string) {
    ensureNoMedia(); setBusy(true);
    try {
      await flush();
      const note = await request<Note>(`/api/conversations/${conversationId}/messages/${messageId}/note`, { method: 'POST' });
      setView('all'); upsert(note); openSnapshot(note);
    } finally { setBusy(false); }
  }
  async function showVersions() {
    if (!active || busy) return;
    try { ensureNoMedia(); setBusy(true); await flush(); setVersions(await request<NoteVersion[]>(`/api/notes/${active.id}/versions`)); } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function restoreVersion(version: NoteVersion) {
    if (!active || busy) return;
    setBusy(true);
    try { const saved = await flush(); if (!saved) return; const note = await request<Note>(`/api/notes/${saved.id}/versions/${version.revision}/restore`, { method: 'POST', body: JSON.stringify({ baseRevision: saved.revision }) }); upsert(note); openSnapshot(note); } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function saveCopy() {
    if (!active || busy) return;
    setBusy(true);
    try { const draft = draftRef.current; const note = await request<Note>('/api/notes', { method: 'POST', body: JSON.stringify({ title: `${draft.title.trim() || '未命名笔记'}（草稿副本）`.slice(0, 160), document: draft.document }) }); upsert(note); openSnapshot(note); setError('草稿已另存为新笔记，原笔记未被覆盖。'); } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function exportNote() {
    try {
      const note = await flush(); if (!note) return;
      const blob = new Blob([JSON.stringify({ title: note.title, document: note.document }, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = `${note.title.replace(/[<>:"/\\|?*]/g, '-')}.json`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (reason) { setError(errorMessage(reason)); }
  }
  async function importNote(file: File) {
    if (busy) return;
    try {
      ensureNoMedia(); setBusy(true); await flush();
      if (file.size > 2 * 1024 * 1024) throw new Error('笔记 JSON 不能超过 2 MB。');
      const data = JSON.parse(await file.text()) as { title?: unknown; document?: unknown };
      if (typeof data.title !== 'string' || !data.title.trim() || data.title.length > 160) throw new Error('文件中缺少有效的笔记标题。');
      const document = documentSchema.parse(data.document);
      const note = await request<Note>('/api/notes', { method: 'POST', body: JSON.stringify({ title: data.title, document }) }); setView('all'); upsert(note); openSnapshot(note);
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function openLibrary() {
    if (busy) return;
    try { ensureNoMedia(); setBusy(true); await flush(); setLibraryOpen(true); }
    catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  function closeLibrary() {
    setLibraryOpen(false);
    void Promise.all([request<Folder[]>('/api/folders').then(setFolders), refreshNotes()]).catch(reason => setError(errorMessage(reason)));
  }
  async function logout() {
    if (busy) return;
    try { ensureNoMedia(); setBusy(true); await flush(); await request('/api/auth/sign-out', { method: 'POST' }); onLogout(); } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  const filtered = notes.filter(note => noteMatchesView(note, view, query));
  const blocked = busy || Boolean(active?.deletedAt);

  return <div className={`workspace ${sidebarOpen ? 'show-sidebar' : ''} ${assistantOpen ? 'show-assistant' : ''}`}>
    {localMode && modelSettings && <DesktopSettings onClose={() => setModelSettings(false)} />}
    {libraryOpen && <LibraryWorkspace folders={folders} onClose={closeLibrary} onOpenNote={id => { closeLibrary(); void selectNote({ id, deletedAt: null }); }} />}
    <aside className="sidebar" aria-label="笔记导航">
      <div className="workspace-brand"><div className="wordmark"><span className="brand-symbol">澄</span><span>澄记</span></div><span className="personal-badge">个人空间</span><button className="icon-button mobile-close" aria-label="关闭导航" onClick={() => setSidebarOpen(false)}><X size={18} /></button></div>
      <div className="sidebar-scope" role="tablist" aria-label="侧栏视图">
        <button id="sidebar-tab-notes" type="button" role="tab" aria-selected={sidebarScope === 'notes'} aria-controls="sidebar-notes-panel" tabIndex={sidebarScope === 'notes' ? 0 : -1} onClick={() => setSidebarScope('notes')}><FilePlus2 size={15} /><span>笔记</span></button>
        <button id="sidebar-tab-agent" type="button" role="tab" aria-selected={sidebarScope === 'agent'} aria-controls="sidebar-agent-panel" tabIndex={sidebarScope === 'agent' ? 0 : -1} onClick={() => { setSidebarScope('agent'); setSidebarOpen(true); }}><MessageSquare size={15} /><span>AI 对话</span></button>
      </div>
      {sidebarScope === 'notes' ? <div id="sidebar-notes-panel" role="tabpanel" aria-labelledby="sidebar-tab-notes" className="sidebar-notes-panel">
      <button className="new-note-button" disabled={busy || recording || Boolean(recorded)} onClick={() => void createNote()}><Plus size={18} />新建笔记</button>
      <div className="search-box"><Search size={16} /><input aria-label="搜索笔记" placeholder="搜索笔记内容" value={query} onChange={(event) => setQuery(event.target.value)} /></div>
      <nav className="main-nav" aria-label="笔记分类">{([{ key: 'all', label: '全部笔记', icon: FilePlus2 }, { key: 'starred', label: '我的收藏', icon: Star }, { key: 'trash', label: '回收站', icon: Trash2 }] as const).map(({ key, label, icon: Icon }) => <button key={key} className={view === key ? 'nav-item selected' : 'nav-item'} disabled={busy} onClick={() => void changeView(key)}><Icon size={17} /><span>{label}</span></button>)}</nav>
      <button className="text-button library-entry" disabled={busy || recording || Boolean(recorded)} onClick={() => void openLibrary()}>资料库</button>
      <TriageTool />
      <div className="section-caption"><span>文件夹</span><button className="icon-button" aria-label="新建文件夹" title={currentFolder ? '在当前文件夹内新建' : '新建文件夹'} disabled={busy} onClick={() => setFolderForm(!folderForm)}><FolderPlus size={16} /></button></div>
      {folderForm && <form className="folder-form" onSubmit={(event) => void createFolder(event)}><input name="folder" aria-label="文件夹名称" placeholder={currentFolder ? '子文件夹名称' : '文件夹名称'} maxLength={120} autoFocus required /><button className="icon-button" aria-label="创建文件夹" disabled={busy}><Check size={15} /></button></form>}
      <div className="folder-list">{folderEntries.map(({ folder, depth }) => <div className="folder-row" key={folder.id} style={{ paddingInlineStart: Math.min(depth, 12) * 12 }}><button className={view === `folder:${folder.id}` ? 'nav-item selected' : 'nav-item'} disabled={busy} onClick={() => void changeView(`folder:${folder.id}`)}><FolderIcon size={16} /><span>{folder.name}</span></button><button className="icon-button folder-edit" aria-label={`整理文件夹 ${folder.name}`} title="改名或移动文件夹" disabled={busy} onClick={() => setEditingFolder(folder)}><Pencil size={13} /></button><button className="icon-button folder-delete" aria-label={`删除空文件夹 ${folder.name}`} title="删除空文件夹" disabled={busy} onClick={() => void deleteFolder(folder)}><X size={13} /></button></div>)}{!folders.length && <p className="sidebar-hint">按旅行、会议或想法分组。</p>}</div>
      {editingFolder && <form className="folder-editor" key={editingFolder.id} aria-label="整理文件夹" onSubmit={event => void updateFolder(event)}><label>文件夹名称<input name="name" aria-label="新的文件夹名称" defaultValue={editingFolder.name} maxLength={120} required /></label><label>上级文件夹<select name="parentId" aria-label="文件夹上级" defaultValue={editingFolder.parentId ?? ''}><option value="">根目录</option>{folderMoveTargets(folders, editingFolder.id).map(({ folder }) => <option key={folder.id} value={folder.id}>{folderPath(folders, folder.id).map(item => item.name).join(' / ')}</option>)}</select></label><div><button className="secondary-button" disabled={busy}>保存文件夹</button><button type="button" className="text-button" disabled={busy} onClick={() => setEditingFolder(null)}>取消</button></div></form>}
      <div className="note-list-heading"><span>{query ? '搜索结果' : activeViewTitle}</span><span>已加载 {filtered.length} 项</span></div>
      <div className="note-list-controls"><label><span className="sr-only">笔记排序</span><select aria-label="笔记排序" value={sort} disabled={busy || loadingMore} onChange={event => setSort(event.target.value as 'updated' | 'title')}><option value="updated">最近更新</option><option value="title">标题排序</option></select></label><button className="text-button" disabled={busy} aria-pressed={selectionMode} onClick={() => { setSelectionMode(!selectionMode); setSelected(new Set()); setBatchResult(''); }}>{selectionMode ? '结束选择' : '批量整理'}</button></div>
      {selectionMode && <section className="batch-controls" aria-label="批量整理笔记"><label className="batch-select-all"><input type="checkbox" aria-label="选择本页笔记" checked={filtered.length > 0 && filtered.slice(0, 100).every(note => selected.has(note.id))} disabled={busy || loading} onChange={event => setSelected(event.target.checked ? new Set(filtered.slice(0, 100).map(note => note.id)) : new Set())} />已选 {selected.size} 项（最多 100 项）</label>{view !== 'trash' && <><select aria-label="批量移动目标" value={batchFolder} disabled={busy} onChange={event => setBatchFolder(event.target.value)}><option value="">未分类</option>{folderEntries.map(({ folder }) => <option key={folder.id} value={folder.id}>{folderPath(folders, folder.id).map(item => item.name).join(' / ')}</option>)}</select><button className="secondary-button" disabled={busy || !selected.size} onClick={() => void organizeSelection('move')}>移动所选</button></>}<button className="secondary-button" disabled={busy || !selected.size} onClick={() => void organizeSelection(view === 'trash' ? 'restore' : 'trash')}>{view === 'trash' ? '恢复所选' : '回收所选'}</button></section>}
      {batchResult && <p className="batch-result" role="status">{batchResult}</p>}
      <div className="note-list" aria-label="笔记列表">{loading ? <p className="sidebar-hint">正在读取笔记…</p> : filtered.length ? filtered.map(note => <div className="selectable-note" key={note.id}>{selectionMode && <input type="checkbox" aria-label={`选择笔记 ${note.title}`} checked={selected.has(note.id)} disabled={busy || (!selected.has(note.id) && selected.size >= 100)} onChange={event => setSelected(current => { const next = new Set(current); if (event.target.checked) next.add(note.id); else next.delete(note.id); return next; })} />}<button className={`note-list-item ${active?.id === note.id ? 'selected' : ''}`} disabled={busy} onClick={() => void selectNote(note)}><span className="note-item-title">{note.starred && <Star size={12} fill="currentColor" />}{note.title}</span><span className="note-item-preview">{documentToText(note.document).slice(0, 64) || '还没有正文'}</span><time dateTime={note.updatedAt}>{relativeDate(note.updatedAt)}</time></button></div>) : <p className="sidebar-hint">{query ? '没有找到匹配的笔记。' : view === 'trash' ? '没有已删除的笔记。' : '这里还没有笔记。'}</p>}{!loading && hasMore && <button className="load-more-notes text-button" disabled={busy || loadingMore} onClick={() => void loadMore()}>{loadingMore ? '正在加载…' : '加载更多笔记'}</button>}</div>
      </div> : <div id="sidebar-agent-panel" ref={setConversationHistorySlot} className="sidebar-conversations-slot" role="tabpanel" aria-labelledby="sidebar-tab-agent" />}
      <div className="sidebar-footer"><div className="user-avatar">{(user.name || user.email).slice(0, 1)}</div><div className="user-name"><strong>{user.name || '我的空间'}</strong><span>{localMode ? '仅保存在本机' : '私人笔记'}</span></div>{localMode ? <button className="text-button" onClick={() => setModelSettings(true)}>模型设置</button> : <button className="icon-button" title="退出登录" aria-label="退出登录" onClick={() => void logout()}><LogOut size={16} /></button>}</div>
    </aside>
    <main className="note-workspace">
      <header className="workspace-topbar"><div className="breadcrumb"><button className="icon-button sidebar-toggle" aria-label="打开笔记导航" onClick={() => { setSidebarOpen(true); setAssistantOpen(false); }}><Menu size={18} /></button>{breadcrumbs.length ? breadcrumbs.map((folder, index) => <span className="folder-crumb" key={folder.id}>{index > 0 && <ChevronRight size={12} />}<button aria-label={`打开路径文件夹 ${folder.name}`} disabled={busy} onClick={() => void changeView(`folder:${folder.id}`)}>{folder.name}</button></span>) : <span>{activeViewTitle}</span>}{active && <><ChevronRight size={14} /><span className="breadcrumb-note">{active.title}</span></>}</div><div className="topbar-actions"><NoteSwitcher disabled={busy || recording || Boolean(recorded)} onSelect={note => selectNote({ id: note.id, deletedAt: null })} onOpened={() => requestAnimationFrame(() => titleRef.current?.focus())} />{localMode && <button className="text-button" onClick={() => void window.aiNotesDesktop!.openFiles()}>本地原文件</button>}{active && <><span className={`save-indicator ${saveState}`} role="status">{saveState === 'saving' ? <Loader2 size={13} className="spin" /> : saveState === 'error' ? <span className="status-dot" /> : <Check size={13} />}{saveState === 'saving' ? '保存中' : saveState === 'error' ? '保存失败' : '已保存'}</span><button className="icon-button" title="版本记录" aria-label="版本记录" disabled={busy || Boolean(active.deletedAt)} onClick={() => void showVersions()}><History size={17} /></button></>}<button className={assistantOpen ? 'assistant-toggle selected' : 'assistant-toggle'} onClick={() => { setAssistantOpen(!assistantOpen); setSidebarOpen(false); }}><Sparkles size={16} /><span>AI 助手</span></button></div></header>
      {error && <div className="global-notice" role="alert"><span>{error}</span><button className="icon-button" aria-label="关闭提示" onClick={() => setError('')}><X size={15} /></button></div>}
      {!active ? <section className="empty-workspace"><div className="empty-mark"><FilePlus2 size={32} strokeWidth={1.4} /></div><h1>{view === 'trash' ? '为重要内容留一条退路' : '从一份记录开始'}</h1><p>{view === 'trash' ? '删除的笔记会出现在这里，可以重新放回你的空间。' : '把零散的想法放在一起。随时补充文字、图片与声音，之后再慢慢整理。'}</p><button className="primary-button" disabled={busy} onClick={() => void createNote()}><Plus size={17} />新建空白笔记</button><div className="template-options"><button disabled={busy} onClick={() => void createNote('travel')}><span>旅行计划</span><small>目的地、每日安排与准备清单</small><ChevronRight size={17} /></button><button disabled={busy} onClick={() => void createNote('meeting')}><span>会议记录</span><small>讨论、结论与下一步行动</small><ChevronRight size={17} /></button></div><p className="empty-footnote">模板只提供结构，不会调用模型或填入虚构内容。</p></section> : <>
        <div className="document-scroll"><article className="document-paper">
          <div className="document-context"><span>{active.deletedAt ? '已移入回收站' : '个人笔记'}</span><span>版本 {active.revision}</span></div>
          <input ref={titleRef} className="note-title" aria-label="笔记标题" value={title} maxLength={160} placeholder="未命名笔记" disabled={blocked} onChange={(event) => { setTitle(event.target.value); changed({ title: event.target.value }); }} />
          <div className="document-meta"><time dateTime={active.updatedAt}>更新于 {relativeDate(active.updatedAt)}</time><span>{documentToText(draftRef.current.document).length} 字</span><div className="document-meta-actions"><button className={active.starred ? 'icon-button starred' : 'icon-button'} aria-label={active.starred ? '取消收藏' : '收藏笔记'} title={active.starred ? '取消收藏' : '收藏笔记'} disabled={blocked} onClick={() => void mutateNote({ starred: !active.starred })}><Star size={16} fill={active.starred ? 'currentColor' : 'none'} /></button><button className="icon-button" aria-label="导出笔记 JSON" title="导出笔记 JSON，附件不含在文件内" disabled={busy} onClick={() => void exportNote()}><Download size={16} /></button>{!active.deletedAt && <button className="icon-button" aria-label="移入回收站" title="移入回收站" disabled={busy} onClick={() => void trashNote()}><Trash2 size={16} /></button>}</div></div>
          {active.deletedAt ? <><div className="trash-banner"><span>这份笔记已删除，恢复后可以继续编辑。</span><button className="secondary-button" disabled={busy} onClick={() => void restoreNote(active)}>恢复笔记</button><button className="text-button danger-action" disabled={busy} onClick={() => setDeleteConfirmation(active.id)}>永久删除笔记</button></div>{deleteConfirmation === active.id && <div className="permanent-delete-confirmation" role="alert"><p>永久删除「{active.title}」及其版本记录？这项操作无法撤回，附件不会随之删除。</p><div><button className="secondary-button danger-action" disabled={busy} onClick={() => void permanentlyDelete(active)}>确认永久删除</button><button className="text-button" disabled={busy} onClick={() => setDeleteConfirmation(null)}>取消永久删除</button></div></div>}</> : <label className="move-folder">存放位置<select aria-label="移动到文件夹" value={active.folderId ?? ''} disabled={busy} onChange={(event) => void mutateNote({ folderId: event.target.value || null })}><option value="">未分类</option>{folderEntries.map(({ folder }) => <option value={folder.id} key={folder.id}>{folderPath(folders, folder.id).map(item => item.name).join(' / ')}</option>)}</select></label>}
          {saveError && <div className="save-error" role="alert"><p>{saveError}</p><div><button className="secondary-button" disabled={busy} onClick={() => { enqueue(); void queueRef.current?.retry().catch((reason: unknown) => setSaveError(errorMessage(reason))); }}>重试保存</button><button className="secondary-button" disabled={busy} onClick={() => void saveCopy()}>另存为新笔记</button></div></div>}
          <NoteEditor key={`${active.id}:${editorEpoch}`} document={active.document} disabled={blocked} onChange={(document) => changed({ document })} onReady={onEditorReady} onTranscribeAudio={({ src, position, update }) => void transcribeAudioNode(src, position, update)} voiceInput={active.deletedAt ? undefined : { active: recordingMode === 'dictation', disabled: busy || Boolean(recorded) || (recording && recordingMode !== 'dictation'), seconds: recordingSeconds, onToggle: () => { if (recordingMode === 'dictation') recorderRef.current?.stop(); else void startRecording('dictation'); } }} />
          {!active.deletedAt && <button type="button" className="text-button" disabled={busy || recording || Boolean(recorded)} onMouseDown={event => event.preventDefault()} onClick={() => void startSelectionEdit()}><Sparkles size={15} />局部编辑所选内容块</button>}
          {selectionSnapshot?.noteId === active.id && !active.deletedAt && <SelectionEditing key={`${selectionSnapshot.noteId}:${selectionSnapshot.baseRevision}:${JSON.stringify(selectionSnapshot.anchors.map(anchor => anchor.path))}`} snapshot={selectionSnapshot} onGenerate={generateSelection} onAccept={acceptSelection} onClose={() => setSelectionSnapshot(null)} />}
          {!active.deletedAt && <div className="insert-toolbar"><button className="text-button" disabled={busy || recording} onClick={() => imageInput.current?.click()}><ImagePlus size={16} />插入图片</button><button className="text-button" disabled={busy || recording} onClick={() => audioInput.current?.click()}><Upload size={16} />上传录音</button><button className={recordingMode === 'attachment' && recordingSource === 'microphone' ? 'text-button recording' : 'text-button'} disabled={busy || Boolean(recorded) || (recording && !(recordingMode === 'attachment' && recordingSource === 'microphone'))} onClick={() => recordingMode === 'attachment' && recordingSource === 'microphone' ? recorderRef.current?.stop() : void startRecording('attachment', 'microphone')}>{recordingMode === 'attachment' && recordingSource === 'microphone' ? <Square size={14} fill="currentColor" /> : <Mic size={16} />}{recordingMode === 'attachment' && recordingSource === 'microphone' ? `结束录音 ${Math.floor(recordingSeconds / 60)}:${String(recordingSeconds % 60).padStart(2, '0')}` : '开始录音'}</button><button title={localMode ? '选择屏幕或窗口；Windows 可录制系统声音，macOS 15+ 使用系统选择器' : '在浏览器弹窗中选择另一个标签页，并勾选共享标签页音频'} className={recordingMode === 'attachment' && recordingSource === 'tab' ? 'text-button recording' : 'text-button'} disabled={busy || Boolean(recorded) || (recording && !(recordingMode === 'attachment' && recordingSource === 'tab'))} onClick={() => recordingMode === 'attachment' && recordingSource === 'tab' ? recorderRef.current?.stop() : void startRecording('attachment', 'tab')}>{recordingMode === 'attachment' && recordingSource === 'tab' ? <Square size={14} fill="currentColor" /> : <Monitor size={16} />}{recordingMode === 'attachment' && recordingSource === 'tab' ? `结束录音 ${Math.floor(recordingSeconds / 60)}:${String(recordingSeconds % 60).padStart(2, '0')}` : localMode ? '录制系统声音' : '录制标签页声音'}</button>{busy && <span className="muted"><Loader2 size={14} className="spin" />{transcribing ? '正在转写录音…' : '正在处理…'}</span>}</div>}
          {recorded && <div className="recording-draft"><div><Mic size={18} /><span>录音已停止，尚未上传</span><small>{(recorded.size / 1024).toFixed(0)} KB</small></div><button className="secondary-button" disabled={busy} onClick={() => void attach(recorded)}>保存到笔记</button><button className="text-button" disabled={busy} onClick={() => setRecorded(null)}>放弃</button></div>}
        </article><div className="document-bottom"><span>内容会自动保存到你的个人空间。</span><button className="text-button" disabled={busy} onClick={() => importInput.current?.click()}>导入笔记 JSON</button></div></div>
      </>}
      {!active && <button className="empty-import text-button" disabled={busy} onClick={() => importInput.current?.click()}><Upload size={15} />导入笔记 JSON</button>}
    </main>
    <Assistant active={active} blocked={busy} onNoteChange={onNoteChange} onClose={() => setAssistantOpen(false)} beforeSend={async (noteId) => { if (noteId && activeIdRef.current === noteId) await flush(); }} onOpenNote={async (id) => { await selectNote({ id, deletedAt: null }); }} onSaveReply={saveReply} onAccept={acceptProposal} historySlot={conversationHistorySlot} onShowHistory={() => { setSidebarScope('agent'); setSidebarOpen(true); }} onOpenAssistant={() => setAssistantOpen(true)} onCloseSidebar={() => setSidebarOpen(false)} />
    <input ref={imageInput} className="sr-only" type="file" accept="image/png,image/jpeg,image/webp,image/gif" aria-label="选择图片" onChange={(event) => { const file = event.target.files?.[0]; if (file) void attach(file); event.target.value = ''; }} />
    <input ref={audioInput} className="sr-only" type="file" accept="audio/*" aria-label="选择录音" onChange={(event) => { const file = event.target.files?.[0]; if (file) void attach(file); event.target.value = ''; }} />
    <input ref={importInput} className="sr-only" type="file" accept="application/json,.json" aria-label="选择笔记 JSON" onChange={(event) => { const file = event.target.files?.[0]; if (file) void importNote(file); event.target.value = ''; }} />
    {versions && <div className="modal-backdrop" onClick={() => setVersions(null)}><section className="versions-modal" role="dialog" aria-modal="true" aria-labelledby="versions-title" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => {
      if (event.key === 'Escape' && !busy) setVersions(null);
      if (event.key !== 'Tab') return;
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
      const first = buttons[0]; const last = buttons.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }}><header><div><h2 id="versions-title">版本记录</h2><p>恢复会创建新版本，不会删除之后的历史。</p></div><button className="icon-button" aria-label="关闭版本记录" autoFocus onClick={() => setVersions(null)}><X size={19} /></button></header><div className="versions-list">{versions.length ? versions.map((version) => <article key={version.revision}><div className="version-meta"><span>版本 {version.revision}</span><time dateTime={version.createdAt}>{relativeDate(version.createdAt)}</time></div><h3>{version.title}</h3><p>{documentToText(version.document).slice(0, 220) || '空白笔记'}</p><button className="secondary-button" disabled={busy || version.revision === active?.revision} onClick={() => void restoreVersion(version)}>{version.revision === active?.revision ? '当前版本' : '恢复为新版本'}</button></article>) : <p className="muted">还没有可查看的版本。</p>}</div></section></div>}
  </div>;
}
