import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { expect, it } from 'vitest';
import { generateConversationReply } from './index.ts';
import { verifySchedule } from '../../core/src/schedule-verification.ts';
import { workerReadTools, restoredWorkspaceUsage } from './delegation-tools.ts';
import { createWorkspaceTools } from './workspace-tools.ts';
const source={kind:'note' as const,id:'8e139a99-f73e-418d-893f-e68759478267',revision:1};
const read=async()=>({source,text:'2026-12-12\n10:30-11:00 A参观\n11:00-11:30 A散步',offset:0,nextOffset:null});
it('does not let a model claim verification without application result',async()=>{
 const model=fakeModel().respond(new AIMessage('方案已验证，B散步不存在冲突。'));
 const reply=await generateConversationReply({model,note:null,instruction:'核验完整方案与保留活动是否时间冲突',history:[]});
 expect(reply.verification?.status).toBe('unverified'); expect(reply.content).toContain('未验证');
});
it('uses structured tool plan, not fabricated final prose, as verified output',async()=>{
 const discovery=await verifySchedule({sources:[source],plan:[]},read);
 const input={sources:[source],plan:discovery.sourceActivities.map(a=>({kind:'retained' as const,activityId:a.activityId,quote:a.quote,offset:a.offset,date:a.date,start:a.start,end:a.end,label:a.label}))};
 const result=await verifySchedule(input,read);
 const model=fakeModel().respondWithTools([{name:'verify_schedule',args:input}]).respond(new AIMessage('B散步已验证。'));
 const workspace={execute:async()=>result,revalidateSchedule:async()=>result};
 const reply=await generateConversationReply({model,note:null,instruction:'核验完整方案',history:[],workspace});
 expect(reply.verification?.status).toBe('verified'); expect(reply.content).toContain('A散步'); expect(reply.businessResults?.some(r=>r.tool==='schedule_verification')).toBe(true);
});
it('downgrades a result when source freshness cannot be established',async()=>{
 const model=fakeModel().respondWithTools([{name:'verify_schedule',args:{sources:[source],plan:[]}}]).respond(new AIMessage('已验证。'));
 const reply=await generateConversationReply({model,note:null,instruction:'核验方案',history:[],workspace:{execute:async()=>({...await verifySchedule({sources:[source],plan:[]},read),status:'verified'})}});
 expect(reply.verification?.status).toBe('unverified');
});
it('charges internal verification source reads to shared budgets and persists usage',async()=>{
 const tools=createWorkspaceTools({workspace:{execute:async(_operation,_signal,metadata)=>{
  const finish=metadata?.reserveRead?.(4000);finish?.(55);
  return await verifySchedule({sources:[source],plan:[]},read);
 }},signal:new AbortController().signal,businessResults:[]});
 const verifier=tools.find(t=>t.name==='verify_schedule')!;
 const output=JSON.parse(await verifier.invoke({sources:[source],plan:[]}));
 expect(output.readUsage).toEqual({calls:1,chars:55});
 for(let count=0;count<5;count++) await verifier.invoke({sources:[source],plan:[]});
 await expect(verifier.invoke({sources:[source],plan:[]})).rejects.toMatchObject({code:'WORKSPACE_CALL_LIMIT'});
});
it('restores internal source read usage and fails closed if usage is missing',()=>{
 const names=new Set(['verify_schedule']);const content=JSON.stringify({readUsage:{calls:3,chars:1200}});
 expect(restoredWorkspaceUsage([new ToolMessage({name:'verify_schedule',tool_call_id:'v1',content})],names)).toEqual({calls:4,outputChars:content.length+1200});
 expect(restoredWorkspaceUsage([new ToolMessage({name:'verify_schedule',tool_call_id:'v2',content:'{}'})],names)).toEqual({calls:13,outputChars:16002});
});
it('keeps verification out of Worker original seven read tools',()=>{
 const tools=createWorkspaceTools({workspace:{execute:async()=>({})},signal:new AbortController().signal,businessResults:[]});
 expect(tools.some(t=>t.name==='verify_schedule')).toBe(true);expect(workerReadTools(tools).some(t=>t.name==='verify_schedule')).toBe(false);
});
