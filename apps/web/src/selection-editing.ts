import type { Editor } from '@tiptap/react';
import type { DocumentNode } from '../../../packages/core/src/index';

export type SelectionAnchor = { path: number[]; before: DocumentNode };
export type SelectionSnapshot = { noteId: string; baseRevision: number; anchors: SelectionAnchor[] };
export type SelectionProposal = { id: string; noteId: string; baseRevision: number; summary: string; edits: (SelectionAnchor & { after: DocumentNode[] })[] };

export function captureSelection(document: Editor['state']['doc'], from: number, to: number): SelectionAnchor[] {
  const anchors: SelectionAnchor[] = [];
  document.forEach((node, offset, index) => {
    if (from < offset + node.nodeSize && (from === to ? from >= offset : to > offset)) anchors.push({ path: [index], before: structuredClone(node.toJSON() as DocumentNode) });
  });
  return anchors;
}

export function persistedAnchors(document: DocumentNode, anchors: SelectionAnchor[]): SelectionAnchor[] {
  return anchors.map(anchor => {
    const before = document.content?.[anchor.path[0]];
    if (!before) throw new Error('所选内容尚未保存，请先输入内容再重新选择。');
    return { path: [...anchor.path], before: structuredClone(before) };
  });
}

function sameJSON(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object' || Array.isArray(left) !== Array.isArray(right)) return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(key => Object.hasOwn(b, key) && sameJSON(a[key], b[key]));
}

export function validateSelectionProposal(snapshot: SelectionSnapshot, proposal: SelectionProposal): boolean {
  if (snapshot.noteId !== proposal.noteId || snapshot.baseRevision !== proposal.baseRevision || !proposal.edits.length || proposal.edits.length > snapshot.anchors.length) return false;
  const seen = new Set<string>();
  for (const edit of proposal.edits) {
    const key = edit.path.join('.');
    if (seen.has(key)) return false;
    seen.add(key);
    const anchor = snapshot.anchors.find(anchor => anchor.path.join('.') === key);
    if (!anchor || !sameJSON(anchor.before, edit.before)) return false;
  }
  return true;
}
