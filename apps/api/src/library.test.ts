import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { crc32 } from 'node:zlib';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import * as documentExtraction from './document-extraction.ts';
import { createLibraryProcessing } from './library-processing.ts';
import { createApp } from './app.ts';
import type { Note } from '../../../packages/core/src/index.ts';

it('persists original favorites with ownership, revision, trash and restore protections',async()=>{
  const file=await upload('favorite-original.txt','original');
  const patch=(application:typeof alice,baseRevision:number,starred:boolean)=>application.inject({method:'PATCH',url:`/api/library/files/${file.id}`,headers,payload:{baseRevision,starred}});
  expect((await patch(bob,1,true)).statusCode).toBe(404);
  const favorite=await patch(alice,1,true);expect(favorite.statusCode,favorite.body).toBe(200);expect(favorite.json()).toMatchObject({starred:true,revision:2});
  expect((await patch(alice,1,false)).statusCode).toBe(409);
  expect((await alice.inject({url:`/api/library/files/${file.id}`,headers})).json().starred).toBe(true);
  const backup=(await alice.inject({url:'/api/library/backup',headers})).json();expect(backup.files.find((entry:{id:string})=>entry.id===file.id).starred).toBe(true);
  const restoredBackup=await alice.inject({method:'POST',url:'/api/library/restore',headers,payload:backup});expect(restoredBackup.statusCode,restoredBackup.body).toBe(201);
  const restoredList=await alice.inject({url:`/api/library/files?folderId=${restoredBackup.json().folderId}`,headers});expect(restoredList.json().items.find((entry:{name:string})=>entry.name===file.name).starred).toBe(true);
  const trashed=await alice.inject({method:'DELETE',url:`/api/library/files/${file.id}`,headers,payload:{baseRevision:2}});expect(trashed.statusCode).toBe(200);
  expect((await patch(alice,3,false)).statusCode).toBe(409);
  const restored=await alice.inject({method:'POST',url:`/api/library/files/${file.id}/restore`,headers,payload:{baseRevision:3}});expect(restored.json()).toMatchObject({starred:true,revision:4});
  expect((await patch(alice,4,false)).json()).toMatchObject({starred:false,revision:5});
});

const headers = { origin: 'app://notes' };
let directory: string;
let database: PGlite;
let pool: Pool;
let alice: Awaited<ReturnType<typeof createApp>>;
let bob: Awaited<ReturnType<typeof createApp>>;

const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
function documentFixture(text: string) {
  const entries = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="root" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
  };
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of Object.entries(entries)) {
    const name = Buffer.from(path); const content = Buffer.from(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc32(content), 14); local.writeUInt32LE(content.length, 18); local.writeUInt32LE(content.length, 22); local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50); entry.writeUInt16LE(20, 4); local.copy(entry, 6, 4, 28); entry.writeUInt32LE(offset, 42);
    parts.push(local, name, content); central.push(entry, name); offset += local.length + name.length + content.length;
  }
  const directory = Buffer.concat(central); const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}
