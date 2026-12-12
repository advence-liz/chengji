import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { documentToText, DomainError, type DocumentNode } from '../../../packages/core/src/index.ts';
import { transaction } from './store.ts';

export const semanticModel = 'multilingual-minilm-q8:2c4055b12046f11709e9df2c122e59ffbdc2f900';
export const semanticLicenseHash = 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30';
export const semanticModelFiles: Readonly<Record<string, string>> = {
  LICENSE: semanticLicenseHash,
  'config.json': '05b570bff786faa5c4604152aa16f19f77ed6dfc31e47dd0f3dd987078693ac7',
  'tokenizer_config.json': '3f5961b9ac86288cccdb97f32fb848d6187c78e1603958c53f3ea1f296b7d8a2',
  'special_tokens_map.json': '06e405a36dfe4b9604f484f6a1e619af1a7f7d09e34a8555eb0b77b66318067f',
  'tokenizer.json': 'b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441',
  'onnx/model_quantized.onnx': '66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc',
};
export type SemanticEmbedder = (texts: string[], signal: AbortSignal) => Promise<number[][]>;
export type SemanticInput = { q: string; kind?: 'note' | 'file'; folderId?: string | null; limit?: number; updatedFrom?: string; updatedTo?: string; allowedSources?: {kind:'note'|'file';id:string}[] };
export type SemanticPage = { mode: 'semantic'; model: string; items: { source: { kind: 'note' | 'file'; id: string; title: string; revision: number }; text: string; offset: number; nextOffset: number | null; score: number }[]; index: { state: 'ready' | 'partial'; indexedSources: number; pendingSources: number; limited: boolean; candidateTruncated: boolean; candidateLimit: number; eligibleSources: number; unavailableFiles: number; coverage: string } };
const inputSchema = z.object({ q: z.string().trim().min(1).max(200), kind: z.enum(['note', 'file']).optional(), folderId: z.string().uuid().nullable().optional(), limit: z.number().int().min(1).max(20).default(10), allowedSources:z.array(z.object({kind:z.enum(['note','file']),id:z.string().uuid()}).strict()).max(500).optional(), updatedFrom: z.iso.datetime().optional(), updatedTo: z.iso.datetime().optional() }).strict().refine(value => !value.updatedFrom || !value.updatedTo || Date.parse(value.updatedFrom) <= Date.parse(value.updatedTo), 'Invalid date range');
const maxChunks = 10_000;
const candidateLimit = maxChunks;
const sourceLimit = 20;
const chunksPerSource = 16;
type Source = { kind: 'note' | 'file'; id: string; title: string; revision: number; document: DocumentNode | null; text: string | null; indexed_through: number | null; indexed_revision: number | null; chunk_count: number | null };
type Chunk = { text: string; offset: number; nextOffset: number | null };
const liveSources = `SELECT 'note'::text AS kind,id,title,revision,folder_id,updated_at,document,NULL::text AS text FROM notes WHERE user_id=$1 AND deleted_at IS NULL
  UNION ALL SELECT 'file'::text,id,name AS title,revision,folder_id,updated_at,NULL::jsonb AS document,text FROM library_files WHERE user_id=$1 AND deleted_at IS NULL AND extraction='ready'`;
const scopedSources = `WITH live AS (${liveSources}),scoped AS (SELECT * FROM live WHERE ($2::text IS NULL OR kind=$2) AND ($3::boolean=false OR folder_id IS NOT DISTINCT FROM $4::uuid) AND ($6::text[] IS NULL OR kind||':'||id::text=ANY($6::text[])) AND ($7::timestamptz IS NULL OR updated_at >= $7) AND ($8::timestamptz IS NULL OR updated_at <= $8))`;
const unavailable = () => new DomainError('SEMANTIC_MODEL_UNAVAILABLE', '本地语义模型未准备好或校验失败，请先准备离线模型。未改用关键词冒充语义检索。', 503);

