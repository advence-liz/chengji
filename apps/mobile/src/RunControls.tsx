import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Text, TextInput, View } from 'react-native';
import type { AgentRun, AgentResume } from '../../../packages/core/src/runs.ts';
import type { Api } from './client.ts';
import { taskLabel } from './conversation-state.ts';
import { Action, message, ui } from './WorkspaceUI.tsx';

export function RunControls({ api, requestId, active, onChanged }: { api: Api; requestId: string; active: boolean; onChanged?(): void }) {
  const [run, setRun] = useState<AgentRun | null>(null); const [answer, setAnswer] = useState('');
  const [reload, setReload] = useState(0);
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false); const [status, setStatus] = useState('');
  const lock = useRef(false); const version = useRef(0); const changed = useRef(onChanged); changed.current = onChanged;
  useEffect(() => {
    if (!active) return;
    const epoch = ++version.current; const controller = new AbortController();
    setRun(null); setAnswer(''); setError('');
    async function load() {
      try {
        const page = await api<{ items: AgentRun[] }>(`/api/runs?requestId=${encodeURIComponent(requestId)}`, { signal: controller.signal });
        if (version.current !== epoch) return;
        const saved = page.items.at(-1) ?? null; setRun(saved); setError('');
        if (saved && !['queued', 'running'].includes(saved.status)) changed.current?.();
      } catch (error) { if (!controller.signal.aborted && version.current === epoch) setError(message(error)); }
    }
    void load(); return () => { version.current++; controller.abort(); };
  }, [active, api, requestId, reload]);
  async function action(body: AgentResume | null) {
    if (!run || lock.current) return; const epoch = version.current; lock.current = true; setBusy(true); setError('');
    try {
      const saved = await api<AgentRun>(`/api/runs/${run.id}/${body ? 'resume' : 'cancel'}`, { method: 'POST', body: JSON.stringify(body ?? {}) });
      if (epoch !== version.current) return;
      setRun(saved); setAnswer(''); setStatus(body ? '已提交决定，等待继续执行；这不代表操作已成功。' : '已请求停止，请刷新核实最终状态。');
      changed.current?.();
    } catch (error) { if (epoch === version.current) setError(message(error)); }
    finally { lock.current = false; if (epoch === version.current) setBusy(false); }
  }
  async function refresh() {
    if (!run || lock.current) return; const epoch = version.current; lock.current = true; setBusy(true);
    try { const saved = await api<AgentRun>(`/api/runs/${run.id}`); if (epoch === version.current) { setRun(saved); changed.current?.(); } }
    catch (error) { if (epoch === version.current) setError(message(error)); }
    finally { lock.current = false; if (epoch === version.current) setBusy(false); }
  }
  useEffect(() => {
    if (!active || !run || !['queued', 'running'].includes(run.status)) return;
    let timer: ReturnType<typeof setTimeout>; const controller = new AbortController(); const id = run.id; let stopped = false;
    async function poll() {
      try { const saved = await api<AgentRun>(`/api/runs/${id}`, { signal: controller.signal }); if (!stopped) { setRun(saved); if (['queued', 'running'].includes(saved.status)) timer = setTimeout(() => void poll(), 2000); else changed.current?.(); } }
      catch (error) { if (!stopped) setError(message(error)); }
    }
    timer = setTimeout(() => void poll(), 2000); return () => { stopped = true; controller.abort(); clearTimeout(timer); };
  }, [active, api, run?.id, run?.status]);
  if (!active || (!run && !error)) return null;
  const pending = run?.pending;
  return <View style={ui.card}><Text style={ui.heading}>执行状态：{run ? taskLabel(run) : '读取失败'}</Text>
    {pending?.value.kind === 'approval' && run?.status === 'waiting_approval' && <><Text selectable style={ui.body}>{pending.value.description}</Text><Text selectable style={ui.caption}>操作：{pending.value.tool}</Text><Text selectable style={ui.body}>{JSON.stringify(pending.value.args, null, 2)}</Text><Text style={ui.caption}>仅批准当前展示的操作。批准不是成功回执；云端资料写入不授予手机或桌面的本地目录权限。</Text><View style={ui.row}><Action label="批准此操作" disabled={busy} onPress={() => void action({ pendingId: pending.id, decision: 'approve' })} /><Action label="拒绝此操作" disabled={busy} onPress={() => void action({ pendingId: pending.id, decision: 'reject' })} /></View></>}
    {pending?.value.kind === 'clarification' && run?.status === 'waiting_input' && <><Text selectable style={ui.body}>{pending.value.question}</Text><TextInput accessibilityLabel="补充信息" multiline value={answer} maxLength={8000} onChangeText={setAnswer} style={ui.input} /><Action label="提交补充信息" disabled={busy || !answer.trim()} onPress={() => void action({ pendingId: pending.id, answer: answer.trim() })} /></>}
    {error && !run && <Action label="重试读取执行状态" onPress={() => setReload(value => value + 1)} />}
    {run && <View style={ui.row}><Action label="刷新执行状态" disabled={busy} onPress={() => void refresh()} />{['queued', 'running', 'waiting_approval', 'waiting_input'].includes(run.status) && <Action label="停止本次执行" disabled={busy} onPress={() => void action(null)} />}</View>}
    {busy && <ActivityIndicator />}{!!status && <Text style={ui.caption}>{status}</Text>}{!!error && <Text accessibilityRole="alert" style={ui.error}>{error}</Text>}{!!run?.error && <Text style={ui.error}>{run.error}</Text>}
  </View>;
}
