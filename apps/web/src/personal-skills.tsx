import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronLeft, Download, Loader2, Pencil, Plus, Trash2, Upload, X } from 'lucide-react';
import type { NoteLookupResult } from '../../../packages/core/src/index';
import { ApiError, errorMessage, request } from './api';
import { GeneratedPreview, generatedPreviewItems, SavedArtifactPreview } from './visual-preview';
import './personal-skills.css';

export type SkillPackage = { id: string; name: string; hash: string; revision: number; installed: boolean; enabled: boolean; automatic: boolean; availability: { available: boolean; reasons: string[] }; updatedAt: string };
export type PersonalSkill = { id: string; name: string; instructions: string; revision: number; updatedAt: string };
export type ContextNote = Pick<NoteLookupResult, 'id' | 'title'> & { kind?: 'note' | 'file' | 'folder' | 'asset' };
const contextKey = (source: ContextNote) => `${source.kind ?? 'note'}:${source.id}`;
const contextKinds = { note: '笔记', file: '文档', folder: '文件夹', asset: '附件' } as const;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type WorkspaceSource = { kind: 'note' | 'file'; id: string; title: string; revision: number; offset?: number; nextOffset?: number | null };
export function workspaceSources(data: unknown): WorkspaceSource[] {
  const found = new Map<string, WorkspaceSource>();
  function visit(value: unknown, depth: number) {
    if (!value || typeof value !== 'object' || depth > 4 || found.size >= 20) return;
    if (Array.isArray(value)) { for (const item of value.slice(0, 20)) visit(item, depth + 1); return; }
    const row = value as Record<string, unknown>;
    if (row.source && typeof row.source === 'object') {
      const source = row.source as Record<string, unknown>;
      if ((source.kind === 'note' || source.kind === 'file') && typeof source.id === 'string' && uuid.test(source.id) && typeof source.title === 'string' && typeof source.revision === 'number' && Number.isSafeInteger(source.revision) && source.revision > 0) found.set(`${source.kind}:${source.id}:${source.revision}:${typeof row.offset === 'number' ? row.offset : ''}`, { kind: source.kind, id: source.id, title: source.title.slice(0, 180), revision: source.revision, ...(typeof row.offset === 'number' && Number.isSafeInteger(row.offset) && row.offset >= 0 && row.offset <= 10_000_000 ? { offset: row.offset } : {}), ...(row.nextOffset === null || typeof row.nextOffset === 'number' && Number.isSafeInteger(row.nextOffset) && row.nextOffset >= 0 && row.nextOffset <= 10_000_000 ? { nextOffset: row.nextOffset as number | null } : {}) });
    }
    if (row.items) visit(row.items, depth + 1);
    if (row.result) visit(row.result, depth + 1);
  }
  visit(data, 0);
  return [...found.values()];
}
export function workspaceOutcome(data: unknown) {
  const outcome = data && typeof data === 'object' ? (data as Record<string, unknown>).outcome : undefined;
  return outcome === 'succeeded' ? '操作已完成' : outcome === 'failed' ? '操作失败' : outcome === 'unknown' ? '执行结果未知' : null;
}

export function download(value: unknown, filename: string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a'); link.href = url; link.download = filename; link.hidden = true;
  document.body.append(link); link.click();
  // Download consumption is asynchronous, especially in loaded/headless browsers.
  // Keep the named anchor and its object URL together until the grace period ends.
  setTimeout(() => { link.remove(); URL.revokeObjectURL(url); }, 60_000);
}

