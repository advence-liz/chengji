import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { DomainError } from '../../../packages/core/src/index.ts';
import { migrateNotes } from './store.ts';
import { migrateConversationMemory } from './conversation-store.ts';
import { migrateBackgroundTasks, registerBackgroundTasks } from './background-tasks.ts';

it('persists original-task followups once, consumes them after the original turn, and replays an owned event timeline', async () => {
  const db = new PGlite(); await db.waitReady;
  const pool = new Pool({ ...createPgConfig(db), max: 1, idleTimeoutMillis: 0 });
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => reply.code(error instanceof DomainError ? error.status : 500).send({ error: error instanceof Error ? error.message : 'failed' }));
  let finish!: () => void;
  const calls: { requestId: string; content: string; create: boolean }[] = [];
  let configuredBudget=180_000;
  try {
    await migrateNotes(pool); await migrateConversationMemory(pool); await migrateBackgroundTasks(pool);
    registerBackgroundTasks(app, { pool, executionBudget:async()=>configuredBudget, requireUser: async request => String(request.headers.authorization ?? 'alice'), execute: async (_user, value) => {
      calls.push(value);
      if (calls.length === 1) await new Promise<void>(resolve => { finish = resolve; });
      return { answer: value.content };
    } });
    await app.ready();
    const task = { id: randomUUID(), conversationId: randomUUID(), requestId: randomUUID(), content: 'original', noteId: null, create: true };
    expect((await app.inject({ method: 'POST', url: '/api/tasks', payload: task })).statusCode).toBe(202);
    await expect.poll(() => calls.length).toBe(1);
    const followup = { id: randomUUID(), content: 'additional condition' };
    configuredBudget=300_000;
    for (let index = 0; index < 2; index++) expect((await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/followups`, payload: followup })).statusCode).toBe(202);
    expect(calls).toHaveLength(1);
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/followups`, payload: { ...followup, content: 'changed' } })).statusCode).toBe(409);
    finish();
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1]).toMatchObject({ requestId: followup.id, originalRequestId:task.requestId, executionBudgetMs:180_000, content: followup.content, create: false });
    await expect.poll(async () => (await app.inject({ url: `/api/tasks/${task.id}` })).json().status).toBe('completed');
    expect((await app.inject({ url: `/api/tasks/${task.id}` })).json().input.content).toBe('original');
    const records = (await app.inject({ url: `/api/tasks/${task.id}/followups` })).json().items;
    expect(records).toEqual([expect.objectContaining({ id: followup.id, status: 'completed' })]);
    const timeline = await app.inject({ url: `/api/tasks/${task.id}/events` });
    expect(timeline.statusCode).toBe(200);
    const events = timeline.json().items;
    expect(events.length).toBeGreaterThan(3);
    expect(new Set(events.map((event: { id: number }) => event.id)).size).toBe(events.length);
    expect((await app.inject({ url: `/api/tasks/${task.id}/events?after=${events.at(-1).id}` })).json().items).toEqual([]);
    expect((await app.inject({ url: `/api/tasks/${task.id}/events`, headers: { authorization: 'bob' } })).statusCode).toBe(404);
    await pool.query('CREATE TABLE agent_workspace_receipts(user_id text,request_id uuid,result jsonb)');
    await pool.query("INSERT INTO agent_workspace_receipts VALUES('alice',$1,'{\"outcome\":\"succeeded\"}')",[task.requestId]);
    await pool.query("UPDATE background_tasks SET status='failed',error='reply failed' WHERE id=$1",[task.id]);
    expect((await app.inject({url:`/api/tasks/${task.id}`})).json()).toMatchObject({executionOutcome:'partial',successfulOperations:1,replyStatus:'failed'});
  } finally { await app.close(); await pool.end(); await db.close(); }
}, 20_000);

it('cancels a waiting followup by its active request identity without replaying the original task', async () => {
  const db=new PGlite();await db.waitReady;const pool=new Pool({...createPgConfig(db),max:1,idleTimeoutMillis:0});const app=Fastify();
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof DomainError?error.status:500).send({error:error instanceof Error?error.message:'failed'}));
  const executed:string[]=[];
  try {
    await migrateNotes(pool);await migrateConversationMemory(pool);await migrateBackgroundTasks(pool);
    const controls=registerBackgroundTasks(app,{pool,requireUser:async()=> 'alice',execute:async(_user,input)=>{executed.push(input.requestId);if(executed.length>1)throw new DomainError('AGENT_WAITING_INPUT','Wait',409);return {done:true};}});
    await app.ready();const task={id:randomUUID(),conversationId:randomUUID(),requestId:randomUUID(),content:'original',noteId:null,create:true};
    await app.inject({method:'POST',url:'/api/tasks',payload:task});
    await expect.poll(async()=> (await app.inject({url:`/api/tasks/${task.id}`})).json().status).toBe('completed');
    const followup={id:randomUUID(),content:'more'};
    expect((await app.inject({method:'POST',url:`/api/tasks/${task.id}/followups`,payload:followup})).statusCode).toBe(202);
    await expect.poll(async()=> (await app.inject({url:`/api/tasks/${task.id}`})).json().status).toBe('waiting_input');
    expect(await controls.cancel('bob',followup.id)).toBe(false);
    expect(await controls.cancel('alice',followup.id)).toBe(true);
    await expect.poll(async()=> (await app.inject({url:`/api/tasks/${task.id}/followups`})).json().items[0].status).toBe('cancelled');
    expect(executed).toEqual([task.requestId,followup.id]);
    await expect(controls.resume('alice',followup.id)).rejects.toHaveProperty('code','TASK_NOT_WAITING');
    expect((await app.inject({url:`/api/tasks/${task.id}`})).json().input.content).toBe('original');
  } finally {await app.close();await pool.end();await db.close();}
},20_000);

it('reports worker readiness only after a successful poll and withdraws it on database failure', async () => {
  const db=new PGlite();await db.waitReady;const pool=new Pool({...createPgConfig(db),max:1,idleTimeoutMillis:0});const app=Fastify();
  try {
    await migrateNotes(pool);await migrateConversationMemory(pool);await migrateBackgroundTasks(pool);
    const controls=registerBackgroundTasks(app,{pool,requireUser:async()=> 'alice',execute:async()=>({done:true})});
    expect(typeof (controls as unknown as {ready?:unknown}).ready).toBe('function');
    expect(controls.ready()).toBe(false);
    await app.ready();await expect.poll(()=>controls.ready()).toBe(true);
    await pool.query('DROP TABLE background_task_locks');
    await expect.poll(()=>controls.ready()).toBe(false);
    await migrateBackgroundTasks(pool);
    await expect.poll(()=>controls.ready()).toBe(true);
    await app.close();expect(controls.ready()).toBe(false);
  } finally {await app.close();await pool.end();await db.close();}
},20_000);
