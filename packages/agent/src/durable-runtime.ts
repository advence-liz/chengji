import { randomUUID } from 'node:crypto';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { isAIMessage, isToolMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type StructuredToolInterface } from '@langchain/core/tools';
import { Command, interrupt } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import { createAgent, createMiddleware } from 'langchain';
import { traceable } from 'langsmith/traceable';
import { z } from 'zod';
import { DomainError } from '../../core/src/index.ts';
import type { AgentPending, AgentResume } from '../../core/src/runs.ts';
import { diagnosticMiddleware, type RuntimeObservation } from './runtime-diagnostics.ts';
import { assertTracingDisabled, toolConcurrencyMiddleware } from './runtime.ts';
import { delegationResultSchema, restoredDelegations } from './delegation-tools.ts';
import { agentStreamObservation } from './runtime-stream.ts';
import { contextBudgetMiddleware,type ContextBudget } from './context-budget.ts';

export type DurableAgentOptions = { checkpointer: BaseCheckpointSaver; threadId: string; resume?: AgentResume; continue?: boolean; existingToolMessages?: BaseMessage[]; disabledTools?: string[] };
export type DurableAgentResult = { status: 'completed'; content: string; messages: BaseMessage[] } | { status: 'waiting_approval' | 'waiting_input'; pending: AgentPending; messages: BaseMessage[] };
const dangerous = new Set(['trash_note', 'trash_file', 'edit_note', 'edit_file', 'batch_notes']);
const workspaceNames = new Set(['semantic_search','list_notes','read_note','read_note_structure','list_folders','list_files','read_file','create_note','rename_note','move_note','trash_note','create_folder','edit_note','batch_notes','rename_file','move_file','trash_file','edit_file']);
const answerSchema = z.object({ answer: z.string().trim().min(1).max(8000) }).strict();
const decisionSchema = z.object({ decision: z.enum(['approve', 'reject']) }).strict();
const pendingValueSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('approval'), toolCallId: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()), description: z.string() }).strict(),
  z.object({ kind: z.literal('clarification'), question: z.string() }).strict(),
]);

export const createClarificationTool = () => tool(({ question }) => question, { name: 'ask_user', description: 'Pause this exact task and ask the user one necessary clarification. Only ask a question whose answer changes how the requested task is carried out.', schema: z.object({ question: z.string().trim().min(1).max(2000) }).strict() });

