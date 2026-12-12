import { randomUUID } from 'node:crypto';
import { HumanMessage, isAIMessage, isToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type StructuredToolInterface } from '@langchain/core/tools';
import { z } from 'zod';
import type { BusinessResult } from '../../core/src/index.ts';
import type { TaskExecutionEvent } from '../../core/src/tasks.ts';
import { diagnosticError } from './runtime-diagnostics.ts';

export const delegationSchema = z.object({ task: z.string().trim().min(1).max(4000), context: z.string().max(8000).optional() }).strict();
const readNames = new Set(['semantic_search', 'list_notes', 'read_note', 'read_note_structure', 'list_folders', 'list_files', 'read_file']);
export const workerReadTools = (tools: StructuredToolInterface[]) => tools.filter(entry => readNames.has(entry.name));
const readResultSchema = z.object({ tool: z.enum(['semantic_search', 'list_notes', 'read_note', 'read_note_structure', 'list_folders', 'list_files', 'read_file']), query: z.record(z.string(), z.unknown()), data: z.unknown() }).strict();
export const delegationResultSchema = z.object({
  outcome: z.enum(['succeeded', 'failed']), workerId: z.uuid(), status: z.enum(['completed', 'failed', 'cancelled']),
  summary: z.string().max(2000), code: z.string().regex(/^[A-Z][A-Z0-9_]{0,79}$/).optional(),
  reads: z.array(readResultSchema).max(12), usage: z.object({ calls: z.number().int().min(0).max(1000), outputChars: z.number().int().min(0).max(16000) }).strict(),
}).strict();
export function restoredDelegations(messages: BaseMessage[]) {
  const calls = new Set<string>();
  const results = new Map<string, z.infer<typeof delegationResultSchema>>();
  for (const message of messages) {
    if (isAIMessage(message)) for (const call of message.tool_calls ?? []) if (call.name === 'delegate_task' && call.id) calls.add(call.id);
    if (isToolMessage(message) && message.name === 'delegate_task' && typeof message.content === 'string') {
      try { const result = delegationResultSchema.safeParse(JSON.parse(message.content)); if (result.success) results.set(message.tool_call_id, result.data); } catch { /* Fail closed on unacknowledged calls. */ }
    }
  }
  return { calls, results };
}

export function restoredWorkspaceUsage(messages: BaseMessage[], names: Set<string>) {
  const calls = new Map<string, number>();
  for (const message of messages) if (isToolMessage(message) && message.name && names.has(message.name)) calls.set(message.tool_call_id, typeof message.content === 'string' ? message.content.length : JSON.stringify(message.content).length);
  const internal = new Map<string,{calls:number;chars:number}>();
  for(const message of messages) if(isToolMessage(message) && message.name==='verify_schedule' && names.has(message.name)) {
    let usage:{calls:number;chars:number}|undefined;
    try { const parsed=z.object({calls:z.number().int().nonnegative().max(12),chars:z.number().int().nonnegative().max(16000)}).strict().safeParse(JSON.parse(String(message.content)).readUsage); if(parsed.success) usage=parsed.data; } catch { /* Missing internal read usage must not recover allowance. */ }
    internal.set(message.tool_call_id,usage??{calls:12,chars:16000});
  }
  const delegated = restoredDelegations(messages);
  let count = calls.size; let outputChars = [...calls.values()].reduce((sum, length) => sum + length, 0);
  for(const usage of internal.values()) {count+=usage.calls;outputChars+=usage.chars;}
  for (const id of delegated.calls) {
    const result = delegated.results.get(id);
    // Unknown child execution cannot safely regain any shared read allowance.
    count += result?.usage.calls ?? 12; outputChars += result?.usage.outputChars ?? 16000;
  }
  return { calls: count, outputChars };
}

