import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, Text, View } from 'react-native';
import type { BackgroundTask, BackgroundTaskPage } from '../../../packages/core/src/tasks.ts';
import type { Api } from './client.ts';
import { taskLabel } from './conversation-state.ts';
import { RunControls } from './RunControls.tsx';
import { Action, message, ui } from './WorkspaceUI.tsx';

export function TaskScreen({ api, onClose, onOpenConversation }: { api: Api; onClose(): void; onOpenConversation(id: string): void }) {
  const [page, setPage] = useState<BackgroundTaskPage>({ items: [], nextOffset: null }); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const lock = useRef(false); const mounted = useRef(true);
  const load = useCallback(async (signal?: AbortSignal) => { const saved = await api<BackgroundTaskPage>('/api/tasks?limit=30', { signal }); if (mounted.current && !signal?.aborted) setPage(current => ({ items: [...saved.items, ...current.items.filter(item => !saved.items.some(row => row.id === item.id))], nextOffset: current.items.length > 30 ? current.nextOffset : saved.nextOffset })); }, [api]);
  useEffect(() => { mounted.current = true; const controller = new AbortController(); let timer: ReturnType<typeof setTimeout>;
    async function poll() { try { await load(controller.signal); if (!controller.signal.aborted) setError(''); } catch (error) { if (!controller.signal.aborted) setError(message(error)); } if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 3000); }
    void poll(); return () => { mounted.current = false; controller.abort(); clearTimeout(timer); };
  }, [load]);
  async function run(action: () => Promise<void>) { if (lock.current) return; lock.current = true; setBusy(true); setError(''); try { await action(); } catch (error) { if (mounted.current) setError(message(error)); } finally { lock.current = false; if (mounted.current) setBusy(false); } }
  async function control(task: BackgroundTask, action: 'cancel' | 'retry') { await api(`/api/tasks/${task.id}/${action}`, { method: 'POST', body: '{}' }); await load(); }
  return <ScrollView style={ui.screen} contentContainerStyle={ui.content}><View style={ui.row}><Text style={ui.title}>后台任务</Text><Action label="返回对话" onPress={onClose} /></View><Text style={ui.caption}>离开后云端仍可运行。请求停止不等于已经停止；审批、补充信息和最终结果均以服务端状态为准。</Text><Action label="刷新后台任务" disabled={busy} onPress={() => void run(() => load())} />
    {busy && <ActivityIndicator />}{!!error && <Text accessibilityRole="alert" style={ui.error}>{error}</Text>}{!page.items.length && <Text style={ui.body}>暂无后台任务，可在对话输入后选择“后台执行”。</Text>}
    {page.items.map(task => <View key={task.id} style={ui.card}><Text selectable style={ui.heading}>{task.input.content}</Text><Text style={ui.body}>{taskLabel(task)} · 尝试 {task.attempt}</Text><Text style={ui.caption}>更新时间：{new Date(task.updatedAt).toLocaleString()}</Text>{task.error && <Text selectable style={ui.error}>{task.error}</Text>}{task.result !== null && <Text selectable style={ui.body}>{JSON.stringify(task.result, null, 2)}</Text>}
      <View style={ui.row}><Action label="打开任务对话" onPress={() => onOpenConversation(task.conversationId)} />{['queued', 'running', 'waiting_approval', 'waiting_input'].includes(task.status) && <Action label="请求停止任务" disabled={busy || task.cancelRequested} onPress={() => void run(() => control(task, 'cancel'))} />}{['failed', 'cancelled'].includes(task.status) && <Action label="按原参数重试任务" disabled={busy} onPress={() => void run(() => control(task, 'retry'))} />}</View>
      {['waiting_approval', 'waiting_input'].includes(task.status) && <RunControls key={task.activeRequestId ?? task.requestId} api={api} requestId={task.activeRequestId ?? task.requestId} active onChanged={() => void run(() => load())} />}
    </View>)}
    {page.nextOffset !== null && <Action label="加载更多任务" disabled={busy} onPress={() => void run(async () => { const next = await api<BackgroundTaskPage>(`/api/tasks?limit=30&offset=${page.nextOffset}`); if (mounted.current) setPage(current => ({ items: [...current.items, ...next.items.filter(item => !current.items.some(row => row.id === item.id))], nextOffset: next.nextOffset })); })} />}
  </ScrollView>;
}
