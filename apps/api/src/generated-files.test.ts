import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { migrateNotes } from './store.ts';
import { migrateLibrary } from './library.ts';
import { migrateGeneratedFiles, previewGeneratedFiles, saveGeneratedFiles } from './generated-files.ts';
import { AgentRunStore, migrateAgentRuns } from './agent-runs.ts';
import { migrateWorkspace } from './workspace-service.ts';
import { createApp } from './app.ts';

let directory: string;
let database: PGlite;
let pool: Pool;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-generated-'));
  await mkdir(join(directory, 'library'));
  database = new PGlite(); await database.waitReady;
  pool = new Pool({ ...createPgConfig(database), max: 1, idleTimeoutMillis: 0 });
  await migrateNotes(pool); await migrateWorkspace(pool); await migrateLibrary(pool); await migrateGeneratedFiles(pool); await migrateAgentRuns(pool);
}, 60_000);
afterAll(async () => { await pool?.end(); await database?.close(); if (directory) await rm(directory, { recursive: true, force: true }); });

it('does not consume preview identity or quota for pure calculations before later output',async()=>{
  const request=randomUUID();expect(await previewGeneratedFiles(pool,'pure-compute',request,[])).toEqual([]);
  expect((await pool.query('SELECT * FROM library_generated_previews WHERE user_id=$1',['pure-compute'])).rowCount).toBe(0);
  const generated=await previewGeneratedFiles(pool,'pure-compute',request,[{name:'later.html',mime:'text/html',text:'<h1>later</h1>'}]);expect(generated).toMatchObject([{previewId:request,index:0,name:'later.html'}]);
});

it('keeps complete unsaved previews private, immutable, bounded and independently downloadable',async()=>{
  const user='preview-user';const request=randomUUID();const text='<h1>complete</h1>'+ 'x'.repeat(5000)+'END';const outputs=[{name:'complete.html',mime:'text/html',text}];
  const items=await previewGeneratedFiles(pool,user,request,outputs);expect(items[0]).toMatchObject({previewId:request,index:0,truncated:true,text:text.slice(0,1000)});
  expect(await previewGeneratedFiles(pool,user,request,outputs)).toEqual(items);
  await expect(previewGeneratedFiles(pool,user,request,[{...outputs[0],text:'different'}])).rejects.toMatchObject({code:'GENERATED_CONFLICT'});
  const app=await createApp({pool,dataDir:directory,localIdentity:{id:user,name:'Preview',email:'preview@fixture.invalid'}});
  const other=await createApp({pool,dataDir:directory,localIdentity:{id:'other-preview',name:'Other',email:'otherpreview@fixture.invalid'}});
  const read=(instance:typeof app,url:string)=>instance.inject({url,headers:{origin:'app://notes'}});
  try{
    const path=`/api/library/generated-previews/${request}/0`;const response=await read(app,path);expect(response.statusCode,response.body).toBe(200);expect(response.json()).toMatchObject({text,truncated:false,previewId:request,index:0});
    const download=await read(app,`${path}/content`);expect(download.statusCode).toBe(200);expect(download.rawPayload.toString()).toBe(text);expect(download.headers['content-type']).toContain('application/octet-stream');
    expect((await read(other,path)).statusCode).toBe(404);expect((await read(app,`/api/library/generated-previews/${request}/1`)).statusCode).toBe(404);
    for(const index of ['-1','5','999','bad'])expect((await read(app,`/api/library/generated-previews/${request}/${index}`)).statusCode).toBe(400);
    expect((await pool.query('SELECT * FROM library_files WHERE user_id=$1',[user])).rowCount).toBe(0);
    await pool.query("UPDATE library_generated_previews SET expires_at=now()-interval '1 second' WHERE user_id=$1 AND request_id=$2",[user,request]);expect((await read(app,path)).statusCode).toBe(404);
  }finally{await app.close();await other.close();}
  await expect(previewGeneratedFiles(pool,user,randomUUID(),[{name:'big.html',mime:'text/html',text:'x'.repeat(1024*1024)}])).rejects.toMatchObject({code:'SCRIPT_OUTPUT_LIMIT'});
  await pool.query("INSERT INTO library_generated_previews(user_id,request_id,fingerprint,files) SELECT 'quota-user',md5(n::text)::uuid,'seed','[]'::jsonb FROM generate_series(1,100) n");
  await expect(previewGeneratedFiles(pool,'quota-user',randomUUID(),outputs)).rejects.toMatchObject({code:'GENERATED_PREVIEW_LIMIT'});
});

