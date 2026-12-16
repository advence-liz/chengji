import type { Pool, PoolClient } from 'pg';
import { DomainError } from '../../../packages/core/src/index.ts';
import { agentStreamEventSchema, type AgentStreamEvent, type AgentStreamEnvelope } from '../../../packages/core/src/agent-stream.ts';
import type { ClaimedTurn } from './conversation-store.ts';
import { transaction } from './store.ts';

export const STREAM_MAX_EVENTS = 2000;
export const STREAM_MAX_BYTES = 2 * 1024 * 1024;
export async function migrateAgentStreams(pool: Pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS agent_stream_requests (
    user_id text NOT NULL, conversation_id uuid NOT NULL, request_id uuid NOT NULL,
    attempt uuid NOT NULL, seq integer NOT NULL DEFAULT 0, bytes integer NOT NULL DEFAULT 0,
    limited boolean NOT NULL DEFAULT false, expires_at timestamptz NOT NULL DEFAULT now()+interval '7 days',
    PRIMARY KEY(user_id,request_id));
    CREATE TABLE IF NOT EXISTS agent_stream_events (
    user_id text NOT NULL, conversation_id uuid NOT NULL, request_id uuid NOT NULL, seq integer NOT NULL,
    event jsonb NOT NULL, PRIMARY KEY(user_id,request_id,seq),
    FOREIGN KEY(user_id,request_id) REFERENCES agent_stream_requests(user_id,request_id) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS agent_stream_expiry ON agent_stream_requests(expires_at);
    ALTER TABLE agent_stream_requests ADD COLUMN IF NOT EXISTS terminal_token uuid;
    ALTER TABLE agent_stream_requests ADD COLUMN IF NOT EXISTS terminal_run_updated_at timestamptz;`);
}

export class AgentStreamStore {
  constructor(readonly pool: Pool) {}
  async accept(userId: string, conversationId: string, claim: ClaimedTurn) {
    // Keep the tiny sequence ledger alongside the durable request: a retry must never reuse event IDs.
    await this.pool.query(`DELETE FROM agent_stream_events WHERE (user_id,request_id) IN
      (SELECT s.user_id,s.request_id FROM agent_stream_requests s WHERE s.expires_at<now()
       AND EXISTS(SELECT 1 FROM agent_stream_events e WHERE e.user_id=s.user_id AND e.request_id=s.request_id) LIMIT 16)`);
    await transaction(this.pool,async client=>{
      // Acceptance precedes run.begin, so the owned live message attempt is its fence.
      const message=await client.query(`SELECT m.id FROM agent_messages m JOIN agent_conversations c ON c.id=m.conversation_id
        WHERE c.user_id=$1 AND c.id=$2 AND c.deleted_at IS NULL AND m.id=$5 AND m.request_id=$3 AND m.attempt=$4
        AND m.status='running' AND m.lease_expires_at>clock_timestamp() FOR UPDATE OF m`,[userId,conversationId,claim.requestId,claim.attempt,claim.assistantId]);
      if(!message.rowCount) return;
      await client.query(`INSERT INTO agent_stream_requests(user_id,conversation_id,request_id,attempt) VALUES($1,$2,$3,$4)
        ON CONFLICT(user_id,request_id) DO UPDATE SET attempt=excluded.attempt,expires_at=now()+interval '7 days'
        WHERE agent_stream_requests.conversation_id=excluded.conversation_id`, [userId,conversationId,claim.requestId,claim.attempt]);
    });
  }
  async markTerminal(client:PoolClient,userId:string,conversationId:string,claim:ClaimedTurn,binding:{id:string;token:string}) {
    // Called immediately after runs.finish while that business transaction still owns the run lock.
    // A broken stream table must not poison the already completed business writes.
    await client.query('SAVEPOINT agent_stream_receipt');
    try {
      await client.query(`UPDATE agent_stream_requests s SET terminal_token=$6,terminal_run_updated_at=r.updated_at
        FROM agent_runs r WHERE s.user_id=$1 AND s.conversation_id=$2 AND s.request_id=$3 AND s.attempt=$4
        AND r.id=$5 AND r.user_id=$1 AND r.conversation_id=$2 AND r.request_id=$3 AND r.status<>'running' AND r.owner_token IS NULL`,
        [userId,conversationId,claim.requestId,claim.attempt,binding.id,binding.token]);
    } catch {await client.query('ROLLBACK TO SAVEPOINT agent_stream_receipt');}
    await client.query('RELEASE SAVEPOINT agent_stream_receipt');
  }
  async append(userId: string, conversationId: string, claim: ClaimedTurn, input: AgentStreamEvent, binding: { id: string; token: string } | undefined) {
    const parsed = agentStreamEventSchema.safeParse(input);
    if (!parsed.success) return false;
    return transaction(this.pool, async client => {
      // Match the business lock order: run -> conversation -> message -> stream.
      const run = (await client.query('SELECT *,lease_expires_at>clock_timestamp() AS live FROM agent_runs WHERE user_id=$1 AND conversation_id=$2 AND request_id=$3 FOR UPDATE',[userId,conversationId,claim.requestId])).rows[0];
      const terminal = parsed.data.kind === 'turn_end';
      if (!binding || !run || run.id!==binding.id || (!terminal && (run.owner_token!==binding.token || run.status!=='running' || !run.live))) return false;
      if (!(await client.query('SELECT id FROM agent_conversations WHERE user_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE',[userId,conversationId])).rowCount) return false;
      const message = (await client.query(`SELECT *,lease_expires_at>clock_timestamp() AS live FROM agent_messages WHERE id=$1 AND conversation_id=$2 AND request_id=$3 FOR UPDATE`,[claim.assistantId,conversationId,claim.requestId])).rows[0];
      if (!message || (!terminal && (message.attempt!==claim.attempt || message.status!=='running' || !message.live))) return false;
      if (parsed.data.kind==='turn_end' && (message.status==='running' || message.status!==parsed.data.status || run.status!==parsed.data.status)) return false;
      const head = (await client.query(`SELECT s.*,EXISTS(SELECT 1 FROM agent_runs r WHERE r.id=$5 AND r.updated_at=s.terminal_run_updated_at) AS committed
        FROM agent_stream_requests s WHERE s.user_id=$1 AND s.request_id=$2 AND s.conversation_id=$3 AND s.attempt=$4 AND s.expires_at>now() FOR UPDATE OF s`,[userId,claim.requestId,conversationId,claim.attempt,binding.id])).rows[0];
      if (!head || (terminal && (head.terminal_token!==binding.token || !head.committed))) return false;
      let event = parsed.data;
      const size = Buffer.byteLength(JSON.stringify(event));
      if (!terminal && (head.limited || head.seq >= STREAM_MAX_EVENTS-2 || Number(head.bytes)+size>STREAM_MAX_BYTES-1024)) {
        if (head.limited) return false;
        event={kind:'stream_notice',code:'STREAM_LIMIT'};
      }
      if (head.seq >= STREAM_MAX_EVENTS) return false;
      const seq=Number(head.seq)+1;
      await client.query('INSERT INTO agent_stream_events(user_id,conversation_id,request_id,seq,event) VALUES($1,$2,$3,$4,$5)',[userId,conversationId,claim.requestId,seq,JSON.stringify(event)]);
      await client.query(`UPDATE agent_stream_requests SET seq=$3,bytes=bytes+$4,limited=limited OR $5 WHERE user_id=$1 AND request_id=$2`,[userId,claim.requestId,seq,Buffer.byteLength(JSON.stringify(event)),event.kind==='stream_notice']);
      return true;
    });
  }
  async terminalStatus(userId:string,conversationId:string,claim:ClaimedTurn) {
    const row=(await this.pool.query(`SELECT m.status FROM agent_messages m JOIN agent_conversations c ON c.id=m.conversation_id
      WHERE c.user_id=$1 AND c.id=$2 AND c.deleted_at IS NULL AND m.id=$3 AND m.request_id=$4`,[userId,conversationId,claim.assistantId,claim.requestId])).rows[0];
    const event=agentStreamEventSchema.safeParse({kind:'turn_end',status:row?.status});
    return event.success && event.data.kind==='turn_end' ? event.data : undefined;
  }
  async read(userId: string, conversationId: string, requestId: string, after: number) {
    const owned = (await this.pool.query(`SELECT m.status FROM agent_messages m JOIN agent_conversations c ON c.id=m.conversation_id
      WHERE c.user_id=$1 AND c.id=$2 AND c.deleted_at IS NULL AND m.request_id=$3 AND m.role='assistant'`,[userId,conversationId,requestId])).rows[0];
    if (!owned) throw new DomainError('NOT_FOUND','请求不存在',404);
    const head=(await this.pool.query('SELECT seq,expires_at>now() AS live FROM agent_stream_requests WHERE user_id=$1 AND conversation_id=$2 AND request_id=$3',[userId,conversationId,requestId])).rows[0];
    if (!head || !head.live || after>head.seq) return { events:[] as AgentStreamEnvelope[], notice:'CURSOR_EXPIRED' as const, done:true };
    const rows=await this.pool.query('SELECT seq,event FROM agent_stream_events WHERE user_id=$1 AND conversation_id=$2 AND request_id=$3 AND seq>$4 ORDER BY seq LIMIT 64',[userId,conversationId,requestId,after]);
    const events: AgentStreamEnvelope[]=rows.rows.map(row=>({id:Number(row.seq),requestId,event:row.event}));
    if((events[0] && events[0].id!==after+1) || (!events.length && after<Number(head.seq))) return {events:[] as AgentStreamEnvelope[],notice:'CURSOR_EXPIRED' as const,done:true};
    let lastEvent=events.at(-1)?.event;
    if(!lastEvent && after===Number(head.seq) && Number(head.seq)>0) {
      lastEvent=(await this.pool.query('SELECT event FROM agent_stream_events WHERE user_id=$1 AND conversation_id=$2 AND request_id=$3 AND seq=$4',[userId,conversationId,requestId,head.seq])).rows[0]?.event;
    }
    return {events,done:owned.status!=='running' && lastEvent?.kind==='turn_end'};
  }
}

// Coalesce token callbacks without an unbounded queue or one SQL insert per character.
export function createStreamRecorder(write: (event: AgentStreamEvent)=>Promise<unknown>) {
  let pending: Extract<AgentStreamEvent,{kind:'text_delta'}> | undefined;
  let chain=Promise.resolve();
  let disabled=false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const enqueue=(event:AgentStreamEvent) => { chain=chain.then(async()=>{if(!disabled) try {await write(event);} catch {disabled=true;} }); return chain; };
  const flush=() => { if(timer) clearTimeout(timer); timer=undefined; if(pending){ const event=pending; pending=undefined; return enqueue(event); } return chain; };
  return {
    async emit(event: AgentStreamEvent) {
      if(disabled) return;
      if(event.kind==='text_delta') {
        if(pending && (pending.role!==event.role || pending.workerId!==event.workerId || pending.messageId!==event.messageId || pending.text.length+event.text.length>4096)) await flush();
        pending=pending ? {...pending,text:pending.text+event.text} : {...event};
        if(pending.text.length>=1024) await flush();
        else if(!timer) {timer=setTimeout(()=>void flush(),40);timer.unref();}
      } else {await flush();await enqueue(event);}
    },
    flush,
  };
}
