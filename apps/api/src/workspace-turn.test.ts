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
import { bindTurnOptions, loadTurnOptions } from './workspace-service.ts';
import { createApp } from './app.ts';
import { registerAgentRoutes } from './agent-routes.ts';
import { textToDocument } from '../../../packages/core/src/index.ts';

let db: PGlite; let pool: Pool; let app: Awaited<ReturnType<typeof createApp>>; let directory: string;
const headers = { origin: 'app://notes' };
let model = () => fakeModel().respond(new AIMessage('完成'));
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(),'ai-notes-workspace-turn-'));
  db = new PGlite(); await db.waitReady; pool = new Pool({ ...createPgConfig(db),max: 1 });
  app = await createApp({ pool,dataDir: directory,localIdentity: { id: 'tool-owner',name: 'Test',email: 'test@device.invalid' },registerRoutes(instance,services) { registerAgentRoutes(instance,services,async () => model()); } });
});
afterAll(async () => { await app?.close(); await pool?.end(); await db?.close(); if (directory) await rm(directory,{ recursive:true,force:true }); });
it('executes real private note read tools and archives source references with the conversation',async () => {
  const response = await app.inject({ method:'POST',url:'/api/notes',headers,payload:{ title:'确定预算',document:textToDocument('预算7319') } });
  const note = response.json();
  model = () => fakeModel().respondWithTools([{ name:'read_note',args:{ id:note.id } }]).respond(new AIMessage('依据《确定预算》，预算7319。'));
  const conversation = await app.inject({ method:'POST',url:'/api/conversations',headers,payload:{ id:randomUUID(),requestId:randomUUID(),noteId:null,content:'读取我的预算笔记' } });
  expect(conversation.statusCode,conversation.body).toBe(201);
  expect(conversation.json().messages.at(-1)).toMatchObject({ status:'completed',businessResults:[{ tool:'read_note',data:{ source:{ id:note.id,title:'确定预算',revision:1 },text:'预算7319' } }] });
});
it('inherits the original task method snapshot for followups after the definition changes', async () => {
  const skill = (await app.inject({ method: 'POST', url: '/api/skills', headers, payload: { name: '方法', instructions: 'old method' } })).json();
  const original = randomUUID(); const conversation = randomUUID();
  await bindTurnOptions(pool, 'tool-owner', conversation, original, 'original task', { skillId: skill.id, allowWorkspaceWrites: false });
  await app.inject({ method: 'PATCH', url: `/api/skills/${skill.id}`, headers, payload: { baseRevision: 1, instructions: 'new method' } });
  const followup = randomUUID();
  await bindTurnOptions(pool, 'tool-owner', conversation, followup, 'followup', { skillId: skill.id, allowWorkspaceWrites: false }, undefined, original);
  expect((await loadTurnOptions(pool, 'tool-owner', followup)).selectedSkill).toMatchObject({ instructions: 'old method' });
});

it('does not inject an attached note outside the explicitly selected scope', async () => {
  const selected = (await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: 'allowed reference', document: textToDocument('allowed') } })).json();
  const outside = (await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: 'outside attached', document: textToDocument('outside secret') } })).json();
  const response = await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id: randomUUID(), requestId: randomUUID(), noteId: outside.id, content: '仅所选资料', contextNoteIds: [selected.id], materialScope: 'selected' } });
  expect(response.statusCode, response.body).toBe(403);
  expect(response.json()).toMatchObject({ code: 'MATERIAL_SCOPE_DENIED' });
});

it('restricts selected-scope reads to selected materials rather than the owner entire library', async () => {
  const selected = (await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: 'Selected', document: textToDocument('allowed') } })).json();
  const outside = (await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: 'Outside', document: textToDocument('private outside scope') } })).json();
  model = () => fakeModel().respondWithTools([{ name: 'read_note', args: { id: outside.id } }]).respond(new AIMessage('范围外未读取'));
  const response = await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id: randomUUID(), requestId: randomUUID(), noteId: null, content: '仅在所选资料查找', contextNoteIds: [selected.id], materialScope: 'selected' } });
  expect(response.statusCode, response.body).toBe(201);
  const result = response.json().messages.at(-1).businessResults[0].data;
  expect(result).toMatchObject({ code: 'MATERIAL_SCOPE_DENIED' });
  expect(JSON.stringify(result)).not.toContain('private outside scope');
});

it('records a real tool failure code through the conversation execution path without saving its private inputs', async () => {
  const selected = (await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: 'diagnostic selected', document: textToDocument('allowed') } })).json();
  const outside = (await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: 'diagnostic outside', document: textToDocument('private diagnostic source') } })).json();
  const requestId = randomUUID();
  model = () => fakeModel().respondWithTools([{ name: 'read_note', args: { id: outside.id } }]).respond(new AIMessage('资料超出范围，未读取'));
  const response = await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { id: randomUUID(), requestId, noteId: null, content: 'private diagnostic instruction', materialScope: 'selected', contextNoteIds: [selected.id] } });
  expect(response.statusCode, response.body).toBe(201);
  const diagnostic = await app.inject({ url: `/api/runtime/diagnostics?requestId=${requestId}`, headers });
  expect(diagnostic.statusCode, diagnostic.body).toBe(200);
  expect(diagnostic.json().items).toEqual(expect.arrayContaining([expect.objectContaining({ requestId, toolName: 'read_note', stage: 'tool', errorCode: 'MATERIAL_SCOPE_DENIED' })]));
  expect(diagnostic.body).not.toContain('private diagnostic instruction');
  expect(diagnostic.body).not.toContain('private diagnostic source');
  expect(diagnostic.body).not.toContain(outside.id);
});

