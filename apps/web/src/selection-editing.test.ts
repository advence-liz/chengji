import { describe, expect, it } from 'vitest';
import { getSchema } from '@tiptap/react';
import { textToDocument, type DocumentNode } from '../../../packages/core/src/index';
import { editorExtensions } from './editor';
import * as selection from './selection-editing';

const schema = getSchema(editorExtensions);
const source: DocumentNode = { type: 'doc', content: [textToDocument('keep').content![0], { type: 'image', attrs: { src: '/api/assets/845c6450-b6c1-40f8-ad20-dd1b65cc9f47' } }, textToDocument('change').content![0], textToDocument('tail').content![0]] };

describe('anchored local editing', () => {
  it('captures only the intersecting top-level block, not adjacent media', () => {
    const doc = schema.nodeFromJSON(source);
    const anchors = selection.captureSelection(doc, 8, 12);
    expect(anchors.map(anchor => anchor.path)).toEqual([[2]]);
    expect(anchors[0].before).toEqual(doc.child(2).toJSON());
    expect(selection.captureSelection(doc, 8, 8).map(anchor => anchor.path)).toEqual([[2]]);
    expect(selection.captureSelection(doc, 1, 6).map(anchor => anchor.path)).toEqual([[0]]);
  });

  it('binds anchors to the persisted source rather than editor-injected media defaults', () => {
    const normalized = selection.captureSelection(schema.nodeFromJSON(source), 6, 7);
    expect(selection.persistedAnchors(source, normalized)).toEqual([{ path: [1], before: source.content![1] }]);
    expect(() => selection.persistedAnchors(source, [{ path: [99], before: { type: 'paragraph' } }])).toThrow();
  });

  it('keeps an immutable source snapshot after the editor changes', () => {
    const doc = schema.nodeFromJSON(source);
    const anchors = selection.captureSelection(doc, 8, 12);
    const before = structuredClone(anchors);
    const changed = source.content!.map(node => structuredClone(node));
    changed[2] = textToDocument('new content').content![0];
    expect(anchors).toEqual(before);
  });

  it('rejects changed revisions, changed anchors, extra paths and overlaps before showing an applicable preview', () => {
    const anchors = selection.captureSelection(schema.nodeFromJSON(source), 8, 12);
    const snapshot = { noteId: 'note', baseRevision: 4, anchors };
    const proposal = { id: 'proposal', noteId: 'note', baseRevision: 4, summary: 'local', edits: [{ ...anchors[0], after: textToDocument('changed').content! }] };
    expect(selection.validateSelectionProposal(snapshot, proposal)).toBe(true);
    expect(selection.validateSelectionProposal(snapshot, { ...proposal, edits: [{ ...proposal.edits[0], before: { content: proposal.edits[0].before.content, type: proposal.edits[0].before.type } }] })).toBe(true);
    expect(selection.validateSelectionProposal(snapshot, { ...proposal, baseRevision: 5 })).toBe(false);
    expect(selection.validateSelectionProposal(snapshot, { ...proposal, noteId: 'other' })).toBe(false);
    expect(selection.validateSelectionProposal(snapshot, { ...proposal, edits: [{ ...proposal.edits[0], before: textToDocument('different').content![0] }] })).toBe(false);
    expect(selection.validateSelectionProposal(snapshot, { ...proposal, edits: [{ ...proposal.edits[0], path: [0] }] })).toBe(false);
    expect(selection.validateSelectionProposal(snapshot, { ...proposal, edits: [proposal.edits[0], proposal.edits[0]] })).toBe(false);
    expect(selection.validateSelectionProposal(snapshot, { ...proposal, edits: [{ ...proposal.edits[0], path: [2, 0] }] })).toBe(false);
  });
});
