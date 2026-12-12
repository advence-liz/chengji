import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { afterAll,beforeAll,expect,it } from 'vitest';
import { z } from 'zod';
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { DomainError } from '../../../packages/core/src/index.ts';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { agentToolRegistry, agentPromptDefinitions } from '../../../packages/agent/src/index.ts';
import { triageRoutes } from './triage-routes.ts';
import { ToolRegistry } from '../../../packages/agent/src/tool-registry.ts';
import { RuntimeManagementStore,migrateRuntimeManagement,defaultRuntimeConfig,registerRuntimeManagement } from './runtime-management.ts';
let db:PGlite;let pool:Pool;let store:RuntimeManagementStore;
const tools=new ToolRegistry();tools.register({name:'read_note',description:'Read note',schema:z.object({id:z.string()}),scope:'read',defaultEnabled:true});tools.freeze();
const defs=[{name:'conversation',template:'Answer {{instruction}}',variables:['instruction'],protectedPrefix:'Safety is immutable'}];
beforeAll(async()=>{db=new PGlite();await db.waitReady;pool=new Pool({...createPgConfig(db),max:1});await migrateRuntimeManagement(pool);store=new RuntimeManagementStore(pool,tools,defs);});
afterAll(async()=>{await pool?.end();await db?.close();});
it('persists distinct tool call identities and known model usage through local diagnostic storage',async()=>{
 const requestId=randomUUID();
 for(const toolCallId of ['read-a','read-b']) {const input={requestId,stage:'tool' as const,toolName:'read_note',toolCallId,durationMs:7,errorCode:null};await store.recordDiagnostic('callback-owner',input);}
 await store.recordDiagnostic('callback-owner',{requestId,stage:'model',inputTokens:17,outputTokens:5,durationMs:11,model:'test-model',modelSource:'configured',observedModel:'response-model',availableTools:['read_note'],configVersion:3});
 const rows=await store.diagnostics('callback-owner',{requestId});
 expect(rows.filter(row=>row.stage==='tool').map(row=>row.toolCallId).sort()).toEqual(['read-a','read-b']);
 expect(rows.find(row=>row.stage==='model')).toMatchObject({inputTokens:17,outputTokens:5,usageKnown:true,model:'test-model',modelSource:'configured',observedModel:'response-model',availableTools:['read_note'],configVersion:3});
});
it('persists master and worker identities under the same parent request without leaking child results',async()=>{
 const requestId=randomUUID(),runId=randomUUID(),workerId=randomUUID();
 await store.recordDiagnostic('worker-diagnostic-owner',{requestId,runId,stage:'model',agentRole:'master',durationMs:2});
 await store.recordDiagnostic('worker-diagnostic-owner',{requestId,runId,stage:'model',agentRole:'worker',workerId,inputTokens:7,outputTokens:3});
 const rows=await store.diagnostics('worker-diagnostic-owner',{requestId});
 expect(rows).toHaveLength(2);
 expect(rows.find(row=>row.agentRole==='worker')).toMatchObject({runId,workerId,inputTokens:7,outputTokens:3,usageKnown:true});
 expect(rows.find(row=>row.agentRole==='master')).toMatchObject({runId,workerId:null});
 expect(await store.diagnostics('other',{requestId})).toEqual([]);
 await expect(store.recordDiagnostic('worker-diagnostic-owner',{requestId,stage:'model',agentRole:'worker',workerId,result:'PRIVATE_CHILD_RESULT'} as Parameters<typeof store.recordDiagnostic>[1])).rejects.toThrow();
 await expect(store.recordDiagnostic('worker-diagnostic-owner',{requestId,stage:'model',agentRole:'worker',workerId:'SECRET'} as Parameters<typeof store.recordDiagnostic>[1])).rejects.toThrow();
 await migrateRuntimeManagement(pool);
 expect(await store.diagnostics('worker-diagnostic-owner',{requestId})).toHaveLength(2);
});
it('stores actual API model usage, response identity and final tools from sanitized callbacks',async()=>{
 const runtime=new RuntimeManagementStore(pool,agentToolRegistry,agentPromptDefinitions);
 const userId='actual-triage-callback';const snapshot=await runtime.activate(userId,0,{config:{...defaultRuntimeConfig,model:'configured-triage'},prompts:{triage:'PINNED_API_TRIAGE {{policy}}'}});
 const model=fakeModel().respond(new AIMessage({content:'',usage_metadata:{input_tokens:17,output_tokens:5,total_tokens:22},response_metadata:{model_name:'response-triage'},tool_calls:[{id:'triage-call',name:'classify_request',args:{category:'other',priority:'normal',summary:'synthetic'}}]}));
 const app=Fastify();app.register(triageRoutes,{services:{requireUser:async()=>userId,acquireAgentPermit:async()=>async()=>undefined,runtimeManagement:runtime,requestSignal:()=>undefined},modelFactory:async config=>{expect(config).toEqual(snapshot.config);return model;}});
 try {
  const response=await app.inject({method:'POST',url:'/api/agents/triage',payload:{text:'PRIVATE_REQUEST'}});expect(response.statusCode,response.body).toBe(200);
  const rows=await runtime.diagnostics(userId);expect(rows).toHaveLength(2);
  expect(rows.find(row=>row.stage==='model')).toMatchObject({inputTokens:17,outputTokens:5,usageKnown:true,model:'configured-triage',modelSource:'configured',observedModel:'response-triage',availableTools:['classify_request'],configVersion:1,durationMs:expect.any(Number)});
  expect(rows.find(row=>row.stage==='tool')).toMatchObject({toolName:'classify_request',toolCallId:'triage-call',errorCode:null,durationMs:expect.any(Number)});
  expect(JSON.stringify(rows)).not.toContain('PRIVATE_REQUEST');expect(JSON.stringify(model.calls[0].messages[0].content)).toContain('PINNED_API_TRIAGE');
 }finally{await app.close();}
});