it('enforces selected turn destinations and explicit parent access when saving generated files',async()=>{
  const allowed=randomUUID(),child=randomUUID(),outside=randomUUID();
  for(const [id,name,parent] of [[allowed,'allowed',null],[child,'child',allowed],[outside,'outside',null]])await pool.query('INSERT INTO folders(id,user_id,name,parent_id) VALUES($1,$2,$3,$4)',[id,'scope-user',name,parent]);
  const parent=(await saveGeneratedFiles(pool,directory,'scope-user',randomUUID(),[{name:'parent.txt',mime:'text/plain',text:'parent',folderId:outside}]))[0];
  const requestId=randomUUID();await pool.query('INSERT INTO agent_turn_options(user_id,request_id,conversation_id,content,options) VALUES($1,$2,$3,$4,$5)',['scope-user',requestId,randomUUID(),'selected',JSON.stringify({materialScope:'selected',contextFolderIds:[allowed],contextFileIds:[]})]);
  const before=await readdir(join(directory,'library'));
  await expect(saveGeneratedFiles(pool,directory,'scope-user',requestId,[{name:'forbidden.txt',mime:'text/plain',text:'must not persist',folderId:outside}])).rejects.toMatchObject({code:'MATERIAL_SCOPE_DENIED',status:403});
  await expect(saveGeneratedFiles(pool,directory,'scope-user',requestId,[{name:'root.txt',mime:'text/plain',text:'must not persist'}])).rejects.toMatchObject({code:'MATERIAL_SCOPE_DENIED',status:403});
  await expect(saveGeneratedFiles(pool,directory,'scope-user',requestId,[{name:'parent-bypass.txt',mime:'text/plain',text:'must not persist',folderId:allowed}],undefined,undefined,{parentFileId:parent.id})).rejects.toMatchObject({code:'MATERIAL_SCOPE_DENIED',status:403});
  expect(await readdir(join(directory,'library'))).toEqual(before);
  const permitted=await saveGeneratedFiles(pool,directory,'scope-user',requestId,[{name:'child.txt',mime:'text/plain',text:'allowed descendant',folderId:child}]);expect(permitted[0].folderId).toBe(child);
  const explicitRequest=randomUUID();await pool.query('INSERT INTO agent_turn_options(user_id,request_id,conversation_id,content,options) VALUES($1,$2,$3,$4,$5)',['scope-user',explicitRequest,randomUUID(),'selected parent',JSON.stringify({materialScope:'selected',contextFolderIds:[allowed],contextFileIds:[parent.id]})]);
  expect((await saveGeneratedFiles(pool,directory,'scope-user',explicitRequest,[{name:'explicit-parent.txt',mime:'text/plain',text:'allowed',folderId:allowed}],undefined,undefined,{parentFileId:parent.id}))[0].provenance?.parentFileId).toBe(parent.id);
});

it('exposes the initial generated file version and its exact original before restarting the service',async()=>{
  const app=await createApp({pool,dataDir:directory,localIdentity:{id:'version-user',name:'Version User',email:'version@fixture.invalid'}});
  try{
    const file=(await saveGeneratedFiles(pool,directory,'version-user',randomUUID(),[{name:'initial.txt',mime:'text/plain',text:'初始生成版本'}]))[0];
    const source=await app.inject({url:`/api/workspace/sources/file/${file.id}?revision=1`,headers:{origin:'app://notes'}});
    expect(source.statusCode,source.body).toBe(200);expect(source.json().text).toBe('初始生成版本');
    const original=await app.inject({url:`/api/library/files/${file.id}/versions/1/content`,headers:{origin:'app://notes'}});expect(original.statusCode,original.body).toBe(200);expect(original.rawPayload.toString()).toBe('初始生成版本');
  }finally{await app.close();}
});

