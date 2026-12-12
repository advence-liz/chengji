import { randomUUID } from 'node:crypto';
import { AIMessage } from '@langchain/core/messages';
import { expect, it } from 'vitest';
import { observeModel, type AgentDiagnostic, type RuntimeObservation } from './runtime-diagnostics.ts';

it('distinguishes worker model usage by program-controlled identity without recording context', async () => {
  const workerId = randomUUID();
  const events: AgentDiagnostic[] = [];
  const observation = { agentRole: 'worker', workerId, effectiveModel: 'test-model', onDiagnostic: async (event: AgentDiagnostic) => { events.push(event); } } as RuntimeObservation;
  await observeModel(observation, async () => new AIMessage({ content: 'PRIVATE_WORKER_RESULT', usage_metadata: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } }), ['read_note']);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ agentRole: 'worker', workerId, inputTokens: 7, outputTokens: 3, availableTools: ['read_note'] });
  expect(JSON.stringify(events)).not.toContain('PRIVATE_WORKER_RESULT');
});

it('ignores malformed diagnostic identities rather than leaking arbitrary strings', async () => {
  const events: AgentDiagnostic[] = [];
  await observeModel({ agentRole: 'PRIVATE_PROMPT', workerId: 'PRIVATE_SECRET', onDiagnostic: async (event: AgentDiagnostic) => { events.push(event); } } as unknown as RuntimeObservation, async () => new AIMessage('private'));
  expect(events[0]).not.toHaveProperty('agentRole');
  expect(events[0]).not.toHaveProperty('workerId');
});
