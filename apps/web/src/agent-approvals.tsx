import { useEffect, useRef, useState } from 'react';
import type { AgentRun, AgentResume } from '../../../packages/core/src/runs';
import { ApiError, errorMessage, request } from './api';
import './agent-approvals.css';

export const agentRunLabel = (run: Pick<AgentRun,'status'>) => run.status === 'queued' ? '已确认，等待恢复执行' : run.status === 'running' ? '正在执行' : run.status === 'waiting_approval' ? '等待你确认操作' : run.status === 'waiting_input' ? '等待你补充信息' : run.status === 'unknown' ? '执行结果待核查' : run.status === 'failed' ? '执行未完成' : run.status === 'cancelled' ? '已取消' : '已完成';
export function AgentRunCard({run,busy,onResume,onCancel}:{run:AgentRun;busy:boolean;onResume(value:AgentResume):void;onCancel():void}) {
  const [answer,setAnswer]=useState('');
  const [expanded,setExpanded]=useState(false);
  const waiting=['waiting_approval','waiting_input'].includes(run.status);
  const pending=waiting?run.pending:null;
  const value=pending?.value;
  const preview=value?.kind==='approval'?JSON.stringify(value.args,null,2):'';
  const cancellable=['queued','running','waiting_approval','waiting_input'].includes(run.status);
  return <section className="agent-run-card" aria-label={agentRunLabel(run)}>
    <h3 role="status">{agentRunLabel(run)}</h3>
    {value?.kind==='approval' && <>
      <p>{value.description}</p><small>操作：{value.tool} · 执行标识：{value.toolCallId}</small>
      <pre aria-label="待确认操作的只读参数">{expanded?preview:preview.slice(0,8000)}</pre>
      {preview.length>8000 && <button className="text-button" onClick={()=>setExpanded(value=>!value)}>{expanded?'收起参数':'参数已截断，展开完整参数'}</button>}
      <p>确认只允许继续尝试这项原始操作，不会改变参数或绕过版本检查。批准不代表执行成功，请查看之后的实际回执。</p>
    </>}
    {value?.kind==='clarification' && <p>{value.question}</p>}
    {run.status==='queued' && <p>确认已保存，但任务尚未执行完成。可以离开页面，之后回来查看结果。</p>}
    {run.status==='running' && <p>正在恢复原任务，不会创建新的对话回合。</p>}
    {run.error && <p>{run.error}</p>}
    {run.status==='unknown' && <p>可能已有部分操作完成，不会自动重放。请先核查资料与执行回执。</p>}
    {value?.kind==='clarification' && pending && <form onSubmit={event=>{event.preventDefault();if(!busy && answer.trim())onResume({pendingId:pending.id,answer:answer.trim()});}}>
      <label>补充信息<textarea maxLength={8000} value={answer} disabled={busy} required onChange={event=>setAnswer(event.target.value)}/></label>
      <div className="agent-run-actions"><button className="primary-button" disabled={busy || !answer.trim()} type="submit">补充并继续</button><button className="text-button" disabled={busy} type="button" onClick={onCancel}>取消整个任务</button></div>
    </form>}
    {value?.kind==='approval' && pending && <div className="agent-run-actions">
      <button className="primary-button" disabled={busy} onClick={()=>onResume({pendingId:pending.id,decision:'approve'})}>批准并继续</button>
      <button className="secondary-button" disabled={busy} onClick={()=>onResume({pendingId:pending.id,decision:'reject'})}>拒绝此操作</button>
      <button className="text-button" disabled={busy} onClick={onCancel}>取消整个任务</button>
    </div>}
    {cancellable && !pending && <div className="agent-run-actions"><button className="text-button" disabled={busy} onClick={onCancel}>取消整个任务</button></div>}
    {cancellable && <small>取消仅停止后续执行，之前已经成功的资料修改不会自动撤销。</small>}
  </section>;
}
export function AgentApprovals({requestId,onChanged}:{requestId:string|null;onChanged?:()=>void}) {
  const [run,setRun]=useState<AgentRun|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [refresh,setRefresh]=useState(0);
  const changing=useRef(false);
  const previousStatus=useRef<string|undefined>(undefined);
  const currentRequest=useRef(requestId);currentRequest.current=requestId;
  const onChangedRef=useRef(onChanged);onChangedRef.current=onChanged;
  useEffect(()=>{previousStatus.current=undefined;setRun(null);setError('');},[requestId]);
  useEffect(()=>{
    if(!requestId) return;
    const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;let emptyReads=0;
    const read=async()=>{
      let again=true;
      try{
        const page=await request<{items:AgentRun[]}>(`/api/runs?${new URLSearchParams({requestId})}`,{signal:controller.signal});
        if(controller.signal.aborted) return;
        const next=page.items[0]??null;setRun(next);setError('');
        if(next){
          if(previousStatus.current && previousStatus.current!==next.status) onChangedRef.current?.();
          previousStatus.current=next.status;
          again=['queued','running','waiting_approval','waiting_input'].includes(next.status);
        } else again=++emptyReads<40;
      }catch(reason){if(!controller.signal.aborted)setError(reason instanceof ApiError?reason.message:errorMessage(reason));}
      finally{if(again && !controller.signal.aborted)timer=setTimeout(()=>void read(),2000);}
    };
    void read();
    return()=>{controller.abort();if(timer)clearTimeout(timer);};
  },[requestId,refresh]);
  async function act(action:'resume'|'cancel',value?:AgentResume){
    if(!run || changing.current)return;
    const originalRequest=requestId;changing.current=true;setBusy(true);setError('');
    try{
      const next=await request<AgentRun>(`/api/runs/${run.id}/${action}`,{method:'POST',body:JSON.stringify(value??{})});
      if(currentRequest.current===originalRequest){setRun(next);setRefresh(value=>value+1);onChangedRef.current?.();}
    }catch(reason){if(currentRequest.current===originalRequest)setError(reason instanceof ApiError?reason.message:errorMessage(reason));}
    finally{changing.current=false;setBusy(false);}
  }
  if(!run && !error)return null;
  if(run?.status==='completed' && !error)return null;
  return <div className="agent-approval-region" aria-label="任务确认">
    {run && <AgentRunCard key={run.pending?.id??run.id} run={run} busy={busy} onResume={value=>void act('resume',value)} onCancel={()=>void act('cancel')}/>}
    {error && <p role="alert" className="inline-error">{error}<button className="text-button" disabled={busy} onClick={()=>setRefresh(value=>value+1)}>刷新执行状态</button></p>}
  </div>;
}
