import type { RuntimeObservation } from '../../../packages/agent/src/runtime-diagnostics.ts';
import type { TaskExecutionEvent, TaskPlan } from '../../../packages/core/src/tasks.ts';
import { measureConversationStage } from './conversation-metrics.ts';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { BaseMessage } from '@langchain/core/messages';
import { DomainError, type Note, type ConversationWorkingState } from '../../../packages/core/src/index.ts';
import { generateConversationReply, compactConversationState, applyWorkingUpdate, ConversationSuspended } from '../../../packages/agent/src/index.ts';
import type { ConversationStore, ClaimedTurn } from './conversation-store.ts';
import type { PersonalMemoryStore } from './personal-memory.ts';
import type { AcquireAgentPermit } from './agent-permit.ts';
import type { WorkspaceCapability } from '../../../packages/agent/src/workspace-tools.ts';
import type { ScriptCapability } from '../../../packages/agent/src/script-tools.ts';
import type { AgentRunStore } from './agent-runs.ts';
import { PostgresAgentCheckpointer } from './agent-checkpoints.ts';

function failureMessage(reason: unknown) {
  if (reason instanceof DomainError && ['MODEL_DISABLED', 'MODEL_NOT_CONFIGURED', 'TRACING_NOT_SUPPORTED', 'AGENT_BUSY', 'NOT_FOUND', 'REVISION_CONFLICT', 'EMPTY_RESPONSE', 'OUTPUT_TOO_LARGE', 'INPUT_TOO_LARGE', 'NOTHING_TO_UNDO', 'UNDO_CONFLICT', 'APPEND_ALREADY_UNDONE', 'DUPLICATE_NOTE_ACTION', 'NO_PROPOSAL'].includes(reason.code)) return reason.message;
  if (reason instanceof DOMException && reason.name === 'TimeoutError') return '回复超时。你的消息已保留，可以重试。';
  return '本次回复未完成，消息已保留。请稍后重试。';
}

type RuntimeSnapshot = { version: number; config: { provider: 'anthropic' | 'deepseek'; model: string; interactiveBudgetMs: number; backgroundBudgetMs: number; maxInputTokens: number; maxOutputTokens: number }; disabledTools: string[]; prompts: { version: number; templates: Record<string,string> } };
type TurnOptions = { allowWorkspaceWrites: boolean; selectedSkill?: { name: string; instructions: string; requiresTools?: string[] }; contextNotes: Note[]; contextSources?: Record<string, unknown>[]; runtimeSnapshot?: RuntimeSnapshot };
type ConversationTurnDependencies = {
  store: Pick<ConversationStore, 'detail' | 'executionInput' | 'workingState' | 'complete' | 'fail'> & Partial<Pick<ConversationStore, 'pause' | 'renewClaim'>>;
  memories: Pick<PersonalMemoryStore, 'search'>;
  modelFactory: (config?: { provider: 'anthropic' | 'deepseek'; model: string; maxOutputTokens?: number }) => Promise<BaseChatModel>;
  acquireAgentPermit: AcquireAgentPermit;
  getNote(userId: string, noteId: string): Promise<Note | null>;
  workspace?(userId: string, requestId: string, allowWrites: boolean, binding?: { id: string; token: string }): WorkspaceCapability;
  script?(userId: string, requestId: string, allowWrites: boolean, binding?: { id: string; token: string }): ScriptCapability;
  turnOptions?(userId: string, requestId: string): Promise<TurnOptions>;
  runs?: AgentRunStore;
};
type RunContext = { note: Note | null; working: ConversationWorkingState; undoable: { messageId: string; summary: string } | null; options?: TurnOptions };

