import { documentToText, type Folder, type Note } from '../../../packages/core/src/index';

export type NoteView = 'all' | 'starred' | 'trash' | `folder:${string}`;
export type FolderEntry = { folder: Folder; depth: number };

export function folderPath(folders: Folder[], id: string): Folder[] {
  const byId = new Map(folders.map(folder => [folder.id, folder]));
  const path: Folder[] = [];
  const seen = new Set<string>();
  let current = byId.get(id);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    path.unshift(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return path;
}

export function folderTree(folders: Folder[]): FolderEntry[] {
  const sorted = [...folders].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id));
  const ids = new Set(folders.map(folder => folder.id));
  const children = new Map<string | null, Folder[]>();
  for (const folder of sorted) {
    const parentId = folder.parentId && ids.has(folder.parentId) ? folder.parentId : null;
    children.set(parentId, [...(children.get(parentId) ?? []), folder]);
  }
  const result: FolderEntry[] = [];
  const seen = new Set<string>();
  const visit = (root: Folder, depth: number) => {
    const pending = [{ folder: root, depth }];
    while (pending.length) {
      const entry = pending.pop()!;
      if (seen.has(entry.folder.id)) continue;
      seen.add(entry.folder.id);
      result.push(entry);
      pending.push(...[...(children.get(entry.folder.id) ?? [])].reverse().map(folder => ({ folder, depth: entry.depth + 1 })));
    }
  };
  for (const folder of children.get(null) ?? []) visit(folder, 0);
  for (const folder of sorted) if (!seen.has(folder.id)) visit(folder, 0);
  return result;
}

export function folderMoveTargets(folders: Folder[], id: string): FolderEntry[] {
  return folderTree(folders).filter(entry => !folderPath(folders, entry.folder.id).some(folder => folder.id === id));
}

export function noteListParams(view: NoteView, query: string, sort: 'updated' | 'title', offset: number) {
  return new URLSearchParams({ ...(view.startsWith('folder:') ? { folderId: view.slice(7) } : {}), ...(view === 'starred' ? { starred: '1' } : {}), ...(view === 'trash' ? { trash: '1' } : {}), ...(query ? { q: query } : {}), sort, offset: String(offset), limit: '50' });
}

export function noteMatchesView(note: Note, view: NoteView, query: string) {
  if (view === 'trash' ? !note.deletedAt : Boolean(note.deletedAt)) return false;
  if (view === 'starred' && !note.starred) return false;
  if (view.startsWith('folder:') && note.folderId !== view.slice(7)) return false;
  const search = query.toLocaleLowerCase();
  return !search || note.title.toLocaleLowerCase().includes(search) || documentToText(note.document).toLocaleLowerCase().includes(search);
}

export function mergeNotePage(current: Note[], incoming: Note[]) {
  const merged = new Map(current.map(note => [note.id, note]));
  for (const note of incoming) if (!merged.has(note.id) || merged.get(note.id)!.revision <= note.revision) merged.set(note.id, note);
  return [...merged.values()];
}
