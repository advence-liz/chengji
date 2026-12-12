import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool, type PoolClient } from 'pg';
import { expect, it, vi } from 'vitest';
import { createApp } from './app.ts';
import { registerAgentRoutes } from './agent-routes.ts';

const headers = { origin: 'app://notes' };
const toolCall = (name: string, args: Record<string, unknown>) => new AIMessage({ content:'',tool_calls:[{id:randomUUID(),name,args}] });
class BoundaryModel extends BaseChatModel {
  constructor(private readonly respond: (messages: BaseMessage[]) => Promise<AIMessage>) { super({}); }
  _llmType() { return 'synthetic-execution-boundary'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) { return { generations:[{text:'',message:await this.respond(messages)}] }; }
}
function gate() { let resolve!:()=>void; const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve}; }
async function fixture(respond: (messages: BaseMessage[]) => Promise<AIMessage>, clock = false) {
  const directory=await mkdtemp(join(tmpdir(),'ai-notes-execution-acceptance-'));
  const db=new PGlite();await db.waitReady;
  const pool=new Pool({...createPgConfig(db),max:1,idleTimeoutMillis:0});
  if(clock) {
    // Inject the same logical clock at SQL invocation and JS timer boundaries, never replace execution.
    const wrap=(target:{query:Pool['query']})=>{
      const query=target.query;
      target.query=((...args:unknown[])=>{
        const stamp=`TIMESTAMPTZ '${new Date(Date.now()).toISOString()}'`;
        if(typeof args[0]==='string')args[0]=args[0].replace(/\bnow\(\)/g,stamp);
        else if(args[0] && typeof args[0]==='object' && 'text' in args[0])args[0]={...args[0],text:String(args[0].text).replace(/\bnow\(\)/g,stamp)};
        return Reflect.apply(query,target,args);
      }) as Pool['query'];
    };
    wrap(pool);
    const connect=pool.connect.bind(pool);
    const wrapped=new WeakSet<object>();
    const decorate=(client:PoolClient)=>{if(!wrapped.has(client)){wrap(client);wrapped.add(client);}return client;};
    pool.connect=((callback?: (...args:unknown[])=>void)=>{
      if(callback)return Reflect.apply(connect,pool,[(error:unknown,client:PoolClient,release:unknown)=>callback(error,client && decorate(client),release)]);
      return connect().then(decorate);
    }) as Pool['connect'];
    vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout']});
  }
  const app=await createApp({pool,dataDir:directory,localIdentity:{id:'acceptance-owner',name:'Synthetic',email:'synthetic@device.invalid'},registerRoutes(instance,services){registerAgentRoutes(instance,services,async()=>new BoundaryModel(respond));}});
  const queue=async(content:string,extra:Record<string,unknown>={})=>{const task={id:randomUUID(),conversationId:randomUUID(),requestId:randomUUID(),content,noteId:null,create:true,...extra};expect((await app.inject({method:'POST',url:'/api/tasks',headers,payload:task})).statusCode).toBe(202);return task;};
  const detail=async(id:string)=>(await app.inject({url:`/api/tasks/${id}`,headers})).json();
  const conversation=async(id:string)=>(await app.inject({url:`/api/conversations/${id}`,headers})).json();
  const close=async()=>{vi.useRealTimers();await app.close();await pool.end();await db.close();await rm(directory,{recursive:true,force:true});};
  return {app,pool,queue,detail,conversation,close};
}