export function TurnResources({ selected, onSelected, skillId, onSkill, packageId = null, onPackage, autoSkill = false, onAutoSkill, materialScope = 'library', onMaterialScope, allowWrites, onAllowWrites, disabled, onManage, refreshKey }: {
  selected: ContextNote[]; onSelected(notes: ContextNote[]): void; skillId: string | null; onSkill(id: string | null): void;
  packageId?: string | null; onPackage?(id: string | null): void; autoSkill?: boolean; onAutoSkill?(value: boolean): void;
  materialScope?: 'library' | 'selected'; onMaterialScope?(value: 'library' | 'selected'): void;
  allowWrites: boolean; onAllowWrites(value: boolean): void; disabled: boolean; onManage(): void; refreshKey: number;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<NonNullable<ContextNote['kind']>>('note');
  const [matches, setMatches] = useState<ContextNote[]>([]);
  const [packages, setPackages] = useState<SkillPackage[]>([]);
  const [skills, setSkills] = useState<PersonalSkill[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void request<PersonalSkill[]>('/api/skills', { signal: controller.signal }).then(setSkills).catch(reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    if (onPackage) void request<SkillPackage[]>('/api/skill-packages', { signal: controller.signal }).then(setPackages).catch(reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, [open, refreshKey, onPackage]);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController(); setLoading(true); setMatches([]); setError('');
    async function find(): Promise<ContextNote[]> {
      const init = { signal: controller.signal };
      if (kind === 'note') return request<NoteLookupResult[]>(`/api/notes/lookup?${new URLSearchParams({ q: query })}`, init);
      if (kind === 'folder') {
        const folders = await request<{ id: string; name: string }[]>('/api/folders', init);
        return folders.filter(folder => folder.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).slice(0, 20).map(folder => ({ id: folder.id, title: folder.name, kind }));
      }
      const page = await request<{ items: ContextNote[] }>(`/api/materials?${new URLSearchParams({ kind, q: query, limit: '20' })}`, init);
      return page.items.map(source => ({ id: source.id, title: source.title, kind }));
    }
    const timer = setTimeout(() => {
      void find().then(value => { if (!controller.signal.aborted) setMatches(value); }).catch(reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, query ? 200 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, query, kind]);
  return <section className="turn-resources" aria-label="本轮资料与方法">
    <button className="text-button resources-toggle" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>资料与方法{selected.length ? ` · ${selected.length} 篇` : ''}{skillId ? ' · 已选 Skill' : ''}{allowWrites ? ' · 已授权整理' : ''}</button>
    {open && <div className="resources-body">
      {onMaterialScope && <label className="resources-label">本轮资料范围<select aria-label="本轮资料范围" value={materialScope} disabled={disabled} onChange={event => onMaterialScope(event.target.value as 'library' | 'selected')}><option value="library">允许查询我的整库（默认）</option><option value="selected">仅限下方选定资料</option></select></label>}
      <p>{materialScope === 'selected' ? `本轮仅限选定的 ${selected.length} 份资料；未选择资料时不能发送。` : '选择的资料是初始参考，本轮仍可查询我的整库。'} 不会变成自动追加对象。</p>
      <div className="context-kinds" aria-label="参考资料类型">{(Object.keys(contextKinds) as (keyof typeof contextKinds)[]).map(value => <button type="button" className="text-button" aria-pressed={kind === value} aria-label={`${contextKinds[value]}参考`} key={value} disabled={disabled} onClick={() => setKind(value)}>{contextKinds[value]}</button>)}</div>
      <label className="resources-label">查找参考资料<input aria-label="查找参考资料" value={query} maxLength={160} onChange={event => setQuery(event.target.value)} placeholder={`搜索${contextKinds[kind]}`} disabled={disabled} /></label>
      <div className="context-selections">{selected.map(note => <button type="button" className="context-selection" key={contextKey(note)} disabled={disabled} aria-label={`移除资料 ${note.title}`} onClick={() => onSelected(selected.filter(item => contextKey(item) !== contextKey(note)))}>{contextKinds[note.kind ?? 'note']} · {note.title}<X size={12} /></button>)}</div>
      <div className="resource-matches" aria-label={kind === 'note' ? '可选参考笔记' : `可选参考${contextKinds[kind]}`}>{loading ? <p role="status">正在查找…</p> : matches.length ? matches.map(note => {
        const checked = selected.some(item => contextKey(item) === contextKey(note));
        return <label key={contextKey(note)}><input type="checkbox" checked={checked} disabled={disabled || (selected.length >= 10 && !checked)} onChange={event => onSelected(event.target.checked ? [...selected, note] : selected.filter(item => contextKey(item) !== contextKey(note)))} /><span>{note.title}</span></label>;
      }) : <p>没有匹配的{contextKinds[kind]}。</p>}</div>
      <small>四类资料合计最多选择 10 份。文件夹仅提供条目导航，不代表已读取全部正文。</small>
      {kind === 'asset' && <p>附件仅提供元数据和所属笔记摘录，不代表已识别图片或音频内容。</p>}
      <label className="resources-label">个人 Skill<select aria-label="本轮个人 Skill" value={skillId ?? ''} disabled={disabled || !!packageId || autoSkill} onChange={event => onSkill(event.target.value || null)}><option value="">不使用 Skill</option>{skills.map(skill => <option value={skill.id} key={skill.id}>{skill.name}</option>)}</select></label>
      {onPackage && <label className="resources-label">本轮 Skill 内容包<select aria-label="本轮 Skill 内容包" value={packageId ?? ''} disabled={disabled || !!skillId || autoSkill} onChange={event => onPackage(event.target.value || null)}><option value="">不使用内容包</option>{packages.filter(item => item.installed).map(item => <option key={item.id} value={item.id} disabled={!item.enabled || !item.availability.available}>{item.name}{!item.enabled ? ' · 已停用' : !item.availability.available ? ` · ${item.availability.reasons.join('；')}` : ''}</option>)}</select></label>}
      {onAutoSkill && <label className="resources-permission"><input type="checkbox" checked={autoSkill} disabled={disabled || !!skillId || !!packageId} onChange={event => onAutoSkill(event.target.checked)} /><span>允许本轮匹配已启用自动调用的内容包（默认关闭）</span></label>}
      <button className="text-button" type="button" disabled={disabled} onClick={onManage}>管理个人 Skill</button>
      <label className="resources-permission"><input type="checkbox" checked={allowWrites} disabled={disabled} onChange={event => onAllowWrites(event.target.checked)} /><span>允许本轮整理资料（创建、改名、移动、回收）</span></label>
      <p>仅本轮有效。关闭时不提供这些整理工具；侧栏关联笔记原有的追加与确认修改规则不变。</p>
      {error && <p className="inline-error" role="alert">{error}</p>}
    </div>}
  </section>;
}

export function SkillPackageManager() {
  const [packages, setPackages] = useState<SkillPackage[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [updating, setUpdating] = useState<SkillPackage | null>(null);
  const [removing, setRemoving] = useState<SkillPackage | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const lock = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    void request<SkillPackage[]>('/api/skill-packages', { signal: controller.signal }).then(setPackages).catch(reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, []);
  async function change(action: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(''); setNotice('');
    try { await action(); setPackages(await request<SkillPackage[]>('/api/skill-packages')); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { lock.current = false; setBusy(false); }
  }
  async function importPackage(file: File) {
    await change(async () => {
      if (file.size > 800_000) throw new Error('Skill 内容包文件不能超过 800 KB。');
      const value: unknown = JSON.parse(await file.text());
      await request(updating ? `/api/skill-packages/${updating.id}` : '/api/skill-packages/import', { method: updating ? 'PATCH' : 'POST', body: JSON.stringify(updating ? { baseRevision: updating.revision, package: value } : value) });
      setNotice(updating ? '内容包已校验并原子更新；历史任务快照不变。' : '内容包已导入，安装后才能使用。'); setUpdating(null);
    });
  }
  return <section className="skill-package-manager" aria-label="Skill 内容包管理"><div className="memory-list-heading"><h3>Skill 内容包</h3><button className="text-button" disabled={busy} onClick={() => { setUpdating(null); input.current?.click(); }}>导入内容包</button></div><p>方法、references 与 assets 作为受限内容保存，导入不执行代码。安装与启停独立，自动匹配默认关闭，缺工具时不能使用。</p><input ref={input} className="sr-only" type="file" accept="application/json,.json" aria-label="选择 Skill 内容包文件" onChange={event => { const file = event.target.files?.[0]; if (file) void importPackage(file); event.target.value = ''; }} />{error && <p className="inline-error" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}{packages.map(item => <article key={item.id} className="personal-memory-item"><h4>{item.name}</h4><small>内容身份 {item.hash.slice(0, 12)} · 修订 {item.revision} · {item.installed ? item.enabled ? '已安装并启用' : '已安装，停用中' : '未安装'}</small>{!item.availability.available && <p>{item.availability.reasons.join('；')}</p>}<div className="memory-actions">{!item.installed ? <button className="text-button" disabled={busy} onClick={() => void change(async () => { await request(`/api/skill-packages/${item.id}/install`, { method: 'POST' }); setNotice('已安装内容包'); })}>安装 {item.name}</button> : <><button className="text-button" disabled={busy} onClick={() => void change(async () => { await request(`/api/skill-packages/${item.id}/installation`, { method: 'PATCH', body: JSON.stringify({ baseRevision: item.revision, enabled: !item.enabled, automatic: item.automatic }) }); })}>{item.enabled ? '停用' : '启用'} {item.name}</button><button className="text-button" disabled={busy || !item.enabled} onClick={() => void change(async () => { await request(`/api/skill-packages/${item.id}/installation`, { method: 'PATCH', body: JSON.stringify({ baseRevision: item.revision, enabled: item.enabled, automatic: !item.automatic }) }); })}>{item.automatic ? '关闭自动匹配' : '开启自动匹配'}</button><button className="text-button" disabled={busy} onClick={() => setRemoving(item)}>卸载 {item.name}</button></>}<button className="text-button" disabled={busy} onClick={() => { setUpdating(item); input.current?.click(); }}>更新 {item.name}</button><button className="text-button" disabled={busy} onClick={() => void change(async () => download(await request(`/api/skill-packages/${item.id}/export`), `${item.name.replace(/[<>:"/\\|?*]/g, '-')}.skill-package.json`))}>导出 {item.name}</button></div>{removing?.id === item.id && <div className="memory-delete-confirm"><p>卸载此包？内容定义与历史运行依据保留，新任务不再加载。</p><button className="text-button" disabled={busy} onClick={() => void change(async () => { await request(`/api/skill-packages/${item.id}/installation`, { method: 'DELETE', body: JSON.stringify({ baseRevision: item.revision }) }); setRemoving(null); })}>确认卸载内容包</button><button className="text-button" disabled={busy} onClick={() => setRemoving(null)}>取消卸载</button></div>}</article>)}</section>;
}

export function PersonalSkills({ onClose }: { onClose(): void }) {
  const [skills, setSkills] = useState<PersonalSkill[]>([]);
  const [name, setName] = useState('');
  const [instructions, setInstructions] = useState('');
  const [editing, setEditing] = useState<PersonalSkill | null>(null);
  const [removing, setRemoving] = useState<PersonalSkill | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const upload = useRef<HTMLInputElement>(null);
  const locked = useRef(false);
  const refresh = useCallback(async () => setSkills(await request<PersonalSkill[]>('/api/skills')), []);
  useEffect(() => {
    const controller = new AbortController();
    void request<PersonalSkill[]>('/api/skills', { signal: controller.signal }).then(setSkills).catch(reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, []);
  function clear() { setEditing(null); setName(''); setInstructions(''); }
  async function change(action: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true; setBusy(true); setError(''); setNotice('');
    try { await action(); await refresh(); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { locked.current = false; setBusy(false); }
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || !instructions.trim()) return;
    await change(async () => {
      await request(editing ? `/api/skills/${editing.id}` : '/api/skills', { method: editing ? 'PATCH' : 'POST', body: JSON.stringify({ name: name.trim(), instructions: instructions.trim(), ...(editing ? { baseRevision: editing.revision } : {}) }) });
      clear(); setNotice('个人 Skill 已保存');
    });
  }
  async function importFile(file: File) {
    await change(async () => {
      if (file.size > 100_000) throw new Error('Skill 文件不能超过 100 KB。');
      await request('/api/skills/import', { method: 'POST', body: JSON.stringify(JSON.parse(await file.text())) });
      setNotice('已导入为新的个人 Skill');
    });
  }
  return <section className="personal-skill-manager" aria-label="个人 Skill 管理">
    <header className="memory-panel-header"><h2>个人 Skill</h2><button className="icon-button" aria-label="返回当前对话" disabled={busy} onClick={onClose}><ChevronLeft size={17} /></button></header>
    <SkillPackageManager />
    <p className="memory-explanation">保存你自己的整理方法，选中后仅用于本轮。Skill 不会授予文件权限，也不会执行脚本。</p>
    {error && <p className="inline-error" role="alert">{error}</p>}{notice && <p className="memory-notice" role="status">{notice}</p>}
    <form className="memory-form" onSubmit={event => void save(event)}><h3>{editing ? '编辑个人 Skill' : '保存一个方法'}</h3><div className="memory-field"><label htmlFor="skill-name">Skill 名称</label><input id="skill-name" value={name} maxLength={120} disabled={busy} onChange={event => setName(event.target.value)} required /></div><div className="memory-field"><label htmlFor="skill-instructions">方法内容</label><textarea id="skill-instructions" rows={6} value={instructions} maxLength={20_000} disabled={busy} onChange={event => setInstructions(event.target.value)} placeholder="例如：先提取各资料的观点，再列出冲突与对应来源。" required /></div><div className="memory-actions"><button className="primary-button" disabled={busy || loading || !name.trim() || !instructions.trim()}>{busy ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}{editing ? '保存 Skill' : '添加 Skill'}</button>{editing && <button type="button" className="text-button" disabled={busy} onClick={clear}>取消编辑</button>}</div></form>
    <div className="memory-list-heading"><h3>我的方法 <span>{skills.length}/100</span></h3><button className="text-button" disabled={busy} onClick={() => upload.current?.click()}><Upload size={13} />导入 Skill</button></div>
    <input ref={upload} className="sr-only" type="file" accept="application/json,.json" aria-label="选择 Skill 文件" onChange={event => { const file = event.target.files?.[0]; if (file) void importFile(file); event.target.value = ''; }} />
    {loading ? <p role="status" className="conversation-empty">正在读取个人 Skill…</p> : !skills.length ? <p className="conversation-empty">还没有保存的方法。</p> : skills.map(skill => <article className="personal-memory-item" key={skill.id}><div className="memory-item-heading"><h4>{skill.name}</h4><div><button className="icon-button" aria-label={`编辑 Skill ${skill.name}`} disabled={busy} onClick={() => { setEditing(skill); setName(skill.name); setInstructions(skill.instructions); setError(''); }}><Pencil size={13} /></button><button className="icon-button" aria-label={`导出 Skill ${skill.name}`} disabled={busy} onClick={() => void change(async () => download(await request(`/api/skills/${skill.id}/export`), `${skill.name.replace(/[<>:"/\\|?*]/g, '-')}.skill.json`))}><Download size={13} /></button><button className="icon-button" aria-label={`删除 Skill ${skill.name}`} disabled={busy} onClick={() => setRemoving(skill)}><Trash2 size={13} /></button></div></div><p>{skill.instructions}</p><small className="muted">版本 {skill.revision}</small>{removing?.id === skill.id && <div className="memory-delete-confirm"><p>确定删除“{skill.name}”吗？历史对话不会删除。</p><div className="memory-actions"><button className="secondary-button" disabled={busy} onClick={() => void change(async () => { await request(`/api/skills/${skill.id}`, { method: 'DELETE', body: JSON.stringify({ baseRevision: removing.revision }) }); setRemoving(null); if (editing?.id === skill.id) clear(); setNotice('个人 Skill 已删除'); })}>确认删除 Skill</button><button className="text-button" disabled={busy} onClick={() => setRemoving(null)}>取消删除</button></div></div>}</article>)}
  </section>;
}

export function sourcePreviewRequest(source: WorkspaceSource, offset = source.offset ?? 0) {
  return `/api/workspace/sources/${source.kind}/${source.id}?${new URLSearchParams({ revision: String(source.revision), offset: String(offset), limit: '4000' })}`;
}
export function SourceCitation({ source, onOpenNote, disabled, openInitially = false }: { source: WorkspaceSource; onOpenNote(id: string): Promise<void>; disabled: boolean; openInitially?: boolean }) {
  const [preview, setPreview] = useState<{ text: string; offset: number; nextOffset: number | null } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => { if (openInitially) void load(); return () => pending.current?.abort(); }, []);
  async function load(offset = source.offset ?? 0) {
    if (busy) return;
    const controller = new AbortController(); pending.current = controller; setBusy(true); setError('');
    try {
      const value = await request<{ source: WorkspaceSource; text: string; offset: number; nextOffset: number | null }>(sourcePreviewRequest(source, offset), { signal: controller.signal });
      if (value.source.id !== source.id || value.source.kind !== source.kind || value.source.revision !== source.revision) throw new Error('引用版本不匹配，未打开最新内容。');
      if (!controller.signal.aborted) setPreview({ text: value.text, offset: value.offset, nextOffset: value.nextOffset });
    } catch (reason) { if (!controller.signal.aborted) setError(reason instanceof ApiError ? reason.message : errorMessage(reason)); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  return <section className="workspace-citation"><button className="workspace-source" type="button" disabled={disabled || busy} onClick={() => void load()}>来源：{source.title} · 版本 {source.revision} · 查看引用片段</button>{source.kind === 'file' && <a className="workspace-source" href={`/api/library/files/${source.id}/versions/${source.revision}/content`} download>下载版本 {source.revision} 原件</a>}{source.kind==='file'&&<SavedArtifactPreview key={`${source.id}:${source.revision}`} source={source} disabled={disabled}/>}{error && <p className="inline-error" role="alert">{error} 无法取得此版本时不会替换成最新内容。</p>}{busy && <p role="status">正在读取引用版本…</p>}{preview && <div className="workspace-source-preview"><strong>版本 {source.revision} · 位置 {preview.offset}</strong><pre>{preview.text}</pre><div>{preview.nextOffset !== null && <button className="text-button" disabled={busy} onClick={() => void load(preview.nextOffset!)}>继续读取该版本</button>}<button className="text-button" onClick={() => { pending.current?.abort(); setBusy(false); setPreview(null); }}>收起引用片段</button>{source.kind === 'note' && <button className="text-button" disabled={disabled} onClick={() => void onOpenNote(source.id)}>另行打开当前笔记</button>}</div></div>}</section>;
}
export function WorkspaceResults({ data, onOpenNote, disabled }: { data: unknown; onOpenNote(id: string): Promise<void>; disabled: boolean }) {
  const previews = generatedPreviewItems(data);
  const sources = workspaceSources(data);
  const outcome = workspaceOutcome(data);
  const error = outcome === '操作失败' && data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' ? data.error : null;
  if (!sources.length && !outcome && !previews.length) return null;
  return <div className="workspace-results">{outcome && <p className="workspace-operation-outcome">{outcome}</p>}{error && <p className="inline-error">{error}</p>}{previews.map((item,index)=><GeneratedPreview key={`${item.previewId??item.name}:${item.index??index}`} item={item} disabled={disabled}/>)}{sources.map(source => <SourceCitation key={`${source.kind}:${source.id}:${source.revision}:${source.offset ?? 0}`} source={source} onOpenNote={onOpenNote} disabled={disabled} />)}</div>;
}

export function WorkspaceReceipts({ requestId, onOpenNote, disabled }: { requestId: string; onOpenNote(id: string): Promise<void>; disabled: boolean }) {
  const [receipts, setReceipts] = useState<unknown[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function load() {
    if (busy) return;
    setBusy(true); setError('');
    try { setReceipts((await request<{ items: { result: unknown }[] }>(`/api/workspace/receipts?${new URLSearchParams({ requestId })}`)).items.map(item => item.result)); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  return <section className="workspace-receipts" aria-label="资料操作回执"><button type="button" className="text-button" disabled={busy} onClick={() => void load()}>核对已完成的资料操作</button>{receipts && (receipts.length ? receipts.map((receipt, index) => <WorkspaceResults key={index} data={receipt} onOpenNote={onOpenNote} disabled={disabled} />) : <p>没有查到已提交的资料操作回执；这不代表回复本身已完成。</p>)}{error && <p className="inline-error" role="alert">{error}</p>}</section>;
}
