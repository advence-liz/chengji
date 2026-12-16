import { workspaceCapability } from './workspace-service.ts';
import { scheduleVerificationResultSchema, renderScheduleVerification, unverifiedSchedule } from '../../../packages/core/src/schedule-verification.ts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { createNoteSchema, documentSchema, noteActionSchema, textToDocument, DomainError, type Conversation, type ConversationDetail, type ConversationMessage, type ConversationPage, type ConversationWorkingState, type DocumentNode, type Note, type NoteAction, type NoteChange, type Proposal } from '../../../packages/core/src/index.ts';
import type { ConversationReply } from '../../../packages/agent/src/index.ts';
import { workerExecutionSchema, type WorkerExecution } from '../../../packages/core/src/tasks.ts';
import { mapNote, NotesStore, proposalInputSchema, transaction } from './store.ts';
import { applyAutomaticPersonalMemory } from './personal-memory.ts';

export async function migrateConversationMemory(pool: Pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS agent_working_checkpoints (
      conversation_id uuid PRIMARY KEY REFERENCES agent_conversations(id),
      state jsonb NOT NULL
    );
    ALTER TABLE agent_conversations ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
    ALTER TABLE agent_messages DROP CONSTRAINT IF EXISTS agent_messages_status_check;
    ALTER TABLE agent_messages ADD CONSTRAINT agent_messages_status_check CHECK(status IN ('running','waiting_approval','waiting_input','completed','failed'));
    ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS business_results jsonb NOT NULL DEFAULT '[]';
    ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS memory_suggestion jsonb;
    ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS note_change jsonb;
    ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS workers jsonb NOT NULL DEFAULT '[]';
    CREATE INDEX IF NOT EXISTS agent_messages_undoable_append_idx ON agent_messages(conversation_id,(note_change->>'noteId'),ordinal DESC)
      WHERE role='assistant' AND status='completed' AND note_change->>'kind'='append' AND note_change->>'undoneBy' IS NULL;
  `);
}

type Row = Record<string, unknown>;
export type ConversationTurn = { content: string; requestId: string; retry?: boolean };
export type ClaimedTurn = { assistantId: string; attempt: string; requestId: string; content: string; created: boolean };
const interrupted = '上次回复因服务中断未完成。消息已保留，可以重试。';
const iso = (value: unknown) => value instanceof Date ? value.toISOString() : String(value);
// Evaluated inside the parent UPDATE, so cancellation/expiry and child termination are atomic.
export const terminateConversationWorkers = (status: 'failed' | 'cancelled', errorCode: string) => `(SELECT COALESCE(jsonb_agg(CASE WHEN worker->>'status'='running' THEN worker || jsonb_build_object('status','${status}','finishedAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'errorCode','${errorCode}') ELSE worker END ORDER BY ordinal), '[]'::jsonb) FROM jsonb_array_elements(workers) WITH ORDINALITY AS child(worker,ordinal))`;
export function mapConversation(row: Row): Conversation {
  return { id: String(row.id), title: String(row.title), noteId: row.note_id ? String(row.note_id) : null, noteTitle: row.note_title ? String(row.note_title) : null, createdAt: iso(row.created_at), updatedAt: row.sort_time ? String(row.sort_time) : iso(row.updated_at) };
}
function mapMessage(row: Row): ConversationMessage {
  const value = row.proposal as Row | null;
  const proposal: Proposal | null = value ? { id: String(value.id), noteId: String(value.note_id), baseRevision: Number(value.base_revision), title: String(value.title), document: value.document as Proposal['document'], summary: String(value.summary), status: value.status as Proposal['status'], createdAt: iso(value.created_at), expiresAt: iso(value.expires_at) } : null;
  return { id: String(row.id), requestId: String(row.request_id), role: row.role as ConversationMessage['role'], content: String(row.content), status: row.status as ConversationMessage['status'], error: row.error ? String(row.error) : null, proposal, savedNote: row.saved_note_id ? { id: String(row.saved_note_id), title: String(row.saved_note_title) } : null, createdAt: iso(row.created_at), ...(Array.isArray(row.business_results) && row.business_results.length ? { businessResults: row.business_results as ConversationMessage['businessResults'] } : {}), ...(row.memory_suggestion ? { memorySuggestion: row.memory_suggestion as ConversationMessage['memorySuggestion'] } : {}), ...(row.note_change ? { noteChange: row.note_change as NoteChange } : {}), ...(Array.isArray(row.workers) && row.workers.length ? { workers: row.workers as WorkerExecution[] } : {}) };
}

export class ConversationStore {
  constructor(readonly pool: Pool) {}

  private async freshMessages(userId:string,messages:ConversationMessage[],client:Pool|PoolClient=this.pool) {
    for(const message of messages) {
      const receipt=message.businessResults?.findLast(entry=>entry.tool==='schedule_verification');
      if(!receipt) continue;
      const parsed=scheduleVerificationResultSchema.safeParse(receipt.data);
      const capability=workspaceCapability(client as Pool,userId,message.requestId);
      const result=parsed.success ? await capability.revalidateSchedule!(parsed.data,new AbortController().signal) : unverifiedSchedule('INVALID_VERIFICATION_RESULT');
      message.verification=result;
      message.businessResults=message.businessResults?.map(entry=>entry.tool==='schedule_verification'?{...entry,data:result}:entry.tool==='verify_schedule' && result.status==='unverified'?{...entry,data:{...result,issues:result.issues}}:entry);
      if(parsed.success && parsed.data.status!==result.status) message.content=renderScheduleVerification(result);
    }
    return messages;
  }

  private async owned(client: Pool | PoolClient, userId: string, id: string, lock = false) {
    const result = await client.query(`SELECT *,to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_time FROM agent_conversations WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL${lock ? ' FOR UPDATE' : ''}`, [id, userId]);
    if (!result.rowCount) throw new DomainError('NOT_FOUND', '对话不存在', 404);
    return result.rows[0] as Row;
  }

  async list(userId: string, cursor?: string): Promise<ConversationPage> {
    let before: [string, string] | undefined;
    if (cursor) {
      try { before = z.tuple([z.string().datetime({ offset: true }), z.string().uuid()]).parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))); }
      catch { throw new DomainError('INVALID_CURSOR', '历史对话分页位置无效'); }
    }
    const result = await this.pool.query(`SELECT *,to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_time FROM agent_conversations WHERE user_id=$1 AND deleted_at IS NULL ${before ? 'AND (updated_at,id)<($2::timestamptz,$3::uuid)' : ''} ORDER BY updated_at DESC,id DESC LIMIT 51`, before ? [userId, ...before] : [userId]);
    const page = result.rows.slice(0, 50);
    const last = page.at(-1);
    return { items: page.map(mapConversation), nextCursor: result.rows.length > 50 && last ? Buffer.from(JSON.stringify([last.sort_time, last.id])).toString('base64url') : null };
  }

  async detail(userId: string, id: string, recent = false): Promise<ConversationDetail> {
    const conversation = await this.owned(this.pool, userId, id);
    await this.pool.query(`UPDATE agent_messages SET status='failed',error=$2,attempt=NULL,lease_expires_at=NULL,workers=${terminateConversationWorkers('failed', 'TURN_LEASE_LOST')} WHERE conversation_id=$1 AND status='running' AND lease_expires_at<=now()`, [id, interrupted]);
    const result = await this.pool.query(`SELECT m.*,to_jsonb(p) AS proposal,n.title AS saved_note_title FROM agent_messages m LEFT JOIN proposals p ON p.id=m.proposal_id AND p.user_id=$2 LEFT JOIN notes n ON n.id=m.saved_note_id AND n.user_id=$2 WHERE m.conversation_id=$1 ORDER BY m.ordinal ${recent ? 'DESC LIMIT 51' : 'ASC'}`, [id, userId]);
    if (recent) return { conversation: mapConversation(conversation), messages: await this.freshMessages(userId,result.rows.slice(0, 50).reverse().map(mapMessage)), hasEarlierMessages: result.rows.length > 50 };
    return { conversation: mapConversation(conversation), messages: await this.freshMessages(userId,result.rows.map(mapMessage)) };
  }

  async executionInput(userId: string, id: string, requestId: string) {
    const conversation = await this.owned(this.pool, userId, id);
    const current = await this.pool.query('SELECT * FROM agent_messages WHERE conversation_id=$1 AND request_id=$2 ORDER BY ordinal', [id, requestId]);
    const noteId = conversation.note_id ? String(conversation.note_id) : null;
    const previous = noteId ? await this.pool.query(`SELECT id,note_change FROM agent_messages
      WHERE conversation_id=$1 AND role='assistant' AND status='completed'
      AND note_change->>'kind'='append' AND note_change->>'undoneBy' IS NULL AND note_change->>'noteId'=$2
      ORDER BY ordinal DESC LIMIT 1`, [id, noteId]) : null;
    const row = previous?.rows[0];
    return { noteId, messages: current.rows.map(mapMessage), undoable: row ? { messageId: String(row.id), summary: (row.note_change as NoteChange).summary } : null };
  }

  async workingState(userId: string, id: string, excludeRequestId?: string): Promise<{ state: ConversationWorkingState | null; messages: ConversationMessage[] }> {
    return transaction(this.pool, async (client) => {
      await this.owned(client, userId, id, true);
      const saved = await client.query('SELECT state FROM agent_working_checkpoints WHERE conversation_id=$1', [id]);
      const state = saved.rowCount ? saved.rows[0].state as ConversationWorkingState : null;
      const anchor = state?.throughMessageId && await client.query("SELECT ordinal FROM agent_messages WHERE conversation_id=$1 AND id=$2 AND role='assistant' AND status='completed' AND ($3::uuid IS NULL OR request_id<>$3)", [id, state.throughMessageId, excludeRequestId ?? null]);
      const ordinal = anchor ? anchor.rows[0]?.ordinal : undefined;
      const projection = `SELECT m.*,to_jsonb(p) AS proposal,n.title AS saved_note_title
        FROM history m
        LEFT JOIN proposals p ON p.id=m.proposal_id AND p.user_id=$2
        LEFT JOIN notes n ON n.id=m.saved_note_id AND n.user_id=$2
        WHERE m.conversation_id=$1 AND ($3::uuid IS NULL OR m.request_id<>$3)
          AND EXISTS (SELECT 1 FROM agent_messages a WHERE a.conversation_id=m.conversation_id AND a.request_id=m.request_id AND a.role='assistant' AND a.status='completed')
        ORDER BY m.ordinal`;
      const full = () => client.query(`WITH history AS (SELECT * FROM agent_messages WHERE conversation_id=$1) ${projection}`, [id, userId, excludeRequestId ?? null]);
      const result = ordinal === undefined ? await full() : await client.query(`WITH history AS (
        SELECT * FROM agent_messages WHERE conversation_id=$1 AND id=ANY($4::uuid[]) AND ordinal<=$5::bigint
        UNION ALL
        SELECT * FROM agent_messages WHERE conversation_id=$1 AND ordinal>$5::bigint
      ) ${projection}`, [id, userId, excludeRequestId ?? null, state!.recent.map(message => message.id), ordinal]);
      let messages = result.rows.map(mapMessage);
      if (state && ordinal !== undefined && (!messages.some(message => message.id === state.throughMessageId) || state.recent.some(old => !messages.some(message => message.id === old.id)))) {
        messages = (await full()).rows.map(mapMessage);
      }
      messages=await this.freshMessages(userId,messages,client);
      if (state) {
        const live = new Map(messages.map(message => [message.id, message]));
        state.recent = state.recent.flatMap(message => live.has(message.id) ? [live.get(message.id)!] : []);
      }
      return { state, messages };
    });
  }

  async archive(userId: string, id: string, cursor?: string): Promise<{ items: ConversationMessage[]; nextCursor: string | null }> {
    await this.owned(this.pool, userId, id);
    let before: string | null = null;
    if (cursor !== undefined) {
      before = Buffer.from(cursor, 'base64url').toString('utf8');
      if (cursor.length > 64 || !/^[1-9]\d{0,18}$/.test(before) || BigInt(before) > 9223372036854775807n || Buffer.from(before).toString('base64url') !== cursor) throw new DomainError('INVALID_CURSOR', '消息档案分页位置无效');
    }
    await this.pool.query(`UPDATE agent_messages SET status='failed',error=$2,attempt=NULL,lease_expires_at=NULL,workers=${terminateConversationWorkers('failed', 'TURN_LEASE_LOST')} WHERE conversation_id=$1 AND status='running' AND lease_expires_at<=now()`, [id, interrupted]);
    const result = await this.pool.query(`SELECT m.*,to_jsonb(p) AS proposal,n.title AS saved_note_title
      FROM agent_messages m LEFT JOIN proposals p ON p.id=m.proposal_id AND p.user_id=$2
      LEFT JOIN notes n ON n.id=m.saved_note_id AND n.user_id=$2
      WHERE m.conversation_id=$1 AND ($3::bigint IS NULL OR m.ordinal<$3)
      ORDER BY m.ordinal DESC LIMIT 51`, [id, userId, before]);
    const page = result.rows.slice(0, 50);
    const oldest = page.at(-1);
    return { items: await this.freshMessages(userId,page.reverse().map(mapMessage)), nextCursor: result.rows.length > 50 && oldest ? Buffer.from(String(oldest.ordinal)).toString('base64url') : null };
  }

  async saveAnswer(userId: string, id: string, messageId: string): Promise<Note> {
    return transaction(this.pool, async (client) => {
      const conversation = await this.owned(client, userId, id);
      const result = await client.query('SELECT * FROM agent_messages WHERE id=$1 AND conversation_id=$2 FOR UPDATE', [messageId, id]);
      if (!result.rowCount) throw new DomainError('NOT_FOUND', '回复不存在', 404);
      const message = result.rows[0];
      if (message.role !== 'assistant' || message.status !== 'completed' || !String(message.content).trim()) throw new DomainError('ANSWER_UNAVAILABLE', '只能另存已完成且有正文的 AI 回复', 409);
      if (message.saved_note_id) {
        const saved = await client.query('SELECT * FROM notes WHERE id=$1 AND user_id=$2 FOR SHARE', [message.saved_note_id, userId]);
        if (!saved.rowCount || saved.rows[0].deleted_at) throw new DomainError('SAVED_NOTE_TRASHED', '已另存的笔记在回收站中，请先恢复该笔记，不会创建重复副本', 409);
        return mapNote(saved.rows[0]);
      }
      const input = createNoteSchema.parse({ title: String(conversation.title), document: textToDocument(String(message.content)) });
      const created = await client.query('INSERT INTO notes(id,user_id,title,document) VALUES($1,$2,$3,$4) RETURNING *', [randomUUID(), userId, input.title, JSON.stringify(input.document)]);
      const note = mapNote(created.rows[0]);
      await client.query('INSERT INTO note_versions(note_id,revision,title,document) VALUES($1,$2,$3,$4)', [note.id, note.revision, note.title, JSON.stringify(note.document)]);
      await client.query('UPDATE agent_messages SET saved_note_id=$2 WHERE id=$1', [messageId, note.id]);
      return note;
    });
  }

  async claim(userId: string, id: string, turn: ConversationTurn, source?: { noteId: string | null }): Promise<ClaimedTurn | null> {
    return transaction(this.pool, async (client) => {
      if (source) {
        const existing = await client.query('SELECT user_id,note_id FROM agent_conversations WHERE id=$1', [id]);
        if (existing.rowCount && existing.rows[0].user_id !== userId) throw new DomainError('NOT_FOUND', '对话不存在', 404);
        const note = !existing.rowCount && source.noteId ? await new NotesStore(this.pool).getNote(userId, source.noteId, client) : null;
        await client.query('INSERT INTO agent_conversations(id,user_id,title,note_id,note_title) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING', [id, userId, turn.content.slice(0, 48), source.noteId, note?.title ?? null]);
      }
      const conversation = await this.owned(client, userId, id, true);
      if (source && (conversation.note_id ?? null) !== source.noteId) throw new DomainError('REQUEST_CONFLICT', '同一请求不能更换对话资料', 409);
      await client.query(`UPDATE agent_messages SET status='failed',error=$2,attempt=NULL,lease_expires_at=NULL,workers=${terminateConversationWorkers('failed', 'TURN_LEASE_LOST')} WHERE conversation_id=$1 AND status='running' AND lease_expires_at<=now()`, [id, interrupted]);
      const existing = await client.query('SELECT * FROM agent_messages WHERE conversation_id=$1 AND request_id=$2 ORDER BY ordinal', [id, turn.requestId]);
      if (existing.rowCount) {
        const user = existing.rows.find((row) => row.role === 'user');
        const assistant = existing.rows.find((row) => row.role === 'assistant');
        if (user.content !== turn.content) throw new DomainError('REQUEST_CONFLICT', '同一请求的消息内容不能改变', 409);
        if (!turn.retry || assistant.status !== 'failed') return null;
        const last = await client.query("SELECT request_id FROM agent_messages WHERE conversation_id=$1 AND role='user' ORDER BY ordinal DESC LIMIT 1", [id]);
        if (last.rows[0].request_id !== turn.requestId) throw new DomainError('RETRY_UNAVAILABLE', '只能重试最后一条未完成的消息，请继续发送新消息', 409);
        const attempt = randomUUID();
        await client.query("UPDATE agent_messages SET status='running',error=NULL,attempt=$2,lease_expires_at=now()+interval '120 seconds' WHERE id=$1", [assistant.id, attempt]);
        await client.query('UPDATE agent_conversations SET updated_at=now() WHERE id=$1', [id]);
        return { assistantId: String(assistant.id), attempt, requestId: turn.requestId, content: turn.content, created: false };
      }
      if (source && await client.query('SELECT id FROM agent_messages WHERE conversation_id=$1 LIMIT 1', [id]).then((result) => result.rowCount)) throw new DomainError('REQUEST_CONFLICT', '对话已建立，请从现有对话继续发送消息', 409);
      const waiting = await client.query("SELECT id FROM agent_messages WHERE conversation_id=$1 AND status IN ('waiting_approval','waiting_input') LIMIT 1", [id]);
      if (waiting.rowCount) throw new DomainError('RUN_WAITING', '请先处理这段对话正在等待的确认或补充信息，或取消任务', 409);
      const state = await client.query("SELECT EXISTS(SELECT 1 FROM agent_messages WHERE conversation_id=$1 AND status='running') AS running", [id]);
      if (state.rows[0].running) throw new DomainError('AGENT_BUSY', '这段对话仍在回复，请稍候', 429);
      const assistantId = randomUUID(); const attempt = randomUUID();
      await client.query("INSERT INTO agent_messages(id,conversation_id,request_id,role,content,status) VALUES($1,$2,$3,'user',$4,'completed')", [randomUUID(), id, turn.requestId, turn.content]);
      await client.query("INSERT INTO agent_messages(id,conversation_id,request_id,role,status,attempt,lease_expires_at) VALUES($1,$2,$3,'assistant','running',$4,now()+interval '120 seconds')", [assistantId, id, turn.requestId, attempt]);
      await client.query('UPDATE agent_conversations SET updated_at=now() WHERE id=$1', [id]);
      return { assistantId, attempt, requestId: turn.requestId, content: turn.content, created: true };
    });
  }

  async recordWorker(userId: string, id: string, claim: ClaimedTurn, event: WorkerExecution, binding?: { id: string; token: string }): Promise<boolean> {
    const parsed = workerExecutionSchema.safeParse(event);
    if (!parsed.success) return false;
    return transaction(this.pool, async client => {
      // Same lock order as completion/cancellation: run -> conversation -> message.
      // Legacy standalone stores may not have the optional durable runtime tables yet.
      const tables = await client.query("SELECT to_regclass('agent_runs') IS NOT NULL AS present");
      if (tables.rows[0].present) {
        const run = await client.query('SELECT *,lease_expires_at>clock_timestamp() AS live FROM agent_runs WHERE user_id=$1 AND conversation_id=$2 AND request_id=$3 FOR UPDATE', [userId, id, claim.requestId]);
        if (run.rowCount || binding) {
          const row = run.rows[0];
          if (!row || !binding || row.id !== binding.id || row.owner_token !== binding.token || row.status !== 'running' || !row.live) return false;
        }
      } else if (binding) return false;
      const conversation = await client.query('SELECT id FROM agent_conversations WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE', [id, userId]);
      if (!conversation.rowCount) return false;
      const message = await client.query("SELECT workers FROM agent_messages WHERE id=$1 AND conversation_id=$2 AND request_id=$3 AND attempt=$4 AND role='assistant' AND status='running' AND lease_expires_at>clock_timestamp() FOR UPDATE", [claim.assistantId, id, claim.requestId, claim.attempt]);
      if (!message.rowCount) return false;
      const workers = message.rows[0].workers as WorkerExecution[];
      const index = workers.findIndex(worker => worker.workerId === parsed.data.workerId);
      if (index >= 0) {
        if (workers[index].status !== 'running') return false;
        // Identity/task/start time are fixed by the first accepted event.
        workers[index] = { ...workers[index], ...parsed.data, startedAt: workers[index].startedAt, ...(workers[index].task ? { task: workers[index].task } : {}) };
      } else {
        if (workers.length >= 4) return false;
        workers.push(parsed.data);
      }
      const runFence = tables.rows[0].present ? binding
        ? 'AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id=$6 AND r.owner_token=$7 AND r.user_id=$8 AND r.conversation_id=$3 AND r.request_id=$4 AND r.status=\'running\' AND r.lease_expires_at>clock_timestamp())'
        : 'AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.user_id=$6 AND r.conversation_id=$3 AND r.request_id=$4)'
        : '';
      const values = [claim.assistantId, JSON.stringify(workers), id, claim.requestId, claim.attempt, ...(tables.rows[0].present ? binding ? [binding.id, binding.token, userId] : [userId] : [])];
      const updated = await client.query(`UPDATE agent_messages SET workers=$2 WHERE id=$1 AND conversation_id=$3 AND request_id=$4 AND attempt=$5 AND status='running' AND lease_expires_at>clock_timestamp() ${runFence} RETURNING id`, values);
      return !!updated.rowCount;
    });
  }

  async renewClaim(userId: string, id: string, claim: ClaimedTurn) {
    const result = await this.pool.query("UPDATE agent_messages m SET lease_expires_at=now()+interval '120 seconds' FROM agent_conversations c WHERE m.id=$1 AND m.attempt=$2 AND m.status='running' AND m.lease_expires_at>now() AND m.conversation_id=c.id AND c.user_id=$3 AND c.id=$4 AND m.request_id=$5 RETURNING m.id", [claim.assistantId,claim.attempt,userId,id,claim.requestId]);
    if (!result.rowCount) throw new DomainError('TURN_LEASE_LOST','回复已取消或失去消息租约',409);
  }

  async pause(userId: string, id: string, claim: ClaimedTurn, status: 'waiting_approval' | 'waiting_input', commitRun?: (client: PoolClient) => Promise<unknown>, signal?: AbortSignal) {
    return transaction(this.pool, async client => {
      await commitRun?.(client);
      const result = await client.query("UPDATE agent_messages m SET status=$6,error=NULL,attempt=NULL,lease_expires_at=NULL FROM agent_conversations c WHERE m.id=$1 AND m.attempt=$2 AND m.status='running' AND m.conversation_id=c.id AND c.user_id=$3 AND c.id=$4 AND m.request_id=$5 RETURNING m.id", [claim.assistantId, claim.attempt, userId, id, claim.requestId, status]);
      if (!result.rowCount) throw new DomainError('TURN_LEASE_LOST', '回复已失去执行权限', 409);
    }, signal);
  }

  async resumeClaim(userId: string, id: string, requestId: string): Promise<ClaimedTurn> {
    return transaction(this.pool, async client => {
      await this.owned(client, userId, id, true);
      const found = await client.query('SELECT * FROM agent_messages WHERE conversation_id=$1 AND request_id=$2 ORDER BY ordinal FOR UPDATE', [id, requestId]);
      const user = found.rows.find(row => row.role === 'user');
      const assistant = found.rows.find(row => row.role === 'assistant');
      if (!user || !assistant || !['waiting_approval', 'waiting_input'].includes(assistant.status)) throw new DomainError('TURN_NOT_WAITING', '这条消息未等待恢复', 409);
      const attempt = randomUUID();
      await client.query("UPDATE agent_messages SET status='running',attempt=$2,lease_expires_at=now()+interval '120 seconds' WHERE id=$1", [assistant.id, attempt]);
      return { assistantId: String(assistant.id), attempt, requestId, content: String(user.content), created: false };
    });
  }

  async cancelRequest(userId: string, id: string, requestId: string) {
    await this.pool.query(`UPDATE agent_messages m SET status='failed',error='任务已取消，之前成功的资料操作不会自动撤销。',attempt=NULL,lease_expires_at=NULL,workers=${terminateConversationWorkers('cancelled', 'TURN_CANCELLED')} FROM agent_conversations c WHERE m.conversation_id=c.id AND c.user_id=$1 AND c.id=$2 AND m.request_id=$3 AND m.status IN ('running','waiting_approval','waiting_input')`, [userId, id, requestId]);
  }

  private async writeDocument(client: PoolClient, userId: string, note: Note, document: DocumentNode): Promise<Note> {
    const validated = documentSchema.parse(document);
    await new NotesStore(this.pool).validateDocument(client, userId, validated);
    const result = await client.query('UPDATE notes SET document=$2,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *', [note.id, JSON.stringify(validated)]);
    const saved = mapNote(result.rows[0]);
    await client.query('INSERT INTO note_versions(note_id,revision,title,document) VALUES($1,$2,$3,$4)', [saved.id, saved.revision, saved.title, JSON.stringify(saved.document)]);
    return saved;
  }

  private async applyNoteAction(client: PoolClient, userId: string, id: string, actorId: string, action: NoteAction): Promise<NoteChange> {
    const source = await client.query('SELECT n.* FROM notes n JOIN agent_conversations c ON c.note_id=n.id WHERE c.id=$1 AND c.user_id=$2 AND n.user_id=$2 AND n.deleted_at IS NULL FOR UPDATE OF n', [id, userId]);
    if (!source.rowCount) throw new DomainError('NOT_FOUND', '关联笔记不存在或已移入回收站，未应用任何修改', 404);
    const note = mapNote(source.rows[0]);
    if (action.kind === 'append') {
      const saved = await this.writeDocument(client, userId, note, { ...note.document, content: [...note.document.content ?? [], ...action.document.content!] });
      return { kind: 'append', noteId: note.id, beforeRevision: note.revision, revision: saved.revision, summary: action.summary };
    }
    const target = await client.query("SELECT note_change FROM agent_messages WHERE id=$1 AND conversation_id=$2 AND role='assistant' AND status='completed' FOR UPDATE", [action.messageId, id]);
    const change = target.rows[0]?.note_change as NoteChange | undefined;
    if (!change || change.kind !== 'append' || change.noteId !== note.id) throw new DomainError('NOT_FOUND', '这次追加不属于当前对话', 404);
    if (change.undoneBy) throw new DomainError('APPEND_ALREADY_UNDONE', '这次追加已经撤回', 409);
    const versions = await client.query('SELECT revision,document FROM note_versions WHERE note_id=$1 AND revision=ANY($2::integer[])', [note.id, [change.beforeRevision, change.revision]]);
    const before = versions.rows.find(row => Number(row.revision) === change.beforeRevision)?.document as DocumentNode | undefined;
    const after = versions.rows.find(row => Number(row.revision) === change.revision)?.document as DocumentNode | undefined;
    const original = before?.content ?? [];
    const appended = after?.content ?? [];
    const current = note.document.content ?? [];
    // Only remove the recorded suffix when its entire prefix is unchanged; later additions stay intact.
    if (!before || !after || appended.length <= original.length || !isDeepStrictEqual(appended.slice(0, original.length), original) || !isDeepStrictEqual(current.slice(0, appended.length), appended)) throw new DomainError('UNDO_CONFLICT', '追加区域或之前的正文已有修改，无法安全撤回；当前内容已保留，请通过版本记录检查', 409);
    const saved = await this.writeDocument(client, userId, note, { ...note.document, content: [...current.slice(0, original.length), ...current.slice(appended.length)] });
    await client.query('UPDATE agent_messages SET note_change=$2 WHERE id=$1', [action.messageId, JSON.stringify({ ...change, undoneBy: actorId })]);
    return { kind: 'undo', noteId: note.id, beforeRevision: note.revision, revision: saved.revision, summary: `撤回：${change.summary}`, undoOf: action.messageId };
  }

  async undoAppend(userId: string, id: string, messageId: string) {
    await transaction(this.pool, async client => {
      await this.owned(client, userId, id, true);
      const target = await client.query('SELECT note_change FROM agent_messages WHERE id=$1 AND conversation_id=$2', [messageId, id]);
      const change = target.rows[0]?.note_change as NoteChange | undefined;
      if (!change || change.kind !== 'append') throw new DomainError('NOT_FOUND', '追加记录不存在', 404);
      if (change.undoneBy) return;
      const running = await client.query("SELECT id FROM agent_messages WHERE conversation_id=$1 AND status='running' AND lease_expires_at>now() LIMIT 1", [id]);
      if (running.rowCount) throw new DomainError('AGENT_BUSY', '请等待本轮写作完成后再撤回', 409);
      await this.applyNoteAction(client, userId, id, 'user', { kind: 'undo', messageId });
      await client.query('UPDATE agent_conversations SET updated_at=now() WHERE id=$1', [id]);
    });
  }

  async complete(userId: string, id: string, claim: ClaimedTurn, reply: ConversationReply, workingState?: ConversationWorkingState, signal?: AbortSignal, commitRun?: (client: PoolClient) => Promise<unknown>) {
    signal?.throwIfAborted();
    return transaction(this.pool, async (client) => {
      signal?.throwIfAborted();
      // Lock the run before conversation, message and note rows to serialize cancellation.
      await commitRun?.(client);
      await this.owned(client, userId, id, true);
      const active = await client.query("SELECT id FROM agent_messages WHERE id=$1 AND conversation_id=$2 AND attempt=$3 AND status='running' AND lease_expires_at>now() FOR UPDATE", [claim.assistantId, id, claim.attempt]);
      if (!active.rowCount) {
        if (commitRun) throw new DomainError('TURN_LEASE_LOST', '回复已失去执行权限', 409);
        return;
      }
      if (reply.noteAction && reply.proposal) throw new DomainError('DUPLICATE_NOTE_ACTION', '同一轮不能同时追加和替换笔记', 409);
      const noteChange = reply.noteAction ? await this.applyNoteAction(client, userId, id, claim.assistantId, noteActionSchema.parse(reply.noteAction)) : null;
      signal?.throwIfAborted();
      let proposalId: string | null = null;
      if (reply.proposal) {
        const proposal = proposalInputSchema.parse(reply.proposal);
        const source = await client.query('SELECT n.* FROM notes n JOIN agent_conversations c ON c.note_id=n.id WHERE c.id=$1 AND c.user_id=$2 AND n.user_id=$2 AND n.deleted_at IS NULL FOR UPDATE OF n', [id, userId]);
        if (!source.rowCount) throw new DomainError('NOT_FOUND', '关联笔记已移入回收站，未应用任何修改', 404);
        if (Number(source.rows[0].revision) !== proposal.baseRevision) throw new DomainError('REVISION_CONFLICT', '笔记在回复期间已有新版本，未应用任何修改，请重试', 409);
        await new NotesStore(this.pool).validateDocument(client, userId, proposal.document);
        proposalId = randomUUID();
        await client.query('INSERT INTO proposals(id,user_id,note_id,base_revision,title,document,summary) VALUES($1,$2,$3,$4,$5,$6,$7)', [proposalId, userId, source.rows[0].id, proposal.baseRevision, proposal.title, JSON.stringify(proposal.document), proposal.summary]);
      }
      const memorySuggestion = reply.memorySuggestion ? await applyAutomaticPersonalMemory(client, userId, reply.memorySuggestion) : null;
      await client.query("UPDATE agent_messages SET content=$2,status='completed',error=NULL,proposal_id=$3,business_results=$4,memory_suggestion=$5,note_change=$6,attempt=NULL,lease_expires_at=NULL WHERE id=$1", [claim.assistantId, reply.content, proposalId, JSON.stringify(reply.businessResults ?? []), memorySuggestion ? JSON.stringify(memorySuggestion) : null, noteChange ? JSON.stringify(noteChange) : null]);
      if (workingState) await client.query('INSERT INTO agent_working_checkpoints(conversation_id,state) VALUES($1,$2) ON CONFLICT(conversation_id) DO UPDATE SET state=excluded.state', [id, JSON.stringify(workingState)]);
      await client.query('UPDATE agent_conversations SET updated_at=now() WHERE id=$1', [id]);
      signal?.throwIfAborted();
    },signal);
  }

  async fail(userId: string, id: string, claim: ClaimedTurn, error: string) {
    await this.pool.query(`UPDATE agent_messages m SET status='failed',error=$4,attempt=NULL,lease_expires_at=NULL,workers=${terminateConversationWorkers('failed', 'TURN_FAILED')} FROM agent_conversations c WHERE m.id=$1 AND m.attempt=$2 AND m.status='running' AND m.conversation_id=c.id AND c.user_id=$3 AND c.id=$5 AND m.request_id=$6`, [claim.assistantId, claim.attempt, userId, error, id, claim.requestId]);
  }
}
