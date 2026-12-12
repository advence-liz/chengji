import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { PoolClient } from 'pg';
import { documentSchema, DomainError, type DocumentNode } from '../../../packages/core/src/index.ts';
import type { WorkspaceOperation } from '../../../packages/agent/src/workspace-tools.ts';
import { replaceLibraryText } from './library.ts';
import { mapNote, type NotesStore } from './store.ts';

type Mutation = Exclude<WorkspaceOperation, { kind: 'list_notes' | 'read_note' | 'list_folders' | 'list_files' | 'read_file' | 'read_note_structure' | 'semantic_search' | 'verify_schedule' }>;
async function ownedFolder(client: PoolClient, userId: string, id?: string | null) {
  if (id && !(await client.query('SELECT id FROM folders WHERE id=$1 AND user_id=$2 FOR SHARE', [id, userId])).rowCount) throw new DomainError('NOT_FOUND', '文件夹不存在', 404);
}
function mediaNodes(nodes: DocumentNode[]): DocumentNode[] {
  return nodes.flatMap(node => node.type === 'image' || node.type === 'audio' ? [node] : mediaNodes(node.content ?? []));
}
export function selectedDocument(document: DocumentNode, edits: { path: number[]; before: DocumentNode; after: DocumentNode[] }[]): DocumentNode {
  if (!edits.length || edits.length > 20) throw new DomainError('SELECTION_CONFLICT', '请选择有效且不重叠的内容块', 409);
  const ordered = [...edits].sort((left, right) => {
    for (let index = 0; index < Math.min(left.path.length, right.path.length); index++) if (left.path[index] !== right.path[index]) return right.path[index]! - left.path[index]!;
    return right.path.length - left.path.length;
  });
  for (let index = 0; index < ordered.length; index++) {
    const edit = ordered[index]!;
    if (!edit.path.length || edit.path.length > 16 || edit.path.some(value => !Number.isSafeInteger(value) || value < 0) || ordered.some((other, otherIndex) => otherIndex !== index && edit.path.every((value, part) => other.path[part] === value))) throw new DomainError('SELECTION_CONFLICT', '选择范围无效或重叠，请重新选择', 409);
    let node: DocumentNode | undefined = document;
    for (const part of edit.path) node = node?.content?.[part];
    if (!isDeepStrictEqual(node, edit.before)) throw new DomainError('SELECTION_CONFLICT', '选中内容已经变化，请重新读取后生成候选稿', 409);
    const remaining = mediaNodes(edit.after);
    for (const media of mediaNodes([edit.before])) {
      const index = remaining.findIndex(candidate => isDeepStrictEqual(candidate, media));
      if (index === -1) throw new DomainError('SELECTION_MEDIA_CONFLICT', '局部改写必须保留选区内的图片和音频', 409);
      remaining.splice(index, 1);
    }
  }
  const result = structuredClone(document);
  for (const edit of ordered) {
    let parent = result;
    for (const part of edit.path.slice(0, -1)) parent = parent.content![part]!;
    parent.content!.splice(edit.path.at(-1)!, 1, ...structuredClone(edit.after));
  }
  return documentSchema.parse(result);
}