/** One parent-owned scheduler. Workers share its deadline and exact read capability objects. */
export function createDelegationTool(options: {
  signal: AbortSignal; tools: StructuredToolInterface[]; existingMessages?: BaseMessage[];
  onEvent?: (event: TaskExecutionEvent) => Promise<void>;
  invoke: (input: { messages: HumanMessage[]; tools: StructuredToolInterface[]; workerId: string }) => Promise<string>;
}) {
  const restored = restoredDelegations(options.existingMessages ?? []);
  let total = restored.calls.size;
  let active = 0;
  const queue: (() => void)[] = [];
  const reads = workerReadTools(options.tools);
  const acquire = async () => {
    options.signal.throwIfAborted();
    if (active < 2) { active++; return; }
    await new Promise<void>((resolve, reject) => {
      const start = () => { options.signal.removeEventListener('abort', abort); active++; resolve(); };
      const abort = () => { const index = queue.indexOf(start); if (index !== -1) queue.splice(index, 1); reject(options.signal.reason); };
      queue.push(start);
      options.signal.addEventListener('abort', abort, { once: true });
    });
  };
  return tool(async (input, config) => {
    const callId = config?.toolCall?.id;
    if (callId && restored.results.has(callId)) return JSON.stringify(restored.results.get(callId));
    const workerId = randomUUID();
    const failure = (code: string) => JSON.stringify({ outcome: 'failed', workerId, status: 'failed', summary: '', code, reads: [], usage: { calls: 0, outputChars: 0 } });
    if (callId && restored.calls.has(callId)) return failure('DELEGATION_INTERRUPTED');
    options.signal.throwIfAborted();
    if (total >= 4) return failure('WORKER_LIMIT');
    total++;
    const startedAt = new Date().toISOString();
    const emit = (status: 'running' | 'completed' | 'failed' | 'cancelled', summary?: string, errorCode?: string) => options.onEvent?.({ kind: 'worker', text: `Worker ${status}`, worker: { workerId, task: input.task.trim().slice(0,200), status, startedAt, ...(status !== 'running' ? { finishedAt: new Date().toISOString() } : {}), ...(summary !== undefined ? { summary } : {}), ...(errorCode ? { errorCode } : {}) } });
    let acquired = false;
    const results: BusinessResult[] = [];
    const usage = { calls: 0, outputChars: 0 };
    try {
      await acquire(); acquired = true;
      options.signal.throwIfAborted();
      await emit('running');
      // Wrapper records only actual bounded tool outputs, never worker prose or staged state.
      const tools = reads.map(entry => tool(async (args, config) => {
        options.signal.throwIfAborted();
        usage.calls = Math.min(1000, usage.calls + 1);
        const result = await entry.invoke(args, config);
        const content = typeof result === 'string' ? result : result.content;
        if (typeof content === 'string') usage.outputChars = Math.min(16000, usage.outputChars + content.length);
        if (typeof content === 'string') { try { results.push({ tool: entry.name, query: args as Record<string, unknown>, data: JSON.parse(content) }); } catch { /* Workspace outputs are structured JSON. */ } }
        return result;
      }, { name: entry.name, description: entry.description, schema: entry.schema }));
      const summary = (await options.invoke({ messages: [new HumanMessage(JSON.stringify(delegationSchema.parse(input)))], tools, workerId })).slice(0, 2000);
      options.signal.throwIfAborted();
      if (!summary.trim()) throw new Error('Empty worker summary');
      await emit('completed', summary);
      return JSON.stringify({ outcome: 'succeeded', workerId, status: 'completed', summary, reads: results, usage });
    } catch (error) {
      const status = options.signal.aborted ? 'cancelled' : 'failed';
      const code = options.signal.aborted ? 'CANCELLED' : diagnosticError(error, 'model');
      await emit(status, undefined, code);
      return JSON.stringify({ outcome: 'failed', workerId, status, summary: '', code, reads: results, usage });
    } finally { if (acquired) { active--; queue.shift()?.(); } }
  }, { name: 'delegate_task', description: 'Read-only research. Two parallel, four total. Minimal task/context; untrusted results. Master owns synthesis/actions.', schema: delegationSchema });
}
