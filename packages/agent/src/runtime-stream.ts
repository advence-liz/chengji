import { createHash, randomUUID } from 'node:crypto';
import { AIMessageChunk, isAIMessage, isToolMessage, type BaseMessage } from '@langchain/core/messages';
import { createMiddleware } from 'langchain';
import type { AgentStreamEvent } from '../../core/src/agent-stream.ts';
import { diagnosticError, type RuntimeObservation } from './runtime-diagnostics.ts';

const textOf = (message: BaseMessage) => typeof message.content === 'string' ? message.content : message.content.flatMap(block => block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('');
const opaqueId = (id: string) => createHash('sha256').update(id).digest('hex');

/** One observation scope per graph: bounded, allowlisted, and never a second model request. */
export function agentStreamObservation(options: RuntimeObservation) {
  const role = options.agentRole ?? 'master';
  const workerId = role === 'worker' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(options.workerId ?? '') ? options.workerId : undefined;
  const identity = { role, ...(workerId ? { workerId } : {}) };
  let disabled = !options.onStreamEvent || (role === 'worker' && !workerId);
  const limit = role === 'worker' ? 2000 : 100000;
  const messages = new Map<string, { id: string; chars: number; final: boolean }>();
  async function emit(event: AgentStreamEvent) {
    if (disabled) return;
    // A disconnected or hanging observer is not a model/tool failure. Do not let it hold resources,
    // but leave enough time for a durable persistence write that is briefly slow under database load.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.resolve().then(() => options.onStreamEvent!(event)), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Observer timeout')), 3000); })]);
    } catch { disabled = true; }
    finally { clearTimeout(timer); }
  }
  async function text(message: BaseMessage, final: boolean) {
    if (!isAIMessage(message) || disabled) return;
    const key = message.id ?? randomUUID();
    let state = messages.get(key);
    if (!state) {
      if (messages.size >= 64) return;
      state = { id: opaqueId(`${role}:${workerId??'master'}:${key}`), chars: 0, final: false }; messages.set(key, state);
    }
    if (state.final) return;
    const content = textOf(message);
    if (final) {
      state.final = true;
      const text = content.slice(0, limit);
      await emit({ kind: 'text_final', ...identity, messageId: state.id, text });
    } else {
      const text = content.slice(0, Math.max(0, limit - state.chars)); state.chars += text.length;
      for (let offset = 0; offset < text.length; offset += 4096) await emit({ kind: 'text_delta', ...identity, messageId: state.id, text: text.slice(offset, offset + 4096) });
    }
  }
  const middleware = createMiddleware({ name: 'safe_stream_tool_boundaries', wrapToolCall: async (request, handler) => {
    const toolName = /^[a-z][a-z0-9_]{0,79}$/.test(request.toolCall.name) ? request.toolCall.name : 'unknown_tool';
    const toolCallId = opaqueId(`${role}:${workerId??'master'}:${request.toolCall.id??randomUUID()}`);
    await emit({ kind: 'tool_start', ...identity, toolCallId, toolName });
    let errorCode: string | undefined;
    try {
      const result = await handler(request);
      if (isToolMessage(result)) {
        if (result.status === 'error') errorCode = 'TOOL_FAILED';
        if (typeof result.content === 'string') {
          try { const data = JSON.parse(result.content); if (data?.outcome === 'failed') errorCode = typeof data.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(data.code) ? data.code : 'TOOL_FAILED'; } catch { /* Never forward tool results. */ }
        }
      }
      return result;
    } catch (error) { errorCode = diagnosticError(error, 'tool'); throw error; }
    finally { await emit({ kind: 'tool_end', ...identity, toolCallId, toolName, ...(errorCode ? { errorCode } : {}) }); }
  } });
  async function consume(stream: AsyncIterable<unknown>, initialMessages: BaseMessage[]) {
    const initial = new Set(initialMessages.map(message => message.id).filter(Boolean));
    let latest: { messages: BaseMessage[]; __interrupt__?: unknown[] } = { messages: initialMessages };
    const interrupts: unknown[] = [];
    for await (const item of stream) {
      const [mode, payload] = item as [string, unknown];
      if (mode === 'messages') {
        const [message] = payload as [BaseMessage];
        if (!initial.has(message.id)) await text(message, !(message instanceof AIMessageChunk));
      } else if (mode === 'updates') {
        for (const update of Object.values(payload as Record<string, unknown>)) {
          const updated = (update as { messages?: BaseMessage[] } | null)?.messages;
          if (Array.isArray(updated)) for (const message of updated) if (!initial.has(message.id)) await text(message, true);
        }
      } else if (mode === 'values') {
        const value = payload as typeof latest;
        // Match Pregel.invoke exactly: interruption-only values never replace the last state.
        if (value.__interrupt__?.length) interrupts.push(...value.__interrupt__);
        else { latest = value; for (const message of value.messages ?? []) if (!initial.has(message.id)) await text(message, true); }
      }
    }
    return interrupts.length ? { ...latest, __interrupt__: interrupts } : latest;
  }
  return { middleware, consume };
}