it('does not inherit write permission when a request ID is reused in a different conversation',async () => {
  model=()=>fakeModel().respond(new AIMessage('只读回复'));
  const requestId=randomUUID();
  const first=await app.inject({ method:'POST',url:'/api/conversations',headers,payload:{ id:randomUUID(),requestId,noteId:null,content:'已授权的旧轮',allowWorkspaceWrites:true } });
  expect(first.statusCode).toBe(201);
  const reused=await app.inject({ method:'POST',url:'/api/conversations',headers,payload:{ id:randomUUID(),requestId,noteId:null,content:'另一个未授权的新轮' } });
  expect(reused.statusCode,reused.body).toBe(409);
});

it('runs an isolated calculation, saves granted generated files and exposes durable download sources',async () => {
  const requestId=randomUUID();
  const code='(input)=>{emitFile("budget.csv","text/csv","total\\n"+input.reduce((a,b)=>a+b,0));return {total:input.reduce((a,b)=>a+b,0)}}';
  model=()=>fakeModel().respondWithTools([{name:'run_script',args:{code,input:[12,30],saveFiles:true}}]).respond(new AIMessage('已生成预算表'));
  const payload={id:randomUUID(),requestId,noteId:null,content:'计算总额并生成CSV文件',allowWorkspaceWrites:true};
  const response=await app.inject({method:'POST',url:'/api/conversations',headers,payload});
  expect(response.statusCode,response.body).toBe(201);
  const message=response.json().messages.at(-1);
  expect(message.status,message.error).toBe('completed');
  expect(message.businessResults).toMatchObject([{tool:'run_script',data:{outcome:'succeeded',value:{total:42},items:[{source:{kind:'file',title:'budget.csv',revision:1}}]}}]);
  const id=message.businessResults[0].data.items[0].source.id;
  const download=await app.inject({url:`/api/library/files/${id}/content`,headers});
  expect(download.body).toBe('total\n42');
  expect(download.headers['content-disposition']).toContain('attachment;');
  const receipts=await app.inject({url:`/api/workspace/receipts?requestId=${requestId}`,headers});
  expect(receipts.json().items).toMatchObject([{result:{outcome:'succeeded',items:[{source:{kind:'file',id}}]}}]);
  await app.inject({method:'POST',url:'/api/conversations',headers,payload});
  expect((await pool.query('SELECT id FROM library_files WHERE name=$1',['budget.csv'])).rowCount).toBe(1);
});

it('does not save sandbox artifacts without a per-turn grant but still permits read-only calculation',async () => {
  const before=await pool.query('SELECT count(*) FROM library_files');
  model=()=>fakeModel().respondWithTools([{name:'run_script',args:{code:'()=>{emitFile("preview.txt","text/plain","preview");return 42}',input:null,saveFiles:false}}]).respond(new AIMessage('计算结果42，文件仅预览'));
  const response=await app.inject({method:'POST',url:'/api/conversations',headers,payload:{id:randomUUID(),requestId:randomUUID(),noteId:null,content:'只计算不要保存'}});
  expect(response.json().messages.at(-1)).toMatchObject({status:'completed',businessResults:[{tool:'run_script',data:{value:42,saved:false}}]});
  expect((await pool.query('SELECT count(*) FROM library_files')).rows).toEqual(before.rows);
  model=()=>fakeModel().respondWithTools([{name:'run_script',args:{code:'()=>{emitFile("denied.txt","text/plain","x");return 1}',input:null,saveFiles:true}}]).respond(new AIMessage('未保存'));
  const denied=await app.inject({method:'POST',url:'/api/conversations',headers,payload:{id:randomUUID(),requestId:randomUUID(),noteId:null,content:'只计算不要修改'}});
  expect(denied.json().messages.at(-1)).toMatchObject({status:'completed',businessResults:[{tool:'run_script',data:{code:'WORKSPACE_READ_ONLY'}}]});
  expect((await pool.query('SELECT count(*) FROM library_files')).rows).toEqual(before.rows);
});

it('keeps workspace mutations opt-in and reuses durable receipts on retransmission',async () => {
  const requestId = randomUUID(); const conversationId = randomUUID();
  model = () => fakeModel().respondWithTools([{ name:'create_note',args:{ title:'受控创建',document:textToDocument('写入一次') } }]).respond(new AIMessage('已处理'));
  const payload = { id:conversationId,requestId,noteId:null,content:'创建笔记',allowWorkspaceWrites:true };
  const first = await app.inject({ method:'POST',url:'/api/conversations',headers,payload });
  expect(first.statusCode,first.body).toBe(201);
  expect(first.json().messages.at(-1).status).toBe('completed');
  expect((await app.inject({ method:'POST',url:'/api/conversations',headers,payload })).statusCode).toBe(200);
  const notes = await pool.query('SELECT id FROM notes WHERE title=$1',['受控创建']); expect(notes.rowCount).toBe(1);
  const receipts = await app.inject({ url:`/api/workspace/receipts?requestId=${requestId}`,headers });
  expect(receipts.json().items).toHaveLength(1);
  const changed = await app.inject({ method:'POST',url:'/api/conversations',headers,payload:{ ...payload,allowWorkspaceWrites:false } });
  expect(changed.statusCode,changed.body).toBe(409);
});
