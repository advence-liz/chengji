import { randomUUID } from 'node:crypto';
import { AIMessage, AIMessageChunk, HumanMessage } from '@langchain/core/messages';
import { ChatGenerationChunk } from '@langchain/core/outputs';
import { fakeModel } from '@langchain/core/testing';
import { FakeListChatModel, FakeStreamingChatModel } from '@langchain/core/utils/testing';
import { agentStreamEventSchema } from '../../core/src/agent-stream.ts';
import { generateConversationReply } from './index.ts';
import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runAgent } from './runtime.ts';
import { createClarificationTool, durableInvokeAgent } from './durable-runtime.ts';

it('scopes reused provider IDs to the Master or individual Worker',async()=>{
 const events:Record<string,unknown>[]=[];
 const tools=[tool(()=> 'facts',{name:'lookup',description:'read',schema:z.object({})})];
 for(const identity of [{agentRole:'master' as const},{agentRole:'worker' as const,workerId:randomUUID()},{agentRole:'worker' as const,workerId:randomUUID()}]){
  const model=fakeModel().respond(new AIMessage({id:'shared-message',content:'Reading',tool_calls:[{id:'shared-call',name:'lookup',args:{}}]})).respond(new AIMessage({id:'shared-final',content:'Done'}));
  await runAgent({model,tools,systemPrompt:'Read',messages:[new HumanMessage('Hi')],...identity,onStreamEvent:async event=>{events.push(event);}});
 }
 expect(new Set(events.filter(event=>event.kind==='tool_start').map(event=>event.toolCallId)).size).toBe(3);
 expect(new Set(events.filter(event=>event.kind==='text_final'&&event.text==='Done').map(event=>event.messageId)).size).toBe(3);
});
it('streams safe tool boundaries and final text once, preserving the result when callbacks fail', async () => {
  const events: Record<string, unknown>[] = [];
  const lookup = tool(() => 'SECRET_RESULT', { name: 'lookup', description: 'read', schema: z.object({}) });
  const model = fakeModel().respond(new AIMessage({ content: '', tool_calls: [{id:'unsafe id secret',name:'lookup',args:{}}] })).respond(new AIMessage('Done'));
  const result = await runAgent({ model, tools: [lookup], systemPrompt: 'SECRET_PROMPT', messages: [new HumanMessage('SECRET_INPUT')], onStreamEvent: async (event: Record<string,unknown>) => {events.push(event);} });
  expect(result).toBe('Done');
  expect(events.filter(event => event.kind === 'tool_start')).toHaveLength(1);
  expect(events.filter(event => event.kind === 'tool_end')).toHaveLength(1);
  expect(events).toContainEqual(expect.objectContaining({kind:'text_final',role:'master',text:'Done'}));
  expect(JSON.stringify(events)).not.toMatch(/SECRET_|unsafe id secret/);
  expect(model.callCount).toBe(2);
  await expect(runAgent({model:fakeModel().respond(new AIMessage('Still done')),tools:[],systemPrompt:'Answer',messages:[new HumanMessage('Hi')],onStreamEvent:async()=>{throw new Error('disconnect');}})).resolves.toBe('Still done');
});

it('preserves durable interruption and resumes the same thread without repeating completed tools', async () => {
  const checkpointer = new MemorySaver(); const threadId = randomUUID();
  const lookup = vi.fn(() => 'facts'); const write = vi.fn(() => 'written');
  const tools = [tool(lookup,{name:'lookup',description:'read',schema:z.object({})}),tool(write,{name:'edit_note',description:'write',schema:z.object({})})];
  const base = {tools,systemPrompt:'Help',messages:[new HumanMessage('Read then write')],signal:new AbortController().signal,onStreamEvent:async()=>{}};
  const model = fakeModel().respondWithTools([{name:'lookup',args:{}}]).respondWithTools([{name:'edit_note',args:{}}]);
  const paused = await durableInvokeAgent({...base,model},{checkpointer,threadId});
  expect(paused.status).toBe('waiting_approval'); expect(lookup).toHaveBeenCalledTimes(1); expect(write).not.toHaveBeenCalled();
  if(paused.status === 'completed') throw new Error('expected pause');
  const result = await durableInvokeAgent({...base,model:fakeModel().respond(new AIMessage('Complete'))},{checkpointer,threadId,existingToolMessages:paused.messages,resume:{pendingId:paused.pending.id,decision:'approve'}});
  expect(result.status).toBe('completed'); expect(lookup).toHaveBeenCalledTimes(1); expect(write).toHaveBeenCalledTimes(1);
  expect(result.messages.some(message=>message.type==='tool')).toBe(true);
});

