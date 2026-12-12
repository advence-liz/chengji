import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { textToDocument } from '../../../packages/core/src/index.ts';
import type { WorkspaceOperation } from '../../../packages/agent/src/workspace-tools.ts';
import { migrateNotes, NotesStore } from './store.ts';
import { migrateLibrary } from './library.ts';
import { migrateWorkspace, workspaceCapability } from './workspace-service.ts';
import { selectedDocument } from './workspace-mutations.ts';

let database: PGlite;
let pool: Pool;
let directory: string;
const owner = 'workspace-editing-owner';
const signal = new AbortController().signal;
const paragraph = (text: string) => textToDocument(text).content![0]!;
const execute = (capability: ReturnType<typeof workspaceCapability>, value: unknown, toolCallId?: string) => capability.execute(value as WorkspaceOperation, signal, toolCallId ? { toolCallId } : undefined) as Promise<Record<string, unknown>>;
async function create(text: string) {
  const id = randomUUID();
  await pool.query('INSERT INTO notes(id,user_id,title,document) VALUES($1,$2,$3,$4)', [id, owner, text, JSON.stringify(textToDocument(text))]);
  return id;
}
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-workspace-editing-'));
  database = new PGlite(); await database.waitReady;
  pool = new Pool({ ...createPgConfig(database), max: 1, idleTimeoutMillis: 0 });
  await migrateNotes(pool); await migrateLibrary(pool); await migrateWorkspace(pool);
}, 60_000);
afterAll(async () => { await pool?.end(); await database?.close(); if (directory) await rm(directory, { recursive: true, force: true }); });

it('dispatches semantic retrieval through the shared owned service without write authorization', async () => {
  const result = { mode: 'semantic' as const, model: 'offline-model', items: [], index: { state: 'partial' as const, indexedSources: 0, pendingSources: 1, limited: true, candidateTruncated: false, candidateLimit: 10000, eligibleSources: 1, unavailableFiles: 0, coverage: 'Only eligible sources are indexed.' } };
  const search = vi.fn(async () => result);
  const capability = workspaceCapability(pool, owner, randomUUID(), false, directory, undefined, search);
  expect(await execute(capability, { kind: 'semantic_search', query: '便宜的出行方案', sourceKind: 'file', folderId: null, limit: 5 })).toEqual(result);
  expect(search).toHaveBeenCalledExactlyOnceWith(owner, { q: '便宜的出行方案', kind: 'file', folderId: null, limit: 5 }, signal);
});

it('replays by stable tool call identity after a checkpoint skips an already completed tool', async () => {
  const request = randomUUID();
  const original = workspaceCapability(pool, owner, request, true);
  const first = { kind: 'create_note', title: 'checkpoint first', document: textToDocument('first') };
  const second = { kind: 'create_note', title: 'checkpoint second', document: textToDocument('second') };
  await execute(original, first, 'call-first');
  const saved = await execute(original, second, 'call-second');
  const resumed = workspaceCapability(pool, owner, request, true);
  expect(await execute(resumed, second, 'call-second')).toEqual(saved);
  expect((await pool.query('SELECT id FROM notes WHERE user_id=$1 AND title LIKE $2', [owner, 'checkpoint %'])).rowCount).toBe(2);
  await expect(execute(resumed, { ...second, title: 'changed after approval' }, 'call-second')).rejects.toMatchObject({ code: 'WORKSPACE_REPLAY_CONFLICT' });
});

