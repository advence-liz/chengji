import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { DomainError } from '../../../packages/core/src/index.ts';
import { backgroundTaskInputSchema, taskPlanSchema, workerExecutionSchema, type WorkerExecution, type BackgroundTaskWorker, type BackgroundTask, type BackgroundTaskExecutionInput, type BackgroundTaskInput, type BackgroundTaskPage, type TaskPlan } from '../../../packages/core/src/tasks.ts';
import { validateTaskPlanTransition } from '../../../packages/agent/src/task-plan.ts';
import type { TaskRecoveryDecision } from './task-recovery.ts';
import { transaction } from './store.ts';

type Row = Record<string, unknown>;
const taskEventSchema = z.object({
  kind: z.enum(['plan', 'step', 'tool', 'result', 'worker']), text: z.string().min(1).max(2000),
  worker: workerExecutionSchema.optional(),
  toolName: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/).optional(),
  errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,79}$/).optional(),
  plan: taskPlanSchema.optional(),
}).strict();
type TaskEvent = z.infer<typeof taskEventSchema>;
type TaskServices = {
  pool: Pool;
  requireUser(request: FastifyRequest): Promise<string>;
  execute(userId: string, input: BackgroundTaskExecutionInput, signal: AbortSignal, reportEvent?: (event: TaskEvent) => Promise<void>): Promise<unknown>;
  executionBudgetMs?: number;
  executionBudget?(userId: string, input: BackgroundTaskInput): Promise<number>;
  onCancel?(userId: string,requestId: string): Promise<unknown>;
  recoverExpired?(client: PoolClient, task: Row): Promise<TaskRecoveryDecision>;
};
type ActiveRun = {
  id: string;
  token: string;
  controller: AbortController;
  promise: Promise<void>;
  heartbeat?: ReturnType<typeof setTimeout>;
  deadline?: ReturnType<typeof setTimeout>;
};
const uuid = z.string().uuid();
const interrupted = '任务因服务中断未完成，可能已有部分操作成功。请先核查对话和执行回执，再手动重试。';
const cancelled = '任务已取消，已经完成的资料操作不会自动撤销。请核查对话和执行回执。';
const timedOut = '任务运行超时，可能已有部分操作成功。请核查对话和执行回执后再重试。';
const date = (value: unknown) => value === null || value === undefined ? null : value instanceof Date ? value.toISOString() : String(value);
function mapTask(row: Row): BackgroundTask {
  return {
    id: String(row.id), conversationId: String(row.conversation_id), requestId: String(row.request_id), activeRequestId:row.active_followup ? String(row.active_followup) : String(row.request_id), input: backgroundTaskInputSchema.parse(row.input),
    status: row.status as BackgroundTask['status'], attempt: Number(row.attempt), progress: Number(row.progress), result: row.result ?? null,
    error: row.error ? String(row.error) : null, cancelRequested: Boolean(row.cancel_requested),
    workers: (row.workers ?? []) as BackgroundTaskWorker[],
    ...(row.plan ? { plan: taskPlanSchema.parse(row.plan), planRequestId: String(row.plan_request_id) } : {}),
    createdAt: date(row.created_at)!, updatedAt: date(row.updated_at)!, startedAt: date(row.started_at), finishedAt: date(row.finished_at),
  };
}
async function appendWorkerEvent(client: PoolClient, taskId: string, text: string, worker: WorkerExecution) {
  // requestId belongs only to the owner-derived task snapshot, never to model events.
  const { workerId, status, startedAt, finishedAt, summary, errorCode } = worker;
  const execution = { workerId, status, startedAt, finishedAt, summary, errorCode };
  await client.query("INSERT INTO background_task_events(task_id,kind,text,worker) SELECT $1,'worker',$2,$3 WHERE (SELECT count(*) FROM background_task_events WHERE task_id=$1)<1000", [taskId,text,JSON.stringify(execution)]);
}
async function finalizeWorkers(client: PoolClient, task: Row) {
  if (!['completed','failed','cancelled','unknown'].includes(String(task.status))) return;
  const requestId = String(task.active_followup ?? task.request_id);
  const workers = (task.workers ?? []) as BackgroundTaskWorker[];
  const finishedAt = new Date().toISOString();
  const next = workers.map(worker => worker.requestId === requestId && worker.status === 'running'
    ? { ...worker, status: task.status === 'cancelled' ? 'cancelled' as const : 'failed' as const, finishedAt, errorCode: task.status === 'cancelled' ? 'WORKER_CANCELLED' : 'WORKER_INTERRUPTED' }
    : worker);
  if (isDeepStrictEqual(workers,next)) return;
  await client.query('UPDATE background_tasks SET workers=$2 WHERE id=$1',[task.id,JSON.stringify(next)]);
  for (let index=0;index<next.length;index++) if (next[index] !== workers[index]) await appendWorkerEvent(client,String(task.id),'Worker 执行未完成',next[index]);
  task.workers = next;
}
export async function migrateBackgroundTasks(pool: Pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS background_task_locks (name text PRIMARY KEY);
    INSERT INTO background_task_locks(name) VALUES('queue') ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS background_tasks (
      id uuid PRIMARY KEY,user_id text NOT NULL,conversation_id uuid NOT NULL,request_id uuid NOT NULL,input jsonb NOT NULL,
      status text NOT NULL CHECK(status IN ('queued','running','completed','failed','cancelled')),attempt integer NOT NULL DEFAULT 1,
      progress double precision NOT NULL DEFAULT 0,result jsonb,error text,cancel_requested boolean NOT NULL DEFAULT false,
      owner_token uuid,lease_expires_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
      started_at timestamptz,finished_at timestamptz,UNIQUE(user_id,request_id)
    );
    ALTER TABLE background_tasks DROP CONSTRAINT IF EXISTS background_tasks_status_check;
    ALTER TABLE background_tasks ADD CONSTRAINT background_tasks_status_check CHECK(status IN ('queued','running','waiting_approval','waiting_input','completed','failed','cancelled','unknown'));
    ALTER TABLE background_tasks ADD COLUMN IF NOT EXISTS resume_requested boolean NOT NULL DEFAULT false;
    CREATE INDEX IF NOT EXISTS background_tasks_user_idx ON background_tasks(user_id,created_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS background_tasks_queue_idx ON background_tasks(created_at,id) WHERE status='queued';
    CREATE INDEX IF NOT EXISTS background_tasks_owner_idx ON background_tasks(lease_expires_at) WHERE owner_token IS NOT NULL;
    ALTER TABLE background_tasks ADD COLUMN IF NOT EXISTS active_followup uuid;
    ALTER TABLE background_tasks ADD COLUMN IF NOT EXISTS original_completed boolean NOT NULL DEFAULT false;
    ALTER TABLE background_tasks ADD COLUMN IF NOT EXISTS execution_budget_ms integer;
    ALTER TABLE background_tasks ADD COLUMN IF NOT EXISTS plan jsonb;
    ALTER TABLE background_tasks ADD COLUMN IF NOT EXISTS plan_request_id uuid;
    CREATE TABLE IF NOT EXISTS background_task_followups(id uuid PRIMARY KEY,task_id uuid NOT NULL,content text NOT NULL,status text NOT NULL DEFAULT 'queued',error text,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS background_task_followups_task_idx ON background_task_followups(task_id,created_at,id);
    CREATE TABLE IF NOT EXISTS background_task_events(id bigserial PRIMARY KEY,task_id uuid NOT NULL,kind text NOT NULL,text text NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
    ALTER TABLE background_tasks ADD COLUMN IF NOT EXISTS workers jsonb NOT NULL DEFAULT '[]'::jsonb;
    ALTER TABLE background_task_events ADD COLUMN IF NOT EXISTS worker jsonb;
    ALTER TABLE background_task_events ADD COLUMN IF NOT EXISTS plan jsonb;
    ALTER TABLE background_task_events ADD COLUMN IF NOT EXISTS tool_name text;
    ALTER TABLE background_task_events ADD COLUMN IF NOT EXISTS error_code text;
    CREATE INDEX IF NOT EXISTS background_task_events_task_idx ON background_task_events(task_id,id);
    CREATE OR REPLACE FUNCTION record_background_task_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF TG_OP='INSERT' THEN INSERT INTO background_task_events(task_id,kind,text) VALUES(NEW.id,'status',NEW.status);
      ELSIF OLD.status IS DISTINCT FROM NEW.status THEN INSERT INTO background_task_events(task_id,kind,text) VALUES(NEW.id,'status',NEW.status); END IF;
      RETURN NEW; END $$;
    DROP TRIGGER IF EXISTS background_task_status_event ON background_tasks;
    CREATE TRIGGER background_task_status_event AFTER INSERT OR UPDATE ON background_tasks FOR EACH ROW EXECUTE FUNCTION record_background_task_event();`);
}
async function queueLock(client: PoolClient) {
  await client.query("SET LOCAL lock_timeout = '2s'");
  await client.query("SET LOCAL statement_timeout = '5s'");
  await client.query("SELECT name FROM background_task_locks WHERE name='queue' FOR UPDATE");
}
async function owned(client: Pool | PoolClient, userId: string, id: string, lock = false) {
  const found = await client.query(`SELECT * FROM background_tasks WHERE id=$1 AND user_id=$2${lock ? ' FOR UPDATE' : ''}`, [id, userId]);
  if (!found.rowCount) throw new DomainError('NOT_FOUND', '任务不存在', 404);
  return found.rows[0] as Row;
}
async function validateSources(client: PoolClient, userId: string, input: BackgroundTaskInput) {
  if (input.contextNoteIds.length + input.contextFileIds.length + input.contextFolderIds.length + input.contextAssetIds.length > 10) throw new DomainError('INVALID_CONTEXT','最多选择十个参考资料');
  for (const [ids, table, active] of [[input.contextFileIds,'library_files',true],[input.contextFolderIds,'folders',false],[input.contextAssetIds,'assets',false]] as const) {
    if (!ids.length) continue;
    const found=await client.query(`SELECT id FROM ${table} WHERE id=ANY($1::uuid[]) AND user_id=$2${active?' AND deleted_at IS NULL':''} FOR SHARE`,[ids,userId]);
    if(found.rowCount!==ids.length) throw new DomainError('NOT_FOUND','参考资料不存在或无法访问',404);
  }
  const noteIds = [...new Set([...(input.noteId ? [input.noteId] : []), ...input.contextNoteIds])];
  if (noteIds.length) {
    const notes = await client.query('SELECT id FROM notes WHERE id=ANY($1::uuid[]) AND user_id=$2 AND deleted_at IS NULL FOR SHARE', [noteIds, userId]);
    if (notes.rowCount !== noteIds.length) throw new DomainError('NOT_FOUND', '参考笔记不存在或无法访问', 404);
  }
  if (input.skillId && !(await client.query('SELECT id FROM personal_skills WHERE id=$1 AND user_id=$2 FOR SHARE', [input.skillId, userId])).rowCount) throw new DomainError('NOT_FOUND', '个人方法不存在', 404);
  const conversation = await client.query('SELECT user_id,note_id,deleted_at FROM agent_conversations WHERE id=$1 FOR SHARE', [input.conversationId]);
  if (conversation.rowCount) {
    const row = conversation.rows[0];
    if (row.user_id !== userId || row.deleted_at) throw new DomainError('NOT_FOUND', '对话不存在', 404);
    if ((row.note_id ?? null) !== input.noteId) throw new DomainError('CONVERSATION_SOURCE_CONFLICT', '后台任务的笔记与对话关联不一致', 409);
  } else if (!input.create) throw new DomainError('NOT_FOUND', '对话不存在', 404);
}
async function checkQueueCapacity(client: PoolClient, userId: string) {
  const result = await client.query(`SELECT count(*)::int AS total,count(*) FILTER(WHERE user_id=$1)::int AS personal FROM background_tasks WHERE status='queued' OR resume_requested=true`, [userId]);
  if (result.rows[0].total >= 200 || result.rows[0].personal >= 20) throw new DomainError('TASK_QUEUE_FULL', '后台队列已满，请等待已有任务完成', 429);
}
function abortError(signal: AbortSignal) {
  const reason: unknown = signal.reason;
  if (reason instanceof DOMException && reason.name === 'TimeoutError') return timedOut;
  if (reason instanceof DomainError && reason.code === 'TASK_INTERRUPTED') return interrupted;
  return cancelled;
}

export function registerBackgroundTasks(app: FastifyInstance, { pool, requireUser, execute, onCancel, recoverExpired, executionBudgetMs = 300_000, executionBudget }: TaskServices) {
  if (!Number.isInteger(executionBudgetMs) || executionBudgetMs < 1000 || executionBudgetMs > 1_800_000) throw new Error('Invalid background execution budget');
  const active = new Map<string, ActiveRun>();
  let closing = false;
  let started = false;
  let healthy = false;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let polling: Promise<void> | undefined;
  let wakeRequested = false;

  const schedule = (delay = 0) => {
    if (closing) return;
    if (polling) { wakeRequested = true; return; }
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      polling = poll().then(() => { healthy = !closing; }).catch(() => { healthy = false; app.log.error({ code: 'TASK_QUEUE_UNAVAILABLE' }, 'Background task queue unavailable'); }).finally(() => {
        polling = undefined;
        const delay = wakeRequested ? 0 : 1000;
        wakeRequested = false;
        schedule(delay);
      });
    }, delay);
    pollTimer.unref();
  };
  const finishUpdate = (query: string, values: unknown[]) => transaction(pool, async client => {
    const result = await client.query(`${query} RETURNING *`,values);
    for (const task of result.rows) await finalizeWorkers(client,task);
    return result;
  });
  const markAborted = async (run: ActiveRun) => {
    await finishUpdate(`UPDATE background_tasks SET status=CASE WHEN cancel_requested THEN 'cancelled' ELSE 'failed' END,
      error=CASE WHEN cancel_requested THEN $3 ELSE $4 END,result=NULL,progress=0,finished_at=now(),updated_at=now()
      WHERE id=$1 AND owner_token=$2 AND status='running'`, [run.id, run.token, cancelled, abortError(run.controller.signal)]);
  };
  const abort = (run: ActiveRun, reason: unknown) => {
    if (!run.controller.signal.aborted) run.controller.abort(reason);
    return markAborted(run);
  };
  const heartbeat = (run: ActiveRun) => {
    if (closing || active.get(run.id) !== run) return;
    run.heartbeat = setTimeout(async () => {
      try {
        const result = await pool.query(`UPDATE background_tasks SET lease_expires_at=now()+interval '15 seconds',updated_at=now()
          WHERE id=$1 AND owner_token=$2 AND lease_expires_at>now() RETURNING cancel_requested`, [run.id, run.token]);
        if (!result.rowCount) await abort(run, new DomainError('TASK_INTERRUPTED', interrupted, 409));
        else if (result.rows[0].cancel_requested) await abort(run, new DOMException(cancelled, 'AbortError'));
      } catch { await abort(run, new DomainError('TASK_INTERRUPTED', interrupted, 503)).catch(() => undefined); }
      finally { heartbeat(run); }
    }, 5000);
    run.heartbeat.unref();
  };
  const perform = async (row: Row, run: ActiveRun) => {
    await Promise.resolve();
    run.deadline = setTimeout(() => { void abort(run, new DOMException(timedOut, 'TimeoutError')).catch(() => undefined); }, 30_000);
    run.deadline.unref();
    heartbeat(run);
    try {
      const payload = backgroundTaskInputSchema.parse(row.input);
      const budget = row.execution_budget_ms == null ? await executionBudget?.(String(row.user_id),payload) ?? executionBudgetMs : Number(row.execution_budget_ms);
      if (!Number.isInteger(budget) || budget<1000 || budget>1_800_000) throw new DomainError('INVALID_BUDGET','后台执行预算无效');
      const pinned=await pool.query("UPDATE background_tasks SET execution_budget_ms=COALESCE(execution_budget_ms,$3) WHERE id=$1 AND owner_token=$2 AND status='running' AND lease_expires_at>now() RETURNING execution_budget_ms", [run.id,run.token,budget]);
      if (!pinned.rowCount) throw new DomainError('TASK_INTERRUPTED',interrupted,409);
      const selectedBudget=Number(pinned.rows[0].execution_budget_ms);
      clearTimeout(run.deadline);
      run.deadline=setTimeout(()=>{void abort(run,new DOMException(timedOut,'TimeoutError')).catch(()=>undefined);},selectedBudget);run.deadline.unref();
      const followup = row.active_followup ? (await pool.query("SELECT * FROM background_task_followups WHERE task_id=$1 AND id=$2 AND status='running'", [run.id, row.active_followup])).rows[0] : undefined;
      if (row.active_followup && !followup) throw new DomainError('TASK_FOLLOWUP_CONFLICT', '追加要求状态已变化，请核查任务', 409);
      run.controller.signal.throwIfAborted();
      const requestId = followup ? String(followup.id) : payload.requestId;
      const initialPlan = row.plan && row.plan_request_id === requestId ? taskPlanSchema.parse(row.plan) : undefined;
      const result = await execute(String(row.user_id), { ...payload, ...(followup ? { requestId, content: String(followup.content), create: false } : {}), retry: Number(row.attempt) > 1, executionBudgetMs:selectedBudget, originalRequestId:payload.requestId, initialPlan }, run.controller.signal, async event => {
        run.controller.signal.throwIfAborted();
        const value = taskEventSchema.parse(event);
        if (value.plan && !['plan','step'].includes(value.kind)) throw new DomainError('INVALID_PLAN_EVENT','计划快照只能由计划或步骤事件携带');
        if ((value.kind === 'worker') !== Boolean(value.worker) || (value.kind === 'worker' && (value.plan || value.toolName || value.errorCode))) throw new DomainError('INVALID_WORKER_EVENT','Worker 快照只能由 Worker 事件携带');
        await transaction(pool, async client => {
          const owned = await client.query("SELECT plan,plan_request_id,workers FROM background_tasks WHERE id=$1 AND owner_token=$2 AND status='running' AND cancel_requested=false AND lease_expires_at>now() FOR UPDATE", [run.id,run.token]);
          if (!owned.rowCount) throw new DomainError('TASK_INTERRUPTED',interrupted,409);
          if (value.worker) {
            const workers = (owned.rows[0].workers ?? []) as BackgroundTaskWorker[];
            const previous = workers.find(worker => worker.requestId === requestId && worker.workerId === value.worker!.workerId);
            const next = { ...value.worker, requestId };
            if (previous && isDeepStrictEqual(previous,next)) return;
            if ((value.worker.status === 'running' && value.worker.finishedAt) || (value.worker.finishedAt && Date.parse(value.worker.finishedAt) < Date.parse(value.worker.startedAt))) throw new DomainError('INVALID_WORKER_EVENT','Worker 完成时间与状态不一致');
            if (previous && (previous.status !== 'running' || previous.startedAt !== next.startedAt)) throw new DomainError('INVALID_WORKER_TRANSITION','Worker 终态不能回退或覆盖');
            if (!previous && (value.worker.status !== 'running' || workers.filter(worker => worker.requestId === requestId).length >= 4)) throw new DomainError('WORKER_LIMIT','每个请求最多启动四个 Worker');
            const snapshot = previous ? workers.map(worker => worker === previous ? next : worker) : [...workers,next];
            await client.query('UPDATE background_tasks SET workers=$3 WHERE id=$1 AND owner_token=$2',[run.id,run.token,JSON.stringify(snapshot)]);
            await appendWorkerEvent(client,run.id,value.text,value.worker);
            return;
          }
          if (value.plan) {
            const previous = owned.rows[0].plan_request_id === requestId ? owned.rows[0].plan as TaskPlan | undefined : undefined;
            validateTaskPlanTransition(previous ?? undefined,value.plan);
            await client.query('UPDATE background_tasks SET plan=$3,plan_request_id=$4 WHERE id=$1 AND owner_token=$2', [run.id,run.token,JSON.stringify(value.plan),requestId]);
          }
          // The current bounded snapshot is independent of the bounded event archive.
          await client.query("INSERT INTO background_task_events(task_id,kind,text,plan,tool_name,error_code) SELECT $1,$2,$3,$4,$5,$6 WHERE (SELECT count(*) FROM background_task_events WHERE task_id=$1)<1000", [run.id,value.kind,value.text,JSON.stringify(value.plan ?? null),value.toolName ?? null,value.errorCode ?? null]);
        });
      });
      if (run.controller.signal.aborted) await markAborted(run);
      else {
        const serialized = JSON.stringify(result ?? null);
        const output = Buffer.byteLength(serialized) > 2 * 1024 * 1024 ? { truncated: true, conversationId: payload.conversationId, notice: '任务已结束，完整结果请打开对话查看。' } : result ?? null;
        // Complete and promote a queued followup atomically so observers never see a transient terminal task between the two turns.
        const completed = await transaction(pool, async client => {
          await queueLock(client);
          const updated = await client.query(`UPDATE background_tasks SET status='completed',progress=1,result=$3,error=NULL,finished_at=now(),updated_at=now()
            WHERE id=$1 AND owner_token=$2 AND status='running' AND cancel_requested=false AND lease_expires_at>now() RETURNING *`, [run.id, run.token, JSON.stringify(output)]);
          if (!updated.rowCount) return false;
          const task = updated.rows[0] as Row;
          if (task.active_followup) await client.query("UPDATE background_task_followups SET status='completed',error=NULL,updated_at=now() WHERE task_id=$1 AND id=$2 AND status='running'", [run.id, task.active_followup]);
          else await client.query('UPDATE background_tasks SET original_completed=true WHERE id=$1', [run.id]);
          await finalizeWorkers(client, task);
          const pending = await client.query("SELECT id FROM background_task_followups WHERE task_id=$1 AND status='queued' ORDER BY created_at,id LIMIT 1", [run.id]);
          if (pending.rowCount) await client.query("UPDATE background_tasks SET status='queued',active_followup=NULL,owner_token=NULL,lease_expires_at=NULL,finished_at=NULL WHERE id=$1 AND owner_token=$2", [run.id, run.token]);
          return true;
        });
        if (!completed) {
          await finishUpdate(`UPDATE background_tasks SET status=CASE WHEN cancel_requested THEN 'cancelled' ELSE 'failed' END,
            result=NULL,error=CASE WHEN cancel_requested THEN $3 ELSE $4 END,progress=0,finished_at=now(),updated_at=now()
            WHERE id=$1 AND owner_token=$2 AND status='running'`, [run.id, run.token, cancelled, interrupted]);
        }
      }
    } catch (reason) {
      if (run.controller.signal.aborted) await markAborted(run);
      else if (reason instanceof DomainError && ['AGENT_WAITING_APPROVAL','AGENT_WAITING_INPUT'].includes(reason.code)) {
        await finishUpdate(`UPDATE background_tasks SET status=CASE WHEN cancel_requested THEN 'cancelled' WHEN resume_requested THEN 'queued' ELSE $3 END,
          resume_requested=false,result=NULL,error=CASE WHEN cancel_requested THEN $4 ELSE NULL END,finished_at=CASE WHEN cancel_requested THEN now() ELSE NULL END,
          owner_token=CASE WHEN cancel_requested THEN owner_token ELSE NULL END,lease_expires_at=CASE WHEN cancel_requested THEN lease_expires_at ELSE NULL END,updated_at=now()
          WHERE id=$1 AND owner_token=$2 AND status='running' AND lease_expires_at>now()`, [run.id,run.token,reason.code==='AGENT_WAITING_APPROVAL'?'waiting_approval':'waiting_input',cancelled]);
      }
      else await finishUpdate(`UPDATE background_tasks SET status=CASE WHEN cancel_requested THEN 'cancelled' ELSE 'failed' END,
        result=NULL,error=CASE WHEN cancel_requested THEN $3 ELSE $4 END,progress=0,finished_at=now(),updated_at=now()
        WHERE id=$1 AND owner_token=$2 AND status='running'`, [run.id, run.token, cancelled, reason instanceof DomainError ? reason.message : '后台任务未完成。请核查对话和执行回执后再重试。']);
    } finally {
      if (run.deadline) clearTimeout(run.deadline);
      if (run.heartbeat) clearTimeout(run.heartbeat);
      await transaction(pool, async client => {
        await queueLock(client);
        const current = await client.query('SELECT * FROM background_tasks WHERE id=$1 AND owner_token=$2 FOR UPDATE', [run.id, run.token]);
        if (!current.rowCount) return;
        const task = current.rows[0];
        if (task.active_followup && ['running','completed','failed','cancelled'].includes(task.status)) await client.query('UPDATE background_task_followups SET status=$3,error=$4,updated_at=now() WHERE task_id=$1 AND id=$2 AND status=\'running\'', [run.id,task.active_followup,task.status==='running'?'failed':task.status,task.status==='running'?interrupted:task.error]);
        if (task.status === 'completed' && !task.cancel_requested) {
          if (!task.active_followup) await client.query('UPDATE background_tasks SET original_completed=true WHERE id=$1', [run.id]);
          const pending = await client.query("SELECT id FROM background_task_followups WHERE task_id=$1 AND status='queued' ORDER BY created_at,id LIMIT 1", [run.id]);
          if (pending.rowCount) await client.query("UPDATE background_tasks SET status='queued',active_followup=NULL,owner_token=NULL,lease_expires_at=NULL,finished_at=NULL WHERE id=$1 AND owner_token=$2", [run.id,run.token]);
        }
      }).catch(() => undefined);
      await finishUpdate(`UPDATE background_tasks SET
        status=CASE WHEN status='running' THEN CASE WHEN cancel_requested THEN 'cancelled' ELSE 'failed' END ELSE status END,
        error=CASE WHEN status='running' THEN CASE WHEN cancel_requested THEN $3 ELSE $4 END ELSE error END,
        result=CASE WHEN status='running' THEN NULL ELSE result END,finished_at=CASE WHEN status='running' THEN now() ELSE finished_at END,
        owner_token=NULL,lease_expires_at=NULL,updated_at=now() WHERE id=$1 AND owner_token=$2`, [run.id, run.token, cancelled, interrupted]).catch(() => undefined);
      if (active.get(run.id)===run) active.delete(run.id);
      schedule();
    }
  };
  async function claim(): Promise<Row | null> {
    return transaction(pool, async client => {
      await queueLock(client);
      const waiting: string[] = [];
      if (recoverExpired) {
        const expired = await client.query("SELECT * FROM background_tasks WHERE status='running' AND owner_token IS NOT NULL AND lease_expires_at<=now() ORDER BY created_at,id LIMIT 4 FOR UPDATE SKIP LOCKED");
        for (const task of expired.rows) if (await recoverExpired(client,task) === 'waiting') waiting.push(String(task.id));
      }
      const expiredTasks = await client.query(`UPDATE background_tasks SET status=CASE WHEN status='running' THEN CASE WHEN cancel_requested THEN 'cancelled' ELSE 'failed' END ELSE status END,
        error=CASE WHEN status='running' THEN CASE WHEN cancel_requested THEN $1 ELSE $2 END ELSE error END,
        result=CASE WHEN status='running' THEN NULL ELSE result END,finished_at=CASE WHEN status='running' THEN now() ELSE finished_at END,
        owner_token=NULL,lease_expires_at=NULL,updated_at=now()
        WHERE owner_token IS NOT NULL AND lease_expires_at<=now() AND NOT(id=ANY($3::uuid[])) RETURNING *`, [cancelled, interrupted, waiting]);
      for (const task of expiredTasks.rows) await finalizeWorkers(client,task);
      await client.query("UPDATE background_task_followups f SET status=t.status,error=t.error,updated_at=now() FROM background_tasks t WHERE t.id=f.task_id AND t.active_followup=f.id AND t.status IN ('failed','cancelled') AND t.owner_token IS NULL AND f.status='running'");
      const occupied = await client.query('SELECT count(*)::int AS count FROM background_tasks WHERE owner_token IS NOT NULL');
      if (occupied.rows[0].count >= 4 || closing) return null;
      const candidate = await client.query(`SELECT task.* FROM background_tasks task WHERE task.status='queued'
        AND NOT EXISTS(SELECT 1 FROM background_tasks running WHERE running.user_id=task.user_id AND running.owner_token IS NOT NULL)
        ORDER BY task.created_at,task.id LIMIT 1 FOR UPDATE OF task SKIP LOCKED`);
      if (!candidate.rowCount) return null;
      const task = candidate.rows[0];
      let followupId = task.active_followup ?? null;
      if (task.original_completed && !followupId) {
        const next = await client.query("SELECT id,content FROM background_task_followups WHERE task_id=$1 AND status='queued' ORDER BY created_at,id LIMIT 1 FOR UPDATE", [task.id]);
        if (next.rowCount) {
          followupId = next.rows[0].id;
          await client.query("UPDATE background_task_followups SET status='running',updated_at=now() WHERE id=$1", [followupId]);
          await client.query("INSERT INTO background_task_events(task_id,kind,text) VALUES($1,'followup','开始处理追加要求')", [task.id]);
        }
      }
      if (followupId) await client.query("UPDATE background_task_followups SET status='running',error=NULL,updated_at=now() WHERE id=$1 AND task_id=$2 AND status IN ('queued','failed','cancelled')", [followupId,task.id]);
      const result = await client.query(`UPDATE background_tasks SET status='running',progress=0.1,owner_token=$2,active_followup=$3,
        lease_expires_at=now()+interval '15 seconds',started_at=now(),updated_at=now(),finished_at=NULL,error=NULL,result=NULL
        WHERE id=$1 AND status='queued' RETURNING *`, [task.id, randomUUID(), followupId]);
      return result.rows[0] as Row;
    });
  }
  async function poll() {
    const probe = { text:'SELECT 1',query_timeout:5000 };
    await pool.query(probe);
    while (!closing && active.size < 4) {
      const row = await claim();
      if (!row) break;
      if (closing) {
        await pool.query("UPDATE background_tasks SET status='queued',progress=0,owner_token=NULL,lease_expires_at=NULL,started_at=NULL WHERE id=$1 AND owner_token=$2 AND status='running'", [row.id, row.owner_token]);
        break;
      }
      const run: ActiveRun = { id: String(row.id), token: String(row.owner_token), controller: new AbortController(), promise: Promise.resolve() };
      active.set(run.id, run);
      run.promise = perform(row, run).catch(() => { app.log.error({ code: 'TASK_RESULT_UNAVAILABLE' }, 'Background task result unavailable'); });
    }
  }

  async function cancelTask(userId: string,id: string) {
    const task = await transaction(pool, async client => {
      const current = await owned(client,userId,id,true);
      if (!['queued','running','waiting_approval','waiting_input'].includes(String(current.status))) return mapTask(current);
      await client.query("UPDATE background_task_followups SET status='cancelled',error=$2,updated_at=now() WHERE task_id=$1 AND status='queued'", [id,cancelled]);
      const result = await client.query(`UPDATE background_tasks SET cancel_requested=true,resume_requested=false,status=CASE WHEN status='running' THEN status ELSE 'cancelled' END,
        error=CASE WHEN status='running' THEN error ELSE $3 END,finished_at=CASE WHEN status='running' THEN finished_at ELSE now() END,updated_at=now()
        WHERE id=$1 AND user_id=$2 RETURNING *`,[id,userId,cancelled]);
      await finalizeWorkers(client,result.rows[0]);
      return mapTask(result.rows[0]);
    });
    const run=active.get(id);
    if(run && task.cancelRequested) await abort(run,new DOMException(cancelled,'AbortError'));
    schedule();
    return task;
  }
  const controls = {
    ready: () => started && !closing && healthy,
    async resume(userId: string,requestId: string): Promise<boolean> {
      const found=await transaction(pool,async client=>{
        await queueLock(client);
        const result=await client.query('SELECT * FROM background_tasks WHERE user_id=$1 AND (request_id=$2 OR active_followup=$2) FOR UPDATE',[userId,requestId]);
        if(!result.rowCount) return false;
        const task=result.rows[0];
        if(task.status==='queued' || task.resume_requested===true) return true;
        if(!['running','waiting_approval','waiting_input'].includes(task.status)) throw new DomainError('TASK_NOT_WAITING','后台任务已结束，不能恢复',409);
        await checkQueueCapacity(client,userId);
        await client.query("UPDATE background_tasks SET status=CASE WHEN status='running' THEN status ELSE 'queued' END,resume_requested=(status='running'),error=NULL,result=NULL,finished_at=NULL,updated_at=now() WHERE id=$1",[task.id]);
        return true;
      });
      schedule();
      return found;
    },
    async cancel(userId: string,requestId: string): Promise<boolean> {
      const row=await pool.query('SELECT id FROM background_tasks WHERE user_id=$1 AND (request_id=$2 OR active_followup=$2)',[userId,requestId]);
      if(!row.rowCount) return false;
      await cancelTask(userId,row.rows[0].id);return true;
    },
  };
  app.post('/api/tasks', async (request, reply) => {
    const userId = await requireUser(request);
    const input = backgroundTaskInputSchema.parse(request.body);
    const task = await transaction(pool, async client => {
      await queueLock(client);
      const existing = await client.query('SELECT * FROM background_tasks WHERE id=$1', [input.id]);
      if (existing.rowCount) {
        if (existing.rows[0].user_id !== userId) throw new DomainError('NOT_FOUND', '任务不存在', 404);
        if (!isDeepStrictEqual(backgroundTaskInputSchema.parse(existing.rows[0].input), input)) throw new DomainError('TASK_INPUT_CONFLICT', '同一任务不能更换原始请求', 409);
        return mapTask(existing.rows[0]);
      }
      if ((await client.query('SELECT id FROM background_tasks WHERE user_id=$1 AND request_id=$2', [userId, input.requestId])).rowCount) throw new DomainError('TASK_REQUEST_CONFLICT', '这条消息已经建立后台任务', 409);
      await validateSources(client, userId, input);
      await checkQueueCapacity(client, userId);
      const result = await client.query(`INSERT INTO background_tasks(id,user_id,conversation_id,request_id,input,status) VALUES($1,$2,$3,$4,$5,'queued') RETURNING *`, [input.id, userId, input.conversationId, input.requestId, JSON.stringify(input)]);
      return mapTask(result.rows[0]);
    });
    schedule();
    return reply.code(202).send(task);
  });
  app.get('/api/tasks', async request => {
    const userId = await requireUser(request);
    const query = z.object({ status: z.enum(['queued', 'running', 'waiting_approval', 'waiting_input', 'completed', 'failed', 'cancelled', 'unknown']).optional(), limit: z.coerce.number().int().min(1).max(100).default(20), offset: z.coerce.number().int().min(0).max(100_000).default(0) }).strict().parse(request.query);
    const rows = await pool.query('SELECT * FROM background_tasks WHERE user_id=$1 AND ($2::text IS NULL OR status=$2) ORDER BY created_at DESC,id DESC LIMIT $3 OFFSET $4', [userId, query.status ?? null, query.limit + 1, query.offset]);
    return { items: rows.rows.slice(0, query.limit).map(mapTask), nextOffset: rows.rows.length > query.limit ? query.offset + query.limit : null } satisfies BackgroundTaskPage;
  });
  app.get('/api/tasks/:id', async request => {
    const userId=await requireUser(request); const task=mapTask(await owned(pool,userId,uuid.parse((request.params as {id:string}).id)));
    const requests=await pool.query('SELECT id FROM background_task_followups WHERE task_id=$1',[task.id]);
    const ids=[task.requestId,...requests.rows.map(row=>String(row.id))];
    let successfulOperations=0;
    const tables=(await pool.query("SELECT to_regclass('agent_workspace_receipts') AS workspace,to_regclass('library_generated_receipts') AS generated")).rows[0];
    if(tables.workspace) successfulOperations+=Number((await pool.query("SELECT count(*)::int AS count FROM agent_workspace_receipts WHERE user_id=$1 AND request_id=ANY($2::uuid[]) AND result->>'outcome'='succeeded'",[userId,ids])).rows[0].count);
    if(tables.generated) successfulOperations+=Number((await pool.query('SELECT count(*)::int AS count FROM library_generated_receipts WHERE user_id=$1 AND request_id=ANY($2::uuid[]) AND files IS NOT NULL',[userId,ids])).rows[0].count);
    const replyStatus=task.status==='completed'?'completed':['failed','cancelled','unknown'].includes(task.status)?'failed':'pending';
    return {...task,successfulOperations,replyStatus,executionOutcome:task.status==='completed'?'succeeded':successfulOperations>0?'partial':task.status==='queued'&&!task.startedAt?'not_started':'unknown'};
  });
  app.post('/api/tasks/:id/cancel', async request => {
    const userId = await requireUser(request);
    const id = uuid.parse((request.params as { id: string }).id);
    z.object({}).strict().optional().parse(request.body);
    const task = await cancelTask(userId,id);
    if (onCancel) {
      const current = await owned(pool,userId,id);
      await onCancel(userId,current.active_followup ? String(current.active_followup) : task.requestId);
    }
    return task;
  });
  app.get('/api/tasks/:id/events', async request => {
    const userId = await requireUser(request); const id = uuid.parse((request.params as { id: string }).id);
    const task = await owned(pool,userId,id);
    const { after, limit } = z.object({ after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0), limit: z.coerce.number().int().min(1).max(100).default(50) }).strict().parse(request.query);
    const events = await pool.query('SELECT id,kind,text,created_at,plan,tool_name,error_code,worker FROM background_task_events WHERE task_id=$1 AND id>$2 ORDER BY id LIMIT $3', [id,after,limit+1]);
    const items = events.rows.slice(0,limit).map(row => ({ id:Number(row.id),kind:row.kind,text:row.text,createdAt:date(row.created_at), ...(row.worker ? {worker:workerExecutionSchema.parse(row.worker)} : {}), ...(row.plan ? {plan:taskPlanSchema.parse(row.plan)} : {}), ...(row.tool_name ? {toolName:row.tool_name} : {}), ...(row.error_code ? {errorCode:row.error_code} : {}) }));
    return { items, nextCursor: events.rows.length>limit ? items.at(-1)!.id : null, ...(task.plan ? {plan:taskPlanSchema.parse(task.plan),planRequestId:String(task.plan_request_id)} : {}) };
  });
  app.get('/api/tasks/:id/followups', async request => {
    const userId = await requireUser(request); const id = uuid.parse((request.params as { id: string }).id); await owned(pool,userId,id);
    const rows = await pool.query('SELECT id,content,status,error,created_at FROM background_task_followups WHERE task_id=$1 ORDER BY created_at,id LIMIT 20', [id]);
    return { items:rows.rows.map(row => ({ id:row.id,content:row.content,status:row.status,error:row.error,createdAt:date(row.created_at) })) };
  });
  app.post('/api/tasks/:id/followups', async (request,reply) => {
    const userId = await requireUser(request); const id = uuid.parse((request.params as { id: string }).id);
    const input = z.object({ id:uuid,content:z.string().trim().min(1).max(8000) }).strict().parse(request.body);
    const value = await transaction(pool, async client => {
      await queueLock(client); const task = await owned(client,userId,id,true);
      const existing = await client.query('SELECT * FROM background_task_followups WHERE id=$1', [input.id]);
      if (existing.rowCount) {
        if (existing.rows[0].task_id!==id) throw new DomainError('FOLLOWUP_CONFLICT','追加要求身份已被使用',409);
        if (existing.rows[0].content!==input.content) throw new DomainError('FOLLOWUP_CONFLICT','同一追加要求不能修改内容',409);
        return existing.rows[0];
      }
      if (task.cancel_requested || ['failed','cancelled','unknown'].includes(String(task.status))) throw new DomainError('TASK_NOT_ACTIVE','先核查并恢复任务后再追加要求',409);
      const count = await client.query('SELECT count(*)::int AS count FROM background_task_followups WHERE task_id=$1', [id]);
      if (count.rows[0].count>=20) throw new DomainError('FOLLOWUP_LIMIT','每个任务最多追加二十项要求',429);
      if (task.status==='completed' && !task.owner_token) {
        await checkQueueCapacity(client,userId);
        await client.query("UPDATE background_tasks SET status='queued',original_completed=true,active_followup=NULL,finished_at=NULL,updated_at=now() WHERE id=$1", [id]);
      }
      const result = await client.query('INSERT INTO background_task_followups(id,task_id,content) VALUES($1,$2,$3) RETURNING *', [input.id,id,input.content]);
      await client.query("INSERT INTO background_task_events(task_id,kind,text) VALUES($1,'followup','已受理追加要求，等待安全执行边界')", [id]);
      return result.rows[0];
    });
    schedule(); return reply.code(202).send({ id:value.id,content:value.content,status:value.status,error:value.error,createdAt:date(value.created_at) });
  });
  app.post('/api/tasks/:id/retry', async (request, reply) => {
    const userId = await requireUser(request);
    const id = uuid.parse((request.params as { id: string }).id);
    z.object({}).strict().optional().parse(request.body);
    const task = await transaction(pool, async client => {
      await queueLock(client);
      const current = await owned(client, userId, id, true);
      if (!['failed', 'cancelled'].includes(String(current.status))) throw new DomainError('TASK_NOT_RETRYABLE', '只能重试失败或取消的任务', 409);
      if (current.owner_token && new Date(String(current.lease_expires_at)).getTime() > Date.now()) throw new DomainError('TASK_STILL_STOPPING', '上次执行仍在停止，请稍后核查回执再重试', 409);
      const input = backgroundTaskInputSchema.parse(current.input);
      await validateSources(client, userId, input);
      await checkQueueCapacity(client, userId);
      const result = await client.query(`UPDATE background_tasks SET status='queued',attempt=attempt+1,progress=0,result=NULL,error=NULL,
        cancel_requested=false,resume_requested=false,owner_token=NULL,lease_expires_at=NULL,started_at=NULL,finished_at=NULL,updated_at=now() WHERE id=$1 RETURNING *`, [id]);
      return mapTask(result.rows[0]);
    });
    schedule();
    return reply.code(202).send(task);
  });
  app.addHook('onReady', async () => { started = true; schedule(); });
  app.addHook('onClose', async () => {
    closing = true;
    if (pollTimer) clearTimeout(pollTimer);
    const runs = [...active.values()];
    const aborted = runs.map(run => abort(run, new DomainError('TASK_INTERRUPTED', interrupted, 503)).catch(() => undefined));
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...aborted, ...runs.map(run => run.promise), ...(polling ? [polling] : [])]),
        new Promise<void>(resolve => { deadline = setTimeout(resolve, 2000); deadline.unref(); }),
      ]);
    } finally {
      if (deadline) clearTimeout(deadline);
      for (const run of active.values()) {
        if (run.deadline) clearTimeout(run.deadline);
        if (run.heartbeat) clearTimeout(run.heartbeat);
      }
    }
  });
  return controls;
}
