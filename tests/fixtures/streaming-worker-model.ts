import { randomUUID } from 'node:crypto';
import { AIMessage, AIMessageChunk, isToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel, type BaseChatModelCallOptions } from '@langchain/core/language_models/chat_models';
import type { CallbackManagerForLLMRun } from '@langchain/core/callbacks/manager';
import { ChatGenerationChunk } from '@langchain/core/outputs';
import { isSyntheticWorkerInput } from './worker-model-input.ts';

export type StreamingScenario = 'research' | 'approval' | 'clarification';
export class SyntheticStreamControl {
  scenario: StreamingScenario = 'research';
  note?: { id: string; revision: number };
  calls = 0; streamingCalls = 0; active = 0;
  readonly holds = new Map<string, () => void>();
  readonly released = new Set<string>();
  release(name: string) { this.released.add(name); this.holds.get(name)?.(); }
  releaseAll() { for (const name of ['master', 'worker', 'final']) this.release(name); }
  async wait(name: string, signal?: AbortSignal) {
    signal?.throwIfAborted(); if (this.released.has(name)) return;
    await new Promise<void>((resolve, reject) => {
      const finish = () => { signal?.removeEventListener('abort', abort); this.holds.delete(name); resolve(); };
      const abort = () => { signal?.removeEventListener('abort', abort); this.holds.delete(name); reject(signal?.reason); };
      this.holds.set(name, finish); signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  }
}
/** Provider-shaped chunks selected by the existing explicit Worker task envelope. No prompt guessing. */
export class SyntheticStreamingWorkerModel extends BaseChatModel {
  constructor(readonly control: SyntheticStreamControl) { super({}); }
  _llmType() { return 'synthetic-stream-worker'; }
  bindTools(_tools: unknown[]) { return this.withConfig({}); }
  private response(messages: BaseMessage[]) {
    if (isSyntheticWorkerInput(messages)) return { first: 'Worker 首段：正在核对', rest: '，两份合成行程没有冲突。', hold: 'worker' };
    if (messages.some(isToolMessage)) return { first: '主助手最终首段：已汇总', rest: this.control.scenario === 'approval' ? '，指定笔记的实际操作以回执为准。' : '，资料未被修改。', hold: 'final' };
    const call = this.control.scenario === 'approval'
      ? { name: 'trash_note', args: { id: this.control.note!.id, baseRevision: this.control.note!.revision } }
      : this.control.scenario === 'clarification'
        ? { name: 'ask_user', args: { question: '选择哪一份行程？' } }
        : { name: 'delegate_task', args: { task: '核对合成行程的冲突', context: '只核对合成测试信息，不修改资料' } };
    return { first: '主助手首段：准备核对', rest: '', hold: 'master', call: { ...call, id: randomUUID() } };
  }
  async _generate(messages: BaseMessage[], options: BaseChatModelCallOptions) {
    this.control.calls++; this.control.active++;
    try {
      const response = this.response(messages); await this.control.wait(response.hold, options.signal);
      const message = new AIMessage({ content: response.first + response.rest, ...(response.call ? { tool_calls: [response.call] } : {}) });
      return { generations: [{ message, text: message.text }] };
    } finally { this.control.active--; }
  }
  async *_streamResponseChunks(messages: BaseMessage[], options: BaseChatModelCallOptions, runManager?: CallbackManagerForLLMRun) {
    this.control.calls++; this.control.streamingCalls++; this.control.active++;
    try {
      const response = this.response(messages); const id = randomUUID();
      const first = new ChatGenerationChunk({ text: response.first, message: new AIMessageChunk({ id, content: response.first, additional_kwargs: { reasoning_content: 'PRIVATE_REASONING_NEVER_RENDER' } }) });
      yield first;
      await runManager?.handleLLMNewToken(response.first, undefined, undefined, undefined, undefined, { chunk: first });
      await this.control.wait(response.hold, options.signal);
      const last = new ChatGenerationChunk({ text: response.rest, message: new AIMessageChunk({ id, content: response.rest, ...(response.call ? { tool_calls: [response.call] } : {}) }) });
      yield last;
      await runManager?.handleLLMNewToken(response.rest, undefined, undefined, undefined, undefined, { chunk: last });
    } finally { this.control.active--; }
  }
}
