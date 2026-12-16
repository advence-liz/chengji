import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, ChevronLeft, Loader2, Pencil, RefreshCw, Trash2 } from 'lucide-react';
import type { ConversationArchivePage, ConversationMessage, ConversationWorkingState, MemorySuggestion, PersonalMemory } from '../../../packages/core/src/index';
import { ApiError, errorMessage, request } from './api';
import './memory-confirmation.css';

export function archiveStatusLabel(status: ConversationMessage['status']) {
  return status === 'waiting_approval' ? '等待确认' : status === 'waiting_input' ? '等待补充信息' : status === 'failed' ? '未完成' : status === 'running' ? '回复中' : '已完成';
}

const resultNames: Record<string, string> = { update_working_state: '查询条件与进度', search_personal_memories: '个人记忆查询', suggest_personal_memory: '个人记忆更新', propose_note_changes: '笔记修改建议' };

function memoryError(reason: unknown) {
  return reason instanceof ApiError ? reason.message : errorMessage(reason);
}

export function PersonalMemories({ onClose }: { onClose(): void }) {
  const [memories, setMemories] = useState<PersonalMemory[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [editing, setEditing] = useState<PersonalMemory | null>(null);
  const [removing, setRemoving] = useState<PersonalMemory | null>(null);
  const locked = useRef(false);
  const mounted = useRef(true);
  const refresh = useCallback(async () => {
    const entries = await request<PersonalMemory[]>('/api/memories');
    if (mounted.current) setMemories(entries);
  }, []);
  useEffect(() => {
    mounted.current = true;
    void refresh().catch(reason => { if (mounted.current) setError(memoryError(reason)); }).finally(() => { if (mounted.current) setLoading(false); });
    return () => { mounted.current = false; };
  }, [refresh]);

  async function change(work: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true; setBusy(true); setError(''); setNotice('');
    try { await work(); await refresh(); }
    catch (reason) { if (mounted.current) setError(memoryError(reason)); }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!key.trim() || !value.trim()) return;
    await change(async () => {
      await request<PersonalMemory>(editing ? `/api/memories/${editing.id}` : '/api/memories', { method: editing ? 'PATCH' : 'POST', body: JSON.stringify({ key: key.trim(), value: value.trim(), ...(editing ? { baseRevision: editing.revision } : {}) }) });
      if (mounted.current) { setKey(''); setValue(''); setEditing(null); setNotice('已保存到个人记忆'); }
    });
  }
  function edit(memory: PersonalMemory) {
    setEditing(memory); setKey(memory.key); setValue(memory.value); setRemoving(null); setError(''); setNotice('');
  }
  const latest = editing && memories.find(memory => memory.id === editing.id);
  return <section className="personal-memory-manager" aria-label="个人记忆管理">
    <header className="memory-panel-header"><h2>个人记忆</h2><button className="icon-button" aria-label="返回当前对话" disabled={busy} onClick={onClose}><ChevronLeft size={17} /></button></header>
    <p className="memory-explanation">助手会自动维护个人记忆：对话中明确说出的长期偏好、更正和忘记请求会在回复完成后自动处理，你可以随时在这里查看、编辑或删除。</p>
    <p className="memory-explanation">不会自动保存密码、密钥或访问令牌。删除记忆不会删除原来的聊天档案。</p>
    {error && <p className="inline-error" role="alert">{error}</p>}
    {notice && <p className="memory-notice" role="status"><Check size={13} />{notice}</p>}
    <form className="memory-form" onSubmit={event => void save(event)}>
      <h3>{editing ? '编辑这条记忆' : '添加一条记忆'}</h3>
      <div className="memory-field"><label htmlFor="memory-key">记忆名称</label><input id="memory-key" value={key} maxLength={80} placeholder="例如：常用出发地" disabled={busy} onChange={event => setKey(event.target.value)} /></div>
      <div className="memory-field"><label htmlFor="memory-value">记忆内容</label><textarea id="memory-value" rows={3} value={value} maxLength={1000} placeholder="例如：上海" disabled={busy} onChange={event => setValue(event.target.value)} /></div>
      <div className="memory-actions"><button className="primary-button" type="submit" disabled={busy || loading || !key.trim() || !value.trim()}>{busy ? <Loader2 size={13} className="spin" /> : null}{editing ? '保存记忆' : '添加记忆'}</button>{editing && <button type="button" className="text-button" disabled={busy} onClick={() => { setEditing(null); setKey(''); setValue(''); setError(''); }}>取消编辑</button>}</div>
      {latest && latest.revision !== editing?.revision && <div className="memory-conflict"><p>列表中已有新版本。你的输入仍保留，请先核对最新内容，再决定是否继续编辑。</p><button type="button" className="text-button" disabled={busy} onClick={() => { setEditing(latest); setError(''); }}>使用最新版本继续编辑</button></div>}
    </form>
    <div className="memory-list-heading"><h3>已保存的信息 <span>{memories.length}/100</span></h3><button className="icon-button" aria-label="刷新记忆列表" disabled={busy} onClick={() => void change(refresh)}><RefreshCw size={14} /></button></div>
    {loading ? <p className="conversation-empty"><Loader2 size={14} className="spin" />正在读取个人记忆…</p> : !memories.length ? <p className="conversation-empty">还没有个人记忆。助手会自动记录你明确表达的长期偏好，你也可以在这里手动添加。</p> : <div className="personal-memory-list">{memories.map(memory => <article className="personal-memory-item" key={memory.id}>
      <div className="memory-item-heading"><h4>{memory.key}</h4><div><button className="icon-button" aria-label={`编辑${memory.key}`} disabled={busy} onClick={() => edit(memory)}><Pencil size={13} /></button><button className="icon-button" aria-label={`删除${memory.key}`} disabled={busy} onClick={() => { setRemoving(memory); setError(''); setNotice(''); }}><Trash2 size={13} /></button></div></div>
      <p>{memory.value}</p>
      {removing?.id === memory.id && <div className="memory-delete-confirm"><p>删除后，新对话不会再读取这条记忆。确定删除“{memory.key}”吗？</p><div className="memory-actions"><button className="secondary-button" disabled={busy} onClick={() => void change(async () => { await request(`/api/memories/${memory.id}`, { method: 'DELETE', body: JSON.stringify({ baseRevision: removing.revision }) }); if (mounted.current) { setRemoving(null); if (editing?.id === memory.id) { setEditing(null); setKey(''); setValue(''); } setNotice('已删除这条记忆'); } })}>确认删除记忆</button><button className="text-button" disabled={busy} onClick={() => setRemoving(null)}>取消删除</button></div></div>}
    </article>)}</div>}
  </section>;
}