it('commits a real workspace write before model failure, exposes partial success and safely retries the same request without duplicate writes',async()=>{
  let calls=0;let retry=false;
  const f=await fixture(async()=>{calls++;if(calls===1)return toolCall('create_note',{title:'Committed before reply failure',document:{type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'durable content'}]}]}});if(!retry)throw new Error('synthetic model transport failure');return new AIMessage('已核查之前成功保存的笔记，不再重复创建。');});
  try {
    const task=await f.queue('创建笔记然后给出确认',{allowWorkspaceWrites:true});
    await expect.poll(()=>f.detail(task.id)).toMatchObject({status:'failed',executionOutcome:'partial',successfulOperations:1,replyStatus:'failed'});
    const receipts=(await f.app.inject({url:`/api/workspace/receipts?requestId=${task.requestId}`,headers})).json().items;
    expect(receipts).toHaveLength(1);expect(receipts[0].result.outcome).toBe('succeeded');
    const before=await f.conversation(task.conversationId);expect(before.messages.at(-1).status).toBe('failed');
    expect((await f.pool.query('SELECT title FROM notes WHERE user_id=$1 AND title=$2',['acceptance-owner','Committed before reply failure'])).rowCount).toBe(1);
    retry=true;
    expect((await f.app.inject({method:'POST',url:`/api/tasks/${task.id}/retry`,headers})).statusCode).toBe(202);
    await expect.poll(()=>f.detail(task.id)).toMatchObject({status:'completed',requestId:task.requestId,successfulOperations:1,replyStatus:'completed'});
    expect((await f.pool.query('SELECT title FROM notes WHERE user_id=$1 AND title=$2',['acceptance-owner','Committed before reply failure'])).rowCount).toBe(1);
    expect((await f.app.inject({url:`/api/workspace/receipts?requestId=${task.requestId}`,headers})).json().items).toHaveLength(1);
    const diagnostics=(await f.app.inject({url:`/api/runtime/diagnostics?requestId=${task.requestId}`,headers})).json().items;
    expect(diagnostics.filter((event:{stage:string})=>event.stage==='model')).toHaveLength(calls);
    expect(diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({stage:'model',errorCode:'MODEL_FAILED',inputTokens:null,outputTokens:null,usageKnown:false}),expect.objectContaining({stage:'tool',toolName:'create_note',toolCallId:expect.any(String),errorCode:null})]));
    expect(JSON.stringify(diagnostics)).not.toContain('durable content');expect(JSON.stringify(diagnostics)).not.toContain('synthetic model transport failure');
    const after=await f.conversation(task.conversationId);expect(after.messages).toHaveLength(2);expect(after.messages.at(-1).content).toContain('不再重复创建');
  } finally {await f.close();}
});

it('keeps a saved generated original, receipt and source association visible when model finalization fails, then retries without duplicate files',async()=>{
  let calls=0;let retry=false;
  const f=await fixture(async()=>{calls++;if(calls===1)return toolCall('run_script',{code:'(input)=>{emitFile("saved.html","text/html","<h1>independent original</h1>");return {ok:true}}',input:null,saveFiles:true});if(!retry)throw new Error('synthetic post-save model failure');return new AIMessage('原成果已保存，核查后不再重复生成。');});
  try {
    const note=(await f.app.inject({method:'POST',url:'/api/notes',headers,payload:{title:'生成依据',document:{type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'original source revision'}]}]}}})).json();
    const task=await f.queue('生成HTML成果并保存',{allowWorkspaceWrites:true,contextNoteIds:[note.id]});
    await expect.poll(()=>f.detail(task.id)).toMatchObject({status:'failed',executionOutcome:'partial',successfulOperations:1,replyStatus:'failed'});
    const receipt=(await f.app.inject({url:`/api/workspace/receipts?requestId=${task.requestId}`,headers})).json().items;
    expect(receipt).toHaveLength(1);const id=receipt[0].result.items[0].source.id;
    const content=await f.app.inject({url:`/api/library/files/${id}/versions/1/content`,headers});expect(content.statusCode,content.body).toBe(200);expect(content.body).toBe('<h1>independent original</h1>');
    const provenance=(await f.app.inject({url:`/api/library/files/${id}/provenance`,headers})).json();
    expect(provenance).toMatchObject({provenance:{requestId:task.requestId,messageId:expect.any(String),runId:expect.any(String),sources:[{kind:'note',id:note.id,revision:1}]}});
    retry=true;expect((await f.app.inject({method:'POST',url:`/api/tasks/${task.id}/retry`,headers})).statusCode).toBe(202);
    await expect.poll(()=>f.detail(task.id)).toMatchObject({status:'completed',successfulOperations:1,replyStatus:'completed'});
    const replay=(await f.app.inject({url:`/api/workspace/receipts?requestId=${task.requestId}`,headers})).json().items;
    expect(replay).toHaveLength(1);expect(replay[0].result.items[0].source.id).toBe(id);
    expect((await f.pool.query("SELECT id FROM library_files WHERE user_id='acceptance-owner' AND name='saved.html'")).rowCount).toBe(1);
    expect((await f.app.inject({url:`/api/library/files/${id}/provenance`,headers})).json()).toEqual(provenance);
  } finally {await f.close();}
});

