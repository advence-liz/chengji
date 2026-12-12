import { useEffect, useId, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import type { NoteLookupResult } from '../../../packages/core/src/index';
import { errorMessage, request } from './api';
import './note-switcher.css';

type Lookup = { query: string; items: NoteLookupResult[]; error?: string };

export function NoteSwitcher({ disabled, onSelect, onOpened }: { disabled: boolean; onSelect: (note: NoteLookupResult) => Promise<boolean>; onOpened: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const selecting = useRef(false);
  const openedNote = useRef(false);
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [index, setIndex] = useState(0);
  const [selectionFailed, setSelectionFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const listId = useId();
  const titleId = useId();
  const query = value.trim();
  const result = lookup?.query === query ? lookup : null;
  const items = result?.items ?? [];
  const selected = items[index];

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (disabled || event.defaultPrevented || event.isComposing || event.repeat || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k') return;
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
      event.preventDefault();
      dialog.current?.showModal();
      setOpen(true);
      input.current?.focus();
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [disabled]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ q: query });
      void request<NoteLookupResult[]>(`/api/notes/lookup?${params}`, { signal: controller.signal }).then(items => {
        if (!controller.signal.aborted) setLookup({ query, items });
      }).catch((reason: unknown) => {
        if (!controller.signal.aborted) setLookup({ query, items: [], error: errorMessage(reason) });
      });
    }, query ? 160 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, query, retry]);

  async function choose(note: NoteLookupResult) {
    if (disabled || selecting.current) return;
    selecting.current = true;
    setSelectionFailed(false);
    try {
      if (await onSelect(note)) { openedNote.current = true; dialog.current?.close(); }
      else setSelectionFailed(true);
    } finally { selecting.current = false; }
  }

  return <>
    <button type="button" className="icon-button note-switcher-trigger" aria-label="快速查找笔记" aria-keyshortcuts="Control+K Meta+K" title="快速查找笔记（⌘ / Ctrl + K）" disabled={disabled} onClick={() => { dialog.current?.showModal(); setOpen(true); input.current?.focus(); }}><Search size={17} /></button>
    <dialog ref={dialog} className="note-switcher" aria-labelledby={titleId} onCancel={event => { if (selecting.current) event.preventDefault(); }} onClose={() => { setOpen(false); setValue(''); setLookup(null); setIndex(0); setSelectionFailed(false); if (openedNote.current) { openedNote.current = false; onOpened(); } }}>
      <header><h2 id={titleId}>快速查找笔记</h2><button type="button" className="icon-button" aria-label="关闭快速查找" disabled={disabled} onClick={() => dialog.current?.close()}><X size={17} /></button></header>
      <input ref={input} type="search" role="combobox" aria-label="搜索所有笔记" aria-autocomplete="list" aria-expanded={items.length > 0} aria-controls={listId} aria-activedescendant={selected ? `${listId}-${index}` : undefined} maxLength={160} placeholder="输入标题或正文关键词" value={value} readOnly={disabled} onChange={event => { const next = event.target.value; setValue(next); if (next.trim() !== query) { setLookup(null); setIndex(0); } setSelectionFailed(false); }} onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape') { event.preventDefault(); if (!selecting.current) dialog.current?.close(); return; }
        if (event.key === 'Enter') { event.preventDefault(); if (selected) void choose(selected); }
        if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && items.length) {
          event.preventDefault();
          const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
          setIndex(next);
          document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: 'nearest' });
        }
      }} />
      <p className="switcher-caption">{query ? '搜索结果' : '最近更新'}</p>
      <ul id={listId} role="listbox" aria-label="匹配的笔记" aria-busy={!result}>
        {items.map((note, i) => <li key={note.id} id={`${listId}-${i}`} role="option" aria-selected={i === index} aria-disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={() => void choose(note)}>{note.title}</li>)}
      </ul>
      {result?.error ? <p role="alert">{result.error} <button type="button" className="text-button" onClick={() => { setLookup(null); setRetry(n => n + 1); input.current?.focus(); }}>重试查找</button></p> : <p role="status">{!result ? '正在查找…' : items.length === 0 ? (query ? '没有找到匹配的笔记。' : '还没有笔记。') : ''}</p>}
      {selectionFailed && <p role="alert">未能打开笔记，当前草稿未被切换。关闭查找可查看详情，也可以重试。</p>}
      <footer>↑ ↓ 选择 · Enter 打开 · Esc 关闭</footer>
    </dialog>
  </>;
}