export function MemorySuggestionCard({ suggestion, onManage }: { suggestion: MemorySuggestion; onManage(): void }) {
  const forgetting = suggestion.action === 'delete';
  const result = suggestion.result;
  const tag = !result
    ? '历史记忆建议（未执行）'
    : result.status === 'skipped'
      ? forgetting ? '未自动删除' : '未自动保存'
      : result.status === 'unchanged'
        ? forgetting ? '当前没有这条记忆' : '这条记忆已经保存'
        : result.operation === 'deleted'
          ? '已自动删除这条记忆'
          : result.operation === 'updated'
            ? '已自动更新个人记忆'
            : '已自动记住';
  return <section className="memory-suggestion" aria-label="个人记忆更新">
    <span className="tag">{tag}</span>
    <h3>{suggestion.key}</h3>
    {!forgetting && result?.operation === 'updated' && result.previousValue !== undefined
      ? <div className="memory-conflict" aria-label="记忆更新对照"><p><strong>之前</strong>{result.previousValue}</p><p><strong>现在</strong>{suggestion.value}</p></div>
      : <p>{suggestion.value}</p>}
    <small>{suggestion.reason}</small>
    {!result
      ? <p className="memory-explanation">这是旧版本留下的记忆建议，尚未写入个人记忆。如仍需要，可前往个人记忆手动添加。</p>
      : <p className="memory-explanation">{result.message}。{forgetting ? '不会删除原来的聊天和摘要，也不会清除已经出现的回复副本。' : '你可以在个人记忆管理中随时查看、编辑或删除。'}</p>}
    <div className="memory-actions">
      <button className="text-button" onClick={onManage}>管理个人记忆</button>
    </div>
  </section>;
}

export function MemoryRecallCard({ data }: { data: unknown }) {
  if (!data || typeof data !== 'object' || !('memories' in data) || !Array.isArray(data.memories)) return null;
  const entries = data.memories.slice(0, 5);
  const memories = entries.filter((entry): entry is Pick<PersonalMemory, 'key' | 'value'> => Boolean(entry && typeof entry === 'object' && typeof entry.key === 'string' && entry.key.trim() && entry.key.length <= 80 && typeof entry.value === 'string' && entry.value.trim() && entry.value.length <= 1000));
  if (memories.length !== entries.length) return null;
  return <section className="memory-suggestion" aria-label="本轮查询到的个人记忆"><span className="tag">个人记忆查询</span>{memories.length ? memories.map((memory, index) => <div className="memory-conflict" key={index}><p><strong>{memory.key}</strong>{memory.value}</p></div>) : <p>没有匹配的个人记忆。</p>}<p className="memory-explanation">这是本轮查询时的内容，不代表当前仍保存，也不保证回复采用了每一条。</p></section>;
}

