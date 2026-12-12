import { createHash } from 'node:crypto';
import { isAIMessage, type AIMessage } from '@langchain/core/messages';
import { isGraphBubbleUp } from '@langchain/langgraph';
import { createMiddleware } from 'langchain';
import { DomainError } from '../../core/src/index.ts';
import type { AgentStreamEvent } from '../../core/src/agent-stream.ts';

/** Local-only allowlisted diagnostics. Never forwards arguments, prompts, outputs or errors. */
export type AgentDiagnostic = { agentRole?: 'master' | 'worker'; workerId?: string; stage: 'model' | 'tool'; durationMs: number; errorCode: string | null; toolName?: string; toolCallId?: string; inputTokens?: number | null; outputTokens?: number | null; model?: string; modelSource?:'configured'|'unknown'; observedModel?:string|null; availableTools?:string[]; configVersion?: number };
export type RuntimeObservation = { onStreamEvent?: (event: AgentStreamEvent) => Promise<void>; agentRole?: 'master' | 'worker'; workerId?: string; onDiagnostic?: (event: AgentDiagnostic) => Promise<void>; effectiveModel?: string; configVersion?: number };
const safeCode = (value: unknown) => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(value) ? value : null;
export function diagnosticError(error: unknown, stage: 'model' | 'tool'): string {
  if(isGraphBubbleUp(error)) return 'TOOL_SUSPENDED';
  let cause=error;
  for(let depth=0;depth<3&&cause instanceof Error&&cause.cause;depth++){if(cause instanceof DomainError)break;cause=cause.cause;}
  if(cause instanceof DomainError) return safeCode(cause.code) ?? `${stage.toUpperCase()}_FAILED`;
  if (error instanceof DomainError) return safeCode(error.code) ?? `${stage.toUpperCase()}_FAILED`;
  if (error instanceof Error && error.name === 'TimeoutError') return 'TIMEOUT';
  if (error instanceof Error && error.name === 'AbortError') return 'CANCELLED';
  return `${stage.toUpperCase()}_FAILED`;
}
const tokens = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 10_000_000 ? value : null;
async function emit(options: RuntimeObservation, event: AgentDiagnostic) {
  const model = options.effectiveModel && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/.test(options.effectiveModel) ? options.effectiveModel : undefined;
  const configVersion = Number.isSafeInteger(options.configVersion) && options.configVersion! >= 0 ? options.configVersion : undefined;
  const agentRole = options.agentRole === 'master' || options.agentRole === 'worker' ? options.agentRole : undefined;
  const workerId = agentRole === 'worker' && typeof options.workerId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(options.workerId) ? options.workerId : undefined;
  try { await options.onDiagnostic?.({ ...event, ...(agentRole ? { agentRole } : {}), ...(workerId ? { workerId } : {}), ...(model ? { model } : {}), modelSource:model?'configured':'unknown', ...(configVersion !== undefined ? { configVersion } : {}) }); }
  catch { /* Diagnostics cannot alter the business outcome. */ }
}
export async function observeModel<T>(options: RuntimeObservation, action: () => Promise<T>, availableTools:string[]=[]): Promise<T> {
  const started = Date.now();
  try {
    const result = await action();
    const message=isAIMessage(result as AIMessage) ? result as AIMessage : undefined;
    const usage=message?.usage_metadata;
    const identity=message?.response_metadata?.model_name ?? message?.response_metadata?.model;
    const observedModel=typeof identity==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/.test(identity)?identity:null;
    await emit(options, { stage: 'model', durationMs: Date.now() - started, errorCode: null, observedModel, availableTools, inputTokens: tokens(usage?.input_tokens), outputTokens: tokens(usage?.output_tokens) });
    return result;
  } catch (error) {
    await emit(options, { stage: 'model', durationMs: Date.now() - started, errorCode: diagnosticError(error, 'model'), observedModel:null, availableTools, inputTokens: null, outputTokens: null });
    throw error;
  }
}
export function diagnosticMiddleware(options: RuntimeObservation) {
  return createMiddleware({ name: 'local_sanitized_diagnostics',
    wrapModelCall: (request, handler) => observeModel(options, async () => handler(request), [...new Set(request.tools.flatMap(tool=>'name' in tool&&typeof tool.name==='string'&&/^[a-z][a-z0-9_]{0,79}$/.test(tool.name)?[tool.name]:[]))]),
    wrapToolCall: async (request, handler) => {
      const started = Date.now();
      const name = request.toolCall.name;
      const id = request.toolCall.id;
      const identity = { ...( /^[a-z][a-z0-9_]{0,79}$/.test(name) ? { toolName: name } : {}), ...(id ? { toolCallId: /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : createHash('sha256').update(id).digest('hex') } : {}) };
      let errorCode: string | null = null;
      try {
        const result = await handler(request);
        if ('content' in result && typeof result.content === 'string') {
          try { const data = JSON.parse(result.content); if (data?.outcome === 'failed') errorCode = safeCode(data.code) ?? 'TOOL_FAILED'; } catch { /* Only parse a safe code, never retain output. */ }
        }
        if ('status' in result && result.status === 'error') errorCode ??= 'TOOL_FAILED';
        return result;
      } catch (error) { errorCode = diagnosticError(error, 'tool'); throw error; }
      finally { await emit(options, { stage: 'tool', durationMs: Date.now() - started, errorCode, ...identity }); }
    },
  });
}
