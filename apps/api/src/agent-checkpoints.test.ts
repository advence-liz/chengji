import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { emptyCheckpoint } from '@langchain/langgraph-checkpoint';
import { AIMessage, HumanMessage, isToolMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { durableInvokeAgent, createClarificationTool } from '../../../packages/agent/src/durable-runtime.ts';
import { migrateAgentCheckpoints, PostgresAgentCheckpointer } from './agent-checkpoints.ts';
import { AgentRunStore,migrateAgentRuns } from './agent-runs.ts';

let db: PGlite; let pool: Pool;
beforeAll(async () => { db = new PGlite(); await db.waitReady; pool = new Pool({ ...createPgConfig(db), max: 1 }); await migrateAgentCheckpoints(pool); await migrateAgentRuns(pool); });
afterAll(async () => { await pool?.end(); await db?.close(); });
it.each(['checkpoint','writes'] as const)('atomically rejects stale %s after cancellation occurs just after the outer lease check',async operation=>{
  const store=new AgentRunStore(pool);const userId=randomUUID();const run=await store.begin(userId,randomUUID(),randomUUID());
  let checks=0;
  const saver=new PostgresAgentCheckpointer(pool,userId,run.threadId,async()=>{
    await store.fence(userId,run.run.id,run.token);checks++;
    await store.cancel(userId,run.run.id);
  },{id:run.run.id,token:run.token});
  const checkpoint=emptyCheckpoint();const config={configurable:{thread_id:run.threadId,checkpoint_id:checkpoint.id}};
  const action=operation==='checkpoint'?saver.put(config,checkpoint,{source:'loop',step:1,parents:{}},{}):saver.putWrites(config,[['messages','old-owner-write']], 'stale-task');
  await expect(action).rejects.toHaveProperty('code','RUN_LEASE_LOST');expect(checks).toBe(1);
  expect((await pool.query('SELECT checkpoint_id FROM agent_graph_checkpoints WHERE user_id=$1 AND thread_id=$2',[userId,run.threadId])).rowCount).toBe(0);
  expect((await pool.query('SELECT checkpoint_id FROM agent_graph_writes WHERE user_id=$1 AND thread_id=$2',[userId,run.threadId])).rowCount).toBe(0);
});
it('does not let an old token overwrite or delete checkpoints after an explicitly retried new owner has written',async()=>{
  const store=new AgentRunStore(pool);const userId=randomUUID();const conversationId=randomUUID();const requestId=randomUUID();
  const first=await store.begin(userId,conversationId,requestId);
  const oldSaver=new PostgresAgentCheckpointer(pool,userId,first.threadId,undefined,{id:first.run.id,token:first.token});
  await store.cancel(userId,first.run.id);await store.queueRetry(userId,conversationId,requestId);
  const second=await store.begin(userId,conversationId,requestId);expect(second.token).not.toBe(first.token);
  const current=new PostgresAgentCheckpointer(pool,userId,second.threadId,undefined,{id:second.run.id,token:second.token});
  const checkpoint=emptyCheckpoint();checkpoint.channel_values={owner:'current'};
  const config=await current.put({configurable:{thread_id:second.threadId}},checkpoint,{source:'loop',step:2,parents:{}},{});
  await current.putWrites(config,[['__error__','current-owner']], 'same-task');
  await expect(oldSaver.put(config,{...checkpoint,channel_values:{owner:'stale'}},{source:'loop',step:3,parents:{}},{})).rejects.toHaveProperty('code','RUN_LEASE_LOST');
  await expect(oldSaver.putWrites(config,[['__error__','stale-owner']], 'same-task')).rejects.toHaveProperty('code','RUN_LEASE_LOST');
  await expect(oldSaver.deleteThread(first.threadId)).rejects.toHaveProperty('code','RUN_LEASE_LOST');
  const restored=await current.getTuple(config);
  expect(restored?.checkpoint.channel_values).toEqual({owner:'current'});expect(restored?.pendingWrites).toEqual([['same-task','__error__','current-owner']]);
});
it('persists serialized graph checkpoints across saver destruction and isolates owners and threads', async () => {
  const threadId = randomUUID();
  const checkpoint = emptyCheckpoint(); checkpoint.channel_values = { marker: 'durable-state' };
  const config = { configurable: { thread_id: threadId, checkpoint_ns: '' } };
  const saved = await new PostgresAgentCheckpointer(pool, 'alice', threadId).put(config, checkpoint, { source: 'loop', step: 1, parents: {} }, {});
  const restored = await new PostgresAgentCheckpointer(pool, 'alice', threadId).getTuple(saved);
  expect(restored?.checkpoint.channel_values).toEqual({ marker: 'durable-state' });
  expect(await new PostgresAgentCheckpointer(pool, 'bob', threadId).getTuple(saved)).toBeUndefined();
  await expect(new PostgresAgentCheckpointer(pool, 'alice', randomUUID()).getTuple(saved)).rejects.toThrow(/thread/i);
});

it('interrupts before a dangerous side effect, reconstructs runtime and resumes the original graph without repeating committed work', async () => {
  const threadId = randomUUID();
  let ordinary = 0; let dangerous = 0;
  const tools = [
    tool(() => { ordinary++; return JSON.stringify({ outcome: 'succeeded' }); }, { name: 'create_note', description: 'Create', schema: z.object({}) }),
    tool(() => { dangerous++; return JSON.stringify({ outcome: 'succeeded' }); }, { name: 'trash_note', description: 'Trash', schema: z.object({ id: z.string() }) }),
  ];
  const initial = fakeModel().respondWithTools([{ name: 'create_note', args: {} }]).respondWithTools([{ name: 'trash_note', args: { id: 'saved-target' } }]).respond(new AIMessage('done'));
  const options = () => ({ checkpointer: new PostgresAgentCheckpointer(pool, 'alice', threadId), threadId });
  const first = await durableInvokeAgent({ model: initial, tools, messages: [new HumanMessage('create then trash')], systemPrompt: 'Execute requested actions', signal: new AbortController().signal }, options());
  expect(first.status).toBe('waiting_approval');
  expect(ordinary).toBe(1); expect(dangerous).toBe(0);
  if (first.status === 'completed') throw new Error('Expected approval');
  expect(first.pending.value).toMatchObject({ kind: 'approval', tool: 'trash_note', args: { id: 'saved-target' } });
  const snapshot=await options().checkpointer.getTuple({configurable:{thread_id:threadId}});
  expect(Array.isArray(snapshot?.checkpoint.channel_values.messages)).toBe(true);
  const restored = fakeModel().respond(new AIMessage('done'));
  const second = await durableInvokeAgent({ model: restored, tools, messages: [], systemPrompt: 'Execute requested actions', signal: new AbortController().signal }, { ...options(), resume: { pendingId: first.pending.id, decision: 'approve' } });
  expect(second.status).toBe('completed');
  expect(ordinary).toBe(1); expect(dangerous).toBe(1);
  expect(second.messages.filter(isToolMessage)).toHaveLength(2);
  expect(restored.callCount).toBe(1);
});
it('persists replay-safe task writes, special-channel updates and message prototypes in deterministic order',async()=>{
  const threadId=randomUUID();const saver=new PostgresAgentCheckpointer(pool,'alice',threadId);const checkpoint=emptyCheckpoint();
  checkpoint.channel_values={messages:[new AIMessage('Persisted model state')]};
  const config=await saver.put({configurable:{thread_id:threadId}},checkpoint,{source:'loop',step:2,parents:{}},{});
  await saver.putWrites(config,[['messages','original']], 'task-b','b');
  await saver.putWrites(config,[['messages','must-not-overwrite']], 'task-b','b');
  await saver.putWrites(config,[['messages','earlier']], 'task-a','a');
  await saver.putWrites(config,[['__error__','first-error']], 'task-b','b');
  await saver.putWrites(config,[['__error__','updated-error']], 'task-b','b');
  const restored=await new PostgresAgentCheckpointer(pool,'alice',threadId).getTuple(config);
  expect(restored?.checkpoint.channel_values.messages).toHaveLength(1);
  expect(restored?.checkpoint.channel_values.messages).toEqual([expect.any(AIMessage)]);
  expect(restored?.pendingWrites).toEqual([['task-a','messages','earlier'],['task-b','__error__','updated-error'],['task-b','messages','original']]);
  const listed=[];for await(const tuple of saver.list({configurable:{thread_id:threadId}},{filter:{step:2},limit:1}))listed.push(tuple);
  expect(listed).toHaveLength(1);
  await saver.deleteThread(threadId);expect(await saver.getTuple(config)).toBeUndefined();
});
// Direct durableInvokeAgent callers supply the exact final authorized tools; it never injects ask_user implicitly.
it.each(['reject','clarify'] as const)('reconstructs a paused graph with explicitly granted tools and reports the actual %s result rather than repeating interruption',async mode=>{
  const threadId=randomUUID();let mutations=0;
  const tools=[createClarificationTool(),tool(()=>{mutations++;return '{"outcome":"succeeded"}';},{name:'trash_file',description:'Trash',schema:z.object({})})];
  const initial=fakeModel().respondWithTools([{name:mode==='reject'?'trash_file':'ask_user',args:mode==='reject'?{}:{question:'Which folder?'}}]).respond(new AIMessage('done'));
  const options=()=>({checkpointer:new PostgresAgentCheckpointer(pool,'alice',threadId),threadId});
  const first=await durableInvokeAgent({model:initial,tools,messages:[new HumanMessage('organize')],systemPrompt:'Organize',signal:new AbortController().signal},options());
  expect(first.status).toBe(mode==='reject'?'waiting_approval':'waiting_input');
  if(first.status==='completed')throw new Error('Expected pause');
  const resume=mode==='reject'?{pendingId:first.pending.id,decision:'reject' as const}:{pendingId:first.pending.id,answer:'Inbox'};
  const result=await durableInvokeAgent({model:fakeModel().respond(new AIMessage('done')),tools,messages:[],systemPrompt:'Organize',signal:new AbortController().signal},{...options(),resume});
  expect(result.status).toBe('completed');expect(mutations).toBe(0);
  const output=result.messages.filter(isToolMessage).at(-1);expect(JSON.parse(String(output?.content))).toMatchObject(mode==='reject'?{outcome:'rejected'}:{outcome:'answered',answer:'Inbox'});
});
it('does not turn a hallucinated unavailable write tool into an approval grant',async()=>{
  const threadId=randomUUID();const model=fakeModel().respondWithTools([{name:'trash_note',args:{id:'unavailable'}}]).respond(new AIMessage('No write tool available'));
  const result=await durableInvokeAgent({model,tools:[],messages:[new HumanMessage('read only')],systemPrompt:'Read only',signal:new AbortController().signal},{threadId,checkpointer:new PostgresAgentCheckpointer(pool,'alice',threadId)});
  expect(result.status).toBe('completed');expect(result.messages.filter(isToolMessage).at(-1)?.status).toBe('error');
});
it('preserves workspace, script and personal-memory budgets across reconstructed clarification resumes',async()=>{
  const threadId=randomUUID();let reads=0;let scripts=0;let memories=0;
  const tools=[
    createClarificationTool(),
    tool(()=>{reads++;return '{"items":[]}';},{name:'list_folders',description:'Read',schema:z.object({})}),
    tool(()=>{scripts++;return '{"value":1}';},{name:'run_script',description:'Compute',schema:z.object({})}),
    tool(()=>{memories++;return '{"memories":[]}';},{name:'search_personal_memories',description:'Search preferences',schema:z.object({})}),
  ];
  const calls=[...Array.from({length:11},()=>({name:'list_folders',args:{}})),{name:'run_script',args:{}},...Array.from({length:3},()=>({name:'search_personal_memories',args:{}}))];
  const initial=fakeModel().respondWithTools(calls).respondWithTools([{name:'ask_user',args:{question:'Continue?'}}]);
  const options=()=>({checkpointer:new PostgresAgentCheckpointer(pool,'alice',threadId),threadId});
  const first=await durableInvokeAgent({model:initial,tools,messages:[new HumanMessage('Inspect and compute')],systemPrompt:'Inspect',signal:new AbortController().signal},options());
  expect(first.status).toBe('waiting_input');if(first.status==='completed')throw new Error('Expected pause');
  expect([reads,scripts,memories]).toEqual([11,1,3]);
  const resumed=fakeModel().respond(new AIMessage({content:'',tool_calls:[{id:'resume-read-1',name:'list_folders',args:{}},{id:'resume-read-2',name:'list_folders',args:{}},{id:'resume-script',name:'run_script',args:{}},{id:'resume-memory',name:'search_personal_memories',args:{}}]})).respond(new AIMessage('Limits respected'));
  const result=await durableInvokeAgent({model:resumed,tools,messages:[],systemPrompt:'Inspect',signal:new AbortController().signal},{...options(),resume:{pendingId:first.pending.id,answer:'Continue'}});
  expect(result.status).toBe('completed');expect([reads,scripts,memories],JSON.stringify(result.messages.filter(isToolMessage).slice(-4).map(message=>({name:message.name,content:message.content})))).toEqual([12,1,3]);
  const failures=result.messages.filter(isToolMessage).map(message=>{try{return JSON.parse(String(message.content)).code;}catch{return undefined;}});
  expect(failures).toEqual(expect.arrayContaining(['WORKSPACE_CALL_LIMIT','SCRIPT_CALL_LIMIT','MEMORY_CALL_LIMIT']));
});
it('refuses a cancelled resume before a dangerous tool can execute',async()=>{
  const threadId=randomUUID();let mutations=0;
  const tools=[tool(()=>{mutations++;return 'success';},{name:'trash_note',description:'Trash',schema:z.object({})})];
  const options=()=>({checkpointer:new PostgresAgentCheckpointer(pool,'alice',threadId),threadId});
  const first=await durableInvokeAgent({model:fakeModel().respondWithTools([{name:'trash_note',args:{}}]),tools,messages:[new HumanMessage('trash')],systemPrompt:'Trash',signal:new AbortController().signal},options());
  if(first.status==='completed')throw new Error('Expected pause');
  await expect(durableInvokeAgent({model:fakeModel().respond(new AIMessage('not reached')),tools,messages:[],systemPrompt:'Trash',signal:AbortSignal.abort()},{...options(),resume:{pendingId:first.pending.id,decision:'approve'}})).rejects.toHaveProperty('name','AbortError');
  expect(mutations).toBe(0);
});
