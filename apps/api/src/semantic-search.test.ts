import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { documentToText, textToDocument } from '../../../packages/core/src/index.ts';
import { migrateNotes } from './store.ts';
import { migrateLibrary } from './library.ts';
import { createSemanticSearch, migrateSemanticSearch, semanticModel, semanticModelFiles, type SemanticEmbedder } from './semantic-search.ts';
import { bindTurnOptions, migrateWorkspace, workspaceCapability } from './workspace-service.ts';

let database: PGlite;
let pool: Pool;
const services: ReturnType<typeof createSemanticSearch>[] = [];
const vector = (value: number) => Array.from({ length: 384 }, (_, index) => index === value ? 1 : 0);
const embedder: SemanticEmbedder = async texts => texts.map(text => vector(/旅行|旅程|budget|出行|预算/.test(text) ? 0 : 1));
const search = (embed: SemanticEmbedder = embedder) => { const service = createSemanticSearch({ pool, embedder: embed }); services.push(service); return service; };
async function note(userId: string, text: string, title = '资料') {
  const id = randomUUID();
  const document = textToDocument(text);
  await pool.query('INSERT INTO notes(id,user_id,title,document) VALUES($1,$2,$3,$4)', [id, userId, title, JSON.stringify(document)]);
  return { id, document };
}
beforeEach(async () => {
  database = new PGlite(); await database.waitReady;
  pool = new Pool({ ...createPgConfig(database), max: 1 });
  await migrateNotes(pool); await migrateLibrary(pool); await migrateSemanticSearch(pool);
});
afterEach(async () => { await Promise.all(services.splice(0).map(service => service.close())); await pool.end(); await database.close(); });

it('applies inclusive time filters to eligible, unavailable and candidate scopes',async()=>{
  const old=await note('alice','旅行旧资料');const current=await note('alice','旅行新资料');
  await pool.query('UPDATE notes SET updated_at=$2 WHERE id=$1',[old.id,'2026-01-01T00:00:00Z']);
  await pool.query('UPDATE notes SET updated_at=$2 WHERE id=$1',[current.id,'2026-01-03T00:00:00Z']);
  await pool.query("INSERT INTO library_files(id,user_id,name,mime,size,object_key,extraction,updated_at) VALUES($1,'alice','unavailable','image/png',1,$2,'unavailable','2026-01-01T00:00:00Z')",[randomUUID(),randomUUID()]);
  const result=await search().search('alice',{q:'旅行',updatedFrom:'2026-01-03T00:00:00Z',updatedTo:'2026-01-03T00:00:00Z'} as Parameters<ReturnType<typeof createSemanticSearch>['search']>[1]);
  expect(result.items.map(item=>item.source.id)).toEqual([current.id]);expect(result.index).toMatchObject({eligibleSources:1,unavailableFiles:0,pendingSources:0,candidateTruncated:false});
});

it('separates incomplete indexing from truncated ranking candidates',async()=>{
  for(let i=0;i<21;i++)await note('alice','旅行资料');
  const result=await search().search('alice',{q:'旅行'});
  expect(result.index).toMatchObject({pendingSources:1,candidateTruncated:false,limited:true});
});

it('bounds candidates independently of complete indexing and never ranks the overflow row',async()=>{
  const target=await note('alice','旅行');
  await pool.query("INSERT INTO semantic_sources(user_id,kind,source_id,model,revision,indexed_through,chunk_count,complete) VALUES('alice','note',$1,$2,1,2,10001,true)",[target.id,semanticModel]);
  await pool.query("INSERT INTO semantic_chunks(user_id,kind,source_id,model,revision,chunk_index,text,source_offset,next_offset,embedding) SELECT 'alice','note',$1,$2,1,n,'candidate',n,NULL,CASE WHEN n=10000 THEN $3::double precision[] ELSE $4::double precision[] END FROM generate_series(0,10000) n",[target.id,semanticModel,vector(0),vector(1)]);
  const result=await search().search('alice',{q:'旅行'});
  expect(result.index).toMatchObject({pendingSources:0,candidateTruncated:true,candidateLimit:10000,eligibleSources:1,limited:true});
  expect(result.items).toHaveLength(1);expect(result.items[0]).toMatchObject({offset:0,score:0});
});

