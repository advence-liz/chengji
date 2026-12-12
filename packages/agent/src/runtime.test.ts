import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { tool } from '@langchain/core/tools';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { bounded } from './runtime.ts';
import * as runtime from './index.ts';

afterEach(() => vi.unstubAllEnvs());

it('delegates a bounded read-only worker, then lets the master summarize without sharing history or methods', async () => {
  const events: unknown[] = [];
  const model = fakeModel()
    .respondWithTools([{ name: 'delegate_task', args: { task: 'Find folder facts', context: 'one bounded reference' } }])
    .respondWithTools([{ name: 'list_folders', args: {} }])
    .respond(new AIMessage('Worker found the folder'))
    .respond(new AIMessage('Master summary'));
  const bind = vi.spyOn(model, 'bindTools');
  const execute = vi.fn(async () => ({ outcome: 'succeeded', items: [] }));
  const result = await runtime.generateConversationReply({ model, instruction: 'Research and summarize', note: null, history: [], workspace: { execute }, allowWorkspaceWrites: true, disabledTools: ['list_notes'], selectedSkill: { name: 'private-method', instructions: 'PRIVATE_METHOD' }, onEvent: async event => { events.push(event); } });
  expect(result.content).toBe('Master summary');
  expect(execute).toHaveBeenCalledTimes(1);
  expect(bind.mock.calls[0][0].map(entry => entry.name)).toContain('delegate_task');
  const workerNames = bind.mock.calls[1][0].map(entry => entry.name);
  expect(workerNames).toContain('list_folders');
  expect(workerNames).not.toContain('list_notes');
  expect(JSON.stringify(model.calls[1].messages)).not.toContain('PRIVATE_METHOD');
  expect(model.calls[1].messages.filter(message => message.type === 'human')).toHaveLength(1);
  expect(workerNames).not.toEqual(expect.arrayContaining(['delegate_task']));
  for (const name of ['create_note', 'update_task_plan', 'ask_user', 'suggest_personal_memory', 'run_script']) expect(workerNames).not.toContain(name);
  expect(events).toContainEqual(expect.objectContaining({ kind: 'worker', worker: expect.objectContaining({ status: 'completed', workerId: expect.any(String) }) }));
});

it('runs all Worker tool calls serially before taking its final answer', async () => {
  const lookup = vi.fn(async () => 'read');
  const model = fakeModel().respondWithTools(Array.from({ length: 12 }, () => ({ name: 'lookup', args: {} }))).respond(new AIMessage('Final worker answer'));
  const { invokeAgent } = await import('./runtime.ts');
  const result = await bounded(undefined, signal => invokeAgent({ model, tools: [tool(lookup, { name: 'lookup', description: 'read', schema: z.object({}) })], systemPrompt: 'Read', messages: [new HumanMessage('Read')], signal, maxConcurrency: 1, agentRole: 'worker' }));
  expect(result).toBe('Final worker answer');
  expect(lookup).toHaveBeenCalledTimes(12);
});

it('exposes exactly caller-authorized tools even when legacy ephemeral reading is requested', async () => {
  const model = fakeModel().respond(new AIMessage('Done'));
  const bind = vi.spyOn(model, 'bindTools');
  const lookup = tool(() => 'ok', { name: 'lookup', description: 'Lookup', schema: z.object({}) });
  await bounded(undefined, signal => import('./runtime.ts').then(({invokeAgent}) => invokeAgent({model,tools:[lookup],messages:[new HumanMessage('Hello')],systemPrompt:'Answer',signal},{readEphemeralFiles:true})));
  expect(bind.mock.calls[0][0].map(entry => entry.name)).toEqual(['lookup']);
});

it('records actual model usage and distinct tool calls without recording private content', async () => {
  const events: Record<string, unknown>[] = [];
  const lookup = tool(() => 'PRIVATE_RESULT', { name: 'lookup', description: 'Lookup', schema: z.object({}) });
  const model = fakeModel().respond(new AIMessage({content:'PRIVATE_REPLY',usage_metadata:{input_tokens:17,output_tokens:5,total_tokens:22},tool_calls:[{id:'call-a',name:'lookup',args:{}},{id:'call-b',name:'lookup',args:{}}]})).respond(new AIMessage('Done'));
  const input = {model,tools:[lookup],messages:[new HumanMessage('PRIVATE_INPUT')],systemPrompt:'PRIVATE_PROMPT',onDiagnostic:async (event:Record<string,unknown>)=>{events.push(event);}};
  await runtime.runAgent(input);
  expect(events.filter(event=>event.stage==='model').some(event=>event.inputTokens===17&&event.outputTokens===5)).toBe(true);
  expect(events.filter(event=>event.stage==='tool').map(event=>event.toolCallId).sort()).toEqual(['call-a','call-b']);
  expect(events.every(event=>typeof event.durationMs==='number')).toBe(true);
  expect(JSON.stringify(events)).not.toMatch(/PRIVATE_/);
});

it('distinguishes configured and observed model identities and records the actual final tools',async()=>{
 const events:Record<string,unknown>[]=[];
 const lookup=tool(()=> 'ok',{name:'lookup',description:'Lookup',schema:z.object({})});
 const model=fakeModel().respond(new AIMessage({content:'Done',response_metadata:{model_name:'response-model'}}));
 await runtime.runAgent({model,tools:[lookup],systemPrompt:'Safe',messages:[new HumanMessage('Question')],effectiveModel:'configured-model',onDiagnostic:async event=>{events.push(event);}});
 expect(events).toContainEqual(expect.objectContaining({stage:'model',model:'configured-model',modelSource:'configured',observedModel:'response-model',availableTools:['lookup'],inputTokens:null,outputTokens:null}));
});

