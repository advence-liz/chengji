import { createHash, randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { DomainError } from '../../../packages/core/src/index.ts';
import { transaction } from './store.ts';

const uuid = z.string().uuid();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const filename = z.string().trim().min(1).max(180).refine(value => !/[\\/\p{Cc}]/u.test(value));
const mime = z.string().max(120).regex(/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/);
const partSize = 1024 * 1024;
const maxSize = 128 * partSize;
const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex');
type Extracted = { text: string | null; extraction: 'ready' | 'unavailable'; reason?: string };
type Services = { pool: Pool; directory: string; requireUser(request: FastifyRequest): Promise<string>; extract(bytes: Buffer, name: string, mime: string, signal?: AbortSignal): Promise<Extracted> };

export async function migrateLibraryProcessing(pool: Pool) {
  await pool.query(`ALTER TABLE library_files ADD COLUMN IF NOT EXISTS extraction_reason text;
    CREATE TABLE IF NOT EXISTS library_uploads(user_id text NOT NULL,request_id uuid NOT NULL,status text NOT NULL,fingerprint text,file_id uuid,owner_token uuid,lease_expires_at timestamptz,error text,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(user_id,request_id));
    CREATE TABLE IF NOT EXISTS library_extraction_jobs(file_id uuid PRIMARY KEY REFERENCES library_files(id) ON DELETE CASCADE,user_id text NOT NULL,revision integer NOT NULL,status text NOT NULL,reason text,owner_token uuid,lease_expires_at timestamptz,updated_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS library_upload_sessions(id uuid PRIMARY KEY,user_id text NOT NULL,request_id uuid NOT NULL,manifest jsonb NOT NULL,status text NOT NULL,file_id uuid,owner_token uuid,lease_expires_at timestamptz,expires_at timestamptz NOT NULL DEFAULT now()+interval '24 hours',created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(user_id,request_id));
    CREATE TABLE IF NOT EXISTS library_upload_parts(session_id uuid NOT NULL REFERENCES library_upload_sessions(id) ON DELETE CASCADE,part_index integer NOT NULL,bytes bytea NOT NULL,sha256 text NOT NULL,PRIMARY KEY(session_id,part_index));`);
}

export function createLibraryProcessing({ pool, directory, extract }: Services) {
  const begin = async (userId: string, requestId: string) => transaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-notes:ordinary-upload'),hashtext($1))",[userId]);
    await client.query('INSERT INTO library_uploads(user_id,request_id,status) VALUES($1,$2,\'receiving\') ON CONFLICT DO NOTHING', [userId,requestId]);
    const row = (await client.query('SELECT * FROM library_uploads WHERE user_id=$1 AND request_id=$2 FOR UPDATE', [userId,requestId])).rows[0];
    if (row.status === 'cancelled') throw new DomainError('UPLOAD_CANCELLED','此上传已取消，请使用新的上传请求',409);
    if (row.status === 'completed') return { token: undefined, row };
    if (row.owner_token && new Date(row.lease_expires_at).getTime() > Date.now()) throw new DomainError('UPLOAD_BUSY','此上传正在处理，请查询结果',409);
    const pending=Number((await client.query("SELECT count(*)::int AS count FROM library_uploads WHERE user_id=$1 AND status IN ('receiving','processing') AND lease_expires_at>now()",[userId])).rows[0].count);
    if(pending>=2)throw new DomainError('UPLOAD_BUSY','此账号上传并发已满，请稍后重试',429);
    const token = randomUUID();
    await client.query("UPDATE library_uploads SET status='receiving',owner_token=$3,lease_expires_at=now()+interval '120 seconds',error=NULL,updated_at=now() WHERE user_id=$1 AND request_id=$2", [userId,requestId,token]);
    return { token, row };
  });
  const save = async (userId: string, requestId: string, bytes: Buffer, name: string, contentType: string, suppliedToken?: string) => {
    const { token, row } = suppliedToken ? { token: suppliedToken, row: undefined } : await begin(userId,requestId);
    const fingerprint = digest(Buffer.concat([Buffer.from(JSON.stringify([name,contentType])), bytes]));
    if (!token) {
      if (row.fingerprint !== fingerprint) throw new DomainError('UPLOAD_CONFLICT','相同上传请求不能更换原件',409);
      const saved = (await pool.query('SELECT * FROM library_files WHERE id=$1 AND user_id=$2', [row.file_id,userId])).rows[0];
      if (!saved) throw new DomainError('NOT_FOUND','上传原件已删除',404);
      return saved;
    }
    const key = randomUUID(); const path = join(directory,key); let committed = false;
    try {
      const active = await pool.query("UPDATE library_uploads SET status='processing',fingerprint=$4,updated_at=now() WHERE user_id=$1 AND request_id=$2 AND owner_token=$3 AND status='receiving' AND lease_expires_at>now() AND (fingerprint IS NULL OR fingerprint=$4) RETURNING request_id", [userId,requestId,token,fingerprint]);
      if (!active.rowCount) {
        const current=(await pool.query('SELECT fingerprint FROM library_uploads WHERE user_id=$1 AND request_id=$2',[userId,requestId])).rows[0];
        if(current?.fingerprint&&current.fingerprint!==fingerprint)throw new DomainError('UPLOAD_CONFLICT','相同上传请求不能更换原件',409);
        throw new DomainError('UPLOAD_CANCELLED','上传已取消或中断，请查询结果',409);
      }
      const extracted = await extract(bytes,name,contentType,AbortSignal.timeout(30_000));
      await writeFile(path,bytes,{flag:'wx',mode:0o600});
      const saved = await transaction(pool,async client => {
        const permit = await client.query("SELECT * FROM library_uploads WHERE user_id=$1 AND request_id=$2 AND owner_token=$3 AND status='processing' AND lease_expires_at>now() FOR UPDATE", [userId,requestId,token]);
        if (!permit.rowCount) throw new DomainError('UPLOAD_CANCELLED','上传已取消或中断，原件未入库',409);
        const id=randomUUID();
        const file=(await client.query("INSERT INTO library_files(id,user_id,name,mime,size,object_key,text,extraction,extraction_reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *",[id,userId,name,contentType,bytes.length,key,extracted.text,extracted.extraction,extracted.reason??(extracted.extraction==='unavailable'?'此格式暂不支持正文提取':null)])).rows[0];
        await client.query('INSERT INTO library_file_versions(file_id,revision,name,mime,size,object_key,text,extraction) VALUES($1,1,$2,$3,$4,$5,$6,$7)',[id,name,contentType,bytes.length,key,extracted.text,extracted.extraction]);
        await client.query("UPDATE library_uploads SET status='completed',file_id=$3,owner_token=NULL,lease_expires_at=NULL,updated_at=now() WHERE user_id=$1 AND request_id=$2",[userId,requestId,id]);
        return file;
      });
      committed=true; return saved;
    } catch(error) {
      await pool.query("UPDATE library_uploads SET status='failed',error='上传处理失败，请核查后重试',owner_token=NULL,lease_expires_at=NULL,updated_at=now() WHERE user_id=$1 AND request_id=$2 AND owner_token=$3 AND status<>'cancelled'",[userId,requestId,token]);
      throw error;
    } finally { if(!committed) await rm(path,{force:true}); }
  };
  let activeExtractions=0;
  const reextract = async (userId: string, fileId: string, revision: number) => {
    if(activeExtractions>=2)throw new DomainError('EXTRACTION_BUSY','解析并发已满，请稍后重试',429);
    activeExtractions++;
    try {
    const token=randomUUID();
    const file=await transaction(pool,async client=>{
      await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-notes:extraction-queue'))");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-notes:extraction'),hashtext($1))",[fileId]);
      const source=(await client.query('SELECT * FROM library_files WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE',[fileId,userId])).rows[0];
      if(!source) throw new DomainError('NOT_FOUND','资料不存在',404);
      if(Number(source.revision)!==revision) throw new DomainError('REVISION_CONFLICT','资料已更新，请重新加载',409);
      await client.query('INSERT INTO library_extraction_jobs(file_id,user_id,revision,status) VALUES($1,$2,$3,\'queued\') ON CONFLICT DO NOTHING',[fileId,userId,revision]);
      const job=(await client.query('SELECT * FROM library_extraction_jobs WHERE file_id=$1 FOR UPDATE',[fileId])).rows[0];
      if(job.status==='running' && new Date(job.lease_expires_at).getTime()>Date.now()) return null;
      const occupied=Number((await client.query("SELECT count(*)::int AS count FROM library_extraction_jobs WHERE status='running' AND lease_expires_at>now()",[])).rows[0].count);
      if(occupied>=2)throw new DomainError('EXTRACTION_BUSY','解析队列并发已满，请稍后重试',429);
      await client.query("UPDATE library_extraction_jobs SET revision=$2,status='running',reason=NULL,owner_token=$3,lease_expires_at=now()+interval '40 seconds',updated_at=now() WHERE file_id=$1",[fileId,revision,token]);
      return source;
    });
    if(!file) return {status:'running'};
    let result: Extracted;
    try { result=Number(file.size)>20*1024*1024?{text:null,extraction:'unavailable',reason:'原件超过 20 MB 文本提取上限'}:await extract(await readFile(join(directory,uuid.parse(file.object_key))),String(file.name),String(file.mime),AbortSignal.timeout(30_000)); }
    catch { result={text:null,extraction:'unavailable',reason:'无法读取或解析原件，请重试'}; }
    return await transaction(pool,async client=>{
      await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-notes:extraction'),hashtext($1))",[fileId]);
      const live=await client.query("SELECT file_id FROM library_extraction_jobs WHERE file_id=$1 AND owner_token=$2 AND lease_expires_at>now() FOR UPDATE",[fileId,token]);
      if(!live.rowCount) throw new DomainError('EXTRACTION_INTERRUPTED','解析任务已中断，可重试',409);
      const status=result.extraction==='ready'?'completed':'failed'; const reason=result.reason??(status==='failed'?'此格式暂不支持正文提取':null);
      const current = (await client.query('SELECT * FROM library_files WHERE id=$1 AND user_id=$2 AND revision=$3 AND deleted_at IS NULL FOR UPDATE', [fileId,userId,revision])).rows[0];
      if (!current) throw new DomainError('REVISION_CONFLICT','解析期间资料已更新，未覆盖新资料',409);
      // A failed retry must not erase a previously readable representation. A changed
      // successful parse gets its own revision; cited historical text is never updated.
      const preserve = status === 'failed' && current.extraction === 'ready';
      const text = preserve ? current.text : result.text;
      const extraction = preserve ? current.extraction : result.extraction;
      const changed = text !== current.text || extraction !== current.extraction;
      const snapshot = () => client.query(`INSERT INTO library_file_versions(file_id,revision,name,mime,size,object_key,text,extraction,created_at)
        SELECT id,revision,name,mime,size,object_key,text,extraction,updated_at FROM library_files WHERE id=$1 AND user_id=$2
        ON CONFLICT(file_id,revision) DO NOTHING`, [fileId,userId]);
      await snapshot();
      if (changed && Number((await client.query('SELECT count(*)::int AS count FROM library_file_versions WHERE file_id=$1', [fileId])).rows[0].count) >= 100) throw new DomainError('FILE_VERSION_LIMIT', '此资料已达 100 个历史版本，请另存为新资料', 409);
      const updated=await client.query('UPDATE library_files SET text=$3,extraction=$4,extraction_reason=$5,revision=revision+$7,updated_at=CASE WHEN $7=1 THEN now() ELSE updated_at END WHERE id=$1 AND user_id=$2 AND revision=$6 AND deleted_at IS NULL RETURNING revision',[fileId,userId,text,extraction,reason,revision,changed ? 1 : 0]);
      if(!updated.rowCount) throw new DomainError('REVISION_CONFLICT','解析期间资料已更新，未覆盖新资料',409);
      await client.query("DELETE FROM semantic_chunks WHERE user_id=$1 AND kind='file' AND source_id=$2",[userId,fileId]);
      await client.query("DELETE FROM semantic_sources WHERE user_id=$1 AND kind='file' AND source_id=$2",[userId,fileId]);
      await snapshot();
      const nextRevision = Number(updated.rows[0].revision);
      await client.query('UPDATE library_extraction_jobs SET status=$3,reason=$4,revision=$5,owner_token=NULL,lease_expires_at=NULL,updated_at=now() WHERE file_id=$1 AND owner_token=$2',[fileId,token,status,reason,nextRevision]);
      return {status,reason,revision:nextRevision};
    });
    }finally{activeExtractions--;}
  };
  return {begin,save,reextract};
}

