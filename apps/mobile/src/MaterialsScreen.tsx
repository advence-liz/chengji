import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Platform, ScrollView, Text, TextInput, View } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import { uuid } from 'expo';
import { Directory, File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { fetch as expoFetch } from 'expo/fetch';
import type { Material, MaterialPage } from '../../../packages/core/src/materials.ts';
import type { LibraryFile } from '../../../packages/core/src/library.ts';
import { canonicalUploadPart, fetchMaterialOriginal, validateLibraryUpload, type Api, type UploadPart } from './client.ts';
import { Action, message, ui } from './WorkspaceUI.tsx';

type Folder = { id: string; name: string; parentId: string | null };
type UploadReceipt = { status: 'receiving' | 'processing' | 'unknown' | 'failed' | 'cancelled' | 'completed'; fileId?: string | null };
type PendingUpload = { id: string; part: UploadPart; attempted: boolean; cancelRequested?: boolean };
function receipt(value: UploadReceipt): UploadReceipt {
  if (!value || !['receiving', 'processing', 'unknown', 'failed', 'cancelled', 'completed'].includes(value.status) || (value.status === 'completed' && !value.fileId)) throw new Error('上传回执无效，请核查结果；未重新上传原件');
  return value;
}
export function MaterialsScreen({ api, baseURL, getCookie, onClose, onOpenNote }: { api: Api; baseURL: string; getCookie(): string | Promise<string>; onClose(): void; onOpenNote(id: string): Promise<void> }) {
  const [items, setItems] = useState<Material[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [q, setQ] = useState(''); const [query, setQuery] = useState('');
  const [kind, setKind] = useState(''); const [folderId, setFolderId] = useState(''); const [trash, setTrash] = useState(false); const [sort, setSort] = useState('updated');
  const [selected, setSelected] = useState<LibraryFile | null>(null);
  const [name, setName] = useState(''); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [status, setStatus] = useState('');
  const epoch = useRef(0); const lock = useRef(false); const controller = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const pendingUpload = useRef<PendingUpload | null>(null);
  const [uploadName, setUploadName] = useState(''); const [cancelling, setCancelling] = useState(false);
  const uploadController = useRef<AbortController | null>(null); const cancelController = useRef<AbortController | null>(null);
  const filter = new URLSearchParams({ q: query, trash: trash ? '1' : '0', sort, limit: '30', ...(kind ? { kind } : {}), ...(folderId ? { folderId } : {}) }).toString();
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; epoch.current++; controller.current?.abort(); uploadController.current?.abort(); cancelController.current?.abort(); }; }, []);
  useEffect(() => { const abort = new AbortController(); void api<Folder[]>('/api/folders', { signal: abort.signal }).then(setFolders).catch(error => { if (!abort.signal.aborted) setError(message(error)); }); return () => abort.abort(); }, [api]);
  useEffect(() => {
    const abort = new AbortController(); const version = ++epoch.current;
    setBusy(true); setSelected(null); setItems([]); setNext(null); setError('');
    void api<MaterialPage>(`/api/materials?${filter}`, { signal: abort.signal }).then(page => { if (version === epoch.current) { setItems(page.items); setNext(page.nextOffset); } }).catch(error => { if (!abort.signal.aborted && version === epoch.current) setError(message(error)); }).finally(() => { if (version === epoch.current) setBusy(false); });
    return () => abort.abort();
  }, [api, filter]);
  async function run(action: () => Promise<void>) {
    if (lock.current || cancelController.current) return; lock.current = true; setBusy(true); setError(''); setStatus('');
    try { await action(); } catch (error) { if (mounted.current) setError(message(error)); } finally { lock.current = false; if (mounted.current) setBusy(false); }
  }
  async function reload() { const version = epoch.current; const page = await api<MaterialPage>(`/api/materials?${filter}`); if (mounted.current && version === epoch.current) { setItems(page.items); setNext(page.nextOffset); } }
  async function upload(checkOnly = false) {
    if (Platform.OS === 'web') throw new Error('此移动端载体的文件上传需在原生应用中操作；浏览器请使用 Web 资料库');
    if (!pendingUpload.current) {
      if (checkOnly) return;
      // Android's picker cache is outside Expo Go's experience sandbox; keep the granted content URI.
      const picked = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: Platform.OS !== 'android', multiple: false });
      if (picked.canceled || !mounted.current) return;
      const asset = picked.assets[0]; const file = new File(asset.uri);
      const local = validateLibraryUpload({ uri: asset.uri, name: asset.name, mime: asset.mimeType ?? 'application/octet-stream', size: file.size || asset.size || 0 });
      pendingUpload.current = { id: uuid.v4(), part: canonicalUploadPart(file, local), attempted: false };
      setUploadName(local.name);
    }
    const pending = pendingUpload.current;
    const abort = new AbortController(); uploadController.current = abort;
    const timer = setTimeout(() => abort.abort(), 120_000);
    try {
      if (pending.attempted || checkOnly) {
        let saved: UploadReceipt | undefined;
        try { saved = receipt(await api<UploadReceipt>(`/api/library/uploads/${pending.id}`, { signal: abort.signal })); }
        catch (error) { if (!(error instanceof Error && 'status' in error && error.status === 404)) throw error; }
        abort.signal.throwIfAborted();
        if (!mounted.current) return;
        if (saved?.status === 'completed') { pendingUpload.current = null; setUploadName(''); setStatus('原件已保存；未重复上传。解析状态以资料预览为准。'); await reload(); return; }
        if (saved?.status === 'cancelled') { setStatus('服务端已取消上传。可放弃本次选择后重新选择文档；这不会删除设备原件。'); return; }
        if (saved && ['receiving', 'processing'].includes(saved.status)) { setStatus('服务端仍在处理此上传，请核查状态或取消；未重复上传。'); return; }
        if (checkOnly) { setStatus('此请求尚未完成；重试将沿用原请求，不重新选择文档。'); return; }
      }
      abort.signal.throwIfAborted();
      pending.attempted = true; pending.cancelRequested = false;
      const form = new FormData(); form.append('file', pending.part as unknown as Blob);
      await api('/api/library/files?requestId=' + encodeURIComponent(pending.id), { method: 'POST', body: form, signal: abort.signal });
      abort.signal.throwIfAborted();
      if (!mounted.current) return;
      pendingUpload.current = null; setUploadName('');
      setStatus('文档已上传；解析状态以资料预览为准。'); await reload();
    } catch (error) {
      if (mounted.current && pendingUpload.current === pending && !pending.cancelRequested) setStatus('上传结果待核查；保留本次选择与请求。重试先查回执，不重复保存已完成原件。');
      throw error;
    } finally { clearTimeout(timer); if (uploadController.current === abort) uploadController.current = null; }
  }
  async function cancelUpload() {
    const pending = pendingUpload.current;
    if (!pending || cancelController.current) return;
    pending.cancelRequested = true; uploadController.current?.abort();
    const abort = new AbortController(); cancelController.current = abort; setCancelling(true);
    const timer = setTimeout(() => abort.abort(), 30_000);
    try {
      const saved = receipt(await api<UploadReceipt>(`/api/library/uploads/${pending.id}`, { method: 'DELETE', signal: abort.signal }));
      abort.signal.throwIfAborted();
      if (!mounted.current) return;
      if (saved.status === 'completed') { pendingUpload.current = null; setUploadName(''); setStatus('原件已保存；取消没有删除已完成原件。'); }
      else if (saved.status === 'cancelled') setStatus('服务端已取消上传；可放弃本次选择后重新选择。设备原件未删除。');
      else setStatus('服务端尚未确认取消，请继续核查此请求。');
    } catch (error) { if (mounted.current) { setError(message(error)); setStatus('已停止等待；服务端结果仍待核查。本次选择与请求保留。'); } }
    finally { clearTimeout(timer); if (cancelController.current === abort) cancelController.current = null; if (mounted.current) setCancelling(false); }
  }
  function discardUpload(close = false) {
    if (lock.current || cancelController.current) return;
    if (!pendingUpload.current) { if (close) onClose(); return; }
    Alert.alert('放弃本次上传选择？', '服务端可能已保存原件。此操作只忘记本次选择与请求，不删除设备或资料库原件；再次上传前请先核查列表。', [{ text: '继续核查', style: 'cancel' }, { text: '放弃选择', onPress: () => { pendingUpload.current = null; setUploadName(''); setStatus('已放弃本次选择；重新上传前请核查资料列表。'); if (close) onClose(); } }]);
  }
  async function original(item: Material) {
    if (Platform.OS === 'web' || !await Sharing.isAvailableAsync()) throw new Error('当前平台不支持系统文件导出，请在原生应用中操作');
    if (!item.title.trim() || ['.', '..'].includes(item.title) || /[/\\]/.test(item.title) || Array.from(item.title).some(character => character.charCodeAt(0) < 32)) throw new Error('原件名称不安全，已阻止导出');
    const directory = new Directory(Paths.cache, `material-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const abort = new AbortController(); controller.current = abort;
    try {
      directory.create();
      const cache = directory.createFile(item.title, item.mime);
      await fetchMaterialOriginal(baseURL, item, getCookie, expoFetch, () => { const writer = cache.writableStream().getWriter(); return { write: bytes => writer.write(bytes), close: () => writer.close(), abort: () => writer.abort() }; }, abort.signal);
      if (abort.signal.aborted || !mounted.current) return;
      await Sharing.shareAsync(cache.uri, { mimeType: item.mime, dialogTitle: '保存或分享原件' });
      if (mounted.current) setStatus('系统导出面板已关闭；是否保存以系统操作为准。');
    } finally { if (directory.exists) directory.delete(); if (controller.current === abort) controller.current = null; }
  }
  async function update(body: Record<string, unknown>) {
    if (!selected) return; const id = selected.id; const version = epoch.current;
    const updated = await api<LibraryFile>(`/api/library/files/${id}`, { method: 'PATCH', body: JSON.stringify({ ...body, baseRevision: selected.revision }) });
    if (mounted.current && version === epoch.current) { setSelected(updated); setName(updated.name); } await reload();
  }
  return <ScrollView style={ui.screen} contentContainerStyle={ui.content} keyboardShouldPersistTaps="handled">
    <View style={ui.row}><Text style={ui.title}>我的资料</Text><Action label="返回笔记" disabled={busy || cancelling} onPress={() => discardUpload(true)} /></View>
    <Text style={ui.caption}>统一检索笔记、文档与媒体。手机只访问你选择上传的资料，不授予整个设备目录。</Text>
    <TextInput accessibilityLabel="搜索资料" placeholder="搜索标题或已提取正文" maxLength={200} value={q} onChangeText={setQ} style={ui.input} onSubmitEditing={() => { if (!busy) setQuery(q.trim()); }} />
    <View style={ui.row}><Action label="搜索" disabled={busy} onPress={() => setQuery(q.trim())} /><Action label="刷新资料" disabled={busy} onPress={() => void run(reload)} /><Action label={uploadName ? '核查并重试本次上传' : '上传文档（20 MB 内）'} disabled={busy || cancelling} onPress={() => void run(upload)} /></View>
    {!!uploadName && <View style={ui.card}><Text style={ui.body}>本次上传：{uploadName}</Text><Text selectable style={ui.caption}>请求：{pendingUpload.current?.id}。结果不确定时保留此选择；重新上传前先核查回执。</Text><View style={ui.row}><Action label="核查本次上传状态" disabled={busy || cancelling} onPress={() => void run(() => upload(true))} /><Action label="取消本次上传" disabled={cancelling} onPress={() => void cancelUpload()} /><Action label="放弃本次选择" disabled={busy || cancelling} onPress={() => discardUpload()} /></View></View>}
    <View style={ui.row}>{[['', '全部'], ['note', '笔记'], ['file', '文档'], ['asset', '媒体']].map(([value, label]) => <Action key={value} label={`${kind === value ? '已选 · ' : ''}${label}`} disabled={busy} onPress={() => setKind(value)} />)}<Action label={trash ? '查看正常资料' : '查看回收站'} disabled={busy} onPress={() => setTrash(!trash)} /><Action label={sort === 'updated' ? '改按名称排序' : '改按更新时间排序'} disabled={busy} onPress={() => setSort(sort === 'updated' ? 'name' : 'updated')} /></View>
    <View style={ui.row}><Action label={folderId === '' ? '已选 · 所有目录' : '所有目录'} disabled={busy} onPress={() => setFolderId('')} /><Action label={folderId === 'root' ? '已选 · 根目录' : '根目录'} disabled={busy} onPress={() => setFolderId('root')} />{folders.map(folder => <Action key={folder.id} label={`${folderId === folder.id ? '已选 · ' : ''}${folder.name}`} disabled={busy} onPress={() => setFolderId(folder.id)} />)}</View>
    {busy && <ActivityIndicator accessibilityLabel="正在处理资料" />}{!!error && <Text accessibilityRole="alert" selectable style={ui.error}>{error}</Text>}{!!status && <Text accessibilityLiveRegion="polite" style={ui.body}>{status}</Text>}
    {selected && <View style={ui.card}><Text style={ui.heading}>文档预览 · v{selected.revision}</Text><TextInput accessibilityLabel="文档名称" value={name} maxLength={240} onChangeText={setName} style={ui.input} /><Action label="保存文档名称" disabled={busy || !name.trim()} onPress={() => void run(() => update({ name: name.trim() }))} /><Text selectable style={ui.body}>{selected.text ?? '未提取出可读正文；可导出原件交给系统应用查看。'}</Text><Text style={ui.caption}>预览仅按纯文本显示，不运行文档脚本。移动目录不会修改原件内容。</Text><View style={ui.row}><Action label="移到根目录" disabled={busy} onPress={() => void run(() => update({ folderId: null }))} />{folders.map(folder => <Action key={folder.id} label={`移到 ${folder.name}`} disabled={busy} onPress={() => void run(() => update({ folderId: folder.id }))} />)}</View></View>}
    {!busy && !items.length && <Text style={ui.body}>没有匹配的资料。</Text>}
    {items.map(item => <View key={`${item.kind}:${item.id}`} style={ui.card}><Text style={ui.heading}>{item.title}</Text><Text style={ui.caption}>{item.kind} · {item.mime}{item.size !== null ? ` · ${item.size} 字节` : ''}{item.revision !== null ? ` · v${item.revision}` : ''}{item.deletedAt ? ' · 已在回收站' : ''}</Text>{!!item.excerpt && <Text selectable style={ui.body}>{item.excerpt}</Text>}
      <View style={ui.row}>{item.kind === 'note' && !item.deletedAt && <Action label={`打开笔记 ${item.title}`} disabled={busy} onPress={() => void run(() => onOpenNote(item.id))} />}{item.kind === 'file' && !item.deletedAt && <Action label={`预览 ${item.title}`} disabled={busy} onPress={() => void run(async () => { const version = epoch.current; const file = await api<LibraryFile>(`/api/library/files/${item.id}`); if (mounted.current && version === epoch.current) { setSelected(file); setName(file.name); } })} />}{item.kind !== 'note' && !item.deletedAt && <Action label={`导出原件 ${item.title}`} disabled={busy} onPress={() => void run(() => original(item))} />}
      {item.kind === 'file' && <Action label={item.deletedAt ? `恢复 ${item.title}` : `移入回收站 ${item.title}`} disabled={busy} onPress={() => Alert.alert(item.deletedAt ? '恢复文档？' : '移入回收站？', item.title, [{ text: '取消', style: 'cancel' }, { text: '确认', onPress: () => void run(async () => { await api(`/api/library/files/${item.id}${item.deletedAt ? '/restore' : ''}`, { method: item.deletedAt ? 'POST' : 'DELETE', body: JSON.stringify({ baseRevision: item.revision }) }); setSelected(null); await reload(); }) }])} />}</View>
      {item.kind === 'asset' && !item.locations.length && <Text style={ui.caption}>此附件未归属任何笔记。</Text>}{item.locations.map(location => <View key={location.id}><Text style={ui.caption}>所属笔记：{location.title}{location.deletedAt ? '（回收站）' : ''}</Text>{!location.deletedAt && <Action label={`打开所属笔记 ${location.title}`} disabled={busy} onPress={() => void run(() => onOpenNote(location.id))} />}</View>)}
    </View>)}
    {next !== null && <Action label="加载更多资料" disabled={busy} onPress={() => void run(async () => { const version = epoch.current; const page = await api<MaterialPage>(`/api/materials?${filter}&offset=${next}`); if (mounted.current && version === epoch.current) { setItems(rows => [...rows, ...page.items.filter(item => !rows.some(row => row.kind === item.kind && row.id === item.id))]); setNext(page.nextOffset); } })} />}
  </ScrollView>;
}
