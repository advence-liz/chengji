import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import Fastify, { type FastifyInstance } from 'fastify';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DomainError, textToDocument } from '../../../packages/core/src/index.ts';
import { migrateNotes } from './store.ts';
import { migrateConversationMemory } from './conversation-store.ts';
import { migrateLibrary } from './library.ts';
import { migrateBackgroundTasks, registerBackgroundTasks } from './background-tasks.ts';

type Input = { id: string; conversationId: string; requestId: string; content: string; noteId: string | null; create: boolean; contextNoteIds?: string[]; skillId?: string | null; allowWorkspaceWrites?: boolean };
type Execution = Input & { retry: boolean };
type WorkerReport = { kind: 'worker'; text: string; worker: { workerId: string; status: 'running' | 'completed' | 'failed' | 'cancelled'; startedAt: string; finishedAt?: string; summary?: string; errorCode?: string } };
type Report = (event: WorkerReport) => Promise<void>;
type Task = { id: string; status: string; attempt: number; progress: number; result: unknown; error: string | null; cancelRequested: boolean; input: Input };
const databaseUrl = process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes';
const databaseName = `background_tasks_${randomUUID().replaceAll('-', '')}`;
const admin = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 2000 });
const database = new URL(databaseUrl);
database.pathname = `/${databaseName}`;
const pool = new Pool({ connectionString: database.toString(), max: 8, connectionTimeoutMillis: 2000, idleTimeoutMillis: 0 });
const apps: FastifyInstance[] = [];
const taskControls=new WeakMap<FastifyInstance,ReturnType<typeof registerBackgroundTasks>>();
const extraPools: Pool[] = [];
const headers = { authorization: 'test-identity-alice' };
const input = (overrides: Partial<Input> = {}): Input => ({ id: randomUUID(), conversationId: randomUUID(), requestId: randomUUID(), content: '整理资料', noteId: null, create: true, ...overrides });
async function server(execute: (userId: string, value: Execution, signal: AbortSignal, reportEvent?: Report) => Promise<unknown>, databasePool = pool) {
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof DomainError) return reply.code(error.status).send({ code: error.code, error: error.message });
    if (error instanceof Error && error.name === 'ZodError') return reply.code(400).send({ code: 'INVALID_REQUEST' });
    return reply.code(500).send({ code: 'INTERNAL_ERROR' });
  });
  taskControls.set(app,registerBackgroundTasks(app, { pool: databasePool, requireUser: async (request: { headers: { authorization?: string } }) => {
    if (!request.headers.authorization?.startsWith('test-identity-')) throw new DomainError('UNAUTHORIZED', '请先登录', 401);
    return request.headers.authorization.slice('test-identity-'.length);
  }, execute }));
  apps.push(app);
  await app.ready();
  return app;
}
async function getTask(app: FastifyInstance, id: string) {
  const response = await app.inject({ url: `/api/tasks/${id}`, headers });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<Task>();
}
async function enqueue(app: FastifyInstance, value: Input, identity = headers) {
  const response = await app.inject({ method: 'POST', url: '/api/tasks', headers: identity, payload: value });
  expect(response.statusCode, response.body).toBe(202);
  return response.json<Task>();
}

beforeAll(async () => {
  await admin.query(`CREATE DATABASE ${databaseName}`);
  await migrateNotes(pool);
  await migrateConversationMemory(pool);
  await migrateLibrary(pool);
  await pool.query('CREATE TABLE personal_skills(id uuid PRIMARY KEY,user_id text NOT NULL)');
  await migrateBackgroundTasks(pool);
}, 20_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map(app => app.close()));
  await Promise.all(extraPools.splice(0).map(extra => extra.end()));
});
beforeEach(async () => {
  await pool.query('TRUNCATE background_tasks');
  await pool.query('TRUNCATE agent_conversations,notes,personal_skills CASCADE');
});
afterAll(async () => {
  await pool.end();
  await admin.query(`DROP DATABASE ${databaseName}`);
  await admin.end();
});

