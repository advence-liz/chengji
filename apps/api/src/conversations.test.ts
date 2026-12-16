import { channel } from 'node:diagnostics_channel';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fakeModel } from '@langchain/core/testing';
import { AIMessage } from '@langchain/core/messages';
import * as agent from '../../../packages/agent/src/index.ts';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { createApp } from './app.ts';
import { registerAgentRoutes } from './agent-routes.ts';
import { AgentStreamStore, STREAM_MAX_BYTES, STREAM_MAX_EVENTS } from './agent-stream-store.ts';
import { ConversationStore } from './conversation-store.ts';
import { DomainError, textToDocument, type ConversationDetail, type ConversationPage, type Note } from '../../../packages/core/src/index.ts';

const database = `conversation_test_${randomUUID().replaceAll('-', '')}`;
const url = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: url.toString() });
url.pathname = `/${database}`;
const pool = new Pool({ connectionString: url.toString() });
const secret = randomUUID() + randomUUID();
let app: Awaited<ReturnType<typeof createApp>>;
let directory: string;
let alice: string;
let bob: string;
let calls = 0;
let factory: () => Promise<BaseChatModel> = async () => fakeModel().respond(new AIMessage('你好，这是保留的回答。'));
const registerRoutes = (instance: Parameters<typeof registerAgentRoutes>[0], services: Parameters<typeof registerAgentRoutes>[1]) => registerAgentRoutes(instance, services, async () => { calls++; return factory(); });
async function signup() {
  const response = await app.inject({ method: 'POST', url: '/api/auth/sign-up/email', headers: { origin: 'http://127.0.0.1:4317' }, payload: { email: `conversation-${randomUUID()}@example.test`, password: randomUUID(), name: 'Conversation test' } });
  expect(response.statusCode).toBe(200);
  return response.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
}
async function create(content = '你好', noteId: string | null = null) {
  const input = { id: randomUUID(), requestId: randomUUID(), content, noteId };
  const response = await app.inject({ method: 'POST', url: '/api/conversations', headers: { cookie: alice }, payload: input });
  expect(response.statusCode, response.body).toBe(201);
  return { input, detail: response.json<ConversationDetail>() };
}
async function read(id: string, cookie = alice) {
  return app.inject({ url: `/api/conversations/${id}`, headers: { cookie } });
}
async function note() {
  const response = await app.inject({ method: 'POST', url: '/api/notes', headers: { cookie: alice }, payload: { title: '旅行上下文', document: textToDocument('原计划') } });
  expect(response.statusCode).toBe(201);
  return response.json<Note>();
}