it('keeps actual read source revisions durably and includes them on later generated saves', async()=>{
  const module=await import('./generated-files.ts');
  expect(typeof (module as unknown as {recordGeneratedSource?:unknown}).recordGeneratedSource).toBe('function');
  const source=randomUUID();const requestId=randomUUID();await pool.query('INSERT INTO notes(id,user_id,title,document) VALUES($1,$2,$3,$4)',[source,'alice','read source',JSON.stringify({type:'doc',content:[]})]);
  await module.recordGeneratedSource(pool,'alice',requestId,{kind:'note',id:source,revision:1});await module.recordGeneratedSource(pool,'alice',requestId,{kind:'note',id:source,revision:1});
  expect(await module.listGeneratedSources(pool,'alice',requestId)).toEqual([{kind:'note',id:source,revision:1}]);
  const files=await saveGeneratedFiles(pool,directory,'alice',requestId,[{name:'actual-read.txt',mime:'text/plain',text:'derived'}]);
  expect(files[0].provenance?.sources).toEqual([{kind:'note',id:source,revision:1}]);
  expect(await module.listGeneratedSources(pool,'bob',requestId)).toEqual([]);
});

it('persists reverse provenance with exact input revisions and refuses foreign sources', async () => {
  const source=randomUUID();
  await pool.query('INSERT INTO notes(id,user_id,title,document) VALUES($1,$2,$3,$4)',[source,'alice','origin',JSON.stringify({type:'doc',content:[]})]);
  const requestId=randomUUID();
  const result=await saveGeneratedFiles(pool,directory,'alice',requestId,[{name:'lineage.txt',mime:'text/plain',text:'derived'}],undefined,undefined,{sources:[{kind:'note',id:source,revision:1}]});
  expect((result[0] as unknown as {provenance?:unknown}).provenance).toMatchObject({requestId,sources:[{kind:'note',id:source,revision:1}]});
  expect((await pool.query('SELECT provenance FROM library_file_provenance WHERE file_id=$1',[result[0].id])).rows[0]?.provenance).toMatchObject({requestId,sources:[{kind:'note',id:source,revision:1}]});
  await expect(saveGeneratedFiles(pool,directory,'bob',randomUUID(),[{name:'foreign-lineage.txt',mime:'text/plain',text:'derived'}],undefined,undefined,{sources:[{kind:'note',id:source,revision:1}]})).rejects.toMatchObject({code:'NOT_FOUND'});
});

it('saves generated originals as searchable library files and returns their sources', async () => {
  const result = await saveGeneratedFiles(pool, directory, 'alice', randomUUID(), [{ name: 'report.md', mime: 'text/markdown', text: '# 研究成果' }]);
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({ name: 'report.md', mime: 'text/markdown', text: '# 研究成果', extraction: 'ready', revision: 1, folderId: null });
  const row = (await pool.query('SELECT * FROM library_files WHERE id=$1', [result[0].id])).rows[0];
  expect(row.user_id).toBe('alice');
  expect(await readFile(join(directory, 'library', String(row.object_key)), 'utf8')).toBe('# 研究成果');
});

it('replays the same request once and rejects different content under the same id', async () => {
  const id = randomUUID();
  const files = [{ name: 'repeat.csv', mime: 'text/csv', text: 'a,b\n1,2' }];
  const [first, second] = await Promise.all([saveGeneratedFiles(pool, directory, 'alice', id, files), saveGeneratedFiles(pool, directory, 'alice', id, files)]);
  expect(second).toEqual(first);
  expect((await pool.query("SELECT count(*)::int AS count FROM library_files WHERE name='repeat.csv'")).rows[0].count).toBe(1);
  await expect(saveGeneratedFiles(pool, directory, 'alice', id, [{ ...files[0], text: 'different' }])).rejects.toMatchObject({ code: 'GENERATED_CONFLICT', status: 409 });
  expect((await saveGeneratedFiles(pool, directory, 'bob', id, files))[0].id).not.toBe(first[0].id);
});

