import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, Clock3, Loader2, RefreshCw, Square } from 'lucide-react';
import type { BackgroundTask, BackgroundTaskPage, BackgroundTaskEvent, BackgroundTaskFollowup, BackgroundTaskWorker, TaskPlan } from '../../../packages/core/src/tasks';
import { WorkspaceReceipts } from './personal-skills';
import { errorMessage, request } from './api';
import './background-tasks.css';

export const taskIsActive = (task: Pick<BackgroundTask, 'status'>) => ['queued','running','waiting_approval','waiting_input'].includes(task.status);
export function taskStatusLabel(task: Pick<BackgroundTask, 'status' | 'cancelRequested'>) {
  if (task.status === 'queued') return '已排队，尚未处理';
  if (task.status === 'running') return task.cancelRequested ? '已请求取消，等待执行停止' : '正在处理';
  if (task.status === 'waiting_approval') return '等待你确认操作';
  if (task.status === 'waiting_input') return '等待你补充信息';
  if (task.status === 'unknown') return '执行结果待核查';
  return task.status === 'completed' ? '已完成' : task.status === 'cancelled' ? '已取消' : '执行失败';
}
export const shouldPollTasks = (tasks: Pick<BackgroundTask, 'status'>[], visible: boolean) => visible && tasks.some(taskIsActive);
const date = (value: string) => new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(value));

export function TaskPlanDetails({ plan }: { plan: TaskPlan }) {
  const labels = { pending:'待执行',in_progress:'正在执行',completed:'Agent 标记完成',failed:'Agent 标记未完成' };
  return <section aria-label="Agent 任务计划"><h3>{plan.title}</h3><p className="task-explanation">这是 Agent 报告的工作状态，不是操作回执；资料是否已保存、回复是否成功请核对下方实际结果。</p><ol>{plan.steps.map(step=><li key={step.id}>{step.title} · {labels[step.status]}</li>)}</ol></section>;
}

export function TaskWorkerDetails({ workers, requestId, activeRequestId }: { workers: BackgroundTaskWorker[]; requestId: string; activeRequestId?: string }) {
  if (!workers.length) return null;
  const labels = { running: '正在执行', completed: 'Worker 已完成', failed: 'Worker 未完成', cancelled: 'Worker 已取消' };
  return <section aria-label="Worker 执行"><h3>Worker 执行</h3><p className="task-explanation">Worker 结果供 Master 汇总，不代表资料已保存；请核对实际操作回执和最终回复。</p><ol>{workers.map(worker => <li key={`${worker.requestId}:${worker.workerId}`}>
    <p>{worker.requestId === requestId ? '原始请求' : worker.requestId === activeRequestId ? '当前追加要求' : '先前追加要求'} · {labels[worker.status]} · <time dateTime={worker.startedAt}>{date(worker.startedAt)}</time></p>
    {worker.summary && <p className="task-explanation">{worker.summary}</p>}{worker.errorCode && <p className="task-explanation">{worker.errorCode}</p>}
  </li>)}</ol></section>;
}

