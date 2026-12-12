import { randomUUID } from 'node:crypto';
import { AIMessage,AIMessageChunk,HumanMessage,SystemMessage,BaseMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import { expect,it,vi } from 'vitest';
import { z } from 'zod';
import { createClarificationTool, durableInvokeAgent } from './durable-runtime.ts';
import { invokeAgent } from './runtime.ts';
import {compactConversationState} from './index.ts';
import {contextFragment,createContextBudget} from './context-budget.ts';
import type {ConversationMessage} from '../../core/src/index.ts';

function summaryHistory():ConversationMessage[]{return Array.from({length:6},(_,round)=>(['user','assistant'] as const).map(role=>({id:`${round}-${role}`,requestId:`turn-${round}`,role,content:round===0?'quote"\\\\🙂'.repeat(1500):`${role}-${round}`,status:'completed' as const,error:null,proposal:null,createdAt:''}))).flat();}
it('rejects a rolling-summary window too small for its fixed prompt before any model call',async()=>{
 const history=summaryHistory();const original=structuredClone(history);
 const model=fakeModel();for(let count=0;count<40;count++)model.respond(new AIMessage('Synthetic summary'));
 await expect(compactConversationState({model,history,previous:null,contextBudget:{maxInputTokens:1024,maxOutputTokens:256}})).rejects.toMatchObject({code:'CONTEXT_WINDOW_EXCEEDED'});
 expect(model.callCount).toBe(0);expect(history).toEqual(original);
});
it('safely fragments rolling summaries against the fixed runtime input budget and output reserve',async()=>{
 const history=summaryHistory();const original=structuredClone(history);
 const model=fakeModel();for(let count=0;count<40;count++)model.respond(new AIMessage('Synthetic rolling summary'));
 const invoke=vi.spyOn(model,'invoke');
 const state=await compactConversationState({model,history,previous:null,contextBudget:{maxInputTokens:8192,maxOutputTokens:1024}});
 expect(model.callCount).toBeGreaterThan(1);expect(state.recent).toEqual(history.slice(2));expect(history).toEqual(original);
 let restored='';
 for(const [messages] of invoke.mock.calls){
  if(!Array.isArray(messages))throw new Error('Expected summary messages');
  const actual=messages.map(message=>{if(!(message instanceof BaseMessage))throw new Error('Expected typed summary message');return message;});
  const serialized=Buffer.byteLength(JSON.stringify({system:actual[0].toJSON(),messages:actual.map(message=>message.toJSON()),tools:[]}));
  expect(serialized+1024).toBeLessThanOrEqual(8192);
  const envelope=JSON.parse(String(actual[1].content));restored+=envelope.nextArchiveFragment;
 }
 const evicted=history.slice(0,2).map(entry=>({role:entry.role,content:entry.content,proposal:null,noteChange:undefined,businessResults:undefined}));
 expect(restored).toBe(JSON.stringify(evicted));
});
it('advances when a lone surrogate fails the budget but its complete emoji fits',()=>{
 const system=new SystemMessage('P'.repeat(600));
 const messages=(fragment:string)=>[system,new HumanMessage(fragment)];
 const emptyBytes=Buffer.byteLength(JSON.stringify({system:system.toJSON(),messages:messages('').map(message=>message.toJSON()),tools:[]}));
 const budget=createContextBudget({maxInputTokens:emptyBytes+256+4,maxOutputTokens:256});
 expect(budget.fits(messages('🙂'.slice(0,1)),system.toJSON())).toBe(false);
 expect(budget.fits(messages('🙂'),system.toJSON())).toBe(true);
 const text='🙂xxx';const fragments:string[]=[];let offset=0;
 while(offset<text.length){const fragment=contextFragment(text.slice(offset),part=>budget.fits(messages(part),system.toJSON()),part=>budget.check(messages(part),system.toJSON()));expect(fragment.length).toBeGreaterThan(0);fragments.push(fragment);expect(fragments.length).toBeLessThan(4);offset+=fragment.length;}
 expect(fragments).toEqual(['🙂','xxx']);expect(fragments.join('')).toBe(text);
});
it.each([0,5,15])('makes non-empty progress at a four-byte Unicode fragment boundary (tail=%s)',async count=>{
 const history=summaryHistory().map((entry,index)=>({...entry,content:index===0?'🙂':index===1?'s'.repeat(count):'s'}));
 const previous={summary:'S',conditions:{},progress:null,recent:history.slice(0,2),throughMessageId:history[1].id};
 const probe=fakeModel().respond(new AIMessage('S'));const observed=vi.spyOn(probe,'invoke');
 await compactConversationState({model:probe,history,previous});
 const prompt=observed.mock.calls[0][0];if(!Array.isArray(prompt)||!(prompt[0] instanceof BaseMessage))throw new Error('Expected summary prompt');
 const system=prompt[0];const empty=[system,new HumanMessage(JSON.stringify({previousSummary:'S',nextArchiveFragment:''}))];
 const maxInputTokens=Buffer.byteLength(JSON.stringify({system:system.toJSON(),messages:empty.map(message=>message.toJSON()),tools:[]}))+256+4;
 const fragments:string[]=[];const model=fakeModel();
 vi.spyOn(model,'invoke').mockImplementation(async input=>{
  if(!Array.isArray(input)||!(input[1] instanceof BaseMessage))throw new Error('Expected summary envelope');
  const fragment=JSON.parse(String(input[1].content)).nextArchiveFragment as string;
  expect(fragment).not.toBe('');fragments.push(fragment);expect(fragments.length).toBeLessThan(200);
  return new AIMessageChunk('S');
 });
 const original=structuredClone(history);
 await compactConversationState({model,history,previous,contextBudget:{maxInputTokens,maxOutputTokens:256}});
 const evicted=history.slice(0,2).map(entry=>({role:entry.role,content:entry.content,proposal:null,noteChange:undefined,businessResults:undefined}));
 expect(fragments.join('')).toBe(JSON.stringify(evicted));expect(history).toEqual(original);
});
const signal=()=>new AbortController().signal;
it('rejects oversized restored or initial message state before any durable model call',async()=>{const model=fakeModel().respond(new AIMessage('must not run'));await expect(durableInvokeAgent({model,systemPrompt:'safe',messages:[new HumanMessage('x'.repeat(130000))],tools:[],signal:signal()},{checkpointer:new MemorySaver(),threadId:randomUUID()})).rejects.toMatchObject({code:'CONTEXT_WINDOW_EXCEEDED'});expect(model.callCount).toBe(0);});
it('rechecks growing tool results before the next durable model invocation',async()=>{const model=fakeModel().respondWithTools([{name:'large_result',args:{}}]).respond(new AIMessage('must not run'));const large=tool(()=> 'x'.repeat(130000),{name:'large_result',description:'bounded test result',schema:z.object({}).strict()});await expect(durableInvokeAgent({model,systemPrompt:'safe',messages:[new HumanMessage('read')],tools:[large],signal:signal()},{checkpointer:new MemorySaver(),threadId:randomUUID()})).rejects.toMatchObject({code:'CONTEXT_WINDOW_EXCEEDED'});expect(model.callCount).toBe(1);});
it('counts the exact persisted checkpoint and answer when resuming clarification',async()=>{const checkpointer=new MemorySaver();const threadId=randomUUID();const first=fakeModel().respond(new AIMessage({content:'',tool_calls:[{name:'ask_user',args:{question:'Need answer'},id:'clarify'}]}));const input={systemPrompt:'safe',messages:[new HumanMessage('x'.repeat(114000))],tools:[createClarificationTool()],signal:signal()};const pending=await durableInvokeAgent({...input,model:first},{checkpointer,threadId});expect(pending.status).toBe('waiting_input');if(pending.status==='completed')throw new Error('Expected suspension');const resumed=fakeModel().respond(new AIMessage('must not run'));await expect(durableInvokeAgent({...input,messages:[],model:resumed},{checkpointer,threadId,resume:{pendingId:pending.pending.id,answer:'y'.repeat(8000)}})).rejects.toMatchObject({code:'CONTEXT_WINDOW_EXCEEDED'});expect(resumed.callCount).toBe(0);});
it('protects the non-durable runtime before every model call as well',async()=>{const model=fakeModel().respond(new AIMessage('must not run'));await expect(invokeAgent({model,systemPrompt:'safe',messages:[new HumanMessage('x'.repeat(130000))],tools:[],signal:signal()})).rejects.toMatchObject({code:'CONTEXT_WINDOW_EXCEEDED'});expect(model.callCount).toBe(0);});
