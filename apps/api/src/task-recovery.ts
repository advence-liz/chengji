import { BaseMessage, isAIMessage, isToolMessage } from '@langchain/core/messages';
import { JsonPlusSerializer, type Checkpoint } from '@langchain/langgraph-checkpoint';
import type { PoolClient } from 'pg';
import { interruptedRunMessage } from './agent-runs.ts';
import { terminateConversationWorkers } from './conversation-store.ts';
import { delegationResultSchema, delegationSchema } from '../../../packages/agent/src/delegation-tools.ts';

type Row = Record<string, unknown>;
export type TaskRecoveryDecision = 'unsupported' | 'waiting' | 'recovered';
const serializer = new JsonPlusSerializer();
const workspaceWrites = new Set(['create_note','rename_note','move_note','trash_note','create_folder','edit_note','batch_notes','rename_file','move_file','trash_file','edit_file']);
const supported = new Set([...workspaceWrites,'semantic_search','list_notes','read_note','read_note_structure','list_folders','list_files','read_file','update_task_plan','update_working_state','suggest_personal_memory','search_personal_memories','append_to_note','undo_note_append','propose_note_changes','ask_user','run_script','delegate_task']);

// Only a clean, fully acknowledged model boundary is eligible. Unknown tool code and in-flight writes are never replayed.
export function inspectRecoveryBoundary(checkpoint: Checkpoint, pendingWrites: [string,string,unknown][]) {
  if (pendingWrites.length || !Array.isArray(checkpoint.channel_values.messages) || checkpoint.channel_values.messages.length > 256) return null;
  const messages = checkpoint.channel_values.messages as BaseMessage[];
  if (!messages.length || messages.some(message => !BaseMessage.isInstance(message))) return null;
  const toolMessages=messages.filter(isToolMessage);
  const outputs = new Map(toolMessages.map(message => [message.tool_call_id,message]));
  // A later success must not hide an earlier failed/unknown acknowledgement.
  if(outputs.size!==toolMessages.length)return null;
  let writes = 0; let generated = false;
  for (const message of messages.filter(isAIMessage)) for (const call of message.tool_calls ?? []) {
    const output = call.id && outputs.get(call.id);
    if (!supported.has(call.name) || !output || output.status === 'error' || output.name !== call.name) return null;
    if(call.name==='delegate_task'){
      // Restore completed child acknowledgements and their consumed read budget;
      // never restart an in-flight Worker or infer success from its UI snapshot.
      if(!delegationSchema.safeParse(call.args).success||typeof output.content!=='string')return null;
      let parsed:unknown;try{parsed=JSON.parse(output.content);}catch{return null;}
      const result=delegationResultSchema.safeParse(parsed);
      if(!result.success||result.data.outcome!=='succeeded'||result.data.status!=='completed'||!result.data.summary.trim()||result.data.code!==undefined)return null;
    }
    if (workspaceWrites.has(call.name) || call.name === 'run_script') {
      let result: {outcome?:string};
      try { result = JSON.parse(String(output.content)); } catch { return null; }
      if (result.outcome !== 'succeeded') return null;
      if (workspaceWrites.has(call.name)) writes++;
      if (call.name === 'run_script' && call.args.saveFiles === true) generated = true;
    }
  }
  return { writes, generated };
}

