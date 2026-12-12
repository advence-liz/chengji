import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { createApp } from './app.ts';
import { registerAgentRoutes } from './agent-routes.ts';

const headers = { origin: 'app://notes' };
let db: PGlite; let pool: Pool; let app: Awaited<ReturnType<typeof createApp>>; let directory: string;
let modelFactory = () => fakeModel().respond(new AIMessage('已核对，结论保存在任务会话中。'));
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(),'ai-notes-task-integration-'));
  db = new PGlite(); await db.waitReady; pool = new Pool({ ...createPgConfig(db),max:1 });
  app = await createApp({ pool,dataDir:directory,localIdentity:{ id:'task-owner',name:'Test',email:'task@device.invalid' },registerRoutes(instance,services) { registerAgentRoutes(instance,services,async () => modelFactory()); } });
});
afterAll(async () => { await app?.close(); await pool?.end(); await db?.close(); if (directory) await rm(directory,{ recursive:true,force:true }); });
it('accepts a durable background turn and persists its actual result into the original conversation',async () => {
  const payload = { id:randomUUID(),conversationId:randomUUID(),requestId:randomUUID(),content:'后台核对结论',noteId:null,create:true };
  const accepted = await app.inject({ method:'POST',url:'/api/tasks',headers,payload });
  expect(accepted.statusCode,accepted.body).toBe(202);
  expect(accepted.json()).toMatchObject({ id:payload.id,status:'queued' });
  await expect.poll(async () => (await app.inject({ url:`/api/tasks/${payload.id}`,headers })).json().status,{ timeout:8000,interval:50 }).toBe('completed');
  const result = await app.inject({ url:`/api/conversations/${payload.conversationId}`,headers });
  expect(result.json().messages.at(-1)).toMatchObject({ status:'completed',content:'已核对，结论保存在任务会话中。' });
  const duplicate = await app.inject({ method:'POST',url:'/api/tasks',headers,payload });
  expect(duplicate.statusCode).toBe(202);
  expect((await pool.query('SELECT id FROM agent_messages WHERE conversation_id=$1',[payload.conversationId])).rowCount).toBe(2);
});

it('produces a real model plan tool, persists ordered state and rebuilds it on paginated reopen', async () => {
  const initial = { id:'verify',title:'核对资料',steps:[{id:'read',title:'核对来源',status:'pending'},{id:'answer',title:'给出结论',status:'pending'}] };
  const started = { ...initial,steps:[{...initial.steps[0],status:'in_progress'},initial.steps[1]] };
  const advanced = { ...initial,steps:[{...initial.steps[0],status:'completed'},{...initial.steps[1],status:'in_progress'}] };
  const finished = { ...initial,steps:initial.steps.map(step=>({...step,status:'completed'})) };
  const planCall = (args: unknown) => new AIMessage({content:'',tool_calls:[{id:randomUUID(),name:'update_task_plan',args:args as Record<string,unknown>}]});
  modelFactory = () => fakeModel().respond(planCall(initial)).respond(planCall(started))
    .respond(planCall(advanced)).respond(planCall(finished)).respond(new AIMessage('完成核对'));
  const task = {id:randomUUID(),conversationId:randomUUID(),requestId:randomUUID(),content:'分步骤核对资料',noteId:null,create:true};
  expect((await app.inject({method:'POST',url:'/api/tasks',headers,payload:task})).statusCode).toBe(202);
  await expect.poll(async()=> (await app.inject({url:`/api/tasks/${task.id}`,headers})).json().status,{timeout:8000}).toBe('completed');
  const all: {id:number;kind:string;plan?:unknown}[] = [];
  let cursor = 0;
  for (;;) {
    const page = (await app.inject({url:`/api/tasks/${task.id}/events?after=${cursor}&limit=2`,headers})).json();
    all.push(...page.items);
    if (page.nextCursor===null) break;
    cursor=page.nextCursor;
  }
  expect(all.filter(event=>event.plan).map(event=>event.kind)).toEqual(['plan','step','step','step']);
  expect(all.filter(event=>event.plan).at(-1)?.plan).toEqual(finished);
  const reopen=(await app.inject({url:`/api/tasks/${task.id}`,headers})).json();
  expect(reopen.plan).toEqual(finished);
  const empty=(await app.inject({url:`/api/tasks/${task.id}/events?after=${all.at(-1)!.id}`,headers})).json();
  expect(empty.items).toEqual([]);
  expect(empty.plan).toEqual(finished);
});