it('validates every owned destination before writing any file in a batch', async () => {
  const folder = randomUUID();
  await pool.query('INSERT INTO folders(id,user_id,name) VALUES($1,$2,$3)', [folder, 'bob', 'private']);
  const before = await readdir(join(directory, 'library'));
  await expect(saveGeneratedFiles(pool, directory, 'alice', randomUUID(), [{ name: 'first.txt', mime: 'text/plain', text: 'first' }, { name: 'foreign.txt', mime: 'text/plain', text: 'second', folderId: folder }])).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(await readdir(join(directory, 'library'))).toEqual(before);
  const own = (await saveGeneratedFiles(pool, directory, 'bob', randomUUID(), [{ name: 'owned.txt', mime: 'text/plain', text: 'yes', folderId: folder }]))[0];
  expect(own.folderId).toBe(folder);
});

it('rejects path traversal, executable formats and oversized output before persisting', async () => {
  for (const output of [
    { name: '../escape.txt', mime: 'text/plain', text: 'x' },
    { name: 'unsafe.js', mime: 'application/javascript', text: 'alert(1)' },
    { name: 'mismatch.txt', mime: 'text/html', text: '<script />' },
    { name: 'huge.txt', mime: 'text/plain', text: 'x'.repeat(1024 * 1024 + 1) },
  ]) await expect(saveGeneratedFiles(pool, directory, 'alice', randomUUID(), [output])).rejects.toBeDefined();
  await expect(saveGeneratedFiles(pool, directory, 'alice', randomUUID(), Array.from({ length: 6 }, (_, index) => ({ name: `${index}.txt`, mime: 'text/plain', text: 'x' })))).rejects.toBeDefined();
});

it('fences saves after another instance cancels the run without aborting the local signal', async () => {
  const runs = new AgentRunStore(pool);
  const requestId = randomUUID();
  const { run, token } = await runs.begin('alice', randomUUID(), requestId);
  const signal = new AbortController().signal;
  await runs.fence('alice', run.id, token);
  await runs.cancel('alice', run.id);
  const before = await readdir(join(directory, 'library'));
  await expect(saveGeneratedFiles(pool, directory, 'alice', requestId, [{ name: 'fenced.txt', mime: 'text/plain', text: 'must not persist' }], signal, { id: run.id, token })).rejects.toMatchObject({ code: 'RUN_LEASE_LOST' });
  expect(signal.aborted).toBe(false);
  expect(await readdir(join(directory, 'library'))).toEqual(before);
  expect((await pool.query('SELECT * FROM library_generated_receipts WHERE user_id=$1 AND request_id=$2', ['alice', requestId])).rowCount).toBe(0);
  expect((await pool.query("SELECT id FROM library_files WHERE name='fenced.txt'")).rowCount).toBe(0);
});