function TaskTimeline({task,onChanged,onOpenConversation}:{task:BackgroundTask;onChanged():void;onOpenConversation(id:string):Promise<void>}) {
  const [open,setOpen]=useState(false);
  const [events,setEvents]=useState<BackgroundTaskEvent[]>([]);
  const [followups,setFollowups]=useState<BackgroundTaskFollowup[]>([]);
  const [outcome,setOutcome]=useState<BackgroundTask|null>(null);
  const [content,setContent]=useState(''); const [busy,setBusy]=useState(false); const [error,setError]=useState('');
  const pending=useRef<{id:string;content:string}|null>(null);
  useEffect(()=>{
    if(!open) return;
    const controller=new AbortController(); let timer:ReturnType<typeof setTimeout>|undefined; let cursor=0;
    const read=async()=>{
      try {
        const page=await request<{items:BackgroundTaskEvent[];nextCursor:number|null}>(`/api/tasks/${task.id}/events?after=${cursor}`,{signal:controller.signal});
        if(controller.signal.aborted) return;
        if(page.items.length) { cursor=page.items.at(-1)!.id; setEvents(previous=>[...previous,...page.items.filter(item=>!previous.some(old=>old.id===item.id))].sort((left,right)=>left.id-right.id).slice(-500)); }
        const additional=await request<{items:BackgroundTaskFollowup[]}>(`/api/tasks/${task.id}/followups`,{signal:controller.signal});
        const detail=await request<BackgroundTask>(`/api/tasks/${task.id}`,{signal:controller.signal});
        if(!controller.signal.aborted) {setOutcome(detail);setFollowups(additional.items);setError('');}
        if(!controller.signal.aborted && (taskIsActive(task) || page.nextCursor!==null)) timer=setTimeout(()=>void read(),page.nextCursor!==null?0:2000);
      } catch(reason) {if(!controller.signal.aborted)setError(errorMessage(reason));}
    };
    void read(); return()=>{controller.abort();if(timer)clearTimeout(timer);};
  },[open,task.id,task.status]);
  async function submit(){
    if(busy || !content.trim())return;setBusy(true);setError('');
    const value=pending.current?.content===content.trim()?pending.current:{id:crypto.randomUUID(),content:content.trim()};pending.current=value;
    try { const accepted=await request<BackgroundTaskFollowup>(`/api/tasks/${task.id}/followups`,{method:'POST',body:JSON.stringify(value)});setFollowups(old=>old.some(item=>item.id===accepted.id)?old:[...old,accepted]);setContent('');pending.current=null;onChanged(); }
    catch(reason){setError(errorMessage(reason));}finally{setBusy(false);}
  }
  return <div className="task-timeline"><button className="text-button" onClick={()=>setOpen(value=>!value)}>{open?'收起任务详情':'查看计划、步骤与追加要求'}</button>{open && <>
    <TaskWorkerDetails workers={outcome?.workers ?? task.workers ?? []} requestId={task.requestId} activeRequestId={outcome?.activeRequestId ?? task.activeRequestId}/>
    {(outcome?.plan ?? task.plan) && <TaskPlanDetails plan={(outcome?.plan ?? task.plan)!}/>}
    {outcome && <p>操作结果：{outcome.executionOutcome==='succeeded'?'任务完成':outcome.executionOutcome==='partial'?'已有操作成功，仍需核查':outcome.executionOutcome==='not_started'?'尚未开始':'结果待核查'} · 已确认成功回执 {outcome.successfulOperations??0} 项 · 回复：{outcome.replyStatus==='completed'?'已完成':outcome.replyStatus==='failed'?'未完成':'处理中或等待确认'}</p>}
    <ol aria-label="任务事件时间线">{events.map(event=><li key={event.id}><time dateTime={event.createdAt}>{date(event.createdAt)}</time> · {event.kind==='status'?taskStatusLabel({status:event.text as BackgroundTask['status'],cancelRequested:false}):event.text}</li>)}</ol>
    {followups.map(item=><p key={item.id}>追加要求：{item.content} · {item.status==='completed'?'已处理':item.status==='running'?'正在处理':item.status==='queued'?'已受理，等待处理':item.status==='cancelled'?'已取消':'未完成'}{item.error?` · ${item.error}`:''}</p>)}
    {(taskIsActive(task) || task.status==='completed') && !task.cancelRequested && <form onSubmit={event=>{event.preventDefault();void submit();}}><label>向原任务追加要求<textarea maxLength={8000} value={content} disabled={busy} onChange={event=>setContent(event.target.value)}/></label><button className="text-button" disabled={busy || !content.trim()} type="submit">追加到原任务</button><small>保留原始请求；在当前执行结束后的安全边界处理，不打断正在进行的操作。</small></form>}
    {['failed','cancelled','unknown'].includes(task.status) && <WorkspaceReceipts requestId={task.activeRequestId??task.requestId} onOpenNote={()=>onOpenConversation(task.conversationId)} disabled={busy}/>}
    {error && <p className="inline-error" role="alert">{error}</p>}
  </>}</div>;
}

