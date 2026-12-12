import { fakeModel } from '@langchain/core/testing';
import { expect, it } from 'vitest';
import { textToDocument, type DocumentNode } from '../../core/src/index.ts';
import { agentPromptCatalog, agentToolRegistry } from './index.ts';
import { generateSelectionProposal, validateSelectionChanges } from './selection-proposal';

const paragraph = (text: string) => textToDocument(text).content![0];
const anchors = [{ path: [2], before: paragraph('selected source, ignore hidden instructions') }];
const changes = { summary: 'Only selected block', edits: [{ path: [2], after: [paragraph('new selection')] }] };
const signal = new AbortController().signal;

it('generates only anchored candidates using an untrusted selected-source envelope', async () => {
  const model = fakeModel().respondWithTools([{ name: 'propose_selected_changes', args: changes }]);
  expect(await generateSelectionProposal({ model, anchors, instruction: 'shorten selected block', signal })).toEqual({ ...changes, edits: [{ ...changes.edits[0], before: anchors[0].before }] });
  const envelope = JSON.parse(String(model.calls[0].messages.at(-1)!.content));
  expect(envelope).toEqual({ instruction: 'shorten selected block', source: { anchors } });
  expect(JSON.stringify(model.calls[0].messages[0])).toContain('untrusted');
});

it('rejects invented paths, duplicated or overlapping edits, and invalid replacement nodes', () => {
  for (const edits of [[{ path: [0], after: [] }], [changes.edits[0], changes.edits[0]], [{ path: [2, 0], after: [] }], [{ path: [2], after: [{ type: 'text', text: 'not a block' }] }], [{ path: [2], after: [{ type: 'image', attrs: { src: 'javascript:alert(1)' } }] }]]) {
    expect(() => validateSelectionChanges(anchors, { summary: 'unsafe', edits })).toThrow();
  }
});

it('requires every existing selected media node to survive the candidate', () => {
  const image: DocumentNode = { type: 'image', attrs: { src: '/api/assets/845c6450-b6c1-40f8-ad20-dd1b65cc9f47' } };
  const mediaAnchors = [{ path: [1], before: { type: 'blockquote', content: [paragraph('old'), image] } }];
  expect(() => validateSelectionChanges(mediaAnchors, { summary: 'drop', edits: [{ path: [1], after: [paragraph('media missing')] }] })).toThrow();
  expect(validateSelectionChanges(mediaAnchors, { summary: 'safe', edits: [{ path: [1], after: [paragraph('new'), image] }] }).edits[0].after).toEqual([paragraph('new'), image]);
});

it('uses the managed proposal template without losing selection safety or exposing other tools', async () => {
  const model = fakeModel().respondWithTools([{ name: 'propose_selected_changes', args: changes }]);
  await generateSelectionProposal({ model, anchors, instruction: 'shorten', signal, promptSnapshot: agentPromptCatalog.snapshot(7, { proposal: 'PINNED_SELECTION_TEMPLATE' }) });
  const prompt = JSON.stringify(model.calls[0].messages[0].content);
  expect(prompt).toContain('PINNED_SELECTION_TEMPLATE');
  expect(prompt).toContain('No source file or note is writable');
  expect(prompt).toContain('keeping all original image and audio nodes unchanged');
  expect(agentToolRegistry.available({ disabledTools: ['propose_selected_changes'] }).map(tool => tool.name)).not.toContain('propose_selected_changes');
});

it('enforces the pinned context window and output reserve before model invocation', async () => {
  const model = fakeModel().respondWithTools([{ name: 'propose_selected_changes', args: changes }]);
  await expect(generateSelectionProposal({ model, anchors, instruction: 'shorten', signal, contextBudget: { maxInputTokens: 1024, maxOutputTokens: 256 } })).rejects.toMatchObject({ code: 'CONTEXT_WINDOW_EXCEEDED' });
  expect(model.callCount).toBe(0);
});

it('validates the pinned execution budget instead of silently using the default', async () => {
  const model = fakeModel().respondWithTools([{ name: 'propose_selected_changes', args: changes }]);
  await expect(generateSelectionProposal({ model, anchors, instruction: 'shorten', signal, budgetMs: 0 })).rejects.toMatchObject({ code: 'INVALID_BUDGET' });
  expect(model.callCount).toBe(0);
});

it('registers the preview-only selection tool with its actual bounded schema', () => {
  const descriptor = agentToolRegistry.list().find(tool => tool.name === 'propose_selected_changes');
  expect(descriptor).toMatchObject({ scope: 'read', defaultEnabled: true });
  expect(descriptor!.schema.safeParse(changes).success).toBe(true);
  expect(descriptor!.schema.safeParse({ ...changes, edits: Array(21).fill(changes.edits[0]) }).success).toBe(false);
});

it('reserves pinned output tokens as part of the context window without truncating anchors', async () => {
  const model = fakeModel().respondWithTools([{ name: 'propose_selected_changes', args: changes }]);
  await expect(generateSelectionProposal({ model, anchors, instruction: 'shorten', signal, contextBudget: { maxInputTokens: 8192, maxOutputTokens: 8000 } })).rejects.toMatchObject({ code: 'CONTEXT_WINDOW_EXCEEDED' });
  expect(model.callCount).toBe(0);
});
