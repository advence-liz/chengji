import { useState } from 'react';
import { documentToText, type DocumentNode } from '../../../packages/core/src/index';
import { errorMessage } from './api';
import { validateSelectionProposal, type SelectionProposal, type SelectionSnapshot } from './selection-editing';
import './selection-editing.css';

function preview(nodes: DocumentNode[]): string {
  const text = documentToText({ type: 'doc', content: nodes });
  const media: string[] = [];
  const walk = (node: DocumentNode) => {
    if (node.type === 'image') media.push('图片');
    if (node.type === 'audio') media.push('录音');
    node.content?.forEach(walk);
  };
  nodes.forEach(walk);
  return [text, ...media.map(label => `［${label}附件］`)].filter(Boolean).join('\n') || '（空白内容）';
}

export function SelectionEditing({ snapshot, onGenerate, onAccept, onClose }: {
  snapshot: SelectionSnapshot;
  onGenerate: (snapshot: SelectionSnapshot, instruction: string) => Promise<SelectionProposal>;
  onAccept: (snapshot: SelectionSnapshot, proposal: SelectionProposal) => Promise<void>;
  onClose: () => void;
}) {
  const [instruction, setInstruction] = useState('');
  const [proposal, setProposal] = useState<SelectionProposal | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function generate() {
    setBusy(true); setError(''); setProposal(null);
    try {
      const candidate = await onGenerate(snapshot, instruction.trim());
      if (!validateSelectionProposal(snapshot, candidate)) throw new Error('候选修改超出选中范围或版本不符，未修改笔记。请重新选择。');
      setProposal(candidate);
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function accept() {
    if (!proposal) return;
    setBusy(true); setError('');
    try { await onAccept(snapshot, proposal); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  return <section className="selection-editing" aria-label="局部编辑预览">
    <header><div><h2>只修改选中的内容块</h2><p>已固定版本 {snapshot.baseRevision} 的 {snapshot.anchors.length} 个完整内容块；未选中内容不会替换。</p></div><button type="button" className="text-button" disabled={busy} onClick={onClose}>关闭局部编辑</button></header>
    <p className="selection-hint">文字选区按所在的完整段落、列表或表格处理；确认前不会写入。期间修改笔记会使候选失效。</p>
    <details><summary>查看固定的原始内容</summary>{snapshot.anchors.map(anchor => <pre key={anchor.path.join('.')}>{preview([anchor.before])}</pre>)}</details>
    <form onSubmit={event => { event.preventDefault(); void generate(); }}>
      <label>局部修改要求<textarea aria-label="局部修改要求" value={instruction} maxLength={4000} disabled={busy} placeholder="例如：简化表达，保留事实和附件" onChange={event => { setInstruction(event.target.value); setProposal(null); }} required /></label>
      <button className="secondary-button" disabled={busy || !instruction.trim()}>{busy ? '正在处理…' : '生成局部修改预览'}</button>
    </form>
    {error && <p role="alert" className="selection-error">{error}</p>}
    {proposal && <div className="selection-candidate"><p>{proposal.summary}</p>{proposal.edits.map(edit => <article key={edit.path.join('.')}><h3>内容块 {edit.path.map(index => index + 1).join(' / ')}</h3><div className="selection-comparison"><section><h4>修改前</h4><pre>{preview([edit.before])}</pre></section><section><h4>修改后</h4><pre>{preview(edit.after)}</pre></section></div></article>)}<div className="selection-confirm"><button type="button" className="primary-button" disabled={busy} onClick={() => void accept()}>确认应用局部修改</button><button type="button" className="text-button" disabled={busy} onClick={() => setProposal(null)}>放弃候选</button></div></div>}
  </section>;
}