it('rejects invalid semantic limits and time ranges before invoking the embedder',async()=>{
  const embed=vi.fn(embedder);const service=search(embed);
  for(const raw of [{q:'旅行',limit:0},{q:'旅行',limit:21},{q:'旅行',limit:-1},{q:'旅行',updatedFrom:'bad'},{q:'旅行',updatedFrom:'2026-01-03T00:00:00Z',updatedTo:'2026-01-01T00:00:00Z'}])await expect(service.search('alice',raw)).rejects.toThrow();
  expect(embed).not.toHaveBeenCalled();
});

it('intersects internal allowed sources before ranking and reports their coverage only', async()=>{
  const selected=await note('alice','晚餐','selected');await note('alice','旅行预算','outside');
  const service=search();await service.search('alice',{q:'旅行'});
  const result=await service.search('alice',{q:'旅行',limit:1,allowedSources:[{kind:'note',id:selected.id}]});
  expect(result.items.map(item=>item.source.id)).toEqual([selected.id]);expect(result.index.indexedSources).toBe(1);
  expect((await service.search('alice',{q:'旅行',allowedSources:[]})).items).toEqual([]);
});

it('discloses unavailable files only inside the current semantic source scope without making them pending', async () => {
  const selected = await note('alice', '旅行预算'); const folder = randomUUID(); const outsideFolder = randomUUID();
  await pool.query('INSERT INTO folders(id,user_id,name) VALUES($1,$3,$4),($2,$3,$5)', [folder, outsideFolder, 'alice', 'selected', 'outside']);
  const selectedFile = randomUUID();
  for (const [id, owner, parent, deleted] of [[selectedFile, 'alice', folder, false], [randomUUID(), 'alice', outsideFolder, false], [randomUUID(), 'bob', null, false], [randomUUID(), 'alice', folder, true]] as const) {
    await pool.query("INSERT INTO library_files(id,user_id,name,mime,size,object_key,folder_id,text,extraction,deleted_at) VALUES($1,$2,'unreadable.pdf','application/pdf',1,$3,$4,NULL,'unavailable',CASE WHEN $5 THEN now() ELSE NULL END)", [id, owner, randomUUID(), parent, deleted]);
  }
  const service = search();
  const result = await service.search('alice', { q: '旅行', allowedSources: [{ kind: 'note', id: selected.id }, { kind: 'file', id: selectedFile }] });
  expect(result.index).toMatchObject({ state: 'ready', pendingSources: 0, eligibleSources: 1, unavailableFiles: 1, coverage: expect.stringContaining('不可读') });
  expect((await service.search('alice', { q: '旅行', folderId: folder })).index).toMatchObject({ eligibleSources: 0, unavailableFiles: 1 });
  expect((await service.search('alice', { q: '旅行', kind: 'note' })).index).toMatchObject({ eligibleSources: 1, unavailableFiles: 0 });
  expect((await service.search('alice', { q: '旅行', allowedSources: [] })).index).toMatchObject({ eligibleSources: 0, unavailableFiles: 0 });
  expect((await service.search('alice', { q: '旅行' })).index).toMatchObject({ eligibleSources: 1, unavailableFiles: 2 });
  await migrateWorkspace(pool);
  const requestId = randomUUID();
  await bindTurnOptions(pool, 'alice', randomUUID(), requestId, 'selected folder search', { materialScope: 'selected', contextFolderIds: [folder] });
  const toolResult = await workspaceCapability(pool, 'alice', requestId, false, undefined, undefined, service.search).execute({ kind: 'semantic_search', query: '旅行', limit: 10 }, new AbortController().signal);
  expect(toolResult).toMatchObject({ items: [], index: { state: 'ready', pendingSources: 0, eligibleSources: 0, unavailableFiles: 1, coverage: expect.stringContaining('不可读') } });
});

