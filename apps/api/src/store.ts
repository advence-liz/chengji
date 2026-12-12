import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { createNoteSchema, updateNoteSchema, documentSchema, DomainError, type DocumentNode, type Note, type Proposal } from '../../../packages/core/src/index.js';

export async function migrateNotes(pool: Pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS folders (id uuid PRIMARY KEY, user_id text NOT NULL, name text NOT NULL, parent_id uuid REFERENCES folders(id));
    CREATE INDEX IF NOT EXISTS folders_user_idx ON folders(user_id);
    CREATE TABLE IF NOT EXISTS notes (id uuid PRIMARY KEY, user_id text NOT NULL, title text NOT NULL, document jsonb NOT NULL, folder_id uuid REFERENCES folders(id), starred boolean NOT NULL DEFAULT false, revision integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz);
    CREATE INDEX IF NOT EXISTS notes_user_idx ON notes(user_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS note_versions (note_id uuid NOT NULL REFERENCES notes(id), revision integer NOT NULL, title text NOT NULL, document jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(note_id,revision));
    CREATE TABLE IF NOT EXISTS proposals (id uuid PRIMARY KEY, user_id text NOT NULL, note_id uuid NOT NULL REFERENCES notes(id), base_revision integer NOT NULL, title text NOT NULL, document jsonb NOT NULL, summary text NOT NULL, status text NOT NULL DEFAULT 'pending', accepted_note jsonb, created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now() + interval '1 day');
    CREATE INDEX IF NOT EXISTS proposals_user_idx ON proposals(user_id, note_id);
    CREATE TABLE IF NOT EXISTS assets (id uuid PRIMARY KEY, user_id text NOT NULL, name text NOT NULL, mime text NOT NULL, size bigint NOT NULL, object_key text NOT NULL UNIQUE, created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS agent_conversations (id uuid PRIMARY KEY, user_id text NOT NULL, title text NOT NULL, note_id uuid REFERENCES notes(id), note_title text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS agent_conversations_user_idx ON agent_conversations(user_id, updated_at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS agent_messages (id uuid PRIMARY KEY, conversation_id uuid NOT NULL REFERENCES agent_conversations(id), ordinal bigint GENERATED ALWAYS AS IDENTITY, request_id uuid NOT NULL, role text NOT NULL CHECK(role IN ('user','assistant')), content text NOT NULL DEFAULT '', status text NOT NULL CHECK(status IN ('running','completed','failed')), error text, proposal_id uuid REFERENCES proposals(id), attempt uuid, lease_expires_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(conversation_id,request_id,role));
    CREATE INDEX IF NOT EXISTS agent_messages_conversation_idx ON agent_messages(conversation_id,ordinal);
    ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS saved_note_id uuid REFERENCES notes(id);
  `);
}

const iso = (value: Date | string | null) => value instanceof Date ? value.toISOString() : value;
export function mapNote(row: Record<string, unknown>): Note {
  return { id: String(row.id), title: String(row.title), document: row.document as DocumentNode, folderId: row.folder_id ? String(row.folder_id) : null, starred: Boolean(row.starred), revision: Number(row.revision), createdAt: String(iso(row.created_at as Date)), updatedAt: String(iso(row.updated_at as Date)), deletedAt: iso(row.deleted_at as Date | null) };
}
function mapProposal(row: Record<string, unknown>): Proposal {
  return { id: String(row.id), noteId: String(row.note_id), baseRevision: Number(row.base_revision), title: String(row.title), document: row.document as DocumentNode, summary: String(row.summary), status: row.status as Proposal['status'], createdAt: String(iso(row.created_at as Date)) };
}
export async function transaction<T>(pool: Pool, action: (client: PoolClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const client = await pool.connect();
  try {
    signal?.throwIfAborted();
    await client.query('BEGIN');
    const result = await action(client);
    signal?.throwIfAborted();
    await client.query('COMMIT');
    return result;
  }
  catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
export const proposalInputSchema = z.object({ baseRevision: z.number().int().positive(), title: z.string().trim().min(1).max(160), document: documentSchema, summary: z.string().trim().min(1).max(2000) }).strict();
export type ProposalInput = z.infer<typeof proposalInputSchema>;
export class NotesStore {
  constructor(readonly pool: Pool) {}
  async getNote(userId: string, noteId: string, executor: Pool | PoolClient = this.pool): Promise<Note> {
    const result = await executor.query('SELECT * FROM notes WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL', [noteId, userId]);
    if (!result.rowCount) throw new DomainError('NOT_FOUND', '笔记不存在', 404);
    return mapNote(result.rows[0]);
  }
  async validateDocument(client: Pool | PoolClient, userId: string, document: DocumentNode) {
    const visit = async (node: DocumentNode, depth = 0): Promise<void> => {
      if (depth > 64) throw new DomainError('INVALID_DOCUMENT', '笔记层级过深');
      if (node.type === 'image' || node.type === 'audio') {
        const src = node.attrs?.src;
        const match = typeof src === 'string' && /^\/api\/assets\/([a-f0-9-]{36})$/.exec(src);
        if (!match || !z.string().uuid().safeParse(match[1]).success) throw new DomainError('INVALID_ASSET', '媒体必须引用已上传的私有文件');
        const asset = await client.query('SELECT id,mime FROM assets WHERE id=$1 AND user_id=$2', [match[1], userId]);
        if (!asset.rowCount || (node.type === 'image' && !String(asset.rows[0].mime).startsWith('image/')) || (node.type === 'audio' && !String(asset.rows[0].mime).startsWith('audio/'))) throw new DomainError('INVALID_ASSET', '媒体文件不存在或无权访问');
      }
      for (const mark of node.marks ?? []) if (mark.type === 'link') {
        const href = mark.attrs?.href;
        if (typeof href !== 'string' || !/^https?:\/\//i.test(href)) throw new DomainError('INVALID_LINK', '链接仅支持 http 和 https');
      }
      for (const child of node.content ?? []) await visit(child, depth + 1);
    };
    await visit(document);
  }
  private async validateFolder(client: Pool | PoolClient, userId: string, folderId: string | null | undefined) {
    if (!folderId) return;
    if (!(await client.query('SELECT id FROM folders WHERE id=$1 AND user_id=$2', [folderId, userId])).rowCount) throw new DomainError('NOT_FOUND', '文件夹不存在', 404);
  }
  private async version(client: PoolClient, note: Note) {
    await client.query('INSERT INTO note_versions(note_id,revision,title,document) VALUES($1,$2,$3,$4)', [note.id, note.revision, note.title, JSON.stringify(note.document)]);
  }
  async create(userId: string, raw: unknown): Promise<Note> {
    const input = createNoteSchema.parse(raw);
    return transaction(this.pool, async (client) => {
      await this.validateFolder(client, userId, input.folderId);
      await this.validateDocument(client, userId, input.document);
      const result = await client.query('INSERT INTO notes(id,user_id,title,document,folder_id) VALUES($1,$2,$3,$4,$5) RETURNING *', [randomUUID(), userId, input.title, JSON.stringify(input.document), input.folderId ?? null]);
      const note = mapNote(result.rows[0]); await this.version(client, note); return note;
    });
  }
  async update(userId: string, noteId: string, raw: unknown): Promise<Note> {
    const input = updateNoteSchema.parse(raw);
    return transaction(this.pool, async (client) => {
      const current = await this.lockNote(client, userId, noteId);
      this.checkRevision(current, input.baseRevision);
      await this.validateFolder(client, userId, input.folderId);
      if (input.document) await this.validateDocument(client, userId, input.document);
      const result = await client.query('UPDATE notes SET title=$1,document=$2,folder_id=$3,starred=$4,revision=revision+1,updated_at=now() WHERE id=$5 RETURNING *', [input.title ?? current.title, JSON.stringify(input.document ?? current.document), input.folderId === undefined ? current.folderId : input.folderId, input.starred ?? current.starred, noteId]);
      const note = mapNote(result.rows[0]); await this.version(client, note); return note;
    });
  }
  private async lockNote(client: PoolClient, userId: string, noteId: string, includeTrash = false): Promise<Note> {
    const result = await client.query(`SELECT * FROM notes WHERE id=$1 AND user_id=$2 ${includeTrash ? '' : 'AND deleted_at IS NULL'} FOR UPDATE`, [noteId, userId]);
    if (!result.rowCount) throw new DomainError('NOT_FOUND', '笔记不存在', 404);
    return mapNote(result.rows[0]);
  }
  private checkRevision(note: Note, expected: number) {
    if (note.revision !== expected) throw new DomainError('REVISION_CONFLICT', '笔记已有新内容，请重新加载后再操作', 409);
  }
  async createProposal(userId: string, noteId: string, raw: unknown): Promise<Proposal> {
    const input = proposalInputSchema.parse(raw);
    return transaction(this.pool, async (client) => {
      const note = await this.lockNote(client, userId, noteId);
      this.checkRevision(note, input.baseRevision);
      await this.validateDocument(client, userId, input.document);
      const result = await client.query('INSERT INTO proposals(id,user_id,note_id,base_revision,title,document,summary) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *', [randomUUID(), userId, noteId, input.baseRevision, input.title, JSON.stringify(input.document), input.summary]);
      return mapProposal(result.rows[0]);
    });
  }
  async acceptProposal(userId: string, proposalId: string, baseRevision: number): Promise<Note> {
    return transaction(this.pool, async (client) => {
      const result = await client.query('SELECT * FROM proposals WHERE id=$1 AND user_id=$2 FOR UPDATE', [proposalId, userId]);
      if (!result.rowCount) throw new DomainError('NOT_FOUND', '修改建议不存在', 404);
      const proposal = result.rows[0];
      if (Number(proposal.base_revision) !== baseRevision) throw new DomainError('REVISION_CONFLICT', '修改建议基准版本不匹配', 409);
      if (proposal.status === 'accepted') return proposal.accepted_note as Note;
      if (proposal.status !== 'pending' || new Date(proposal.expires_at).getTime() < Date.now()) throw new DomainError('PROPOSAL_UNAVAILABLE', '修改建议已拒绝或过期', 409);
      const current = await this.lockNote(client, userId, String(proposal.note_id));
      this.checkRevision(current, baseRevision);
      await this.validateDocument(client, userId, proposal.document as DocumentNode);
      const updated = await client.query('UPDATE notes SET title=$1,document=$2,revision=revision+1,updated_at=now() WHERE id=$3 RETURNING *', [proposal.title, JSON.stringify(proposal.document), proposal.note_id]);
      const note = mapNote(updated.rows[0]);
      await this.version(client, note);
      await client.query("UPDATE proposals SET status='accepted',accepted_note=$1 WHERE id=$2", [JSON.stringify(note), proposalId]);
      return note;
    });
  }
  async rejectProposal(userId: string, proposalId: string): Promise<Proposal> {
    return transaction(this.pool, async (client) => {
      const result = await client.query('SELECT * FROM proposals WHERE id=$1 AND user_id=$2 FOR UPDATE', [proposalId, userId]);
      if (!result.rowCount) throw new DomainError('NOT_FOUND', '修改建议不存在', 404);
      if (result.rows[0].status === 'accepted') throw new DomainError('PROPOSAL_UNAVAILABLE', '修改建议已应用', 409);
      const updated = await client.query("UPDATE proposals SET status='rejected' WHERE id=$1 RETURNING *", [proposalId]);
      return mapProposal(updated.rows[0]);
    });
  }
  async setTrash(userId: string, noteId: string, trashed: boolean): Promise<Note> {
    return transaction(this.pool, async (client) => {
      const current = await this.lockNote(client, userId, noteId, true);
      if (Boolean(current.deletedAt) === trashed) return current;
      const result = await client.query(`UPDATE notes SET deleted_at=${trashed ? 'now()' : 'NULL'},revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *`, [noteId]);
      const note = mapNote(result.rows[0]); await this.version(client, note); return note;
    });
  }
  async restoreVersion(userId: string, noteId: string, revision: number, baseRevision: number): Promise<Note> {
    return transaction(this.pool, async (client) => {
      const current = await this.lockNote(client, userId, noteId);
      this.checkRevision(current, baseRevision);
      const result = await client.query('SELECT title,document FROM note_versions WHERE note_id=$1 AND revision=$2', [noteId, revision]);
      if (!result.rowCount) throw new DomainError('NOT_FOUND', '历史版本不存在', 404);
      await this.validateDocument(client, userId, result.rows[0].document as DocumentNode);
      const updated = await client.query('UPDATE notes SET title=$1,document=$2,revision=revision+1,updated_at=now() WHERE id=$3 RETURNING *', [result.rows[0].title, JSON.stringify(result.rows[0].document), noteId]);
      const note = mapNote(updated.rows[0]); await this.version(client, note); return note;
    });
  }
}