describe('durable personal background tasks with real PostgreSQL and delegated synthetic identities', () => {
  it('persists owner-scoped worker snapshots and idempotent terminal events without changing parent outcomes', async () => {
    let finish!: () => void;
    const worker = { workerId: randomUUID(), status: 'running' as const, startedAt: new Date().toISOString() };
    const done = { ...worker, status: 'completed' as const, finishedAt: new Date().toISOString(), summary: '私有研究摘要' };
    let report!: Report;
    const app = await server(async (_user, _value, _signal, callback) => { report = callback!; await new Promise<void>(resolve => { finish = resolve; }); return { master: true }; });
    const value = input(); await enqueue(app,value);
    await expect.poll(() => typeof report).toBe('function');
    await Promise.all([report({kind:'worker',text:'开始研究',worker}),report({kind:'worker',text:'开始研究',worker})]);
    await report({kind:'worker',text:'研究完成',worker:done});
    await report({kind:'worker',text:'研究完成',worker:done});
    await expect(report({kind:'worker',text:'迟到开始',worker})).rejects.toThrow();
    const task = await getTask(app,value.id) as Task & { workers: unknown[] };
    expect(task.workers).toEqual([{...done,requestId:value.requestId}]);
    expect(task.status).toBe('running'); expect(task.progress).toBe(0.1); expect(task.result).toBeNull();
    const events = (await app.inject({url:`/api/tasks/${value.id}/events`,headers})).json().items;
    expect(events.filter((event: {kind:string})=>event.kind==='worker')).toHaveLength(2);
    expect(events.find((event: {kind:string;worker:unknown})=>event.kind==='worker').worker).toEqual(worker);
    expect((await app.inject({url:`/api/tasks/${value.id}`,headers:{authorization:'test-identity-bob'}})).statusCode).toBe(404);
    finish(); await expect.poll(async()=> (await getTask(app,value.id)).status).toBe('completed');
  });
  it('bounds workers per request and updates their snapshot even when the archive is full', async () => {
    let finish!:()=>void; let report!:Report;
    const app=await server(async(_u,_v,_s,callback)=>{report=callback!;await new Promise<void>(resolve=>{finish=resolve;});return {};});
    const value=input();await enqueue(app,value);await expect.poll(()=>typeof report).toBe('function');
    const workers=Array.from({length:5},()=>({workerId:randomUUID(),status:'running' as const,startedAt:new Date().toISOString()}));
    for(const worker of workers.slice(0,4))await report({kind:'worker',text:'开始',worker});
    await expect(report({kind:'worker',text:'第五个',worker:workers[4]!})).rejects.toThrow();
    await pool.query("INSERT INTO background_task_events(task_id,kind,text) SELECT $1,'tool','archived' FROM generate_series(1,1000)",[value.id]);
    const done={...workers[0]!,status:'completed' as const,finishedAt:new Date().toISOString(),summary:'满档仍更新'};
    await report({kind:'worker',text:'完成',worker:done});
    expect((await getTask(app,value.id) as Task & {workers:unknown[]}).workers).toContainEqual({...done,requestId:value.requestId});
    finish();await expect.poll(async()=> (await getTask(app,value.id)).status).toBe('completed');
    const snapshot=(await getTask(app,value.id) as Task & {workers:{status:string}[]}).workers;
    expect(snapshot.filter(worker=>worker.status==='running')).toHaveLength(0);
  });
  it('finalizes unfinished workers on executor failure but preserves approval pauses',async()=>{
    for(const code of ['AGENT_WAITING_APPROVAL','WORK_FAILED']){
      const worker={workerId:randomUUID(),status:'running' as const,startedAt:new Date().toISOString()};
      const app=await server(async(_u,_v,_s,report)=>{await report!({kind:'worker',text:'开始',worker});throw new DomainError(code,'Stopped',409);});
      const value=input();await enqueue(app,value);
      await expect.poll(async()=> (await getTask(app,value.id)).status).toBe(code==='AGENT_WAITING_APPROVAL'?'waiting_approval':'failed');
      expect((await getTask(app,value.id) as Task & {workers:{status:string}[]}).workers[0]?.status).toBe(code==='AGENT_WAITING_APPROVAL'?'running':'failed');
      await app.close();
    }
  });
  it('validates worker identity, private-summary bounds and safe codes before writing snapshots or events',async()=>{
    let finish!:()=>void;let report!:Report;
    const app=await server(async(_u,_v,_s,callback)=>{report=callback!;await new Promise<void>(resolve=>{finish=resolve;});return {};});
    const value=input();await enqueue(app,value);await expect.poll(()=>typeof report).toBe('function');
    const worker={workerId:randomUUID(),status:'running',startedAt:new Date().toISOString()};
    for(const invalid of [{...worker,workerId:'bad'},{...worker,summary:'x'.repeat(2001)},{...worker,errorCode:'private error body'},{...worker,requestId:randomUUID()},{...worker,owner:'bob'},{...worker,startedAt:'yesterday'}]){
      await expect(report({kind:'worker',text:'非法回调',worker:invalid} as WorkerReport)).rejects.toThrow();
    }
    expect((await getTask(app,value.id) as Task & {workers:unknown[]}).workers).toEqual([]);
    const events=(await app.inject({url:`/api/tasks/${value.id}/events`,headers})).json().items;
    expect(events.some((event:{kind:string})=>event.kind==='worker')).toBe(false);
    finish();
  });
  it('rejects stale owner and expired-lease worker callbacks and finalizes an expired snapshot',async()=>{
    let finish!:()=>void;let report!:Report;
    const app=await server(async(_u,_v,_s,callback)=>{report=callback!;await new Promise<void>(resolve=>{finish=resolve;});return {};});
    const value=input();await enqueue(app,value);await expect.poll(()=>typeof report).toBe('function');
    const worker={workerId:randomUUID(),status:'running' as const,startedAt:new Date().toISOString()};
    await report({kind:'worker',text:'开始',worker});
    const original=(await pool.query('SELECT owner_token FROM background_tasks WHERE id=$1',[value.id])).rows[0].owner_token;
    await pool.query('UPDATE background_tasks SET owner_token=$2 WHERE id=$1',[value.id,randomUUID()]);
    const done={...worker,status:'completed' as const,finishedAt:new Date().toISOString(),summary:'stale result'};
    await expect(report({kind:'worker',text:'完成',worker:done})).rejects.toThrow('中断');
    await pool.query("UPDATE background_tasks SET owner_token=$2,lease_expires_at=now()-interval '1 second' WHERE id=$1",[value.id,original]);
    await expect(report({kind:'worker',text:'完成',worker:done})).rejects.toThrow('中断');
    const independent=await server(async()=>({shouldNotRun:true}));
    await expect.poll(async()=> (await getTask(independent,value.id)).status,{timeout:5000}).toBe('failed');
    const task=await getTask(independent,value.id) as Task & {workers:{status:string;summary?:string}[]};
    expect(task.workers[0]?.status).toBe('failed');expect(task.workers[0]?.summary).toBeUndefined();
    finish();
  });
  it('keeps remote cancellation pending until execution is fenced and rejects late worker completion',async()=>{
    let finish!:()=>void;let report!:Report;
    const app=await server(async(_u,_v,_s,callback)=>{report=callback!;await new Promise<void>(resolve=>{finish=resolve;});return {};});
    const value=input();await enqueue(app,value);await expect.poll(()=>typeof report).toBe('function');
    const worker={workerId:randomUUID(),status:'running' as const,startedAt:new Date().toISOString()};
    await report({kind:'worker',text:'开始',worker});
    const remote=await server(async()=>({}));
    const pending=(await remote.inject({method:'POST',url:`/api/tasks/${value.id}/cancel`,headers})).json();
    expect(pending.status).toBe('running');expect(pending.workers[0].status).toBe('running');expect(pending.cancelRequested).toBe(true);
    await expect(report({kind:'worker',text:'迟到完成',worker:{...worker,status:'completed',finishedAt:new Date().toISOString()}})).rejects.toThrow();
    finish();await expect.poll(async()=> (await getTask(app,value.id)).status).toBe('cancelled');
    expect((await getTask(app,value.id) as Task & {workers:{status:string}[]}).workers[0]?.status).toBe('cancelled');
  });
  it('separates worker identity and quotas by owner-derived original and followup requests',async()=>{
    const workerId=randomUUID();let finish!:()=>void;
    const app=await server(async(_u,value,_s,report)=>{
      const worker={workerId,status:'running' as const,startedAt:new Date().toISOString()};
      await report!({kind:'worker',text:'开始',worker});
      if(value.content==='整理资料')await new Promise<void>(resolve=>{finish=resolve;});
      await report!({kind:'worker',text:'完成',worker:{...worker,status:'completed',finishedAt:new Date().toISOString(),summary:value.content}});
      return {};
    });
    const value=input();await enqueue(app,value);await expect.poll(()=>typeof finish).toBe('function');
    const followupId=randomUUID();
    expect((await app.inject({method:'POST',url:`/api/tasks/${value.id}/followups`,headers,payload:{id:followupId,content:'追加研究'}})).statusCode).toBe(202);
    finish();await expect.poll(async()=> (await getTask(app,value.id)).status,{timeout:5000}).toBe('completed');
    const workers=(await getTask(app,value.id) as Task & {workers:{workerId:string;requestId:string;summary:string}[]}).workers;
    expect(workers).toHaveLength(2);
    expect(workers.map(worker=>[worker.workerId,worker.requestId,worker.summary])).toEqual([[workerId,value.requestId,'整理资料'],[workerId,followupId,'追加研究']]);
  });
  it('migrates worker storage idempotently without losing existing snapshots or event data',async()=>{
    await migrateBackgroundTasks(pool);await migrateBackgroundTasks(pool);
    const app=await server(async()=>({}));const value=input();await enqueue(app,value);
    await expect.poll(async()=> (await getTask(app,value.id)).status).toBe('completed');
    expect((await getTask(app,value.id) as Task & {workers:unknown[]}).workers).toEqual([]);
    const worker={workerId:randomUUID(),status:'completed',startedAt:new Date().toISOString(),summary:'migration private data'};
    await pool.query('UPDATE background_tasks SET workers=$2 WHERE id=$1',[value.id,JSON.stringify([{...worker,requestId:value.requestId}])]);
    await pool.query("INSERT INTO background_task_events(task_id,kind,text,worker) VALUES($1,'worker','保留摘要',$2)",[value.id,JSON.stringify(worker)]);
    await migrateBackgroundTasks(pool);await migrateBackgroundTasks(pool);
    expect((await getTask(app,value.id) as Task & {workers:unknown[]}).workers).toEqual([{...worker,requestId:value.requestId}]);
    expect((await app.inject({url:`/api/tasks/${value.id}/events`,headers})).json().items.at(-1).worker).toEqual(worker);
    const columns=await pool.query("SELECT table_name,column_name,data_type FROM information_schema.columns WHERE (table_name='background_tasks' AND column_name='workers') OR (table_name='background_task_events' AND column_name='worker') ORDER BY table_name");
    expect(columns.rows).toEqual([{table_name:'background_task_events',column_name:'worker',data_type:'jsonb'},{table_name:'background_tasks',column_name:'workers',data_type:'jsonb'}]);
  });
  it.each([['AGENT_WAITING_APPROVAL','waiting_approval'],['AGENT_WAITING_INPUT','waiting_input']])('releases the worker without treating %s as completion or failure', async (code,status) => {
    const execute=vi.fn(async()=>{throw new DomainError(code,'Waiting for user',409);});
    const app=await server(execute); const value=input(); await enqueue(app,value);
    await expect.poll(async()=> (await getTask(app,value.id)).status).toBe(status);
    const row=(await pool.query('SELECT owner_token,lease_expires_at,finished_at FROM background_tasks WHERE id=$1',[value.id])).rows[0];
    expect(row).toEqual({owner_token:null,lease_expires_at:null,finished_at:null});
    expect((await app.inject({method:'POST',url:`/api/tasks/${value.id}/retry`,headers})).statusCode).toBe(409);
  });
  it('requeues the same waiting task after restart without inventing a new request or resetting attempt',async()=>{
    const first=await server(async()=>{throw new DomainError('AGENT_WAITING_APPROVAL','Wait',409);});
    const value=input();await enqueue(first,value);
    await expect.poll(async()=> (await getTask(first,value.id)).status).toBe('waiting_approval');
    await expect.poll(async()=> (await pool.query('SELECT owner_token FROM background_tasks WHERE id=$1',[value.id])).rows[0].owner_token).toBeNull();
    await first.close();
    const execute=vi.fn(async()=>({done:true}));const second=await server(execute);
    expect((await getTask(second,value.id)).status).toBe('waiting_approval');expect(execute).not.toHaveBeenCalled();
    expect(await taskControls.get(second)!.resume('bob',value.requestId)).toBe(false);
    expect(await taskControls.get(second)!.resume('alice',value.requestId)).toBe(true);
    await expect.poll(async()=> (await getTask(second,value.id)).status).toBe('completed');
    expect((await getTask(second,value.id)).attempt).toBe(1);expect(execute.mock.calls).toHaveLength(1);
  });
  it('persists an early resume decision while the original worker is transitioning to waiting',async()=>{
    let suspend!:()=>void;let attempts=0;
    const app=await server(async()=>{if(++attempts===1){await new Promise<void>(resolve=>{suspend=resolve;});throw new DomainError('AGENT_WAITING_INPUT','Wait',409);}return {done:true};});
    const value=input();await enqueue(app,value);await expect.poll(()=>typeof suspend).toBe('function');
    expect(await taskControls.get(app)!.resume('alice',value.requestId)).toBe(true);
    suspend();
    await expect.poll(async()=> (await getTask(app,value.id)).status).toBe('completed');
    expect(attempts).toBe(2);expect((await getTask(app,value.id)).attempt).toBe(1);
  });
  it('validates mixed-source counts and ownership before accepting a task',async()=>{
    const execute=vi.fn(async()=>({done:true}));const app=await server(execute);
    const overLimit={...input(),contextNoteIds:[randomUUID()],contextFileIds:Array.from({length:10},()=>randomUUID())};
    expect((await app.inject({method:'POST',url:'/api/tasks',headers,payload:overLimit})).statusCode).toBe(400);
    for(const key of ['contextFileIds','contextFolderIds','contextAssetIds']){
      expect((await app.inject({method:'POST',url:'/api/tasks',headers,payload:{...input(),[key]:[randomUUID()]}})).statusCode).toBe(404);
    }
    const folderId=randomUUID();await pool.query('INSERT INTO folders(id,user_id,name) VALUES($1,$2,$3)',[folderId,'bob','Private']);
    expect((await app.inject({method:'POST',url:'/api/tasks',headers,payload:{...input(),contextFolderIds:[folderId]}})).statusCode).toBe(404);
    expect(execute).not.toHaveBeenCalled();
  });
  it('accepts a task immediately and persists its result for another worker instance', async () => {
    let finish!: (value: unknown) => void;
    const execute = vi.fn((_userId: string, _value: Execution, _signal: AbortSignal) => new Promise(resolve => { finish = resolve; }));
    const app = await server(execute);
    const value = input();
    const accepted = await enqueue(app, value);
    expect(['queued', 'running']).toContain(accepted.status);
    expect(accepted.result).toBeNull();
    await expect.poll(() => execute.mock.calls.length).toBe(1);
    expect(execute.mock.calls[0]?.[0]).toBe('alice');
    expect(execute.mock.calls[0]?.[1]).toMatchObject({ ...value, retry: false });
    const secondPool = new Pool({ connectionString: database.toString(), max: 4, connectionTimeoutMillis: 2000, idleTimeoutMillis: 0 });
    extraPools.push(secondPool);
    const second = await server(async () => { throw new Error('must not steal an active task'); }, secondPool);
    finish({ answer: '持久结果' });
    await expect.poll(async () => (await getTask(second, value.id)).status).toBe('completed');
    expect(await getTask(second, value.id)).toMatchObject({ progress: 1, attempt: 1, result: { answer: '持久结果' }, error: null });
  });

  it('is idempotent for the same normalized input and rejects a changed request or another owner', async () => {
    const execute = vi.fn(async () => ({ done: true }));
    const app = await server(execute);
    const value = input();
    await enqueue(app, value);
    await enqueue(app, { ...value, contextNoteIds: [], skillId: null, allowWorkspaceWrites: false });
    expect((await app.inject({ method: 'POST', url: '/api/tasks', headers, payload: { ...value, content: '更改原指令' } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/api/tasks', headers: { authorization: 'test-identity-bob' }, payload: value })).statusCode).toBe(404);
    await expect.poll(() => execute.mock.calls.length).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS count FROM background_tasks')).rows[0].count).toBe(1);
  });

  it('authenticates before accepting work and validates note, context, skill and conversation ownership', async () => {
    const execute = vi.fn(async () => ({}));
    const app = await server(execute);
    expect((await app.inject({ method: 'POST', url: '/api/tasks', payload: input() })).statusCode).toBe(401);
    const noteId = randomUUID();
    const conversationId = randomUUID();
    const skillId = randomUUID();
    await pool.query('INSERT INTO notes(id,user_id,title,document) VALUES($1,$2,$3,$4)', [noteId, 'bob', '私有资料', JSON.stringify(textToDocument('不可读取'))]);
    await pool.query('INSERT INTO agent_conversations(id,user_id,title,note_id) VALUES($1,$2,$3,$4)', [conversationId, 'bob', '私有对话', noteId]);
    await pool.query('INSERT INTO personal_skills(id,user_id) VALUES($1,$2)', [skillId, 'bob']);
    for (const value of [input({ noteId }), input({ contextNoteIds: [noteId] }), input({ skillId }), input({ conversationId, create: false }), input({ conversationId, create: true }), input({ create: false })]) {
      const response = await app.inject({ method: 'POST', url: '/api/tasks', headers, payload: value });
      expect(response.statusCode, response.body).toBe(404);
    }
    await pool.query('UPDATE agent_conversations SET user_id=$2 WHERE id=$1', [conversationId, 'alice']);
    expect((await app.inject({ method: 'POST', url: '/api/tasks', headers, payload: input({ conversationId, create: false, noteId: null }) })).statusCode).toBe(409);
    expect(execute).not.toHaveBeenCalled();
  });

  it('isolates list, detail, cancellation and retry by account', async () => {
    const app = await server(async () => ({ done: true }));
    const value = input();
    await enqueue(app, value);
    const other = { authorization: 'test-identity-bob' };
    for (const [method, url] of [['GET', `/api/tasks/${value.id}`], ['POST', `/api/tasks/${value.id}/cancel`], ['POST', `/api/tasks/${value.id}/retry`]] as const) {
      expect((await app.inject({ method, url, headers: other })).statusCode).toBe(404);
    }
    const list = await app.inject({ url: '/api/tasks', headers: other });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toEqual([]);
  });

  it('uses one active task per user across independent PostgreSQL pools', async () => {
    const started: string[] = [];
    const releases: (() => void)[] = [];
    const execute = vi.fn(async (_user: string, value: Execution) => {
      started.push(value.id);
      return new Promise(resolve => { releases.push(() => resolve({ done: true })); });
    });
    const first = await server(execute);
    const independent = new Pool({ connectionString: database.toString(), max: 4, connectionTimeoutMillis: 2000, idleTimeoutMillis: 0 });
    extraPools.push(independent);
    const second = await server(execute, independent);
    const values = [input(), input(), input()];
    await Promise.all(values.map((value, index) => enqueue(index % 2 ? second : first, value)));
    await expect.poll(() => started.length).toBe(1);
    expect((await pool.query("SELECT count(*)::int AS count FROM background_tasks WHERE status='running'")).rows[0].count).toBe(1);
    const queue = await first.inject({ url: '/api/tasks?status=queued', headers });
    expect(queue.json().items).toHaveLength(2);
    releases[0]!();
    await expect.poll(() => started.length).toBe(2);
    releases[1]!();
    await expect.poll(() => started.length).toBe(3);
    releases[2]!();
    await expect.poll(async () => (await pool.query("SELECT count(*)::int AS count FROM background_tasks WHERE status='completed'")).rows[0].count).toBe(3);
    expect(new Set(started).size).toBe(3);
  });

  it('caps active work at four globally across independent worker instances', async () => {
    const releases: (() => void)[] = [];
    const execute = vi.fn(async () => new Promise(resolve => { releases.push(() => resolve({ done: true })); }));
    const first = await server(execute);
    const independent = new Pool({ connectionString: database.toString(), max: 4, connectionTimeoutMillis: 2000, idleTimeoutMillis: 0 });
    extraPools.push(independent);
    const second = await server(execute, independent);
    const values = Array.from({ length: 6 }, (_, index) => ({ value: input(), identity: { authorization: `test-identity-user-${index}` } }));
    await Promise.all(values.map(({ value, identity }, index) => enqueue(index % 2 ? first : second, value, identity)));
    await expect.poll(() => execute.mock.calls.length).toBe(4);
    expect((await pool.query("SELECT count(*)::int AS count FROM background_tasks WHERE status='running'")).rows[0].count).toBe(4);
    releases[0]!();
    await expect.poll(() => execute.mock.calls.length).toBe(5);
    releases[1]!();
    await expect.poll(() => execute.mock.calls.length).toBe(6);
    releases.forEach(release => release());
    await expect.poll(async () => (await pool.query("SELECT count(*)::int AS count FROM background_tasks WHERE status='completed'")).rows[0].count).toBe(6);
  });

  it('cancels queued work immediately and retries using the same task and request identity', async () => {
    let release!: () => void;
    const execute = vi.fn(async (_user: string, _value: Execution, signal: AbortSignal) => new Promise(resolve => {
      release = () => resolve({ done: true });
      signal.addEventListener('abort', () => resolve({ cancelled: true }), { once: true });
    }));
    const app = await server(execute);
    const first = input();
    await enqueue(app, first);
    await expect.poll(() => execute.mock.calls.length).toBe(1);
    const value = input();
    await enqueue(app, value);
    const cancelled = await app.inject({ method: 'POST', url: `/api/tasks/${value.id}/cancel`, headers });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toMatchObject({ status: 'cancelled', cancelRequested: true });
    release();
    await expect.poll(async () => (await getTask(app, first.id)).status).toBe('completed');
    expect(execute).toHaveBeenCalledTimes(1);
    const retried = await app.inject({ method: 'POST', url: `/api/tasks/${value.id}/retry`, headers });
    expect(retried.statusCode, retried.body).toBe(202);
    expect(retried.json()).toMatchObject({ id: value.id, attempt: 2, input: { requestId: value.requestId } });
    await expect.poll(() => execute.mock.calls.length).toBe(2);
    expect(execute.mock.calls[1]?.[1]).toMatchObject({ ...value, retry: true });
    release();
    await expect.poll(async () => (await getTask(app, value.id)).status).toBe('completed');
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${value.id}/retry`, headers })).statusCode).toBe(409);
  });

  it('persists running cancellation and never publishes a late successful result', async () => {
    let finish!: () => void;
    let signal!: AbortSignal;
    const app = await server(async (_user, _value, received) => {
      signal = received;
      return new Promise(resolve => { finish = () => resolve({ sideEffectReceipt: 'late receipt' }); });
    });
    const value = input();
    await enqueue(app, value);
    await expect.poll(() => !!finish).toBe(true);
    const response = await app.inject({ method: 'POST', url: `/api/tasks/${value.id}/cancel`, headers });
    expect(response.statusCode).toBe(200);
    expect(response.json().cancelRequested).toBe(true);
    expect(signal.aborted).toBe(true);
    finish();
    await expect.poll(async () => (await getTask(app, value.id)).status).toBe('cancelled');
    expect((await getTask(app, value.id)).result).toBeNull();
  });

  it('fails expired running leases instead of blindly replaying side effects and resumes queued work', async () => {
    const app = await server(async () => ({ done: true }));
    const expired = input();
    await pool.query(`INSERT INTO background_tasks(id,user_id,conversation_id,request_id,input,status,attempt,owner_token,lease_expires_at,started_at)
      VALUES($1,'alice',$2,$3,$4,'running',1,$5,now()-interval '1 second',now()-interval '30 seconds')`, [expired.id, expired.conversationId, expired.requestId, JSON.stringify(expired), randomUUID()]);
    const recoveryExecutor = vi.fn(async () => ({ restored: true }));
    const independent = new Pool({ connectionString: database.toString(), max: 4, connectionTimeoutMillis: 2000, idleTimeoutMillis: 0 });
    extraPools.push(independent);
    const recovered = await server(recoveryExecutor, independent);
    await expect.poll(async () => (await getTask(recovered, expired.id)).status).toBe('failed');
    expect((await getTask(recovered, expired.id)).error).toContain('核查');
    expect(recoveryExecutor).not.toHaveBeenCalled();
    const queued = input();
    await enqueue(app, queued);
    await expect.poll(async () => (await getTask(recovered, queued.id)).status).toBe('completed');
  });

  it('never leaves an unowned running task when result persistence fails', async () => {
    await pool.query(`CREATE FUNCTION reject_task_terminal_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.status='running' AND NEW.status<>'running' AND NEW.owner_token IS NOT NULL THEN
          RAISE EXCEPTION 'synthetic terminal receipt failure';
        END IF;
        RETURN NEW;
      END;
    $$;
    CREATE TRIGGER reject_task_terminal_receipt BEFORE UPDATE ON background_tasks FOR EACH ROW EXECUTE FUNCTION reject_task_terminal_receipt();`);
    try {
      const app = await server(async () => ({ saved: true }));
      const value = input();
      await enqueue(app, value);
      await expect.poll(async () => (await pool.query('SELECT owner_token FROM background_tasks WHERE id=$1', [value.id])).rows[0].owner_token).toBeNull();
      await expect.poll(async () => (await getTask(app, value.id)).status).toBe('failed');
      expect(await getTask(app, value.id)).toMatchObject({ result: null, error: expect.stringContaining('核查') });
    } finally {
      await pool.query('DROP TRIGGER reject_task_terminal_receipt ON background_tasks; DROP FUNCTION reject_task_terminal_receipt()');
    }
  });

  it('starts persisted queued tasks after a worker starts without an HTTP enqueue in that process', async () => {
    const value = input();
    await pool.query("INSERT INTO background_tasks(id,user_id,conversation_id,request_id,input,status) VALUES($1,'alice',$2,$3,$4,'queued')", [value.id, value.conversationId, value.requestId, JSON.stringify(value)]);
    const execute = vi.fn(async () => ({ resumedAfterRestart: true }));
    const app = await server(execute);
    await expect.poll(async () => (await getTask(app, value.id)).status).toBe('completed');
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await getTask(app, value.id)).result).toEqual({ resumedAfterRestart: true });
  });

  it('rejects a globally full queue even when this user has no queued work', async () => {
    const rows = Array.from({ length: 204 }, (_, index) => ({ value: input(), userId: `other-${index}`, running: index < 4 }));
    for (const row of rows) {
      await pool.query(`INSERT INTO background_tasks(id,user_id,conversation_id,request_id,input,status,owner_token,lease_expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,CASE WHEN $7::uuid IS NOT NULL THEN now()+interval '5 minutes' ELSE NULL END)`, [row.value.id, row.userId, row.value.conversationId, row.value.requestId, JSON.stringify(row.value), row.running ? 'running' : 'queued', row.running ? randomUUID() : null]);
    }
    const app = await server(async () => ({}));
    const response = await app.inject({ method: 'POST', url: '/api/tasks', headers, payload: input() });
    expect(response.statusCode, response.body).toBe(429);
    expect(response.json().code).toBe('TASK_QUEUE_FULL');
    expect((await pool.query("SELECT count(*)::int AS count FROM background_tasks WHERE status='queued'")).rows[0].count).toBe(200);
  });

  it('renews a live lease and cannot overwrite or release another owner with a late receipt', async () => {
    const timerSpy = vi.spyOn(globalThis, 'setTimeout');
    let finish!: () => void;
    const app = await server(async () => new Promise(resolve => { finish = () => resolve({ stale: true }); }));
    const value = input();
    await enqueue(app, value);
    await expect.poll(() => !!finish).toBe(true);
    await pool.query("UPDATE background_tasks SET lease_expires_at=now()+interval '2 seconds' WHERE id=$1", [value.id]);
    const heartbeat = timerSpy.mock.calls.find(([callback, delay]) => delay === 5000 && callback.constructor.name === 'AsyncFunction')?.[0];
    expect(heartbeat).toBeTypeOf('function');
    await (heartbeat as () => Promise<void>)();
    const renewed = await pool.query('SELECT lease_expires_at>now()+interval \'10 seconds\' AS renewed FROM background_tasks WHERE id=$1', [value.id]);
    expect(renewed.rows[0].renewed).toBe(true);
    const replacement = randomUUID();
    await pool.query("UPDATE background_tasks SET owner_token=$2,lease_expires_at=now()+interval '15 seconds' WHERE id=$1", [value.id, replacement]);
    finish();
    await vi.waitFor(async () => {
      const row = await pool.query('SELECT owner_token,status,result FROM background_tasks WHERE id=$1', [value.id]);
      expect(row.rows[0]).toMatchObject({ owner_token: replacement, status: 'running', result: null });
    });
    await pool.query("UPDATE background_tasks SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [value.id]);
    const recovered = await server(async () => { throw new Error('must not replay the interrupted task'); });
    await expect.poll(async () => (await getTask(recovered, value.id)).status).toBe('failed');
  });

  it('finishes closing within a bounded wait even if an executor ignores cancellation', async () => {
    let finish!: () => void;
    const app = await server(async () => new Promise(resolve => { finish = () => resolve({ stale: true }); }));
    const value = input();
    await enqueue(app, value);
    await expect.poll(() => !!finish).toBe(true);
    const started = Date.now();
    await app.close();
    expect(Date.now() - started).toBeLessThan(3000);
    const row = await pool.query('SELECT status,error,result FROM background_tasks WHERE id=$1', [value.id]);
    expect(row.rows[0]).toMatchObject({ status: 'failed', result: null, error: expect.stringContaining('核查') });
    finish();
    await expect.poll(async () => (await pool.query('SELECT owner_token FROM background_tasks WHERE id=$1', [value.id])).rows[0].owner_token).toBeNull();
  });

  it('rejects queue overflow without accepting more than twenty queued tasks per user', async () => {
    const app = await server(async (_user, _value, signal) => new Promise(resolve => { signal.addEventListener('abort', () => resolve(null), { once: true }); }));
    const first = input();
    await enqueue(app, first);
    await expect.poll(async () => (await getTask(app, first.id)).status).toBe('running');
    await Promise.all(Array.from({ length: 20 }, () => enqueue(app, input())));
    const overflow = await app.inject({ method: 'POST', url: '/api/tasks', headers, payload: input() });
    expect(overflow.statusCode, overflow.body).toBe(429);
    expect(overflow.json().code).toBe('TASK_QUEUE_FULL');
    expect((await pool.query("SELECT count(*)::int AS count FROM background_tasks WHERE status='queued'")).rows[0].count).toBe(20);
  });

  it('bounds background execution at five minutes and marks an explicit timeout without publishing a late result', async () => {
    const timerSpy = vi.spyOn(globalThis, 'setTimeout');
    let finish!: () => void;
    let signal!: AbortSignal;
    const app = await server(async (_user, _value, received) => { signal = received; return new Promise(resolve => { finish = () => resolve({ tooLate: true }); }); });
    const value = input();
    await enqueue(app, value);
    await expect.poll(() => !!finish).toBe(true);
    const deadline = timerSpy.mock.calls.find(([, delay]) => delay === 300_000)?.[0];
    expect(deadline).toBeTypeOf('function');
    (deadline as () => void)();
    expect(signal.aborted).toBe(true);
    finish();
    await expect.poll(async () => (await getTask(app, value.id)).status).toBe('failed');
    expect(await getTask(app, value.id)).toMatchObject({ result: null, error: expect.stringContaining('超时') });
  });

  it('extends only a live owned lease and propagates persisted cancellation from another worker', async () => {
    const timerSpy = vi.spyOn(globalThis, 'setTimeout');
    let finish!: () => void;
    let signal!: AbortSignal;
    const app = await server(async (_user, _value, received) => { signal = received; return new Promise(resolve => { finish = () => resolve({ late: true }); }); });
    const value = input();
    await enqueue(app, value);
    await expect.poll(() => !!finish).toBe(true);
    await pool.query('UPDATE background_tasks SET cancel_requested=true WHERE id=$1', [value.id]);
    const heartbeat = timerSpy.mock.calls.find(([callback, delay]) => delay === 5000 && callback.constructor.name === 'AsyncFunction')?.[0];
    expect(heartbeat).toBeTypeOf('function');
    await (heartbeat as () => Promise<void>)();
    expect(signal.aborted).toBe(true);
    finish();
    await expect.poll(async () => (await getTask(app, value.id)).status).toBe('cancelled');
  });

  it('aborts only its own running work on close and leaves other workers active', async () => {
    const firstExecutions = new Map<string, AbortSignal>();
    const secondExecutions = new Map<string, AbortSignal>();
    const firstPool = new Pool({ connectionString: database.toString(), max: 1, connectionTimeoutMillis: 2000, idleTimeoutMillis: 0 });
    const independent = new Pool({ connectionString: database.toString(), max: 4, connectionTimeoutMillis: 2000, idleTimeoutMillis: 0 });
    extraPools.push(firstPool, independent);
    const first = await server(async (_user, value, signal) => {
      firstExecutions.set(value.id, signal);
      return new Promise(resolve => { signal.addEventListener('abort', () => resolve(null), { once: true }); });
    }, firstPool);
    const a = input();
    await enqueue(first, a);
    await expect.poll(() => firstExecutions.has(a.id)).toBe(true);
    const reservation = await firstPool.connect();
    const b = input();
    try {
      const second = await server(async (_user, value, signal) => {
        secondExecutions.set(value.id, signal);
        return new Promise(resolve => { signal.addEventListener('abort', () => resolve(null), { once: true }); });
      }, independent);
      await enqueue(second, b, { authorization: 'test-identity-bob' });
      await expect.poll(() => secondExecutions.has(b.id)).toBe(true);
    } finally { reservation.release(); }
    expect([...firstExecutions.keys()]).toEqual([a.id]);
    expect([...secondExecutions.keys()]).toEqual([b.id]);
    await first.close();
    expect(firstExecutions.get(a.id)!.aborted).toBe(true);
    expect(secondExecutions.get(b.id)!.aborted).toBe(false);
    const closed = await pool.query('SELECT status,error FROM background_tasks WHERE id=$1', [a.id]);
    expect(closed.rows[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('中断') });
    const retained = await pool.query('SELECT status,cancel_requested,error FROM background_tasks WHERE id=$1', [b.id]);
    expect(retained.rows[0]).toEqual({ status: 'running', cancel_requested: false, error: null });
  });
});

it('runs the same queue contract against single-connection PGlite without borrowing a pool client inside a transaction', async () => {
  const pglite = new PGlite();
  await pglite.waitReady;
  const embedded = new Pool({ ...createPgConfig(pglite), max: 1, idleTimeoutMillis: 0, connectionTimeoutMillis: 2000 });
  let app: FastifyInstance | undefined;
  try {
    await migrateNotes(embedded);
    await migrateConversationMemory(embedded);
    await migrateBackgroundTasks(embedded);
    const worker={workerId:randomUUID(),status:'running' as const,startedAt:new Date().toISOString()};
    const execute = vi.fn(async (_user:string,_input:Execution,_signal:AbortSignal,report?:Report) => {
      await report!({kind:'worker',text:'embedded start',worker});
      await report!({kind:'worker',text:'embedded done',worker:{...worker,status:'completed',summary:'portable worker'}});
      return { portable: true };
    });
    app = await server(execute, embedded);
    const value = input();
    await enqueue(app, value);
    await expect.poll(async () => (await getTask(app!, value.id)).status).toBe('completed');
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await getTask(app,value.id) as Task & {workers:unknown[]}).workers).toEqual([{...worker,status:'completed',summary:'portable worker',requestId:value.requestId}]);
  } finally {
    await app?.close();
    await embedded.end();
    await pglite.close();
  }
}, 20_000);