export function createConversationTurn({ store, memories, modelFactory, acquireAgentPermit, getNote, workspace, turnOptions, script, runs }: ConversationTurnDependencies) {
  return async function execute(userId: string, id: string, claim: ClaimedTurn | null, requestSignal?: AbortSignal, recent = false, executionOptions: RuntimeObservation & { budgetMs?: number; initialPlan?: TaskPlan; onEvent?: (event: TaskExecutionEvent) => Promise<void> } = {}) {
    if (!claim) return store.detail(userId, id, recent);
    let liveOptions: TurnOptions | undefined;
    let budgetMs = executionOptions.budgetMs ?? 90_000;
    const controller = new AbortController();
    let signal = AbortSignal.any([controller.signal, ...(requestSignal ? [requestSignal] : [])]);
    let heartbeat: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let execution: Awaited<ReturnType<AgentRunStore['begin']>> | undefined;
    const renew = async () => {
      if (stopped || signal.aborted) return;
      try {
        if (execution && runs) await runs.renew(userId,execution.run.id,execution.token);
        await store.renewClaim?.(userId,id,claim);
      } catch (error) { controller.abort(error); }
      if (!stopped && !signal.aborted) { heartbeat=setTimeout(() => void renew(),10_000); heartbeat.unref(); }
    };
    try {
      signal.throwIfAborted();
      liveOptions = await turnOptions?.(userId,claim.requestId);
      budgetMs = executionOptions.budgetMs ?? liveOptions?.runtimeSnapshot?.config.interactiveBudgetMs ?? 90_000;
      if (!Number.isInteger(budgetMs) || budgetMs < 1000 || budgetMs > 1_800_000) throw new DomainError('INVALID_BUDGET','执行预算无效');
      signal = AbortSignal.any([signal,AbortSignal.timeout(budgetMs)]);
      if (runs) {
        execution = await runs.begin(userId, id, claim.requestId,budgetMs);
        signal = AbortSignal.any([signal,AbortSignal.timeout(execution.remainingBudgetMs)]);
      }
      await renew();
      const release = await acquireAgentPermit(userId);
      try {
        const { reply, state } = await measureConversationStage('execute', async () => {
          signal.throwIfAborted();
          const input = await store.executionInput(userId, id, claim.requestId);
          const currentNote = input.noteId ? await getNote(userId, input.noteId) : null;
          const frozenOptions = (execution?.context as RunContext | undefined)?.options ?? liveOptions;
          const snapshot = frozenOptions?.runtimeSnapshot;
          const contextBudget = snapshot && { maxInputTokens: snapshot.config.maxInputTokens, maxOutputTokens: snapshot.config.maxOutputTokens };
          const observation: RuntimeObservation = { onDiagnostic: executionOptions.onDiagnostic, effectiveModel: snapshot?.config.model, configVersion: snapshot?.version };
          const model = await modelFactory(snapshot ? { provider:snapshot.config.provider,model:snapshot.config.model,maxOutputTokens:snapshot.config.maxOutputTokens } : undefined);
          const archived = await store.workingState(userId, id, claim.requestId);
          let context = execution?.context as RunContext | undefined;
          if (!context) {
            const working = await compactConversationState({ model, previous: archived.state, history: archived.messages, signal, promptSnapshot: snapshot?.prompts, contextBudget, ...observation });
            context = { note: currentNote, working, undoable: input.undoable, options: liveOptions };
            if (execution && runs) await runs.setContext(userId, execution.run.id, execution.token, context);
          }
          const { note, working, undoable, options } = context;
          const fence = async () => { signal.throwIfAborted(); if (execution && runs) await runs.fence(userId, execution.run.id, execution.token); };
          const capability = workspace?.(userId, claim.requestId, options?.allowWorkspaceWrites ?? false, execution ? { id: execution.run.id, token: execution.token } : undefined);
          const runScript = script?.(userId, claim.requestId, options?.allowWorkspaceWrites ?? false, execution ? { id: execution.run.id, token: execution.token } : undefined);
          const checkpointer = execution && runs ? new PostgresAgentCheckpointer(runs.pool, userId, execution.threadId, fence, {id:execution.run.id,token:execution.token}) : undefined;
          const saved = checkpointer && execution ? await checkpointer.getTuple({ configurable: { thread_id: execution.threadId } }) : undefined;
          const previousMessages = saved?.checkpoint.channel_values.messages as BaseMessage[] | undefined;
          const reply = await generateConversationReply({ model, note, undoable, instruction: claim.content, history: working.recent, workingState: working, searchMemories: query => memories.search(userId, query), signal,
            ...options,
            ...(snapshot ? { maxInputTokens:snapshot.config.maxInputTokens,maxOutputTokens:snapshot.config.maxOutputTokens,disabledTools:snapshot.disabledTools,promptSnapshot:snapshot.prompts } : {}),
            onEvent:executionOptions.onEvent,
            initialPlan:executionOptions.initialPlan,
            ...observation,
            budgetMs:execution?.remainingBudgetMs ?? budgetMs,
            workspace: capability && { execute: async (...args) => {
              await fence();
              await executionOptions.onEvent?.({kind:'tool',text:`开始工具：${args[0].kind}`});
              try { const result=await capability.execute(...args); await executionOptions.onEvent?.({kind:'result',text:`工具完成：${args[0].kind}`}); return result; }
              catch(error) { await executionOptions.onEvent?.({kind:'result',text:`工具失败：${args[0].kind}`,toolName:args[0].kind,errorCode:error instanceof DomainError && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code) ? error.code : 'WORKSPACE_OPERATION_FAILED'}); throw error; }
            } },
            runScript: runScript && (async (...args) => { await fence(); return runScript(...args); }),
            ...(execution && checkpointer ? { durable: { checkpointer, threadId: execution.threadId, resume: execution.resume, continue: !!saved && !execution.resume, existingToolMessages: previousMessages ?? execution.existingToolMessages } } : {}),
          });
          const current = input.messages.map(message => message.role === 'assistant' ? { ...message, content: reply.content, status: 'completed' as const, error: null, businessResults: reply.businessResults } : message);
          const next = await compactConversationState({ model, previous: working, history: [...archived.messages, ...current], signal, promptSnapshot: snapshot?.prompts, contextBudget, ...observation });
          await fence();
          return { reply, state: applyWorkingUpdate(next, reply.workingUpdate) };
        });
        const run = execution;
        await measureConversationStage('commit', () => store.complete(userId, id, claim, reply, state, signal, run && runs ? client => runs.finish(userId, run.run.id, run.token, { status: 'completed' }, client) : undefined));
      } finally { await release(); }
    } catch (reason) {
      let failure = reason;
      if (reason instanceof ConversationSuspended && execution && runs && store.pause) {
        const run = execution;
        const suspension = reason.suspension;
        try {
          await store.pause(userId, id, claim, suspension.status, client => runs.finish(userId, run.run.id, run.token, suspension, client), signal);
          return store.detail(userId, id, recent);
        } catch (error) { failure = error; }
      }
      if (execution && runs) await runs.finish(userId, execution.run.id, execution.token, { status: 'failed', error: failureMessage(failure) }).catch(() => undefined);
      await store.fail(userId, id, claim, failureMessage(failure));
    } finally { stopped=true; if (heartbeat) clearTimeout(heartbeat); }
    return store.detail(userId, id, recent);
  };
}
