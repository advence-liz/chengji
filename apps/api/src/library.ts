import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { documentSchema, DomainError, type DocumentNode } from '../../../packages/core/src/index.ts';
import { canEditLibraryText, type LibraryBackup, type LibraryFile, type LibraryFileVersion, type LibraryRestoreResult } from '../../../packages/core/src/library.ts';
import { transaction } from './store.ts';
import { extractDocument } from './document-extraction.ts';
import { assertMaterialName } from './file-organization.ts';
import { registerGeneratedPreviewRoutes } from './generated-files.ts';
import { exportLibraryDocument } from './library-export.ts';
import { createLibraryProcessing, migrateLibraryProcessing, registerLibraryProcessing } from './library-processing.ts';

const uuid = z.string().uuid();
const maxBytes = 20 * 1024 * 1024;
const maxEntries = 1000;
const maxEncodedBytes = Math.ceil(maxBytes / 3) * 4;
const revision = z.object({ baseRevision: z.number().int().positive() }).strict();
const folderId = uuid.nullable();
const name = z.string().trim().min(1).max(180).refine(value => !/[\\/\p{Cc}]/u.test(value), 'Invalid filename');
const mime = z.string().max(120).regex(/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/);
const iso = (value: unknown): string => new Date(String(value)).toISOString();
const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex');
const objectPath = (directory: string, key: unknown) => join(directory, uuid.parse(key));
// ECMAScript trimEnd whitespace, not PostgreSQL's narrower locale-dependent \\s class.
const trailingWhitespace = '[\t\n\v\f\r    -     　﻿]+$';

