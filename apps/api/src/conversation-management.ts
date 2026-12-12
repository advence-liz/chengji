import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { DomainError } from '../../../packages/core/src/index.ts';
import { mapConversation } from './conversation-store.ts';
import { transaction } from './store.ts';

const version = z.object({ baseUpdatedAt: z.string().datetime({ offset: true }) }).strict();
export function registerConversationManagementRoutes(app: FastifyInstance, { pool, requireUser }: { pool: Pool; requireUser(request: FastifyRequest): Promise<string> }) {
  for (const method of ['PATCH', 'DELETE'] as const) app.route({ method, url: '/api/conversations/:id', handler: async (request, reply) => {
    const userId = await requireUser(request);
    const id = z.string().uuid().parse((request.params as { id: string }).id);
    const input = method === 'PATCH' ? version.extend({ title: z.string().trim().min(1).max(160) }).parse(request.body) : version.parse(request.body);
    const updated = await transaction(pool, async client => {
      const found = await client.query(`SELECT *,updated_at=$3::timestamptz AS current FROM agent_conversations WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE`, [id, userId, input.baseUpdatedAt]);
      if (!found.rowCount) throw new DomainError('NOT_FOUND', '对话不存在', 404);
      if (!found.rows[0].current) throw new DomainError('REVISION_CONFLICT', '对话已更新，请刷新历史后重试', 409);
      if (method === 'DELETE') {
        const active = await client.query(`SELECT 1 FROM agent_messages WHERE conversation_id=$1 AND status='running' AND lease_expires_at>now()
          UNION ALL SELECT 1 FROM background_tasks WHERE conversation_id=$1 AND user_id=$2 AND status IN ('queued','running') LIMIT 1`, [id, userId]);
        if (active.rowCount) throw new DomainError('CONVERSATION_BUSY', '请先停止或完成此对话的任务，再删除对话', 409);
        const runs = (await client.query("SELECT to_regclass('public.agent_runs') AS name")).rows[0].name;
        if (runs && (await client.query("SELECT 1 FROM agent_runs WHERE conversation_id=$1 AND user_id=$2 AND status IN ('queued','running','waiting_approval','waiting_input','unknown') LIMIT 1", [id, userId])).rowCount) throw new DomainError('CONVERSATION_BUSY', '此对话有待确认或未结束任务，请先处理后再删除', 409);
      }
      const result = await client.query(`UPDATE agent_conversations SET title=$3,deleted_at=${method === 'DELETE' ? 'now()' : 'NULL'},updated_at=GREATEST(clock_timestamp(),updated_at+interval '1 microsecond') WHERE id=$1 AND user_id=$2 RETURNING *,to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_time`, [id, userId, 'title' in input ? input.title : found.rows[0].title]);
      return mapConversation(result.rows[0]);
    });
    return method === 'DELETE' ? reply.code(204).send() : updated;
  } });
}
