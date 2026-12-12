import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { emptyCheckpoint } from '@langchain/langgraph-checkpoint';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { inspectRecoveryBoundary, recoverInterruptedTask } from './task-recovery.ts';
import { createApp } from './app.ts';
import { registerAgentRoutes } from './agent-routes.ts';
import { PostgresAgentCheckpointer } from './agent-checkpoints.ts';
import { transaction } from './store.ts';

const checkpoint = (messages: BaseMessage[]) => ({...emptyCheckpoint(),channel_values:{messages}});
it('only admits clean acknowledged supported tool boundaries, never uncertain writes or pending graph work',()=>{
  const call=new AIMessage({content:'',tool_calls:[{id:'create',name:'create_note',args:{}}]});
  const receipt=new ToolMessage({name:'create_note',tool_call_id:'create',content:'{"outcome":"succeeded"}'});
  expect(inspectRecoveryBoundary(checkpoint([new HumanMessage('work'),call,receipt]),[])).toEqual({writes:1,generated:false});
  expect(inspectRecoveryBoundary(checkpoint([call]),[])).toBeNull();
  expect(inspectRecoveryBoundary(checkpoint([call,receipt]),[['pending','__interrupt__',{}]])).toBeNull();
  expect(inspectRecoveryBoundary(checkpoint([call,new ToolMessage({name:'create_note',tool_call_id:'create',content:'{"outcome":"unknown"}'})]),[])).toBeNull();
  expect(inspectRecoveryBoundary(checkpoint([new AIMessage({content:'',tool_calls:[{id:'shell',name:'unsupported_shell',args:{}}]}),new ToolMessage({name:'unsupported_shell',tool_call_id:'shell',content:'done'})]),[])).toBeNull();
  expect(inspectRecoveryBoundary(checkpoint([]),[])).toBeNull();
});

