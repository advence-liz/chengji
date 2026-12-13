import type { ConversationDetail } from '../../../packages/core/src/index.ts';
import { agentStreamEnvelopeSchema,type AgentStreamEnvelope } from '../../../packages/core/src/agent-stream.ts';
import type { WorkerExecution } from '../../../packages/core/src/tasks.ts';
import { ApiError } from './api.ts';
export type StreamMessage={role:'master'|'worker';workerId?:string;text:string};
export type StreamTool={role:'master'|'worker';workerId?:string;toolName:string;status:'running'|'completed'|'failed'|'waiting';errorCode?:string};
export type AgentStreamView={requestId:string;cursor:number;messages:Record<string,StreamMessage>;tools:Record<string,StreamTool>;workers:Record<string,WorkerExecution>;generation?:number;notice?:string;ended?:string};
export const emptyAgentStream=(requestId:string):AgentStreamView=>({requestId,cursor:0,messages:{},tools:{},workers:{}});
export function reduceAgentStream(state:AgentStreamView,envelope:AgentStreamEnvelope):AgentStreamView{
 if(envelope.requestId!==state.requestId)return state;
 // Availability notices are transient; STREAM_LIMIT is part of the durable log.
 if(envelope.event.kind==='stream_notice'&&envelope.event.code!=='STREAM_LIMIT')return {...state,notice:envelope.event.code};
 if(envelope.id<=state.cursor)return state;
 const next={...state,cursor:envelope.id},event=envelope.event;
 if(event.kind==='text_delta'||event.kind==='text_final'){
  const old=Object.hasOwn(state.messages,event.messageId)?state.messages[event.messageId]:undefined;
  if(!old&&Object.keys(state.messages).length>=64)return {...next,notice:'STREAM_LIMIT'};
  const text=(event.kind==='text_delta'?(old?.text??'')+event.text:event.text).slice(0,event.role==='worker'?2000:100000);
  return {...next,messages:{...state.messages,[event.messageId]:{role:event.role,workerId:event.workerId,text}}};
 }
 if(event.kind==='tool_start'||event.kind==='tool_end'){
  const old=Object.hasOwn(state.tools,event.toolCallId)?state.tools[event.toolCallId]:undefined;
  if(old&&['completed','failed'].includes(old.status))return next;
  if(!old&&Object.keys(state.tools).length>=128)return {...next,notice:'STREAM_LIMIT'};
  const status=event.kind==='tool_start'?'running':event.errorCode==='TOOL_SUSPENDED'?'waiting':event.errorCode?'failed':'completed';
  return {...next,tools:{...state.tools,[event.toolCallId]:{role:event.role,workerId:event.workerId,toolName:event.toolName,status,errorCode:event.errorCode}}};
 }
 if(event.kind==='worker_state'){
  const old=state.workers[event.worker.workerId];
  if(old&&old.status!=='running')return next;
  if(!old&&Object.keys(state.workers).length>=4)return next;
  return {...next,workers:{...state.workers,[event.worker.workerId]:event.worker}};
 }
 if(event.kind==='turn_started')return {...emptyAgentStream(state.requestId),cursor:envelope.id,generation:(state.generation??0)+1};
 if(event.kind==='turn_end')return {...next,ended:event.status};
 if(event.kind==='stream_notice')return {...next,notice:event.code};
 return next;
}
export class AgentSseDecoder{
 private buffer='';
 push(chunk:string):AgentStreamEnvelope[]{
  this.buffer+=chunk;
  const events:AgentStreamEnvelope[]=[];
  let match:RegExpExecArray|null;
  while((match=/\r?\n\r?\n/.exec(this.buffer))){
   if(match.index>700000)throw new Error('STREAM_FRAME_LIMIT');
   const block=this.buffer.slice(0,match.index);this.buffer=this.buffer.slice(match.index+match[0].length);
   const event=this.parse(block);if(event)events.push(event);
  }
  if(this.buffer.length>700000)throw new Error('STREAM_FRAME_LIMIT');
  return events;
 }
 finish():AgentStreamEnvelope[]{const tail=this.buffer;this.buffer='';const event=tail.trim()?this.parse(tail):null;return event?[event]:[];}
 private parse(block:string):AgentStreamEnvelope|null{
  const lines=block.replace(/\r\n/g,'\n').split('\n');let type='';let id='';const data:string[]=[];
  for(const line of lines){if(line.startsWith('event:'))type=line.slice(6).trim();else if(line.startsWith('id:'))id=line.slice(3).trim();else if(line.startsWith('data:'))data.push(line.slice(5).replace(/^ /,''));}
  if(type!=='agent'||!data.length)return null;
  const event=agentStreamEnvelopeSchema.parse(JSON.parse(data.join('\n')));
  if(id&&id!==String(event.id))throw new Error('STREAM_ID_MISMATCH');
  return event;
 }
}
export type StreamOptions={requestId:string;signal:AbortSignal;after?:number;reconnectPath?:string;onEvent:(event:AgentStreamEnvelope)=>void;onNotice:()=>void;retryDelays?:number[]};
async function checked(response:Response){
 if(response.ok)return;
 let message=`请求失败（${response.status}）`,code: string|undefined;
 try{const value=await response.json();if(typeof value.message==='string')message=value.message;if(typeof value.code==='string')code=value.code;}catch{/* Never echo a malformed response body. */}
 throw new ApiError(message,response.status,code);
}
async function consume(response:Response,options:StreamOptions):Promise<'terminal'|'fallback'|'closed'>{
 await checked(response);if(!response.headers.get('content-type')?.includes('text/event-stream')||!response.body)throw new Error('STREAM_UNAVAILABLE');
 const reader=response.body.getReader(),decoder=new AgentSseDecoder(),utf8=new TextDecoder();let cursor=options.after??0,terminal=false;
 const abort=()=>{void reader.cancel().catch(()=>undefined);};options.signal.addEventListener('abort',abort,{once:true});
 const accept=(events:AgentStreamEnvelope[])=>{
  for(const event of events){
   if(event.requestId!==options.requestId)throw new Error('STREAM_REQUEST_MISMATCH');
   if(event.event.kind==='stream_notice'&&event.event.code!=='STREAM_LIMIT'){options.onEvent(event);return 'fallback' as const;}
   if(event.id<=cursor)continue;cursor=event.id;options.onEvent(event);
   // A replay can contain a prior pause/failure followed by a newer attempt.
   // The owned SSE reader closes at the current terminal; drain all replay frames.
   if(event.event.kind==='turn_end')terminal=true;
   if(event.event.kind==='turn_started')terminal=false;
   if(event.event.kind==='stream_notice')return 'fallback' as const;
  }
  return undefined;
 };
 try{
  options.signal.throwIfAborted();
  while(true){const value=await reader.read();if(value.done){const result=accept([...decoder.push(utf8.decode()),...decoder.finish()]);return result??(terminal?'terminal':'closed');}
   const result=accept(decoder.push(utf8.decode(value.value,{stream:true})));if(result){await reader.cancel();return result;}
  }
 }finally{options.signal.removeEventListener('abort',abort);await reader.cancel().catch(()=>undefined);reader.releaseLock();}
}
const pause=(ms:number,signal:AbortSignal)=>new Promise<void>((resolve,reject)=>{
 signal.throwIfAborted();const abort=()=>{clearTimeout(timer);reject(signal.reason);};const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve();},ms);signal.addEventListener('abort',abort,{once:true});
});
export async function subscribeAgentStream(path:string,options:StreamOptions):Promise<void>{
 const delays=options.retryDelays??[250,750,1500];let cursor=options.after??0;
 for(let attempt=0;attempt<=delays.length;attempt++){
  options.signal.throwIfAborted();
  try{
   const separator=path.includes('?')?'&':'?';const signal=AbortSignal.any([options.signal,AbortSignal.timeout(75000)]);
   const response=await fetch(`${path}${separator}after=${cursor}`,{credentials:'same-origin',signal,headers:{Accept:'text/event-stream'}});
   const result=await consume(response,{...options,signal,after:cursor,onEvent:event=>{if(event.event.kind!=='stream_notice'||event.event.code==='STREAM_LIMIT')cursor=Math.max(cursor,event.id);options.onEvent(event);}});
   if(result==='terminal')return;if(result==='fallback'){options.onNotice();return;}
  }catch(error){if(options.signal.aborted)throw error;if(error instanceof ApiError&&[401,403,404].includes(error.status))break;}
  if(attempt<delays.length)await pause(delays[attempt],options.signal);
 }
 options.onNotice();
}
export async function streamConversation(path:string,init:RequestInit,options:StreamOptions):Promise<ConversationDetail|null>{
 let accepted=false;let cursor=options.after??0;
 const headers=new Headers(init.headers);headers.set('Content-Type','application/json');headers.set('Accept','text/event-stream');
 try{
  const signal=AbortSignal.any([options.signal,AbortSignal.timeout(75000)]);
  const response=await fetch(path,{...init,headers,credentials:'same-origin',signal});await checked(response);
  if(response.headers.get('content-type')?.includes('application/json')){options.onNotice();return await response.json() as ConversationDetail;}
  accepted=true;
  const result=await consume(response,{...options,signal,after:cursor,onEvent:event=>{if(event.event.kind!=='stream_notice'||event.event.code==='STREAM_LIMIT')cursor=Math.max(cursor,event.id);options.onEvent(event);}});
  if(result==='terminal')return null;if(result==='fallback'){options.onNotice();return null;}
 }catch(error){
  if(options.signal.aborted)throw error;
  if(error instanceof ApiError&&![404,406,415].includes(error.status))throw error;
  if(!accepted){
   options.onNotice();let retry=false;try{retry=typeof init.body==='string'&&JSON.parse(init.body).retry===true;}catch{/* Invalid bodies remain server-validated. */}
   if(retry)return null;headers.set('Accept','application/json');
   const fallbackSignal=AbortSignal.any([options.signal,AbortSignal.timeout(120000)]);
   const response=await fetch(path,{...init,headers,credentials:'same-origin',signal:fallbackSignal});await checked(response);return await response.json() as ConversationDetail;
  }
 }
 if(options.reconnectPath)await subscribeAgentStream(options.reconnectPath,{...options,after:cursor});else options.onNotice();
 return null;
}
