import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { DomainError, type MemorySuggestion, type MemoryUpdateResult } from '../../../packages/core/src/index.ts';
import { transaction } from './store.ts';

export type PersonalMemory = { id: string; key: string; value: string; revision: number; createdAt: string; updatedAt: string };
type MemoryInput = { key: string; value: string };
const inputSchema = z.object({ key: z.string().trim().min(1).max(80), value: z.string().trim().min(1).max(1000) }).strict();
const revisionSchema = z.number().int().positive();
const sensitiveLabel = /^(?:(?:[a-z0-9]+[ _-])|\p{Script=Han})*(?:api[ _-]?key|access[ _-]?token|auth[ _-]?token|token|secret|password|密码|口令|密钥|访问令牌|认证令牌)$/iu;
const sensitiveContent = /(?:api[ _-]?key|access[ _-]?token|auth[ _-]?token|token|secret|password|密码|口令|密钥|访问令牌|认证令牌)\s*[:=：]\s*\S+|\bauthorization\s*:\s*bearer\s+\S+|\bsk-(?:ant-)?[a-z0-9_-]{16,}|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/i;
const iso = (value: unknown) => value instanceof Date ? value.toISOString() : String(value);
function mapMemory(row: Record<string, unknown>): PersonalMemory {
  return { id: String(row.id), key: String(row.key), value: String(row.value), revision: Number(row.revision), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) };
}
function validateInput(input: MemoryInput) {
  const parsed = inputSchema.parse(input);
  if (sensitiveLabel.test(parsed.key) || sensitiveContent.test(`${parsed.key}\n${parsed.value}`)) throw new DomainError('MEMORY_SENSITIVE', '个人记忆不能保存密码、访问令牌或密钥');
  return parsed;
}
function keyConflict(reason: unknown): never {
  if (reason && typeof reason === 'object' && 'code' in reason && reason.code === '23505') throw new DomainError('MEMORY_KEY_CONFLICT', '已有同名记忆，请编辑现有记忆', 409);
  throw reason;
}

const updateResult = (status: MemoryUpdateResult['status'], operation: MemoryUpdateResult['operation'], message: string, extra: Partial<MemoryUpdateResult> = {}): MemoryUpdateResult => ({ status, operation, message, ...extra });

/**
 * Applies one model memory update inside the caller's reply-commit transaction.
 * Expected business rejections become recorded skipped/unchanged results so the
 * assistant reply itself is never lost; unexpected database failures propagate
 * and roll back atomically with the message and checkpoint.
 */
export async function applyAutomaticPersonalMemory(client: PoolClient, userId: string, suggestion: MemorySuggestion): Promise<MemorySuggestion> {
  const action = suggestion.action ?? 'save';
  const base = { action, key: suggestion.key, value: suggestion.value, reason: suggestion.reason };
  let parsed: MemoryInput;
  try {
    parsed = validateInput({ key: suggestion.key, value: suggestion.value });
  } catch (reason) {
    if (reason instanceof DomainError && reason.code === 'MEMORY_SENSITIVE') {
      return {
        action,
        key: '敏感信息',
        value: '（已拦截，未写入个人记忆）',
        reason: '涉及密码、访问令牌或密钥的内容不会自动保存',
        result: updateResult('skipped', 'skipped', '涉及密码、访问令牌或密钥，未自动保存到个人记忆', { code: reason.code }),
      };
    }
    throw reason;
  }
  await client.query('SELECT pg_advisory_xact_lock(641928,hashtext($1))', [userId]);
  const existingResult = await client.query('SELECT * FROM personal_memories WHERE user_id=$1 AND key=$2 FOR UPDATE', [userId, parsed.key]);
  const existing = existingResult.rows[0] ? mapMemory(existingResult.rows[0]) : null;
  if (action === 'delete') {
    if (!existing) return { ...base, result: updateResult('unchanged', 'unchanged', '当前个人记忆中没有这条记忆，未执行删除') };
    if (existing.value !== parsed.value) {
      return { ...base, result: updateResult('skipped', 'skipped', '个人记忆内容与请求不一致，未自动删除，请在个人记忆管理中核对', { code: 'MEMORY_CONTENT_CHANGED' }) };
    }
    await client.query('DELETE FROM personal_memories WHERE id=$1', [existing.id]);
    return { ...base, result: updateResult('applied', 'deleted', '已自动从个人记忆删除', { previousValue: existing.value }) };
  }
  if (!existing) {
    const count = await client.query('SELECT count(*)::int AS count FROM personal_memories WHERE user_id=$1', [userId]);
    if (Number(count.rows[0].count) >= 100) {
      return { ...base, result: updateResult('skipped', 'skipped', '个人记忆已达 100 条，未自动保存，请在个人记忆管理中整理', { code: 'MEMORY_LIMIT' }) };
    }
    await client.query('INSERT INTO personal_memories(id,user_id,key,value) VALUES($1,$2,$3,$4)', [randomUUID(), userId, parsed.key, parsed.value]);
    return { ...base, result: updateResult('applied', 'created', '已自动保存到个人记忆') };
  }
  if (existing.value === parsed.value) {
    return { ...base, result: updateResult('unchanged', 'unchanged', '这条个人记忆已是最新内容，无需更改') };
  }
  await client.query('UPDATE personal_memories SET value=$2,revision=revision+1,updated_at=now() WHERE id=$1', [existing.id, parsed.value]);
  return { ...base, result: updateResult('applied', 'updated', '已自动更新这条个人记忆', { previousValue: existing.value }) };
}