it('reads structural anchors then replaces only the exact selected block with revision protection', async () => {
  const id = await create('original selected');
  const document = { type: 'doc', content: [paragraph('preserve before'), paragraph('original selected'), paragraph('preserve after')] };
  await pool.query('UPDATE notes SET document=$2 WHERE id=$1', [id, JSON.stringify(document)]);
  const capability = workspaceCapability(pool, owner, randomUUID(), true);
  const structure = await execute(capability, { kind: 'read_note_structure', id, path: [], offset: 1, limit: 1 });
  expect(structure).toMatchObject({ blocks: [{ path: [1], node: paragraph('original selected') }], nextOffset: 2 });
  await execute(capability, { kind: 'edit_note', id, baseRevision: 1, edits: [{ path: [1], before: paragraph('original selected'), after: [paragraph('new selected')] }] }, 'edit-selected');
  const note = await new NotesStore(pool).getNote(owner, id);
  expect(note.document.content).toEqual([paragraph('preserve before'), paragraph('new selected'), paragraph('preserve after')]);
  expect(note.revision).toBe(2);
  expect((await pool.query('SELECT revision FROM note_versions WHERE note_id=$1', [id])).rows).toEqual([{ revision: 2 }]);
  await expect(execute(workspaceCapability(pool, owner, randomUUID(), true), { kind: 'edit_note', id, baseRevision: 1, edits: [{ path: [1], before: paragraph('original selected'), after: [] }] })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
  await expect(execute(workspaceCapability(pool, owner, randomUUID(), true), { kind: 'edit_note', id, baseRevision: 2, edits: [{ path: [1], before: paragraph('wrong anchor'), after: [] }] })).rejects.toMatchObject({ code: 'SELECTION_CONFLICT' });
});

it('rejects overlapping anchors and forbidden media without changing any block', async () => {
  const id = await create('anchor root');
  const original = (await new NotesStore(pool).getNote(owner, id)).document;
  const edit = { kind: 'edit_note', id, baseRevision: 1, edits: [{ path: [0], before: original.content![0], after: [paragraph('replace')] }, { path: [0, 0], before: original.content![0]!.content![0], after: [] }] };
  await expect(execute(workspaceCapability(pool, owner, randomUUID(), true), edit)).rejects.toMatchObject({ code: 'SELECTION_CONFLICT' });
  const invalid = { type: 'image', attrs: { src: `/api/assets/${randomUUID()}` } };
  await expect(execute(workspaceCapability(pool, owner, randomUUID(), true), { ...edit, edits: [{ path: [0], before: original.content![0], after: [invalid] }] })).rejects.toThrow();
  expect((await new NotesStore(pool).getNote(owner, id)).document).toEqual(original);
});

it('preserves every nested media occurrence during selected-block replacement', () => {
  const image = { type: 'image', attrs: { src: `/api/assets/${randomUUID()}` } };
  const audio = { type: 'audio', attrs: { src: `/api/assets/${randomUUID()}` } };
  const before = { type: 'blockquote', content: [paragraph('old'), image, image, audio] };
  const document = { type: 'doc', content: [paragraph('outside'), before] };
  for (const content of [[paragraph('new')], [paragraph('new'), image, audio], [paragraph('new'), image, image, { ...audio, attrs: { src: image.attrs.src } }]]) {
    expect(() => selectedDocument(document, [{ path: [1], before, after: [{ type: 'blockquote', content }] }])).toThrow(expect.objectContaining({ code: 'SELECTION_MEDIA_CONFLICT' }));
  }
  const after = { type: 'blockquote', content: [paragraph('new'), image, image, audio] };
  expect(selectedDocument(document, [{ path: [1], before, after: [after] }])).toEqual({ type: 'doc', content: [paragraph('outside'), after] });
  expect(document.content[1]).toEqual(before);
});

it('applies bounded multi-note organization atomically and returns per-object sources', async () => {
  const first = await create('batch first'); const second = await create('batch second');
  const capability = workspaceCapability(pool, owner, randomUUID(), true);
  await expect(execute(capability, { kind: 'batch_notes', items: [{ kind: 'rename_note', id: first, baseRevision: 1, title: 'must rollback' }, { kind: 'trash_note', id: second, baseRevision: 99 }] })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
  expect((await new NotesStore(pool).getNote(owner, first)).title).toBe('batch first');
  const result = await execute(workspaceCapability(pool, owner, randomUUID(), true), { kind: 'batch_notes', items: [{ kind: 'rename_note', id: first, baseRevision: 1, title: 'batch renamed' }, { kind: 'trash_note', id: second, baseRevision: 1 }] });
  expect(result).toMatchObject({ outcome: 'succeeded', items: [{ source: { id: first } }, { source: { id: second } }] });
});

it('reads editable original markup explicitly instead of mistaking extracted text for the original', async () => {
  const id = randomUUID(); const key = randomUUID(); const raw = '<h1>原始标题</h1><p>正文</p>';
  await mkdir(join(directory, 'library'), { recursive: true });
  await writeFile(join(directory, 'library', key), raw);
  await pool.query("INSERT INTO library_files(id,user_id,name,mime,size,object_key,text,extraction) VALUES($1,$2,'page.html','text/html',$3,$4,'原始标题 正文','ready')", [id, owner, Buffer.byteLength(raw), key]);
  const capability = workspaceCapability(pool, owner, randomUUID(), false, directory);
  expect(await execute(capability, { kind: 'read_file', id, offset: 0, limit: 12000, representation: 'source' })).toMatchObject({ text: raw, representation: 'source', source: { id, revision: 1 } });
  expect(await execute(capability, { kind: 'read_file', id, offset: 0, limit: 12000 })).toMatchObject({ text: '原始标题 正文' });
});

it('writes text artifacts through the same immutable version and receipt transaction', async () => {
  const id = randomUUID();
  const key = randomUUID();
  await mkdir(join(directory, 'library'), { recursive: true });
  await writeFile(join(directory, 'library', key), 'old');
  const previousFiles = await readdir(join(directory, 'library'));
  await pool.query("INSERT INTO library_files(id,user_id,name,mime,size,object_key,text,extraction) VALUES($1,$2,'report.md','text/markdown',3,$3,'old','ready')", [id, owner, key]);
  const capability = workspaceCapability(pool, owner, randomUUID(), true, directory);
  const result = await execute(capability, { kind: 'edit_file', id, baseRevision: 1, text: 'new artifact' }, 'artifact-edit');
  expect(result).toMatchObject({ outcome: 'succeeded', source: { kind: 'file', id, revision: 2 } });
  expect((await pool.query('SELECT text FROM library_files WHERE id=$1', [id])).rows[0].text).toBe('new artifact');
  expect((await pool.query('SELECT revision FROM library_file_versions WHERE file_id=$1 ORDER BY revision', [id])).rows).toEqual([{ revision: 1 }, { revision: 2 }]);
  expect(await readdir(join(directory, 'library'))).toHaveLength(previousFiles.length + 1);
  await expect(execute(workspaceCapability(pool, 'another-owner', randomUUID(), true, directory), { kind: 'edit_file', id, baseRevision: 2, text: 'stolen' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
});
