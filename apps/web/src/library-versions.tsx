import { useEffect, useRef, useState } from 'react';
import { canEditLibraryText, type LibraryFile, type LibraryVersionDetail, type LibraryVersionPage } from '../../../packages/core/src/library';
import { request } from './api';
import { diffLines } from './document-diff';
import { libraryFailure, libraryFileSize } from './library-state';
import './library-versions.css';

type Props = { file: LibraryFile; onChange(file: LibraryFile): void };
type Draft = { before: string; text: string; baseRevision: number };
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

export function LibraryVersions({ file, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<LibraryVersionPage>({ items: [], nextOffset: null });
  const [selected, setSelected] = useState<LibraryVersionDetail | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [replacement, setReplacement] = useState<File | null>(null);
  const [confirm, setConfirm] = useState<'edit' | 'restore' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [refresh, setRefresh] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const action = useRef(false);
  const epoch = useRef(0);
  const identity = useRef(file.id);
  useEffect(() => {
    epoch.current++;
    if (identity.current !== file.id) {
      identity.current = file.id; action.current = false; setBusy(false);
      setOpen(false); setDraft(null); setSelected(null); setReplacement(null); setConfirm(null); setError(''); setNotice('');
    }
  }, [file.id]);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    request<LibraryVersionPage>(`/api/library/files/${file.id}/versions`, { signal: controller.signal }).then(setPage).catch(reason => { if (!controller.signal.aborted) setError(libraryFailure(reason)); });
    return () => { controller.abort(); };
  }, [open, file.id, file.revision, refresh]);
  useEffect(() => () => { epoch.current++; }, []);

  async function perform(work: () => Promise<void>) {
    if (action.current) return;
    action.current = true; setBusy(true); setError(''); setNotice('');
    const version = epoch.current;
    try { await work(); }
    catch (reason) { if (version === epoch.current) setError(`${libraryFailure(reason)} 当前草稿和原件不会在页面中被丢弃；请核对最新版本后再操作。`); }
    finally { if (version === epoch.current) { action.current = false; setBusy(false); } }
  }
  async function edit() {
    const id = file.id; const version = epoch.current;
    await perform(async () => {
      const source = await request<{ revision: number; text: string }>(`/api/library/files/${id}/source`);
      if (version !== epoch.current) return;
      setDraft({ before: source.text, text: source.text, baseRevision: source.revision }); setSelected(null); setConfirm(null); setOpen(true);
    });
  }
  async function preview(revision: number) {
    const id = file.id; const version = epoch.current;
    await perform(async () => {
      const detail = await request<LibraryVersionDetail>(`/api/library/files/${id}/versions/${revision}`);
      if (version !== epoch.current) return;
      setSelected(detail); setConfirm(null);
    });
  }
  async function save() {
    if (!draft || confirm !== 'edit') return;
    const id = file.id; const version = epoch.current; const savedDraft = draft;
    await perform(async () => {
      const saved = await request<LibraryFile>(`/api/library/files/${id}/content`, { method: 'POST', body: JSON.stringify({ baseRevision: savedDraft.baseRevision, text: savedDraft.text }) });
      if (version !== epoch.current) return;
      onChange(saved); setDraft(null); setConfirm(null); setRefresh(value => value + 1); setNotice('新正文已保存为新版本，原有版本仍可恢复。');
    });
  }
  async function restore() {
    if (!selected || confirm !== 'restore') return;
    const id = file.id; const version = epoch.current; const previous = selected;
    const baseRevision = file.revision;
    await perform(async () => {
      const saved = await request<LibraryFile>(`/api/library/files/${id}/versions/${previous.revision}/restore`, { method: 'POST', body: JSON.stringify({ baseRevision }) });
      if (version !== epoch.current) return;
      onChange(saved); setSelected(null); setConfirm(null); setDraft(null); setRefresh(value => value + 1); setNotice(`已将版本 ${previous.revision} 恢复为新版本 ${saved.revision}，未抹去后续历史。`);
    });
  }
  async function replace() {
    if (!replacement) return;
    const id = file.id; const version = epoch.current; const chosen = replacement; const baseRevision = file.revision;
    await perform(async () => {
      if (chosen.size > 20 * 1024 * 1024) throw new Error('新版本原件不能超过 20 MB。');
      const form = new FormData(); form.append('file', chosen);
      const saved = await request<LibraryFile>(`/api/library/files/${id}/replacement?baseRevision=${baseRevision}`, { method: 'POST', body: form });
      if (version !== epoch.current) return;
      onChange(saved); setReplacement(null); setDraft(null); setSelected(null); setConfirm(null); setRefresh(value => value + 1); setNotice('新版本原件已保存；旧原件仍保留在版本历史。');
    });
  }
  async function more() {
    const offset = page.nextOffset; if (offset === null) return;
    const id = file.id; const version = epoch.current;
    await perform(async () => {
      const next = await request<LibraryVersionPage>(`/api/library/files/${id}/versions?offset=${offset}`);
      if (version !== epoch.current) return;
      setPage(value => ({ items: [...value.items, ...next.items.filter(item => !value.items.some(old => old.revision === item.revision))], nextOffset: next.nextOffset }));
    });
  }
  const dirty = draft !== null && draft.text !== draft.before;
  return <section className="library-versions" aria-label="正文与版本历史">
    <div className="library-version-actions"><button className="secondary-button" type="button" disabled={busy} aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? '收起版本历史' : '版本历史'}</button>{canEditLibraryText(file) && <button className="secondary-button" type="button" disabled={busy || Boolean(draft) || Boolean(replacement)} onClick={() => void edit()}>编辑文件正文</button>}<button className="text-button" type="button" disabled={busy || dirty} onClick={() => input.current?.click()}>上传新版本原件</button></div>
    {error && <p className="library-version-error" role="alert">{error}</p>}{notice && <p className="library-version-notice" role="status">{notice}</p>}
    {draft && <div className="library-file-editor"><h3>编辑原件正文</h3><p>按原始 UTF-8 源码编辑，HTML 和脚本不会在这里执行；保存前可核对差异。</p>{draft.baseRevision !== file.revision && <p role="alert" className="library-version-error">资料已有新版本，当前草稿已保留，不能覆盖新内容。</p>}<label>文件正文<textarea aria-label="编辑文件正文内容" value={draft.text} disabled={busy} maxLength={1024 * 1024} onChange={event => { setDraft({ ...draft, text: event.target.value }); setConfirm(null); }} /></label><div className="library-version-actions"><button className="secondary-button" type="button" disabled={busy || !dirty || draft.baseRevision !== file.revision} onClick={() => setConfirm('edit')}>预览正文差异</button><button className="text-button" type="button" disabled={busy} onClick={() => { setDraft(null); setConfirm(null); }}>放弃当前文件草稿</button>{dirty && <button className="text-button" type="button" disabled={busy} onClick={() => { const url = URL.createObjectURL(new Blob([draft.text], { type: file.mime })); const link = document.createElement('a'); link.href = url; link.download = `草稿-${file.name}`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 10000); }}>下载草稿</button>}</div>{confirm === 'edit' && <div className="library-version-confirm"><h4>确认保存新版本？</h4><div className="library-version-diff" aria-label="文件正文差异">{diffLines(draft.before, draft.text).map((line, index) => <pre className={line.kind} key={index}>{line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '− ' : '  '}{line.text || ' '}</pre>)}</div><button className="primary-button" type="button" disabled={busy || draft.baseRevision !== file.revision} onClick={() => void save()}>确认保存文件新版本</button></div>}</div>}
    {replacement && <div className="library-version-confirm" role="group" aria-label="确认新版本原件"><h3>将「{replacement.name}」作为新版本？</h3><p>当前资料「{file.name}」的旧原件与正文会保留为历史版本，新版本会重新解析。</p><button className="primary-button" type="button" disabled={busy} onClick={() => void replace()}>确认上传新版本</button><button className="text-button" type="button" disabled={busy} onClick={() => setReplacement(null)}>取消新版本</button></div>}
    {open && <div className="library-version-list"><h3>保存的历史版本</h3><p>恢复会新建版本，不删除历史；文本在线编辑上限 1 MB，每份资料最多保留 100 个历史版本。</p>{page.items.map(item => <button className="library-version-row" type="button" disabled={busy} key={item.revision} onClick={() => void preview(item.revision)} aria-label={`预览文件版本 ${item.revision}`}><strong>版本 {item.revision}</strong><span>{item.name}</span><small>{libraryFileSize(item.size)} · {date.format(new Date(item.createdAt))}</small></button>)}{!page.items.length && <p>正在读取版本…</p>}{page.nextOffset !== null && <button className="text-button" type="button" disabled={busy} onClick={() => void more()}>加载更多文件版本</button>}
      {selected && <div className="library-version-preview"><h4>版本 {selected.revision}：{selected.name}</h4><pre>{selected.contentText ?? selected.text ?? '此版本未提取可预览正文，请下载原件查看。'}</pre><div className="library-version-actions"><a className="secondary-button" href={`/api/library/files/${file.id}/versions/${selected.revision}/content`} download>下载此版本原件</a><button className="secondary-button" type="button" disabled={busy || dirty || selected.revision === file.revision} onClick={() => setConfirm('restore')}>恢复到此文件版本</button></div>{confirm === 'restore' && <div className="library-version-confirm"><p>确认用版本 {selected.revision} 替换当前版本 {file.revision}？当前原件仍会保留，可再次恢复。</p><button className="primary-button" type="button" disabled={busy || dirty} onClick={() => void restore()}>确认恢复文件版本</button><button className="text-button" type="button" disabled={busy} onClick={() => setConfirm(null)}>取消恢复版本</button></div>}</div>}
    </div>}
    <input className="sr-only" ref={input} type="file" aria-label="选择新版本原件" disabled={busy} onChange={event => { setReplacement(event.target.files?.[0] ?? null); event.target.value = ''; }} />
  </section>;
}