it('reconstructs an actual clean checkpoint once with owner fencing and rejects cancelled, waiting, exhausted and recovery-limited runs',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'ai-notes-recovery-policy-'));
  const db=new PGlite();await db.waitReady;const pool=new Pool({...createPgConfig(db),max:1,idleTimeoutMillis:0});
  let calls=0;let release!:()=>void;const blocked=new Promise<void>(resolve=>{release=resolve;});
  class Model extends BaseChatModel {
    _llmType(){return 'synthetic-recovery-policy';}bindTools(){return this;}
    async _generate(_messages:BaseMessage[]){calls++;if(calls===1)return {generations:[{text:'',message:new AIMessage({content:'',tool_calls:[{id:'create',name:'create_note',args:{title:'Recovery receipt',document:{type:'doc',content:[]}}}]})}]};if(calls===2)await blocked;return {generations:[{text:'',message:new AIMessage('recovered')} ]};}
  }
  const app=await createApp({pool,dataDir:directory,localIdentity:{id:'owner',name:'Synthetic',email:'policy@device.invalid'},registerRoutes(instance,services){registerAgentRoutes(instance,services,async()=>new Model({}));}});
  const headers={origin:'app://notes'};const task={id:randomUUID(),conversationId:randomUUID(),requestId:randomUUID(),content:'work',noteId:null,create:true,allowWorkspaceWrites:true};
  const decide=async()=>transaction(pool,async client=>{const row=(await client.query('SELECT * FROM background_tasks WHERE id=$1 FOR UPDATE',[task.id])).rows[0];return recoverInterruptedTask(client,row);});
  try {
    expect((await app.inject({method:'POST',url:'/api/tasks',headers,payload:task})).statusCode).toBe(202);await expect.poll(()=>calls).toBe(2);
    const run=(await pool.query('SELECT * FROM agent_runs WHERE request_id=$1',[task.requestId])).rows[0];
    const snapshot=await new PostgresAgentCheckpointer(pool,'owner',run.id).getTuple({configurable:{thread_id:run.id}});
    expect(snapshot?.pendingWrites).toEqual([]);expect(inspectRecoveryBoundary(snapshot!.checkpoint,[])).toEqual({writes:1,generated:false});
    expect(await decide()).toBe('unsupported');
    await pool.query("UPDATE background_tasks SET lease_expires_at=now()-interval '1 second' WHERE id=$1",[task.id]);
    expect(await decide()).toBe('waiting');
    await pool.query('UPDATE agent_runs SET context=NULL WHERE id=$1',[run.id]);expect(await decide()).toBe('unsupported');
    await pool.query('UPDATE agent_runs SET context=$2 WHERE id=$1',[run.id,JSON.stringify(run.context)]);
    await pool.query('UPDATE agent_graph_checkpoints SET thread_id=$2 WHERE thread_id=$1',[run.id,`${run.id}-hidden`]);expect(await decide()).toBe('unsupported');
    await pool.query('UPDATE agent_graph_checkpoints SET thread_id=$1 WHERE thread_id=$2',[run.id,`${run.id}-hidden`]);
    await pool.query("UPDATE agent_runs SET status='waiting_input' WHERE id=$1",[run.id]);expect(await decide()).toBe('unsupported');
    await pool.query("UPDATE agent_runs SET status='cancelled' WHERE id=$1",[run.id]);expect(await decide()).toBe('unsupported');
    await pool.query("UPDATE agent_runs SET status='running',automatic_recoveries=2 WHERE id=$1",[run.id]);expect(await decide()).toBe('unsupported');
    await pool.query('UPDATE agent_runs SET automatic_recoveries=0,consumed_ms=budget_ms WHERE id=$1',[run.id]);expect(await decide()).toBe('unsupported');
    await pool.query('UPDATE agent_runs SET consumed_ms=0 WHERE id=$1',[run.id]);
    await pool.query('UPDATE background_tasks SET cancel_requested=true WHERE id=$1',[task.id]);expect(await decide()).toBe('unsupported');
    await pool.query('UPDATE background_tasks SET cancel_requested=false WHERE id=$1',[task.id]);
    await pool.query("UPDATE background_tasks SET lease_expires_at=now()-interval '1 second' WHERE id=$1",[task.id]);
    await pool.query("UPDATE agent_runs SET lease_expires_at=now()-interval '1 second' WHERE id=$1",[run.id]);
    await pool.query("UPDATE agent_messages SET lease_expires_at=now()-interval '1 second' WHERE request_id=$1 AND role='assistant'",[task.requestId]);
    expect(await transaction(pool,async client=>{const row=(await client.query('SELECT * FROM background_tasks WHERE id=$1 FOR UPDATE',[task.id])).rows[0];await client.query('SAVEPOINT receipt_guard');await client.query('DELETE FROM agent_workspace_receipts WHERE request_id=$1',[task.requestId]);const decision=await recoverInterruptedTask(client,row);await client.query('ROLLBACK TO SAVEPOINT receipt_guard');return decision;})).toBe('unsupported');
    const workers = [{ workerId: randomUUID(), status: 'completed', startedAt: new Date().toISOString(), summary: 'keep success' }, { workerId: randomUUID(), status: 'running', startedAt: new Date().toISOString() }];
    await pool.query("UPDATE agent_messages SET workers=$2 WHERE request_id=$1 AND role='assistant'", [task.requestId, JSON.stringify(workers)]);
    expect(await decide()).toBe('recovered');expect(await decide()).toBe('unsupported');
    const recoveredWorkers = (await pool.query("SELECT workers FROM agent_messages WHERE request_id=$1 AND role='assistant'", [task.requestId])).rows[0].workers;
    expect(recoveredWorkers[0]).toEqual(workers[0]);
    expect(recoveredWorkers[1]).toMatchObject({ status: 'failed', errorCode: 'TURN_LEASE_LOST', finishedAt: expect.any(String) });
    const saved=(await pool.query('SELECT * FROM agent_runs WHERE id=$1',[run.id])).rows[0];expect(saved.status).toBe('queued');expect(saved.automatic_recoveries).toBe(1);expect(saved.owner_token).toBeNull();expect(Number(saved.consumed_ms)).toBeGreaterThan(0);expect(saved.budget_ms).toBe(run.budget_ms);
    release();await expect.poll(async()=> (await pool.query('SELECT status FROM background_tasks WHERE id=$1',[task.id])).rows[0].status).toBe('completed');
    expect((await pool.query("SELECT id FROM notes WHERE title='Recovery receipt'")).rowCount).toBe(1);expect((await pool.query('SELECT id FROM agent_messages WHERE request_id=$1',[task.requestId])).rowCount).toBe(2);
  } finally {release();await app.close();await pool.end();await db.close();await rm(directory,{recursive:true,force:true});}
});
