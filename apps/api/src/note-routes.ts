import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { DomainError } from '../../../packages/core/src/index.ts';
import { mapNote, type NotesStore } from './store.ts';

const id = z.string().uuid();
const revisionInput = z.object({ baseRevision: z.number().int().positive() }).strict();
type NoteRouteServices = { pool: Pool; store: NotesStore; requireUser(request: FastifyRequest): Promise<string> };

export const noteRoutes: FastifyPluginAsync<NoteRouteServices> = async (app, { pool, store, requireUser }) => {
  app.get('/api/notes', async (request) => {
    const userId = await requireUser(request);
    const query = z.object({
      trash: z.enum(['0', '1']).optional(), q: z.string().trim().max(200).optional(),
      folderId: z.union([id, z.literal('root')]).optional(), starred: z.enum(['0', '1']).optional(),
      updatedAfter: z.string().datetime({ offset: true }).optional(), updatedBefore: z.string().datetime({ offset: true }).optional(),
      sort: z.enum(['updated', 'title']).default('updated'), offset: z.coerce.number().int().min(0).max(1_000_000).default(0), limit: z.coerce.number().int().min(1).max(500).default(500),
    }).strict().refine(value => !value.updatedAfter || !value.updatedBefore || new Date(value.updatedAfter) <= new Date(value.updatedBefore), 'Invalid update interval').parse(request.query);
    const result = await pool.query(`SELECT * FROM notes WHERE user_id=$1
      AND deleted_at IS ${query.trash === '1' ? 'NOT NULL' : 'NULL'}
      AND ($3::text IS NULL OR ($3='root' AND folder_id IS NULL) OR folder_id::text=$3)
      AND ($4::boolean IS NULL OR starred=$4)
      AND ($5::timestamptz IS NULL OR updated_at>=$5)
      AND ($6::timestamptz IS NULL OR updated_at<=$6)
      AND CASE WHEN $2='' OR strpos(lower(title),lower($2))>0 THEN true ELSE (
        WITH RECURSIVE nodes(node, path) AS (
          SELECT notes.document, ARRAY[]::bigint[]
          UNION ALL
          SELECT child.node,parent.path || child.position FROM nodes parent
          CROSS JOIN LATERAL jsonb_array_elements(parent.node->'content') WITH ORDINALITY AS child(node, position)
        )
        SELECT strpos(lower(string_agg(CASE node->>'type' WHEN 'text' THEN node->>'text' ELSE chr(10) END,'' ORDER BY path)),lower($2))>0
        FROM nodes WHERE node->>'type' IN ('text','hardBreak','paragraph','heading','listItem','blockquote','codeBlock')
      ) END
      ORDER BY ${query.sort === 'title' ? 'lower(title) ASC,updated_at DESC' : 'updated_at DESC'},id DESC LIMIT $7 OFFSET $8`,
    [userId, query.q ?? '', query.folderId ?? null, query.starred === undefined ? null : query.starred === '1', query.updatedAfter ?? null, query.updatedBefore ?? null, query.limit, query.offset]);
    return result.rows.map(mapNote);
  });
  app.post('/api/notes', async (request, reply) => reply.code(201).send(await store.create(await requireUser(request), request.body)));
  app.get('/api/notes/lookup', async request => {
    const userId = await requireUser(request);
    const { q = '' } = z.object({ q: z.string().trim().max(160).optional() }).strict().parse(request.query);
    const result = await pool.query<{ id: string; title: string; updated_at: Date }>(`SELECT id,title,updated_at FROM notes
      WHERE user_id=$1 AND deleted_at IS NULL
      AND CASE WHEN $2='' OR strpos(lower(title),lower($2))>0 THEN true ELSE (
        WITH RECURSIVE nodes(node, path) AS (
          SELECT notes.document, ARRAY[]::bigint[]
          UNION ALL
          SELECT child.node,parent.path || child.position FROM nodes parent
          CROSS JOIN LATERAL jsonb_array_elements(parent.node->'content') WITH ORDINALITY AS child(node, position)
        )
        SELECT strpos(lower(string_agg(CASE node->>'type' WHEN 'text' THEN node->>'text' ELSE chr(10) END,'' ORDER BY path)),lower($2))>0
        FROM nodes WHERE node->>'type' IN ('text','hardBreak','paragraph','heading','listItem','blockquote','codeBlock')
      ) END
      ORDER BY CASE WHEN $2='' THEN 0 WHEN lower(title)=lower($2) THEN 0
        WHEN strpos(lower(title),lower($2))=1 THEN 1 WHEN strpos(lower(title),lower($2))>0 THEN 2 ELSE 3 END,
        updated_at DESC,id DESC LIMIT 20`, [userId, q]);
    return result.rows.map(({ id, title, updated_at }) => ({ id, title, updatedAt: new Date(updated_at).toISOString() }));
  });
  app.get('/api/notes/:id', async (request) => {
    const userId = await requireUser(request);
    const noteId = id.parse((request.params as { id: string }).id);
    const query = z.object({ trash: z.enum(['0', '1']).optional() }).parse(request.query);
    if (query.trash !== '1') return store.getNote(userId, noteId);
    const result = await pool.query('SELECT * FROM notes WHERE id=$1 AND user_id=$2 AND deleted_at IS NOT NULL', [noteId, userId]);
    if (!result.rowCount) throw new DomainError('NOT_FOUND', '笔记不存在', 404);
    return mapNote(result.rows[0]);
  });
  app.patch('/api/notes/:id', async (request) => store.update(await requireUser(request), id.parse((request.params as { id: string }).id), request.body));
  app.delete('/api/notes/:id', async (request) => store.setTrash(await requireUser(request), id.parse((request.params as { id: string }).id), true));
  app.post('/api/notes/:id/restore', async (request) => store.setTrash(await requireUser(request), id.parse((request.params as { id: string }).id), false));
  app.get('/api/notes/:id/versions', async (request) => {
    const noteId = id.parse((request.params as { id: string }).id);
    await store.getNote(await requireUser(request), noteId);
    const result = await pool.query('SELECT revision,title,document,created_at FROM note_versions WHERE note_id=$1 ORDER BY revision DESC LIMIT 200', [noteId]);
    return result.rows.map((row) => ({ revision: Number(row.revision), title: row.title as string, document: row.document, createdAt: (row.created_at as Date).toISOString() }));
  });
  app.post('/api/notes/:id/versions/:revision/restore', async (request) => {
    const params = z.object({ id, revision: z.coerce.number().int().positive() }).parse(request.params);
    return store.restoreVersion(await requireUser(request), params.id, params.revision, revisionInput.parse(request.body).baseRevision);
  });
  app.post('/api/notes/:id/proposals', async (request, reply) => reply.code(201).send(await store.createProposal(await requireUser(request), id.parse((request.params as { id: string }).id), request.body)));
  app.get('/api/notes/:id/proposals', async (request) => {
    const noteId = id.parse((request.params as { id: string }).id);
    const userId = await requireUser(request);
    await store.getNote(userId, noteId);
    const result = await pool.query("SELECT id,note_id,base_revision,title,document,summary,status,created_at FROM proposals WHERE user_id=$1 AND note_id=$2 AND status='pending' AND expires_at>now() ORDER BY created_at DESC LIMIT 50", [userId, noteId]);
    return result.rows.map((row) => ({ id: row.id, noteId: row.note_id, baseRevision: row.base_revision, title: row.title, document: row.document, summary: row.summary, status: row.status, createdAt: (row.created_at as Date).toISOString() }));
  });
  app.post('/api/proposals/:id/accept', async (request) => store.acceptProposal(await requireUser(request), id.parse((request.params as { id: string }).id), revisionInput.parse(request.body).baseRevision));
  app.post('/api/proposals/:id/reject', async (request) => store.rejectProposal(await requireUser(request), id.parse((request.params as { id: string }).id)));
};
