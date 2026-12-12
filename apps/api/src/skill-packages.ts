import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { DomainError } from '../../../packages/core/src/index.ts';
import { transaction } from './store.ts';

const uuid = z.string().uuid();
const toolName = z.string().regex(/^[a-z][a-z0-9_]{0,79}$/);
const manifestSchema = z.object({
  name: z.string().trim().min(1).max(120), instructions: z.string().trim().min(1).max(20_000),
  engines: z.array(z.enum(['langchain', 'deepagents'])).min(1).max(2).default(['langchain']),
  requiresTools: z.array(toolName).max(40).default([]), automatic: z.boolean().default(false),
  matchTerms: z.array(z.string().trim().min(2).max(60)).max(10).default([]),
}).strict();
const resourceSchema = z.object({ path: z.string().min(1).max(180), content: z.string().max(180_000), sha256: z.string().regex(/^[a-f0-9]{64}$/), encoding: z.enum(['utf8', 'base64']).default('utf8') }).strict();
const packageSchema = z.object({ format: z.literal('ai-notes-skill-package'), version: z.literal(1), manifest: manifestSchema, resources: z.array(resourceSchema).max(30).default([]) }).strict();
export type SkillContentPackage = z.output<typeof packageSchema>;
export type ValidatedSkillPackage = SkillContentPackage & { hash: string };
export type SkillPackageSnapshot = { name: string; instructions: string; requiresTools:string[]; packageId: string; packageHash: string; resources: SkillContentPackage['resources'] };
export type SkillPackageSummary = { id: string; name: string; hash: string; revision: number; installed: boolean; enabled: boolean; automatic: boolean; availability: { available: boolean; reasons: string[] }; updatedAt: string };
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
export function validateSkillPackage(input: unknown): ValidatedSkillPackage {
  const parsed = packageSchema.parse(input);
  const paths = new Set<string>(); let bytes = Buffer.byteLength(parsed.manifest.instructions);
  for (const resource of parsed.resources) {
    const parts = resource.path.split('/');
    if (!['references', 'assets'].includes(parts[0]) || parts.length < 2 || parts.some(part => !part || part === '.' || part === '..') || /[\\\p{Cc}]/u.test(resource.path) || !/\.(txt|md|json|csv|svg|png|jpg|jpeg|webp)$/i.test(resource.path) || paths.has(resource.path)) throw new DomainError('INVALID_SKILL_PACKAGE', 'Skill 资源路径、类型或重复条目无效');
    paths.add(resource.path);
    const raw = resource.encoding === 'base64' ? Buffer.from(resource.content, 'base64') : Buffer.from(resource.content);
    if (resource.encoding === 'base64' && raw.toString('base64') !== resource.content) throw new DomainError('INVALID_SKILL_PACKAGE', 'Skill 资源编码无效');
    if (raw.byteLength > 128_000 || digest(raw) !== resource.sha256) throw new DomainError('INVALID_SKILL_PACKAGE', 'Skill 资源超限或校验和不匹配');
    bytes += raw.byteLength;
  }
  if (bytes > 512_000) throw new DomainError('INVALID_SKILL_PACKAGE', 'Skill 包内容不能超过 512 KB');
  parsed.resources.sort((a, b) => a.path.localeCompare(b.path));
  parsed.manifest.requiresTools = [...new Set(parsed.manifest.requiresTools)].sort();
  parsed.manifest.engines = [...new Set(parsed.manifest.engines)].sort();
  return { ...parsed, hash: digest(JSON.stringify(parsed)) };
}
export function skillAvailability(manifest: SkillContentPackage['manifest'], tools: readonly string[], engine = 'langchain') {
  const reasons = [...(!manifest.engines.includes(engine as 'langchain' | 'deepagents') ? [`当前引擎不受支持：${engine}`] : []), ...manifest.requiresTools.filter(name => !tools.includes(name)).map(name => `本轮工具不可用：${name}`)];
  return { available: reasons.length === 0, reasons };
}
export async function migrateSkillPackages(pool: Pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS skill_package_definitions (
    id uuid PRIMARY KEY,user_id text NOT NULL,name text NOT NULL,hash text NOT NULL,revision integer NOT NULL DEFAULT 1,updated_at timestamptz NOT NULL DEFAULT now(),UNIQUE(user_id,id)
  ); CREATE TABLE IF NOT EXISTS skill_package_versions (
    user_id text NOT NULL,package_id uuid NOT NULL,hash text NOT NULL,content jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(user_id,package_id,hash),FOREIGN KEY(user_id,package_id) REFERENCES skill_package_definitions(user_id,id)
  ); CREATE TABLE IF NOT EXISTS skill_package_installations (
    user_id text NOT NULL,package_id uuid NOT NULL,hash text NOT NULL,enabled boolean NOT NULL DEFAULT true,automatic boolean NOT NULL DEFAULT false,PRIMARY KEY(user_id,package_id),FOREIGN KEY(user_id,package_id,hash) REFERENCES skill_package_versions(user_id,package_id,hash)
  );`);
}
type Definition = { id: string; user_id: string; name: string; hash: string; revision: number; updated_at: Date };
export class SkillPackageStore {
  constructor(readonly pool: Pool) {}
  private async owned(client: PoolClient, userId: string, id: string, revision?: number) {
    const found = await client.query<Definition>('SELECT * FROM skill_package_definitions WHERE id=$1 AND user_id=$2 FOR UPDATE', [uuid.parse(id), userId]);
    if (!found.rowCount) throw new DomainError('NOT_FOUND', '个人 Skill 包不存在', 404);
    const row = found.rows[0];
    if (revision !== undefined && Number(row.revision) !== revision) throw new DomainError('REVISION_CONFLICT', 'Skill 包或安装状态已更新，请刷新后重试', 409);
    return row;
  }
  async import(userId: string, input: unknown) {
    const value = validateSkillPackage(input);
    return transaction(this.pool, async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('ai-notes:skill-packages'),hashtext($1))", [userId]);
      const count = await client.query('SELECT count(*)::int AS count FROM skill_package_definitions WHERE user_id=$1', [userId]);
      if (Number(count.rows[0].count) >= 100) throw new DomainError('SKILL_LIMIT', '个人 Skill 包最多 100 个', 409);
      const id = randomUUID();
      await client.query('INSERT INTO skill_package_definitions(id,user_id,name,hash) VALUES($1,$2,$3,$4)', [id, userId, value.manifest.name, value.hash]);
      await client.query('INSERT INTO skill_package_versions(user_id,package_id,hash,content) VALUES($1,$2,$3,$4)', [userId, id, value.hash, JSON.stringify(value)]);
      return { id, name: value.manifest.name, hash: value.hash, revision: 1, installed: false };
    });
  }
  async install(userId: string, id: string) {
    return transaction(this.pool, async client => {
      const row = await this.owned(client, userId, id);
      const inserted = await client.query('INSERT INTO skill_package_installations(user_id,package_id,hash) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING package_id', [userId, id, row.hash]);
      if (inserted.rowCount) await client.query('UPDATE skill_package_definitions SET revision=revision+1,updated_at=now() WHERE id=$1', [id]);
      return { id, revision: Number(row.revision) + (inserted.rowCount ? 1 : 0), hash: row.hash };
    });
  }
  async update(userId: string, id: string, revision: number, input: unknown) {
    const value = validateSkillPackage(input);
    return transaction(this.pool, async client => {
      await this.owned(client, userId, id, revision);
      await client.query('INSERT INTO skill_package_versions(user_id,package_id,hash,content) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING', [userId, id, value.hash, JSON.stringify(value)]);
      await client.query('UPDATE skill_package_definitions SET name=$2,hash=$3,revision=revision+1,updated_at=now() WHERE id=$1', [id, value.manifest.name, value.hash]);
      await client.query('UPDATE skill_package_installations SET hash=$3 WHERE user_id=$1 AND package_id=$2', [userId, id, value.hash]);
      return { id, revision: revision + 1, hash: value.hash };
    });
  }
  async configure(userId: string, id: string, revision: number, enabled: boolean, automatic = false) {
    return transaction(this.pool, async client => {
      const row = await this.owned(client, userId, id, revision);
      const found = await client.query('SELECT v.content FROM skill_package_installations i JOIN skill_package_versions v ON v.user_id=i.user_id AND v.package_id=i.package_id AND v.hash=i.hash WHERE i.user_id=$1 AND i.package_id=$2', [userId, id]);
      if (!found.rowCount) throw new DomainError('SKILL_NOT_INSTALLED', '请先安装 Skill 包', 409);
      const value = found.rows[0].content as ValidatedSkillPackage;
      if (automatic && !value.manifest.automatic) throw new DomainError('SKILL_UNAVAILABLE', '此包不允许自动匹配', 409);
      await client.query('UPDATE skill_package_installations SET enabled=$3,automatic=$4 WHERE user_id=$1 AND package_id=$2', [userId, id, enabled, automatic]);
      await client.query('UPDATE skill_package_definitions SET revision=revision+1,updated_at=now() WHERE id=$1', [id]);
      return { id, revision: revision + 1, hash: row.hash };
    });
  }
  async uninstall(userId: string, id: string, revision: number) {
    await transaction(this.pool, async client => {
      await this.owned(client, userId, id, revision);
      const removed = await client.query('DELETE FROM skill_package_installations WHERE user_id=$1 AND package_id=$2', [userId, id]);
      if (removed.rowCount) await client.query('UPDATE skill_package_definitions SET revision=revision+1,updated_at=now() WHERE id=$1', [id]);
    });
  }
  async snapshot(userId: string, id: string, tools: string[] = [], engine = 'langchain'): Promise<SkillPackageSnapshot> {
    const found = await this.pool.query('SELECT d.id,i.enabled,i.hash,v.content FROM skill_package_definitions d LEFT JOIN skill_package_installations i ON i.user_id=d.user_id AND i.package_id=d.id LEFT JOIN skill_package_versions v ON v.user_id=i.user_id AND v.package_id=i.package_id AND v.hash=i.hash WHERE d.user_id=$1 AND d.id=$2', [userId, uuid.parse(id)]);
    if (!found.rowCount) throw new DomainError('NOT_FOUND', '个人 Skill 包不存在', 404);
    const row = found.rows[0];
    if (!row.hash) throw new DomainError('SKILL_NOT_INSTALLED', '请先安装 Skill 包', 409);
    if (!row.enabled) throw new DomainError('SKILL_DISABLED', '此 Skill 包已停用', 409);
    const value = row.content as ValidatedSkillPackage;
    const availability = skillAvailability(value.manifest, tools, engine);
    if (!availability.available) throw new DomainError('SKILL_UNAVAILABLE', availability.reasons.join('；'), 409);
    return { name: value.manifest.name, instructions: value.manifest.instructions, requiresTools:[...value.manifest.requiresTools], packageId: id, packageHash: row.hash as string, resources: value.resources };
  }
  async list(userId: string, tools: string[] = [], engine = 'langchain'): Promise<SkillPackageSummary[]> {
    const rows = await this.pool.query('SELECT d.*,i.enabled,i.automatic,i.hash AS installed_hash,v.content FROM skill_package_definitions d LEFT JOIN skill_package_installations i ON i.user_id=d.user_id AND i.package_id=d.id JOIN skill_package_versions v ON v.user_id=d.user_id AND v.package_id=d.id AND v.hash=d.hash WHERE d.user_id=$1 ORDER BY d.updated_at DESC,d.id LIMIT 100', [userId]);
    return rows.rows.map(row => ({ id: String(row.id), name: String(row.name), hash: String(row.hash), revision: Number(row.revision), installed: !!row.installed_hash, enabled: row.enabled === true, automatic: row.automatic === true, availability: skillAvailability((row.content as ValidatedSkillPackage).manifest, tools, engine), updatedAt: new Date(row.updated_at as Date).toISOString() }));
  }
  async export(userId: string, id: string, hash?: string) {
    const found = await this.pool.query('SELECT v.content FROM skill_package_definitions d JOIN skill_package_versions v ON v.user_id=d.user_id AND v.package_id=d.id AND v.hash=coalesce($3,d.hash) WHERE d.user_id=$1 AND d.id=$2', [userId, uuid.parse(id), hash ?? null]);
    if (!found.rowCount) throw new DomainError('NOT_FOUND', 'Skill 包版本不存在', 404);
    const { hash: identity, ...value } = found.rows[0].content as ValidatedSkillPackage;
    void identity;
    return value;
  }
  async match(userId: string, query: string, tools: string[], engine = 'langchain'): Promise<SkillPackageSnapshot | undefined> {
    const found = await this.pool.query('SELECT i.package_id,v.content FROM skill_package_installations i JOIN skill_package_versions v ON v.user_id=i.user_id AND v.package_id=i.package_id AND v.hash=i.hash WHERE i.user_id=$1 AND i.enabled=true AND i.automatic=true ORDER BY i.package_id LIMIT 100', [userId]);
    const matched = found.rows.filter(row => {
      const value = row.content as ValidatedSkillPackage;
      return value.manifest.automatic && value.manifest.matchTerms.some(term => query.toLocaleLowerCase().includes(term.toLocaleLowerCase())) && skillAvailability(value.manifest, tools, engine).available;
    });
    return matched.length === 1 ? this.snapshot(userId, String(matched[0].package_id), tools, engine) : undefined;
  }
}
export function registerSkillPackageRoutes(app: FastifyInstance, { pool, requireUser, tools = [], engine = 'langchain' }: { pool: Pool; requireUser(request: FastifyRequest): Promise<string>; tools?: string[] | ((userId: string) => Promise<string[]>); engine?: string }) {
  const store = new SkillPackageStore(pool);
  const params = (request: FastifyRequest) => uuid.parse((request.params as { id: string }).id);
  app.get('/api/skill-packages', async request => {
    const userId = await requireUser(request);
    return store.list(userId, typeof tools === 'function' ? await tools(userId) : tools, engine);
  });
  app.post('/api/skill-packages/import', async (request, reply) => reply.code(201).send(await store.import(await requireUser(request), request.body)));
  app.post('/api/skill-packages/:id/install', async request => store.install(await requireUser(request), params(request)));
  app.patch('/api/skill-packages/:id', async request => {
    const userId = await requireUser(request); const input = z.object({ baseRevision: z.number().int().positive(), package: packageSchema }).strict().parse(request.body);
    return store.update(userId, params(request), input.baseRevision, input.package);
  });
  app.patch('/api/skill-packages/:id/installation', async request => {
    const userId = await requireUser(request); const input = z.object({ baseRevision: z.number().int().positive(), enabled: z.boolean(), automatic: z.boolean().default(false) }).strict().parse(request.body);
    return store.configure(userId, params(request), input.baseRevision, input.enabled, input.automatic);
  });
  app.delete('/api/skill-packages/:id/installation', async (request, reply) => {
    const userId = await requireUser(request); const { baseRevision } = z.object({ baseRevision: z.number().int().positive() }).strict().parse(request.body);
    await store.uninstall(userId, params(request), baseRevision); return reply.code(204).send();
  });
  app.get('/api/skill-packages/:id/export', async request => store.export(await requireUser(request), params(request), z.object({ hash: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict().parse(request.query).hash));
}