it('rolls back generated originals and receipts if source association fails during the real save transaction',async()=>{
  let calls=0;
  const f=await fixture(async()=>{calls++;if(calls===1)return toolCall('run_script',{code:'(input)=>{emitFile("must-rollback.html","text/html","<h1>rollback</h1>");return null}',input:null,saveFiles:true});return new AIMessage('保存未成功，没有可打开的成果。');});
  try {
    // A deterministic database fault at the actual lineage insert, after bytes and original/version rows are prepared.
    await f.pool.query('ALTER TABLE library_file_provenance ADD CONSTRAINT synthetic_association_fault CHECK (false)');
    const task=await f.queue('保存失败应可对账',{allowWorkspaceWrites:true});await expect.poll(()=>f.detail(task.id)).toMatchObject({status:'completed',successfulOperations:0});
    const message=(await f.conversation(task.conversationId)).messages.at(-1);
    expect(message.businessResults[0].data).toMatchObject({outcome:'failed',code:'SCRIPT_FAILED'});
    expect((await f.app.inject({url:`/api/workspace/receipts?requestId=${task.requestId}`,headers})).json().items).toEqual([]);
    expect((await f.pool.query("SELECT id FROM library_files WHERE name='must-rollback.html'")).rowCount).toBe(0);
    expect((await f.pool.query('SELECT files FROM library_generated_receipts WHERE request_id=$1',[task.requestId])).rowCount).toBe(0);
    expect((await f.pool.query('SELECT file_id FROM library_file_provenance')).rowCount).toBe(0);
  } finally {await f.close();}
});

it('consumes each original-task followup through actual Agent turns and lets the new request establish a different plan',async()=>{
  const blocked=gate();let calls=0;
  const plan={id:'original',title:'原始工作',steps:[{id:'one',title:'原始步骤',status:'in_progress'}]};
  const next={id:'followup',title:'补充工作',steps:[{id:'new',title:'补充步骤',status:'in_progress'},{id:'later',title:'稍后步骤',status:'pending'}]};
  const f=await fixture(async()=>{calls++;if(calls===1)return toolCall('update_task_plan',plan);if(calls===2){await blocked.promise;return new AIMessage('原始工作完成');}if(calls===3)return toolCall('update_task_plan',next);return new AIMessage('追加要求已处理');});
  try {
    const task=await f.queue('原始工作');await expect.poll(()=>calls).toBe(2);
    const extra={id:randomUUID(),content:'新增两步补充要求'};
    for(let count=0;count<2;count++)expect((await f.app.inject({method:'POST',url:`/api/tasks/${task.id}/followups`,headers,payload:extra})).statusCode).toBe(202);
    expect((await f.conversation(task.conversationId)).messages).toHaveLength(2);
    blocked.resolve();await expect.poll(()=>f.detail(task.id)).toMatchObject({status:'completed',plan:next,planRequestId:extra.id});
    const result=await f.conversation(task.conversationId);
    expect(result.messages.filter((message:{role:string;requestId:string})=>message.role==='user'&&message.requestId===extra.id)).toHaveLength(1);
    expect((await f.detail(task.id)).input.content).toBe('原始工作');
    expect((await f.app.inject({url:`/api/tasks/${task.id}/followups`,headers})).json().items[0].status).toBe('completed');
    const events=(await f.app.inject({url:`/api/tasks/${task.id}/events`,headers})).json().items;
    expect(events.filter((event:{plan?:unknown})=>event.plan).map((event:{plan:{id:string}})=>event.plan.id)).toEqual(['original','followup']);
  } finally {blocked.resolve();await f.close();}
});