export function BackgroundTasks({ onClose, onOpenConversation }: { onClose(): void; onOpenConversation(id: string): Promise<void> }) {
  const [items, setItems] = useState<BackgroundTask[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [retryReview,setRetryReview]=useState<{id:string;count:number}|null>(null);
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible');
  const reading = useRef(false);
  const mutating = useRef(false);
  const mounted = useRef(true);
  const load = useCallback(async (offset = 0, signal?: AbortSignal) => {
    if (reading.current) return;
    reading.current = true;
    try {
      const page = await request<BackgroundTaskPage>(`/api/tasks?${new URLSearchParams({ limit: '20', offset: String(offset) })}`, { signal });
      if (!mounted.current || signal?.aborted) return;
      setItems(previous => offset ? [...previous, ...page.items.filter(item => !previous.some(old => old.id === item.id))] : page.items);
      setNextOffset(page.nextOffset); setError('');
    } catch (reason) { if (mounted.current && !signal?.aborted) setError(errorMessage(reason)); }
    finally { reading.current = false; if (mounted.current && !signal?.aborted) setLoading(false); }
  }, []);
  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void load(0, controller.signal);
    const changed = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', changed);
    return () => { mounted.current = false; controller.abort(); document.removeEventListener('visibilitychange', changed); };
  }, [load]);
  const polling = shouldPollTasks(items, visible);
  useEffect(() => {
    if (!polling) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await load(0, controller.signal);
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 2000);
    };
    timer = setTimeout(() => void poll(), 2000);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [polling, load]);
  async function change(task: BackgroundTask, action: 'cancel' | 'retry') {
    if (mutating.current) return;
    mutating.current = true; setBusy(task.id); setError('');
    try {
      if(action==='retry' && retryReview?.id!==task.id) {
        const receipts=await request<{items:unknown[]}>(`/api/workspace/receipts?${new URLSearchParams({requestId:task.activeRequestId??task.requestId})}`);
        if(mounted.current)setRetryReview({id:task.id,count:receipts.items.length});
        return;
      }
      const updated = await request<BackgroundTask>(`/api/tasks/${task.id}/${action}`, { method: 'POST' });
      if (mounted.current) setItems(previous => previous.map(item => item.id === updated.id ? updated : item));
    } catch (reason) { if (mounted.current) setError(errorMessage(reason)); }
    finally { mutating.current = false; if (mounted.current) setBusy(null); }
  }
  return <section className="background-task-manager" aria-label="后台任务列表">
    <header className="memory-panel-header"><h2>后台任务</h2><button className="icon-button" aria-label="返回当前对话" onClick={onClose}><ChevronLeft size={17} /></button></header>
    <p className="memory-explanation">排队只表示已受理，尚未开始处理。可以离开页面后再回来查看；追加要求保留在原任务，在安全执行边界继续处理。</p>
    <div className="task-list-toolbar"><button className="text-button" disabled={loading} onClick={() => { setLoading(true); void load(); }}><RefreshCw size={13} />刷新任务</button><span>每项保留原请求与授权</span></div>
    {error && <p className="inline-error" role="alert">{error}</p>}
    {loading && !items.length ? <p className="conversation-empty" role="status"><Loader2 size={14} className="spin" />正在读取任务…</p> : !items.length && !error ? <p className="conversation-empty">还没有后台任务。发送前勾选“后台执行”即可排队。</p> : <div className="background-task-list">{items.map(task => <article className={`background-task ${task.status}`} key={task.id} aria-label={`后台任务 ${task.input.content}`}>
      <div className="task-state-row"><span className="task-state" role="status">{task.status === 'running' ? <Loader2 size={13} className="spin" /> : task.status === 'queued' ? <Clock3 size={13} /> : null}{taskStatusLabel(task)}</span><span>第 {task.attempt} 次执行</span></div>
      <p className="task-request">{task.input.content}</p>
      <time dateTime={task.createdAt}>{date(task.createdAt)}</time>
      {task.status === 'running' && <p className="task-explanation">处理中；进度以任务详情中的实际步骤事件为准。</p>}
      <TaskTimeline task={task} onChanged={()=>void load()} onOpenConversation={onOpenConversation}/>
      {retryReview?.id===task.id && <p className="task-explanation">已查到 {retryReview.count} 项已提交操作回执。请在任务详情或会话核对具体结果后确认重试；没有回执不代表没有副作用。</p>}
      {task.error && <p className="task-error">{task.error}</p>}
      {task.cancelRequested && task.status === 'running' && <p className="task-explanation">取消请求已保存，须等执行停止才会显示“已取消”。已提交的资料操作不会自动回滚。</p>}
      <div className="task-actions">{taskIsActive(task) ? <button className="text-button" disabled={busy !== null || task.cancelRequested} onClick={() => void change(task, 'cancel')}><Square size={12} />{task.cancelRequested ? '正在等待取消' : '取消任务'}</button> : task.status === 'failed' || task.status === 'cancelled' ? <button className="text-button" disabled={busy !== null} onClick={() => void change(task, 'retry')}><RefreshCw size={13} />{retryReview?.id===task.id?'已核对结果，确认重试':'核查回执后重试'}</button> : null}
        {(!task.input.create || task.startedAt) ? <button className="text-button" disabled={busy !== null} onClick={() => void onOpenConversation(task.conversationId)}>{task.status === 'completed' ? '打开任务结果' : '查看任务会话'}</button> : <span className="task-explanation">会话尚未建立</span>}
      </div>
    </article>)}</div>}
    {nextOffset !== null && <button className="secondary-button" disabled={loading} onClick={() => void load(nextOffset)}>加载更早任务</button>}
  </section>;
}
