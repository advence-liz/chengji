import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { BaseMessage } from '@langchain/core/messages';
import { JsonPlusSerializer } from '@langchain/langgraph-checkpoint';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { DomainError } from '../../../packages/core/src/index.ts';
import type { AgentPending, AgentResume, AgentRun } from '../../../packages/core/src/runs.ts';
import { transaction } from './store.ts';

export const interruptedRunMessage = '执行因服务中断失去租约，可能已有部分操作完成；后台任务仅在检查点可安全续接时自动恢复，否则请核查回执。';
const uuid = z.string().uuid();
export const agentResumeSchema = z.union([
  z.object({ pendingId: z.string().min(1).max(200), decision: z.enum(['approve', 'reject']) }).strict(),
  z.object({ pendingId: z.string().min(1).max(200), answer: z.string().trim().min(1).max(8000) }).strict(),
]);
type Row = Record<string, unknown>;
const serializer = new JsonPlusSerializer();
const mapRun = (row: Row): AgentRun => ({ id: String(row.id), requestId: String(row.request_id), conversationId: String(row.conversation_id), status: row.status as AgentRun['status'], pending: row.pending as AgentPending | null, error: row.error ? String(row.error) : null, createdAt: new Date(String(row.created_at)).toISOString(), updatedAt: new Date(String(row.updated_at)).toISOString() });
async function owned(pool: Pool | PoolClient, userId: string, id: string, lock = false) {
  const found = await pool.query(`SELECT * FROM agent_runs WHERE user_id=$1 AND id=$2${lock ? ' FOR UPDATE' : ''}`, [userId,id]);
  if (!found.rowCount) throw new DomainError('NOT_FOUND', '执行记录不存在', 404);
  return found.rows[0] as Row;
}
export async function migrateAgentRuns(pool: Pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS agent_runs(
    id uuid PRIMARY KEY,user_id text NOT NULL,conversation_id uuid NOT NULL,request_id uuid NOT NULL,status text NOT NULL,
    pending jsonb,resume jsonb,owner_token uuid,lease_expires_at timestamptz,error text,message_type text,messages bytea,
    created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),UNIQUE(user_id,request_id));
    ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS context jsonb;
    ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS budget_ms integer NOT NULL DEFAULT 90000;
    ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS consumed_ms bigint NOT NULL DEFAULT 0;
    ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS automatic_recoveries integer NOT NULL DEFAULT 0;
    ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS execution_started_at timestamptz;
    CREATE INDEX IF NOT EXISTS agent_runs_user_idx ON agent_runs(user_id,created_at DESC);
    CREATE INDEX IF NOT EXISTS agent_runs_recovery_idx ON agent_runs(status) WHERE status IN ('queued','running');`);
}
export type AgentRunFinish = { status: 'completed' | 'failed' | 'unknown' | 'waiting_approval' | 'waiting_input'; pending?: AgentPending; messages?: BaseMessage[]; error?: string };
export class AgentRunStore {
  constructor(readonly pool: Pool) {}
  private async expire(userId: string) {
    await this.pool.query("UPDATE agent_runs SET status='unknown',owner_token=NULL,lease_expires_at=NULL,consumed_ms=consumed_ms+COALESCE(EXTRACT(EPOCH FROM(now()-execution_started_at))*1000,0)::bigint,execution_started_at=NULL,error=$2,updated_at=now() WHERE user_id=$1 AND status='running' AND lease_expires_at<=now()", [userId,interruptedRunMessage]);
  }
  async begin(userId: string, conversationId: string, requestId: string, budgetMs = 90_000): Promise<{ run: AgentRun; token: string; threadId: string; remainingBudgetMs: number; resume?: AgentResume; existingToolMessages: BaseMessage[]; context?: unknown }> {
    if (!Number.isInteger(budgetMs) || budgetMs<1000 || budgetMs>1_800_000) throw new DomainError('INVALID_BUDGET','执行预算无效');
    await this.expire(userId);
    return transaction(this.pool, async client => {
      const id = randomUUID(); const token = randomUUID();
      await client.query("INSERT INTO agent_runs(id,user_id,conversation_id,request_id,status,budget_ms) VALUES($1,$2,$3,$4,'queued',$5) ON CONFLICT(user_id,request_id) DO NOTHING", [id,userId,conversationId,requestId,budgetMs]);
      const row = (await client.query('SELECT * FROM agent_runs WHERE user_id=$1 AND request_id=$2 FOR UPDATE', [userId,requestId])).rows[0];
      if (row.conversation_id !== conversationId) throw new DomainError('RUN_INPUT_CONFLICT', '同一执行不能更换对话', 409);
      if (row.status !== 'queued') throw new DomainError(row.status === 'running' ? 'RUN_BUSY' : 'RUN_NOT_QUEUED', '执行未排队、已结束或正在运行，请查看当前状态', 409);
      const remainingBudgetMs = Number(row.budget_ms)-Number(row.consumed_ms);
      if (remainingBudgetMs<=0) throw new DomainError('RUN_BUDGET_EXHAUSTED','任务累计执行预算已用尽，请核查已完成操作',409);
      const result = await client.query("UPDATE agent_runs SET status='running',owner_token=$2,lease_expires_at=now()+interval '30 seconds',execution_started_at=now(),updated_at=now(),error=NULL WHERE id=$1 RETURNING *", [row.id,token]);
      const messages = row.messages ? await serializer.loadsTyped(String(row.message_type), row.messages) as BaseMessage[] : [];
      return { run: mapRun(result.rows[0]), token, threadId: String(row.id), remainingBudgetMs, resume: row.resume as AgentResume | undefined ?? undefined, existingToolMessages: messages, context: row.context ?? undefined };
    });
  }
  async get(userId: string, id: string) { await this.expire(userId); return mapRun(await owned(this.pool,userId,id)); }
  async list(userId: string, requestId?: string): Promise<AgentRun[]> {
    await this.expire(userId);
    return (await this.pool.query('SELECT * FROM agent_runs WHERE user_id=$1 AND ($2::uuid IS NULL OR request_id=$2) ORDER BY created_at DESC,id DESC LIMIT 100', [userId,requestId ?? null])).rows.map(mapRun);
  }
  async setContext(userId: string,id: string,token: string,context: unknown) {
    const encoded = JSON.stringify(context);
    if (!encoded || encoded === 'null' || Buffer.byteLength(encoded)>1024*1024) throw new DomainError('RUN_CONTEXT_LIMIT','任务原始上下文为空或超过1MiB');
    const result = await this.pool.query("UPDATE agent_runs SET context=COALESCE(context,$4::jsonb),updated_at=now() WHERE user_id=$1 AND id=$2 AND owner_token=$3 AND status='running' AND lease_expires_at>now() AND (context IS NULL OR context=$4::jsonb) RETURNING id",[userId,id,token,encoded]);
    if (!result.rowCount) { await this.fence(userId,id,token); throw new DomainError('RUN_CONTEXT_IMMUTABLE','任务原始上下文不能更换',409); }
  }
  async renew(userId: string, id: string, token: string) {
    const result = await this.pool.query("UPDATE agent_runs SET lease_expires_at=LEAST(now()+interval '30 seconds',execution_started_at+(budget_ms-consumed_ms)*interval '1 millisecond'),updated_at=now() WHERE user_id=$1 AND id=$2 AND owner_token=$3 AND status='running' AND lease_expires_at>now() AND consumed_ms+EXTRACT(EPOCH FROM(now()-execution_started_at))*1000<budget_ms RETURNING id", [userId,id,token]);
    if (!result.rowCount) throw new DomainError('RUN_LEASE_LOST','执行已失租、取消或超出累计预算',409);
  }
  async fence(userId: string, id: string, token: string) {
    if (!(await this.pool.query("SELECT id FROM agent_runs WHERE user_id=$1 AND id=$2 AND owner_token=$3 AND status='running' AND lease_expires_at>now()", [userId,id,token])).rowCount) throw new DomainError('RUN_LEASE_LOST', '执行已取消、已暂停或失去租约', 409);
  }
  async finish(userId: string, id: string, token: string, result: AgentRunFinish, executor?: PoolClient) {
    if ((result.status === 'waiting_approval' && result.pending?.value.kind !== 'approval') || (result.status === 'waiting_input' && result.pending?.value.kind !== 'clarification')) throw new DomainError('INVALID_RUN_STATE','任务暂停内容不匹配');
    const encoded = result.messages ? await serializer.dumpsTyped(result.messages) : undefined;
    if (encoded && encoded[1].byteLength > 8 * 1024 * 1024) throw new DomainError('RUN_STATE_LIMIT','任务状态超过保存上限');
    const updated = await (executor ?? this.pool).query(`UPDATE agent_runs SET status=$4,pending=$5,resume=NULL,error=$6,owner_token=NULL,lease_expires_at=NULL,
      message_type=COALESCE($7,message_type),messages=COALESCE($8,messages),consumed_ms=consumed_ms+COALESCE(EXTRACT(EPOCH FROM(now()-execution_started_at))*1000,0)::bigint,execution_started_at=NULL,updated_at=now()
      WHERE user_id=$1 AND id=$2 AND owner_token=$3 AND status='running' AND lease_expires_at>now() RETURNING *`, [userId,id,token,result.status,JSON.stringify(result.pending ?? null),result.error ?? null,encoded?.[0] ?? null,encoded ? Buffer.from(encoded[1]) : null]);
    if (!updated.rowCount) throw new DomainError('RUN_LEASE_LOST','执行已取消或失去租约，不能提交结果',409);
    return mapRun(updated.rows[0]);
  }
  async acceptResume(userId: string, id: string, raw: AgentResume) {
    const input = agentResumeSchema.parse(raw);
    return transaction(this.pool, async client => {
      const row = await owned(client,userId,id,true);
      if (['queued','running'].includes(String(row.status)) && isDeepStrictEqual(row.resume,input)) return mapRun(row);
      if (!['waiting_approval','waiting_input'].includes(String(row.status))) throw new DomainError('RUN_NOT_WAITING','执行未等待确认，不能恢复或重复执行已结束任务',409);
      const pending = row.pending as AgentPending | null;
      if (!pending || input.pendingId !== pending.id) throw new DomainError('STALE_PENDING','这条确认已失效，请刷新执行状态',409);
      if ((pending.value.kind === 'approval') !== ('decision' in input)) throw new DomainError('INVALID_RESUME','确认类型与任务不符');
      const result = await client.query("UPDATE agent_runs SET status='queued',resume=$3,owner_token=NULL,lease_expires_at=NULL,updated_at=now() WHERE user_id=$1 AND id=$2 RETURNING *", [userId,id,JSON.stringify(input)]);
      return mapRun(result.rows[0]);
    });
  }
  async queueRetry(userId: string,conversationId: string,requestId: string) {
    await this.expire(userId);
    await transaction(this.pool,async client=>{
      const rows=await client.query('SELECT * FROM agent_runs WHERE user_id=$1 AND request_id=$2 FOR UPDATE',[userId,requestId]);
      if(!rows.rowCount) return;
      const run=rows.rows[0];
      if(run.conversation_id!==conversationId) throw new DomainError('RUN_INPUT_CONFLICT','不能更换对话',409);
      if(!['failed','unknown','cancelled'].includes(run.status)) throw new DomainError('RUN_NOT_RETRYABLE','仅失败或中断的任务可显式重试；等待中的任务需确认恢复',409);
      await client.query("UPDATE agent_runs SET status='queued',owner_token=NULL,lease_expires_at=NULL,error=NULL,updated_at=now() WHERE id=$1",[run.id]);
    });
  }
  async cancel(userId: string, id: string) {
    return transaction(this.pool, async client => {
      const row = await owned(client,userId,id,true);
      if (!['queued','running','waiting_approval','waiting_input'].includes(String(row.status))) return mapRun(row);
      const result = await client.query("UPDATE agent_runs SET status='cancelled',pending=NULL,resume=NULL,owner_token=NULL,lease_expires_at=NULL,consumed_ms=consumed_ms+COALESCE(EXTRACT(EPOCH FROM(now()-execution_started_at))*1000,0)::bigint,execution_started_at=NULL,error=$3,updated_at=now() WHERE user_id=$1 AND id=$2 RETURNING *", [userId,id,'任务已取消；之前成功的资料修改不会自动撤销。']);
      return mapRun(result.rows[0]);
    });
  }
}
export function registerAgentRunRoutes(app: FastifyInstance, { pool, requireUser, onResume, onCancel }: { pool: Pool; requireUser(request: FastifyRequest): Promise<string>; onResume(userId: string, run: AgentRun): Promise<unknown>; onCancel?(userId: string, run: AgentRun): Promise<unknown> }) {
  const store = new AgentRunStore(pool);
  const wake = (userId: string, run: AgentRun) => { void onResume(userId,run).catch(async () => {
    app.log.error({code:'RUN_RESUME_UNAVAILABLE'},'Queued agent run could not start');
    await pool.query("UPDATE agent_runs SET status=CASE pending->'value'->>'kind' WHEN 'approval' THEN 'waiting_approval' WHEN 'clarification' THEN 'waiting_input' ELSE 'failed' END,resume=NULL,error=$3,updated_at=now() WHERE user_id=$1 AND id=$2 AND status='queued'",[userId,run.id,'恢复尚未开始，请稍后重新确认；任务未被重新执行。']).catch(()=>undefined);
  }); };
  app.get('/api/runs', async request => {
    const userId = await requireUser(request);
    const query = z.object({requestId:uuid.optional()}).strict().parse(request.query);
    return {items:await store.list(userId,query.requestId)};
  });
  app.get('/api/runs/:id', async request => store.get(await requireUser(request),uuid.parse((request.params as {id:string}).id)));
  app.post('/api/runs/:id/resume', async (request,reply) => {
    const userId = await requireUser(request);
    const run = await store.acceptResume(userId,uuid.parse((request.params as {id:string}).id),agentResumeSchema.parse(request.body));
    wake(userId,run);
    return reply.code(202).send(run);
  });
  app.post('/api/runs/:id/cancel', async request => {
    const userId = await requireUser(request); const id=uuid.parse((request.params as {id:string}).id);
    z.object({}).strict().optional().parse(request.body);
    const run = await store.cancel(userId,id);
    if (onCancel) await onCancel(userId,run);
    return run;
  });
  app.addHook('onReady',async()=>{
    const queued=await pool.query("SELECT * FROM agent_runs WHERE status='queued' AND resume IS NOT NULL ORDER BY updated_at LIMIT 100");
    for(const row of queued.rows) wake(String(row.user_id),mapRun(row));
  });
  return store;
}