export async function migrateSemanticSearch(pool: Pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS semantic_sources (
    user_id text NOT NULL,kind text NOT NULL CHECK(kind IN ('note','file')),source_id uuid NOT NULL,model text NOT NULL,
    revision integer NOT NULL,indexed_through integer NOT NULL,chunk_count integer NOT NULL,complete boolean NOT NULL,indexed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(user_id,kind,source_id,model)
  ); CREATE TABLE IF NOT EXISTS semantic_chunks (
    user_id text NOT NULL,kind text NOT NULL CHECK(kind IN ('note','file')),source_id uuid NOT NULL,model text NOT NULL,
    revision integer NOT NULL,chunk_index integer NOT NULL,text text NOT NULL,source_offset integer NOT NULL,next_offset integer,embedding double precision[] NOT NULL,
    PRIMARY KEY(user_id,kind,source_id,model,chunk_index)
  ); CREATE INDEX IF NOT EXISTS semantic_chunks_user_idx ON semantic_chunks(user_id,model);`);
  await pool.query(`CREATE TABLE IF NOT EXISTS semantic_index_jobs(user_id text NOT NULL,model text NOT NULL,status text NOT NULL,owner_token uuid,lease_expires_at timestamptz,error text,indexed_sources integer NOT NULL DEFAULT 0,pending_sources integer NOT NULL DEFAULT 0,updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(user_id,model))`);
}
function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((done, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    void pending.then(done, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}
function normalized(raw: number[][], count: number): number[][] {
  if (!Array.isArray(raw) || raw.length !== count) throw new DomainError('SEMANTIC_EMBEDDING_INVALID', '语义向量返回数量无效', 503);
  return raw.map(vector => {
    if (!Array.isArray(vector) || vector.length !== 384 || vector.some(value => !Number.isFinite(value))) throw new DomainError('SEMANTIC_EMBEDDING_INVALID', '语义向量格式无效', 503);
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
    if (!Number.isFinite(norm) || norm < 1e-12) throw new DomainError('SEMANTIC_EMBEDDING_INVALID', '语义向量长度无效', 503);
    return vector.map(value => value / norm);
  });
}
function chunks(text: string, start: number, limit: number): Chunk[] {
  const result: Chunk[] = [];
  let offset = start;
  while (offset < text.length && result.length < limit) {
    let end = offset; let bytes = 0;
    while (end < text.length) {
      const point = String.fromCodePoint(text.codePointAt(end)!);
      const size = Buffer.byteLength(point);
      if (bytes + size > 120) break;
      bytes += size; end += point.length;
    }
    result.push({ text: text.slice(offset, end), offset, nextOffset: end < text.length ? end : null });
    if (end >= text.length) break;
    let next = end; let overlap = 0;
    while (next > offset && overlap < 20) {
      next--;
      if (next > offset && /[\uDC00-\uDFFF]/.test(text[next]!)) next--;
      overlap++;
    }
    offset = next > offset ? next : end;
  }
  return result;
}
function workerEmbedder(modelDirectory: string) {
  let worker: ChildProcess | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let sequence = 0;
  let stopping: Promise<unknown> = Promise.resolve();
  const stop = () => {
    if (idle) clearTimeout(idle);
    const previous = worker; worker = undefined;
    stopping = stopping.then(() => new Promise<void>(done => {
      if (!previous?.pid || previous.exitCode !== null || previous.signalCode !== null) { done(); return; }
      const timer = setTimeout(() => { previous.kill('SIGKILL'); }, 1000); timer.unref();
      previous.once('exit', () => { clearTimeout(timer); done(); });
      previous.kill();
    }));
    return stopping;
  };
  const embed: SemanticEmbedder = async (texts, signal) => {
    await stopping;
    signal.throwIfAborted();
    if (idle) clearTimeout(idle);
    if (worker && !worker.connected) await stop();
    if (!worker) {
      try {
        const manifestPath = resolve(modelDirectory, 'manifest.json');
        const manifest = JSON.parse(await readFile(manifestPath, { encoding: 'utf8', signal })) as { format?: unknown; version?: unknown; model?: unknown; license?: unknown; files?: Record<string, string> };
        if (manifest.format !== 'ai-notes-semantic-model' || manifest.version !== 1 || manifest.model !== semanticModel || manifest.license !== 'Apache-2.0' || !manifest.files || Object.keys(manifest.files).length !== Object.keys(semanticModelFiles).length || Object.entries(semanticModelFiles).some(([path, hash]) => manifest.files![path] !== hash)) throw unavailable();
        for (const [path, expected] of Object.entries(semanticModelFiles)) {
          signal.throwIfAborted();
          const hash = createHash('sha256');
          const stream = createReadStream(resolve(modelDirectory, path), { signal });
          for await (const chunk of stream) hash.update(chunk);
          if (hash.digest('hex') !== expected) throw unavailable();
        }
      } catch { signal.throwIfAborted(); throw unavailable(); }
      worker = fork(new URL('./semantic-worker.mjs', import.meta.url), [resolve(modelDirectory)], { env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}, execArgv: ['--max-old-space-size=384', '--max-semi-space-size=32', '--stack-size=4096'], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      // IPC can report an error after a cancelled request has detached its listeners.
      worker.on('error', () => undefined);
    }
    const current = worker;
    const id = ++sequence;
    return new Promise<number[][]>((done, reject) => {
      let settled = false;
      const finish = (error?: Error, result?: number[][]) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', cancel);
        current.removeListener('message', message); current.removeListener('error', failed); current.removeListener('exit', exited); current.removeListener('disconnect', exited);
        if (error) { reject(error); void stop(); }
        else {
          idle = setTimeout(() => { void stop(); }, 30_000); idle.unref();
          done(result!);
        }
      };
      const cancel = () => finish(signal.reason instanceof Error ? signal.reason : new DOMException('语义检索已取消', 'AbortError'));
      const failed = () => finish(unavailable());
      const exited = () => finish(unavailable());
      const message = (value: { id?: number; vectors?: number[][]; error?: string }) => {
        if (value.id !== id) return;
        if (value.error || !value.vectors) finish(unavailable());
        else finish(undefined, value.vectors);
      };
      current.on('message', message); current.once('error', failed); current.once('exit', exited); current.once('disconnect', exited);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      else { try { current.send({ id, texts }, error => { if (error) failed(); }); } catch { failed(); } }
    });
  };
  return { embed, close: stop };
}

export function createSemanticSearch({ pool, modelDirectory = resolve(process.env.AI_NOTES_SEMANTIC_MODEL_DIR ?? '.data/semantic-model'), embedder }: { pool: Pool; modelDirectory?: string; embedder?: SemanticEmbedder }) {
  const runtime = embedder ? undefined : workerEmbedder(modelDirectory);
  const embed = embedder ?? runtime!.embed;
  let tail: Promise<unknown> = Promise.resolve();
  const controllers = new Set<AbortController>();
  let closed = false;
  const vectors = async (texts: string[], signal: AbortSignal) => normalized(await abortable(embed(texts, signal), signal), texts.length);
  async function execute(userId: string, input: z.output<typeof inputSchema>, signal: AbortSignal): Promise<SemanticPage> {
    const query = (await vectors([input.q], signal))[0]!;
    const parameters = [userId, input.kind ?? null, input.folderId !== undefined, input.folderId ?? null, semanticModel, input.allowedSources?.map(source=>`${source.kind}:${source.id}`)??null, input.updatedFrom ?? null, input.updatedTo ?? null];
    await pool.query(`DELETE FROM semantic_chunks c WHERE c.user_id=$1 AND (c.model<>$2 OR NOT EXISTS(SELECT 1 FROM notes n WHERE c.kind='note' AND n.id=c.source_id AND n.user_id=c.user_id AND n.revision=c.revision AND n.deleted_at IS NULL) AND NOT EXISTS(SELECT 1 FROM library_files f WHERE c.kind='file' AND f.id=c.source_id AND f.user_id=c.user_id AND f.revision=c.revision AND f.deleted_at IS NULL AND f.extraction='ready'))`, [userId, semanticModel]);
    await pool.query(`DELETE FROM semantic_sources s WHERE s.user_id=$1 AND (s.model<>$2 OR NOT EXISTS(SELECT 1 FROM notes n WHERE s.kind='note' AND n.id=s.source_id AND n.user_id=s.user_id AND n.revision=s.revision AND n.deleted_at IS NULL) AND NOT EXISTS(SELECT 1 FROM library_files f WHERE s.kind='file' AND f.id=s.source_id AND f.user_id=s.user_id AND f.revision=s.revision AND f.deleted_at IS NULL AND f.extraction='ready'))`, [userId, semanticModel]);
    const pending = await pool.query<Source>(`${scopedSources} SELECT s.*,i.indexed_through,i.revision AS indexed_revision,i.chunk_count FROM scoped s LEFT JOIN semantic_sources i ON i.user_id=$1 AND i.kind=s.kind AND i.source_id=s.id AND i.model=$5 WHERE i.revision IS DISTINCT FROM s.revision OR i.complete=false ORDER BY i.indexed_at NULLS FIRST,s.updated_at DESC,s.id LIMIT ${sourceLimit}`, parameters);
    let available = maxChunks - Number((await pool.query('SELECT count(*)::int AS count FROM semantic_chunks WHERE user_id=$1 AND model=$2', [userId, semanticModel])).rows[0].count);
    let budget = 160;
    for (const source of pending.rows) {
      signal.throwIfAborted();
      if (available <= 0 || budget <= 0) break;
      const text = source.kind === 'note' ? documentToText(source.document!) : source.text ?? '';
      const continuing = source.indexed_revision === source.revision;
      const offset = continuing ? Number(source.indexed_through) : 0;
      const previousCount = continuing ? Number(source.chunk_count) : 0;
      const batch = text.length ? chunks(text, offset, Math.min(chunksPerSource, budget, available)) : [{ text: '', offset: 0, nextOffset: null }];
      budget -= batch.length;
      const embeddings: number[][] = [];
      for (let start = 0; start < batch.length; start += 8) embeddings.push(...await vectors(batch.slice(start, start + 8).map(chunk => `${Array.from(source.title).slice(0, 20).join('')}\n${chunk.text}`), signal));
      signal.throwIfAborted();
      const through = batch.at(-1)?.nextOffset ?? text.length;
      const committed = await transaction(pool, async client => {
        await client.query('SELECT pg_advisory_xact_lock(746190,hashtext($1))', [userId]);
        const occupied = Number((await client.query('SELECT count(*)::int AS count FROM semantic_chunks WHERE user_id=$1 AND model=$2', [userId, semanticModel])).rows[0].count);
        if (occupied + batch.length > maxChunks) return false;
        const current = await client.query(`SELECT revision FROM ${source.kind === 'note' ? 'notes' : 'library_files'} WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR SHARE`, [source.id, userId]);
        if (!current.rowCount || Number(current.rows[0].revision) !== source.revision) return false;
        const existing = await client.query('SELECT revision,indexed_through FROM semantic_sources WHERE user_id=$1 AND kind=$2 AND source_id=$3 AND model=$4 FOR UPDATE', [userId, source.kind, source.id, semanticModel]);
        if (existing.rowCount && Number(existing.rows[0].revision) === source.revision && Number(existing.rows[0].indexed_through) !== offset) return false;
        if (!continuing) await client.query('DELETE FROM semantic_chunks WHERE user_id=$1 AND kind=$2 AND source_id=$3 AND model=$4', [userId, source.kind, source.id, semanticModel]);
        for (const [index, chunk] of batch.entries()) await client.query('INSERT INTO semantic_chunks(user_id,kind,source_id,model,revision,chunk_index,text,source_offset,next_offset,embedding) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [userId, source.kind, source.id, semanticModel, source.revision, previousCount + index, chunk.text, chunk.offset, chunk.nextOffset, embeddings[index]]);
        await client.query('INSERT INTO semantic_sources(user_id,kind,source_id,model,revision,indexed_through,chunk_count,complete) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(user_id,kind,source_id,model) DO UPDATE SET revision=EXCLUDED.revision,indexed_through=EXCLUDED.indexed_through,chunk_count=EXCLUDED.chunk_count,complete=EXCLUDED.complete,indexed_at=now()', [userId, source.kind, source.id, semanticModel, source.revision, through, previousCount + batch.length, through >= text.length]);
        return true;
      }, signal);
      if (committed) available -= batch.length;
    }
    signal.throwIfAborted();
    const result = await pool.query<{ kind: 'note' | 'file'; id: string; title: string; revision: number; text: string; source_offset: number; next_offset: number | null; embedding: number[] }>(`${scopedSources} SELECT s.kind,s.id,s.title,s.revision,c.text,c.source_offset,c.next_offset,c.embedding FROM semantic_chunks c JOIN scoped s ON s.kind=c.kind AND s.id=c.source_id AND s.revision=c.revision WHERE c.user_id=$1 AND c.model=$5 ORDER BY s.updated_at DESC,s.id,c.chunk_index LIMIT ${candidateLimit + 1}`, parameters);
    const scored = result.rows.slice(0, candidateLimit).map(row => ({ source: { kind: row.kind, id: row.id, title: row.title, revision: Number(row.revision) }, text: row.text, offset: Number(row.source_offset), nextOffset: row.next_offset === null ? null : Number(row.next_offset), score: row.embedding.reduce((sum, value, index) => sum + value * query[index]!, 0) })).sort((a, b) => b.score - a.score || a.source.id.localeCompare(b.source.id) || a.offset - b.offset);
    const found = new Set<string>();
    const items = scored.filter(item => { const key = `${item.source.kind}:${item.source.id}`; if (found.has(key)) return false; found.add(key); return true; }).slice(0, input.limit);
    const stats = await pool.query(`${scopedSources} SELECT count(*)::int AS total,count(*) FILTER(WHERE i.revision=s.revision)::int AS indexed,count(*) FILTER(WHERE i.revision=s.revision AND i.complete)::int AS complete FROM scoped s LEFT JOIN semantic_sources i ON i.user_id=$1 AND i.kind=s.kind AND i.source_id=s.id AND i.model=$5`, parameters);
    const unavailableFiles = Number((await pool.query(`SELECT count(*)::int AS count FROM library_files
      WHERE user_id=$1 AND deleted_at IS NULL AND extraction<>'ready'
      AND ($2::text IS NULL OR $2='file') AND ($3::boolean=false OR folder_id IS NOT DISTINCT FROM $4::uuid)
      AND ($5::text[] IS NULL OR 'file:'||id::text=ANY($5::text[])) AND ($6::timestamptz IS NULL OR updated_at >= $6) AND ($7::timestamptz IS NULL OR updated_at <= $7)`,
    [userId, input.kind ?? null, input.folderId !== undefined, input.folderId ?? null, input.allowedSources?.map(source => `${source.kind}:${source.id}`) ?? null, input.updatedFrom ?? null, input.updatedTo ?? null])).rows[0].count);
    signal.throwIfAborted();
    const counts = stats.rows[0];
    const eligibleSources = Number(counts.total);
    const remaining = eligibleSources - Number(counts.complete);
    const candidateTruncated = result.rows.length > candidateLimit;
    const limited = remaining > 0 || candidateTruncated;
    return { mode: 'semantic', model: semanticModel, items, index: { state: limited ? 'partial' : 'ready', indexedSources: Number(counts.indexed), pendingSources: remaining, limited, candidateTruncated, candidateLimit, eligibleSources, unavailableFiles,
      coverage: `仅覆盖当前资料范围内 ${eligibleSources} 份可索引资料；${unavailableFiles} 份不可读原件未参与语义检索，不计入待索引数量。ready 仅表示可索引范围已就绪，不代表所有原件正文均可检索。` } };
  }
  const api = {
    async queueIndex(userId: string, rebuild = false) {
      await transaction(pool, async client => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-notes:semantic-index'),hashtext($1))", [userId]);
        const existing = (await client.query('SELECT * FROM semantic_index_jobs WHERE user_id=$1 AND model=$2 FOR UPDATE',[userId,semanticModel])).rows[0];
        if(existing?.status==='running'&&new Date(existing.lease_expires_at).getTime()>Date.now()) throw new DomainError('SEMANTIC_BUSY','此索引正在构建',409);
        if(rebuild){await client.query('DELETE FROM semantic_chunks WHERE user_id=$1 AND model=$2',[userId,semanticModel]);await client.query('DELETE FROM semantic_sources WHERE user_id=$1 AND model=$2',[userId,semanticModel]);}
        await client.query("INSERT INTO semantic_index_jobs(user_id,model,status) VALUES($1,$2,'queued') ON CONFLICT(user_id,model) DO UPDATE SET status='queued',error=NULL,owner_token=NULL,lease_expires_at=NULL,updated_at=now()",[userId,semanticModel]);
      });
      return api.indexStatus(userId);
    },
    async indexStatus(userId: string) {
      const row=(await pool.query('SELECT status,error,indexed_sources AS "indexedSources",pending_sources AS "pendingSources",updated_at AS "updatedAt" FROM semantic_index_jobs WHERE user_id=$1 AND model=$2',[userId,semanticModel])).rows[0];
      const statistics=(await pool.query(`WITH live AS (${liveSources}) SELECT count(*)::int AS total,count(*) FILTER(WHERE i.revision=s.revision AND i.complete)::int AS complete FROM live s LEFT JOIN semantic_sources i ON i.user_id=$1 AND i.kind=s.kind AND i.source_id=s.id AND i.model=$2`,[userId,semanticModel])).rows[0];
      const unavailable=(await pool.query("SELECT count(*)::int AS count FROM library_files WHERE user_id=$1 AND deleted_at IS NULL AND extraction<>'ready'",[userId])).rows[0].count;
      return {...(row??{status:'idle',error:null}),indexedSources:Number(statistics.complete),pendingSources:Number(statistics.total)-Number(statistics.complete),eligibleSources:Number(statistics.total),unavailableFiles:Number(unavailable),model:semanticModel,chunkLimit:maxChunks,candidateLimit};
    },
    async workIndex() {
      if(closed)return;
      const token=randomUUID();
      const user=await transaction(pool,async client=>{
        await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-notes:semantic-index-queue'))");
        await client.query("UPDATE semantic_index_jobs SET status='queued',owner_token=NULL WHERE status='running' AND lease_expires_at<=now()");
        const busy=await client.query("SELECT user_id FROM semantic_index_jobs WHERE status='running' AND lease_expires_at>now() LIMIT 1");if(busy.rowCount)return null;
        const row=(await client.query("SELECT user_id FROM semantic_index_jobs WHERE model=$1 AND status='queued' ORDER BY updated_at,user_id LIMIT 1 FOR UPDATE SKIP LOCKED",[semanticModel])).rows[0];if(!row)return null;
        await client.query("UPDATE semantic_index_jobs SET status='running',owner_token=$3,lease_expires_at=now()+interval '40 seconds',updated_at=now() WHERE user_id=$1 AND model=$2",[row.user_id,semanticModel,token]);return String(row.user_id);
      });
      if(!user)return;
      try {
        const result=await api.search(user,{q:'索引状态',limit:1});
        const count=Number((await pool.query('SELECT count(*)::int AS count FROM semantic_chunks WHERE user_id=$1 AND model=$2',[user,semanticModel])).rows[0].count);
        const state=result.index.state==='ready'?'completed':count>=maxChunks?'limited':'queued';
        await pool.query('UPDATE semantic_index_jobs SET status=$4,indexed_sources=$5,pending_sources=$6,owner_token=NULL,lease_expires_at=NULL,error=NULL,updated_at=now() WHERE user_id=$1 AND model=$2 AND owner_token=$3 AND lease_expires_at>now()',[user,semanticModel,token,state,result.index.indexedSources,result.index.pendingSources]);
      }catch(error){await pool.query("UPDATE semantic_index_jobs SET status='failed',error=$4,owner_token=NULL,lease_expires_at=NULL,updated_at=now() WHERE user_id=$1 AND model=$2 AND owner_token=$3",[user,semanticModel,token,error instanceof DomainError?error.message:'索引构建失败，可重试']);}
    },
    async discoverIndexWork() {
      const owners=await pool.query(`SELECT DISTINCT s.user_id FROM (SELECT user_id,'note'::text AS kind,id,revision FROM notes WHERE deleted_at IS NULL UNION ALL SELECT user_id,'file'::text,id,revision FROM library_files WHERE deleted_at IS NULL AND extraction='ready') s LEFT JOIN semantic_sources i ON i.user_id=s.user_id AND i.kind=s.kind AND i.source_id=s.id AND i.model=$1 LEFT JOIN semantic_index_jobs j ON j.user_id=s.user_id AND j.model=$1 WHERE (i.revision IS DISTINCT FROM s.revision OR i.complete=false) AND (j.status IS NULL OR j.status='completed') LIMIT 100`,[semanticModel]);
      for(const row of owners.rows)await api.queueIndex(String(row.user_id));
    },
    async search(userId: string, raw: SemanticInput, signal?: AbortSignal): Promise<SemanticPage> {
      const input = inputSchema.parse(raw);
      signal?.throwIfAborted();
      if (closed) throw new DomainError('SEMANTIC_CLOSED', '语义检索服务已关闭', 503);
      if (controllers.size >= 4) throw new DomainError('SEMANTIC_BUSY', '语义检索队列已满，请稍后重试', 429);
      const controller = new AbortController(); controllers.add(controller);
      const combined = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
      const job = tail.then(() => { combined.throwIfAborted(); return execute(userId, input, combined); }).finally(() => controllers.delete(controller));
      tail = job.catch(() => undefined);
      try { return await abortable(job, combined); }
      catch (error) {
        if (combined.aborted && combined.reason instanceof DOMException && combined.reason.name === 'TimeoutError') throw new DomainError('SEMANTIC_TIMEOUT', '本地语义检索超时，请缩小范围后重试', 503);
        throw error;
      }
    },
    async close() {
      closed = true;
      for (const controller of controllers) controller.abort(new DOMException('语义服务已关闭', 'AbortError'));
      await runtime?.close();
      await tail;
    },
  };
  return api;
}
export async function registerSemanticSearchRoutes(app: FastifyInstance, services: { pool: Pool; requireUser(request: FastifyRequest): Promise<string>; modelDirectory?: string }, { migrate = true }: { migrate?: boolean } = {}) {
  if (migrate) await migrateSemanticSearch(services.pool);
  const search = createSemanticSearch(services);
  app.get('/api/workspace/semantic-index',async request=>search.indexStatus(await services.requireUser(request)));
  app.post('/api/workspace/semantic-index',async request=>{
    const userId=await services.requireUser(request);const input=z.object({rebuild:z.boolean().optional()}).strict().parse(request.body??{});
    return search.queueIndex(userId,input.rebuild??false);
  });
  let ticking=false;let stopped=false;
  const timer=setInterval(()=>{if(ticking||stopped)return;ticking=true;void search.discoverIndexWork().then(()=>search.workIndex()).catch(()=>undefined).finally(()=>{ticking=false;});},1000);timer.unref();
  app.addHook('onClose',()=>{stopped=true;clearInterval(timer);});
  app.get('/api/workspace/semantic-search', async (request, reply) => {
    const userId = await services.requireUser(request);
    const query = z.object({ q: z.string().trim().min(1).max(200), kind: z.enum(['note', 'file']).optional(), folderId: z.union([z.string().uuid(), z.literal('root')]).optional(), limit: z.coerce.number().int().min(1).max(20).default(10), updatedFrom: z.iso.datetime().optional(), updatedTo: z.iso.datetime().optional() }).strict().refine(value => !value.updatedFrom || !value.updatedTo || Date.parse(value.updatedFrom) <= Date.parse(value.updatedTo), 'Invalid date range').parse(request.query);
    const controller = new AbortController();
    const cancel = () => { if (!reply.raw.writableEnded) controller.abort(new DOMException('检索等待已取消', 'AbortError')); };
    reply.raw.once('close', cancel);
    try { return await search.search(userId, { ...query, folderId: query.folderId === 'root' ? null : query.folderId }, controller.signal); }
    finally { reply.raw.removeListener('close', cancel); }
  });
  app.addHook('onClose', async () => { await search.close(); });
  return search;
}