type LibraryServices = { pool: Pool; requireUser(request: FastifyRequest): Promise<string>; dataDir: string };
export async function migrateLibrary(pool: Pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS library_files (
    id uuid PRIMARY KEY, user_id text NOT NULL, name text NOT NULL, mime text NOT NULL,
    size bigint NOT NULL, object_key uuid NOT NULL UNIQUE, folder_id uuid REFERENCES folders(id),
    text text, extraction text NOT NULL CHECK(extraction IN ('ready','unavailable')),
    revision integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz
  ); CREATE INDEX IF NOT EXISTS library_files_user_idx ON library_files(user_id,updated_at DESC,id DESC);
  CREATE TABLE IF NOT EXISTS library_file_versions (
    file_id uuid NOT NULL REFERENCES library_files(id) ON DELETE CASCADE, revision integer NOT NULL,
    name text NOT NULL, mime text NOT NULL, size bigint NOT NULL, object_key uuid NOT NULL,
    text text, extraction text NOT NULL CHECK(extraction IN ('ready','unavailable')),
    created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(file_id,revision)
  );
  INSERT INTO library_file_versions(file_id,revision,name,mime,size,object_key,text,extraction,created_at)
    SELECT id,revision,name,mime,size,object_key,text,extraction,updated_at FROM library_files ON CONFLICT DO NOTHING;`);
  await pool.query('ALTER TABLE library_files ADD COLUMN IF NOT EXISTS starred boolean NOT NULL DEFAULT false');
  await pool.query(`CREATE OR REPLACE FUNCTION ai_notes_document_text(node jsonb) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
    DECLARE body text; tag text := node->>'type';
    BEGIN
      IF tag='text' THEN RETURN COALESCE(node->>'text',''); END IF;
      IF tag='hardBreak' THEN RETURN chr(10); END IF;
      SELECT COALESCE(string_agg(CASE WHEN tag='tableRow' THEN regexp_replace(ai_notes_document_text(child),'${trailingWhitespace}','','g') ELSE ai_notes_document_text(child) END,
        CASE WHEN tag='tableRow' THEN chr(9) ELSE '' END ORDER BY ordinal),'') INTO body
        FROM jsonb_array_elements(COALESCE(node->'content','[]'::jsonb)) WITH ORDINALITY AS children(child,ordinal);
      IF tag='doc' THEN RETURN regexp_replace(body,'${trailingWhitespace}','','g'); END IF;
      RETURN body || CASE WHEN tag IN ('paragraph','heading','listItem','blockquote','codeBlock','tableRow') THEN chr(10) ELSE '' END;
    END $$`);
  await migrateLibraryProcessing(pool);
}
function mapFile(row: Record<string, unknown>): LibraryFile {
  return { starred: Boolean(row.starred), id: String(row.id), name: String(row.name), mime: String(row.mime), size: Number(row.size), folderId: row.folder_id ? String(row.folder_id) : null, revision: Number(row.revision), text: row.text === null ? null : String(row.text), extraction: row.extraction as LibraryFile['extraction'], ...(row.extraction_reason ? {extractionReason:String(row.extraction_reason)} : {}), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), deletedAt: row.deleted_at ? iso(row.deleted_at) : null };
}
function mapVersion(row: Record<string, unknown>): LibraryFileVersion {
  return { name: String(row.name), mime: String(row.mime), size: Number(row.size), revision: Number(row.revision), extraction: row.extraction as LibraryFile['extraction'], createdAt: iso(row.created_at) };
}
async function snapshotFile(client: PoolClient, row: Record<string, unknown>) {
  await client.query(`INSERT INTO library_file_versions(file_id,revision,name,mime,size,object_key,text,extraction,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`, [row.id, row.revision, row.name, row.mime, row.size, row.object_key, row.text, row.extraction, row.updated_at]);
}
function htmlText(value: string) {
  const lower = value.toLowerCase();
  const output: string[] = [];
  let offset = 0;
  while (offset < value.length) {
    const start = value.indexOf('<', offset);
    if (start < 0) { output.push(value.slice(offset)); break; }
    output.push(value.slice(offset, start));
    if (value.startsWith('<!--', start)) {
      const close = value.indexOf('-->', start + 4);
      offset = close < 0 ? value.length : close + 3;
      continue;
    }
    const end = value.indexOf('>', start + 1);
    if (end < 0) break;
    const tag = /^\/?\s*([a-z][a-z0-9]*)\b/i.exec(value.slice(start + 1, end))?.[1]?.toLowerCase();
    if ((tag === 'script' || tag === 'style') && value[start + 1] !== '/') {
      const close = lower.indexOf(`</${tag}`, end + 1);
      if (close < 0) break;
      const closeEnd = value.indexOf('>', close);
      offset = closeEnd < 0 ? value.length : closeEnd + 1;
    } else {
      if (tag && ['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'br', 'li', 'tr', 'section', 'article'].includes(tag)) output.push('\n');
      offset = end + 1;
    }
  }
  return output.join('');
}
function restoredMediaType(buffer: Buffer): string | undefined {
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(buffer.toString('ascii', 0, 6))) return 'image/gif';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav';
  if (buffer.toString('ascii', 0, 4) === 'OggS') return 'audio/ogg';
  if (buffer.toString('ascii', 0, 3) === 'ID3' || (buffer[0] === 255 && ((buffer[1] ?? 0) & 224) === 224)) return 'audio/mpeg';
  if (buffer.toString('ascii', 4, 8) === 'ftyp') return 'audio/mp4';
  if (buffer.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163]))) return 'audio/webm';
  return undefined;
}
async function extract(buffer: Buffer, filename: string, contentType: string, signal?: AbortSignal): Promise<Pick<LibraryFile, 'text' | 'extraction'> & { reason?: string }> {
  if(buffer.length>maxBytes)return {text:null,extraction:'unavailable',reason:'原件已保存，但超过 20 MB 文本提取上限'};
  const extension = extname(filename).toLowerCase();
  if (['.pdf', '.docx', '.xlsx', '.pptx'].includes(extension) || contentType === 'application/pdf' || contentType.startsWith('application/vnd.openxmlformats-officedocument.')) return extractDocument(buffer, filename, contentType, { signal });
  const html = ['.html', '.htm'].includes(extension) || contentType === 'text/html';
  const textual = html || contentType.startsWith('text/') || ['application/json', 'application/javascript', 'application/xml'].includes(contentType) || ['.md', '.txt', '.csv', '.tsv', '.json', '.js', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.css', '.xml', '.yaml', '.yml', '.toml', '.sql', '.sh'].includes(extension);
  if (!textual) return { text: null, extraction: 'unavailable' };
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch { return { text: null, extraction: 'unavailable' }; }
  if (text.includes('\u0000')) return { text: null, extraction: 'unavailable' };
  if (html) {
    text = htmlText(text);
    text = text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (original, entity: string) => {
      const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
      const key = entity.toLowerCase();
      if (!key.startsWith('#')) return entities[key] ?? original;
      const value = Number.parseInt(key.slice(key.startsWith('#x') ? 2 : 1), key.startsWith('#x') ? 16 : 10);
      return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff) ? String.fromCodePoint(value) : original;
    }).trim();
  }
  return { text, extraction: 'ready' };
}
async function ownedFolder(client: Pool | PoolClient, userId: string, value: string | null | undefined) {
  if (value && !(await client.query('SELECT id FROM folders WHERE id=$1 AND user_id=$2', [value, userId])).rowCount) throw new DomainError('NOT_FOUND', '文件夹不存在', 404);
}
async function lockedFile(client: PoolClient, userId: string, id: string, expected: number) {
  const result = await client.query('SELECT * FROM library_files WHERE id=$1 AND user_id=$2 FOR UPDATE', [id, userId]);
  if (!result.rowCount) throw new DomainError('NOT_FOUND', '资料不存在', 404);
  if (Number(result.rows[0].revision) !== expected) throw new DomainError('REVISION_CONFLICT', '资料已更新，请重新加载后操作', 409);
  return result.rows[0];
}
type ContentWriteOptions = { signal?: AbortSignal; onCreated?(path: string): void };
type FileContent = { buffer: Buffer; name: string; mime: string; text: string | null; extraction: LibraryFile['extraction'] } | { restoreRevision: number };
export async function readEditableSource(directory: string, row: Record<string, unknown>) {
  if (!canEditLibraryText({ name: String(row.name), mime: String(row.mime), size: Number(row.size) })) throw new DomainError('FILE_NOT_EDITABLE', '此格式或大小不支持文本编辑，请上传新版本原件', 409);
  const bytes = await readFile(objectPath(directory, row.object_key));
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new DomainError('FILE_NOT_EDITABLE', '原件不是有效 UTF-8 文本，请上传新版本原件', 409); }
  if (text.includes('\u0000')) throw new DomainError('FILE_NOT_EDITABLE', '原件含二进制内容，不能按文本编辑', 409);
  return text;
}
async function replaceLibraryContent(client: PoolClient, dataDir: string, userId: string, id: string, expected: number, content: FileContent, options: ContentWriteOptions = {}) {
  const directory = join(resolve(dataDir), 'library');
  let written: string | undefined;
  try {
    options.signal?.throwIfAborted();
    const current = await lockedFile(client, userId, id, expected);
    if (current.deleted_at) throw new DomainError('FILE_IN_TRASH', '请先恢复资料', 409);
    await snapshotFile(client, current);
    const count = await client.query('SELECT count(*)::int AS count FROM library_file_versions WHERE file_id=$1', [id]);
    if (count.rows[0].count >= 100) throw new DomainError('FILE_VERSION_LIMIT', '此资料已达 100 个历史版本，请另存为新资料', 409);
    let next: Record<string, unknown>;
    if ('restoreRevision' in content) {
      const saved = await client.query('SELECT * FROM library_file_versions WHERE file_id=$1 AND revision=$2', [id, content.restoreRevision]);
      if (!saved.rowCount) throw new DomainError('NOT_FOUND', '资料版本不存在', 404);
      next = saved.rows[0];
    } else {
      options.signal?.throwIfAborted();
      const key = randomUUID();
      written = objectPath(directory, key); options.onCreated?.(written);
      await writeFile(written, content.buffer, { flag: 'wx', mode: 0o600, signal: options.signal });
      next = { name: content.name, mime: content.mime, size: content.buffer.length, object_key: key, text: content.text, extraction: content.extraction };
    }
    options.signal?.throwIfAborted();
    const result = await client.query('UPDATE library_files SET name=$1,mime=$2,size=$3,object_key=$4,text=$5,extraction=$6,revision=revision+1,updated_at=now() WHERE id=$7 RETURNING *', [next.name, next.mime, next.size, next.object_key, next.text, next.extraction, id]);
    await snapshotFile(client, result.rows[0]);
    options.signal?.throwIfAborted();
    return mapFile(result.rows[0]);
  } catch (error) { if (written) await rm(written, { force: true }); throw error; }
}
export async function replaceLibraryText(client: PoolClient, dataDir: string, userId: string, id: string, input: { baseRevision: number; text: string }, options: ContentWriteOptions = {}): Promise<LibraryFile> {
  options.signal?.throwIfAborted();
  const parsed = revision.extend({ text: z.string().refine(value => !value.includes('\u0000'), 'Text cannot contain null bytes') }).parse(input);
  const buffer = Buffer.from(parsed.text);
  if (buffer.length > 1024 * 1024) throw new DomainError('FILE_TOO_LARGE', '文本编辑不能超过 1 MB', 413);
  const row = await lockedFile(client, userId, uuid.parse(id), parsed.baseRevision);
  if (row.deleted_at) throw new DomainError('FILE_IN_TRASH', '请先恢复资料', 409);
  await readEditableSource(join(resolve(dataDir), 'library'), row);
  const extracted = await extract(buffer, String(row.name), String(row.mime), options.signal);
  return replaceLibraryContent(client, dataDir, userId, id, parsed.baseRevision, { buffer, name: String(row.name), mime: String(row.mime), ...extracted }, options);
}
function assetReferences(document: DocumentNode): string[] {
  const ids: string[] = [];
  const walk = (node: DocumentNode) => {
    if (node.type === 'image' || node.type === 'audio') ids.push(String(node.attrs!.src).slice('/api/assets/'.length));
    for (const child of node.content ?? []) walk(child);
  };
  walk(document);
  return ids;
}
function remapDocument(document: DocumentNode, mapping: Map<string, string>): DocumentNode {
  const copy = structuredClone(document);
  const walk = (node: DocumentNode) => {
    if (node.type === 'image' || node.type === 'audio') node.attrs!.src = `/api/assets/${mapping.get(String(node.attrs!.src).slice('/api/assets/'.length))!}`;
    for (const child of node.content ?? []) walk(child);
  };
  walk(copy);
  return copy;
}
const encodedFile = z.object({ id: uuid, name, mime, base64: z.string().max(maxEncodedBytes), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const backupSchema = z.object({
  format: z.literal('ai-notes-library'), version: z.literal(1), createdAt: z.string().datetime(),
  folders: z.array(z.object({ id: uuid, name: z.string().trim().min(1).max(120), parentId: folderId }).strict()).max(maxEntries),
  notes: z.array(z.object({ id: uuid, title: z.string().trim().min(1).max(160), document: documentSchema, folderId, starred: z.boolean(), deletedAt: z.string().datetime().nullable() }).strict()).max(maxEntries),
  assets: z.array(encodedFile).max(maxEntries),
  files: z.array(encodedFile.extend({ folderId, starred: z.boolean().default(false), deletedAt: z.string().datetime().nullable() }).strict()).max(maxEntries),
}).strict();
function validateBackup(raw: unknown) {
  const bundle = backupSchema.parse(raw);
  const folders = new Map(bundle.folders.map(folder => [folder.id, folder]));
  const assets = new Map(bundle.assets.map(asset => [asset.id, asset]));
  for (const entries of [bundle.folders, bundle.notes, bundle.assets, bundle.files]) if (new Set(entries.map(entry => entry.id)).size !== entries.length) throw new DomainError('INVALID_BACKUP', '备份包含重复标识');
  const validateFolder = (id: string | null) => { if (id && !folders.has(id)) throw new DomainError('INVALID_BACKUP', '备份缺少目录'); };
  for (const folder of bundle.folders) {
    validateFolder(folder.parentId);
    const visited = new Set([folder.id]);
    let current = folder.parentId;
    while (current) {
      if (visited.has(current)) throw new DomainError('INVALID_BACKUP', '备份目录不可循环引用');
      visited.add(current); current = folders.get(current)!.parentId;
    }
  }
  for (const note of bundle.notes) {
    validateFolder(note.folderId);
    for (const id of assetReferences(note.document)) if (!assets.has(id)) throw new DomainError('INVALID_BACKUP', '备份缺少笔记附件');
    const check = (node: DocumentNode) => {
      if (node.type === 'image' || node.type === 'audio') {
        const asset = assets.get(String(node.attrs!.src).slice('/api/assets/'.length))!;
        if (!asset.mime.startsWith(`${node.type}/`)) throw new DomainError('INVALID_BACKUP', '备份附件类型不匹配');
      }
      for (const child of node.content ?? []) check(child);
    };
    check(note.document);
  }
  for (const file of bundle.files) validateFolder(file.folderId);
  let total = 0;
  const buffers = new Map<string, Buffer>();
  for (const entry of [...bundle.assets, ...bundle.files]) {
    total += Math.ceil(entry.base64.length / 4) * 3 - (entry.base64.endsWith('==') ? 2 : entry.base64.endsWith('=') ? 1 : 0);
    if (total > maxBytes) throw new DomainError('BACKUP_TOO_LARGE', '备份原始文件总量不能超过 20 MB', 413);
    const buffer = Buffer.from(entry.base64, 'base64');
    if (buffer.toString('base64') !== entry.base64) throw new DomainError('INVALID_BACKUP', '备份文件编码无效');
    if (digest(buffer) !== entry.sha256) throw new DomainError('INVALID_BACKUP', '备份文件校验失败');
    const isAsset = bundle.assets.includes(entry);
    if (isAsset && restoredMediaType(buffer) !== entry.mime) throw new DomainError('INVALID_BACKUP', '备份媒体类型不受支持或内容不匹配');
    buffers.set(`${isAsset ? 'asset' : 'file'}:${entry.id}`, buffer);
  }
  return { bundle, buffers };
}

export async function registerLibraryRoutes(app: FastifyInstance, { pool, requireUser, dataDir }: LibraryServices, { migrate = true }: { migrate?: boolean } = {}) {
  if (migrate) await migrateLibrary(pool);
  const directory = join(resolve(dataDir), 'library');
  const assetsDirectory = join(resolve(dataDir), 'assets');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const processingServices = { pool, directory, requireUser, extract };
  const processing = createLibraryProcessing(processingServices);
  registerGeneratedPreviewRoutes(app, { pool, requireUser });
  registerLibraryProcessing(app, processingServices, processing, mapFile);
  let uploads = 0;
  let restores = 0;
  const ownedFile = async (client: Pool | PoolClient, userId: string, id: string, lock = false) => {
    const found = await client.query(`SELECT * FROM library_files WHERE id=$1 AND user_id=$2${lock ? ' FOR UPDATE' : ''}`, [id, userId]);
    if (!found.rowCount) throw new DomainError('NOT_FOUND', '资料不存在', 404);
    return found.rows[0];
  };
  const sourceText = (row: Record<string, unknown>) => readEditableSource(directory, row);
  const replaceContent = async (userId: string, id: string, expected: number, content: FileContent) => {
    const written: string[] = [];
    try {
      return await transaction(pool, client => replaceLibraryContent(client, dataDir, userId, id, expected, content, { onCreated: path => written.push(path) }));
    } catch (error) { for (const path of written) await rm(path, { force: true }); throw error; }
  };
  app.get('/api/library/files/:id/source', async request => {
    const userId = await requireUser(request);
    const id = uuid.parse((request.params as { id: string }).id);
    const row = await ownedFile(pool, userId, id);
    if (row.deleted_at) throw new DomainError('FILE_IN_TRASH', '请先恢复资料', 409);
    return { revision: Number(row.revision), text: await sourceText(row) };
  });
  app.post('/api/library/files/:id/content', { bodyLimit: 2 * 1024 * 1024 }, async request => {
    const userId = await requireUser(request);
    const id = uuid.parse((request.params as { id: string }).id);
    const input = revision.extend({ text: z.string() }).parse(request.body);
    const written: string[] = [];
    try {
      return await transaction(pool, client => replaceLibraryText(client, dataDir, userId, id, input, { onCreated: path => written.push(path) }));
    } catch (error) { for (const path of written) await rm(path, { force: true }); throw error; }
  });
  app.post('/api/library/files/:id/replacement', async request => {
    const userId = await requireUser(request);
    const id = uuid.parse((request.params as { id: string }).id);
    const { baseRevision } = z.object({ baseRevision: z.coerce.number().int().positive() }).strict().parse(request.query);
    const current = await ownedFile(pool, userId, id);
    if (current.deleted_at) throw new DomainError('FILE_IN_TRASH', '请先恢复资料', 409);
    if (Number(current.revision) !== baseRevision) throw new DomainError('REVISION_CONFLICT', '资料已更新，请重新加载后操作', 409);
    if (uploads >= 2) throw new DomainError('UPLOAD_BUSY', '资料上传并发已满，请稍后重试', 429);
    uploads += 1;
    try {
      const file = await request.file({ limits: { fileSize: maxBytes } });
      if (!file) throw new DomainError('MISSING_FILE', '请选择新版本原件');
      const buffer = await file.toBuffer();
      const filename = name.parse(file.filename.replace(/[\\/\p{Cc}]/gu, '_').slice(0, 180) || 'attachment');
      const contentType = mime.parse(file.mimetype);
      const extracted = await extract(buffer, filename, contentType);
      return await replaceContent(userId, id, baseRevision, { buffer, name: filename, mime: contentType, ...extracted });
    } finally { uploads -= 1; }
  });
  app.get('/api/library/files/:id/versions', async request => {
    const userId = await requireUser(request);
    const id = uuid.parse((request.params as { id: string }).id);
    const query = z.object({ offset: z.coerce.number().int().min(0).max(1000).default(0), limit: z.coerce.number().int().min(1).max(100).default(20) }).strict().parse(request.query);
    return transaction(pool, async client => {
      await snapshotFile(client, await ownedFile(client, userId, id, true));
      const rows = await client.query('SELECT revision,name,mime,size,extraction,created_at FROM library_file_versions WHERE file_id=$1 ORDER BY revision DESC LIMIT $2 OFFSET $3', [id, query.limit + 1, query.offset]);
      return { items: rows.rows.slice(0, query.limit).map(mapVersion), nextOffset: rows.rows.length > query.limit ? query.offset + query.limit : null };
    });
  });
  const ownedVersion = async (userId: string, id: string, version: number) => transaction(pool, async client => {
    await snapshotFile(client, await ownedFile(client, userId, id, true));
    const found = await client.query('SELECT * FROM library_file_versions WHERE file_id=$1 AND revision=$2', [id, version]);
    if (!found.rowCount) throw new DomainError('NOT_FOUND', '资料版本不存在', 404);
    return found.rows[0];
  });
  const versionParams = z.object({ id: uuid, version: z.coerce.number().int().positive() });
  app.get('/api/library/files/:id/versions/:version', async request => {
    const { id, version } = versionParams.parse(request.params);
    const row = await ownedVersion(await requireUser(request), id, version);
    let contentText: string | null = null;
    if (canEditLibraryText({ name: String(row.name), mime: String(row.mime), size: Number(row.size) })) {
      try { contentText = await sourceText(row); }
      catch (error) { if (!(error instanceof DomainError && error.code === 'FILE_NOT_EDITABLE')) throw error; }
    }
    return { ...mapVersion(row), text: row.text, contentText };
  });
  app.get('/api/library/files/:id/versions/:version/content', async (request, reply) => {
    const { id, version } = versionParams.parse(request.params);
    const row = await ownedVersion(await requireUser(request), id, version);
    return reply.type('application/octet-stream').header('x-content-type-options', 'nosniff').header('cache-control', 'private, no-store').header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(String(row.name))}`).send(createReadStream(objectPath(directory, row.object_key)));
  });
  app.post('/api/library/files/:id/versions/:version/restore', async request => {
    const userId = await requireUser(request);
    const { id, version } = versionParams.parse(request.params);
    const input = revision.parse(request.body);
    return replaceContent(userId, id, input.baseRevision, { restoreRevision: version });
  });
  app.get('/api/library/files', async request => {
    const userId = await requireUser(request);
    const query = z.object({ q: z.string().max(200).optional(), folderId: z.union([uuid, z.literal('root')]).optional(), trash: z.enum(['0', '1']).optional(), sort: z.enum(['updated', 'name', 'starred']).default('updated'), offset: z.coerce.number().int().min(0).max(100_000).default(0), limit: z.coerce.number().int().min(1).max(200).default(50) }).strict().parse(request.query);
    const parameters: unknown[] = [userId, query.trash === '1', query.q ?? '', query.limit + 1, query.offset];
    const folderClause = query.folderId === 'root' ? 'AND folder_id IS NULL' : query.folderId ? 'AND folder_id=$6' : '';
    if (query.folderId && query.folderId !== 'root') parameters.push(query.folderId);
    const result = await pool.query(`SELECT id,name,mime,size,folder_id,starred,revision,left(text,4000) AS text,extraction,created_at,updated_at,deleted_at FROM library_files WHERE user_id=$1 AND (deleted_at IS NOT NULL)=$2 AND ($3='' OR strpos(lower(name),lower($3))>0 OR strpos(lower(text),lower($3))>0) ${folderClause} ORDER BY ${query.sort === 'name' ? 'lower(name),id' : query.sort === 'starred' ? 'starred DESC,updated_at DESC,id DESC' : 'updated_at DESC,id DESC'} LIMIT $4 OFFSET $5`, parameters);
    return { items: result.rows.slice(0, query.limit).map(mapFile), nextOffset: result.rows.length > query.limit ? query.offset + query.limit : null };
  });
  app.post('/api/library/files', async (request, reply) => {
    const userId = await requireUser(request);
    if (uploads >= 2) throw new DomainError('UPLOAD_BUSY', '资料上传并发已满，请稍后重试', 429);
    uploads += 1;
    try {
      const { requestId = randomUUID() } = z.object({ requestId: uuid.optional() }).strict().parse(request.query);
      const claim = await processing.begin(userId, requestId);
      const file = await request.file({ limits: { fileSize: maxBytes } });
      if (!file) throw new DomainError('MISSING_FILE', '请选择资料文件');
      const buffer = await file.toBuffer();
      if (buffer.length > maxBytes) throw new DomainError('FILE_TOO_LARGE', '资料不能超过 20 MB', 413);
      const filename = name.parse(file.filename.replace(/[\\/\p{Cc}]/gu, '_').slice(0, 180) || 'attachment');
      const contentType = mime.parse(file.mimetype);
      const saved = await processing.save(userId, requestId, buffer, filename, contentType, claim.token);
      return reply.code(201).send(mapFile(saved));
    } finally { uploads -= 1; }
  });
  app.get('/api/library/files/:id/export',async(request,reply)=>{
    const userId=await requireUser(request);const id=uuid.parse((request.params as {id:string}).id);
    const {format,revision:expected}=z.object({format:z.enum(['docx','pdf']),revision:z.coerce.number().int().positive()}).strict().parse(request.query);
    const file=await ownedFile(pool,userId,id);if(file.deleted_at)throw new DomainError('FILE_IN_TRASH','请先恢复资料',409);
    if(Number(file.revision)!==expected)throw new DomainError('REVISION_CONFLICT','资料已更新，请重新加载后导出',409);
    if(file.extraction!=='ready')throw new DomainError('FILE_NOT_READABLE','此资料尚无可导出正文',409);
    const controller=new AbortController();const cancel=()=>{if(!reply.raw.writableEnded)controller.abort(new DOMException('导出等待已取消','AbortError'));};reply.raw.once('close',cancel);
    try{const bytes=await exportLibraryDocument(String(file.text??''),format,controller.signal);const downloadName=String(file.name).replace(/\.[^.]+$/,'')+`.${format}`;
      return reply.type(format==='pdf'?'application/pdf':'application/vnd.openxmlformats-officedocument.wordprocessingml.document').header('cache-control','private, no-store').header('x-content-type-options','nosniff').header('content-disposition',`attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`).send(bytes);
    }finally{reply.raw.removeListener('close',cancel);}
  });
  app.get('/api/library/files/:id/provenance',async request=>{
    const userId=await requireUser(request);const id=uuid.parse((request.params as {id:string}).id);await ownedFile(pool,userId,id);
    const row=(await pool.query('SELECT provenance FROM library_file_provenance WHERE file_id=$1 AND user_id=$2',[id,userId])).rows[0];return {provenance:row?.provenance??null};
  });
  app.get('/api/library/files/:id', async request => {
    const userId = await requireUser(request);
    const id = uuid.parse((request.params as { id: string }).id);
    const result = await pool.query('SELECT * FROM library_files WHERE id=$1 AND user_id=$2', [id, userId]);
    if (!result.rowCount) throw new DomainError('NOT_FOUND', '资料不存在', 404);
    return mapFile(result.rows[0]);
  });
  app.get('/api/library/files/:id/content', async (request, reply) => {
    const userId = await requireUser(request);
    const id = uuid.parse((request.params as { id: string }).id);
    const result = await pool.query('SELECT object_key,name FROM library_files WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL', [id, userId]);
    if (!result.rowCount) throw new DomainError('NOT_FOUND', '资料不存在', 404);
    return reply.type('application/octet-stream').header('x-content-type-options', 'nosniff').header('cache-control', 'private, no-store').header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(String(result.rows[0].name))}`).send(createReadStream(objectPath(directory, result.rows[0].object_key)));
  });
  app.patch('/api/library/files/:id', async request => {
    const userId = await requireUser(request);
    const id = uuid.parse((request.params as { id: string }).id);
    const input = revision.extend({ name: name.optional(), folderId: folderId.optional(), starred: z.boolean().optional() }).strict().parse(request.body);
    return transaction(pool, async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-notes:material-names'),hashtext($1))", [userId]);
      const current = await lockedFile(client, userId, id, input.baseRevision);
      if (current.deleted_at) throw new DomainError('FILE_IN_TRASH', '请先恢复资料', 409);
      await ownedFolder(client, userId, input.folderId);
      await assertMaterialName(client,userId,'file',id,input.name??String(current.name),input.folderId===undefined?current.folder_id:input.folderId);
      const result = await client.query('UPDATE library_files SET name=$1,folder_id=$2,starred=$4,revision=revision+1,updated_at=now() WHERE id=$3 RETURNING *', [input.name ?? current.name, input.folderId === undefined ? current.folder_id : input.folderId, id, input.starred ?? current.starred]);
      return mapFile(result.rows[0]);
    });
  });
  for (const restore of [false, true]) app.route({ method: restore ? 'POST' : 'DELETE', url: `/api/library/files/:id${restore ? '/restore' : ''}`, handler: async request => {
    const userId = await requireUser(request);
    const id = uuid.parse((request.params as { id: string }).id);
    const input = revision.parse(request.body);
    return transaction(pool, async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-notes:material-names'),hashtext($1))",[userId]);
      const current = await lockedFile(client, userId, id, input.baseRevision);
      if (Boolean(current.deleted_at) === !restore) return mapFile(current);
      if(restore)await assertMaterialName(client,userId,'file',id,String(current.name),current.folder_id);
      const result = await client.query(`UPDATE library_files SET deleted_at=${restore ? 'NULL' : 'now()'},revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *`, [id]);
      return mapFile(result.rows[0]);
    });
  } });
  app.delete('/api/library/files/:id/permanent', async (request, reply) => {
    const userId = await requireUser(request);
    const id = uuid.parse((request.params as { id: string }).id);
    const input = revision.parse(request.body);
    const keys = await transaction(pool, async client => {
      const current = await lockedFile(client, userId, id, input.baseRevision);
      if (!current.deleted_at) throw new DomainError('FILE_NOT_IN_TRASH', '仅可永久删除回收站资料', 409);
      const versions = await client.query('SELECT DISTINCT object_key FROM library_file_versions WHERE file_id=$1', [id]);
      await client.query('DELETE FROM library_files WHERE id=$1', [id]);
      return [...new Set([current.object_key, ...versions.rows.map(row => row.object_key)])];
    });
    for (const key of keys) await rm(objectPath(directory, key), { force: true });
    return reply.code(204).send();
  });
  app.get('/api/library/backup', async (request, reply) => {
    const userId = await requireUser(request);
    const bundle = await transaction(pool, async client => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const size = await client.query('SELECT count(*)::int AS count,COALESCE(sum(octet_length(document::text)),0)::bigint AS bytes FROM notes WHERE user_id=$1', [userId]);
      if (Number(size.rows[0].count) > maxEntries || Number(size.rows[0].bytes) > 32 * 1024 * 1024) throw new DomainError('BACKUP_TOO_LARGE', '备份正文过多，请分批导出', 413);
      const folders = await client.query('SELECT id,name,parent_id FROM folders WHERE user_id=$1 ORDER BY id LIMIT 1001', [userId]);
      const notes = await client.query('SELECT id,title,document,folder_id,starred,deleted_at FROM notes WHERE user_id=$1 ORDER BY id LIMIT 1001', [userId]);
      const files = await client.query('SELECT id,name,mime,folder_id,starred,deleted_at,object_key FROM library_files WHERE user_id=$1 ORDER BY id LIMIT 1001', [userId]);
      if ([folders.rows, notes.rows, files.rows].some(rows => rows.length > maxEntries)) throw new DomainError('BACKUP_TOO_LARGE', '备份条目过多，请分批导出', 413);
      const assetIds = [...new Set(notes.rows.flatMap(row => assetReferences(documentSchema.parse(row.document))))];
      if (assetIds.length > maxEntries) throw new DomainError('BACKUP_TOO_LARGE', '备份附件过多', 413);
      const assets = assetIds.length ? (await client.query('SELECT id,name,mime,object_key FROM assets WHERE user_id=$1 AND id=ANY($2::uuid[]) ORDER BY id', [userId, assetIds])).rows : [];
      if (assets.length !== assetIds.length) throw new DomainError('INCOMPLETE_BACKUP', '笔记引用的附件缺失，未生成不完整备份', 409);
      let total = 0;
      const encode = async (row: Record<string, unknown>, base: string) => {
        const path = objectPath(base, row.object_key);
        const info = await stat(path);
        total += info.size;
        if (total > maxBytes) throw new DomainError('BACKUP_TOO_LARGE', '备份原始文件总量不能超过 20 MB', 413);
        const buffer = await readFile(path);
        return { id: String(row.id), name: String(row.name), mime: String(row.mime), base64: buffer.toString('base64'), sha256: digest(buffer) };
      };
      const result: LibraryBackup = { format: 'ai-notes-library', version: 1, createdAt: new Date().toISOString(), folders: folders.rows.map(row => ({ id: String(row.id), name: String(row.name), parentId: row.parent_id ? String(row.parent_id) : null })), notes: notes.rows.map(row => ({ id: String(row.id), title: String(row.title), document: row.document as DocumentNode, folderId: row.folder_id ? String(row.folder_id) : null, starred: Boolean(row.starred), deletedAt: row.deleted_at ? iso(row.deleted_at) : null })), assets: [], files: [] };
      for (const row of assets) result.assets.push(await encode(row, assetsDirectory));
      for (const row of files.rows) result.files.push({ ...await encode(row, directory), starred: Boolean(row.starred), folderId: row.folder_id ? String(row.folder_id) : null, deletedAt: row.deleted_at ? iso(row.deleted_at) : null });
      if (Buffer.byteLength(JSON.stringify(result)) > 32 * 1024 * 1024) throw new DomainError('BACKUP_TOO_LARGE', '备份正文超过单包上限', 413);
      return result;
    });
    return reply.header('cache-control', 'private, no-store').header('content-disposition', 'attachment; filename="ai-notes-backup.json"').send(bundle);
  });
  app.post('/api/library/restore', { bodyLimit: 32 * 1024 * 1024 }, async (request, reply) => {
    const userId = await requireUser(request);
    if (restores >= 1) throw new DomainError('RESTORE_BUSY', '正在恢复资料，请稍后重试', 429);
    restores += 1;
    const written: string[] = [];
    let committed = false;
    try {
      const { bundle, buffers } = validateBackup(request.body);
      const folderMapping = new Map(bundle.folders.map(folder => [folder.id, randomUUID()]));
      const assetMapping = new Map(bundle.assets.map(asset => [asset.id, randomUUID()]));
      const root = randomUUID();
      const extractions = new Map<string, Pick<LibraryFile, 'text' | 'extraction'>>();
      const deadline = performance.now() + 30_000;
      let extractedBytes = 0;
      for (const source of bundle.files) {
        const remaining = deadline - performance.now();
        let extracted: Pick<LibraryFile, 'text' | 'extraction'> = remaining > 0 ? await extract(buffers.get(`file:${source.id}`)!, source.name, source.mime, AbortSignal.timeout(Math.ceil(remaining))) : { text: null, extraction: 'unavailable' };
        const size = extracted.text === null ? 0 : Buffer.byteLength(extracted.text);
        if (performance.now() >= deadline || extractedBytes + size > maxBytes) extracted = { text: null, extraction: 'unavailable' };
        else extractedBytes += size;
        extractions.set(source.id, extracted);
      }
      const result = await transaction(pool, async client => {
        await client.query('INSERT INTO folders(id,user_id,name) VALUES($1,$2,$3)', [root, userId, `导入备份 ${new Date().toISOString().slice(0, 19).replace('T', ' ')}`]);
        const pending = [...bundle.folders];
        const inserted = new Set<string>();
        while (pending.length) {
          const index = pending.findIndex(folder => folder.parentId === null || inserted.has(folder.parentId));
          const folder = pending.splice(index, 1)[0]!;
          await client.query('INSERT INTO folders(id,user_id,name,parent_id) VALUES($1,$2,$3,$4)', [folderMapping.get(folder.id), userId, folder.name, folder.parentId ? folderMapping.get(folder.parentId) : root]);
          inserted.add(folder.id);
        }
        for (const asset of bundle.assets) {
          const buffer = buffers.get(`asset:${asset.id}`)!;
          const key = randomUUID(); const path = objectPath(assetsDirectory, key);
          await writeFile(path, buffer, { flag: 'wx', mode: 0o600 }); written.push(path);
          await client.query('INSERT INTO assets(id,user_id,name,mime,size,object_key) VALUES($1,$2,$3,$4,$5,$6)', [assetMapping.get(asset.id), userId, asset.name, asset.mime, buffer.length, key]);
        }
        for (const source of bundle.notes) {
          const id = randomUUID(); const document = remapDocument(source.document, assetMapping);
          await client.query('INSERT INTO notes(id,user_id,title,document,folder_id,starred,deleted_at) VALUES($1,$2,$3,$4,$5,$6,$7)', [id, userId, source.title, JSON.stringify(document), source.folderId ? folderMapping.get(source.folderId) : root, source.starred, source.deletedAt]);
          await client.query('INSERT INTO note_versions(note_id,revision,title,document) VALUES($1,1,$2,$3)', [id, source.title, JSON.stringify(document)]);
        }
        for (const source of bundle.files) {
          const buffer = buffers.get(`file:${source.id}`)!;
          const key = randomUUID(); const path = objectPath(directory, key);
          await writeFile(path, buffer, { flag: 'wx', mode: 0o600 }); written.push(path);
          const extracted = extractions.get(source.id)!;
          await client.query('INSERT INTO library_files(id,user_id,name,mime,size,object_key,folder_id,text,extraction,deleted_at,starred) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [randomUUID(), userId, source.name, source.mime, buffer.length, key, source.folderId ? folderMapping.get(source.folderId) : root, extracted.text, extracted.extraction, source.deletedAt, source.starred]);
        }
        return { folderId: root, notes: bundle.notes.length, files: bundle.files.length, assets: bundle.assets.length } satisfies LibraryRestoreResult;
      });
      committed = true;
      return reply.code(201).send(result);
    } finally {
      restores -= 1;
      if (!committed) for (const path of written) await rm(path, { force: true });
    }
  });
}
