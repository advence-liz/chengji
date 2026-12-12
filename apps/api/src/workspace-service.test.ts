import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { workspaceCapability, loadContextSources, bindTurnOptions } from './workspace-service.ts';
import { ConversationStore } from './conversation-store.ts';
import { renderScheduleVerification, type ScheduleVerificationResult } from '../../../packages/core/src/schedule-verification.ts';
import { SkillPackageStore } from './skill-packages.ts';
import { createApp } from './app.ts';
import { textToDocument } from '../../../packages/core/src/index.ts';

const headers = { origin: 'app://notes' };
let db: PGlite;
let pool: Pool;
let app: Awaited<ReturnType<typeof createApp>>;
let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-workspace-'));
  db = new PGlite(); await db.waitReady;
  pool = new Pool({ ...createPgConfig(db), max: 1 });
  app = await createApp({ pool, dataDir: directory, localIdentity: { id: 'workspace-owner', name: 'Test', email: 'test@device.invalid' } });
});
afterAll(async () => { await app?.close(); await pool?.end(); await db?.close(); if (directory) await rm(directory, { recursive: true, force: true }); });

it('matches Skill requirements against final turn tools, not granted pre-final registry writes',async()=>{
 const packages=new SkillPackageStore(pool);
 const item=await packages.import('workspace-owner',{format:'ai-notes-skill-package',version:1,manifest:{name:'Edit',instructions:'Edit the note',engines:['langchain'],requiresTools:['create_note'],automatic:false,matchTerms:[]},resources:[]});
 await packages.install('workspace-owner',item.id);
 await expect(bindTurnOptions(pool,'workspace-owner',randomUUID(),randomUUID(),'Answer only',{allowWorkspaceWrites:true,skillPackageId:item.id})).rejects.toHaveProperty('code','SKILL_UNAVAILABLE');
});

it('searches owned visible note text and returns versioned source excerpts, never document attributes or trash', async () => {
  const title = `研究-${randomUUID()}`;
  const created = await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title, document: textToDocument('预算核对：7319 元。交通安排单独讨论。') } });
  expect(created.statusCode).toBe(201);
  const note = created.json();
  const found = await app.inject({ url: '/api/workspace/search?q=7319', headers });
  expect(found.statusCode, found.body).toBe(200);
  expect(found.json().items).toContainEqual(expect.objectContaining({ source: { kind: 'note', id: note.id, title, revision: 1 }, text: expect.stringContaining('7319'), offset: 0 }));
  expect((await app.inject('/api/workspace/search?q=7319')).statusCode).toBe(401);
  await app.inject({ method: 'DELETE', url: `/api/notes/${note.id}`, headers });
  expect((await app.inject({ url: '/api/workspace/search?q=7319', headers })).json().items).toEqual([]);
});

it('does not include unrelated note excerpts when only an asset is selected', async () => {
  const assetId = randomUUID(); const noteId = randomUUID();
  await pool.query('INSERT INTO assets(id,user_id,name,mime,size,object_key) VALUES($1,$2,$3,$4,1,$5)', [assetId, 'workspace-owner', 'selected.png', 'image/png', randomUUID()]);
  const document = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'outside note secret' }] }, { type: 'image', attrs: { src: `/api/assets/${assetId}` } }] };
  await pool.query('INSERT INTO notes(id,user_id,title,document) VALUES($1,$2,$3,$4)', [noteId, 'workspace-owner', 'unselected related note', JSON.stringify(document)]);
  const sources = await loadContextSources(pool, 'workspace-owner', { materialScope: 'selected', contextAssetIds: [assetId] });
  expect(JSON.stringify(sources)).not.toContain('outside note secret');
  expect(sources[0]).toMatchObject({ relatedNotes: [] });
});

it('opens the cited immutable revision and fragment rather than the latest note', async () => {
  const note = (await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: '引用旧版本', document: textToDocument('old fragment') } })).json();
  await pool.query('UPDATE notes SET title=$2,document=$3,revision=2 WHERE id=$1', [note.id, '新标题', JSON.stringify(textToDocument('latest changed'))]);
  const response = await app.inject({ url: `/api/workspace/sources/note/${note.id}?revision=1&offset=4&limit=8`, headers });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({ source: { id: note.id, revision: 1, title: '引用旧版本' }, text: 'fragment', offset: 4 });
  expect((await app.inject(`/api/workspace/sources/note/${note.id}?revision=1`)).statusCode).toBe(401);
});

