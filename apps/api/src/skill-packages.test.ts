import { createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { z } from 'zod';
import { DomainError } from '../../../packages/core/src/index.ts';
import { ToolRegistry } from '../../../packages/agent/src/tool-registry.ts';
import { RuntimeManagementStore, migrateRuntimeManagement } from './runtime-management.ts';
import { migrateSkillPackages, registerSkillPackageRoutes, SkillPackageStore, validateSkillPackage } from './skill-packages.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const contentPackage = (instructions = '比较观点并附来源。', tools: string[] = []) => ({ format: 'ai-notes-skill-package', version: 1, manifest: { name: '比较方法', instructions, engines: ['langchain'], requiresTools: tools, automatic: false, matchTerms: ['比较'] }, resources: [{ path: 'references/method.txt', content: '先列观点，再找差异。', sha256: hash('先列观点，再找差异。') }] });
let db: PGlite; let pool: Pool; let store: SkillPackageStore;
beforeAll(async () => { db = new PGlite(); await db.waitReady; pool = new Pool({ ...createPgConfig(db), max: 1 }); await migrateSkillPackages(pool); store = new SkillPackageStore(pool); });
afterAll(async () => { await pool?.end(); await db?.close(); });
it('validates deterministic content identity including resource bytes and preserves content as data', () => {
  const first = validateSkillPackage(contentPackage());
  expect(first.hash).toMatch(/^[a-f0-9]{64}$/);
  expect(validateSkillPackage(contentPackage()).hash).toBe(first.hash);
  expect(validateSkillPackage(contentPackage('新方法')).hash).not.toBe(first.hash);
  expect(first.resources[0].content).toBe('先列观点，再找差异。');
});
it('rejects traversal, symlink-like fields, executable resources, wrong hashes and oversized content', () => {
  const base = contentPackage();
  for (const path of ['../escape', '/absolute', 'assets/../../escape', 'references\\escape', 'scripts/run.js', 'assets/link/..']) expect(() => validateSkillPackage({ ...base, resources: [{ ...base.resources[0], path }] })).toThrow();
  expect(() => validateSkillPackage({ ...base, resources: [{ ...base.resources[0], target: '/private' }] })).toThrow();
  expect(() => validateSkillPackage({ ...base, resources: [{ ...base.resources[0], sha256: '0'.repeat(64) }] })).toThrow();
  expect(() => validateSkillPackage({ ...base, resources: [{ ...base.resources[0], content: 'x'.repeat(300_000) }] })).toThrow();
});
it('separates definition from installation and keeps selected snapshots immutable through updates and uninstall', async () => {
  const definition = await store.import('owner', contentPackage());
  await expect(store.snapshot('owner', definition.id)).rejects.toMatchObject({ code: 'SKILL_NOT_INSTALLED' });
  const installed = await store.install('owner', definition.id);
  const snapshot = await store.snapshot('owner', definition.id);
  expect(snapshot).toMatchObject({ name: '比较方法', instructions: '比较观点并附来源。', packageHash: installed.hash });
  const next = await store.update('owner', definition.id, installed.revision, contentPackage('新版方法'));
  expect((await store.snapshot('owner', definition.id)).instructions).toBe('新版方法');
  expect(snapshot.instructions).toBe('比较观点并附来源。');
  await store.uninstall('owner', definition.id, next.revision);
  await expect(store.snapshot('owner', definition.id)).rejects.toMatchObject({ code: 'SKILL_NOT_INSTALLED' });
  expect(snapshot.resources).toHaveLength(1);
});
it('retains old effective content after invalid updates and rejects stale conflicts and foreign ownership', async () => {
  const definition = await store.import('owner', contentPackage()); const installed = await store.install('owner', definition.id);
  await expect(store.update('owner', definition.id, installed.revision, { ...contentPackage(), resources: [{ path: '../escape', content: 'bad', sha256: hash('bad') }] })).rejects.toThrow();
  expect((await store.snapshot('owner', definition.id)).packageHash).toBe(installed.hash);
  const changed = await store.configure('owner', definition.id, installed.revision, false);
  await expect(store.snapshot('owner', definition.id)).rejects.toMatchObject({ code: 'SKILL_DISABLED' });
  await expect(store.configure('owner', definition.id, installed.revision, true)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
  await expect(store.install('stranger', definition.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await store.configure('owner', definition.id, changed.revision, true);
});
it('checks required capabilities without granting tools or allowing implicit invocation by default', async () => {
  const definition = await store.import('owner', contentPackage('查阅资料。', ['read_file'])); await store.install('owner', definition.id);
  await expect(store.snapshot('owner', definition.id, [])).rejects.toMatchObject({ code: 'SKILL_UNAVAILABLE' });
  expect((await store.snapshot('owner', definition.id, ['read_file'])).packageHash).toBe(definition.hash);
});
it('requires both package permission and installation opt-in for automatic matching, ignores ambiguous matches', async () => {
  const disabled = await store.import('matcher', contentPackage()); const installed = await store.install('matcher', disabled.id);
  await expect(store.configure('matcher', disabled.id, installed.revision, true, true)).rejects.toMatchObject({ code: 'SKILL_UNAVAILABLE' });
  const candidate = contentPackage('自动比较'); candidate.manifest.automatic = true;
  const definition = await store.import('matcher', candidate); const second = await store.install('matcher', definition.id);
  expect(await store.match('matcher', '请比较观点', [])).toBeUndefined();
  await store.configure('matcher', definition.id, second.revision, true, true);
  expect((await store.match('matcher', '请比较观点', []))?.packageId).toBe(definition.id);
  const another = await store.import('matcher', candidate); const third = await store.install('matcher', another.id); await store.configure('matcher', another.id, third.revision, true, true);
  expect(await store.match('matcher', '请比较观点', [])).toBeUndefined();
});
it('retains exact historical package content for task provenance and rejects unknown or foreign hashes', async () => {
  const definition = await store.import('history', contentPackage('旧包')); const installed = await store.install('history', definition.id);
  await store.update('history', definition.id, installed.revision, contentPackage('新包'));
  expect((await store.export('history', definition.id, definition.hash)).manifest.instructions).toBe('旧包');
  expect((await store.export('history', definition.id)).manifest.instructions).toBe('新包');
  await expect(store.export('foreign', definition.id, definition.hash)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(store.export('history', definition.id, '0'.repeat(64))).rejects.toMatchObject({ code: 'NOT_FOUND' });
});
it('resolves catalog dependencies after authentication from each owner current runtime without caching', async () => {
  await migrateRuntimeManagement(pool);
  const registry = new ToolRegistry();
  registry.register({ name: 'read_file', description: 'Read file', schema: z.object({ id: z.string() }), scope: 'read', defaultEnabled: true });
  registry.freeze();
  const runtime = new RuntimeManagementStore(pool, registry, []);
  const first = await store.import('catalog-first', contentPackage('Read files', ['read_file']));
  const second = await store.import('catalog-second', contentPackage('Read files', ['read_file']));
  await store.install('catalog-first', first.id);
  await store.install('catalog-second', second.id);
  const disabled = await runtime.activate('catalog-first', 0, { disabledTools: ['read_file'] });
  const availableTools = vi.fn(async (userId: string) => registry.available({ allowWrites: true, disabledTools: (await runtime.snapshot(userId)).disabledTools }).map(tool => tool.name));
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => reply.code(error instanceof DomainError ? error.status : 500).send({ code: error instanceof DomainError ? error.code : 'INTERNAL_ERROR' }));
  registerSkillPackageRoutes(app, { pool, tools: availableTools, requireUser: async request => {
    if (!request.headers['x-test-user']) throw new DomainError('UNAUTHORIZED', 'Sign in', 401);
    return String(request.headers['x-test-user']);
  } });
  try {
    expect((await app.inject('/api/skill-packages')).statusCode).toBe(401);
    expect(availableTools).not.toHaveBeenCalled();
    const firstCatalog = (await app.inject({ url: '/api/skill-packages', headers: { 'x-test-user': 'catalog-first' } })).json();
    expect(firstCatalog).toHaveLength(1);
    expect(firstCatalog[0]).toMatchObject({ id: first.id, availability: { available: false, reasons: ['本轮工具不可用：read_file'] } });
    const secondCatalog = (await app.inject({ url: '/api/skill-packages', headers: { 'x-test-user': 'catalog-second' } })).json();
    expect(secondCatalog).toHaveLength(1);
    expect(secondCatalog[0]).toMatchObject({ id: second.id, availability: { available: true, reasons: [] } });
    await runtime.activate('catalog-first', disabled.version, { disabledTools: [] });
    expect((await app.inject({ url: '/api/skill-packages', headers: { 'x-test-user': 'catalog-first' } })).json()[0].availability).toEqual({ available: true, reasons: [] });
    expect(availableTools.mock.calls.map(([userId]) => userId)).toEqual(['catalog-first', 'catalog-second', 'catalog-first']);
  } finally { await app.close(); }
});

it('serializes simultaneous update attempts so only one revision can activate', async () => {
  const definition = await store.import('race', contentPackage()); const installed = await store.install('race', definition.id);
  const results = await Promise.allSettled([store.update('race', definition.id, installed.revision, contentPackage('A')), store.update('race', definition.id, installed.revision, contentPackage('B'))]);
  expect(results.map(item => item.status)).toEqual(['fulfilled', 'rejected']);
  expect((await store.snapshot('race', definition.id)).instructions).toBe('A');
});