it('wins cancellation at the active Agent boundary and cancels queued followups without consuming them',async()=>{
  const blocked=gate();let calls=0;
  const f=await fixture(async()=>{calls++;await blocked.promise;return new AIMessage('stale result must not commit');});
  try {
    const task=await f.queue('取消竞争');await expect.poll(()=>calls).toBe(1);
    const extra={id:randomUUID(),content:'不能在取消后消费'};
    expect((await f.app.inject({method:'POST',url:`/api/tasks/${task.id}/followups`,headers,payload:extra})).statusCode).toBe(202);
    expect((await f.app.inject({method:'POST',url:`/api/tasks/${task.id}/cancel`,headers})).statusCode).toBe(200);
    blocked.resolve();await expect.poll(()=>f.detail(task.id)).toMatchObject({status:'cancelled',cancelRequested:true});
    expect((await f.app.inject({url:`/api/tasks/${task.id}/followups`,headers})).json().items[0].status).toBe('cancelled');
    const messages=(await f.conversation(task.conversationId)).messages;
    expect(messages.some((message:{content:string})=>message.content==='stale result must not commit')).toBe(false);
    expect(messages.some((message:{requestId:string})=>message.requestId===extra.id)).toBe(false);expect(calls).toBe(1);
  } finally {blocked.resolve();await f.close();}
});

it('restores the persisted plan for the same request after an actual Agent clarification checkpoint',async()=>{
  let calls=0;
  const plan={id:'paused',title:'需补充的信息',steps:[{id:'confirm',title:'核对确认',status:'in_progress'}]};
  const done={...plan,steps:[{...plan.steps[0],status:'completed'}]};
  const f=await fixture(async()=>{calls++;if(calls===1 || calls===3)return toolCall('update_task_plan',plan);if(calls===2)return toolCall('ask_user',{question:'使用哪一个条件？'});if(calls===4)return toolCall('update_task_plan',done);return new AIMessage('按补充条件完成');});
  try {
    const task=await f.queue('需要补充后继续');await expect.poll(()=>f.detail(task.id)).toMatchObject({status:'waiting_input',plan,planRequestId:task.requestId});
    const runs=(await f.app.inject({url:`/api/runs?requestId=${task.requestId}`,headers})).json().items;
    expect(runs[0].status).toBe('waiting_input');
    const resume=await f.app.inject({method:'POST',url:`/api/runs/${runs[0].id}/resume`,headers,payload:{pendingId:runs[0].pending.id,answer:'条件A'}});expect(resume.statusCode,resume.body).toBe(202);
    await expect.poll(()=>f.detail(task.id)).toMatchObject({status:'completed',plan:done,planRequestId:task.requestId});
    const events=(await f.app.inject({url:`/api/tasks/${task.id}/events`,headers})).json().items;
    expect(events.filter((event:{plan?:unknown})=>event.plan).map((event:{kind:string})=>event.kind)).toEqual(['plan','step']);
    expect((await f.conversation(task.conversationId)).messages).toHaveLength(2);
  } finally {await f.close();}
});