describe.sequential('persistent Agent conversations with real Postgres', () => {
  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${database}`);
    directory = await mkdtemp(join(tmpdir(), 'ai-notes-conversations-'));
    app = await createApp({ pool, dataDir: directory, authSecret: secret, registerRoutes });
    alice = await signup(); bob = await signup();
  });
  afterAll(async () => {
    await app?.close(); await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${database}`); await admin.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('replays durable agent events for JSON turns without reexecuting and hides other owners', async () => {
    const { input } = await create();
    const before = calls;
    const url = `/api/conversations/${input.id}/requests/${input.requestId}/stream`;
    const response = await app.inject({ url, headers: { cookie: alice } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    const frames = response.body.split('\n\n').filter(frame => frame.includes('data:'));
    const events = frames.map(frame => JSON.parse(frame.split('data:')[1]));
    expect(events[0].event.kind).toBe('turn_started');
    expect(events.at(-1).event).toEqual({ kind: 'turn_end', status: 'completed' });
    const cursor = events.at(-2).id;
    const replay = await app.inject({ url: `${url}?after=${cursor}`, headers: { cookie: alice } });
    expect(replay.body).not.toContain(`id: ${cursor}\n`);
    expect(replay.body).toContain('turn_end');
    expect((await app.inject({ url, headers: { cookie: bob } })).statusCode).toBe(404);
    expect(calls).toBe(before);
  });

  it('does not mark transport complete before the terminal frame is persisted', async () => {
    const { input } = await create();
    const streams = new AgentStreamStore(pool);
    const request = (await pool.query('SELECT user_id, seq FROM agent_stream_requests WHERE request_id=$1', [input.requestId])).rows[0];
    const last = (await pool.query('SELECT seq, event FROM agent_stream_events WHERE request_id=$1 ORDER BY seq DESC LIMIT 1', [input.requestId])).rows[0];
    expect(last.event.kind).toBe('turn_end');
    await pool.query('DELETE FROM agent_stream_events WHERE user_id=$1 AND request_id=$2 AND seq=$3', [request.user_id, input.requestId, last.seq]);
    await pool.query('UPDATE agent_stream_requests SET seq=$2 WHERE user_id=$1 AND request_id=$3', [request.user_id, last.seq - 1, input.requestId]);
    const pending = await streams.read(request.user_id, input.id, input.requestId, 0);
    expect(pending.events.length).toBeGreaterThan(0);
    expect(pending.events.at(-1)?.event.kind).not.toBe('turn_end');
    expect(pending.done).toBe(false);
  });

  it('streams a delta over real HTTP before commit and disconnect does not cancel or reexecute the turn', async () => {
    if(!app.server.listening) await app.listen({host:'127.0.0.1',port:0});
    const address=app.server.address();
    if(!address || typeof address==='string') throw new Error('Expected HTTP address');
    const input={id:randomUUID(),requestId:randomUUID(),content:'Stream a response',noteId:null};
    let release!:()=>void;
    const hold=new Promise<void>(resolve=>{release=resolve;});
    let finished!:()=>void;
    const done=new Promise<void>(resolve=>{finished=resolve;});
    const generate=vi.spyOn(agent,'generateConversationReply').mockImplementation(async options=>{
      await options.onStreamEvent?.({kind:'text_delta',role:'master',messageId:'master-response',text:'Visible before commit'});
      await hold;
      expect(options.signal?.aborted).toBe(false);
      finished();
      return {content:'Committed answer'};
    });
    try {
      const response=await fetch(`http://127.0.0.1:${address.port}/api/conversations`,{method:'POST',headers:{cookie:alice,'content-type':'application/json',accept:'text/event-stream'},body:JSON.stringify(input)});
      expect(response.status).toBe(200);
      const reader=response.body!.getReader();
      let text='';
      while(!text.includes('text_delta')) {const chunk=await reader.read();expect(chunk.done).toBe(false);text+=new TextDecoder().decode(chunk.value);}
      expect((await read(input.id)).json<ConversationDetail>().messages.at(-1)?.status).toBe('running');
      await reader.cancel();
      release();await done;
      await vi.waitFor(async()=>expect((await read(input.id)).json<ConversationDetail>().messages.at(-1)?.status).toBe('completed'));
      const duplicate=await app.inject({method:'POST',url:'/api/conversations',headers:{cookie:alice},payload:input});
      expect(duplicate.statusCode).toBe(200);
      expect(generate).toHaveBeenCalledTimes(1);
      const replay=await app.inject({url:`/api/conversations/${input.id}/requests/${input.requestId}/stream`,headers:{cookie:alice}});
      expect(replay.body).toContain('text_delta');expect(replay.body).toContain('turn_end');
    } finally {release();generate.mockRestore();}
  });

  it('bounds persisted transport bytes while preserving actual completion and rejects stale owners',async()=>{
    const input={id:randomUUID(),requestId:randomUUID(),content:'Bound stream',noteId:null};
    const generate=vi.spyOn(agent,'generateConversationReply').mockImplementation(async options=>{
      const message=(await pool.query("SELECT * FROM agent_messages WHERE conversation_id=$1 AND role='assistant'",[input.id])).rows[0];
      const run=(await pool.query('SELECT * FROM agent_runs WHERE request_id=$1',[input.requestId])).rows[0];
      const claim={assistantId:message.id,attempt:message.attempt,requestId:input.requestId,content:input.content,created:true};
      const streams=new AgentStreamStore(pool);
      expect(await streams.append(run.user_id,input.id,claim,{kind:'tool_start',role:'master',toolCallId:'late',toolName:'read_note'},{id:run.id,token:randomUUID()})).toBe(false);
      expect(await streams.append(run.user_id,input.id,{...claim,attempt:randomUUID()},{kind:'tool_start',role:'master',toolCallId:'late',toolName:'read_note'},{id:run.id,token:run.owner_token})).toBe(false);
      for(let index=0;index<25;index++) await options.onStreamEvent?.({kind:'text_final',role:'worker',workerId:randomUUID(),messageId:`worker-${index}`,text:'x'.repeat(100000)});
      return {content:'Business survives stream limit'};
    });
    try {
      const response=await app.inject({method:'POST',url:'/api/conversations',headers:{cookie:alice},payload:input});
      expect(response.json<ConversationDetail>().messages.at(-1)?.status).toBe('completed');
      const rows=await pool.query('SELECT seq,event FROM agent_stream_events WHERE request_id=$1 ORDER BY seq',[input.requestId]);
      expect(rows.rows.some(row=>row.event.code==='STREAM_LIMIT')).toBe(true);
      expect(rows.rows.at(-1).event).toEqual({kind:'turn_end',status:'completed'});
      expect(rows.rowCount).toBeLessThanOrEqual(STREAM_MAX_EVENTS);
      expect(rows.rows.reduce((total,row)=>total+Buffer.byteLength(JSON.stringify(row.event)),0)).toBeLessThanOrEqual(STREAM_MAX_BYTES);
      const cursor=rows.rows.at(-1).seq+1;
      const expired=await app.inject({url:`/api/conversations/${input.id}/requests/${input.requestId}/stream?after=${cursor}`,headers:{cookie:alice}});
      expect(expired.body).toContain('CURSOR_EXPIRED');
    } finally {generate.mockRestore();}
  });

  it('caps event count, reserves terminal, and expires only transport history',async()=>{
    const input={id:randomUUID(),requestId:randomUUID(),content:'Bound event count',noteId:null};
    const generate=vi.spyOn(agent,'generateConversationReply').mockImplementation(async options=>{
      for(let index=0;index<STREAM_MAX_EVENTS+5;index++) await options.onStreamEvent?.({kind:'tool_start',role:'master',toolCallId:`read-${index}`,toolName:'read_note'});
      return {content:'Final answer survives cleanup'};
    });
    try {
      const response=await app.inject({method:'POST',url:'/api/conversations',headers:{cookie:alice},payload:input});
      expect(response.json<ConversationDetail>().messages.at(-1)?.status).toBe('completed');
      const rows=await pool.query('SELECT seq,event FROM agent_stream_events WHERE request_id=$1 ORDER BY seq',[input.requestId]);
      expect(rows.rowCount).toBe(STREAM_MAX_EVENTS);
      expect(rows.rows.at(-2).event).toEqual({kind:'stream_notice',code:'STREAM_LIMIT'});
      expect(rows.rows.at(-1).event).toEqual({kind:'turn_end',status:'completed'});
      await pool.query("UPDATE agent_stream_requests SET expires_at=now()-interval '1 day' WHERE request_id=$1",[input.requestId]);
      const expired=await app.inject({url:`/api/conversations/${input.id}/requests/${input.requestId}/stream`,headers:{cookie:alice}});
      expect(expired.body).toContain('CURSOR_EXPIRED');
      expect((await read(input.id)).json<ConversationDetail>().messages.at(-1)?.content).toBe('Final answer survives cleanup');
    } finally {generate.mockRestore();}
  }, 60_000);

  it('fences terminal events with the exact committed owner and run version',async()=>{
    const {input}=await create();
    const head=(await pool.query('SELECT * FROM agent_stream_requests WHERE request_id=$1',[input.requestId])).rows[0];
    const run=(await pool.query('SELECT * FROM agent_runs WHERE request_id=$1',[input.requestId])).rows[0];
    const message=(await pool.query("SELECT id FROM agent_messages WHERE request_id=$1 AND role='assistant'",[input.requestId])).rows[0];
    const claim={assistantId:message.id,attempt:head.attempt,requestId:input.requestId,content:input.content,created:true};
    const streams=new AgentStreamStore(pool);
    expect(head.terminal_token).toBeTruthy();
    expect(await streams.append(run.user_id,input.id,claim,{kind:'turn_end',status:'completed'},{id:run.id,token:randomUUID()})).toBe(false);
    // A newer execution changes the durable run version even when stream acceptance is unavailable.
    await pool.query("UPDATE agent_runs SET updated_at=updated_at+interval '1 microsecond' WHERE id=$1",[run.id]);
    expect(await streams.append(run.user_id,input.id,claim,{kind:'turn_end',status:'completed'},{id:run.id,token:head.terminal_token})).toBe(false);
  });

  it('commits business results even when the stream table fails inside the commit transaction',async()=>{
    const generate=vi.spyOn(agent,'generateConversationReply').mockImplementation(async()=>{
      await pool.query('ALTER TABLE agent_stream_requests RENAME TO temporarily_unavailable_stream_requests');
      return {content:'Committed despite unavailable transport'};
    });
    try {
      const {detail}=await create();
      expect(detail.messages.at(-1)).toMatchObject({status:'completed',content:'Committed despite unavailable transport'});
    } finally {
      await pool.query('ALTER TABLE temporarily_unavailable_stream_requests RENAME TO agent_stream_requests');
      generate.mockRestore();
    }
  });

  it('keeps JSON business success when stream storage fails',async()=>{
    const append=vi.spyOn(AgentStreamStore.prototype,'append').mockRejectedValue(new Error('synthetic storage failure'));
    try {const {detail}=await create();expect(detail.messages.at(-1)?.status).toBe('completed');}finally{append.mockRestore();}
  });

  it('polls foreground worker progress and reopens persisted summaries through detail and archive APIs', async () => {
    const worker = { workerId: randomUUID(), status: 'running' as const, startedAt: new Date().toISOString(), task: 'Find useful notes' };
    const id = randomUUID();
    const generate = vi.spyOn(agent, 'generateConversationReply').mockImplementation(async options => {
      await options.onEvent?.({ kind: 'worker', text: 'started', worker });
      const progress = await app.inject({ url: `/api/conversations/${id}?view=recent`, headers: { cookie: alice } });
      expect(progress.statusCode).toBe(200);
      expect(progress.json<ConversationDetail>().messages.at(-1)).toMatchObject({ status: 'running', content: '', workers: [worker] });
      await options.onEvent?.({ kind: 'worker', text: 'finished', worker: { ...worker, status: 'completed', summary: 'Useful notes found' } });
      return { content: 'Here is the answer.' };
    });
    try {
      const response = await app.inject({ method: 'POST', url: '/api/conversations', headers: { cookie: alice }, payload: { id, requestId: randomUUID(), content: 'Find notes', noteId: null } });
      expect(response.statusCode, response.body).toBe(201);
      expect(response.json<ConversationDetail>().messages.at(-1)).toMatchObject({ status: 'completed', workers: [{ ...worker, status: 'completed', summary: 'Useful notes found' }] });
      const reopened = await read(id);
      expect(reopened.json<ConversationDetail>().messages.at(-1)?.workers?.[0].summary).toBe('Useful notes found');
      const archive = await app.inject({ url: `/api/conversations/${id}/archive`, headers: { cookie: alice } });
      expect(archive.statusCode).toBe(200);
      expect(archive.json().items.at(-1).workers[0].status).toBe('completed');
      expect((await read(id, bob)).statusCode).toBe(404);
    } finally { generate.mockRestore(); }
  });

  it('serves an opt-in bounded transcript while retaining the legacy full view', async () => {
    const { input } = await create();
    await pool.query(`INSERT INTO agent_messages (id,conversation_id,request_id,role,content,status)
      SELECT gen_random_uuid(),$1,turn.id,role,'synthetic history','completed'
      FROM (SELECT gen_random_uuid() AS id FROM generate_series(1,26)) turn
      CROSS JOIN (VALUES ('user'),('assistant')) roles(role) ORDER BY turn.id,role DESC`, [input.id]);
    const path = `/api/conversations/${input.id}`;
    const recent = await app.inject({ url: `${path}?view=recent`, headers: { cookie: alice } });
    expect(recent.statusCode).toBe(200);
    expect(recent.json().messages).toHaveLength(50);
    expect(recent.json().hasEarlierMessages).toBe(true);
    expect((await read(input.id)).json().messages).toHaveLength(54);
    expect((await app.inject({ url: `${path}?view=recent`, headers: { cookie: bob } })).statusCode).toBe(404);
    const response = await app.inject({ method: 'POST', url: `${path}/messages?view=recent`, headers: { cookie: alice }, payload: { requestId: randomUUID(), content: 'latest' } });
    expect(response.statusCode).toBe(201);
    expect(response.json().messages).toHaveLength(50);
    expect(response.json().messages.at(-2).content).toBe('latest');
  });

  it('emits content-free timings for claim, execution and commit', async () => {
    const events: unknown[] = [];
    const metrics = channel('ai-notes.conversation.stage');
    const collect = (event: unknown) => events.push(event);
    metrics.subscribe(collect);
    try {
      await create('DO-NOT-LOG-SYNTHETIC-PROMPT');
      expect(events).toEqual(['claim', 'execute', 'commit'].map(stage => ({ stage, outcome: 'ok', milliseconds: expect.any(Number) })));
      expect(JSON.stringify(events)).not.toContain('DO-NOT-LOG');
    } finally { metrics.unsubscribe(collect); }
  });

  it('loads full detail only for the legacy response, not before model execution', async () => {
    const detail = vi.spyOn(ConversationStore.prototype, 'detail');
    const previous = factory;
    factory = async () => {
      expect(detail).not.toHaveBeenCalled();
      return fakeModel().respond(new AIMessage('window test'));
    };
    try {
      const { detail: response } = await create();
      expect(response.messages.at(-1)?.content).toBe('window test');
      expect(detail).toHaveBeenCalledTimes(1);
    } finally { factory = previous; detail.mockRestore(); }
  });

  it('exposes private confirmed memories with optimistic editing and only retrieves relevant facts in a new conversation', async () => {
    const saved = await app.inject({ method: 'POST', url: '/api/memories', headers: { cookie: alice }, payload: { key: '出发地', value: '上海' } });
    expect(saved.statusCode, saved.body).toBe(201);
    const memory = saved.json();
    expect((await app.inject({ url: '/api/memories', headers: { cookie: bob } })).json()).toEqual([]);
    expect((await app.inject({ method: 'PATCH', url: `/api/memories/${memory.id}`, headers: { cookie: bob }, payload: { key: '出发地', value: '广州', baseRevision: 1 } })).statusCode).toBe(404);
    const normal = factory;
    let model = fakeModel().respondWithTools([{ name: 'search_personal_memories', args: { query: '出发地' } }]).respond(new AIMessage('上海出发。'));
    factory = async () => model;
    try {
      await create('我通常从哪里出发？');
      expect(JSON.stringify(model.calls[0])).not.toContain('上海');
      expect(JSON.stringify(model.calls[1])).toContain('上海');
      const changed = await app.inject({ method: 'PATCH', url: `/api/memories/${memory.id}`, headers: { cookie: alice }, payload: { key: '出发地', value: '杭州', baseRevision: 1 } });
      expect(changed.statusCode).toBe(200);
      expect((await app.inject({ method: 'DELETE', url: `/api/memories/${memory.id}`, headers: { cookie: alice }, payload: { baseRevision: 1 } })).statusCode).toBe(409);
      expect((await app.inject({ method: 'DELETE', url: `/api/memories/${memory.id}`, headers: { cookie: alice }, payload: { baseRevision: 2 } })).statusCode).toBe(204);
      model = fakeModel().respondWithTools([{ name: 'search_personal_memories', args: { query: '出发地' } }]).respond(new AIMessage('请告诉我出发地。'));
      await create('你知道我的出发地吗？');
      expect(JSON.stringify(model.calls[1])).not.toContain('杭州');
    } finally { factory = normal; }
    expect((await app.inject('/api/memories')).statusCode).toBe(401);
  });

  it('persists a five-turn checkpoint, rolling summary and changed conditions while keeping the full paged archive', async () => {
    const normal = factory;
    let serial = 0;
    factory = async () => fakeModel()
      .respondWithTools([{ name: 'update_working_state', args: { conditions: serial++ ? { departure: null, destination: '京都' } : { departure: '上海', destination: '大阪' }, progress: '待确认日期' } }])
      .respond(new AIMessage('已更新当前计划。'))
      .respond(new AIMessage('京都，先前预算8000，出发地条件已清除。'));
    try {
      const { input } = await create('预算8000，从上海去大阪');
      for (let round = 1; round < 7; round++) {
        const response = await app.inject({ method: 'POST', url: `/api/conversations/${input.id}/messages`, headers: { cookie: alice }, payload: { requestId: randomUUID(), content: `第${round}轮，改去京都并清除出发地` } });
        expect(response.json<ConversationDetail>().messages.at(-1)?.status, response.body).toBe('completed');
      }
      await app.close();
      app = await createApp({ pool, dataDir: directory, authSecret: secret, registerRoutes });
      const working = await app.inject({ url: `/api/conversations/${input.id}/working-state`, headers: { cookie: alice } });
      expect(working.statusCode).toBe(200);
      expect(working.json()).toMatchObject({ summary: '京都，先前预算8000，出发地条件已清除。', conditions: { destination: '京都' }, progress: '待确认日期' });
      expect(working.json().recent).toHaveLength(10);
      const archive = await app.inject({ url: `/api/conversations/${input.id}/archive`, headers: { cookie: alice } });
      expect(archive.statusCode).toBe(200);
      expect(archive.json().items).toHaveLength(14);
      expect(archive.json().items[0].content).toBe(input.content);
      expect((await app.inject({ url: `/api/conversations/${input.id}/working-state`, headers: { cookie: bob } })).statusCode).toBe(404);
    } finally { factory = normal; }
  });

  it('creates on first message, persists both sides, lists and reloads after application restart', async () => {
    const { input, detail } = await create();
    expect(detail.conversation).toMatchObject({ id: input.id, noteId: null, title: '你好' });
    expect(detail.messages.map((entry) => [entry.role, entry.content, entry.status])).toEqual([['user', '你好', 'completed'], ['assistant', '你好，这是保留的回答。', 'completed']]);
    await app.close();
    app = await createApp({ pool, dataDir: directory, authSecret: secret, registerRoutes });
    expect((await read(input.id)).json()).toEqual(detail);
    const list = (await app.inject({ url: '/api/conversations', headers: { cookie: alice } })).json<ConversationPage>();
    expect(list.items.map((item) => item.id)).toContain(input.id);
  });

  it('isolates conversations, continuation, source notes and list from other accounts', async () => {
    const { input } = await create();
    expect((await read(input.id, bob)).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${input.id}/messages`, headers: { cookie: bob }, payload: { requestId: randomUUID(), content: 'other user' } })).statusCode).toBe(404);
    const list = (await app.inject({ url: '/api/conversations', headers: { cookie: bob } })).json<ConversationPage>();
    expect(list.items).toEqual([]);
    const source = await note();
    expect((await app.inject({ method: 'POST', url: '/api/conversations', headers: { cookie: bob }, payload: { id: randomUUID(), noteId: source.id, content: 'read source', requestId: randomUUID() } })).statusCode).toBe(404);
    expect((await app.inject('/api/conversations')).statusCode).toBe(401);
  });

  it('deduplicates the same first request and refuses payload mutation', async () => {
    const before = calls;
    const { input } = await create('幂等消息');
    const duplicate = await app.inject({ method: 'POST', url: '/api/conversations', headers: { cookie: alice }, payload: input });
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json<ConversationDetail>().messages).toHaveLength(2);
    expect(calls - before).toBe(1);
    const conflict = await app.inject({ method: 'POST', url: '/api/conversations', headers: { cookie: alice }, payload: { ...input, content: 'changed content' } });
    expect(conflict.statusCode).toBe(409);
    expect(calls - before).toBe(1);
  });

  it('records disabled generation and retries the same turn without duplicating user text', async () => {
    const normal = factory;
    factory = async () => { throw new DomainError('MODEL_DISABLED', '模型未启用', 503); };
    try {
      const { input, detail } = await create('失败也必须留下记录');
      expect(detail.messages[1]).toMatchObject({ status: 'failed', error: '模型未启用' });
      expect((await read(input.id)).json<ConversationDetail>().messages).toHaveLength(2);
      factory = normal;
      const retry = await app.inject({ method: 'POST', url: `/api/conversations/${input.id}/messages`, headers: { cookie: alice }, payload: { requestId: input.requestId, content: input.content, retry: true } });
      expect(retry.statusCode).toBe(200);
      expect(retry.json<ConversationDetail>().messages).toHaveLength(2);
      expect(retry.json<ConversationDetail>().messages[1]).toMatchObject({ status: 'completed', error: null });
    } finally { factory = normal; }
  });

  it('keeps pending, accepted and rejected proposals addressable in message history', async () => {
    const normal = factory;
    factory = async () => fakeModel().respondWithTools([{ name: 'propose_note_changes', args: { title: '新计划', document: textToDocument('室内活动'), summary: '补充雨天安排' } }]).respond(new AIMessage('修改建议已准备好，请确认。'));
    try {
      const source = await note();
      const { input, detail } = await create('增加雨天安排', source.id);
      const proposal = detail.messages[1].proposal!;
      expect(proposal).toMatchObject({ status: 'pending', noteId: source.id, baseRevision: 1 });
      const accepted = await app.inject({ method: 'POST', url: `/api/proposals/${proposal.id}/accept`, headers: { cookie: alice }, payload: { baseRevision: 1 } });
      expect(accepted.statusCode).toBe(200);
      expect((await read(input.id)).json<ConversationDetail>().messages[1].proposal?.status).toBe('accepted');
      const next = await app.inject({ method: 'POST', url: `/api/conversations/${input.id}/messages`, headers: { cookie: alice }, payload: { requestId: randomUUID(), content: '再补一点' } });
      expect(next.statusCode).toBe(201);
      const nextProposal = next.json<ConversationDetail>().messages.at(-1)!.proposal!;
      expect(nextProposal.baseRevision).toBe(2);
      await app.inject({ method: 'POST', url: `/api/proposals/${nextProposal.id}/reject`, headers: { cookie: alice } });
      const after = (await read(input.id)).json<ConversationDetail>();
      expect(after.messages).toHaveLength(4);
      expect(after.messages.at(-1)!.proposal?.status).toBe('rejected');
    } finally { factory = normal; }
  });

  it('saves an assistant answer exactly once across concurrent requests and reloads', async () => {
    const { input, detail } = await create('帮我起草行程');
    const answer = detail.messages[1];
    const save = () => app.inject({ method: 'POST', url: `/api/conversations/${input.id}/messages/${answer.id}/note`, headers: { cookie: alice } });
    const responses = await Promise.all([save(), save()]);
    expect(responses.map((response) => response.statusCode)).toEqual([200, 200]);
    const saved = responses[0].json<Note>();
    expect(responses[1].json<Note>().id).toBe(saved.id);
    expect(saved).toMatchObject({ title: '帮我起草行程', document: textToDocument(answer.content), revision: 1 });
    expect((await read(input.id)).json<ConversationDetail>().messages[1]).toMatchObject({ savedNote: { id: saved.id, title: saved.title } });
    expect((await pool.query('SELECT * FROM note_versions WHERE note_id=$1', [saved.id])).rowCount).toBe(1);
    expect((await save()).json<Note>().id).toBe(saved.id);
  });

  it('does not save another account, a user message, or a trashed saved note as a duplicate', async () => {
    const { input, detail } = await create('独立回答');
    const endpoint = `/api/conversations/${input.id}/messages/${detail.messages[1].id}/note`;
    expect((await app.inject({ method: 'POST', url: endpoint, headers: { cookie: bob } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${input.id}/messages/${detail.messages[0].id}/note`, headers: { cookie: alice } })).statusCode).toBe(409);
    const saved = (await app.inject({ method: 'POST', url: endpoint, headers: { cookie: alice } })).json<Note>();
    await pool.query('UPDATE notes SET deleted_at=now() WHERE id=$1', [saved.id]);
    const repeat = await app.inject({ method: 'POST', url: endpoint, headers: { cookie: alice } });
    expect(repeat.statusCode).toBe(409);
    expect(repeat.json().error).toContain('回收站');
    expect((await read(input.id)).json<ConversationDetail>().messages[1]).toMatchObject({ savedNote: { id: saved.id } });
  });

  it('rejects saving failed replies', async () => {
    const normal = factory;
    factory = async () => { throw new Error('offline'); };
    try {
      const { input, detail } = await create('失败回复不另存');
      const result = await app.inject({ method: 'POST', url: `/api/conversations/${input.id}/messages/${detail.messages[1].id}/note`, headers: { cookie: alice } });
      expect(result.statusCode).toBe(409);
    } finally { factory = normal; }
  });

  it('replays both sides of history and supplies the newest source without changing old messages', async () => {
    const normal = factory;
    const model = fakeModel().respond(new AIMessage('第一轮的回答')).respond(new AIMessage('记得你刚才的问题'));
    factory = async () => model;
    try {
      const source = await note();
      const { input, detail } = await create('记住我的偏好：步行', source.id);
      expect(detail.messages[1]).toMatchObject({ noteChange: { kind: 'append', beforeRevision: 1, revision: 2 } });
      const updated = await app.inject({ method: 'PATCH', url: `/api/notes/${source.id}`, headers: { cookie: alice }, payload: { baseRevision: 2, title: '最新行程', document: textToDocument('新计划第二版') } });
      expect(updated.statusCode).toBe(200);
      const continued = await app.inject({ method: 'POST', url: `/api/conversations/${input.id}/messages`, headers: { cookie: alice }, payload: { requestId: randomUUID(), content: '我刚才说了什么？' } });
      expect(continued.json<ConversationDetail>().messages.slice(0, 2)).toEqual(detail.messages);
      expect(model.callCount).toBe(2);
      const messages = model.calls[1].messages;
      expect(messages.some((entry) => entry.type === 'human' && entry.content === input.content)).toBe(true);
      expect(messages.some((entry) => entry.type === 'ai' && entry.content === `第一轮的回答\n[Note change outcome (data): ${JSON.stringify(detail.messages[1].noteChange)}]`)).toBe(true);
      expect(JSON.parse(String(messages.at(-1)!.content))).toMatchObject({ instruction: '我刚才说了什么？', source: { title: '最新行程', revision: 3, document: textToDocument('新计划第二版') } });
      const changed = await app.inject({ method: 'POST', url: '/api/conversations', headers: { cookie: alice }, payload: { ...input, noteId: null } });
      expect(changed.statusCode).toBe(409);
    } finally { factory = normal; }
  });

  it('exposes a running turn, deduplicates concurrent sends, and limits per-account tasks', async () => {
    const normal = factory;
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    factory = async () => { entered(); await gate; return fakeModel().respond(new AIMessage('完成')); };
    const input = { id: randomUUID(), noteId: null, requestId: randomUUID(), content: '慢请求' };
    const before = calls;
    const pending = Promise.resolve(app.inject({ method: 'POST', url: '/api/conversations', headers: { cookie: alice }, payload: input }));
    try {
      await started;
      expect((await read(input.id)).json<ConversationDetail>().messages[1].status).toBe('running');
      const duplicate = await app.inject({ method: 'POST', url: '/api/conversations', headers: { cookie: alice }, payload: input });
      expect(duplicate.statusCode).toBe(200);
      expect(duplicate.json<ConversationDetail>().messages).toHaveLength(2);
      expect(calls - before).toBe(1);
      const extra = await app.inject({ method: 'POST', url: `/api/conversations/${input.id}/messages`, headers: { cookie: alice }, payload: { requestId: randomUUID(), content: '重复发起' } });
      expect(extra.statusCode).toBe(429);
      const other = await create('另一个会话');
      expect(other.detail.messages[1]).toMatchObject({ status: 'failed', error: expect.stringContaining('已有 AI 任务') });
      expect(calls - before).toBe(1);
      const save = await app.inject({ method: 'POST', url: `/api/conversations/${input.id}/messages/${duplicate.json<ConversationDetail>().messages[1].id}/note`, headers: { cookie: alice } });
      expect(save.statusCode).toBe(409);
    } finally { release(); await pending; factory = normal; }
    expect((await read(input.id)).json<ConversationDetail>().messages[1].status).toBe('completed');
  });

  it('marks interrupted leases failed and prevents late attempts from overwriting a retry or creating proposals', async () => {
    const source = await note();
    const { input } = await create('租约起点', source.id);
    const userId = (await pool.query('SELECT user_id FROM agent_conversations WHERE id=$1', [input.id])).rows[0].user_id as string;
    const store = new ConversationStore(pool);
    const turn = { requestId: randomUUID(), content: '可重试消息' };
    const old = (await store.claim(userId, input.id, turn))!;
    await pool.query("UPDATE agent_messages SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [old.assistantId]);
    const interrupted = await store.detail(userId, input.id);
    expect(interrupted.messages.at(-1)).toMatchObject({ status: 'failed', error: expect.stringContaining('服务中断') });
    const retry = (await store.claim(userId, input.id, { ...turn, retry: true }))!;
    const late = { content: '过时的结果', proposal: { baseRevision: 1, title: '旧结果', document: textToDocument('不应该写入'), summary: '旧尝试' } };
    await store.complete(userId, input.id, old, late);
    expect((await pool.query('SELECT * FROM proposals WHERE note_id=$1', [source.id])).rowCount).toBe(0);
    expect((await store.detail(userId, input.id)).messages.at(-1)!.status).toBe('running');
    await store.complete(userId, input.id, retry, { content: '新的结果' });
    await store.fail(userId, input.id, old, '旧失败也不能覆盖');
    const after = await store.detail(userId, input.id);
    expect(after.messages).toHaveLength(4);
    expect(after.messages.at(-1)).toMatchObject({ content: '新的结果', status: 'completed', error: null });
  });

  it('never silently overwrites a newer note when accepting an old conversation proposal', async () => {
    const normal = factory;
    factory = async () => fakeModel().respondWithTools([{ name: 'propose_note_changes', args: { title: '建议', document: textToDocument('建议正文'), summary: '修改' } }]).respond(new AIMessage('请确认'));
    try {
      const source = await note();
      const { input, detail } = await create('请修改', source.id);
      const proposal = detail.messages[1].proposal!;
      await app.inject({ method: 'PATCH', url: `/api/notes/${source.id}`, headers: { cookie: alice }, payload: { baseRevision: 1, document: textToDocument('用户已手动更新') } });
      const accepted = await app.inject({ method: 'POST', url: `/api/proposals/${proposal.id}/accept`, headers: { cookie: alice }, payload: { baseRevision: 1 } });
      expect(accepted.statusCode).toBe(409);
      expect((await app.inject({ url: `/api/notes/${source.id}`, headers: { cookie: alice } })).json<Note>().document).toEqual(textToDocument('用户已手动更新'));
      expect((await read(input.id)).json<ConversationDetail>().messages[1].proposal).toMatchObject({ id: proposal.id, status: 'pending' });
    } finally { factory = normal; }
  });

  it('paginates history without losing equal or submillisecond timestamps', async () => {
    const { input } = await create('分页起点');
    const userId = (await pool.query('SELECT user_id FROM agent_conversations WHERE id=$1', [input.id])).rows[0].user_id as string;
    await pool.query("INSERT INTO agent_conversations(id,user_id,title,updated_at) SELECT gen_random_uuid(),$1,'分页记录',timestamptz '2099-01-01 00:00:00.123456+00' + (n%2)*interval '1 microsecond' FROM generate_series(1,52) n", [userId]);
    const actual: string[] = [];
    let cursor: string | null = null;
    do {
      const response = await app.inject({ url: `/api/conversations${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, headers: { cookie: alice } });
      expect(response.statusCode).toBe(200);
      const page: ConversationPage = response.json();
      expect(page.items.length).toBeLessThanOrEqual(50);
      actual.push(...page.items.map((entry) => entry.id));
      cursor = page.nextCursor;
    } while (cursor);
    const expected = await pool.query('SELECT id FROM agent_conversations WHERE user_id=$1 ORDER BY updated_at DESC,id DESC', [userId]);
    expect(actual).toEqual(expected.rows.map((entry) => entry.id));
    expect(new Set(actual).size).toBe(actual.length);
    expect((await app.inject({ url: '/api/conversations?cursor=invalid', headers: { cookie: alice } })).statusCode).toBe(400);
  });

  it('rejects blank and oversized first messages without creating empty conversations', async () => {
    for (const content of ['   ', 'x'.repeat(8001)]) {
      const id = randomUUID();
      const result = await app.inject({ method: 'POST', url: '/api/conversations', headers: { cookie: alice }, payload: { id, noteId: null, requestId: randomUUID(), content } });
      expect(result.statusCode).toBe(400);
      expect((await read(id)).statusCode).toBe(404);
    }
  });

  it('keeps an oversized recent turn intact and records a readable per-run context failure', async () => {
    const { input, detail } = await create('保留历史');
    await pool.query('UPDATE agent_messages SET content=$2 WHERE id=$1', [detail.messages[1].id, 'x'.repeat(260_000)]);
    const result = await app.inject({ method: 'POST', url: `/api/conversations/${input.id}/messages`, headers: { cookie: alice }, payload: { requestId: randomUUID(), content: '不能静默丢历史' } });
    expect(result.statusCode).toBe(201);
    expect(result.json<ConversationDetail>().messages.at(-1)).toMatchObject({ status: 'failed', error: expect.stringContaining('超过单次') });
    const after = (await read(input.id)).json<ConversationDetail>();
    expect(after.messages).toHaveLength(4);
    expect(after.messages[1].content).toHaveLength(260_000);
  });

  it('enforces the shared four-slot limit before invoking another model', async () => {
    const lock = await pool.connect();
    const before = calls;
    try {
      for (let index = 0; index < 4; index++) await lock.query('SELECT pg_advisory_lock(641927,$1)', [index]);
      const { detail } = await create('全局并发已满');
      expect(detail.messages[1]).toMatchObject({ status: 'failed', error: expect.stringContaining('任务已满') });
      expect(calls).toBe(before);
    } finally {
      await lock.query('SELECT pg_advisory_unlock_all()');
      lock.release(true);
    }
    const { detail } = await create('锁释放后继续');
    expect(detail.messages[1].status).toBe('completed');
  });

  it('refuses retries of failed turns that are no longer the latest user message', async () => {
    const normal = factory;
    factory = async () => { throw new Error('offline'); };
    try {
      const { input } = await create('旧失败');
      factory = normal;
      await app.inject({ method: 'POST', url: `/api/conversations/${input.id}/messages`, headers: { cookie: alice }, payload: { requestId: randomUUID(), content: '后续已继续' } });
      const retry = await app.inject({ method: 'POST', url: `/api/conversations/${input.id}/messages`, headers: { cookie: alice }, payload: { requestId: input.requestId, content: input.content, retry: true } });
      expect(retry.statusCode).toBe(409);
      expect(retry.json().code).toBe('RETRY_UNAVAILABLE');
      expect((await read(input.id)).json<ConversationDetail>().messages).toHaveLength(4);
    } finally { factory = normal; }
  });

  it('continues beyond one hundred turns and rebuilds a missing checkpoint from the complete archive', async () => {
    const { input, detail } = await create('第一条永远保留');
    await pool.query("WITH turns AS MATERIALIZED (SELECT gen_random_uuid() AS request_id FROM generate_series(1,99)) INSERT INTO agent_messages(id,conversation_id,request_id,role,content,status) SELECT gen_random_uuid(),$1,request_id,role,'已保留内容','completed' FROM turns CROSS JOIN (VALUES ('user'),('assistant')) AS roles(role)", [input.id]);
    await pool.query('DELETE FROM agent_working_checkpoints WHERE conversation_id=$1', [input.id]);
    expect((await read(input.id)).json<ConversationDetail>().messages).toHaveLength(200);
    const normal = factory;
    factory = async () => fakeModel().respond(new AIMessage('历史摘要')).respond(new AIMessage('继续第101轮')).respond(new AIMessage('滚动历史摘要'));
    try {
      const next = await app.inject({ method: 'POST', url: `/api/conversations/${input.id}/messages`, headers: { cookie: alice }, payload: { requestId: randomUUID(), content: '第101轮' } });
      expect(next.statusCode).toBe(201);
      const after = (await read(input.id)).json<ConversationDetail>();
      expect(after.messages).toHaveLength(202);
      expect(after.messages.at(-1)?.status).toBe('completed');
      expect(after.messages[0]).toEqual(detail.messages[0]);
      const working = (await app.inject({ url: `/api/conversations/${input.id}/working-state`, headers: { cookie: alice } })).json();
      expect(working.recent).toHaveLength(10);
      expect(working.summary).toBeTruthy();
    } finally { factory = normal; }
  });

  it('never writes model provider diagnostics into user-visible failures', async () => {
    const normal = factory;
    factory = async () => { throw new Error('FAKE_SECRET_MUST_NOT_LEAK provider stack'); };
    try {
      const { detail } = await create('失败提示');
      expect(detail.messages.at(-1)!.status).toBe('failed');
      expect(JSON.stringify(detail)).not.toContain('FAKE_SECRET_MUST_NOT_LEAK');
    } finally { factory = normal; }
  });
});