export function registerLibraryProcessing(app: FastifyInstance,services: Services,processing: ReturnType<typeof createLibraryProcessing>,mapFile:(row:Record<string,unknown>)=>unknown) {
  const {pool,requireUser}=services;
  app.get('/api/library/uploads/:id',async request=>{
    const userId=await requireUser(request); const requestId=uuid.parse((request.params as {id:string}).id);
    const result=await pool.query("SELECT CASE WHEN status IN ('receiving','processing') AND lease_expires_at<=now() THEN 'unknown' ELSE status END AS status,file_id AS \"fileId\",error,updated_at AS \"updatedAt\",CASE WHEN status='completed' THEN 1 ELSE NULL END AS progress FROM library_uploads WHERE user_id=$1 AND request_id=$2",[userId,requestId]);
    if(!result.rowCount) throw new DomainError('NOT_FOUND','上传记录不存在',404); return result.rows[0];
  });
  app.delete('/api/library/uploads/:id',async request=>{
    const userId=await requireUser(request);const requestId=uuid.parse((request.params as {id:string}).id);
    return transaction(pool,async client=>{
      const session=(await client.query('SELECT id FROM library_upload_sessions WHERE user_id=$1 AND request_id=$2 FOR UPDATE',[userId,requestId])).rows[0];
      if(session)await client.query("INSERT INTO library_uploads(user_id,request_id,status) VALUES($1,$2,'cancelled') ON CONFLICT DO NOTHING",[userId,requestId]);
      const result=await client.query("UPDATE library_uploads SET status=CASE WHEN status='completed' THEN status ELSE 'cancelled' END,owner_token=NULL,lease_expires_at=NULL,updated_at=now() WHERE user_id=$1 AND request_id=$2 RETURNING status,file_id AS \"fileId\"",[userId,requestId]);
      if(!result.rowCount) throw new DomainError('NOT_FOUND','上传记录不存在',404);
      if(session){await client.query('UPDATE library_upload_sessions SET status=$2,file_id=$3,owner_token=NULL WHERE id=$1',[session.id,result.rows[0].status,result.rows[0].fileId]);await client.query('DELETE FROM library_upload_parts WHERE session_id=$1',[session.id]);}
      return result.rows[0];
    });
  });
  app.post('/api/library/files/:id/extraction',async request=>{
    const userId=await requireUser(request);const fileId=uuid.parse((request.params as {id:string}).id);
    const input=z.object({baseRevision:z.number().int().positive()}).strict().parse(request.body);
    return processing.reextract(userId,fileId,input.baseRevision);
  });
  app.get('/api/library/files/:id/extraction',async request=>{
    const userId=await requireUser(request);const id=uuid.parse((request.params as {id:string}).id);
    const result=await pool.query("SELECT f.revision,COALESCE(j.status,CASE WHEN f.extraction='ready' THEN 'completed' ELSE 'failed' END) AS status,COALESCE(j.reason,f.extraction_reason) AS reason FROM library_files f LEFT JOIN library_extraction_jobs j ON j.file_id=f.id WHERE f.id=$1 AND f.user_id=$2",[id,userId]);
    if(!result.rowCount) throw new DomainError('NOT_FOUND','资料不存在',404);return result.rows[0];
  });
  const manifest=z.object({requestId:uuid,name:filename,mime,size:z.number().int().min(1).max(maxSize),sha256:hash}).strict();
  const sessionParams=z.object({id:uuid});
  const owned=async(userId:string,id:string)=>{
    const row=(await pool.query('SELECT * FROM library_upload_sessions WHERE id=$1 AND user_id=$2',[id,userId])).rows[0];
    if(!row) throw new DomainError('NOT_FOUND','上传会话不存在',404);
    if(new Date(row.expires_at).getTime()<=Date.now() && row.status!=='completed') throw new DomainError('UPLOAD_EXPIRED','上传会话已过期',410);return row;
  };
  app.post('/api/library/upload-sessions',async(request,reply)=>{
    const userId=await requireUser(request);const input=manifest.parse(request.body);
    const result=await transaction(pool,async client=>{
      await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-notes:upload-sessions'),hashtext($1))",[userId]);
      await client.query("DELETE FROM library_upload_parts WHERE session_id IN (SELECT id FROM library_upload_sessions WHERE expires_at<=now() OR status IN ('cancelled','completed'))");
      const previous=(await client.query('SELECT * FROM library_upload_sessions WHERE user_id=$1 AND request_id=$2',[userId,input.requestId])).rows[0];
      if(previous){if(JSON.stringify(previous.manifest)!==JSON.stringify(input) && digest(Buffer.from(JSON.stringify(Object.entries(previous.manifest).sort())))!==digest(Buffer.from(JSON.stringify(Object.entries(input).sort())))) throw new DomainError('UPLOAD_CONFLICT','相同请求不能更换上传清单',409);return previous;}
      const pending=(await client.query("SELECT count(*)::int AS count FROM library_upload_sessions WHERE user_id=$1 AND status IN ('receiving','assembling') AND expires_at>now()",[userId])).rows[0].count;
      if(pending>=2) throw new DomainError('UPLOAD_BUSY','最多同时保留两个上传会话',429);
      return (await client.query("INSERT INTO library_upload_sessions(id,user_id,request_id,manifest,status) VALUES($1,$2,$3,$4,'receiving') RETURNING *",[randomUUID(),userId,input.requestId,JSON.stringify(input)])).rows[0];
    });return reply.code(201).send({id:result.id,status:result.status,partSize,expiresAt:result.expires_at});
  });
  app.get('/api/library/upload-sessions/:id',async request=>{
    const userId=await requireUser(request);const {id}=sessionParams.parse(request.params);const row=await owned(userId,id);
    const parts=await pool.query('SELECT part_index,octet_length(bytes) AS size,sha256 FROM library_upload_parts WHERE session_id=$1 ORDER BY part_index',[id]);
    return {id,status:row.status,manifest:row.manifest,partSize,parts:parts.rows,receivedBytes:parts.rows.reduce((sum,item)=>sum+Number(item.size),0),fileId:row.file_id,expiresAt:row.expires_at};
  });
  app.put('/api/library/upload-sessions/:id/parts/:index',{bodyLimit:2*partSize},async request=>{
    const userId=await requireUser(request);const {id,index}=sessionParams.extend({index:z.coerce.number().int().min(0).max(127)}).parse(request.params);
    const input=z.object({base64:z.string().max(Math.ceil(partSize/3)*4),sha256:hash}).strict().parse(request.body);const bytes=Buffer.from(input.base64,'base64');
    if(bytes.toString('base64')!==input.base64 || digest(bytes)!==input.sha256) throw new DomainError('UPLOAD_CHECKSUM','分片编码或校验失败',409);
    await transaction(pool,async client=>{
      const row=(await client.query('SELECT * FROM library_upload_sessions WHERE id=$1 AND user_id=$2 FOR UPDATE',[id,userId])).rows[0];
      if(!row) throw new DomainError('NOT_FOUND','上传会话不存在',404);
      if(new Date(row.expires_at).getTime()<=Date.now()) throw new DomainError('UPLOAD_EXPIRED','上传会话已过期',410);
      if(row.status!=='receiving') throw new DomainError('UPLOAD_STATE','此上传不能接收分片',409);
      const size=Number(row.manifest.size);const expected=Math.min(partSize,size-index*partSize);
      if(expected<=0||bytes.length!==expected) throw new DomainError('UPLOAD_PART_SIZE','分片大小与清单不一致',409);
      const old=(await client.query('SELECT sha256 FROM library_upload_parts WHERE session_id=$1 AND part_index=$2',[id,index])).rows[0];
      if(old&&old.sha256!==input.sha256) throw new DomainError('UPLOAD_CONFLICT','同一分片不能更换字节',409);
      await client.query('INSERT INTO library_upload_parts(session_id,part_index,bytes,sha256) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[id,index,bytes,input.sha256]);
    });return {index,size:bytes.length,sha256:input.sha256};
  });
  app.delete('/api/library/upload-sessions/:id',async request=>{
    const userId=await requireUser(request);const {id}=sessionParams.parse(request.params);await owned(userId,id);
    return transaction(pool,async client=>{
      const row=(await client.query('SELECT * FROM library_upload_sessions WHERE id=$1 AND user_id=$2 FOR UPDATE',[id,userId])).rows[0];
      await client.query("INSERT INTO library_uploads(user_id,request_id,status) VALUES($1,$2,'cancelled') ON CONFLICT(user_id,request_id) DO NOTHING",[userId,row.request_id]);
      const upload=(await client.query("UPDATE library_uploads SET status=CASE WHEN status='completed' THEN status ELSE 'cancelled' END,owner_token=NULL,lease_expires_at=NULL WHERE user_id=$1 AND request_id=$2 RETURNING status,file_id",[userId,row.request_id])).rows[0];
      const status=upload.status==='completed'?'completed':'cancelled';
      await client.query('UPDATE library_upload_sessions SET status=$3,file_id=$4,owner_token=NULL WHERE id=$1 AND user_id=$2',[id,userId,status,upload.file_id]);
      await client.query('DELETE FROM library_upload_parts WHERE session_id=$1',[id]);return {status,fileId:upload.file_id};
    });
  });
  let assembling=0;
  app.post('/api/library/upload-sessions/:id/complete',async(request,reply)=>{
    const userId=await requireUser(request);const {id}=sessionParams.parse(request.params);const initial=await owned(userId,id);
    if(initial.status==='completed'){const file=(await pool.query('SELECT * FROM library_files WHERE id=$1 AND user_id=$2',[initial.file_id,userId])).rows[0];if(!file) throw new DomainError('NOT_FOUND','原件已删除',404);return reply.code(201).send(mapFile(file));}
    if(assembling>=2) throw new DomainError('UPLOAD_BUSY','上传合并并发已满',429);assembling++;
    const token=randomUUID();
    try{
      const row=await transaction(pool,async client=>{
        const session=(await client.query('SELECT * FROM library_upload_sessions WHERE id=$1 AND user_id=$2 FOR UPDATE',[id,userId])).rows[0];
        if(!session||session.status==='cancelled') throw new DomainError('UPLOAD_CANCELLED','上传已取消',409);
        if(session.status==='assembling'&&new Date(session.lease_expires_at).getTime()>Date.now()) throw new DomainError('UPLOAD_BUSY','上传正在合并',409);
        await client.query("UPDATE library_upload_sessions SET status='assembling',owner_token=$2,lease_expires_at=now()+interval '120 seconds' WHERE id=$1",[id,token]);return session;
      });
      const parts=(await pool.query('SELECT part_index,bytes,sha256 FROM library_upload_parts WHERE session_id=$1 ORDER BY part_index',[id])).rows;
      if(parts.length!==Math.ceil(row.manifest.size/partSize)||parts.some((part,index)=>Number(part.part_index)!==index||digest(Buffer.from(part.bytes))!==part.sha256)) throw new DomainError('UPLOAD_INCOMPLETE','分片缺失或损坏，请续传',409);
      const bytes=Buffer.concat(parts.map(part=>Buffer.from(part.bytes)));
      if(bytes.length!==row.manifest.size||digest(bytes)!==row.manifest.sha256) throw new DomainError('UPLOAD_CHECKSUM','原件校验失败',409);
      const file=await processing.save(userId,row.request_id,bytes,row.manifest.name,row.manifest.mime);
      await transaction(pool,async client=>{
        await client.query("UPDATE library_upload_sessions SET status='completed',file_id=$3,owner_token=NULL,lease_expires_at=NULL WHERE id=$1 AND owner_token=$2",[id,token,file.id]);
        await client.query('DELETE FROM library_upload_parts WHERE session_id=$1',[id]);
      });return reply.code(201).send(mapFile(file));
    }catch(error){await pool.query("UPDATE library_upload_sessions SET status='receiving',owner_token=NULL,lease_expires_at=NULL WHERE id=$1 AND owner_token=$2 AND status='assembling'",[id,token]);throw error;}finally{assembling--;}
  });
}
