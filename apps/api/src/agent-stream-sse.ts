import type { FastifyInstance, FastifyReply } from 'fastify';
import type { AgentStreamEnvelope } from '../../../packages/core/src/agent-stream.ts';
import { DomainError } from '../../../packages/core/src/index.ts';
import type { AgentStreamStore } from './agent-stream-store.ts';

export function createAgentSse(app: FastifyInstance, store: AgentStreamStore) {
  const readers=new Map<string,number>();
  const closeAll=new Set<()=>void>();
  app.addHook('onClose',async()=>{for(const close of closeAll) close();});
  return async function stream(reply:FastifyReply,userId:string,conversationId:string,requestId:string,after:number,start?:()=>Promise<unknown>) {
    let initial:Awaited<ReturnType<AgentStreamStore['read']>>;
    try {
      if(closeAll.size>=64 || (readers.get(userId) ?? 0)>=4) throw new DomainError('STREAM_BUSY','流式连接过多，请稍后重连',429);
      initial=await store.read(userId,conversationId,requestId,after);
      if(closeAll.size>=64 || (readers.get(userId) ?? 0)>=4) throw new DomainError('STREAM_BUSY','流式连接过多，请稍后重连',429);
    } catch(error) { void start?.().catch(()=>undefined); throw error; }
    readers.set(userId,(readers.get(userId) ?? 0)+1);
    reply.hijack();
    reply.raw.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache, no-transform','X-Accel-Buffering':'no'});
    reply.raw.flushHeaders();
    let closed=false;
    let cursor=after;
    let heartbeatAt=Date.now();
    let timer:ReturnType<typeof setTimeout>|undefined;
    const timeout=setTimeout(()=>close(),60_000);timeout.unref();
    const close=()=>{
      if(closed) return; closed=true;
      if(timer) clearTimeout(timer); if(timeout) clearTimeout(timeout);
      reply.raw.removeListener('close',close); reply.raw.removeListener('error',close);
      closeAll.delete(close);
      const remaining=(readers.get(userId) ?? 1)-1;
      if(remaining) readers.set(userId,remaining);else readers.delete(userId);
      if(!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.end();
    };
    closeAll.add(close);reply.raw.once('close',close);reply.raw.once('error',close);
    const send=(event:AgentStreamEnvelope)=>{
      if(closed || reply.raw.destroyed) return false;
      const frame=`event: agent\nid: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
      // Never build a per-reader queue: the persistent log is the queue.
      if(Buffer.byteLength(frame)>512*1024 || reply.raw.writableLength>256*1024) {close();return false;}
      const writable=reply.raw.write(frame);
      cursor=event.id;
      return writable;
    };
    const unavailable=(code:'STREAM_UNAVAILABLE'|'CURSOR_EXPIRED')=>{send({id:cursor+1,requestId,event:{kind:'stream_notice',code}});close();};
    const tick=async(batch?:Awaited<ReturnType<AgentStreamStore['read']>>)=>{
      if(closed) return;
      // A slow socket must drain before any more SQL or writes; hard lifetime bounds it.
      if(reply.raw.writableNeedDrain) {timer=setTimeout(()=>void tick(),250);return;}
      try {
        const page=batch ?? await store.read(userId,conversationId,requestId,cursor);
        if(closed) return;
        if(page.notice) {unavailable(page.notice);return;}
        for(const event of page.events) {if(!send(event)) break;}
        if(closed) return;
        if(page.done && cursor===(page.events.at(-1)?.id ?? cursor)) {close();return;}
        if(!page.events.length && Date.now()-heartbeatAt>=15_000) {reply.raw.write(': heartbeat\n\n');heartbeatAt=Date.now();}
        timer=setTimeout(()=>void tick(),page.events.length===64 ? 10 : 250);
      } catch {if(!closed) unavailable('STREAM_UNAVAILABLE');}
    };
    // Disconnect only closes this reader; the accepted execution has independent ownership.
    void start?.().catch(()=>{ /* Business executor persists its actual failure state. */ });
    void tick(initial);
    return reply;
  };
}
