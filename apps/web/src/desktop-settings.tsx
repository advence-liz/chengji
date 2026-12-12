import { useEffect, useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import { errorMessage } from './api';

type ModelStatus = { local: boolean; configured: boolean; provider: string; error: string };
declare global {
  interface Window {
    aiNotesDesktop?: {
      modelStatus(): Promise<ModelStatus>;
      saveModelKey(key: string): Promise<ModelStatus>;
      removeModelKey(): Promise<ModelStatus>;
      openFiles(): Promise<void>;
    };
  }
}
export function DesktopSettings({ onClose }: { onClose(): void }) {
  const [status, setStatus] = useState<ModelStatus | null>(null);
  const [key, setKey] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { void window.aiNotesDesktop!.modelStatus().then(setStatus).catch(reason => setError(errorMessage(reason))); }, []);
  async function save(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    const value = key; setKey('');
    try { setStatus(await window.aiNotesDesktop!.saveModelKey(value)); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  async function remove() {
    setBusy(true); setError('');
    try { setStatus(await window.aiNotesDesktop!.removeModelKey()); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  return <div className="desktop-settings-backdrop"><section className="desktop-settings" role="dialog" aria-modal="true" aria-labelledby="desktop-settings-title" onKeyDown={event => { if (event.key === 'Escape' && !busy) onClose(); }}>
    <header className="memory-panel-header"><h2 id="desktop-settings-title">本地模型设置</h2><button className="icon-button" aria-label="关闭模型设置" disabled={busy} onClick={onClose}><X size={18} /></button></header>
    <p>笔记、附件、会话和记忆保存在这台设备。Agent 循环在本机运行，不需要 AI Notes 服务端或 Docker。</p>
    <p>AI 使用 DeepSeek 官方服务；发送消息时，相关内容会发送给 DeepSeek，需联网并可能产生费用。不配置密钥仍可离线使用笔记。</p>
    <p role="status">{status ? status.configured ? 'DeepSeek 已配置' : '尚未配置 DeepSeek' : '正在读取配置…'}</p>
    {(error || status?.error) && <p className="inline-error" role="alert">{error || status?.error}</p>}
    <form onSubmit={event => void save(event)}><div className="memory-field"><label htmlFor="desktop-model-key">DeepSeek API Key</label><input id="desktop-model-key" type="password" autoComplete="off" value={key} maxLength={512} autoFocus disabled={busy} onChange={event => setKey(event.target.value)} /></div><p className="muted">保存在操作系统钥匙串，不写入笔记、配置文件或日志；保存后不会回显。</p><div className="memory-actions"><button className="primary-button" disabled={busy || !status || key.trim().length < 8}>保存到系统钥匙串</button>{status?.configured && <button className="text-button" type="button" disabled={busy} onClick={() => void remove()}>移除密钥并停用 AI</button>}</div></form>
  </section></div>;
}