it('fences a lost execution owner and preserves consumed budget across the explicit same-request retry',async()=>{
  const blocked=gate();let retry=false;let calls=0;
  const f=await fixture(async()=>{calls++;if(!retry){await blocked.promise;return new AIMessage('stale owner reply');}return new AIMessage('new owner safely resumed');},true);
  try {
    const task=await f.queue('失租后核查重试');await vi.waitFor(()=>expect(calls).toBe(1));
    await vi.advanceTimersByTimeAsync(40_000);
    const before=(await f.pool.query('SELECT id,budget_ms,execution_started_at FROM agent_runs WHERE request_id=$1',[task.requestId])).rows[0];
    await f.pool.query("UPDATE agent_runs SET lease_expires_at=now()-interval '1 millisecond' WHERE id=$1",[before.id]);
    blocked.resolve();await vi.waitFor(async()=>expect(await f.detail(task.id)).toMatchObject({status:'failed',replyStatus:'failed'}));
    const interrupted=(await f.app.inject({url:`/api/runs?requestId=${task.requestId}`,headers})).json().items[0];expect(interrupted.status).toBe('unknown');
    const spent=(await f.pool.query('SELECT consumed_ms,budget_ms FROM agent_runs WHERE id=$1',[before.id])).rows[0];expect(Number(spent.consumed_ms)).toBeGreaterThanOrEqual(40_000);expect(spent.budget_ms).toBe(before.budget_ms);
    retry=true;
    expect((await f.app.inject({method:'POST',url:`/api/tasks/${task.id}/retry`,headers})).statusCode).toBe(202);
    await vi.waitFor(async()=>expect(await f.detail(task.id)).toMatchObject({status:'completed',replyStatus:'completed'}));
    const after=(await f.pool.query('SELECT consumed_ms,budget_ms,id FROM agent_runs WHERE request_id=$1',[task.requestId])).rows[0];expect(after.id).toBe(before.id);expect(after.budget_ms).toBe(before.budget_ms);expect(Number(after.consumed_ms)).toBeGreaterThanOrEqual(Number(spent.consumed_ms));
    const messages=(await f.conversation(task.conversationId)).messages;expect(messages).toHaveLength(2);expect(messages.at(-1).content).toBe('new owner safely resumed');expect(messages.some((message:{content:string})=>message.content==='stale owner reply')).toBe(false);
  } finally {blocked.resolve();await f.close();}
});

it('enforces the remaining cumulative hard deadline on retry rather than granting a fresh budget',async()=>{
  const first=gate(),second=gate();let retry=false;
  const f=await fixture(async()=>{if(!retry){await first.promise;throw new Error('first attempt failure');}await second.promise;return new AIMessage('late retry reply must not commit');},true);
  try {
    const runtime=(await f.app.inject({url:'/api/runtime',headers})).json();
    const configured=await f.app.inject({method:'PATCH',url:'/api/runtime',headers,payload:{baseVersion:runtime.version,config:{...runtime.config,backgroundBudgetMs:30_000}}});expect(configured.statusCode,configured.body).toBe(200);
    const task=await f.queue('累计预算不能重置');await vi.advanceTimersByTimeAsync(1);await vi.waitFor(async()=>expect((await f.detail(task.id)).status).toBe('running'));
    await vi.advanceTimersByTimeAsync(10_000);first.resolve();await vi.waitFor(async()=>expect((await f.detail(task.id)).status).toBe('failed'));
    const spent=(await f.pool.query('SELECT consumed_ms,budget_ms FROM agent_runs WHERE request_id=$1',[task.requestId])).rows[0];expect(spent.budget_ms).toBe(30_000);expect(Number(spent.consumed_ms)).toBeGreaterThanOrEqual(10_000);
    retry=true;expect((await f.app.inject({method:'POST',url:`/api/tasks/${task.id}/retry`,headers})).statusCode).toBe(202);
    await vi.waitFor(async()=>expect((await f.detail(task.id)).status).toBe('running'));
    const remaining=Number(spent.budget_ms)-Number(spent.consumed_ms);
    await vi.advanceTimersByTimeAsync(remaining+1000);await vi.waitFor(async()=>expect((await f.detail(task.id)).status).toBe('failed'));
    second.resolve();await vi.advanceTimersByTimeAsync(1);
    expect((await f.conversation(task.conversationId)).messages.at(-1).status).toBe('failed');
    expect((await f.conversation(task.conversationId)).messages.some((message:{content:string})=>message.content==='late retry reply must not commit')).toBe(false);
  } finally {first.resolve();second.resolve();await f.close();}
});

