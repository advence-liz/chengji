import { afterEach,expect,it,vi } from 'vitest';
import type { AgentStreamEnvelope } from '../../../packages/core/src/agent-stream.ts';
import { AgentSseDecoder,emptyAgentStream,reduceAgentStream,streamConversation,subscribeAgentStream } from './agent-stream.ts';
const requestId='00000000-0000-4000-8000-000000000001';
const envelope=(id:number,text:string):AgentStreamEnvelope=>({id,requestId,event:{kind:'text_delta',role:'master',messageId:'model1',text}});
const frame=(event:AgentStreamEnvelope)=>`event: agent\nid: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});
it('decodes fragmented SSE and Unicode without inventing or duplicating text',()=>{
 const decoder=new AgentSseDecoder();const raw=frame(envelope(1,'你好\n世界'));
 expect(decoder.push(raw.slice(0,37))).toEqual([]);expect(decoder.push(raw.slice(37))).toEqual([envelope(1,'你好\n世界')]);
});
it('replay deduplicates event IDs and final text replaces provisional chunks',()=>{
 let state=reduceAgentStream(emptyAgentStream(requestId),envelope(1,'初稿'));
 state=reduceAgentStream(state,envelope(1,'初稿'));expect(state.messages.model1.text).toBe('初稿');
 state=reduceAgentStream(state,{id:2,requestId,event:{kind:'text_final',role:'master',messageId:'model1',text:'最终文本'}});expect(state.messages.model1.text).toBe('最终文本');
 expect(reduceAgentStream(state,{...envelope(3,'别的请求'),requestId:'00000000-0000-4000-8000-000000000099'})).toEqual(state);
});
it('suspended calls can resume but late starts cannot revive completed calls',()=>{
 const tool={role:'master' as const,toolName:'edit_note',toolCallId:'call1'};
 let state=reduceAgentStream(emptyAgentStream(requestId),{id:1,requestId,event:{kind:'tool_end',...tool,errorCode:'TOOL_SUSPENDED'}});expect(state.tools.call1.status).toBe('waiting');
 state=reduceAgentStream(state,{id:2,requestId,event:{kind:'tool_start',...tool}});expect(state.tools.call1.status).toBe('running');
 state=reduceAgentStream(state,{id:3,requestId,event:{kind:'tool_end',...tool}});state=reduceAgentStream(state,{id:4,requestId,event:{kind:'tool_start',...tool}});expect(state.tools.call1.status).toBe('completed');
});
it('receives a real partial chunk before the HTTP stream finishes',async()=>{
 let controller:ReadableStreamDefaultController<Uint8Array>|undefined;
 const response=new Response(new ReadableStream<Uint8Array>({start(value){controller=value;}}),{headers:{'Content-Type':'text/event-stream'}});
 vi.stubGlobal('fetch',vi.fn(async()=>response));const events:AgentStreamEnvelope[]=[];
 const pending=streamConversation('/api/conversations', {method:'POST',body:'{}'}, {requestId,signal:new AbortController().signal,onEvent:event=>events.push(event),onNotice:vi.fn(),retryDelays:[]});
 controller!.enqueue(new TextEncoder().encode(frame(envelope(1,'第一段'))));await vi.waitFor(()=>expect(events).toHaveLength(1));
 controller!.enqueue(new TextEncoder().encode(frame({id:2,requestId,event:{kind:'turn_end',status:'completed'}})));controller!.close();await pending;
 expect(events[0]).toEqual(envelope(1,'第一段'));
});
it('lets the server close the stream after the terminal frame instead of cancelling the response',async()=>{
 const cancel=vi.fn();let controller:ReadableStreamDefaultController<Uint8Array>|undefined;
 const response=new Response(new ReadableStream<Uint8Array>({start(value){controller=value;},cancel}),{headers:{'Content-Type':'text/event-stream'}});
 vi.stubGlobal('fetch',vi.fn(async()=>response));let resolved=false;
 const pending=streamConversation('/api/conversations',{method:'POST',body:'{}'},{requestId,signal:new AbortController().signal,onEvent:vi.fn(),onNotice:vi.fn()}).then(()=>{resolved=true;});
 controller!.enqueue(new TextEncoder().encode(frame({id:1,requestId,event:{kind:'turn_end',status:'completed'}})));
 await new Promise(resolve=>setTimeout(resolve,20));
 expect(cancel).not.toHaveBeenCalled();expect(resolved).toBe(false);
 controller!.close();await pending;expect(resolved).toBe(true);expect(cancel).not.toHaveBeenCalled();
});
it('accepts a server JSON response without sending a second request',async()=>{
 const detail={conversation:{id:'synthetic'},messages:[]};const fetcher=vi.fn(async()=>Response.json(detail));vi.stubGlobal('fetch',fetcher);
 const result=await streamConversation('/api/conversations',{method:'POST',body:'{}'},{requestId,signal:new AbortController().signal,onEvent:vi.fn(),onNotice:vi.fn()});
 expect(result).toEqual(detail);expect(fetcher).toHaveBeenCalledTimes(1);
});
it('network fallback uses the same JSON body and request identity once',async()=>{
 const body=JSON.stringify({id:'conversation',requestId,content:'保留原请求'});const fetcher=vi.fn().mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(Response.json({conversation:{id:'conversation'},messages:[]}));vi.stubGlobal('fetch',fetcher);
 await streamConversation('/api/conversations',{method:'POST',body},{requestId,signal:new AbortController().signal,onEvent:vi.fn(),onNotice:vi.fn()});
 expect(fetcher).toHaveBeenCalledTimes(2);expect(fetcher.mock.calls[0][1].body).toBe(body);expect(fetcher.mock.calls[1][1].body).toBe(body);
});
it('bounds individual SSE frames rather than a chunk containing many valid frames',()=>{
 const decoder=new AgentSseDecoder();const events=Array.from({length:200},(_,index)=>envelope(index+1,'字'.repeat(4000)));
 expect(decoder.push(events.map(frame).join(''))).toEqual(events);
 expect(()=>new AgentSseDecoder().push('x'.repeat(700001))).toThrow('STREAM_FRAME_LIMIT');
});
it('a new turn clears old provisional text without reusing the cursor',()=>{
 const prior=reduceAgentStream(emptyAgentStream(requestId),envelope(1,'上次失败的初稿'));
 const next=reduceAgentStream(prior,{requestId,id:2,event:{kind:'turn_started'}});
 expect(next.cursor).toBe(2);expect(next.messages).toEqual({});expect(next.generation).toBe(1);
});
it('reconnects with GET after the last cursor and never repeats an accepted POST',async()=>{
 const fetcher=vi.fn().mockResolvedValueOnce(new Response(frame(envelope(1,'首段')),{headers:{'Content-Type':'text/event-stream'}})).mockResolvedValueOnce(new Response(frame({requestId,id:2,event:{kind:'turn_end',status:'completed'}}),{headers:{'Content-Type':'text/event-stream'}}));
 vi.stubGlobal('fetch',fetcher);const events:AgentStreamEnvelope[]=[];
 await streamConversation('/api/conversations',{method:'POST',body:'{}'},{requestId,signal:new AbortController().signal,reconnectPath:'/stream',onEvent:event=>events.push(event),onNotice:vi.fn(),retryDelays:[]});
 expect(fetcher).toHaveBeenCalledTimes(2);expect(fetcher.mock.calls[1][0]).toBe('/stream?after=1');expect(fetcher.mock.calls[1][1].method).toBeUndefined();expect(events.map(event=>event.id)).toEqual([1,2]);
});
it('replays through an old pause terminal to the latest resumed turn',async()=>{
 const events:AgentStreamEnvelope[]=[];
 const fetcher=vi.fn(async()=>new Response([frame({requestId,id:1,event:{kind:'turn_end',status:'waiting_input'}}),frame({requestId,id:2,event:{kind:'turn_started'}}),frame(envelope(3,'恢复后的文字')),frame({requestId,id:4,event:{kind:'turn_end',status:'completed'}})].join(''),{headers:{'Content-Type':'text/event-stream'}}));
 vi.stubGlobal('fetch',fetcher);
 await subscribeAgentStream('/stream',{requestId,signal:new AbortController().signal,onEvent:event=>events.push(event),onNotice:vi.fn(),retryDelays:[]});
 expect(events.map(event=>event.id)).toEqual([1,2,3,4]);
});
it('cancels a malformed live reader without abandoning the underlying connection',async()=>{
 const cancel=vi.fn();const response=new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode('event: agent\ndata: bad-json\n\n'));},cancel}),{headers:{'Content-Type':'text/event-stream'}});
 vi.stubGlobal('fetch',vi.fn(async()=>response));
 await subscribeAgentStream('/stream',{requestId,signal:new AbortController().signal,onEvent:vi.fn(),onNotice:vi.fn(),retryDelays:[]});
 expect(cancel).toHaveBeenCalledTimes(1);
});
it('does not repeat an explicit retry after an uncertain streaming request',async()=>{
 const fetcher=vi.fn(async()=>{throw new TypeError('offline');});vi.stubGlobal('fetch',fetcher);
 await streamConversation('/api/conversations/messages',{method:'POST',body:JSON.stringify({requestId,retry:true})},{requestId,signal:new AbortController().signal,onEvent:vi.fn(),onNotice:vi.fn()});expect(fetcher).toHaveBeenCalledTimes(1);
});
it('transport notices never consume a durable replay position, even at an older ID',()=>{
 const state=reduceAgentStream(emptyAgentStream(requestId),envelope(4,'已记录'));
 for(const id of [3,4,5]){
  const noticed=reduceAgentStream(state,{requestId,id,event:{kind:'stream_notice',code:'STREAM_UNAVAILABLE'}});
  expect(noticed.cursor).toBe(4);expect(noticed.notice).toBe('STREAM_UNAVAILABLE');
  expect(reduceAgentStream(noticed,envelope(5,'下一段')).messages.model1.text).toBe('已记录下一段');
 }
});
it('persisted stream-limit notices retain their durable cursor and deduplicate on replay',()=>{
 const state=reduceAgentStream(emptyAgentStream(requestId),envelope(4,'已记录'));
 const limit:AgentStreamEnvelope={requestId,id:5,event:{kind:'stream_notice',code:'STREAM_LIMIT'}};
 const limited=reduceAgentStream(state,limit);expect(limited.cursor).toBe(5);expect(limited.notice).toBe('STREAM_LIMIT');
 expect(reduceAgentStream(limited,limit)).toBe(limited);expect(reduceAgentStream(state,{...limit,id:3})).toBe(state);
});
it('reconnects after a transient notice without skipping the real event at its synthetic ID',async()=>{
 let state=reduceAgentStream(emptyAgentStream(requestId),envelope(1,'第一段'));
 const notice:AgentStreamEnvelope={requestId,id:2,event:{kind:'stream_notice',code:'STREAM_UNAVAILABLE'}};
 const fetcher=vi.fn().mockResolvedValueOnce(new Response(frame(notice),{headers:{'Content-Type':'text/event-stream'}})).mockResolvedValueOnce(new Response(frame(envelope(2,'第二段'))+frame({requestId,id:3,event:{kind:'turn_end',status:'completed'}}),{headers:{'Content-Type':'text/event-stream'}}));
 vi.stubGlobal('fetch',fetcher);const onNotice=vi.fn();
 const options={requestId,signal:new AbortController().signal,onEvent:(event:AgentStreamEnvelope)=>{state=reduceAgentStream(state,event);},onNotice,retryDelays:[]};
 await subscribeAgentStream('/stream',{...options,after:state.cursor});await subscribeAgentStream('/stream',{...options,after:state.cursor});
 expect(fetcher.mock.calls.map(call=>call[0])).toEqual(['/stream?after=1','/stream?after=1']);
 expect(state.messages.model1.text).toBe('第一段第二段');expect(state.ended).toBe('completed');expect(onNotice).toHaveBeenCalledTimes(1);
});
it('bounds the JSON fallback and aborts waiting without sending a third POST',async()=>{
 const deadlines=new Map<number,AbortController>();
 vi.spyOn(AbortSignal,'timeout').mockImplementation(ms=>{const controller=new AbortController();deadlines.set(ms,controller);return controller.signal;});
 const caller=new AbortController();
 const fetcher=vi.fn().mockRejectedValueOnce(new TypeError('offline')).mockImplementationOnce((_path,init:RequestInit)=>new Promise<Response>((_resolve,reject)=>{const signal=init.signal!;signal.addEventListener('abort',()=>reject(signal.reason),{once:true});}));
 vi.stubGlobal('fetch',fetcher);const pending=streamConversation('/api/conversations',{method:'POST',body:'{}'},{requestId,signal:caller.signal,onEvent:vi.fn(),onNotice:vi.fn()});
 const outcome=pending.then(()=>null,error=>error);
 try{
  await vi.waitFor(()=>expect(fetcher).toHaveBeenCalledTimes(2));
  expect(deadlines.has(120000)).toBe(true);
  deadlines.get(120000)!.abort(new DOMException('deadline','TimeoutError'));
  expect(await outcome).toMatchObject({name:'TimeoutError'});expect(caller.signal.aborted).toBe(false);expect(fetcher).toHaveBeenCalledTimes(2);
 }finally{caller.abort();await outcome;}
});
