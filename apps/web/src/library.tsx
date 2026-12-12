import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Download, FileText, FolderOpen, Loader2, RotateCcw, Search, Trash2, Upload, X } from 'lucide-react';
import type { Folder } from '../../../packages/core/src/index';
import type { LibraryFile } from '../../../packages/core/src/library';
import type { Material, MaterialKind, MaterialPage } from '../../../packages/core/src/materials';
import { request } from './api';
import { libraryDownloadPath, libraryFailure, libraryFileSize, materialDownloadPath, materialQuery, semanticQuery, semanticFailure, semanticIndexMessage, type SemanticPage } from './library-state';
import { LibraryVersions } from './library-versions';
import { SourceCitation, type WorkspaceSource } from './personal-skills';
import { uploadLibraryFile } from './library-upload';
import { LibraryProcessingControls, LibraryFileProcessing } from './library-processing';
import { VisualFilePreview } from './visual-preview';
import './library.css';

type LibraryProps = { onClose(): void; folders: Folder[]; onOpenNote?(id: string): void };
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const kindLabel = (kind: MaterialKind) => kind === 'note' ? '笔记' : kind === 'asset' ? '附件' : '文档';

export function LibraryWorkspace({ onClose, folders, onOpenNote }: LibraryProps) {
  const [items, setItems] = useState<Material[]>([]);
  const [searchMode, setSearchMode] = useState<'fulltext' | 'semantic'>('fulltext');
  const [semantic, setSemantic] = useState<SemanticPage | null>(null);
  const [kind, setKind] = useState<MaterialKind | ''>('');
  const [updatedFrom, setUpdatedFrom] = useState('');
  const [updatedTo, setUpdatedTo] = useState('');
  const [selectedReference, setSelectedReference] = useState<Material | null>(null);
  const [query, setQuery] = useState('');
  const [folder, setFolder] = useState('');
  const [trash, setTrash] = useState(false);
  const [sort, setSort] = useState('updated');
  const [loading, setLoading] = useState(true);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<LibraryFile | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [name, setName] = useState('');
  const [destination, setDestination] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [retryUpload, setRetryUpload] = useState(false);
  const uploadRequest = useRef<{file:File;id:string}|null>(null);
  const [uploadProgress,setUploadProgress]=useState<number|null>(null);
  const [checked,setChecked]=useState<Material[]>([]);
  const [batchFolder,setBatchFolder]=useState('');
  const [batchConfirm,setBatchConfirm]=useState<'move'|'trash'|'restore'|null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [restoreFile, setRestoreFile] = useState<File | null>(null);
  const uploadInput = useRef<HTMLInputElement>(null);
  const backupInput = useRef<HTMLInputElement>(null);
  const uploadController = useRef<AbortController | null>(null);
  const previewController = useRef<AbortController | null>(null);
  const dialog = useRef<HTMLElement>(null);
  const selectedEpoch = useRef(0);
  const mounted = useRef(true);

  const [semanticSource, setSemanticSource] = useState<WorkspaceSource | null>(null);
  const [starred, setStarred] = useState(false);
  const select = useCallback((file: LibraryFile | Pick<LibraryFile, 'id'>) => {
    previewController.current?.abort();
    const controller = new AbortController();
    previewController.current = controller;
    const epoch = ++selectedEpoch.current;
    setSemanticSource(null); setSelectedReference(null); setSelected('name' in file ? file : null); setName('name' in file ? file.name : ''); setDestination('folderId' in file ? file.folderId ?? '' : ''); setConfirmDelete(false); setPreviewLoading(true); setError('');
    request<LibraryFile>(`/api/library/files/${file.id}`, { signal: controller.signal }).then(detail => {
      if (controller.signal.aborted || epoch !== selectedEpoch.current) return;
      setSelected(detail); setName(detail.name); setDestination(detail.folderId ?? '');
    }).catch(reason => { if (!controller.signal.aborted) setError(libraryFailure(reason)); }).finally(() => { if (!controller.signal.aborted && epoch === selectedEpoch.current) setPreviewLoading(false); });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setNextOffset(null); setSemantic(null); setError('');
    if (searchMode === 'semantic' && !query.trim()) { setLoading(false); return () => controller.abort(); }
    const timer = setTimeout(() => {
      const read = searchMode === 'semantic'
        ? request<SemanticPage>(`/api/workspace/semantic-search?${semanticQuery({ query, folder, kind, updatedFrom, updatedTo })}`, { signal: controller.signal }).then(page => { if (!controller.signal.aborted) setSemantic(page); })
        : request<MaterialPage>(`/api/materials?${materialQuery({ query, folder, trash, sort, kind, starred, updatedFrom, updatedTo })}`, { signal: controller.signal }).then(page => {
          if (controller.signal.aborted) return;
          setItems(page.items); setNextOffset(page.nextOffset);
        });
      read.catch(reason => { if (!controller.signal.aborted) setError(searchMode === 'semantic' ? semanticFailure(reason) : libraryFailure(reason)); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, query ? 200 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, folder, trash, sort, kind, starred, updatedFrom, updatedTo, refresh, searchMode]);

  useEffect(() => {
    mounted.current = true;
    const before = document.activeElement;
    dialog.current?.querySelector<HTMLButtonElement>('button')?.focus();
    return () => {
      mounted.current = false;
      uploadController.current?.abort(); previewController.current?.abort();
      if (before instanceof HTMLElement) before.focus();
    };
  }, []);

  useEffect(() => {
    if (restoreFile) dialog.current?.querySelector<HTMLButtonElement>('[role="alertdialog"] button')?.focus();
  }, [restoreFile]);

  function clearPreview() {
    previewController.current?.abort(); selectedEpoch.current++; setSelected(null); setSelectedReference(null); setSemanticSource(null); setConfirmDelete(false); setPreviewLoading(false);
  }
  function openMaterial(item: Material) {
    clearPreview();
    if (item.kind !== 'asset' && !item.deletedAt && query.trim() && item.revision != null) {
      setSemanticSource({kind:item.kind,id:item.id,title:item.title,revision:item.revision,offset:item.excerptOffset ?? item.hitOffset ?? 0}); return;
    }
    if (item.kind === 'note' && !item.deletedAt) { onOpenNote?.(item.id); return; }
    if (item.kind !== 'file') { setSelectedReference(item); return; }
    select({ id: item.id, name: item.title, mime: item.mime, size: item.size ?? 0, folderId: item.folderId, revision: item.revision!, createdAt: item.updatedAt, updatedAt: item.updatedAt, deletedAt: item.deletedAt, text: item.excerpt, extraction: item.extraction ?? 'unavailable' });
  }
  function changeSearchMode(mode: 'fulltext' | 'semantic') {
    setSearchMode(mode); clearPreview(); setError(''); setNotice('');
    if (mode === 'semantic') { setTrash(false); setStarred(false); if (kind === 'asset') setKind(''); }
  }
  function openSemanticSource(hit: SemanticPage['items'][number]) {
    clearPreview();
    setSemanticSource({ ...hit.source, offset: hit.offset, nextOffset: hit.nextOffset });
  }
  function changeCollection(deleted: boolean) {
    setTrash(deleted); clearPreview(); setNotice('');
  }
  async function more() {
    if (nextOffset === null || loading || busy) return;
    setBusy(true); setError('');
    try {
      const page = await request<MaterialPage>(`/api/materials?${materialQuery({ query, folder, trash, sort, kind, starred, updatedFrom, updatedTo, offset: nextOffset })}`);
      setItems(current => [...current, ...page.items.filter(item => !current.some(old => old.kind === item.kind && old.id === item.id))]); setNextOffset(page.nextOffset);
    } catch (reason) { setError(libraryFailure(reason)); } finally { if (mounted.current) setBusy(false); }
  }
  async function upload(file: File) {
    if (busy || uploading) return;
    setUploadFile(file); setRetryUpload(false); setUploading(true); setError(''); setNotice('');setUploadProgress(null);
    if(uploadRequest.current?.file!==file)uploadRequest.current={file,id:crypto.randomUUID()};
    const requestId=uploadRequest.current.id;
    const controller = new AbortController(); uploadController.current = controller;
    try {
      const saved = await uploadLibraryFile(file,requestId,controller.signal,(sent,total)=>{if(mounted.current)setUploadProgress(Math.min(100,Math.round(sent/total*100)));});
      if (!mounted.current) return;
      setNotice(`已保存原件「${saved.name}」。${saved.extraction === 'ready' ? '正文可预览和检索。' : '此格式暂未提取正文，可下载原件。'}`);
      setTrash(false); setSearchMode('fulltext'); setQuery(''); setFolder(''); setKind(''); setUpdatedFrom(''); setUpdatedTo(''); setRefresh(value => value + 1); select(saved); setUploadFile(null);
    } catch (reason) {
      if (!mounted.current) return;
      if (controller.signal.aborted) setNotice('已停止等待上传。服务端可能已保存原件，请刷新列表确认后再上传，避免重复。');
      else { setError(libraryFailure(reason)); setRetryUpload(true); }
      setRefresh(value => value + 1);
    } finally {
      if (uploadController.current === controller) uploadController.current = null;
      if (mounted.current) setUploading(false);
    }
  }
  async function cancelUpload(){
    const requestId=uploadRequest.current?.id;uploadController.current?.abort();
    if(!requestId)return;
    try{const state=await request<{status:string;fileId?:string}>(`/api/library/uploads/${requestId}`,{method:'DELETE'});
      if(state.status==='completed')setNotice('原件已保存；取消没有删除已完成的原件。');else{setNotice('服务端已取消上传，未完成原件不会入库。');uploadRequest.current=null;setRetryUpload(false);}
    }catch{setNotice('已停止等待，服务端结果尚待核查；重试沿用同一请求以避免重复。');setRetryUpload(true);}
  }
  async function batch(){
    if(!batchConfirm||busy||!checked.length)return;setBusy(true);setError('');
    try{const result=await request<{items:{kind:string;id:string;status:string;error?:string}[]}>('/api/materials/batch',{method:'POST',body:JSON.stringify({action:batchConfirm,...(batchConfirm==='move'?{folderId:batchFolder||null}:{}),items:checked.map(item=>({kind:item.kind,id:item.id,baseRevision:item.revision}))})});
      setNotice(result.items.map(item=>`${checked.find(source=>source.kind===item.kind&&source.id===item.id)?.title??item.id}：${item.status==='succeeded'?'已完成':item.error??'未完成'}`).join('；'));setRefresh(value=>value+1);setChecked([]);setBatchConfirm(null);
    }catch(reason){setError(libraryFailure(reason));}finally{setBusy(false);}
  }
  async function toggleFavorite() {
    if (!selected || busy || selected.deletedAt) return;
    setBusy(true);setError('');
    try { const saved=await request<LibraryFile>(`/api/library/files/${selected.id}`,{method:'PATCH',body:JSON.stringify({baseRevision:selected.revision,starred:!selected.starred})});setSelected(saved);setRefresh(value=>value+1); }
    catch(reason){setError(libraryFailure(reason));}finally{if(mounted.current)setBusy(false);}
  }
  async function saveMetadata(event: FormEvent) {
    event.preventDefault(); if (!selected || busy || uploading) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const saved = await request<LibraryFile>(`/api/library/files/${selected.id}`, { method: 'PATCH', body: JSON.stringify({ baseRevision: selected.revision, name: name.trim(), folderId: destination || null }) });
      setSelected(saved); setName(saved.name); setDestination(saved.folderId ?? ''); setRefresh(value => value + 1); setNotice('名称和存放位置已保存。');
    } catch (reason) { setError(libraryFailure(reason)); } finally { if (mounted.current) setBusy(false); }
  }
  async function remove(action: 'trash' | 'restore' | 'permanent') {
    if (!selected || busy || uploading) return;
    setBusy(true); setError(''); setNotice('');
    const suffix = action === 'restore' ? '/restore' : action === 'permanent' ? '/permanent' : '';
    try {
      await request(`/api/library/files/${selected.id}${suffix}`, { method: action === 'restore' ? 'POST' : 'DELETE', body: JSON.stringify({ baseRevision: selected.revision }) });
      clearPreview(); setRefresh(value => value + 1); setNotice(action === 'restore' ? '资料已恢复。' : action === 'permanent' ? '资料和原件已永久删除。' : '资料已移入回收站。');
    } catch (reason) { setError(libraryFailure(reason)); } finally { if (mounted.current) setBusy(false); }
  }
  async function restoreSelectedNote() {
    if (!selectedReference || selectedReference.kind !== 'note' || busy) return;
    setBusy(true); setError('');
    try {
      const result = await request<{ items: { status: 'succeeded' | 'failed'; error?: string }[] }>('/api/notes/batch', { method: 'POST', body: JSON.stringify({ action: 'restore', items: [{ id: selectedReference.id, baseRevision: selectedReference.revision }] }) });
      if (result.items[0]?.status !== 'succeeded') throw new Error(result.items[0]?.error ?? '笔记未恢复，请刷新后再试。');
      clearPreview(); setRefresh(value => value + 1); setNotice('笔记已恢复，可以在全部资料中打开。');
    } catch (reason) { setError(libraryFailure(reason)); } finally { if (mounted.current) setBusy(false); }
  }
  async function backup() {
    if (busy || uploading) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const bundle = await request<unknown>('/api/library/backup');
      const url = URL.createObjectURL(new Blob([JSON.stringify(bundle)], { type: 'application/json' }));
      const link = document.createElement('a'); link.href = url; link.download = `澄记资料快照-${new Date().toISOString().slice(0, 10)}.json`; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000); setNotice('当前资料快照已准备下载，包含当前笔记正文、附件和资料原件，不含版本历史或会话记忆。请在下载目录确认文件并妥善保管。');
    } catch (reason) { setError(libraryFailure(reason)); } finally { if (mounted.current) setBusy(false); }
  }
  async function restore() {
    if (!restoreFile || busy || uploading) return;
    setBusy(true); setError(''); setNotice('');
    try {
      if (restoreFile.size > 32 * 1024 * 1024) throw new Error('备份文件不能超过 32 MB。');
      const bundle: unknown = JSON.parse(await restoreFile.text());
      const result = await request<{ folderId: string; notes: number; files: number; assets: number }>('/api/library/restore', { method: 'POST', body: JSON.stringify(bundle) });
      setRestoreFile(null); setRefresh(value => value + 1); setNotice(`已恢复到新的独立文件夹：${result.notes} 份笔记、${result.files} 份资料、${result.assets} 个附件。原有内容未覆盖；返回笔记后刷新即可查看。`);
    } catch (reason) { setError(reason instanceof SyntaxError ? '这不是有效的 JSON 备份文件，请重新选择。' : libraryFailure(reason)); } finally { if (mounted.current) setBusy(false); }
  }
  const blocked = busy || uploading || previewLoading;
  return <section className={`library-workspace${restoreFile ? ' is-restoring' : ''}`} role="dialog" aria-modal="true" aria-labelledby="library-title" ref={dialog} onKeyDown={event => {
    if (event.key === 'Escape' && !blocked) { if (restoreFile) setRestoreFile(null); else onClose(); }
    if (event.key !== 'Tab') return;
    const container = event.currentTarget.querySelector<HTMLElement>('[role="alertdialog"]') ?? event.currentTarget;
    const targets = Array.from(container.querySelectorAll<HTMLElement>('button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled)')).filter(element => element.offsetParent !== null);
    const first = targets[0]; const last = targets.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  }}>
    <header className="library-header"><div className="library-heading"><button className="icon-button" aria-label="返回笔记" disabled={blocked} onClick={onClose}><ArrowLeft size={19} /></button><div><h1 id="library-title">资料库</h1><p>保留原件，把可读取的正文带入搜索与 AI 对话。</p></div></div><div className="library-header-actions"><button className="secondary-button" disabled={blocked} onClick={() => void backup()}><Download size={15} />导出资料快照</button><button className="primary-button" disabled={blocked} onClick={() => uploadInput.current?.click()}><Upload size={15} />上传资料</button></div></header>
    {error && <div className="library-notice library-error" role="alert"><span>{error}</span><button className="icon-button" aria-label="关闭资料错误" onClick={() => setError('')}><X size={16} /></button></div>}
    {notice && <p className="library-notice" role="status">{notice}</p>}
    {uploading && <div className="library-upload" role="status"><Loader2 size={16} className="spin" /><span>{uploadProgress===null?'':`传输 ${uploadProgress}%；`}正在上传「{uploadFile?.name}」，原件保存后才会显示为成功。</span><button className="text-button" onClick={() => void cancelUpload()}>取消上传</button></div>}
    {!uploading && retryUpload && uploadFile && <div className="library-upload"><span>「{uploadFile.name}」仍保留在当前页面。请先检查列表，避免重复上传。</span><button className="secondary-button" disabled={busy} onClick={() => void upload(uploadFile)}>重试上传</button></div>}
    <LibraryProcessingControls />
    {checked.length>0&&<div className="library-toolbar"><span>已选 {checked.length} 份</span><select aria-label="批量目标目录" value={batchFolder} onChange={event=>setBatchFolder(event.target.value)} disabled={blocked}><option value="">未分类</option>{folders.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select><button disabled={blocked} onClick={()=>setBatchConfirm('move')}>批量移动</button><button disabled={blocked} onClick={()=>setBatchConfirm(trash?'restore':'trash')}>{trash?'批量恢复':'批量移入回收站'}</button>{batchConfirm&&<><span>确认对所选资料执行 {batchConfirm==='move'?'移动':batchConfirm==='trash'?'移入回收站':'恢复'}？</span><button disabled={blocked} onClick={()=>void batch()}>确认批量操作</button><button onClick={()=>setBatchConfirm(null)}>取消批量操作</button></>}</div>}
    <div className="library-toolbar"><div className="library-tabs" aria-label="搜索方式"><button aria-pressed={searchMode === 'fulltext'} disabled={blocked} onClick={() => changeSearchMode('fulltext')}>全文搜索</button><button aria-pressed={searchMode === 'semantic'} disabled={blocked} onClick={() => changeSearchMode('semantic')}>语义搜索</button></div><div className="library-tabs" aria-label="资料范围"><button aria-pressed={!trash} disabled={blocked} onClick={() => changeCollection(false)}><FolderOpen size={16} />全部资料</button><button aria-pressed={trash} disabled={blocked || searchMode === 'semantic'} onClick={() => changeCollection(true)}><Trash2 size={16} />资料回收站</button></div><label><input type="checkbox" aria-label="只看收藏资料" checked={starred} disabled={blocked || searchMode==='semantic'} onChange={event=>{setStarred(event.target.checked);clearPreview();}} />只看收藏</label><label className="library-filter"><span className="sr-only">资料类型</span><select aria-label="资料类型" value={kind} disabled={blocked} onChange={event => { setKind(event.target.value as MaterialKind | ''); clearPreview(); }}><option value="">所有类型</option><option value="note">笔记</option><option value="file">文档与成果</option><option value="asset" disabled={searchMode === 'semantic'}>图片与音频附件</option></select></label><label className="library-search"><Search size={15} /><input aria-label="搜索资料" placeholder={searchMode === 'semantic' ? '描述想找的意思，例如出门前要带什么' : '搜索名称或已提取正文'} value={query} maxLength={200} disabled={busy} onChange={event => setQuery(event.target.value)} /></label><label className="library-filter"><span className="sr-only">资料文件夹</span><select aria-label="资料文件夹" value={folder} disabled={blocked} onChange={event => setFolder(event.target.value)}><option value="">所有文件夹</option><option value="root">未分类</option>{folders.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label><label className="library-filter"><span className="sr-only">资料排序</span><select aria-label="资料排序" value={sort} disabled={blocked || searchMode === 'semantic'} onChange={event => setSort(event.target.value)}><option value="updated">最近更新</option><option value="name">名称排序</option><option value="starred">收藏优先</option></select></label><button className="icon-button" aria-label="刷新资料列表" disabled={blocked} onClick={() => setRefresh(value => value + 1)}><RotateCcw size={15} /></button></div>
    {searchMode === 'semantic' ? <div className="library-semantic-status"><p>语义搜索仅包含未删除笔记和文档的可读正文，不包含图片或音频附件；按相关性展示最多 20 个片段。</p>{semantic && <p role="status">{semanticIndexMessage(semantic.index)}<span> 模型：{semantic.model}</span></p>}</div> : null}<div className="library-date-filters"><span>更新日期（UTC）</span><label>起始日期<input aria-label="资料更新起始日期" type="date" value={updatedFrom} max={updatedTo || undefined} disabled={blocked} onChange={event => setUpdatedFrom(event.target.value)} /></label><label>截止日期<input aria-label="资料更新截止日期" type="date" value={updatedTo} min={updatedFrom || undefined} disabled={blocked} onChange={event => setUpdatedTo(event.target.value)} /></label>{(updatedFrom || updatedTo) && <button className="text-button" disabled={blocked} onClick={() => { setUpdatedFrom(''); setUpdatedTo(''); }}>清除日期</button>}</div>
    <div className={`library-body${selected || selectedReference || semanticSource ? ' has-preview' : ''}`}>
      <div className="library-list-pane"><div className="library-list-summary"><span>{searchMode === 'semantic' ? '语义相关片段' : trash ? '已删除的资料' : '我的资料'}</span><span>{loading ? '正在读取…' : searchMode === 'semantic' ? `${semantic?.items.length ?? 0} 个片段` : `${items.length}${nextOffset === null ? '' : '+'} 份`}</span></div><div className="library-file-list" aria-label="资料列表" aria-busy={loading}>
        {loading ? <p className="library-empty"><Loader2 size={20} className="spin" />正在读取资料…</p> : searchMode === 'semantic' ? semantic?.items.length ? semantic.items.map(hit => <button key={`${hit.source.kind}:${hit.source.id}:${hit.offset}`} className="library-file-row library-semantic-hit" disabled={blocked || (hit.source.kind === 'note' && !onOpenNote)} aria-label={`打开语义来源 ${hit.source.title}`} onClick={() => openSemanticSource(hit)}><FileText size={20} strokeWidth={1.5} /><span className="library-file-name"><strong>{hit.source.title}</strong><small>{kindLabel(hit.source.kind)} · 来源版本 {hit.source.revision}</small><span className="library-semantic-excerpt">{hit.text}</span></span></button>) : <div className="library-empty"><Search size={30} strokeWidth={1.3} /><h2>{!query.trim() ? '输入你想找的意思' : error ? '语义搜索未完成' : '没有可用的相关片段'}</h2><p>{!query.trim() ? '例如“出门前要带什么”；全文搜索仍可按原词查找。' : error ? '请查看错误提示，或切回全文搜索；不会自动用全文结果冒充语义结果。' : '试着补充描述，或切回全文搜索。索引尚未完整时，请稍后刷新。'}</p></div> : items.length ? items.map(item => <div key={`${item.kind}:${item.id}`} className="library-selectable-row">{item.kind!=='asset'&&<input type="checkbox" aria-label={`选择资料 ${item.title}`} disabled={blocked} checked={checked.some(value=>value.kind===item.kind&&value.id===item.id)} onChange={event=>setChecked(values=>event.target.checked?[...values,item]:values.filter(value=>!(value.kind===item.kind&&value.id===item.id)))} />}<button className={`library-file-row${selected?.id === item.id || selectedReference?.id === item.id ? ' selected' : ''}`} disabled={blocked || (item.kind === 'note' && !onOpenNote)} aria-label={`${item.kind === 'note' ? '打开笔记' : item.kind === 'asset' ? '预览附件' : '预览资料'} ${item.title}`} onClick={() => openMaterial(item)}><FileText size={20} strokeWidth={1.5} /><span className="library-file-name"><strong>{item.title}{item.starred ? ' ★' : ''}</strong>{query && item.excerpt && <span className="library-semantic-excerpt">{item.excerpt}</span>}<small>{kindLabel(item.kind)} · {item.kind === 'asset' ? item.locations.length ? `关联 ${item.locations.length} 份笔记` : '未关联笔记' : item.extraction === 'ready' ? '正文可检索' : '仅保留原件'}<span> · </span>{folders.find(folder => folder.id === item.folderId)?.name ?? (item.folderId ? '恢复的文件夹' : '未分类')}</small></span><span className="library-file-meta">{item.size !== null && <span>{libraryFileSize(item.size)}</span>}<time dateTime={item.updatedAt}>{date.format(new Date(item.updatedAt))}</time></span></button></div>) : <div className="library-empty"><FolderOpen size={30} strokeWidth={1.3} /><h2>{query ? '没有找到匹配资料' : trash ? '回收站为空' : '把参考资料放在这里'}</h2><p>{query ? '试试名称或已提取正文中的词；尚未解析的文件只能按名称查找。' : trash ? '删除的资料会保留在这里，永久删除前仍可恢复。' : '上传文档、表格、图片或代码。原件保留；支持的文本可预览与检索，其他格式可下载。'}</p>{!query && !trash && <button className="secondary-button" disabled={blocked} onClick={() => uploadInput.current?.click()}>选择第一份资料</button>}</div>}
      </div>{nextOffset !== null && !loading && <button className="text-button library-more" disabled={blocked} onClick={() => void more()}>加载更多资料</button>}
      <footer className="library-backup-footer"><span>仅导出当前资料快照，不含版本历史或会话记忆。完整备份请使用桌面端或服务端备份。</span><button className="text-button" disabled={blocked} onClick={() => backupInput.current?.click()}>从资料备份恢复</button></footer></div>
      {semanticSource ? <aside className="library-preview" aria-label="命中版本预览"><header><span>命中来源与版本</span><button className="icon-button" aria-label="关闭命中版本预览" onClick={clearPreview}><X size={17} /></button></header><div className="library-preview-scroll"><h2>{semanticSource.title}</h2><p>查看搜索命中的历史版本与片段，不会自动改开最新内容。</p><SourceCitation key={`${semanticSource.kind}:${semanticSource.id}:${semanticSource.revision}:${semanticSource.offset}`} source={semanticSource} disabled={blocked} openInitially onOpenNote={async id => onOpenNote?.(id)} /></div></aside> : selected ? <aside className="library-preview" aria-label="资料预览"><header><span>原件与正文</span><button className="icon-button" aria-label="关闭资料预览" disabled={busy} onClick={clearPreview}><X size={17} /></button></header><div className="library-preview-scroll"><h2>{selected.name}</h2><dl className="library-details"><div><dt>格式</dt><dd>{selected.mime}</dd></div><div><dt>大小</dt><dd>{libraryFileSize(selected.size)}</dd></div><div><dt>版本</dt><dd>{selected.revision}</dd></div></dl>
        {selected.deletedAt ? <div className="library-trash-actions"><p>资料已在回收站，恢复后可下载与整理。</p><button className="secondary-button" disabled={blocked} onClick={() => void remove('restore')}><RotateCcw size={14} />恢复资料</button>{!confirmDelete ? <button className="text-button library-danger" disabled={blocked} onClick={() => setConfirmDelete(true)}>永久删除</button> : <div className="library-delete-confirm"><p>永久删除「{selected.name}」和原件？此操作无法撤回。</p><button className="secondary-button library-danger" disabled={blocked} onClick={() => void remove('permanent')}>确认永久删除</button><button className="text-button" disabled={blocked} onClick={() => setConfirmDelete(false)}>保留资料</button></div>}</div> : <><a className="secondary-button library-download" href={libraryDownloadPath(selected.id)} download><Download size={14} />下载原件</a><button className="text-button" disabled={blocked} aria-pressed={!!selected.starred} onClick={()=>void toggleFavorite()}>{selected.starred?'取消收藏资料':'收藏资料'}</button><form className="library-metadata-form" onSubmit={event => void saveMetadata(event)}><label>资料名称<input aria-label="资料名称" value={name} maxLength={180} disabled={blocked} onChange={event => setName(event.target.value)} required /></label><label>存放位置<select aria-label="移动资料到文件夹" value={destination} disabled={blocked} onChange={event => setDestination(event.target.value)}><option value="">未分类</option>{folders.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label><div><button className="secondary-button" disabled={blocked || !name.trim() || (name === selected.name && destination === (selected.folderId ?? ''))}>保存资料信息</button><button type="button" className="text-button library-danger" disabled={blocked} onClick={() => void remove('trash')}><Trash2 size={14} />移入回收站</button></div></form></>}
        {!selected.deletedAt&&<LibraryFileProcessing key={`processing-${selected.id}-${selected.revision}`} file={selected} onChange={()=>{setRefresh(value=>value+1);void request<LibraryFile>(`/api/library/files/${selected.id}`).then(setSelected).catch(reason=>setError(libraryFailure(reason)));}} />}
        {!selected.deletedAt && <LibraryVersions key={selected.id} file={selected} onChange={saved => { setSelected(saved); setName(saved.name); setDestination(saved.folderId ?? ''); setRefresh(value => value + 1); }} />}
        {!selected.deletedAt && !previewLoading && <VisualFilePreview key={`${selected.id}:${selected.revision}`} file={selected} />}
        <div className="library-text-heading"><h3>正文预览</h3><span>{previewLoading ? '读取中' : selected.extraction === 'ready' ? '纯文本' : '暂不支持解析'}</span></div>{previewLoading ? <p className="muted">正在读取正文…</p> : selected.extraction === 'ready' ? <pre className="library-text">{selected.text || '正文为空。'}</pre> : <p className="library-extraction-notice">原件已保存，但此格式暂未提取正文。不会把“上传成功”当作“已解析”；请下载原件查看。</p>}
      </div></aside> : selectedReference ? <aside className="library-preview" aria-label="关联资料预览"><header><span>{kindLabel(selectedReference.kind)}与所属笔记</span><button className="icon-button" aria-label="关闭资料预览" disabled={busy} onClick={clearPreview}><X size={17} /></button></header><div className="library-preview-scroll"><h2>{selectedReference.title}</h2>{selectedReference.kind === 'note' ? <><p className="library-extraction-notice">笔记在回收站，恢复后可继续编辑；此处只显示正文摘要。</p><pre className="library-text">{selectedReference.excerpt}</pre><button className="secondary-button" disabled={blocked} onClick={() => void restoreSelectedNote()}>恢复这份笔记</button></> : <><dl className="library-details"><div><dt>格式</dt><dd>{selectedReference.mime}</dd></div><div><dt>大小</dt><dd>{libraryFileSize(selectedReference.size ?? 0)}</dd></div></dl><a className="secondary-button library-download" href={materialDownloadPath('asset', selectedReference.id)} download><Download size={14} />下载附件原件</a><VisualFilePreview asset file={{id:selectedReference.id,name:selectedReference.title,mime:selectedReference.mime,size:selectedReference.size??0,revision:1}} /><div className="library-asset-locations"><h3>所属笔记</h3>{selectedReference.locations.length ? <><p>附件随笔记组织，不会在这里单独移动或删除；最多显示 20 个关联位置。</p>{selectedReference.locations.map(location => <div key={location.id}><span>{location.title}</span>{location.deletedAt ? <small>笔记在回收站，请先恢复笔记。</small> : <button className="text-button" disabled={!onOpenNote || blocked} aria-label={`打开所属笔记 ${location.title}`} onClick={() => onOpenNote?.(location.id)}>打开笔记</button>}</div>)}</> : <p>尚未关联笔记；可能是刚上传、尚未插入的附件。原件仍私有保存。</p>}</div></>}</div></aside> : <div className="library-preview-placeholder"><FileText size={38} strokeWidth={1.1} /><p>选择一份资料，查看正文与原件。</p><small>预览不会执行 HTML、脚本或外部链接。</small></div>}
    </div>
    {restoreFile && <div className="library-restore-confirm" role="alertdialog" aria-labelledby="library-restore-title"><h2 id="library-restore-title">恢复「{restoreFile.name}」？</h2><p>仅选择你信任的澄记资料备份。校验通过后会放入新的独立文件夹，不覆盖现有笔记或资料。</p><div><button className="primary-button" disabled={blocked} onClick={() => void restore()}>校验并恢复备份</button><button className="text-button" disabled={blocked} onClick={() => setRestoreFile(null)}>取消恢复</button></div></div>}
    <input ref={uploadInput} className="sr-only" type="file" aria-label="选择资料文件" disabled={blocked} onChange={event => { const file = event.target.files?.[0]; if (file) void upload(file); event.target.value = ''; }} />
    <input ref={backupInput} className="sr-only" type="file" accept="application/json,.json" aria-label="选择资料备份" disabled={blocked} onChange={event => { setRestoreFile(event.target.files?.[0] ?? null); event.target.value = ''; }} />
  </section>;
}