export function ConversationInsights({ id, mode, onClose }: { id: string; mode: 'state' | 'archive'; onClose(): void }) {
  const [state, setState] = useState<ConversationWorkingState | null>(null);
  const [items, setItems] = useState<ConversationMessage[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const busy = useRef(false);
  const mounted = useRef(true);
  const load = useCallback(async (next?: string, signal?: AbortSignal) => {
    if (busy.current) return;
    busy.current = true; setLoading(true); setError('');
    try {
      if (mode === 'state') {
        const value = await request<ConversationWorkingState | null>(`/api/conversations/${id}/working-state`, { signal });
        if (mounted.current) setState(value);
      } else {
        const page = await request<ConversationArchivePage>(`/api/conversations/${id}/archive${next ? `?cursor=${encodeURIComponent(next)}` : ''}`, { signal });
        if (mounted.current) { setItems(previous => next ? [...page.items.filter(entry => !previous.some(item => item.id === entry.id)), ...previous] : page.items); setCursor(page.nextCursor); }
      }
    } catch (reason) { if (mounted.current) setError(errorMessage(reason)); }
    finally { busy.current = false; if (mounted.current) setLoading(false); }
  }, [id, mode]);
  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void load(undefined, controller.signal);
    return () => { mounted.current = false; controller.abort(); };
  }, [load]);
  return <section className="conversation-insights" aria-label={mode === 'state' ? '本次对话工作状态' : '完整对话档案'}><header className="memory-panel-header"><h2>{mode === 'state' ? '本次对话状态' : '完整对话档案'}</h2><button className="icon-button" aria-label="返回当前对话" onClick={onClose}><ChevronLeft size={17} /></button></header>
    <p className="memory-explanation">{mode === 'state' ? '摘要只帮助续聊，可能压缩部分细节。完整消息可在档案中回看；这些状态不会自动成为个人记忆。' : '完整原始消息按时间排列，每次读取 50 条。摘要不会删除这里的记录。'}</p>
    {error && <div className="memory-load-error"><p className="inline-error" role="alert">{error}</p><button className="text-button" disabled={loading} onClick={() => void load()}>重新读取</button></div>}
    {mode === 'state' ? state ? <div className="working-state-content"><h3>当前查询条件</h3>{Object.keys(state.conditions).length ? <dl>{Object.entries(state.conditions).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl> : <p>还没有需要跟踪的查询条件。</p>}<h3>任务进度</h3><p>{state.progress || '尚未记录任务进度。'}</p><h3>较早对话摘要</h3><p>{state.summary || '最近五轮仍保留原文，暂时不需要摘要。'}</p><p className="memory-explanation">工作状态中的最近五轮：{new Set(state.recent.map(entry => entry.requestId)).size} 轮</p></div> : !loading && !error && <p className="conversation-empty">这段对话尚未形成工作状态。完成一次回复后可在这里查看。</p> : <><div className="archive-toolbar">{cursor && <button className="secondary-button" disabled={loading} onClick={() => void load(cursor)}>加载更早消息</button>}</div><div className="archive-messages">{items.map(message => <article key={message.id} className={`conversation-message ${message.role}`}><div className="message-meta"><strong>{message.role === 'user' ? '你' : 'AI 助手'}</strong><span>{archiveStatusLabel(message.status)}</span></div><div className="message-text">{message.content || message.error || '正在等待回复'}</div>{message.error && message.content && <p className="inline-error">{message.error}</p>}{message.proposal && <p className="memory-explanation">修改建议：{message.proposal.summary}（{message.proposal.status === 'accepted' ? '已应用' : message.proposal.status === 'rejected' ? '已拒绝' : '待确认'}）</p>}{message.businessResults?.map((result, index) => <details className="archive-result" key={index}><summary>业务结果：{resultNames[result.tool] ?? result.tool}</summary><pre>{JSON.stringify({ query: result.query, data: result.data }, null, 2)}</pre></details>)}</article>)}</div>{!items.length && !loading && !error && <p className="conversation-empty">还没有消息档案。</p>}</>}
    {loading && <p className="conversation-empty" role="status"><Loader2 size={14} className="spin" />正在读取…</p>}
  </section>;
}