it('persists validated tool, prompt and config versions with atomic activation and restore',async()=>{const first=await store.activate('owner',0,{disabledTools:['read_note'],prompts:{conversation:'Compare {{instruction}}'}});expect(first.version).toBe(1);expect(first.disabledTools).toEqual(['read_note']);const fresh=new RuntimeManagementStore(pool,tools,defs);expect(await fresh.snapshot('owner')).toEqual(first);const second=await store.activate('owner',1,{config:{...defaultRuntimeConfig,model:'new-model'}});expect(second.version).toBe(2);const restored=await store.restore('owner',2,1);expect(restored.version).toBe(3);expect(restored.config.model).toBe(defaultRuntimeConfig.model);expect(restored.disabledTools).toEqual(['read_note']);expect((await store.history('owner')).length).toBe(3);expect((await store.snapshot('other')).version).toBe(0);});
it('rejects stale or unsafe configuration without replacing last good',async()=>{const current=await store.snapshot('owner');await expect(store.activate('owner',0,{})).rejects.toMatchObject({code:'RUNTIME_VERSION_CONFLICT'});await expect(store.activate('owner',current.version,{disabledTools:['not_registered']})).rejects.toMatchObject({code:'UNKNOWN_TOOL'});await expect(store.activate('owner',current.version,{prompts:{conversation:'Lost required slot'}})).rejects.toMatchObject({code:'PROMPT_VARIABLES'});await expect(store.activate('owner',current.version,{config:{...defaultRuntimeConfig,apiKey:'secret'} as typeof defaultRuntimeConfig})).rejects.toThrow();expect(await store.snapshot('owner')).toEqual(current);});
it.each([1024,8192])('rejects output reserve %i at or above the input window before activating a version',async(maxOutputTokens)=>{
  const userId=`invalid-window-${maxOutputTokens}`;
  const previous=await store.activate(userId,0,{config:{...defaultRuntimeConfig,maxInputTokens:4096,maxOutputTokens:256}});
  await expect(store.activate(userId,previous.version,{config:{...previous.config,maxInputTokens:1024,maxOutputTokens}})).rejects.toThrow();
  expect(await store.snapshot(userId)).toEqual(previous);
  expect(await store.history(userId)).toHaveLength(1);
  const next=await store.activate(userId,previous.version,{config:{...previous.config,maxInputTokens:1024,maxOutputTokens:256}});
  expect(next.version).toBe(previous.version+1);
});
it('rejects unusable window configuration at the API without advancing the active version',async()=>{
  const userId='window-route-owner';
  const previous=await store.activate(userId,0,{});
  const app=Fastify();
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof z.ZodError?400:error instanceof DomainError?error.status:500).send({code:error instanceof z.ZodError?'INVALID_INPUT':error instanceof DomainError?error.code:'INTERNAL_ERROR'}));
  registerRuntimeManagement(app,{pool,toolRegistry:tools,promptDefinitions:defs,requireUser:async()=>userId});
  try {
    for(const maxOutputTokens of [1024,8192]) {
      const response=await app.inject({method:'PATCH',url:'/api/runtime',payload:{baseVersion:previous.version,config:{...previous.config,maxInputTokens:1024,maxOutputTokens}}});
      expect(response.statusCode,response.body).toBe(400);
      expect(response.json().code).toBe('INVALID_INPUT');
      expect((await app.inject('/api/runtime')).json()).toEqual(previous);
      expect((await app.inject('/api/runtime/versions')).json().items).toHaveLength(1);
    }
    const valid=await app.inject({method:'PATCH',url:'/api/runtime',payload:{baseVersion:previous.version,config:{...previous.config,maxInputTokens:1024,maxOutputTokens:256}}});
    expect(valid.statusCode,valid.body).toBe(200);
    expect(valid.json().version).toBe(previous.version+1);
    expect((await app.inject({method:'PATCH',url:'/api/runtime',payload:{baseVersion:previous.version,disabledTools:[]}})).statusCode).toBe(409);
  } finally {await app.close();}
});
it('explicitly rejects incompatible provider or model on resume',()=>{const base={version:1,config:defaultRuntimeConfig,disabledTools:[],prompts:store.prompts.snapshot()};expect(()=>store.assertCompatible(base,{...base,config:{...defaultRuntimeConfig,model:'different'}})).toThrow();expect(()=>store.assertCompatible(base,{...base,version:2})).not.toThrow();});
it('exposes only authenticated metadata and synthetic preview without granting write authority',async()=>{const app=Fastify();app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof DomainError?error.status:error instanceof z.ZodError?400:500).send({code:error instanceof DomainError?error.code:'INVALID_INPUT'}));registerRuntimeManagement(app,{pool,toolRegistry:tools,promptDefinitions:defs,requireUser:async request=>{if(!request.headers['x-test-user'])throw new DomainError('UNAUTHORIZED','Sign in',401);return String(request.headers['x-test-user']);},workerReady:()=>true});try{expect((await app.inject('/api/runtime')).statusCode).toBe(401);const headers={'x-test-user':'route-owner'};const preview=await app.inject({method:'POST',url:'/api/runtime/prompts/preview',headers,payload:{name:'conversation'}});expect(preview.json()).toMatchObject({synthetic:true,text:expect.stringContaining('[synthetic instruction]')});expect((await app.inject({method:'POST',url:'/api/runtime/prompts/preview',headers,payload:{name:'conversation',input:{instruction:'private content'}}})).statusCode).toBe(400);expect((await app.inject({url:'/api/runtime/tools?allowWrites=1',headers})).json().items[0]).toMatchObject({name:'read_note',available:true,inputSchema:expect.any(Object)});expect((await app.inject('/api/readiness')).json()).toEqual({status:'ready',database:true,worker:true});}finally{await app.close();}});
it('records only strict diagnostic fields with explicit unknown usage and owner isolation',async()=>{const requestId=randomUUID();const runId=randomUUID();await store.recordDiagnostic('diagnostic-owner',{requestId,runId,stage:'model',model:'deepseek-flash',configVersion:2,durationMs:20});const rows=await store.diagnostics('diagnostic-owner',{requestId});expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({requestId,runId,inputTokens:null,outputTokens:null,usageKnown:false});expect(await store.diagnostics('other',{requestId})).toEqual([]);await expect(store.recordDiagnostic('diagnostic-owner',{requestId,stage:'model',prompt:'secret'} as Parameters<typeof store.recordDiagnostic>[1])).rejects.toThrow();await expect(store.recordDiagnostic('diagnostic-owner',{requestId,stage:'model',errorCode:'Bearer secret'})).rejects.toThrow();});
it('reports worker exceptions as not ready instead of a generic server failure',async()=>{const app=Fastify();registerRuntimeManagement(app,{pool,toolRegistry:tools,promptDefinitions:defs,requireUser:async()=> 'owner',workerReady:()=>{throw new Error('not started');}});try{const reply=await app.inject('/api/readiness');expect(reply.statusCode).toBe(503);expect(reply.json()).toEqual({status:'not-ready',database:true,worker:false});}finally{await app.close();}});