it('delivers a real first model chunk while generation is held open, with a replacing final', async () => {
  let release!: () => void; const hold = new Promise<void>(resolve => {release=resolve;});
  let first!: () => void; const received = new Promise<void>(resolve => {first=resolve;});
  class HeldModel extends FakeListChatModel {
    override bindTools() { return this; }
    override async *_streamResponseChunks(...args: Parameters<FakeListChatModel['_streamResponseChunks']>) {
      for (const text of ['A', 'B']) {
        const chunk = new ChatGenerationChunk({text,message:new AIMessageChunk(text)});
        yield chunk;
        await args[2]?.handleLLMNewToken(text, undefined, undefined, undefined, undefined, {chunk});
        if(text==='A') await hold;
      }
    }
  }
  const events: Record<string,unknown>[]=[]; let settled=false;
  const task=runAgent({model:new HeldModel({responses:['AB']}),tools:[],messages:[new HumanMessage('Hello')],systemPrompt:'Answer',onStreamEvent:async event=>{events.push(event);if(event.kind==='text_delta')first();}}).finally(()=>{settled=true;});
  try {
    await received; expect(settled).toBe(false); expect(events).toContainEqual(expect.objectContaining({kind:'text_delta',text:'A'}));
  } finally { release(); }
  expect(await task).toBe('AB');
  const deltas=events.filter(event=>event.kind==='text_delta'); const finals=events.filter(event=>event.kind==='text_final');
  expect(deltas.map(event=>event.text).join('')).toBe('AB'); expect(finals).toHaveLength(1); expect(finals[0].messageId).toBe(deltas[0].messageId);
});

it('does not expose reasoning or nontext blocks, and bounds Worker text', async () => {
  const events: Record<string,unknown>[]=[];
  const model=new FakeStreamingChatModel({chunks:[new AIMessageChunk({content:[{type:'reasoning',text:'SECRET_REASONING'},{type:'text',text:'Visible'}],additional_kwargs:{reasoning_content:'SECRET_INTERNAL'}})]});
  expect(await runAgent({model,tools:[],systemPrompt:'Answer',messages:[new HumanMessage('Hello')],onStreamEvent:async event=>{events.push(event);}})).toBe('Visible');
  expect(JSON.stringify(events)).not.toMatch(/SECRET_/);
  const workerEvents: Record<string,unknown>[]=[];
  await runAgent({model:fakeModel().respond(new AIMessage('X'.repeat(3000))),tools:[],systemPrompt:'Research',messages:[new HumanMessage('Hello')],agentRole:'worker',workerId:randomUUID(),onStreamEvent:async event=>{workerEvents.push(event);}});
  expect(workerEvents).toContainEqual(expect.objectContaining({kind:'text_final',text:'X'.repeat(2000),role:'worker'}));
  expect(workerEvents.every(event=>agentStreamEventSchema.safeParse(event).success)).toBe(true);
});

it('inherits Worker observers explicitly and separates model round message IDs', async () => {
  const events: Record<string,unknown>[]=[];
  const model=fakeModel().respond(new AIMessage({content:'Delegating',tool_calls:[{id:'delegate',name:'delegate_task',args:{task:'Research'}}]})).respond(new AIMessage('Worker facts')).respond(new AIMessage('Master synthesis'));
  const result=await generateConversationReply({model,instruction:'Research',note:null,history:[],onStreamEvent:async event=>{events.push(event);}});
  expect(result.content).toBe('Master synthesis');
  expect(events).toContainEqual(expect.objectContaining({kind:'text_final',role:'worker',workerId:expect.any(String),text:'Worker facts'}));
  const master=events.filter(event=>event.kind==='text_final'&&event.role==='master');
  expect(master.map(event=>event.text)).toEqual(['Delegating','Master synthesis']); expect(new Set(master.map(event=>event.messageId)).size).toBe(2);
  expect(events.every(event=>agentStreamEventSchema.safeParse(event).success)).toBe(true);
});

