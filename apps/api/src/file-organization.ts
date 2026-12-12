import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { DomainError, type Note } from '../../../packages/core/src/index.ts';
import { mapNote, transaction, type NotesStore } from './store.ts';

const id = z.string().uuid();
const itemSchema = z.object({ id, baseRevision: z.number().int().positive() }).strict();
const batchSchema = z.object({
  action: z.enum(['move', 'trash', 'restore']),
  items: z.array(itemSchema).min(1).max(100).refine(items => new Set(items.map(item => item.id)).size === items.length, 'Duplicate notes'),
  folderId: id.nullable().optional(),
}).strict().refine(input => input.action === 'move' ? input.folderId !== undefined : input.folderId === undefined, 'A destination is required only for moves');

type FileOrganizationServices = { pool: Pool; store: NotesStore; requireUser(request: FastifyRequest): Promise<string> };
type BatchResult = { id: string; status: 'succeeded'; note: Note } | { id: string; status: 'failed'; code: string; error: string };

async function lockNote(client: PoolClient, userId: string, noteId: string, baseRevision: number) {
  const result = await client.query('SELECT * FROM notes WHERE id=$1 AND user_id=$2 FOR UPDATE', [noteId, userId]);
  if (!result.rowCount) throw new DomainError('NOT_FOUND', '笔记不存在', 404);
  const note = mapNote(result.rows[0]);
  if (note.revision !== baseRevision) throw new DomainError('REVISION_CONFLICT', '笔记已有新内容，请重新加载后再操作', 409);
  return note;
}

export async function assertMaterialName(client: PoolClient, userId: string, kind: 'note' | 'file', materialId: string, name: string, folderId: string | null) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-notes:material-names'),hashtext($1))", [userId]);
  const collision = await client.query(`SELECT id FROM notes WHERE user_id=$1 AND deleted_at IS NULL AND folder_id IS NOT DISTINCT FROM $2::uuid AND lower(title)=lower($3) AND NOT ($4='note' AND id=$5::uuid)
    UNION ALL SELECT id FROM library_files WHERE user_id=$1 AND deleted_at IS NULL AND folder_id IS NOT DISTINCT FROM $2::uuid AND lower(name)=lower($3) AND NOT ($4='file' AND id=$5::uuid) LIMIT 1`, [userId,folderId,name,kind,materialId]);
  if(collision.rowCount) throw new DomainError('NAME_CONFLICT','目标目录已有同名资料，请改名后再操作',409);
}

