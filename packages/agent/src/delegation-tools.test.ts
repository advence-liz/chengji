import { randomUUID } from 'node:crypto';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { DomainError } from '../../core/src/index.ts';
import { createDelegationTool, delegationResultSchema, restoredWorkspaceUsage } from './delegation-tools.ts';

it('emits a bounded task description for chat worker cards, never the private context', async () => {
 const events: unknown[] = [];
 const delegate=createDelegationTool({signal:new AbortController().signal,tools:[],onEvent:async event=>{events.push(event);},invoke:async()=> '研究摘要'});
 await delegate.invoke({task:'核对日程冲突',context:'PRIVATE_CONTEXT_ONLY_FOR_WORKER'});
 expect(events).toHaveLength(2);
 expect(events[0]).toMatchObject({kind:'worker',worker:{task:'核对日程冲突',status:'running'}});
 expect(events[1]).toMatchObject({kind:'worker',worker:{task:'核对日程冲突',status:'completed'}});
 expect(JSON.stringify(events)).not.toContain('PRIVATE_CONTEXT_ONLY_FOR_WORKER');
});
it('bounds two actual workers and four admissions with a bounded cancellable queue', async () => {
  const controller = new AbortController(); const releases: (() => void)[] = [];
  let active = 0; let peak = 0;
  const invoke = vi.fn(async () => { peak = Math.max(peak, ++active); await new Promise<void>(resolve => releases.push(resolve)); active--; return 'summary'; });
  const delegate = createDelegationTool({ signal: controller.signal, tools: [], invoke });
  const pending = Array.from({ length: 4 }, () => delegate.invoke({ task: 'research' }));
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  expect(JSON.parse(await delegate.invoke({ task: 'fifth' }))).toMatchObject({ outcome: 'failed', code: 'WORKER_LIMIT' });
  controller.abort();
  await Promise.resolve();
  expect(active).toBe(2); // Cancellation must not pretend uncooperative work settled.
  expect(invoke).toHaveBeenCalledTimes(2);
  releases.forEach(release => release());
  const results = (await Promise.all(pending)).map(value => JSON.parse(value));
  expect(results.every(result => result.status === 'cancelled')).toBe(true);
  expect(peak).toBe(2);
  expect(active).toBe(0);
});

it('inherits only the exact supplied read capability, bounded context, and safe failure statistics', async () => {
  const read = tool(() => { throw new DomainError('SOURCE_NOT_FOUND', 'private error'); }, { name: 'read_note', description: 'read', schema: z.object({ id: z.string() }) });
  const forbidden = ['delegate_task', 'run_script', 'create_note', 'update_task_plan', 'ask_user'].map(name => tool(() => 'forbidden', { name, description: 'forbidden', schema: z.object({}) }));
  const delegate = createDelegationTool({ signal: new AbortController().signal, tools: [read, ...forbidden], invoke: async worker => {
    expect(worker.tools.map(entry => entry.name)).toEqual(['read_note']);
    expect(worker.messages).toHaveLength(1);
    expect(JSON.parse(String(worker.messages[0].content))).toEqual({ task: 'specific task', context: 'limited context' });
    try { await worker.tools[0].invoke({ id: 'note' }); } catch { /* The model can finish despite a failed read. */ }
    return JSON.stringify({ staged: { noteAction: { kind: 'append' } } });
  } });
  const result = JSON.parse(await delegate.invoke({ task: 'specific task', context: 'limited context' }));
  expect(result).toMatchObject({ outcome: 'succeeded', reads: [], usage: { calls: 1, outputChars: 0 } });
  expect(result).not.toHaveProperty('staged');
  expect(JSON.stringify(result)).not.toContain('private error');
});

it('reuses acknowledged results and counts all delegations without rerunning an unacknowledged child', async () => {
  const calls = Array.from({ length: 4 }, (_, index) => ({ id: `d${index}`, name: 'delegate_task', args: { task: 'read' } }));
  const result = { outcome: 'succeeded', workerId: randomUUID(), status: 'completed', summary: 'done', reads: [], usage: { calls: 3, outputChars: 100 } };
  const messages = [new AIMessage({ content: '', tool_calls: calls }), new ToolMessage({ name: 'delegate_task', tool_call_id: 'd0', content: JSON.stringify(result) })];
  const invoke = vi.fn(async () => 'not reached');
  const delegate = createDelegationTool({ signal: new AbortController().signal, tools: [], existingMessages: messages, invoke });
  const repeated = await delegate.invoke({ name: 'delegate_task', type: 'tool_call', id: 'd0', args: { task: 'read' } });
  expect(JSON.parse(String(repeated.content))).toEqual(result);
  const unacknowledged = await delegate.invoke({ name: 'delegate_task', type: 'tool_call', id: 'd1', args: { task: 'read' } });
  expect(JSON.parse(String(unacknowledged.content))).toMatchObject({ code: 'DELEGATION_INTERRUPTED' });
  expect(JSON.parse(await delegate.invoke({ task: 'another' }))).toMatchObject({ code: 'WORKER_LIMIT' });
  expect(invoke).not.toHaveBeenCalled();
  expect(restoredWorkspaceUsage(messages, new Set(['read_note']))).toEqual({ calls: 39, outputChars: 48100 });
});

it('keeps saturated output statistics parseable when failed read receipts exceed the read allowance', async () => {
  const read = tool(() => JSON.stringify({ outcome: 'failed', error: 'x'.repeat(2100) }), { name: 'read_file', description: 'read', schema: z.object({}) });
  const delegate = createDelegationTool({ signal: new AbortController().signal, tools: [read], invoke: async worker => { for (let index = 0; index < 8; index++) await worker.tools[0].invoke({}); return 'Failed reads acknowledged'; } });
  const result = delegationResultSchema.parse(JSON.parse(await delegate.invoke({ task: 'read' })));
  expect(result.usage).toEqual({ calls: 8, outputChars: 16000 });
  expect(result.reads).toHaveLength(8);
});

it('treats empty summaries and provider failures as failure, not completed research', async () => {
  for (const invoke of [async () => '', async () => { throw new Error('PRIVATE_PROVIDER'); }]) {
    const delegate = createDelegationTool({ signal: new AbortController().signal, tools: [], invoke });
    const result = JSON.parse(await delegate.invoke({ task: 'read' }));
    expect(result).toMatchObject({ outcome: 'failed', status: 'failed', code: 'MODEL_FAILED' });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_PROVIDER');
  }
});