it('records sanitized failure durations at the actual model and tool boundary',async()=>{
 const events:Record<string,unknown>[]=[];
 const lookup=tool(()=> JSON.stringify({outcome:'failed',code:'SOURCE_NOT_FOUND',error:'PRIVATE_ERROR'}),{name:'lookup',description:'Lookup',schema:z.object({})});
 const model=fakeModel().respondWithTools([{name:'lookup',args:{}}]).respond(new Error('PRIVATE_PROVIDER_ERROR'));
 const input={model,tools:[lookup],systemPrompt:'Safe',messages:[new HumanMessage('Question')],onDiagnostic:async(event:Record<string,unknown>)=>{events.push(event);}};
 await expect(runtime.runAgent(input)).rejects.toThrow('PRIVATE_PROVIDER_ERROR');
 expect(events).toContainEqual(expect.objectContaining({stage:'tool',errorCode:'SOURCE_NOT_FOUND',durationMs:expect.any(Number)}));
 expect(events).toContainEqual(expect.objectContaining({stage:'model',errorCode:'MODEL_FAILED',durationMs:expect.any(Number),inputTokens:null,outputTokens:null}));
 expect(JSON.stringify(events)).not.toMatch(/PRIVATE_/);
});

it('honors a bounded explicit background budget instead of the old sixty-second limit', async () => {
  vi.useFakeTimers();
  try {
    let aborted = false;
    const pending = bounded(undefined, async signal => { signal.addEventListener('abort', () => { aborted = true; }); await new Promise(resolve => setTimeout(resolve, 70_000)); return 'done'; }, 90_000);
    const outcome = expect(pending).resolves.toBe('done');
    await vi.advanceTimersByTimeAsync(70_001);
    await outcome;
    expect(aborted).toBe(false);
  } finally { vi.useRealTimers(); }
});

it('runs a non-note capability with a caller-owned tool and structured result schema', async () => {
  expect(runtime).toHaveProperty('runAgent');
  const schema = z.object({ priority: z.enum(['normal', 'urgent']) }).strict();
  const results: z.infer<typeof schema>[] = [];
  const classify = tool(input => { results.push(schema.parse(input)); return 'Classification recorded'; }, {
    name: 'classify_request', description: 'Record the request priority', schema,
  });
  const model = fakeModel().respondWithTools([{ name: 'classify_request', args: { priority: 'urgent' } }]).respond(new AIMessage('Classified.'));
  const bind = vi.spyOn(model, 'bindTools');
  expect(await runtime.runAgent({ model, systemPrompt: 'Classify service requests.', messages: [new HumanMessage('Production is unavailable')], tools: [classify] })).toBe('Classified.');
  expect(results).toEqual([{ priority: 'urgent' }]);
  const tools = bind.mock.calls[0][0].map(entry => entry.name);
  expect(tools).toContain('classify_request');
  for (const name of ['read_file', 'append_to_note', 'propose_note_changes', 'search_personal_memories', 'write_file', 'execute', 'task']) expect(tools).not.toContain(name);
});

it('refuses tracing and cancelled requests before the model is invoked', async () => {
  expect(runtime).toHaveProperty('runAgent');
  const model = fakeModel().respond(new AIMessage('Not reached'));
  const bind = vi.spyOn(model, 'bindTools');
  const input = { model, systemPrompt: 'Classify requests.', messages: [new HumanMessage('A request')], tools: [] };
  await expect(runtime.runAgent({ ...input, signal: AbortSignal.abort() })).rejects.toHaveProperty('name', 'AbortError');
  vi.stubEnv('LANGSMITH_TRACING', 'true');
  await expect(runtime.runAgent(input)).rejects.toHaveProperty('code', 'TRACING_NOT_SUPPORTED');
  expect(bind).not.toHaveBeenCalled();
});

it('limits the number of tool calls executing in parallel within a run', async () => {
  let active = 0;
  let peak = 0;
  const query = tool(async () => {
    peak = Math.max(peak, ++active);
    try { await new Promise(resolve => setTimeout(resolve, 20)); return 'Found'; }
    finally { active--; }
  }, { name: 'lookup', description: 'Look up one item', schema: z.object({}) });
  const model = fakeModel().respondWithTools(Array.from({ length: 8 }, () => ({ name: 'lookup', args: {} }))).respond(new AIMessage('Done.'));
  await expect(runtime.runAgent({ model, systemPrompt: 'Look up items.', messages: [new HumanMessage('Find all items')], tools: [query] })).resolves.toBe('Done.');
  expect(peak).toBeGreaterThan(0);
  expect(peak).toBeLessThanOrEqual(2);
});

it('returns the terminal output of a direct-result tool rather than preliminary model text', async () => {
  const lookup = tool(() => 'urgent', { name: 'lookup', description: 'Return the priority', schema: z.object({}), returnDirect: true });
  const model = fakeModel().respond(new AIMessage({ content: 'Checking…', tool_calls: [{ name: 'lookup', args: {}, id: 'lookup-1' }] }));
  await expect(runtime.runAgent({ model, systemPrompt: 'Classify requests.', messages: [new HumanMessage('Check priority')], tools: [lookup] })).resolves.toBe('urgent');
});