function documentBundle(bytes: Buffer, name: string) {
  return { format: 'ai-notes-library', version: 1, createdAt: new Date().toISOString(), folders: [], notes: [], assets: [], files: [{ id: randomUUID(), name, mime: docxMime, folderId: null, deletedAt: null, base64: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex') }] };
}

type FileRecord = { id: string; name: string; mime: string; size: number; folderId: string | null; revision: number; text: string | null; extraction: 'ready' | 'unavailable'; deletedAt: string | null };
function multipart(name: string, text: string | Buffer, mime = 'text/plain') {
  const boundary = `library-${randomUUID()}`;
  return { headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`), Buffer.isBuffer(text) ? text : Buffer.from(text), Buffer.from(`\r\n--${boundary}--\r\n`)]) };
}
async function upload(name = '资料.md', text = '# 标题\n保留原文', mime = 'text/markdown') {
  const response = await alice.inject({ method: 'POST', url: '/api/library/files', ...multipart(name, text, mime) });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<FileRecord>();
}
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-library-'));
  database = new PGlite();
  await database.waitReady;
  pool = new Pool({ ...createPgConfig(database), max: 1, idleTimeoutMillis: 0 });
  alice = await createApp({ pool, dataDir: directory, localIdentity: { id: 'library-alice', name: 'Alice', email: 'alice@device.invalid' } });
  bob = await createApp({ pool, dataDir: directory, localIdentity: { id: 'library-bob', name: 'Bob', email: 'bob@device.invalid' } });
}, 60_000);
afterAll(async () => { await alice?.close(); await bob?.close(); await pool?.end(); await database?.close(); if (directory) await rm(directory, { recursive: true, force: true }); });

it('does not let historical failed upload retries exceed two active claims but permits completed replay',async()=>{
  const processing=createLibraryProcessing({pool,directory:join(directory,'library'),requireUser:async()=> 'upload-cap',extract:async()=>({text:null,extraction:'unavailable'})});
  const first=randomUUID(),second=randomUUID(),failed=randomUUID(),completed=randomUUID();
  await processing.begin('upload-cap',first);await processing.begin('upload-cap',second);
  await pool.query("INSERT INTO library_uploads(user_id,request_id,status) VALUES($1,$2,'failed'),($1,$3,'completed')",['upload-cap',failed,completed]);
  await expect(processing.begin('upload-cap',failed)).rejects.toMatchObject({code:'UPLOAD_BUSY',status:429});
  expect((await processing.begin('upload-cap',completed)).token).toBeUndefined();
});

it('exports actual DOCX and PDF files with Chinese source text and revision checks', async () => {
  const file=await upload('export.txt','中文成果\n旅行预算');
  for(const format of ['docx','pdf']) {
    const response=await alice.inject({url:`/api/library/files/${file.id}/export?format=${format}&revision=1`,headers});
    expect(response.statusCode,response.body).toBe(200);
    expect(response.headers['content-disposition']).toContain(`.${format}`);
    const parsed=await documentExtraction.extractDocument(response.rawPayload,`export.${format}`,format==='pdf'?'application/pdf':docxMime);
    expect(parsed.extraction).toBe('ready');
    expect(parsed.text).toContain('中文成果');
  }
  expect((await alice.inject({url:`/api/library/files/${file.id}/export?format=pdf&revision=2`,headers})).statusCode).toBe(409);
});

it('replays an ordinary upload by request identity and exposes its persisted outcome', async () => {
  const requestId = randomUUID();
  const first = await alice.inject({ method: 'POST', url: `/api/library/files?requestId=${requestId}`, ...multipart('idempotent.txt', 'same bytes') });
  const replay = await alice.inject({ method: 'POST', url: `/api/library/files?requestId=${requestId}`, ...multipart('idempotent.txt', 'same bytes') });
  expect(replay.statusCode, replay.body).toBe(201);
  expect(replay.json().id).toBe(first.json().id);
  const state = await alice.inject({ url: `/api/library/uploads/${requestId}`, headers });
  expect(state.statusCode, state.body).toBe(200);
  expect(state.json()).toMatchObject({ status: 'completed', fileId: first.json().id });
  const conflict = await alice.inject({ method: 'POST', url: `/api/library/files?requestId=${requestId}`, ...multipart('idempotent.txt', 'different bytes') });
  expect(conflict.statusCode, conflict.body).toBe(409);
});

it('invalidates indexed file chunks after re-extracting the same original revision',async()=>{
  const file=await upload('indexed-retry.txt','source text');
  await pool.query("INSERT INTO semantic_sources(user_id,kind,source_id,model,revision,indexed_through,chunk_count,complete) VALUES($1,'file',$2,'test-model',1,11,1,true)",['library-alice',file.id]);
  await pool.query("INSERT INTO semantic_chunks(user_id,kind,source_id,model,revision,chunk_index,text,source_offset,embedding) VALUES($1,'file',$2,'test-model',1,0,'stale extraction',0,ARRAY[1.0])",['library-alice',file.id]);
  const response=await alice.inject({method:'POST',url:`/api/library/files/${file.id}/extraction`,headers,payload:{baseRevision:1}});expect(response.statusCode).toBe(200);
  expect((await pool.query('SELECT * FROM semantic_sources WHERE source_id=$1',[file.id])).rowCount).toBe(0);
  expect((await pool.query('SELECT * FROM semantic_chunks WHERE source_id=$1',[file.id])).rowCount).toBe(0);
});

it('keeps cited extraction revisions immutable while publishing changed and first successful parses', async () => {
  for (const initial of ['ready', 'unavailable'] as const) {
    const file = await upload(`revision-${initial}.txt`, 'immutable original bytes');
    if (initial === 'unavailable') {
      await pool.query("UPDATE library_files SET text=NULL,extraction='unavailable' WHERE id=$1", [file.id]);
      await pool.query("UPDATE library_file_versions SET text=NULL,extraction='unavailable' WHERE file_id=$1", [file.id]);
    }
    const before = (await pool.query('SELECT revision,text,extraction FROM library_file_versions WHERE file_id=$1 AND revision=1', [file.id])).rows[0];
    const processing = createLibraryProcessing({ pool, directory: join(directory, 'library'), requireUser: async () => 'library-alice', extract: async () => ({ text: 'new parsed excerpt', extraction: 'ready' }) });
    expect(await processing.reextract('library-alice', file.id, 1)).toMatchObject({ status: 'completed', revision: 2 });
    expect((await pool.query('SELECT revision,text,extraction FROM library_file_versions WHERE file_id=$1 AND revision=1', [file.id])).rows[0]).toEqual(before);
    expect((await pool.query('SELECT revision,text,extraction FROM library_file_versions WHERE file_id=$1 AND revision=2', [file.id])).rows[0]).toMatchObject({ revision: 2, text: 'new parsed excerpt', extraction: 'ready' });
    const citation = await alice.inject({ url: `/api/workspace/sources/file/${file.id}?revision=1`, headers });
    if (initial === 'ready') expect(citation.json()).toMatchObject({ source: { revision: 1 }, text: 'immutable original bytes' });
    else expect(citation.statusCode).toBe(409);
    expect((await alice.inject({ url: `/api/library/files/${file.id}/content`, headers })).body).toBe('immutable original bytes');
    await expect(processing.reextract('library-alice', file.id, 1)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    expect(await processing.reextract('library-alice', file.id, 2)).toMatchObject({ revision: 2 });
  }
});

it('keeps a readable extraction and its citation on failed retries and concurrent edits', async () => {
  const file = await upload('safe-retry.txt', 'readable original');
  const failing = createLibraryProcessing({ pool, directory: join(directory, 'library'), requireUser: async () => 'library-alice', extract: async () => { throw new Error('synthetic parser failure'); } });
  expect(await failing.reextract('library-alice', file.id, 1)).toMatchObject({ status: 'failed', revision: 1 });
  expect((await pool.query('SELECT revision,text,extraction FROM library_files WHERE id=$1', [file.id])).rows[0]).toMatchObject({ revision: 1, text: 'readable original', extraction: 'ready' });
  expect((await alice.inject({ url: `/api/workspace/sources/file/${file.id}?revision=1`, headers })).json()).toMatchObject({ text: 'readable original' });
  const concurrent = createLibraryProcessing({ pool, directory: join(directory, 'library'), requireUser: async () => 'library-alice', extract: async () => {
    await pool.query('UPDATE library_files SET revision=revision+1,text=$2 WHERE id=$1', [file.id, 'concurrent new content']);
    return { text: 'stale parsed content', extraction: 'ready' };
  } });
  await expect(concurrent.reextract('library-alice', file.id, 1)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
  expect((await pool.query('SELECT text FROM library_files WHERE id=$1', [file.id])).rows[0].text).toBe('concurrent new content');
  await expect(failing.reextract('library-bob', file.id, 2)).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

it('retries extraction on the stored original and keeps an explicit safe failure reason', async () => {
  const file = await upload('unsupported.bin', 'original bytes', 'application/octet-stream');
  const retry = await alice.inject({ method: 'POST', url: `/api/library/files/${file.id}/extraction`, headers, payload: { baseRevision: file.revision } });
  expect(retry.statusCode, retry.body).toBe(200);
  expect(retry.json()).toMatchObject({ status: 'failed' });
  expect(retry.json().reason).toBeTruthy();
  expect((await alice.inject({ url: `/api/library/files/${file.id}/content`, headers })).body).toBe('original bytes');
});

it('assembles resumable uploads once and verifies part and whole checksums', async () => {
  const bytes = Buffer.from('resumed original'); const sha256 = createHash('sha256').update(bytes).digest('hex');
  const requestId = randomUUID();
  const started = await alice.inject({ method: 'POST', url: '/api/library/upload-sessions', headers, payload: { requestId, name: 'resumed.txt', mime: 'text/plain', size: bytes.length, sha256 } });
  expect(started.statusCode, started.body).toBe(201);
  const session = started.json();
  const part = { base64: bytes.toString('base64'), sha256 };
  const put = await alice.inject({ method: 'PUT', url: `/api/library/upload-sessions/${session.id}/parts/0`, headers, payload: part });
  expect(put.statusCode, put.body).toBe(200);
  expect((await alice.inject({ url: `/api/library/upload-sessions/${session.id}`, headers })).json().receivedBytes).toBe(bytes.length);
  const complete = await alice.inject({ method: 'POST', url: `/api/library/upload-sessions/${session.id}/complete`, headers });
  expect(complete.statusCode, complete.body).toBe(201);
  const again = await alice.inject({ method: 'POST', url: `/api/library/upload-sessions/${session.id}/complete`, headers });
  expect(again.json().id).toBe(complete.json().id);
  expect((await alice.inject({ url: `/api/library/files/${complete.json().id}/content`, headers })).rawPayload).toEqual(bytes);
});

it('moves mixed materials with per-item name conflict and ownership results', async () => {
  const folder = randomUUID();
  await pool.query('INSERT INTO folders(id,user_id,name) VALUES($1,$2,$3)', [folder, 'library-alice', 'mixed']);
  const file = await upload('mixed.txt', 'original');
  const note = await alice.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: 'mixed-note', document: { type: 'doc', content: [] } } });
  expect(note.statusCode, note.body).toBe(201);
  const batch = await alice.inject({ method: 'POST', url: '/api/materials/batch', headers, payload: { action: 'move', folderId: folder, items: [{ kind: 'file', id: file.id, baseRevision: 1 }, { kind: 'note', id: note.json().id, baseRevision: 1 }, { kind: 'file', id: randomUUID(), baseRevision: 1 }] } });
  expect(batch.statusCode, batch.body).toBe(200);
  expect(batch.json().items.map((item: { status: string }) => item.status)).toEqual(['succeeded', 'succeeded', 'failed']);
  const duplicate = await upload('mixed.txt', 'second');
  const conflict = await alice.inject({ method: 'PATCH', url: `/api/library/files/${duplicate.id}`, headers, payload: { baseRevision: 1, folderId: folder } });
  expect(conflict.statusCode, conflict.body).toBe(409);
  expect(conflict.json().code).toBe('NAME_CONFLICT');
});

it('resumes multiple parts after a missing-part completion and never replaces an accepted part', async()=>{
  const bytes=Buffer.concat([Buffer.alloc(1024*1024,65),Buffer.from('tail')]);const sha256=createHash('sha256').update(bytes).digest('hex');
  const started=await alice.inject({method:'POST',url:'/api/library/upload-sessions',headers,payload:{requestId:randomUUID(),name:'multiple.txt',mime:'text/plain',size:bytes.length,sha256}});expect(started.statusCode).toBe(201);const{id}=started.json();
  const chunk=bytes.subarray(0,1024*1024);const part={base64:chunk.toString('base64'),sha256:createHash('sha256').update(chunk).digest('hex')};
  expect((await alice.inject({method:'PUT',url:`/api/library/upload-sessions/${id}/parts/0`,headers,payload:part})).statusCode).toBe(200);
  expect((await alice.inject({method:'POST',url:`/api/library/upload-sessions/${id}/complete`,headers})).statusCode).toBe(409);
  expect((await alice.inject({method:'PUT',url:`/api/library/upload-sessions/${id}/parts/0`,headers,payload:part})).statusCode).toBe(200);
  const changed=Buffer.alloc(1024*1024,66);expect((await alice.inject({method:'PUT',url:`/api/library/upload-sessions/${id}/parts/0`,headers,payload:{base64:changed.toString('base64'),sha256:createHash('sha256').update(changed).digest('hex')}})).statusCode).toBe(409);
  const tail=bytes.subarray(1024*1024);expect((await alice.inject({method:'PUT',url:`/api/library/upload-sessions/${id}/parts/1`,headers,payload:{base64:tail.toString('base64'),sha256:createHash('sha256').update(tail).digest('hex')}})).statusCode).toBe(200);
  const result=await alice.inject({method:'POST',url:`/api/library/upload-sessions/${id}/complete`,headers});expect(result.statusCode,result.body).toBe(201);expect((await alice.inject({url:`/api/library/files/${result.json().id}/content`,headers})).rawPayload).toEqual(bytes);
});

it('protects resumable manifests, checksums, cancellation and foreign-session access', async () => {
  const bytes=Buffer.from('protected upload');const sha256=createHash('sha256').update(bytes).digest('hex');
  const input={requestId:randomUUID(),name:'protected.txt',mime:'text/plain',size:bytes.length,sha256};
  const started=await alice.inject({method:'POST',url:'/api/library/upload-sessions',headers,payload:input});expect(started.statusCode).toBe(201);const {id}=started.json();
  expect((await bob.inject({url:`/api/library/upload-sessions/${id}`,headers})).statusCode).toBe(404);
  expect((await alice.inject({method:'POST',url:'/api/library/upload-sessions',headers,payload:{...input,name:'changed.txt'}})).statusCode).toBe(409);
  expect((await alice.inject({method:'PUT',url:`/api/library/upload-sessions/${id}/parts/0`,headers,payload:{base64:bytes.toString('base64'),sha256:'0'.repeat(64)}})).statusCode).toBe(409);
  expect((await alice.inject({method:'POST',url:`/api/library/upload-sessions/${id}/complete`,headers})).statusCode).toBe(409);
  const cancelled=await alice.inject({method:'DELETE',url:`/api/library/upload-sessions/${id}`,headers});expect(cancelled.json().status).toBe('cancelled');
  expect((await alice.inject({method:'POST',url:`/api/library/upload-sessions/${id}/complete`,headers})).statusCode).toBe(409);
  expect((await pool.query('SELECT * FROM library_upload_parts WHERE session_id=$1',[id])).rowCount).toBe(0);
  expect((await pool.query("SELECT * FROM library_files WHERE name='protected.txt'")).rowCount).toBe(0);
});

it('stores an immutable original and extracted text, with authenticated download headers', async () => {
  const file = await upload();
  expect(file).toMatchObject({ name: '资料.md', mime: 'text/markdown', text: '# 标题\n保留原文', extraction: 'ready', revision: 1, folderId: null });
  const content = await alice.inject({ url: `/api/library/files/${file.id}/content`, headers });
  expect(content.statusCode).toBe(200);
  expect(content.body).toBe('# 标题\n保留原文');
  expect(content.headers['content-disposition']).toMatch(/^attachment;/);
  expect(content.headers['x-content-type-options']).toBe('nosniff');
  expect(content.headers['cache-control']).toBe('private, no-store');
  const row = await pool.query('SELECT object_key FROM library_files WHERE id=$1', [file.id]);
  expect(await readFile(join(directory, 'library', String(row.rows[0].object_key)), 'utf8')).toBe(content.body);
});

it('never serves uploaded HTML as active content and excludes script and style from extracted text', async () => {
  const file = await upload('page.html', '<h1>Hello &amp; world</h1><script>steal()</script><style>secret</style><p>next</p>', 'text/html');
  expect(file.extraction).toBe('ready');
  expect(file.text).toContain('Hello & world');
  expect(file.text).toContain('next');
  expect(file.text).not.toContain('steal');
  expect(file.text).not.toContain('secret');
  const content = await alice.inject({ url: `/api/library/files/${file.id}/content`, headers });
  expect(content.headers['content-disposition']).toMatch(/^attachment;/);
});

it('retains unsupported binary documents without claiming extraction', async () => {
  const file = await upload('reference.pdf', '%PDF-1.7\nnot rendered', 'application/pdf');
  expect(file).toMatchObject({ extraction: 'unavailable', text: null });
  expect((await alice.inject({ url: `/api/library/files/${file.id}/content`, headers })).body).toBe('%PDF-1.7\nnot rendered');
});

it('extracts an uploaded DOCX for detail and body search while preserving original download bytes', async () => {
  const bytes = documentFixture('上传原件检索词7319');
  const response = await alice.inject({ method: 'POST', url: '/api/library/files', ...multipart('upload-document.docx', bytes, docxMime) });
  expect(response.statusCode, response.body).toBe(201);
  const file = response.json<FileRecord>();
  expect(file).toMatchObject({ extraction: 'ready', text: '上传原件检索词7319' });
  expect((await alice.inject({ url: `/api/library/files/${file.id}`, headers })).json()).toMatchObject({ extraction: 'ready', text: '上传原件检索词7319' });
  const results = (await alice.inject({ url: `/api/library/files?q=${encodeURIComponent('上传原件检索词7319')}`, headers })).json<{ items: FileRecord[] }>();
  expect(results.items.map(item => item.id)).toContain(file.id);
  expect((await alice.inject({ url: `/api/library/files/${file.id}/content`, headers })).rawPayload).toEqual(bytes);
});

it('re-extracts DOCX originals during backup restore before acquiring the database transaction', async () => {
  const bytes = documentFixture('恢复重新解析检索词8426');
  const actual = documentExtraction.extractDocument;
  let parsed = 0;
  const spy = vi.spyOn(documentExtraction, 'extractDocument').mockImplementation(async (...args) => {
    parsed += 1;
    const probe = pool.query('SELECT 1 AS available');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([probe, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Parsing must not hold the single database connection')), 1000); })]);
      return actual(...args);
    } finally { clearTimeout(timer); }
  });
  try {
    const response = await bob.inject({ method: 'POST', url: '/api/library/restore', headers, payload: documentBundle(bytes, 'restored-document.docx') });
    expect(response.statusCode, response.body).toBe(201);
    expect(parsed).toBe(1);
    const result = (await bob.inject({ url: `/api/library/files?q=${encodeURIComponent('恢复重新解析检索词8426')}`, headers })).json<{ items: FileRecord[] }>();
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ extraction: 'ready', text: '恢复重新解析检索词8426', folderId: response.json<{ folderId: string }>().folderId });
    const file = result.items[0]!;
    expect((await bob.inject({ url: `/api/library/files/${file.id}`, headers })).json()).toMatchObject({ text: '恢复重新解析检索词8426' });
    expect((await bob.inject({ url: `/api/library/files/${file.id}/content`, headers })).rawPayload).toEqual(bytes);
  } finally { spy.mockRestore(); }
});

it('retains broken Office originals with unavailable extraction in upload and backup restore', async () => {
  const bytes = Buffer.from('broken-office-original');
  const uploaded = await alice.inject({ method: 'POST', url: '/api/library/files', ...multipart('broken.docx', bytes, docxMime) });
  expect(uploaded.statusCode, uploaded.body).toBe(201);
  expect(uploaded.json()).toMatchObject({ extraction: 'unavailable', text: null });
  expect((await alice.inject({ url: `/api/library/files/${uploaded.json<FileRecord>().id}/content`, headers })).rawPayload).toEqual(bytes);
  const restored = await bob.inject({ method: 'POST', url: '/api/library/restore', headers, payload: documentBundle(bytes, 'restored-broken.docx') });
  expect(restored.statusCode, restored.body).toBe(201);
  const file = (await bob.inject({ url: '/api/library/files?q=restored-broken.docx', headers })).json<{ items: FileRecord[] }>().items[0]!;
  expect(file).toMatchObject({ extraction: 'unavailable', text: null });
  expect((await bob.inject({ url: `/api/library/files/${file.id}/content`, headers })).rawPayload).toEqual(bytes);
});

it('isolates metadata, original bytes and mutations by account', async () => {
  const file = await upload('private.txt', 'private');
  for (const suffix of ['', '/content']) expect((await bob.inject({ url: `/api/library/files/${file.id}${suffix}`, headers })).statusCode).toBe(404);
  expect((await bob.inject({ method: 'PATCH', url: `/api/library/files/${file.id}`, headers, payload: { name: 'stolen', baseRevision: 1 } })).statusCode).toBe(404);
  expect((await bob.inject({ url: '/api/library/files?q=private.txt', headers })).json().items).toEqual([]);
  expect((await alice.inject({ url: `/api/library/files/${file.id}` })).statusCode).toBe(401);
});

it('supports revision-protected metadata, folder filtering, search and stable pagination', async () => {
  const folder = (await alice.inject({ method: 'POST', url: '/api/folders', headers, payload: { name: '资料夹' } })).json<{ id: string }>();
  const file = await upload('move-me.txt', '独特检索词');
  const patch = await alice.inject({ method: 'PATCH', url: `/api/library/files/${file.id}`, headers, payload: { name: 'renamed.txt', folderId: folder.id, baseRevision: 1 } });
  expect(patch.statusCode, patch.body).toBe(200);
  expect(patch.json()).toMatchObject({ folderId: folder.id, revision: 2, name: 'renamed.txt' });
  expect((await alice.inject({ method: 'PATCH', url: `/api/library/files/${file.id}`, headers, payload: { name: 'stale', baseRevision: 1 } })).statusCode).toBe(409);
  const result = await alice.inject({ url: `/api/library/files?q=${encodeURIComponent('独特检索词')}&folderId=${folder.id}&limit=1&sort=name`, headers });
  expect(result.statusCode, result.body).toBe(200);
  expect(result.json().items.map((item: FileRecord) => item.id)).toEqual([file.id]);
  expect(result.json().nextOffset).toBeNull();
  expect((await alice.inject({ url: '/api/library/files?limit=0', headers })).statusCode).toBe(400);
});

it('bounds list excerpts while retaining the complete extracted source in detail', async () => {
  const text = '完整原文'.repeat(1500);
  const file = await upload('bounded-list.txt', text);
  const list = await alice.inject({ url: '/api/library/files?q=bounded-list.txt', headers });
  expect(list.json().items[0].text).toHaveLength(4000);
  const detail = await alice.inject({ url: `/api/library/files/${file.id}`, headers });
  expect(detail.json().text).toBe(text);
});

it('requires trash and the current revision before permanently removing original bytes', async () => {
  const file = await upload('delete.txt', 'temporary');
  const key = (await pool.query('SELECT object_key FROM library_files WHERE id=$1', [file.id])).rows[0].object_key;
  expect((await alice.inject({ method: 'DELETE', url: `/api/library/files/${file.id}/permanent`, headers, payload: { baseRevision: 1 } })).statusCode).toBe(409);
  const trashed = await alice.inject({ method: 'DELETE', url: `/api/library/files/${file.id}`, headers, payload: { baseRevision: 1 } });
  expect(trashed.statusCode, trashed.body).toBe(200);
  expect(trashed.json().deletedAt).not.toBeNull();
  expect((await alice.inject({ url: `/api/library/files/${file.id}/content`, headers })).statusCode).toBe(404);
  const restored = await alice.inject({ method: 'POST', url: `/api/library/files/${file.id}/restore`, headers, payload: { baseRevision: 2 } });
  expect(restored.statusCode, restored.body).toBe(200);
  expect(restored.json()).toMatchObject({ deletedAt: null, revision: 3 });
  await alice.inject({ method: 'DELETE', url: `/api/library/files/${file.id}`, headers, payload: { baseRevision: 3 } });
  expect((await alice.inject({ method: 'DELETE', url: `/api/library/files/${file.id}/permanent`, headers, payload: { baseRevision: 3 } })).statusCode).toBe(409);
  expect((await alice.inject({ method: 'DELETE', url: `/api/library/files/${file.id}/permanent`, headers, payload: { baseRevision: 4 } })).statusCode).toBe(204);
  expect((await pool.query('SELECT id FROM library_files WHERE id=$1', [file.id])).rowCount).toBe(0);
  await expect(readFile(join(directory, 'library', String(key)))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects foreign folders and oversized text before persisting files', async () => {
  const folder = (await bob.inject({ method: 'POST', url: '/api/folders', headers, payload: { name: '别人的目录' } })).json<{ id: string }>();
  const file = await upload('not-yours.txt', 'x');
  expect((await alice.inject({ method: 'PATCH', url: `/api/library/files/${file.id}`, headers, payload: { folderId: folder.id, baseRevision: 1 } })).statusCode).toBe(404);
  const response = await alice.inject({ method: 'POST', url: '/api/library/files', ...multipart('large.txt', Buffer.alloc(20 * 1024 * 1024 + 1, 120)) });
  expect(response.statusCode, response.body).toBe(413);
});

it('backs up original attachment bytes and restores into a new directory without changing existing notes', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nmYQAAAAASUVORK5CYII=', 'base64');
  const media = await alice.inject({ method: 'POST', url: '/api/assets', ...multipart('pixel.png', png, 'image/png') });
  expect(media.statusCode, media.body).toBe(201);
  const document = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '备份原文' }] }, { type: 'image', attrs: { src: media.json<{ url: string }>().url, alt: 'pixel' } }] };
  const original = (await alice.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: '备份笔记', document } })).json<Note>();
  const file = await upload('backup.txt', '原件内容');
  const response = await alice.inject({ url: '/api/library/backup', headers });
  expect(response.statusCode, response.body).toBe(200);
  const bundle = response.json();
  expect(bundle).toMatchObject({ format: 'ai-notes-library', version: 1 });
  expect(bundle.assets.find((entry: { id: string }) => entry.id === media.json<{ id: string }>().id)).toMatchObject({ base64: png.toString('base64') });
  const restored = await bob.inject({ method: 'POST', url: '/api/library/restore', headers, payload: bundle });
  expect(restored.statusCode, restored.body).toBe(201);
  expect(restored.json()).toMatchObject({ notes: bundle.notes.length, files: bundle.files.length });
  const imported = (await bob.inject({ url: '/api/notes', headers })).json<Note[]>().find(note => note.title === '备份笔记')!;
  expect(imported.id).not.toBe(original.id);
  expect(imported.folderId).not.toBeNull();
  const newSource = String(imported.document.content![1]!.attrs!.src);
  expect(newSource).not.toBe(media.json<{ url: string }>().url);
  expect((await bob.inject({ url: newSource, headers })).rawPayload).toEqual(png);
  expect((await alice.inject({ url: `/api/notes/${original.id}`, headers })).json().revision).toBe(1);
  const library = (await bob.inject({ url: '/api/library/files?q=backup.txt', headers })).json<{ items: FileRecord[] }>().items;
  expect(library[0]?.id).not.toBe(file.id);
  expect(library[0]?.text).toBe('原件内容');
});

it('rejects corrupted backup checksums and missing asset references before creating any records', async () => {
  const bundle = (await alice.inject({ url: '/api/library/backup', headers })).json();
  const before = (await pool.query('SELECT count(*)::int AS count FROM folders')).rows[0].count;
  bundle.files[0].sha256 = '0'.repeat(64);
  const corrupt = await alice.inject({ method: 'POST', url: '/api/library/restore', headers, payload: bundle });
  expect(corrupt.statusCode, corrupt.body).toBe(400);
  expect((await pool.query('SELECT count(*)::int AS count FROM folders')).rows[0].count).toBe(before);
  const missing = { format: 'ai-notes-library', version: 1, createdAt: new Date().toISOString(), folders: [], assets: [], files: [], notes: [{ id: randomUUID(), title: 'missing', document: { type: 'doc', content: [{ type: 'image', attrs: { src: `/api/assets/${randomUUID()}` } }] }, folderId: null, starred: false, deletedAt: null }] };
  expect((await alice.inject({ method: 'POST', url: '/api/library/restore', headers, payload: missing })).statusCode).toBe(400);
  expect((await pool.query('SELECT count(*)::int AS count FROM folders')).rows[0].count).toBe(before);
});

it('rejects active or forged attachment content even when its checksum is valid', async () => {
  const bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const id = randomUUID();
  const base = { format: 'ai-notes-library', version: 1, createdAt: new Date().toISOString(), folders: [], files: [], notes: [{ id: randomUUID(), title: 'unsafe attachment', document: { type: 'doc', content: [{ type: 'image', attrs: { src: `/api/assets/${id}` } }] }, folderId: null, starred: false, deletedAt: null }] };
  const before = (await pool.query('SELECT count(*)::int AS count FROM folders')).rows[0].count;
  for (const mime of ['image/svg+xml', 'image/png']) {
    const bundle = { ...base, assets: [{ id, name: 'unsafe.png', mime, base64: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex') }] };
    const response = await alice.inject({ method: 'POST', url: '/api/library/restore', headers, payload: bundle });
    expect(response.statusCode, response.body).toBe(400);
  }
  expect((await pool.query('SELECT count(*)::int AS count FROM folders')).rows[0].count).toBe(before);
});

it('rejects oversized restore bodies before importing records', async () => {
  const before = (await pool.query('SELECT count(*)::int AS count FROM folders')).rows[0].count;
  const response = await alice.inject({ method: 'POST', url: '/api/library/restore', headers, payload: { format: 'ai-notes-library', version: 1, createdAt: new Date().toISOString(), folders: [], notes: [], assets: [], files: [{ id: randomUUID(), name: 'large.txt', mime: 'text/plain', folderId: null, deletedAt: null, base64: 'A'.repeat(33 * 1024 * 1024), sha256: '0'.repeat(64) }] } });
  expect(response.statusCode, response.body).toBe(413);
  expect((await pool.query('SELECT count(*)::int AS count FROM folders')).rows[0].count).toBe(before);
});

it('stops parsing the restore batch after its wall-clock budget while keeping all originals', async () => {
  const bytes = documentFixture('批次超时正文');
  const base = documentBundle(bytes, 'deadline.docx');
  const bundle = { ...base, files: Array.from({ length: 3 }, (_, index) => ({ ...base.files[0]!, id: randomUUID(), name: `deadline-${index}.docx` })) };
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const parser = vi.spyOn(documentExtraction, 'extractDocument').mockImplementation(async () => { now = 31_000; return { extraction: 'ready', text: '已过解析截止时间' }; });
  try {
    const response = await bob.inject({ method: 'POST', url: '/api/library/restore', headers, payload: bundle });
    expect(response.statusCode, response.body).toBe(201);
    expect(parser).toHaveBeenCalledTimes(1);
    const rows = (await pool.query('SELECT id,extraction,text FROM library_files WHERE folder_id=$1', [response.json<{ folderId: string }>().folderId])).rows;
    expect(rows).toHaveLength(3);
    expect(rows.every(row => row.extraction === 'unavailable' && row.text === null)).toBe(true);
    expect((await bob.inject({ url: `/api/library/files/${rows[2]!.id}/content`, headers })).rawPayload).toEqual(bytes);
  } finally { parser.mockRestore(); clock.mockRestore(); }
});

it('bounds aggregate restored extraction text without dropping original files', async () => {
  const bytes = documentFixture('压缩正文');
  const base = documentBundle(bytes, 'budget.docx');
  const bundle = { ...base, files: Array.from({ length: 22 }, (_, index) => ({ ...base.files[0]!, id: randomUUID(), name: `budget-${index}.docx` })) };
  const spy = vi.spyOn(documentExtraction, 'extractDocument').mockResolvedValue({ extraction: 'ready', text: 'x'.repeat(1_000_000) });
  try {
    const response = await bob.inject({ method: 'POST', url: '/api/library/restore', headers, payload: bundle });
    expect(response.statusCode, response.body).toBe(201);
    const rows = (await pool.query('SELECT id,extraction,octet_length(text) AS bytes FROM library_files WHERE folder_id=$1', [response.json<{ folderId: string }>().folderId])).rows;
    expect(rows).toHaveLength(22);
    expect(rows.reduce((size, row) => size + Number(row.bytes ?? 0), 0)).toBeLessThanOrEqual(20 * 1024 * 1024);
    const unavailable = rows.filter(row => row.extraction === 'unavailable');
    expect(unavailable).toHaveLength(2);
    expect((await bob.inject({ url: `/api/library/files/${unavailable[0]!.id}/content`, headers })).rawPayload).toEqual(bytes);
  } finally { spy.mockRestore(); }
});

it('rejects unsafe document structure and cyclic folder backups without mutation', async () => {
  const a = randomUUID(); const b = randomUUID();
  const base = { format: 'ai-notes-library', version: 1, createdAt: new Date().toISOString(), assets: [], files: [], notes: [] };
  const cyclic = { ...base, folders: [{ id: a, name: 'a', parentId: b }, { id: b, name: 'b', parentId: a }] };
  expect((await alice.inject({ method: 'POST', url: '/api/library/restore', headers, payload: cyclic })).statusCode).toBe(400);
  const invalid = { ...base, folders: [], notes: [{ id: randomUUID(), title: 'bad', document: { type: 'script', text: 'bad' }, folderId: null, starred: false, deletedAt: null }] };
  expect((await alice.inject({ method: 'POST', url: '/api/library/restore', headers, payload: invalid })).statusCode).toBe(400);
});