it('builds the index through durable queued jobs without requiring a user query', async () => {
  for(let index=0;index<23;index++) await note('alice',`旅行预算${index}`);
  const service=search();
  expect(typeof (service as unknown as { queueIndex?: unknown }).queueIndex).toBe('function');
  await service.queueIndex('alice');
  await service.workIndex(); await service.workIndex();
  expect((await service.indexStatus('alice')).status).toBe('completed');
  expect((await pool.query('SELECT count(*)::int AS count FROM semantic_sources WHERE user_id=$1',['alice'])).rows[0].count).toBe(23);
});

it('ranks older relevant chunks across the full bounded indexed corpus instead of newest candidates only', async () => {
  const old = await note('alice','旅行预算','old');
  const recent = await note('alice','晚餐','recent');
  await pool.query("UPDATE notes SET updated_at=now()-interval '1 day' WHERE id=$1",[old.id]);
  const service=search(); await service.search('alice',{q:'旅行'});
  const irrelevant=vector(1);
  await pool.query("INSERT INTO semantic_chunks(user_id,kind,source_id,model,revision,chunk_index,text,source_offset,embedding) SELECT 'alice','note',$1,$2,1,n,'irrelevant',0,$3::double precision[] FROM generate_series(1,2001) n",[recent.id,semanticModel,irrelevant]);
  const result=await service.search('alice',{q:'旅行'});
  expect(result.items[0]?.source.id).toBe(old.id);
  expect(result.index.state).toBe('ready');
});

it('ranks actual vectors over owned visible chunks with durable revisioned source offsets', async () => {
  const desired = await note('alice', '推荐经济实惠的旅程，尽量控制旅游预算。', '经济安排');
  await note('alice', '晚餐提供牛排。', '餐饮');
  await note('bob', '旅行预算只有一元。', '别人的私密资料');
  const service = search();
  const result = await service.search('alice', { q: '不想花太多钱的出行', limit: 5 });
  expect(result.mode).toBe('semantic');
  expect(result.items[0]).toMatchObject({ source: { kind: 'note', id: desired.id, revision: 1 }, score: 1 });
  expect(result.items.every(item => item.source.title !== '别人的私密资料')).toBe(true);
  expect(result.index.state).toBe('ready');
  const content = documentToText(desired.document);
  for (const item of result.items.filter(item => item.source.id === desired.id)) expect(content.slice(item.offset, item.offset + item.text.length)).toBe(item.text);
  const second = vi.fn(embedder);
  await search(second).search('alice', { q: '出行' });
  expect(second.mock.calls.flatMap(call => call[0])).toEqual(['出行']);
});

it('includes extracted files but never indexed attributes, inaccessible folders or trashed sources', async () => {
  const file = randomUUID();
  await pool.query("INSERT INTO library_files(id,user_id,name,mime,size,object_key,text,extraction) VALUES($1,'alice','交通.txt','text/plain',12,$2,'出行预算参考','ready')", [file, randomUUID()]);
  const trashed = await note('alice', '旅行秘密');
  await pool.query('UPDATE notes SET deleted_at=now() WHERE id=$1', [trashed.id]);
  const item = await note('alice', '公开正文');
  await pool.query('UPDATE notes SET document=$2 WHERE id=$1', [item.id, JSON.stringify({ type: 'doc', attrs: { private: '旅行凭据不要泄漏' }, content: textToDocument('公开正文').content })]);
  const result = await search().search('alice', { q: '出行', kind: 'file' });
  expect(result.items.map(value => value.source.id)).toEqual([file]);
  const sent: string[] = [];
  await search(async texts => { sent.push(...texts); return embedder(texts, new AbortController().signal); }).search('alice', { q: '出行', kind: 'note', folderId: randomUUID() });
  expect(sent).toEqual(['出行']);
});