it('refuses a changed mutation when replaying a partially completed request instead of creating a second note',async () => {
  const requestId=randomUUID(); const signal=new AbortController().signal;
  const operation={ kind:'create_note' as const,title:'不能重复创建',document:textToDocument('第一稿') };
  const original=await workspaceCapability(pool,'workspace-owner',requestId,true).execute(operation,signal);
  expect(await workspaceCapability(pool,'workspace-owner',requestId,true).execute(operation,signal)).toEqual(original);
  const retry=workspaceCapability(pool,'workspace-owner',requestId,true);
  await expect(retry.execute({ ...operation,document:textToDocument('模型重试后的第二稿') },signal)).rejects.toMatchObject({ code:'WORKSPACE_REPLAY_CONFLICT' });
  await expect(retry.execute({ ...operation,document:textToDocument('模型重试后的第二稿') },signal)).rejects.toMatchObject({ code:'WORKSPACE_REPLAY_CONFLICT' });
  expect((await pool.query('SELECT id FROM notes WHERE title=$1',['不能重复创建'])).rowCount).toBe(1);
});
it('serializes concurrent replay writes and blocks the queued write after a conflict',async () => {
  const requestId=randomUUID(); const signal=new AbortController().signal;
  const operation={kind:'create_note' as const,title:`并发重放-${requestId}`,document:textToDocument('原稿')};
  await workspaceCapability(pool,'workspace-owner',requestId,true).execute(operation,signal);
  const retry=workspaceCapability(pool,'workspace-owner',requestId,true);
  const changed={...operation,document:textToDocument('重试稿')};
  const results=await Promise.allSettled([retry.execute(changed,signal),retry.execute(changed,signal)]);
  expect(results.map(result => result.status)).toEqual(['rejected','rejected']);
  expect((await pool.query('SELECT id FROM notes WHERE title=$1',[operation.title])).rowCount).toBe(1);
});

it('rolls back when cancellation arrives after the final action check but before COMMIT',async () => {
  const controller=new AbortController();
  const client=await pool.connect(); const original=client.query.bind(client);
  const spy=vi.spyOn(client,'query').mockImplementation((...args: unknown[]) => {
    const promise=(original as (...values:unknown[])=>Promise<unknown>)(...args);
    return String(args[0]).startsWith('UPDATE agent_workspace_receipts SET result=') ? promise.then(value => { queueMicrotask(() => queueMicrotask(() => controller.abort())); return value; }) : promise;
  });
  try {
    await expect(workspaceCapability({query: (...args: Parameters<Pool['query']>) => client.query(...args),connect:async () => client} as unknown as Pool,'workspace-owner',randomUUID(),true).execute({kind:'create_note',title:'提交前取消',document:textToDocument('内容')},controller.signal)).rejects.toMatchObject({name:'AbortError'});
  } finally {spy.mockRestore();}
  expect((await pool.query('SELECT id FROM notes WHERE title=$1',['提交前取消'])).rowCount).toBe(0);
});

it('rolls back a mutation when cancelled during the final receipt write',async () => {
  const controller=new AbortController();
  const client=await pool.connect(); const original=client.query.bind(client);
  const spy=vi.spyOn(client,'query').mockImplementation((...args: unknown[]) => {
    const promise=(original as (...values:unknown[])=>Promise<unknown>)(...args);
    return String(args[0]).startsWith('UPDATE agent_workspace_receipts SET result=') ? promise.then(value => { controller.abort(); return value; }) : promise;
  });
  const executor={ query: (...args: Parameters<Pool['query']>) => client.query(...args), connect:async () => client } as unknown as Pool;
  try {
    await expect(workspaceCapability(executor,'workspace-owner',randomUUID(),true).execute({ kind:'create_note',title:'取消后不能提交',document:textToDocument('内容') },controller.signal)).rejects.toMatchObject({ name:'AbortError' });
  } finally { spy.mockRestore(); }
  expect((await pool.query('SELECT id FROM notes WHERE title=$1',['取消后不能提交'])).rowCount).toBe(0);
});

it('does not truncate existing mobile clients at two hundred notes when pagination is omitted',async () => {
  const records=Array.from({ length:205 },(_,index) => ({ id:randomUUID(),title:`移动列表-${index}`,document:textToDocument('列表回归') }));
  await pool.query(`INSERT INTO notes(id,user_id,title,document) SELECT (item->>'id')::uuid,$1,item->>'title',item->'document' FROM jsonb_array_elements($2::jsonb) item`,['workspace-owner',JSON.stringify(records)]);
  const response=await app.inject({ url:'/api/notes?q=移动列表',headers });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toHaveLength(205);
});