it('does not consume generated-preview storage for an actual pure calculation tool call',async()=>{
  let calls=0;
  const f=await fixture(async()=>{calls++;if(calls===1)return toolCall('run_script',{code:'(input)=>input.reduce((sum,value)=>sum+value,0)',input:[11,17],saveFiles:false});return new AIMessage('合计28，未生成文件');});
  try {
    const task=await f.queue('只计算合计');await expect.poll(()=>f.detail(task.id)).toMatchObject({status:'completed'});
    const result=(await f.conversation(task.conversationId)).messages.at(-1).businessResults[0].data;
    expect(result).toMatchObject({outcome:'succeeded',value:28,saved:false,items:[]});
    expect((await f.pool.query('SELECT request_id FROM library_generated_previews WHERE request_id=$1',[task.requestId])).rowCount).toBe(0);
    expect(calls).toBe(2);
  } finally {await f.close();}
});

it('opens complete unsaved generated HTML independently after a real conversation tool invocation',async()=>{
  const html='<!doctype html><html><body><h1>Synthetic full preview</h1>'+ 'x'.repeat(1800)+'<p>complete-tail</p></body></html>';
  let calls=0;
  const f=await fixture(async()=>{calls++;if(calls===1)return toolCall('run_script',{code:'(input)=>{emitFile("complete.html","text/html",input);return {ok:true}}',input:html,saveFiles:false});return new AIMessage('预览已生成，未保存资料库');});
  try {
    const task=await f.queue('生成完整HTML预览，不保存');await expect.poll(()=>f.detail(task.id)).toMatchObject({status:'completed'});
    const result=(await f.conversation(task.conversationId)).messages.at(-1).businessResults[0].data;
    expect(result).toMatchObject({saved:false,items:[{name:'complete.html',truncated:true,previewId:expect.any(String),index:0}]});
    const item=result.items[0];
    const url=`/api/library/generated-previews/${item.previewId}/${item.index}`;
    const complete=await f.app.inject({url,headers});expect(complete.statusCode,complete.body).toBe(200);expect(complete.json()).toMatchObject({text:html,truncated:false});
    expect((await f.app.inject({url,headers})).json().text).toBe(html);
    const download=await f.app.inject({url:`${url}/content`,headers});expect(download.statusCode,download.body).toBe(200);expect(download.body).toBe(html);
    expect((await f.pool.query("SELECT id FROM library_files WHERE user_id='acceptance-owner' AND name='complete.html'")).rowCount).toBe(0);
  } finally {await f.close();}
});

it('renews message, run and worker leases and commits after crossing the former execution deadlines',async()=>{
  const blocked=gate();let calls=0;
  const f=await fixture(async()=>{calls++;await blocked.promise;return new AIMessage('long execution committed');},true);
  try {
    const task=await f.queue('长任务');await vi.waitFor(()=>expect(calls).toBe(1));
    for(let index=0;index<13;index++)await vi.advanceTimersByTimeAsync(10_000);
    expect((await f.detail(task.id)).status).toBe('running');
    const live=(await f.pool.query('SELECT lease_expires_at,execution_started_at,budget_ms FROM agent_runs WHERE request_id=$1',[task.requestId])).rows[0];
    expect(new Date(live.lease_expires_at).getTime()).toBeGreaterThan(Date.now());expect(live.budget_ms).toBeGreaterThan(130_000);
    const message=(await f.pool.query("SELECT lease_expires_at FROM agent_messages WHERE request_id=$1 AND role='assistant'",[task.requestId])).rows[0];
    expect(new Date(message.lease_expires_at).getTime()).toBeGreaterThan(Date.now());
    blocked.resolve();await vi.waitFor(async()=>expect(await f.detail(task.id)).toMatchObject({status:'completed',replyStatus:'completed'}));
    expect((await f.conversation(task.conversationId)).messages.at(-1).content).toBe('long execution committed');
    const budget=(await f.pool.query('SELECT consumed_ms FROM agent_runs WHERE request_id=$1',[task.requestId])).rows[0];expect(Number(budget.consumed_ms)).toBeGreaterThanOrEqual(130_000);
  } finally {blocked.resolve();await f.close();}
});