it('never publishes or returns an index made stale during embedding and removes stale/trash hits', async () => {
  const target = await note('alice', '旅行预算');
  let changed = false;
  const service = search(async texts => {
    if (!changed && texts.some(text => text.includes('旅行预算'))) {
      changed = true;
      await pool.query('UPDATE notes SET document=$2,revision=2 WHERE id=$1', [target.id, JSON.stringify(textToDocument('全新晚餐内容'))]);
    }
    return embedder(texts, new AbortController().signal);
  });
  const stale = await service.search('alice', { q: '出行' });
  expect(stale.items).toEqual([]);
  expect(stale.index.state).toBe('partial');
  const fresh = await service.search('alice', { q: '晚餐' });
  expect(fresh.items[0]?.source.revision).toBe(2);
  expect(fresh.items.some(item => item.text.includes('旅行预算'))).toBe(false);
  await pool.query('UPDATE notes SET deleted_at=now() WHERE id=$1', [target.id]);
  expect((await service.search('alice', { q: '晚餐' })).items).toEqual([]);
});

it('reports bounded incremental indexing honestly instead of declaring a partial corpus ready', async () => {
  for (let index = 0; index < 23; index++) await note('alice', `旅行预算${index}`);
  const service = search();
  const first = await service.search('alice', { q: '旅行' });
  expect(first.index.state).toBe('partial');
  expect(first.index.indexedSources).toBe(20);
  expect(first.index.pendingSources).toBe(3);
  const next = await service.search('alice', { q: '旅行' });
  expect(next.index.state).toBe('ready');
  expect(next.index.indexedSources).toBe(23);
});

it('bounds one source and preserves exact original offsets for each returned chunk', async () => {
  const target = await note('alice', `${'行程说明，'.repeat(2000)}\n旅行预算核对`);
  const result = await search().search('alice', { q: '旅行' });
  expect(result.index.state).toBe('partial');
  expect(result.index.limited).toBe(true);
  const text = documentToText(target.document);
  for (const item of result.items) expect(text.slice(item.offset, item.offset + item.text.length)).toBe(item.text);
  expect((await pool.query('SELECT count(*)::int AS count FROM semantic_chunks')).rows[0].count).toBeLessThanOrEqual(16);
});

it('indexes title-only notes and limits long title prefixes without losing original body evidence', async () => {
  const empty = await note('alice', '', '旅行预算');
  const title = '普通资料'.repeat(40);
  const body = await note('alice', '经济实惠的旅程和预算安排', title);
  const embed = vi.fn(embedder);
  const result = await search(embed).search('alice', { q: '出行' });
  expect(result.items.map(item => item.source.id)).toContain(empty.id);
  expect(result.items.find(item => item.source.id === body.id)?.text).toContain('经济实惠');
  const sent = embed.mock.calls.flatMap(call => call[0]).find(text => text.includes('经济实惠'))!;
  expect(Array.from(sent.split('\n')[0]!)).toHaveLength(20);
  expect(sent.split('\n').slice(1).join('\n')).toBe(documentToText(body.document));
});

it('rejects unavailable models explicitly rather than silently falling back to literal search', async () => {
  await note('alice', '旅行预算');
  const service = createSemanticSearch({ pool, modelDirectory: '/nonexistent-semantic-model' }); services.push(service);
  await expect(service.search('alice', { q: '旅行预算' })).rejects.toMatchObject({ code: 'SEMANTIC_MODEL_UNAVAILABLE', status: 503 });
});

it('serializes four accepted requests, rejects excess load and skips cancelled queued work', async () => {
  let release!: () => void;
  const blocked = new Promise<void>(done => { release = done; });
  let started!: () => void;
  const entered = new Promise<void>(done => { started = done; });
  let calls = 0; let active = 0; let maximum = 0;
  const seen: string[] = [];
  const service = search(async (texts, signal) => {
    seen.push(...texts); active++; maximum = Math.max(maximum, active);
    if (calls++ === 0) { started(); await blocked; }
    active--;
    return embedder(texts, signal);
  });
  const first = service.search('alice', { q: 'first' }); await entered;
  const cancelled = new AbortController();
  const second = service.search('alice', { q: 'cancelled' }, cancelled.signal);
  const secondResult = expect(second).rejects.toMatchObject({ name: 'AbortError' });
  const third = service.search('alice', { q: 'third' });
  const fourth = service.search('alice', { q: 'fourth' });
  await expect(service.search('alice', { q: 'excess' })).rejects.toMatchObject({ code: 'SEMANTIC_BUSY', status: 429 });
  cancelled.abort(); await secondResult;
  expect(seen).toEqual(['first']);
  release(); await Promise.all([first, third, fourth]);
  expect(maximum).toBe(1);
  expect(seen).toEqual(['first', 'third', 'fourth']);
});

