import { randomUUID } from 'node:crypto';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { isAIMessage, isToolMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import type { StructuredToolInterface } from '@langchain/core/tools';
import { createAgent, createMiddleware } from 'langchain';
import { AsyncLocalStorageProviderSingleton } from '@langchain/core/singletons';
import { diagnosticMiddleware, type RuntimeObservation } from './runtime-diagnostics.ts';
import { getCurrentRunTree, traceable } from 'langsmith/traceable';
import { DomainError } from '../../core/src/index.ts';
import { agentStreamObservation } from './runtime-stream.ts';
import { contextBudgetMiddleware,type ContextBudget } from './context-budget.ts';

const timeoutMs = 60_000;
const maxConcurrentRuns = 4;
const maxConcurrentTasksPerRun = 2;
let activeRuns = 0;

export function assertTracingDisabled() {
  const switches = ['LANGSMITH_TRACING', 'LANGSMITH_TRACING_V2', 'LANGCHAIN_TRACING_V2', 'OTEL_ENABLED', 'LANGSMITH_OTEL_ENABLED', 'LANGCHAIN_OTEL_ENABLED'];
  // The legacy switch treats every non-empty string, including "false" and "0", as truthy.
  const potentiallyEnabled = Boolean(process.env.LANGCHAIN_TRACING) || switches.some((name) => {
    const value = process.env[name]?.trim().toLowerCase();
    return value && value !== 'false' && value !== '0';
  });
  if (potentiallyEnabled || getCurrentRunTree(true)?.tracingEnabled) throw new DomainError('TRACING_NOT_SUPPORTED', '此版本不能安全隔离环境中的 AI 追踪配置；请在不启用 LangSmith/OpenTelemetry 追踪的独立进程运行', 503);
}

export async function bounded<T>(signal: AbortSignal | undefined, action: (signal: AbortSignal) => Promise<T>, budgetMs = timeoutMs): Promise<T> {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > 1_800_000) throw new DomainError('INVALID_BUDGET', '执行预算无效', 400);
  // LangChain streaming currently discards disabled tracing scopes at its generator boundary.
  assertTracingDisabled();
  if (activeRuns >= maxConcurrentRuns) throw new DomainError('AGENT_BUSY', 'AI 编辑并发已满，请稍后重试', 429);
  activeRuns += 1;
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', forwardAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException('AI 执行超过本次预算，请核查后重试', 'TimeoutError')), budgetMs);
  let rejectOnAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    rejectOnAbort = () => reject(controller.signal.reason);
    controller.signal.addEventListener('abort', rejectOnAbort, { once: true });
  });
  const work = Promise.resolve().then(() => {
    controller.signal.throwIfAborted();
    return action(controller.signal);
  }).finally(() => { activeRuns -= 1; });
  try { return await Promise.race([work, cancelled]); }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', forwardAbort);
    if (rejectOnAbort) controller.signal.removeEventListener('abort', rejectOnAbort);
  }
}

type AgentInput = RuntimeObservation & {
  model: BaseChatModel;
  systemPrompt: string;
  messages: BaseMessage[];
  tools: StructuredToolInterface[];
  signal?: AbortSignal;
  contextBudget?:ContextBudget;
  budgetMs?:number;
  maxConcurrency?: 1 | 2;
};

/** Bound actual tools, not Pregel scheduling (SDK bounded fanout can drop pending tasks). */
export function toolConcurrencyMiddleware(signal: AbortSignal, limit: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  const idle: (() => void)[] = [];
  const middleware = createMiddleware({ name: 'bounded_tool_execution', wrapToolCall: async (request, handler) => {
    signal.throwIfAborted();
    if (active >= limit) {
      if (queue.length >= 16) return new ToolMessage({ name: request.toolCall.name, tool_call_id: request.toolCall.id ?? '', content: JSON.stringify({ outcome: 'failed', code: 'TOOL_BUSY' }) });
      await new Promise<void>((resolve, reject) => {
        const start = () => { signal.removeEventListener('abort', abort); active++; resolve(); };
        const abort = () => { const index = queue.indexOf(start); if (index !== -1) queue.splice(index, 1); reject(signal.reason); };
        queue.push(start); signal.addEventListener('abort', abort, { once: true });
      });
    } else active++;
    try { signal.throwIfAborted(); return await handler(request); }
    finally { active--; queue.shift()?.(); if (active === 0 && queue.length === 0) idle.splice(0).forEach(resolve => resolve()); }
  } });
  return Object.assign(middleware, { waitForIdle: () => active === 0 && queue.length === 0 ? Promise.resolve() : new Promise<void>(resolve => idle.push(resolve)) });
}

// Call only inside bounded() when the caller needs the same signal for tool staging or pre/post work.
export async function invokeAgent(input: AgentInput & { signal: AbortSignal }, options: { readEphemeralFiles?: boolean; traceName?: string } = {}) {
  const { model, systemPrompt, messages, tools, signal } = input;
  const concurrency = toolConcurrencyMiddleware(signal, input.maxConcurrency ?? maxConcurrentTasksPerRun);
  const execute = () => traceable(async () => {
    assertTracingDisabled();
    // The frozen application tool set is authoritative. SDK ephemeral read_file
    // is not private workspace read_file and must never be implicitly added.
    const observation = agentStreamObservation(input);
    const agent = createAgent({ model, tools, systemPrompt, ...(input.agentRole === 'worker' ? { checkpointer: false } : {}), middleware: [diagnosticMiddleware(input), concurrency, ...(input.onStreamEvent ? [observation.middleware] : []), contextBudgetMiddleware({systemPrompt,tools,...input.contextBudget})] });
    // The SDK itself safely uses one non-streaming model call when a model has no stream implementation.
    const config = { signal, recursionLimit: 18, configurable: { thread_id: randomUUID() } };
    try { return input.onStreamEvent ? await observation.consume(await agent.stream({ messages }, { ...config, streamMode: ['messages', 'updates', 'values'] }), messages) : await agent.invoke({ messages }, config); }
    finally { await concurrency.waitForIdle(); }
  }, { name: options.traceName ?? 'application-agent', tracingEnabled: false })();
  // A Worker is not a checkpointed subgraph: inherited Pregel send/read state can
  // prematurely terminate its tool loop. Preserve the explicit parent signal only.
  const result = await (input.agentRole === 'worker' ? AsyncLocalStorageProviderSingleton.runWithConfig({ signal }, execute) : execute());
  signal.throwIfAborted();
  const lastAiIndex = result.messages.findLastIndex(isAIMessage);
  const directTools = new Set(tools.filter(tool => tool.returnDirect).map(tool => tool.name));
  const direct = result.messages.slice(lastAiIndex + 1).findLast(message =>
    isToolMessage(message) && message.status !== 'error' && message.name !== undefined && directTools.has(message.name),
  );
  const last = direct ?? result.messages[lastAiIndex];
  return typeof last?.content === 'string' ? last.content : (last?.content ?? []).flatMap(block => block.type === 'text' ? [String(block.text)] : []).join('');
}

/** Execute caller-provided prompts, messages and tools without note or memory policy. */
export function runAgent(input: AgentInput): Promise<string> {
  return bounded(input.signal, signal => invokeAgent({ ...input, signal }), input.budgetMs);
}