// Call inside bounded() so model execution and tool staging share the same cancellation signal.
export async function durableInvokeAgent(input: RuntimeObservation & { model: BaseChatModel; systemPrompt: string; messages: BaseMessage[]; tools: StructuredToolInterface[]; signal: AbortSignal; contextBudget?:ContextBudget }, options: DurableAgentOptions): Promise<DurableAgentResult> {
  input.signal.throwIfAborted();
  assertTracingDisabled();
  const calls = new Map<string, { name: string; length: number; count?: number }>();
  const workspaceCall = (call: {name:string}) => workspaceNames.has(call.name) || call.name === '__worker_read';
  const remember = (messages: BaseMessage[]) => {
    for (const message of messages) if (isToolMessage(message) && message.name) {
      if (message.name === 'delegate_task' && typeof message.content === 'string') {
        try { const result = delegationResultSchema.safeParse(JSON.parse(message.content)); if (result.success) calls.set(`worker:${message.tool_call_id}`, { name: '__worker_read', length: result.data.usage.outputChars, count: result.data.usage.calls }); } catch { /* Unacknowledged child reads remain unavailable. */ }
      } else calls.set(message.tool_call_id, { name: message.name, length: typeof message.content === 'string' ? message.content.length : JSON.stringify(message.content).length });
    }
    for (const id of restoredDelegations(messages).calls) if (!calls.has(`worker:${id}`)) calls.set(`worker:${id}`, { name: '__worker_read', length: 16000, count: 12 });
  };
  remember(options.existingToolMessages ?? []);
  const askUser = createClarificationTool();
  const approval = createMiddleware({
    name: 'personal_approval',
    wrapToolCall: async (request, handler) => {
      input.signal.throwIfAborted();
      const call = request.toolCall;
      if (!call.id) throw new DomainError('MISSING_TOOL_CALL_ID', '资料操作缺少执行标识');
      remember(request.state.messages);
      const reply = (data: unknown) => new ToolMessage({ name: call.name, tool_call_id: call.id!, content: JSON.stringify(data) });
      if (options.disabledTools?.includes(call.name)) return reply({ outcome: 'failed', code: 'TOOL_DISABLED', error: '该工具已停用，未执行' });
      if (!request.tool) return handler(request);
      if (call.name === 'delegate_task') {
        const batch = request.state.messages.findLast(isAIMessage)?.tool_calls ?? [];
        if (batch.some(entry => entry.name === 'ask_user' || dangerous.has(entry.name))) return reply({ outcome: 'failed', workerId: randomUUID(), status: 'failed', summary: '', code: 'DELEGATION_BATCH_CONFLICT', reads: [], usage: { calls: 0, outputChars: 0 } });
      }
      if (call.name === 'ask_user') {
        const question = askUser.schema.parse(call.args).question;
        const answer = answerSchema.parse(interrupt({ kind: 'clarification', question }));
        return reply({ outcome: 'answered', answer: answer.answer });
      }
      if (dangerous.has(call.name)) {
        const value: AgentPending['value'] = { kind: 'approval', toolCallId: call.id, tool: call.name, args: call.args, description: '此操作会修改现有内容、批量整理或移入回收站；批准仅允许尝试执行，版本及权限检查仍然生效。' };
        const response = decisionSchema.parse(interrupt(value));
        if (response.decision === 'reject') return reply({ outcome: 'rejected', reason: '用户拒绝了此操作；未执行。' });
      }
      input.signal.throwIfAborted();
      const workspace = workspaceNames.has(call.name);
      if (workspace && [...calls.values()].filter(workspaceCall).reduce((sum, call) => sum + (call.count ?? 1), 0) >= 12) return reply({ outcome: 'failed', code: 'WORKSPACE_CALL_LIMIT', error: '每轮最多调用十二次资料工具，暂停恢复不会重置额度。' });
      if (call.name === 'search_personal_memories' && [...calls.values()].filter(call => call.name === 'search_personal_memories').length >= 3) return reply({ outcome: 'failed', code: 'MEMORY_CALL_LIMIT', error: '每轮最多搜索三次个人记忆，暂停恢复不会重置额度。' });
      if (call.name === 'run_script' && [...calls.values()].some(call => call.name === 'run_script')) return reply({ outcome: 'failed', code: 'SCRIPT_CALL_LIMIT', error: '每轮只能执行一次受限脚本，暂停恢复不会重置额度。' });
      const remaining = 16000 - [...calls.values()].filter(workspaceCall).reduce((total, call) => total + call.length, 0);
      if (workspace && remaining < 256) return reply({ outcome: 'failed', code: 'WORKSPACE_OUTPUT_LIMIT', error: '本轮资料读取上限已到。' });
      calls.set(call.id, { name: call.name, length: workspace ? 256 : 0 });
      const result = await handler(request);
      input.signal.throwIfAborted();
      if (isToolMessage(result)) {
        if (workspace && typeof result.content === 'string') {
          const available = Math.max(0, 16000 - [...calls.entries()].filter(([id, call]) => id !== request.toolCall.id && workspaceCall(call)).reduce((sum, [, call]) => sum + call.length, 0));
          if (result.content.length > available) result.content = JSON.stringify({ truncated: true, excerpt: result.content.slice(0, Math.max(0, Math.floor((available - 64) / 6))) });
        }
        remember([result]);
      }
      return result;
    },
  });
  const concurrency = toolConcurrencyMiddleware(input.signal, 2);
  const result = await traceable(async () => {
    assertTracingDisabled();
    const tools: StructuredToolInterface[] = input.tools.filter(entry => !options.disabledTools?.includes(entry.name));
    const observation = agentStreamObservation(input);
    const agent = createAgent({ model: input.model, systemPrompt: input.systemPrompt, tools, checkpointer: options.checkpointer, middleware: [diagnosticMiddleware(input), concurrency, ...(input.onStreamEvent ? [observation.middleware] : []), approval,contextBudgetMiddleware({systemPrompt:input.systemPrompt,tools,...input.contextBudget})] as const, version: 'v2' });
    const command = options.resume ? new Command({ resume: { [options.resume.pendingId]: 'decision' in options.resume ? { decision: options.resume.decision } : { answer: options.resume.answer } } }) : options.continue ? null : { messages: input.messages };
    // Each model invocation now includes an additional beforeModel graph step.
    const config = { signal: input.signal, recursionLimit: 60, configurable: { thread_id: options.threadId } };
    try { return input.onStreamEvent ? await observation.consume(await agent.stream(command, { ...config, streamMode: ['messages', 'updates', 'values'] }), input.messages) : await agent.invoke(command, config); }
    finally { await concurrency.waitForIdle(); }
  }, { name: 'personal-durable-agent', tracingEnabled: false })();
  input.signal.throwIfAborted();
  const interrupts = (result as unknown as { __interrupt__?: { id?: string; value: unknown }[] }).__interrupt__;
  if (interrupts?.length) {
    const item = interrupts[0];
    if (!item.id) throw new DomainError('INVALID_INTERRUPT', '任务暂停标识缺失');
    const value = pendingValueSchema.parse(item.value);
    return { status: value.kind === 'approval' ? 'waiting_approval' : 'waiting_input', pending: { id: item.id, value }, messages: result.messages };
  }
  const lastAiIndex = result.messages.findLastIndex(isAIMessage);
  const directNames = new Set(input.tools.filter(tool => tool.returnDirect).map(tool => tool.name));
  const direct = result.messages.slice(lastAiIndex + 1).findLast(message => isToolMessage(message) && message.status !== 'error' && !!message.name && directNames.has(message.name));
  const last = direct ?? result.messages[lastAiIndex];
  const content = typeof last?.content === 'string' ? last.content : (last?.content ?? []).flatMap(block => block.type === 'text' ? [String(block.text)] : []).join('');
  return { status: 'completed', content, messages: result.messages };
}