it.each(['outside', 'root'] as const)('does not create folders at an %s target outside the selected directory scope', async target => {
  const selected = randomUUID(); const outside = randomUUID(); const requestId = randomUUID();
  await pool.query('INSERT INTO folders(id,user_id,name) VALUES($1,$3,$4),($2,$3,$5)', [selected, outside, 'workspace-owner', 'selected directory', 'unselected directory']);
  await bindTurnOptions(pool, 'workspace-owner', randomUUID(), requestId, 'create a scoped folder', { materialScope: 'selected', contextFolderIds: [selected], allowWorkspaceWrites: true });
  const name = `scope-denied-${requestId}`;
  await expect(workspaceCapability(pool, 'workspace-owner', requestId, true).execute({ kind: 'create_folder', name, ...(target === 'outside' ? { parentId: outside } : {}) }, new AbortController().signal)).rejects.toMatchObject({ code: 'MATERIAL_SCOPE_DENIED' });
  expect((await pool.query('SELECT id FROM folders WHERE user_id=$1 AND name=$2', ['workspace-owner', name])).rowCount).toBe(0);
});

it.each(['outside', 'root'] as const)('rejects a nested batch move to an %s destination before any mutation', async target => {
  const selected = randomUUID(); const outside = randomUUID(); const requestId = randomUUID();
  await pool.query('INSERT INTO folders(id,user_id,name) VALUES($1,$3,$4),($2,$3,$5)', [selected, outside, 'workspace-owner', 'batch selected', 'batch outside']);
  const note = (await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: `batch-${requestId}`, document: textToDocument('unchanged'), folderId: selected } })).json();
  const other = (await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: `other-${requestId}`, document: textToDocument('unchanged'), folderId: selected } })).json();
  await bindTurnOptions(pool, 'workspace-owner', randomUUID(), requestId, 'batch within scope', { materialScope: 'selected', contextFolderIds: [selected], allowWorkspaceWrites: true });
  await expect(workspaceCapability(pool, 'workspace-owner', requestId, true).execute({ kind: 'batch_notes', items: [
    { kind: 'rename_note', id: other.id, baseRevision: 1, title: 'must not be applied' },
    { kind: 'move_note', id: note.id, baseRevision: 1, folderId: target === 'outside' ? outside : null },
  ] }, new AbortController().signal)).rejects.toMatchObject({ code: 'MATERIAL_SCOPE_DENIED' });
  expect((await pool.query('SELECT title,revision FROM notes WHERE id=$1', [other.id])).rows[0]).toMatchObject({ title: `other-${requestId}`, revision: 1 });
  expect((await pool.query('SELECT title,revision,folder_id FROM notes WHERE id=$1', [note.id])).rows[0]).toMatchObject({ title: `batch-${requestId}`, revision: 1, folder_id: selected });
  expect((await pool.query('SELECT * FROM agent_workspace_receipts WHERE request_id=$1', [requestId])).rowCount).toBe(0);
});

it('allows a nested batch move within a selected descendant', async () => {
  const selected = randomUUID(); const child = randomUUID(); const requestId = randomUUID();
  await pool.query('INSERT INTO folders(id,user_id,name) VALUES($1,$2,$3)', [selected, 'workspace-owner', 'batch parent']);
  await pool.query('INSERT INTO folders(id,user_id,name,parent_id) VALUES($1,$2,$3,$4)', [child, 'workspace-owner', 'batch child', selected]);
  const note = (await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: `allowed-batch-${requestId}`, document: textToDocument('source'), folderId: selected } })).json();
  await bindTurnOptions(pool, 'workspace-owner', randomUUID(), requestId, 'batch within scope', { materialScope: 'selected', contextFolderIds: [selected], allowWorkspaceWrites: true });
  expect(await workspaceCapability(pool, 'workspace-owner', requestId, true).execute({ kind: 'batch_notes', items: [{ kind: 'move_note', id: note.id, baseRevision: 1, folderId: child }] }, new AbortController().signal)).toMatchObject({ outcome: 'succeeded' });
  expect((await pool.query('SELECT folder_id FROM notes WHERE id=$1', [note.id])).rows[0].folder_id).toBe(child);
});

it('allows scoped folder creation within a selected directory descendant', async () => {
  const selected = randomUUID(); const child = randomUUID(); const requestId = randomUUID();
  await pool.query('INSERT INTO folders(id,user_id,name) VALUES($1,$2,$3)', [selected, 'workspace-owner', 'selected parent']);
  await pool.query('INSERT INTO folders(id,user_id,name,parent_id) VALUES($1,$2,$3,$4)', [child, 'workspace-owner', 'selected descendant', selected]);
  await bindTurnOptions(pool, 'workspace-owner', randomUUID(), requestId, 'create within scope', { materialScope: 'selected', contextFolderIds: [selected], allowWorkspaceWrites: true });
  const result = await workspaceCapability(pool, 'workspace-owner', requestId, true).execute({ kind: 'create_folder', name: 'authorized new child', parentId: child }, new AbortController().signal);
  expect(result).toMatchObject({ outcome: 'succeeded', folder: { parentId: child } });
});

