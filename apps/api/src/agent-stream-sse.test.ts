import { EventEmitter } from 'node:events';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { expect,it,vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createAgentSse } from './agent-stream-sse.ts';
import type { AgentStreamStore } from './agent-stream-store.ts';

function socket(writableLength=0,writableNeedDrain=false) {
  return Object.assign(new EventEmitter(),{writableLength,writableNeedDrain,destroyed:false,writableEnded:false,
    writeHead:vi.fn(),flushHeaders:vi.fn(),write:vi.fn(()=>true),end:vi.fn()});
}
function setup(raw:ReturnType<typeof socket>) {
  const requestId=randomUUID();
  const read=vi.fn().mockResolvedValue({events:[{id:1,requestId,event:{kind:'turn_started'}}],done:false});
  const app={addHook:vi.fn()};
  const stream=createAgentSse(app as unknown as FastifyInstance,{read} as unknown as AgentStreamStore);
  const reply={raw,hijack:vi.fn()} as unknown as FastifyReply;
  return {read,stream,reply,requestId,app};
}
it('drops an over-budget slow reader without a queue, retries, or cancelling execution',async()=>{
  const raw=socket(256*1024+1);
  const {read,stream,reply,requestId}=setup(raw);
  const execute=vi.fn().mockResolvedValue(undefined);
  await stream(reply,'owner',randomUUID(),requestId,0,execute);
  await vi.waitFor(()=>expect(raw.end).toHaveBeenCalledOnce());
  expect(raw.write).not.toHaveBeenCalled();expect(read).toHaveBeenCalledOnce();expect(execute).toHaveBeenCalledOnce();
  expect(raw.listenerCount('close')).toBe(0);expect(raw.listenerCount('error')).toBe(0);
});
it('never keeps polling a backpressured socket and cleans timers when it closes',async()=>{
  vi.useFakeTimers();
  try {
    const raw=socket(1024,true);
    const {read,stream,reply,requestId}=setup(raw);
    await stream(reply,'owner',randomUUID(),requestId,0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(read).toHaveBeenCalledOnce();expect(raw.write).not.toHaveBeenCalled();
    raw.emit('close');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledOnce();expect(vi.getTimerCount()).toBe(0);
  } finally {vi.useRealTimers();}
});
it('rapidly rejects excess per-user readers but still executes an already accepted POST exactly once',async()=>{
  const raw=socket(1024,true);
  const {stream,requestId,app}=setup(raw);
  const connections=Array.from({length:4},()=>socket(1024,true));
  for(const connection of connections) await stream({raw:connection,hijack:vi.fn()} as unknown as FastifyReply,'owner',randomUUID(),requestId,0);
  const execute=vi.fn().mockResolvedValue(undefined);
  await expect(stream({raw:socket(),hijack:vi.fn()} as unknown as FastifyReply,'owner',randomUUID(),requestId,0,execute)).rejects.toMatchObject({code:'STREAM_BUSY',status:429});
  expect(execute).toHaveBeenCalledOnce();
  for(const connection of connections) connection.emit('close');
  expect(app.addHook).toHaveBeenCalledWith('onClose',expect.any(Function));
});
