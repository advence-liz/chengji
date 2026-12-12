import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import type { LibraryFile, FileProvenance } from '../../../packages/core/src/library.ts';
import { DomainError } from '../../../packages/core/src/index.ts';
import type { SandboxFile } from '../../../packages/agent/src/script-sandbox.ts';
import { transaction } from './store.ts';

export type GeneratedFileInput = SandboxFile & { folderId?: string | null };
const fileTypes: Record<string, string> = { md: 'text/markdown', txt: 'text/plain', csv: 'text/csv', json: 'application/json', html: 'text/html', svg: 'image/svg+xml' };
const outputSchema = z.array(z.object({
  name: z.string().min(1).max(180).refine(name => !/[\\/\p{Cc}]/u.test(name)),
  mime: z.string(), text: z.string().max(1024 * 1024), folderId: z.string().uuid().nullable().optional(),
}).strict().refine(file => Object.hasOwn(fileTypes, file.name.split('.').at(-1)!) && fileTypes[file.name.split('.').at(-1)!] === file.mime)).max(5);
export async function migrateGeneratedFiles(pool: Pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS library_generated_previews(user_id text NOT NULL,request_id uuid NOT NULL,fingerprint text NOT NULL,files jsonb NOT NULL,expires_at timestamptz NOT NULL DEFAULT now()+interval '7 days',PRIMARY KEY(user_id,request_id))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS library_generated_receipts (
    user_id text NOT NULL, request_id uuid NOT NULL, fingerprint text NOT NULL,
    files jsonb, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(user_id,request_id)
  )`);
  await pool.query('CREATE TABLE IF NOT EXISTS library_read_sources(user_id text NOT NULL,request_id uuid NOT NULL,kind text NOT NULL,source_id uuid NOT NULL,revision integer NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(user_id,request_id,kind,source_id,revision))');
  await pool.query('CREATE TABLE IF NOT EXISTS library_file_provenance(file_id uuid PRIMARY KEY REFERENCES library_files(id) ON DELETE CASCADE,user_id text NOT NULL,provenance jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now())');
}
export async function previewGeneratedFiles(pool: Pool, userId: string, requestId: string, outputs: SandboxFile[]) {
  const request=z.string().uuid().parse(requestId); const files=outputSchema.parse(outputs);
  if (!files.length) return [];
  const encoded=JSON.stringify(files);if(Buffer.byteLength(encoded)>1024*1024)throw new DomainError('SCRIPT_OUTPUT_LIMIT','成果总量不能超过 1 MB');
  const fingerprint=createHash('sha256').update(encoded).digest('hex');
  const expiresAt=await transaction(pool,async client=>{
    await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-notes:generated-previews'),hashtext($1))",[userId]);
    await client.query("UPDATE library_generated_previews SET files='[]'::jsonb WHERE user_id=$1 AND expires_at<=now() AND files<>'[]'::jsonb",[userId]);
    const existing=(await client.query('SELECT fingerprint,expires_at FROM library_generated_previews WHERE user_id=$1 AND request_id=$2',[userId,request])).rows[0];
    if(existing){if(existing.fingerprint!==fingerprint)throw new DomainError('GENERATED_CONFLICT','相同请求已有不同预览，未替换旧成果',409);return existing.expires_at;}
    if(Number((await client.query('SELECT count(*)::int AS count FROM library_generated_previews WHERE user_id=$1 AND expires_at>now()',[userId])).rows[0].count)>=100)throw new DomainError('GENERATED_PREVIEW_LIMIT','未保存成果预览已达到 100 个请求，请等待过期后再生成',409);
    return (await client.query('INSERT INTO library_generated_previews(user_id,request_id,fingerprint,files) VALUES($1,$2,$3,$4) RETURNING expires_at',[userId,request,fingerprint,encoded])).rows[0].expires_at;
  });
  return files.map((file,index)=>({name:file.name,mime:file.mime,text:file.text.slice(0,1000),truncated:file.text.length>1000,previewId:request,index,expiresAt:new Date(expiresAt).toISOString()}));
}

export function registerGeneratedPreviewRoutes(app: FastifyInstance, {pool,requireUser}:{pool:Pool;requireUser(request:FastifyRequest):Promise<string>}) {
  const params=z.object({previewId:z.string().uuid(),index:z.coerce.number().int().min(0).max(4)}).strict();
  for(const download of [false,true])app.get(`/api/library/generated-previews/:previewId/:index${download?'/content':''}`,async(request,reply)=>{
    const userId=await requireUser(request);const {previewId,index}=params.parse(request.params);
    const row=(await pool.query('SELECT files,expires_at FROM library_generated_previews WHERE user_id=$1 AND request_id=$2 AND expires_at>now()',[userId,previewId])).rows[0];
    const file=(row?.files as SandboxFile[]|undefined)?.[index];if(!file)throw new DomainError('NOT_FOUND','完整成果预览不存在或已过期；不会用其它成果替换',404);
    reply.header('cache-control','private, no-store').header('x-content-type-options','nosniff');
    return download?reply.type('application/octet-stream').header('content-disposition',`attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`).send(file.text):{...file,previewId,index,truncated:false,expiresAt:new Date(row.expires_at).toISOString()};
  });
}

export async function recordGeneratedSource(pool:Pool,userId:string,requestId:string,source:FileProvenance['sources'][number]) {
  const request=z.string().uuid().parse(requestId);const input=z.object({kind:z.enum(['note','file']),id:z.string().uuid(),revision:z.number().int().positive()}).strict().parse(source);
  await transaction(pool,async client=>{
    await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-notes:read-sources'),hashtext($1))",[`${userId}:${request}`]);
    const table=input.kind==='note'?'notes':'library_files';const versions=input.kind==='note'?'note_versions':'library_file_versions';const key=input.kind==='note'?'note_id':'file_id';
    if(!(await client.query(`SELECT s.id FROM ${table} s WHERE s.user_id=$1 AND s.id=$2 AND (s.revision=$3 OR EXISTS(SELECT 1 FROM ${versions} v WHERE v.${key}=s.id AND v.revision=$3))`,[userId,input.id,input.revision])).rowCount)throw new DomainError('NOT_FOUND','已读取来源或版本不存在',404);
    const existing=await client.query('SELECT source_id FROM library_read_sources WHERE user_id=$1 AND request_id=$2 AND kind=$3 AND source_id=$4 AND revision=$5',[userId,request,input.kind,input.id,input.revision]);if(existing.rowCount)return;
    const count=Number((await client.query('SELECT count(*)::int AS count FROM library_read_sources WHERE user_id=$1 AND request_id=$2',[userId,request])).rows[0].count);
    if(count>=100)throw new DomainError('SOURCE_LIMIT','此请求来源版本超过 100 项，请缩小任务范围',409);
    await client.query('INSERT INTO library_read_sources(user_id,request_id,kind,source_id,revision) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',[userId,request,input.kind,input.id,input.revision]);
  });
}
export async function listGeneratedSources(pool:Pool|PoolClient,userId:string,requestId:string):Promise<FileProvenance['sources']> {
  const result=await pool.query('SELECT kind,source_id AS id,revision FROM library_read_sources WHERE user_id=$1 AND request_id=$2 ORDER BY created_at,kind,source_id,revision LIMIT 100',[userId,z.string().uuid().parse(requestId)]);
  return result.rows.map(row=>({kind:row.kind,id:String(row.id),revision:Number(row.revision)}));
}
export async function saveGeneratedFiles(pool: Pool, dataDir: string, userId: string, requestId: string, outputs: GeneratedFileInput[], signal?: AbortSignal, binding?: { id: string; token: string }, provenance?: Omit<FileProvenance,'requestId'|'sources'> & {sources?:FileProvenance['sources']}): Promise<LibraryFile[]> {
  signal?.throwIfAborted();
  const request = z.string().uuid().parse(requestId);
  const files = outputSchema.parse(outputs).map(file => ({ ...file, folderId: file.folderId ?? null }));
  const encoded = JSON.stringify(files);
  if (Buffer.byteLength(encoded) > 1024 * 1024) throw new DomainError('SCRIPT_OUTPUT_LIMIT', '成果总量不能超过 1 MB');
  const sources=provenance?.sources??[];
  const uniqueSources=[...new Map(sources.map(source=>[`${source.kind}:${source.id}:${source.revision}`,source])).values()];
  const preparedLineage = z.object({requestId:z.string().uuid(),runId:z.string().uuid().optional(),messageId:z.string().uuid().optional(),sources:z.array(z.object({kind:z.enum(['note','file']),id:z.string().uuid(),revision:z.number().int().positive()}).strict()).max(100),parentFileId:z.string().uuid().optional()}).strict().parse({requestId:request,...(binding?{runId:binding.id}:{}),...provenance,sources:uniqueSources});
  const fingerprint = createHash('sha256').update(encoded).digest('hex');
  const directory = join(resolve(dataDir), 'library');
  const written: string[] = [];
  let committed = false;
  try {
    const result = await transaction(pool, async client => {
      signal?.throwIfAborted();
      if (binding && !(await client.query("SELECT id FROM agent_runs WHERE id=$1 AND user_id=$2 AND request_id=$4 AND owner_token=$3 AND status='running' AND lease_expires_at>now() FOR SHARE", [binding.id, userId, binding.token, request])).rowCount) throw new DomainError('RUN_LEASE_LOST', '任务已取消或失去执行权限，成果未保存', 409);
      const scoped = (await client.query('SELECT options FROM agent_turn_options WHERE user_id=$1 AND request_id=$2 FOR SHARE', [userId,request])).rows[0]?.options as {materialScope?:'library'|'selected';contextFolderIds?:string[];contextFileIds?:string[]}|undefined;
      if(scoped?.materialScope==='selected') {
        const descendants=await client.query(`WITH RECURSIVE scope AS (
          SELECT id FROM folders WHERE user_id=$1 AND id=ANY($2::uuid[])
          UNION SELECT f.id FROM folders f JOIN scope s ON f.parent_id=s.id WHERE f.user_id=$1
        ) SELECT id FROM scope LIMIT 501`,[userId,scoped.contextFolderIds??[]]);
        if(descendants.rows.length>500)throw new DomainError('MATERIAL_SCOPE_LIMIT','所选目录范围过大，请缩小范围',400);
        const folders=new Set(descendants.rows.map(row=>String(row.id)));
        for(const file of files)if(file.folderId===null||!folders.has(file.folderId))throw new DomainError('MATERIAL_SCOPE_DENIED','成果保存目录不在本轮授权范围',403);
        if(preparedLineage.parentFileId) {
          const parent=(await client.query('SELECT folder_id FROM library_files WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL',[preparedLineage.parentFileId,userId])).rows[0];
          if(!parent||(!(scoped.contextFileIds??[]).includes(preparedLineage.parentFileId)&&!folders.has(String(parent.folder_id))))throw new DomainError('MATERIAL_SCOPE_DENIED','父成果不在本轮授权范围',403);
        }
      }
      await client.query('INSERT INTO library_generated_receipts(user_id,request_id,fingerprint) VALUES($1,$2,$3) ON CONFLICT(user_id,request_id) DO NOTHING', [userId, request, fingerprint]);
      const receipt = (await client.query('SELECT fingerprint,files FROM library_generated_receipts WHERE user_id=$1 AND request_id=$2 FOR UPDATE', [userId, request])).rows[0];
      signal?.throwIfAborted();
      if (receipt.fingerprint !== fingerprint) throw new DomainError('GENERATED_CONFLICT', '相同请求已有不同成果，请创建新的执行请求', 409);
      if (receipt.files !== null) return receipt.files as LibraryFile[];
      await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-notes:read-sources'),hashtext($1))",[`${userId}:${request}`]);
      const actualSources=[...new Map([...preparedLineage.sources,...await listGeneratedSources(client,userId,request)].map(source=>[`${source.kind}:${source.id}:${source.revision}`,source])).values()];
      if(actualSources.length>100)throw new DomainError('SOURCE_LIMIT','成果来源版本超过 100 项，请缩小任务范围',409);
      const lineage={...preparedLineage,sources:actualSources};
      if(lineage.runId && !(await client.query('SELECT id FROM agent_runs WHERE id=$1 AND user_id=$2 AND request_id=$3',[lineage.runId,userId,request])).rowCount) throw new DomainError('NOT_FOUND','生成任务不存在',404);
      if(lineage.messageId && !(await client.query('SELECT m.id FROM agent_messages m JOIN agent_conversations c ON c.id=m.conversation_id WHERE m.id=$1 AND c.user_id=$2 AND m.request_id=$3',[lineage.messageId,userId,request])).rowCount) throw new DomainError('NOT_FOUND','生成消息不存在',404);
      if(lineage.parentFileId && !(await client.query('SELECT id FROM library_files WHERE id=$1 AND user_id=$2',[lineage.parentFileId,userId])).rowCount) throw new DomainError('NOT_FOUND','父成果不存在',404);
      for(const source of lineage.sources){
        const table=source.kind==='note'?'notes':'library_files';const versions=source.kind==='note'?'note_versions':'library_file_versions';const key=source.kind==='note'?'note_id':'file_id';
        if(!(await client.query(`SELECT s.id FROM ${table} s WHERE s.id=$1 AND s.user_id=$2 AND (s.revision=$3 OR EXISTS(SELECT 1 FROM ${versions} v WHERE v.${key}=s.id AND v.revision=$3))`,[source.id,userId,source.revision])).rowCount) throw new DomainError('NOT_FOUND','生成来源或其版本不存在',404);
      }
      for (const folderId of new Set(files.map(file => file.folderId))) if (folderId && !(await client.query('SELECT id FROM folders WHERE id=$1 AND user_id=$2 FOR KEY SHARE', [folderId, userId])).rowCount) throw new DomainError('NOT_FOUND', '成果存放目录不存在', 404);
      signal?.throwIfAborted();
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const saved: LibraryFile[] = [];
      for (const file of files) {
        signal?.throwIfAborted();
        const id = randomUUID(); const key = randomUUID(); const path = join(directory, key);
        const handle = await open(path, 'wx', 0o600);
        written.push(path);
        try { await handle.writeFile(file.text, { signal }); }
        finally { await handle.close(); }
        const result = await client.query('INSERT INTO library_files(id,user_id,name,mime,size,object_key,folder_id,text,extraction) VALUES($1,$2,$3,$4,$5,$6,$7,$8,\'ready\') RETURNING *', [id, userId, file.name, file.mime, Buffer.byteLength(file.text), key, file.folderId, file.text]);
        const row = result.rows[0];
        await client.query('INSERT INTO library_file_versions(file_id,revision,name,mime,size,object_key,text,extraction,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[id,row.revision,file.name,file.mime,row.size,key,file.text,'ready',row.updated_at]);
        await client.query('INSERT INTO library_file_provenance(file_id,user_id,provenance) VALUES($1,$2,$3)',[id,userId,JSON.stringify(lineage)]);
        saved.push({ id, starred: false, provenance:lineage, name: file.name, mime: file.mime, size: Number(row.size), folderId: file.folderId, text: file.text, extraction: 'ready', revision: Number(row.revision), createdAt: new Date(row.created_at as Date).toISOString(), updatedAt: new Date(row.updated_at as Date).toISOString(), deletedAt: null });
      }
      await client.query('UPDATE library_generated_receipts SET files=$1 WHERE user_id=$2 AND request_id=$3', [JSON.stringify(saved), userId, request]);
      signal?.throwIfAborted();
      return saved;
    }, signal);
    committed = true;
    return result;
  } finally { if (!committed) for (const path of written) await rm(path, { force: true }); }
}