// Called under the distributed queue lock and task row lock, before expired owners are finalized.
export async function recoverInterruptedTask(client: PoolClient, task: Row): Promise<TaskRecoveryDecision> {
  if (task.status !== 'running' || task.cancel_requested || !task.owner_token || !task.lease_expires_at) return 'unsupported';
  if ((await client.query('SELECT $1::timestamptz>clock_timestamp() AS live',[task.lease_expires_at])).rows[0].live) return 'unsupported';
  const requestId = String(task.active_followup ?? task.request_id);
  // Match the commit lock order: run -> conversation -> message. A stale executor cannot commit after revocation.
  const found = await client.query('SELECT *,lease_expires_at>clock_timestamp() AS live,consumed_ms+COALESCE(EXTRACT(EPOCH FROM(clock_timestamp()-execution_started_at))*1000,0)::bigint AS spent FROM agent_runs WHERE user_id=$1 AND request_id=$2 AND conversation_id=$3 FOR UPDATE', [task.user_id,requestId,task.conversation_id]);
  const run = found.rows[0];
  if (!run || !['running','unknown'].includes(run.status) || run.pending || run.resume || Number(run.automatic_recoveries) >= 2 || (run.status === 'unknown' && run.error !== interruptedRunMessage)) return 'unsupported';
  if (!run.context?.options?.runtimeSnapshot || !run.context?.working || Number(run.spent) >= Number(run.budget_ms)) return 'unsupported';
  const conversation = await client.query('SELECT id FROM agent_conversations WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE', [task.conversation_id,task.user_id]);
  if (!conversation.rowCount) return 'unsupported';
  const turns = await client.query('SELECT *,lease_expires_at>clock_timestamp() AS live FROM agent_messages WHERE conversation_id=$1 AND request_id=$2 ORDER BY ordinal FOR UPDATE', [task.conversation_id,requestId]);
  const assistant = turns.rows.find(message => message.role === 'assistant');
  if (!assistant || !['running','failed'].includes(assistant.status) || !turns.rows.some(message => message.role === 'user') || (assistant.status === 'failed' && assistant.error !== '上次回复因服务中断未完成。消息已保留，可以重试。')) return 'unsupported';
  const latest = await client.query("SELECT * FROM agent_graph_checkpoints WHERE user_id=$1 AND thread_id=$2 AND namespace='' ORDER BY checkpoint_id DESC LIMIT 1", [task.user_id,run.id]);
  const row = latest.rows[0];
  if (!row || row.checkpoint.byteLength > 8 * 1024 * 1024) return 'unsupported';
  // An early restart waits for every old execution lease; it must not invalidate a still-live assistant/run.
  if (run.live || assistant.live) return 'waiting';
  const pending = await client.query("SELECT channel FROM agent_graph_writes WHERE user_id=$1 AND thread_id=$2 AND namespace='' AND checkpoint_id=$3 LIMIT 1", [task.user_id,run.id,row.checkpoint_id]);
  if (pending.rowCount) return 'unsupported';
  let boundary: ReturnType<typeof inspectRecoveryBoundary>;
  try { boundary = inspectRecoveryBoundary(await serializer.loadsTyped(row.type,row.checkpoint) as Checkpoint,[]); } catch { return 'unsupported'; }
  if (!boundary) return 'unsupported';
  if (boundary.writes) {
    const receipts = await client.query("SELECT count(*)::int AS count FROM agent_workspace_receipts WHERE user_id=$1 AND request_id=$2 AND result->>'outcome'='succeeded'", [task.user_id,requestId]);
    if (Number(receipts.rows[0].count) < boundary.writes) return 'unsupported';
  }
  if (boundary.generated && !(await client.query('SELECT request_id FROM library_generated_receipts WHERE user_id=$1 AND request_id=$2 AND files IS NOT NULL',[task.user_id,requestId])).rowCount) return 'unsupported';
  await client.query("UPDATE agent_runs SET status='queued',owner_token=NULL,lease_expires_at=NULL,consumed_ms=$2,execution_started_at=NULL,error=NULL,automatic_recoveries=automatic_recoveries+1 WHERE id=$1", [run.id,run.spent]);
  await client.query(`UPDATE agent_messages SET status='failed',attempt=NULL,lease_expires_at=NULL,error=$2,workers=${terminateConversationWorkers('failed', 'TURN_LEASE_LOST')} WHERE id=$1`, [assistant.id,'上次回复因服务中断未完成。消息已保留，可以重试。']);
  await client.query("UPDATE background_tasks SET status='queued',owner_token=NULL,lease_expires_at=NULL,attempt=attempt+1,finished_at=NULL,error=NULL,result=NULL,updated_at=now() WHERE id=$1", [task.id]);
  await client.query("INSERT INTO background_task_events(task_id,kind,text) VALUES($1,'step','服务中断后从已确认检查点自动续接；保留原始请求、成果回执与累计预算')", [task.id]);
  return 'recovered';
}
