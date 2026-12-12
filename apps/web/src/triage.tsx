import { useEffect, useRef, useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import { triageResultSchema, type TriageResult } from '../../../packages/core/src/triage';
import { ApiError, request } from './api';
import './triage.css';

const categories: Record<TriageResult['category'], string> = { support: '技术支持', feedback: '产品反馈', other: '其他' };

export function TriageTool() {
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TriageResult | null>(null);
  const [error, setError] = useState('');
  useEffect(() => () => { pending.current?.abort(); pending.current = null; }, []);

  function reset() {
    pending.current?.abort();
    pending.current = null;
    setText(''); setBusy(false); setResult(null); setError('');
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || !text.trim()) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true); setResult(null); setError('');
    try {
      const value = await request<unknown>('/api/agents/triage', { method: 'POST', body: JSON.stringify({ text }), signal: controller.signal });
      const classification = triageResultSchema.safeParse(value);
      if (pending.current !== controller) return;
      if (classification.success) setResult(classification.data);
      else setError('服务没有返回有效分类，请重试。');
    } catch (reason) {
      if (pending.current === controller) setError(reason instanceof ApiError ? reason.message : '分类未完成，请检查连接后重试。');
    } finally {
      if (pending.current === controller) { pending.current = null; setBusy(false); }
    }
  }

  return <>
    <button className="nav-item" onClick={() => dialog.current?.showModal()}>请求分流</button>
    <dialog ref={dialog} className="triage-dialog" aria-labelledby="triage-title" onClose={reset}>
      <header><div><h2 id="triage-title">请求分流</h2><p>根据你提交的文本给出分类和优先级，不读取或修改笔记。</p></div><button className="icon-button" aria-label="关闭" onClick={() => dialog.current?.close()}><X size={18} /></button></header>
      <form onSubmit={event => void submit(event)}>
        <label htmlFor="triage-input">请求内容</label>
        <textarea id="triage-input" value={text} onChange={event => { setText(event.target.value); setResult(null); setError(''); }} maxLength={4000} placeholder="例如：所有团队成员都无法登录。" required disabled={busy} autoFocus />
        <button className="primary-button" disabled={busy || !text.trim()}>{busy ? '正在分类…' : '开始分类'}</button>
      </form>
      {error && <p className="triage-error" role="alert">{error}</p>}
      <div role="status">{result && <dl className="triage-result"><div><dt>分类</dt><dd>{categories[result.category]}</dd></div><div><dt>优先级</dt><dd className={result.priority === 'urgent' ? 'triage-urgent' : undefined}>{result.priority === 'urgent' ? '紧急' : '普通'}</dd></div><div><dt>摘要</dt><dd>{result.summary}</dd></div></dl>}</div>
    </dialog>
  </>;
}