export function registerFileOrganization(app: FastifyInstance, { pool, requireUser }: FileOrganizationServices) {
  app.post('/api/materials/batch', async request => {
    const userId = await requireUser(request);
    const input = z.object({ action:z.enum(['move','trash','restore']),folderId:id.nullable().optional(),items: z.array(itemSchema.extend({ kind:z.enum(['note','file']) })).min(1).max(100).refine(items => new Set(items.map(item=>`${item.kind}:${item.id}`)).size===items.length) }).strict().refine(input=>input.action==='move'?input.folderId!==undefined:input.folderId===undefined,'A destination is required only for moves').parse(request.body);
    if(input.action==='move' && input.folderId===undefined) throw new DomainError('INVALID_BATCH','移动需要目标目录');
    const items=[];
    for(const item of input.items) {
      try {
        const updated=await transaction(pool,async client=>{
          await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-notes:material-names'),hashtext($1))",[userId]);
          const table=item.kind==='note'?'notes':'library_files';
          const row=(await client.query(`SELECT * FROM ${table} WHERE id=$1 AND user_id=$2 FOR UPDATE`,[item.id,userId])).rows[0];
          if(!row) throw new DomainError('NOT_FOUND','资料不存在',404);
          if(Number(row.revision)!==item.baseRevision) throw new DomainError('REVISION_CONFLICT','资料已更新，请重新加载',409);
          if(input.action==='move'&&row.deleted_at) throw new DomainError('MATERIAL_IN_TRASH','请先恢复资料',409);
          if(input.action==='move'&&input.folderId&&!(await client.query('SELECT id FROM folders WHERE id=$1 AND user_id=$2 FOR KEY SHARE',[input.folderId,userId])).rowCount) throw new DomainError('NOT_FOUND','目标目录不存在',404);
          if(input.action==='move'&&row.folder_id===input.folderId||input.action==='trash'&&row.deleted_at||input.action==='restore'&&!row.deleted_at) return row;
          if(input.action==='move'||input.action==='restore') await assertMaterialName(client,userId,item.kind,item.id,String(item.kind==='note'?row.title:row.name),input.action==='move'?input.folderId??null:row.folder_id);
          const next=(await client.query(`UPDATE ${table} SET ${input.action==='move'?'folder_id=$2':input.action==='trash'?'deleted_at=now()':'deleted_at=NULL'},revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *`,input.action==='move'?[item.id,input.folderId]:[item.id])).rows[0];
          if(item.kind==='note') await client.query('INSERT INTO note_versions(note_id,revision,title,document) VALUES($1,$2,$3,$4)',[next.id,next.revision,next.title,JSON.stringify(next.document)]);
          return next;
        });
        items.push({kind:item.kind,id:item.id,status:'succeeded',revision:Number(updated.revision)});
      }catch(error){items.push({kind:item.kind,id:item.id,status:'failed',code:error instanceof DomainError?error.code:'INTERNAL_ERROR',error:error instanceof DomainError?error.message:'此项未完成，请重试'});}
    }
    return {items};
  });
  app.patch('/api/folders/:id', async request => {
    const userId = await requireUser(request);
    const folderId = id.parse((request.params as { id: string }).id);
    const input = z.object({ name: z.string().trim().min(1).max(120).optional(), parentId: id.nullable().optional() }).strict().refine(input => input.name !== undefined || input.parentId !== undefined).parse(request.body);
    return transaction(pool, async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-notes:folders'),hashtext($1))", [userId]);
      const owned = await client.query('SELECT * FROM folders WHERE id=$1 AND user_id=$2 FOR UPDATE', [folderId, userId]);
      if (!owned.rowCount) throw new DomainError('NOT_FOUND', '文件夹不存在', 404);
      const parentId = input.parentId === undefined ? owned.rows[0].parent_id as string | null : input.parentId;
      if (parentId) {
        if (!(await client.query('SELECT id FROM folders WHERE id=$1 AND user_id=$2 FOR KEY SHARE', [parentId, userId])).rowCount) throw new DomainError('NOT_FOUND', '目标文件夹不存在', 404);
        const cycle = await client.query(`WITH RECURSIVE ancestors AS (
          SELECT id,parent_id FROM folders WHERE id=$1 AND user_id=$2
          UNION
          SELECT f.id,f.parent_id FROM folders f JOIN ancestors a ON f.id=a.parent_id WHERE f.user_id=$2
        ) SELECT id FROM ancestors WHERE id=$3`, [parentId, userId, folderId]);
        if (cycle.rowCount) throw new DomainError('FOLDER_CYCLE', '不能将文件夹移到自身或其子文件夹中', 409);
      }
      const updated = await client.query('UPDATE folders SET name=$1,parent_id=$2 WHERE id=$3 RETURNING id,name,parent_id', [input.name ?? owned.rows[0].name, parentId, folderId]);
      const row = updated.rows[0];
      return { id: row.id as string, name: row.name as string, parentId: row.parent_id as string | null };
    });
  });
  app.post('/api/notes/batch', async request => {
    const userId = await requireUser(request);
    const input = batchSchema.parse(request.body);
    const items: BatchResult[] = [];
    for (const item of input.items) {
      try {
        const note = await transaction(pool, async client => {
          await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-notes:material-names'),hashtext($1))", [userId]);
          const current = await lockNote(client, userId, item.id, item.baseRevision);
          if (input.action === 'move' && current.deletedAt) throw new DomainError('NOTE_IN_TRASH', '请先恢复笔记再移动', 409);
          if (input.action === 'move' && input.folderId && !(await client.query('SELECT id FROM folders WHERE id=$1 AND user_id=$2 FOR KEY SHARE', [input.folderId, userId])).rowCount) throw new DomainError('NOT_FOUND', '目标文件夹不存在', 404);
          if (input.action === 'move' && current.folderId === input.folderId || input.action === 'trash' && current.deletedAt || input.action === 'restore' && !current.deletedAt) return current;
          if(input.action==='move'||input.action==='restore') await assertMaterialName(client,userId,'note',item.id,current.title,input.action==='move'?input.folderId??null:current.folderId);
          const result = await client.query(`UPDATE notes SET ${input.action === 'move' ? 'folder_id=$2' : input.action === 'trash' ? 'deleted_at=now()' : 'deleted_at=NULL'},revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *`, input.action === 'move' ? [item.id, input.folderId] : [item.id]);
          const updated = mapNote(result.rows[0]);
          await client.query('INSERT INTO note_versions(note_id,revision,title,document) VALUES($1,$2,$3,$4)', [updated.id, updated.revision, updated.title, JSON.stringify(updated.document)]);
          return updated;
        });
        items.push({ id: item.id, status: 'succeeded', note });
      } catch (error) {
        items.push({ id: item.id, status: 'failed', code: error instanceof DomainError ? error.code : 'INTERNAL_ERROR', error: error instanceof DomainError ? error.message : '此项暂时无法完成，请稍后重试' });
      }
    }
    return { items };
  });
  app.delete('/api/notes/:id/permanent', async request => {
    const userId = await requireUser(request);
    const noteId = id.parse((request.params as { id: string }).id);
    const { baseRevision } = itemSchema.omit({ id: true }).parse(request.body);
    return transaction(pool, async client => {
      await client.query(`SELECT id FROM agent_conversations WHERE user_id=$2 AND (
        note_id=$1 OR id IN (SELECT conversation_id FROM agent_messages WHERE saved_note_id=$1 OR proposal_id IN (SELECT id FROM proposals WHERE note_id=$1))
      ) ORDER BY id FOR UPDATE`, [noteId, userId]);
      const current = await lockNote(client, userId, noteId, baseRevision);
      if (!current.deletedAt) throw new DomainError('NOTE_NOT_IN_TRASH', '只能永久删除回收站中的笔记', 409);
      const active = await client.query("SELECT m.id FROM agent_messages m JOIN agent_conversations c ON c.id=m.conversation_id WHERE c.note_id=$1 AND c.user_id=$2 AND m.status='running' AND m.role='assistant'", [noteId, userId]);
      if (active.rowCount) throw new DomainError('NOTE_IN_USE', '笔记仍有正在进行的 AI 任务，请停止或等待完成后再永久删除', 409);
      await client.query('UPDATE agent_messages SET proposal_id=NULL WHERE proposal_id IN (SELECT id FROM proposals WHERE note_id=$1)', [noteId]);
      await client.query('UPDATE agent_messages SET saved_note_id=NULL WHERE saved_note_id=$1', [noteId]);
      await client.query('UPDATE agent_conversations SET note_id=NULL WHERE note_id=$1 AND user_id=$2', [noteId, userId]);
      await client.query('DELETE FROM proposals WHERE note_id=$1', [noteId]);
      await client.query('DELETE FROM note_versions WHERE note_id=$1', [noteId]);
      await client.query('DELETE FROM notes WHERE id=$1 AND user_id=$2', [noteId, userId]);
      return { ok: true };
    });
  });
}