it('persists personal skills with revision conflicts and isolates import/export from execution permissions', async () => {
  const created = await app.inject({ method: 'POST', url: '/api/skills', headers, payload: { name: '资料比较', instructions: '比较各资料的结论，指出冲突并附来源。' } });
  expect(created.statusCode, created.body).toBe(201);
  const skill = created.json();
  expect(skill).toMatchObject({ name: '资料比较', revision: 1 });
  const updated = await app.inject({ method: 'PATCH', url: `/api/skills/${skill.id}`, headers, payload: { baseRevision: 1, instructions: '先列出处，再比较结论。' } });
  expect(updated.statusCode).toBe(200);
  const stale = await app.inject({ method: 'PATCH', url: `/api/skills/${skill.id}`, headers, payload: { baseRevision: 1, name: '覆盖旧版' } });
  expect(stale.statusCode).toBe(409);
  const exported = await app.inject({ url: `/api/skills/${skill.id}/export`, headers });
  expect(exported.statusCode).toBe(200);
  expect(exported.json()).toEqual({ format: 'ai-notes-skill', version: 1, name: '资料比较', instructions: '先列出处，再比较结论。' });
  expect(exported.body).not.toContain('allowWorkspaceWrites');
  expect((await app.inject({ method: 'POST', url: '/api/skills/import', headers, payload: exported.json() })).statusCode).toBe(201);
  expect((await app.inject({ method: 'DELETE', url: `/api/skills/${skill.id}`, headers, payload: { baseRevision: 2 } })).statusCode).toBe(204);
});

it('verifies schedule through owned scoped current sources and rejects stale replay',async()=>{
 const note=(await app.inject({method:'POST',url:'/api/notes',headers,payload:{title:'核验',document:textToDocument('2026-12-12\n10:30-11:00 A参观\n11:00-11:30 A散步')}})).json();
 const requestId=randomUUID(),signal=new AbortController().signal;
 const capability=workspaceCapability(pool,'workspace-owner',requestId);
 const operation={kind:'verify_schedule' as const,sources:[{kind:'note' as const,id:note.id,revision:1}],plan:[]};
 const discovery=await capability.execute(operation,signal) as {sourceActivities:{activityId:string;quote:string;offset:number;date:string;start:string;end:string;label:string}[]};
 expect(discovery.sourceActivities).toHaveLength(2);
 const complete={...operation,plan:discovery.sourceActivities.map(a=>({kind:'retained' as const,activityId:a.activityId,quote:a.quote,offset:a.offset,date:a.date,start:a.start,end:a.end,label:a.label}))};
 const green=await capability.execute(complete,signal) as ScheduleVerificationResult;
 expect(green).toMatchObject({status:'verified'});
 const conversationId=randomUUID(),messageId=randomUUID();
 await pool.query('INSERT INTO agent_conversations(id,user_id,title) VALUES($1,$2,$3)',[conversationId,'workspace-owner','核验回放']);
 await pool.query("INSERT INTO agent_messages(id,conversation_id,request_id,role,content,status,business_results) VALUES($1,$2,$3,'assistant',$4,'completed',$5)",[messageId,conversationId,requestId,renderScheduleVerification(green),JSON.stringify([{tool:'verify_schedule',query:{sources:complete.sources,plan:complete.plan},data:green},{tool:'schedule_verification',query:{},data:green}])]);
 const store=new ConversationStore(pool);
 expect((await store.detail('workspace-owner',conversationId)).messages[0].verification?.status).toBe('verified');
 await pool.query('UPDATE notes SET revision=2 WHERE id=$1',[note.id]);
 const stale=(await store.detail('workspace-owner',conversationId)).messages[0];
 expect(stale.verification?.status).toBe('unverified');expect(stale.content).toContain('未验证');
 expect((await store.archive('workspace-owner',conversationId)).items[0].verification?.status).toBe('unverified');
 expect(await capability.execute(complete,signal)).toMatchObject({status:'unverified',issues:expect.arrayContaining(['REVISION_CONFLICT'])});
 await pool.query('UPDATE notes SET deleted_at=now() WHERE id=$1',[note.id]);
 expect(await capability.execute(complete,signal)).toMatchObject({status:'unverified',issues:expect.arrayContaining(['SOURCE_UNAVAILABLE'])});
 await pool.query('UPDATE notes SET deleted_at=NULL,revision=1 WHERE id=$1',[note.id]);
 const scoped=randomUUID(); await pool.query('INSERT INTO agent_turn_options(user_id,request_id,conversation_id,content,options) VALUES($1,$2,$3,$4,$5)',['workspace-owner',scoped,randomUUID(),'只核对所选资料',JSON.stringify({materialScope:'selected',contextNoteIds:[]})]);
 expect(await workspaceCapability(pool,'workspace-owner',scoped).execute(operation,signal)).toMatchObject({status:'unverified',issues:expect.arrayContaining(['SOURCE_UNAVAILABLE'])});
});