export async function applyWorkspaceMutation(client: PoolClient, notes: NotesStore, userId: string, operation: Mutation, signal: AbortSignal, dataDir?: string, onCreated?: (path: string) => void): Promise<unknown> {
  signal.throwIfAborted();
  if (operation.kind === 'batch_notes') {
    if (!operation.items.length || operation.items.length > 20 || new Set(operation.items.map(item => item.id)).size !== operation.items.length) throw new DomainError('INVALID_BATCH', '批量操作必须是最多二十份不同笔记');
    await client.query('SELECT id FROM notes WHERE user_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE', [userId, operation.items.map(item => item.id)]);
    const items = [];
    for (const item of operation.items) items.push(await applyWorkspaceMutation(client, notes, userId, item, signal, dataDir, onCreated));
    return { outcome: 'succeeded', items, atomic: true };
  }
  if (operation.kind === 'create_folder') {
    await ownedFolder(client, userId, operation.parentId);
    const row = await client.query('INSERT INTO folders(id,user_id,name,parent_id) VALUES($1,$2,$3,$4) RETURNING id,name,parent_id AS "parentId"', [randomUUID(), userId, operation.name, operation.parentId ?? null]);
    return { folder: row.rows[0], outcome: 'succeeded' };
  }
  if (operation.kind === 'edit_file') {
    if (!dataDir) throw new DomainError('FILE_STORAGE_UNAVAILABLE', '本次运行未配置资料存储，原件未修改', 503);
    const saved = await replaceLibraryText(client, dataDir, userId, operation.id, { baseRevision: operation.baseRevision, text: operation.text }, { signal, onCreated });
    return { source: { kind: 'file', id: saved.id, title: saved.name, revision: saved.revision }, outcome: 'succeeded' };
  }
  if (operation.kind === 'rename_file' || operation.kind === 'move_file' || operation.kind === 'trash_file') {
    const row = await client.query('SELECT * FROM library_files WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE', [operation.id, userId]);
    if (!row.rowCount) throw new DomainError('NOT_FOUND', '资料不存在', 404);
    const current = row.rows[0];
    if (Number(current.revision) !== operation.baseRevision) throw new DomainError('REVISION_CONFLICT', '资料已有新内容，请重新读取后整理', 409);
    if (operation.kind === 'move_file') await ownedFolder(client, userId, operation.folderId);
    const saved = (await client.query(`UPDATE library_files SET name=$2,folder_id=$3,deleted_at=${operation.kind === 'trash_file' ? 'now()' : 'NULL'},revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *`, [operation.id, operation.kind === 'rename_file' ? operation.name : current.name, operation.kind === 'move_file' ? operation.folderId : current.folder_id])).rows[0];
    return { source: { kind: 'file', id: saved.id, title: saved.name, revision: Number(saved.revision) }, folderId: saved.folder_id, deletedAt: saved.deleted_at, outcome: 'succeeded' };
  }
  let note;
  if (operation.kind === 'create_note') {
    await ownedFolder(client, userId, operation.folderId);
    await notes.validateDocument(client, userId, operation.document);
    note = mapNote((await client.query('INSERT INTO notes(id,user_id,title,document,folder_id) VALUES($1,$2,$3,$4,$5) RETURNING *', [randomUUID(), userId, operation.title, JSON.stringify(operation.document), operation.folderId ?? null])).rows[0]);
  } else {
    const row = await client.query('SELECT * FROM notes WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE', [operation.id, userId]);
    if (!row.rowCount) throw new DomainError('NOT_FOUND', '笔记不存在', 404);
    const current = mapNote(row.rows[0]);
    if (current.revision !== operation.baseRevision) throw new DomainError('REVISION_CONFLICT', '笔记已有新内容，请重新读取后再整理', 409);
    if (operation.kind === 'move_note') await ownedFolder(client, userId, operation.folderId);
    const document = operation.kind === 'edit_note' ? selectedDocument(current.document, operation.edits) : current.document;
    if (operation.kind === 'edit_note') await notes.validateDocument(client, userId, document);
    note = mapNote((await client.query(`UPDATE notes SET title=$2,folder_id=$3,document=$4,deleted_at=${operation.kind === 'trash_note' ? 'now()' : 'NULL'},revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *`, [current.id, operation.kind === 'rename_note' ? operation.title : current.title, operation.kind === 'move_note' ? operation.folderId : current.folderId, JSON.stringify(document)])).rows[0]);
  }
  await client.query('INSERT INTO note_versions(note_id,revision,title,document) VALUES($1,$2,$3,$4)', [note.id, note.revision, note.title, JSON.stringify(note.document)]);
  return { source: { kind: 'note', id: note.id, title: note.title, revision: note.revision }, folderId: note.folderId, deletedAt: note.deletedAt, outcome: 'succeeded' };
}