it('fences two service instances publishing the same revision without duplicate chunks', async () => {
  const target = await note('alice', '旅行预算');
  let arrivals = 0; let release!: () => void;
  const barrier = new Promise<void>(done => { release = done; });
  const synchronized: SemanticEmbedder = async (texts, signal) => {
    if (texts.some(text => text.includes('旅行预算'))) {
      if (++arrivals === 2) release();
      await barrier;
    }
    return embedder(texts, signal);
  };
  const results = await Promise.all([search(synchronized), search(synchronized)].map(service => service.search('alice', { q: '出行' })));
  for (const result of results) expect(result.items[0]?.source.id).toBe(target.id);
  expect((await pool.query('SELECT count(*)::int AS count FROM semantic_chunks')).rows[0].count).toBe(1);
});

it('continues long sources to completion without gaps or incorrect offsets', async () => {
  const target = await note('alice', `${'行程说明，'.repeat(100)}旅行预算核对`);
  const text = documentToText(target.document);
  const service = search();
  let result = await service.search('alice', { q: '旅行' });
  expect(result.index.state).toBe('partial');
  for (let attempt = 0; result.index.state === 'partial' && attempt < 10; attempt++) result = await service.search('alice', { q: '旅行' });
  expect(result.index.state).toBe('ready');
  const rows = (await pool.query('SELECT text,source_offset,next_offset FROM semantic_chunks ORDER BY chunk_index')).rows;
  let through = 0;
  for (const row of rows) {
    expect(row.source_offset).toBeLessThanOrEqual(through);
    expect(text.slice(row.source_offset, row.source_offset + row.text.length)).toBe(row.text);
    through = row.source_offset + row.text.length;
  }
  expect(through).toBe(text.length);
  expect(rows.at(-1).next_offset).toBeNull();
});

it.skipIf(!process.env.AI_NOTES_SEMANTIC_MODEL_DIR)('runs the production text-only worker and fixed local model through SQL with long titles', async () => {
  const desired = await note('alice', '推荐经济实惠的旅程，尽量控制旅游预算。', '资料');
  const english = await note('alice', 'Cheap travel options on a tight budget.', '资料');
  const longTitle = await note('alice', '推荐经济实惠的旅程，尽量控制旅游预算。', '测试'.repeat(80));
  const negative = await note('alice', '用户身份验证使用带签名的会话凭证。', '资料');
  const service = createSemanticSearch({ pool, modelDirectory: process.env.AI_NOTES_SEMANTIC_MODEL_DIR }); services.push(service);
  const result = await service.search('alice', { q: '这次出行我不想花太多钱，有什么安排？' });
  expect(result.index.state).toBe('ready');
  expect(new Set(result.items.slice(0, 2).map(item => item.source.id))).toEqual(new Set([desired.id, english.id]));
  const score = (id: string) => result.items.find(item => item.source.id === id)!.score;
  expect(score(desired.id)).toBeGreaterThan(0.45);
  expect(score(longTitle.id)).toBeGreaterThan(score(negative.id) + 0.2);
  expect(result.items.find(item => item.source.id === longTitle.id)?.text).toContain('经济实惠');
  const count = await pool.query('SELECT count(*)::int AS count FROM semantic_chunks WHERE array_length(embedding,1)=384');
  expect(count.rows[0].count).toBe(4);
}, 30_000);

it('bounds embedding work even when all source revisions change before publication', async () => {
  for (let index = 0; index < 20; index++) await note('alice', '行程说明，'.repeat(200));
  let embedded = 0;
  const service = search(async (texts, signal) => {
    if (texts.some(text => text.includes('行程说明'))) {
      embedded += texts.length;
      await pool.query('UPDATE notes SET revision=revision+1');
    }
    return embedder(texts, signal);
  });
  const result = await service.search('alice', { q: '出行' });
  expect(result.index.state).toBe('partial');
  expect(embedded).toBeLessThanOrEqual(160);
});

