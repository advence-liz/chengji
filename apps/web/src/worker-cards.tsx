import { useEffect, useRef } from 'react';
import { CheckCircle2, ChevronDown, CircleStop, Loader2, TriangleAlert } from 'lucide-react';
import type { WorkerExecution } from '../../../packages/core/src/tasks.ts';
import './worker-cards.css';
import type { AgentStreamView } from './agent-stream.ts';
import { StreamToolActivity } from './stream-reply.tsx';
import { workerCardTitle } from './worker-title.ts';
import { SafeMarkdown } from './markdown';

/** One message owns these snapshots. Late responses cannot revive a finished child. */
export function mergeWorkerCards(previous: WorkerExecution[], incoming: WorkerExecution[]): WorkerExecution[] {
  const merged = new Map(previous.map(worker => [worker.workerId, worker]));
  for (const worker of incoming) {
    const old = merged.get(worker.workerId);
    if (!old || old.status === 'running') merged.set(worker.workerId, worker);
  }
  return [...merged.values()].slice(0,4);
}
const labels = { running:'正在执行', completed:'已完成', failed:'未完成', cancelled:'已取消' };
const stamp = (value:string) => new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit'}).format(new Date(value));
export function ConversationWorkerCards({workers,parentStatus,stream}:{workers:WorkerExecution[];parentStatus:string;stream?:AgentStreamView}) {
  const previous = useRef<WorkerExecution[]>([]);
  const items = parentStatus==='running'?mergeWorkerCards(previous.current,mergeWorkerCards(workers,Object.values(stream?.workers??{}))):workers.slice(0,4);
  useEffect(() => { previous.current = items; },[items]);
  if (!items.length) return null;
  return <section className="conversation-workers" aria-label="Worker 子任务"><h3>Worker 子任务 <span>{items.length} 项</span></h3>
    <p className="worker-note">子任务结果不代表资料已保存；最终结论见主助手回复。</p>
    {items.map((worker,index) => <article key={worker.workerId} className={`worker-card worker-${worker.status}`} aria-label={`Worker 子任务 ${index+1}`}>
      <details open={worker.status==='running'||worker.status==='failed'}>
        <summary><span className="worker-status-icon" aria-hidden="true">{worker.status==='running'?<Loader2 size={15} className="spin"/>:worker.status==='completed'?<CheckCircle2 size={15}/>:worker.status==='cancelled'?<CircleStop size={15}/>:<TriangleAlert size={15}/>}</span><span className="worker-task">{workerCardTitle(worker.task,index)}</span><span className="worker-state">{labels[worker.status]??'状态未知'}</span><ChevronDown size={14} className="worker-chevron" aria-hidden="true"/></summary>
        <div className="worker-card-body">{worker.task&&workerCardTitle(worker.task,index)!==worker.task&&<details className="worker-task-description"><summary>任务说明（摘要）</summary><p>{worker.task}</p></details>}<ol aria-label="子任务过程"><li><time dateTime={worker.startedAt}>{stamp(worker.startedAt)}</time> · 已委派</li>{worker.finishedAt&&<li><time dateTime={worker.finishedAt}>{stamp(worker.finishedAt)}</time> · {labels[worker.status]}</li>}</ol>
          {worker.summary&&<div className="worker-summary"><SafeMarkdown>{worker.summary}</SafeMarkdown></div>}{worker.status==='running'&&<><p>正在处理独立研究任务…</p>{Object.values(stream?.messages??{}).filter(message=>message.role==='worker'&&message.workerId===worker.workerId&&message.text).map((message,index)=><div key={index} className="worker-stream-text" aria-label="Worker 流式输出"><p className="stream-note">部分输出 · 尚未提交</p><SafeMarkdown>{message.text}</SafeMarkdown></div>)}</>}
          <StreamToolActivity tools={Object.values(stream?.tools??{}).filter(tool=>tool.role==='worker'&&tool.workerId===worker.workerId)}/>
        </div>
      </details>
      {worker.errorCode&&<p className="worker-error" role="status">{labels[worker.status]} · {worker.errorCode}</p>}
    </article>)}
    {parentStatus==='running'&&items.every(worker=>worker.status!=='running')&&<p className="worker-note">主助手仍在处理，请等待最终回复。</p>}
  </section>;
}