it('emits tool start before a held tool settles and leaves failures as business outcomes', async () => {
  let release!:()=>void; const hold=new Promise<string>(resolve=>{release=()=>resolve('result');});
  let started!:()=>void; const first=new Promise<void>(resolve=>{started=resolve;});
  const events:Record<string,unknown>[]=[]; let done=false;
  const model=fakeModel().respondWithTools([{name:'lookup',args:{}}]).respond(new AIMessage('Done'));
  const task=runAgent({model,tools:[tool(()=>hold,{name:'lookup',description:'read',schema:z.object({})})],systemPrompt:'Answer',messages:[new HumanMessage('Hi')],onStreamEvent:async event=>{events.push(event);if(event.kind==='tool_start')started();}}).finally(()=>{done=true;});
  try {await first;expect(done).toBe(false);expect(events.some(event=>event.kind==='tool_end')).toBe(false);} finally {release();}
  expect(await task).toBe('Done'); expect(events.filter(event=>event.kind==='tool_end')).toHaveLength(1);
});

it('keeps durable clarification messages equal to invoke and does not replay reads on resume', async () => {
  const tools = [createClarificationTool()];
  const makeModel=()=>fakeModel().respondWithTools([{name:'ask_user',args:{question:'Which?'}}]);
  const base={tools,systemPrompt:'Ask',messages:[new HumanMessage('Hi')],signal:new AbortController().signal};
  const plain=await durableInvokeAgent({...base,model:makeModel()},{checkpointer:new MemorySaver(),threadId:randomUUID()});
  const checkpointer=new MemorySaver(); const threadId=randomUUID();
  const streamed=await durableInvokeAgent({...base,model:makeModel(),onStreamEvent:async()=>{}},{checkpointer,threadId});
  expect(streamed.status).toBe(plain.status);expect(streamed.messages.map(message=>({type:message.type,content:message.content}))).toEqual(plain.messages.map(message=>({type:message.type,content:message.content})));
  if(streamed.status==='completed') throw new Error('expected clarification');
  const model=fakeModel().respond(new AIMessage('Answered'));
  const result=await durableInvokeAgent({...base,model,onStreamEvent:async()=>{}},{checkpointer,threadId,existingToolMessages:streamed.messages,resume:{pendingId:streamed.pending.id,answer:'this'}});
  expect(result).toMatchObject({status:'completed',content:'Answered'});expect(model.callCount).toBe(1);
});

it('settles cancelled tool work and frees run slots without retrying models', async () => {
  const controller=new AbortController(); let started!:()=>void; const first=new Promise<void>(resolve=>{started=resolve;});let settled=false;
  const lookup=tool(async()=>{started();try{await new Promise<void>((_,reject)=>{controller.signal.addEventListener('abort',()=>reject(controller.signal.reason),{once:true});});}finally{settled=true;}},{name:'lookup',description:'read',schema:z.object({})});
  const model=fakeModel().respondWithTools([{name:'lookup',args:{}}]);
  const task=runAgent({model,tools:[lookup],systemPrompt:'Read',messages:[new HumanMessage('Hi')],signal:controller.signal,onStreamEvent:async()=>{}});
  const rejection=expect(task).rejects.toThrow('Stopped');await first;controller.abort(new Error('Stopped'));await rejection;
  expect(settled).toBe(true);expect(model.callCount).toBe(1);
  await expect(runAgent({model:fakeModel().respond(new AIMessage('Next')),tools:[],systemPrompt:'Read',messages:[new HumanMessage('Hi')],onStreamEvent:async()=>{}})).resolves.toBe('Next');
});

it('does not permanently drop stream events when persisting one event is briefly slow', async () => {
  const events: Record<string, unknown>[] = [];
  const lookup = tool(() => 'facts', { name: 'lookup', description: 'read', schema: z.object({}) });
  const model = fakeModel().respondWithTools([{ name: 'lookup', args: {} }]).respond(new AIMessage('Done'));
  const result = await runAgent({ model, tools: [lookup], systemPrompt: 'Answer', messages: [new HumanMessage('Hi')], onStreamEvent: async event => { events.push(event); await new Promise(resolve => setTimeout(resolve, 150)); } });
  expect(result).toBe('Done');
  expect(events.filter(event => event.kind === 'tool_start')).toHaveLength(1);
  expect(events.filter(event => event.kind === 'tool_end')).toHaveLength(1);
  expect(events).toContainEqual(expect.objectContaining({ kind: 'text_final', role: 'master', text: 'Done' }));
});

it('a hanging callback cannot prevent final response or hold tools indefinitely', async () => {
  const model=fakeModel().respond(new AIMessage('Final'));
  await expect(runAgent({model,tools:[],systemPrompt:'Answer',messages:[new HumanMessage('Hi')],onStreamEvent:async()=>new Promise<void>(()=>{})})).resolves.toBe('Final');
  expect(model.callCount).toBe(1);
});
