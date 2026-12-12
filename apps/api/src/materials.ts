import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { Material, MaterialPage } from '../../../packages/core/src/materials.ts';

const querySchema = z.object({
  q: z.string().trim().max(200).default(''),
  folderId: z.union([z.string().uuid(), z.literal('root')]).optional(),
  trash: z.enum(['0', '1']).default('0'),
  kind: z.enum(['note', 'file', 'asset']).optional(),
  sort: z.enum(['updated', 'name', 'starred']).default('updated'),
  starred: z.enum(['0','1']).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  updatedFrom: z.iso.datetime().optional(),
  updatedTo: z.iso.datetime().optional(),
}).strict().refine(value => !value.updatedFrom || !value.updatedTo || Date.parse(value.updatedFrom) <= Date.parse(value.updatedTo), 'Invalid date range');
const iso = (value: unknown) => value === null ? null : new Date(String(value)).toISOString();

export function registerMaterialsRoutes(app: FastifyInstance, { pool, requireUser }: { pool: Pool; requireUser(request: FastifyRequest): Promise<string> }) {
  app.get('/api/materials', async request => {
    const userId = await requireUser(request);
    const input = querySchema.parse(request.query);
    const rows = await pool.query(`WITH RECURSIVE owned_notes AS (
      SELECT * FROM notes WHERE user_id=$1
    ), nodes(note_id,node,path) AS (
      SELECT id,document,ARRAY[]::bigint[] FROM owned_notes UNION ALL
      SELECT parent.note_id,child.node,parent.path || child.position FROM nodes parent
      CROSS JOIN LATERAL jsonb_array_elements(parent.node->'content') WITH ORDINALITY child(node,position)
    ), note_text AS (
      SELECT id AS note_id,ai_notes_document_text(document) AS text FROM owned_notes
    ), asset_links AS (
      SELECT DISTINCT assets.id AS asset_id,notes.id AS note_id,notes.title,notes.folder_id,notes.deleted_at
      FROM assets JOIN nodes ON nodes.node->>'type' IN ('image','audio') AND nodes.node->'attrs'->>'src'='/api/assets/' || assets.id::text
      JOIN owned_notes notes ON notes.id=nodes.note_id WHERE assets.user_id=$1
    ), asset_context AS (
      SELECT assets.*,
        CASE WHEN EXISTS(SELECT 1 FROM asset_links link WHERE link.asset_id=assets.id AND link.deleted_at IS NULL) THEN NULL
          ELSE (SELECT max(link.deleted_at) FROM asset_links link WHERE link.asset_id=assets.id) END AS deleted_at,
        COALESCE((SELECT jsonb_agg(location ORDER BY CASE WHEN $7::boolean AND location."folderId" IS NOT DISTINCT FROM $8::uuid THEN 0 ELSE 1 END,location.title,location.id) FROM (
          SELECT link.note_id AS id,link.title,link.folder_id AS "folderId",link.deleted_at AS "deletedAt" FROM asset_links link
          WHERE link.asset_id=assets.id AND (link.deleted_at IS NOT NULL)=$2
          ORDER BY CASE WHEN $7::boolean AND link.folder_id IS NOT DISTINCT FROM $8::uuid THEN 0 ELSE 1 END,link.title,link.note_id LIMIT 20
        ) location),'[]'::jsonb) AS locations
      FROM assets WHERE assets.user_id=$1
    ), materials AS (
      SELECT 'note'::text AS kind,notes.id,notes.title,'application/x-ai-notes'::text AS mime,NULL::bigint AS size,
        notes.folder_id,notes.revision,notes.updated_at,notes.deleted_at,COALESCE(note_text.text,'') AS text,'ready'::text AS extraction,'[]'::jsonb AS locations,notes.starred
      FROM owned_notes notes LEFT JOIN note_text ON note_text.note_id=notes.id
      UNION ALL
      SELECT 'file',id,name,mime,size,folder_id,revision,updated_at,deleted_at,text,extraction,'[]'::jsonb,starred FROM library_files WHERE user_id=$1
      UNION ALL
      SELECT 'asset',id,name,mime,size,(locations->0->>'folderId')::uuid,NULL::integer,created_at,deleted_at,NULL::text,NULL::text,locations,false FROM asset_context
    ), matches AS (SELECT *,CASE WHEN $3<>'' THEN nullif(strpos(lower(text),lower($3)),0)-1 ELSE NULL END AS hit FROM materials), excerpts AS (
      SELECT *,greatest(0,COALESCE(hit,0)-120) AS start FROM matches
    ) SELECT kind,id,title,mime,size,folder_id,revision,updated_at,deleted_at,starred,
      substring(text FROM start+1 FOR 500) AS excerpt,
      char_length(left(text,start))+char_length(regexp_replace(left(text,start),'[^𐀀-􏿿]','','g')) AS excerpt_offset,
      CASE WHEN hit IS NOT NULL THEN char_length(left(text,hit))+char_length(regexp_replace(left(text,hit),'[^𐀀-􏿿]','','g')) END AS hit_offset,
      extraction,locations FROM excerpts
      WHERE (deleted_at IS NOT NULL)=$2 AND ($3='' OR strpos(lower(title),lower($3))>0 OR strpos(lower(text),lower($3))>0)
      AND ($4::text IS NULL OR kind=$4) AND ($5::timestamptz IS NULL OR updated_at >= $5) AND ($6::timestamptz IS NULL OR updated_at <= $6)
      AND ($7::boolean=false OR (kind<>'asset' AND folder_id IS NOT DISTINCT FROM $8::uuid)
        OR (kind='asset' AND EXISTS(SELECT 1 FROM asset_links link WHERE link.asset_id=excerpts.id AND (link.deleted_at IS NOT NULL)=$2 AND link.folder_id IS NOT DISTINCT FROM $8::uuid))
        OR (kind='asset' AND $8::uuid IS NULL AND NOT EXISTS(SELECT 1 FROM asset_links link WHERE link.asset_id=excerpts.id)))
      AND ($11::boolean IS NULL OR starred=$11)
      ORDER BY ${input.sort === 'name' ? 'lower(title),kind,id' : input.sort === 'starred' ? 'starred DESC,updated_at DESC,kind,id DESC' : 'updated_at DESC,kind,id DESC'} LIMIT $9 OFFSET $10`,
    [userId, input.trash === '1', input.q, input.kind ?? null, input.updatedFrom ?? null, input.updatedTo ?? null, input.folderId !== undefined, input.folderId && input.folderId !== 'root' ? input.folderId : null, input.limit + 1, input.offset, input.starred === undefined ? null : input.starred === '1']);
    const items: Material[] = rows.rows.slice(0, input.limit).map(row => ({
      kind: row.kind, id: String(row.id), title: String(row.title), mime: String(row.mime), size: row.size === null ? null : Number(row.size),
      folderId: row.folder_id ? String(row.folder_id) : null, revision: row.revision === null ? null : Number(row.revision),
      updatedAt: iso(row.updated_at)!, deletedAt: iso(row.deleted_at), excerpt: row.excerpt === null ? null : String(row.excerpt), extraction: row.extraction,
      starred: Boolean(row.starred), hitOffset: row.hit_offset === null ? null : Number(row.hit_offset), excerptOffset: Number(row.excerpt_offset ?? 0), locations: row.locations,
    }));
    return { items, nextOffset: rows.rows.length > input.limit ? input.offset + input.limit : null } satisfies MaterialPage;
  });
}