export async function migratePersonalMemory(pool: Pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS personal_memories (
      id uuid PRIMARY KEY,
      user_id text NOT NULL,
      key text NOT NULL,
      value text NOT NULL,
      revision integer NOT NULL DEFAULT 1,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(user_id,key)
    );
  `);
}

export class PersonalMemoryStore {
  constructor(readonly pool: Pool) {}

  async list(userId: string): Promise<PersonalMemory[]> {
    const result = await this.pool.query('SELECT * FROM personal_memories WHERE user_id=$1 ORDER BY updated_at DESC,id LIMIT 100', [userId]);
    return result.rows.map(mapMemory);
  }

  async create(userId: string, input: MemoryInput): Promise<PersonalMemory> {
    const parsed = validateInput(input);
    try {
      return await transaction(this.pool, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(641928,hashtext($1))', [userId]);
        const existing = await client.query('SELECT key FROM personal_memories WHERE user_id=$1', [userId]);
        if (existing.rows.some((row) => row.key === parsed.key)) throw new DomainError('MEMORY_KEY_CONFLICT', '已有同名记忆，请编辑现有记忆', 409);
        if (existing.rowCount! >= 100) throw new DomainError('MEMORY_LIMIT', '个人记忆已达 100 条，请先整理或删除旧记忆', 409);
        const result = await client.query('INSERT INTO personal_memories(id,user_id,key,value) VALUES($1,$2,$3,$4) RETURNING *', [randomUUID(), userId, parsed.key, parsed.value]);
        return mapMemory(result.rows[0]);
      });
    } catch (reason) { return keyConflict(reason); }
  }

  private async owned(client: PoolClient, userId: string, id: string, baseRevision: number) {
    const result = await client.query('SELECT * FROM personal_memories WHERE id=$1 AND user_id=$2 FOR UPDATE', [z.string().uuid().parse(id), userId]);
    if (!result.rowCount) throw new DomainError('NOT_FOUND', '个人记忆不存在', 404);
    if (Number(result.rows[0].revision) !== baseRevision) throw new DomainError('REVISION_CONFLICT', '个人记忆已有新版本，请刷新后再操作', 409);
  }

  async update(userId: string, id: string, input: MemoryInput & { baseRevision: number }): Promise<PersonalMemory> {
    const parsed = validateInput({ key: input.key, value: input.value });
    const baseRevision = revisionSchema.parse(input.baseRevision);
    try {
      return await transaction(this.pool, async (client) => {
        await this.owned(client, userId, id, baseRevision);
        const result = await client.query('UPDATE personal_memories SET key=$2,value=$3,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *', [id, parsed.key, parsed.value]);
        return mapMemory(result.rows[0]);
      });
    } catch (reason) { return keyConflict(reason); }
  }

  async delete(userId: string, id: string, baseRevision: number): Promise<void> {
    revisionSchema.parse(baseRevision);
    await transaction(this.pool, async (client) => {
      await this.owned(client, userId, id, baseRevision);
      await client.query('DELETE FROM personal_memories WHERE id=$1', [id]);
    });
  }

  async search(userId: string, query: string): Promise<PersonalMemory[]> {
    const input = z.string().trim().min(1).max(160).parse(query);
    const terms = [...new Set(input.split(/[\s,，。！？!?;；]+/u).filter(Boolean))];
    const patterns = terms.map((term) => `%${term.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`);
    const result = await this.pool.query(`
      SELECT memory.* FROM personal_memories memory
      CROSS JOIN LATERAL (
        SELECT count(*) AS matches FROM unnest($2::text[]) AS pattern
        WHERE lower(memory.key || ' ' || memory.value) LIKE pattern ESCAPE '\\'
      ) relevance
      WHERE memory.user_id=$1 AND relevance.matches>0
      ORDER BY relevance.matches DESC,memory.updated_at DESC,memory.id LIMIT 5
    `, [userId, patterns]);
    return result.rows.map(mapMemory);
  }
}
