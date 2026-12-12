import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { z } from 'zod';
import { DomainError, textToDocument } from '../../../packages/core/src/index.ts';
import type { MaterialPage } from '../../../packages/core/src/materials.ts';
import { migrateNotes } from './store.ts';
import { migrateLibrary } from './library.ts';
import { registerMaterialsRoutes } from './materials.ts';

const app = Fastify();
const database = new PGlite();
const pool = new Pool({ ...createPgConfig(database), max: 1, idleTimeoutMillis: 0 });
const noteId = randomUUID(); const fileId = randomUUID(); const assetId = randomUUID(); const orphanId = randomUUID(); const folderId = randomUUID();
const trashNoteId = randomUUID(); const trashAssetId = randomUUID();
const headers = { authorization: 'owner' };
const list = async (query = '') => {
  const response = await app.inject({ url: `/api/materials${query}`, headers });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<MaterialPage>();
};
beforeAll(async () => {
  await database.waitReady;
  await migrateNotes(pool); await migrateLibrary(pool);
  app.setErrorHandler((error: Error, _request, reply) => reply.code(error instanceof z.ZodError ? 400 : error instanceof DomainError ? error.status : 500).send({ error: error.message }));
  registerMaterialsRoutes(app, { pool, requireUser: async request => {
    if (!request.headers.authorization) throw new DomainError('UNAUTHORIZED', '请登录', 401);
    return request.headers.authorization;
  } });
  await pool.query('INSERT INTO folders(id,user_id,name) VALUES($1,$2,$3)', [folderId, 'owner', '资料分组']);
  await pool.query('INSERT INTO assets(id,user_id,name,mime,size,object_key) VALUES($1,$2,$3,$4,$5,$6),($7,$2,$8,$4,$5,$9),($10,$2,$11,$4,$5,$12)', [assetId, 'owner', 'attached.png', 'image/png', 13, randomUUID(), orphanId, 'unattached.png', randomUUID(), trashAssetId, 'trashed.png', randomUUID()]);
  const doc = { type: 'doc', content: [...textToDocument('可检索正文词7319').content!, { type: 'image', attrs: { src: `/api/assets/${assetId}`, alt: '属性秘密词' } }, { type: 'paragraph', attrs: { src: `/api/assets/${orphanId}` } }] };
  await pool.query('INSERT INTO notes(id,user_id,title,document,folder_id,updated_at) VALUES($1,$2,$3,$4,$5,$6)', [noteId, 'owner', 'owned note', JSON.stringify(doc), folderId, '2026-01-02T00:00:00Z']);
  await pool.query('INSERT INTO notes(id,user_id,title,document,deleted_at) VALUES($1,$2,$3,$4,now())', [trashNoteId, 'owner', 'deleted note', JSON.stringify({ type: 'doc', content: [{ type: 'image', attrs: { src: `/api/assets/${trashAssetId}` } }] })]);
  await pool.query('INSERT INTO library_files(id,user_id,name,mime,size,object_key,text,extraction,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)', [fileId, 'owner', 'generated.csv', 'text/csv', 10, randomUUID(), '正文词7319,total\n42', 'ready', '2026-01-03T00:00:00Z']);
  await pool.query('INSERT INTO notes(id,user_id,title,document) VALUES($1,$2,$3,$4)', [randomUUID(), 'other', 'foreign private', JSON.stringify(textToDocument('正文词7319 foreign'))]);
  await pool.query('INSERT INTO library_files(id,user_id,name,mime,size,object_key,text,extraction) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [randomUUID(), 'other', 'foreign.txt', 'text/plain', 1, randomUUID(), '正文词7319 foreign', 'ready']);
  await pool.query('INSERT INTO assets(id,user_id,name,mime,size,object_key) VALUES($1,$2,$3,$4,$5,$6)', [randomUUID(), 'other', 'foreign.png', 'image/png', 1, randomUUID()]);
});
afterAll(async () => { await app.close(); await pool.end(); await database.close(); });

it('lists all owned material kinds with only genuine media-node parent locations', async () => {
  const page = await list();
  expect(page.items).toHaveLength(4);
  expect(page.items.map(item => item.kind).sort()).toEqual(['asset', 'asset', 'file', 'note']);
  expect(page.items.find(item => item.id === assetId)).toMatchObject({ locations: [{ id: noteId, title: 'owned note', folderId, deletedAt: null }], folderId });
  expect(page.items.find(item => item.id === orphanId)).toMatchObject({ locations: [], folderId: null });
  expect(page.items.every(item => !item.title.includes('foreign'))).toBe(true);
});
it('searches visible text rather than serialized document attributes and supports exact kind/folder/time filters', async () => {
  expect((await list('?q=7319')).items.map(item => item.id).sort()).toEqual([fileId, noteId].sort());
  expect((await list(`?folderId=${folderId}`)).items.map(item => item.id).sort()).toEqual([assetId, noteId].sort());
  expect((await list('?kind=asset&folderId=root')).items.map(item => item.id)).toEqual([orphanId]);
  expect((await list('?q=属性秘密词')).items).toEqual([]);
  expect((await list('?updatedFrom=2026-01-02T12:00:00Z&updatedTo=2026-01-03T12:00:00Z&kind=file')).items.map(item => item.id)).toEqual([fileId]);
  expect((await list('?updatedFrom=2026-01-03T00:00:00Z&updatedTo=2026-01-03T00:00:00.500Z&kind=file')).items.map(item => item.id)).toEqual([fileId]);
  expect((await list(`?folderId=${randomUUID()}`)).items).toEqual([]);
});
it('separates trash and pages all material kinds without duplication', async () => {
  const trash = await list('?trash=1');
  expect(trash.items.map(item => item.id).sort()).toEqual([trashNoteId, trashAssetId].sort());
  const a = await list('?sort=name&limit=2'); const b = await list(`?sort=name&limit=2&offset=${a.nextOffset}`);
  expect(a.nextOffset).toBe(2); expect(b.nextOffset).toBeNull();
  expect(new Set([...a.items, ...b.items].map(item => `${item.kind}:${item.id}`)).size).toBe(4);
});
it('retains an attachment in active materials while any owned parent is active, and matches every real parent folder', async () => {
  const a = randomUUID(); const b = randomUUID(); const folder = randomUUID();
  await pool.query('INSERT INTO folders(id,user_id,name) VALUES($1,$2,$3)', [folder, 'owner', '另一个分组']);
  const doc = JSON.stringify({ type: 'doc', content: [{ type: 'image', attrs: { src: `/api/assets/${assetId}` } }] });
  await pool.query('INSERT INTO notes(id,user_id,title,document,folder_id) VALUES($1,$2,$3,$4,$5)', [a, 'owner', '另一个关联', doc, folder]);
  await pool.query('INSERT INTO notes(id,user_id,title,document,deleted_at) VALUES($1,$2,$3,$4,now())', [b, 'owner', '回收关联', doc]);
  expect((await list(`?kind=asset&folderId=${folder}`)).items.map(item => item.id)).toEqual([assetId]);
  expect((await list(`?kind=asset&folderId=${folder}`)).items[0]?.folderId).toBe(folder);
  expect((await list('?trash=1&kind=asset')).items.map(item => item.id)).not.toContain(assetId);
  expect((await list('?kind=asset')).items.find(item => item.id === assetId)?.locations.map(location => location.id).sort()).toEqual([noteId, a].sort());
});

it('centers keyword excerpts at exact UTF-16 source offsets beyond the first 4000 characters', async () => {
  const id=randomUUID(); const text='😀前文'.repeat(1600)+'命中7319'+'后文'.repeat(400);
  await pool.query("INSERT INTO library_files(id,user_id,name,mime,size,object_key,text,extraction) VALUES($1,'owner','late-hit.txt','text/plain',1,$2,$3,'ready')",[id,randomUUID(),text]);
  const hit=(await list('?q=命中7319')).items.find(item=>item.id===id)!;
  expect(hit.excerpt).toContain('命中7319');
  expect(hit).toMatchObject({hitOffset:text.indexOf('命中7319'),revision:1});
  const offset=(hit as unknown as {excerptOffset:number}).excerptOffset;
  expect(text.slice(offset,offset+hit.excerpt!.length)).toBe(hit.excerpt);
  await pool.query('DELETE FROM library_files WHERE id=$1',[id]);
});

it('uses the same canonical note text as version readers, including tables and Unicode trailing whitespace',async()=>{
  const module=await import('../../../packages/core/src/index.ts');const id=randomUUID();
  const document={type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'😀前段'}]},{type:'table',content:[{type:'tableRow',content:[{type:'tableCell',content:[{type:'paragraph',content:[{type:'text',text:'首列 '}]}]},{type:'tableCell',content:[{type:'paragraph',content:[{type:'text',text:'命中定位'}]}]}]}]},{type:'paragraph',content:[{type:'text',text:'尾部 ﻿'}]}]};
  await pool.query("INSERT INTO notes(id,user_id,title,document) VALUES($1,'owner','canonical note',$2)",[id,JSON.stringify(document)]);
  const canonical=module.documentToText(document);const hit=(await list('?q=命中定位')).items.find(item=>item.id===id)!;
  expect(hit.hitOffset).toBe(canonical.indexOf('命中定位'));expect(hit.excerpt).toBe(canonical.slice(hit.excerptOffset??0,(hit.excerptOffset??0)+500));
  await pool.query('DELETE FROM notes WHERE id=$1',[id]);
});

it('filters favorites and sorts them first',async()=>{
  await pool.query('UPDATE notes SET starred=true WHERE id=$1',[noteId]);
  expect((await list('?starred=1')).items.map(item=>item.id)).toEqual([noteId]);
  expect((await list('?sort=starred')).items[0]?.id).toBe(noteId);
  await pool.query('UPDATE notes SET starred=false WHERE id=$1',[noteId]);
});

it('requires authentication and validates filter bounds without SQL interpolation', async () => {
  expect((await app.inject('/api/materials')).statusCode).toBe(401);
  for (const query of ['?limit=0', '?limit=201', '?sort=updated;DROP%20TABLE%20notes', '?kind=folder', '?folderId=bad', '?updatedFrom=bad', '?offset=-1', '?updatedFrom=2026-01-03T00:00:00Z&updatedTo=2026-01-01T00:00:00Z']) expect((await app.inject({ url: `/api/materials${query}`, headers })).statusCode).toBe(400);
});