it('rejects already-cancelled saves without creating a receipt or original', async () => {
  const controller = new AbortController(); controller.abort();
  const id = randomUUID();
  const before = await readdir(join(directory, 'library'));
  await expect(saveGeneratedFiles(pool, directory, 'alice', id, [{ name: 'cancelled.txt', mime: 'text/plain', text: 'cancelled' }], controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(await readdir(join(directory, 'library'))).toEqual(before);
  expect((await pool.query('SELECT * FROM library_generated_receipts WHERE user_id=$1 AND request_id=$2', ['alice', id])).rowCount).toBe(0);
});

it('rolls back real database rows and originals when cancelled after the final receipt write', async () => {
  const controller = new AbortController();
  const id = randomUUID();
  const before = await readdir(join(directory, 'library'));
  const client = await pool.connect();
  const original = client.query.bind(client);
  let originalsBeforeCancel = 0;
  const spy = vi.spyOn(client, 'query').mockImplementation((...args: unknown[]) => {
    const result = (original as (...values: unknown[]) => Promise<unknown>)(...args);
    return String(args[0]).startsWith('UPDATE library_generated_receipts SET files=') ? result.then(async value => {
      originalsBeforeCancel = (await readdir(join(directory, 'library'))).length - before.length;
      controller.abort(); return value;
    }) : result;
  });
  const executor = { connect: async () => client } as unknown as Pool;
  const files = Array.from({ length: 3 }, (_, index) => ({ name: `cancel-${index}.txt`, mime: 'text/plain', text: '取消前写入真实文件' }));
  try { await expect(saveGeneratedFiles(executor, directory, 'alice', id, files, controller.signal)).rejects.toMatchObject({ name: 'AbortError' }); }
  finally { spy.mockRestore(); }
  expect(originalsBeforeCancel).toBe(3);
  expect(await readdir(join(directory, 'library'))).toEqual(before);
  expect((await pool.query('SELECT * FROM library_generated_receipts WHERE user_id=$1 AND request_id=$2', ['alice', id])).rowCount).toBe(0);
  expect((await pool.query("SELECT id FROM library_files WHERE name LIKE 'cancel-%.txt'")).rowCount).toBe(0);
});

it('cancels at the shared transaction boundary after the action promise has resolved', async () => {
  const controller = new AbortController();
  const id = randomUUID();
  const before = await readdir(join(directory, 'library'));
  const client = await pool.connect();
  const original = client.query.bind(client);
  let commitIssued = false;
  let abortedAtCommit = false;
  const spy = vi.spyOn(client, 'query').mockImplementation((...args: unknown[]) => {
    const sql = String(args[0]);
    if (sql === 'COMMIT') { commitIssued = true; abortedAtCommit = controller.signal.aborted; }
    const result = (original as (...values: unknown[]) => Promise<unknown>)(...args);
    return sql.startsWith('UPDATE library_generated_receipts SET files=') ? result.then(value => {
      queueMicrotask(() => queueMicrotask(() => controller.abort()));
      return value;
    }) : result;
  });
  const executor = { connect: async () => client } as unknown as Pool;
  try {
    await expect(saveGeneratedFiles(executor, directory, 'alice', id, [{ name: 'microtask.txt', mime: 'text/plain', text: 'must roll back' }], controller.signal).then(() => ({ committed: true, abortedAtCommit }))).rejects.toMatchObject({ name: 'AbortError' });
  } finally { spy.mockRestore(); }
  expect(controller.signal.aborted).toBe(true);
  expect(commitIssued).toBe(false);
  expect(await readdir(join(directory, 'library'))).toEqual(before);
  expect((await pool.query('SELECT id FROM library_files WHERE name=$1', ['microtask.txt'])).rowCount).toBe(0);
  expect((await pool.query('SELECT * FROM library_generated_receipts WHERE user_id=$1 AND request_id=$2', ['alice', id])).rowCount).toBe(0);
});

it('cleans up original bytes and the receipt if a database insert fails midway', async () => {
  const before = await readdir(join(directory, 'library'));
  const id = randomUUID();
  await pool.query("CREATE FUNCTION fail_generated_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.name='fail.txt' THEN RAISE EXCEPTION 'synthetic write failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_generated_insert BEFORE INSERT ON library_files FOR EACH ROW EXECUTE FUNCTION fail_generated_insert()");
  try {
    await expect(saveGeneratedFiles(pool, directory, 'alice', id, [{ name: 'rollback.txt', mime: 'text/plain', text: 'first' }, { name: 'fail.txt', mime: 'text/plain', text: 'second' }])).rejects.toThrow();
    expect(await readdir(join(directory, 'library'))).toEqual(before);
    expect((await pool.query('SELECT * FROM library_generated_receipts WHERE user_id=$1 AND request_id=$2', ['alice', id])).rowCount).toBe(0);
  } finally { await pool.query('DROP TRIGGER fail_generated_insert ON library_files; DROP FUNCTION fail_generated_insert()'); }
});