it('maps the wall-clock deadline to an explicit retryable timeout', async () => {
  const deadline = new AbortController();
  const mocked = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  try {
    let entered!: () => void;
    const started = new Promise<void>(done => { entered = done; });
    const service = search(async () => { entered(); return new Promise(() => undefined); });
    const pending = service.search('alice', { q: '旅行' });
    const result = expect(pending).rejects.toMatchObject({ code: 'SEMANTIC_TIMEOUT', status: 503 });
    await started; deadline.abort(new DOMException('Deadline exceeded', 'TimeoutError'));
    await result;
  } finally { mocked.mockRestore(); }
});

it('rejects tampered pinned assets before starting inference or writing chunks', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'semantic-tamper-'));
  const service = createSemanticSearch({ pool, modelDirectory: directory }); services.push(service);
  try {
    await writeFile(join(directory, 'manifest.json'), JSON.stringify({ format: 'ai-notes-semantic-model', version: 1, model: semanticModel, license: 'Apache-2.0', files: semanticModelFiles }));
    await writeFile(join(directory, 'LICENSE'), 'tampered');
    await expect(service.search('alice', { q: '旅行' })).rejects.toMatchObject({ code: 'SEMANTIC_MODEL_UNAVAILABLE', status: 503 });
    expect((await pool.query('SELECT count(*)::int AS count FROM semantic_chunks')).rows[0].count).toBe(0);
  } finally { await service.close(); await rm(directory, { recursive: true, force: true }); }
});

it('cancels an in-flight source embedding without publishing its chunks', async () => {
  await note('alice', '旅行预算');
  const controller = new AbortController();
  let entered!: () => void;
  const started = new Promise<void>(done => { entered = done; });
  const service = search(async (texts, signal) => {
    if (texts.some(text => text.includes('旅行预算'))) { entered(); return new Promise(() => undefined); }
    return embedder(texts, signal);
  });
  const pending = service.search('alice', { q: '出行' }, controller.signal);
  const result = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  await started; controller.abort(); await result;
  expect((await pool.query('SELECT count(*)::int AS count FROM semantic_chunks')).rows[0].count).toBe(0);
  expect((await service.search('bob', { q: '出行' })).index.state).toBe('ready');
});

it.skipIf(!process.env.AI_NOTES_SEMANTIC_MODEL_DIR)('embeds tokens after the first 128-token window instead of silently truncating them', async () => {
  const worker = new Worker(new URL('./semantic-worker.mjs', import.meta.url), { env: {}, execArgv: [], workerData: { modelDirectory: process.env.AI_NOTES_SEMANTIC_MODEL_DIR } });
  try {
    const prefix = 'Ordinary neutral background context. '.repeat(25);
    const tail = 'Cheap travel options on a tight budget. '.repeat(20);
    const response = once(worker, 'message', { signal: AbortSignal.timeout(20_000) });
    worker.postMessage({ id: 1, texts: [prefix, prefix + tail] });
    const [message] = await response as [{ id: number; error?: string; vectors?: number[][] }];
    expect(message.error).toBeUndefined();
    expect(message.vectors).toHaveLength(2);
    const [before, after] = message.vectors!;
    expect(after).toHaveLength(384);
    expect(Math.hypot(...after!)).toBeCloseTo(1, 6);
    expect(Math.hypot(...before!.map((value, index) => value - after![index]!))).toBeGreaterThan(0.01);
  } finally { await worker.terminate(); }
}, 25_000);

it('validates vector shape and supports pre-cancellation without indexing', async () => {
  await note('alice', '旅行预算');
  const invalid = search(async texts => texts.map(() => [Number.NaN]));
  await expect(invalid.search('alice', { q: '旅行' })).rejects.toMatchObject({ code: 'SEMANTIC_EMBEDDING_INVALID' });
  expect((await pool.query('SELECT count(*)::int AS count FROM semantic_chunks')).rows[0].count).toBe(0);
  const controller = new AbortController(); controller.abort();
  const embed = vi.fn(embedder);
  await expect(search(embed).search('alice', { q: '旅行' }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(embed).not.toHaveBeenCalled();
});
