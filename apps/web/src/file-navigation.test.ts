import { describe, expect, it } from 'vitest';
import type { Folder, Note } from '../../../packages/core/src/index';
import { folderPath, folderTree, folderMoveTargets, noteMatchesView, noteListParams, mergeNotePage } from './file-navigation';

const folders: Folder[] = [
  { id: 'child', name: '京都', parentId: 'root' },
  { id: 'other', name: '工作', parentId: null },
  { id: 'root', name: '旅行', parentId: null },
  { id: 'grandchild', name: '行程', parentId: 'child' },
];
const note = { id: 'n', title: '京都计划', document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '岚山游览' }] }] }, folderId: 'child', starred: true, deletedAt: null, revision: 1, createdAt: '', updatedAt: '2026-12-11T10:00:00Z' } satisfies Note;

describe('file navigation', () => {
  it('builds ancestor breadcrumbs and a nested tree even when parents arrive later', () => {
    expect(folderPath(folders, 'grandchild').map(folder => folder.name)).toEqual(['旅行', '京都', '行程']);
    expect(folderTree(folders).map(({ folder, depth }) => [folder.id, depth])).toEqual([['other', 0], ['root', 0], ['child', 1], ['grandchild', 2]]);
  });
  it('terminates on corrupt cycles and keeps every folder reachable once', () => {
    const cyclic = [{ id: 'a', name: 'A', parentId: 'b' }, { id: 'b', name: 'B', parentId: 'a' }, { id: 'orphan', name: '孤立', parentId: 'missing' }];
    expect(new Set(folderTree(cyclic).map(entry => entry.folder.id))).toEqual(new Set(['a', 'b', 'orphan']));
    expect(folderTree(cyclic)).toHaveLength(3);
    expect(folderPath(cyclic, 'a')).toHaveLength(2);
  });
  it('excludes a folder and every descendant from its move destinations', () => {
    expect(folderMoveTargets(folders, 'root').map(entry => entry.folder.id)).toEqual(['other']);
  });
  it('sends filtering and pagination to the server instead of filtering a fixed first page', () => {
    expect(Object.fromEntries(noteListParams('folder:child', '京都', 'title', 50))).toEqual({ folderId: 'child', q: '京都', sort: 'title', offset: '50', limit: '50' });
    expect(noteListParams('starred', '', 'updated', 0).get('starred')).toBe('1');
    expect(noteListParams('trash', '', 'updated', 0).get('trash')).toBe('1');
  });
  it('does not leak updated notes into a different filter and searches rendered content', () => {
    expect(noteMatchesView(note, 'folder:other', '')).toBe(false);
    expect(noteMatchesView(note, 'starred', '岚山')).toBe(true);
    expect(noteMatchesView(note, 'all', 'paragraph')).toBe(false);
    expect(noteMatchesView({ ...note, deletedAt: '2026-12-11' }, 'all', '')).toBe(false);
  });
  it('merges pages without duplicates or regressing newer revisions', () => {
    expect(mergeNotePage([{ ...note, revision: 3 }], [{ ...note, revision: 2 }])).toEqual([{ ...note, revision: 3 }]);
    expect(mergeNotePage([note], [{ ...note, id: 'next' }]).map(entry => entry.id)).toEqual(['n', 'next']);
  });
});
