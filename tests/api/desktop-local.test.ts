import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, type AppOptions } from '../../apps/api/src/app.ts';
import { textToDocument, type Note } from '../../packages/core/src/index.ts';

const headers = { origin: 'app://notes' };
afterEach(() => vi.unstubAllEnvs());

it('opens a persistent local workspace without a server, login, auth secret or external database', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('AI_NOTES_AUTH_SECRET', undefined);
  const directory = await mkdtemp(join(tmpdir(), 'ai-notes-local-contract-'));
  const databaseDirectory = join(directory, 'postgres');
  let database: PGlite | undefined;
  let pool: Pool | undefined;
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  const open = async () => {
    database = new PGlite(databaseDirectory);
    await database.waitReady;
    pool = new Pool({ ...createPgConfig(database), max: 1, connectionTimeoutMillis: 2000, idleTimeoutMillis: 0 });
    const options: AppOptions & { localIdentity: { id: string; name: string; email: string } } = {
      pool, dataDir: directory, baseURL: 'app://notes',
      localIdentity: { id: 'desktop-local', name: '本地空间', email: 'local@device.invalid' },
    };
    app = await createApp(options);
  };
  const close = async () => {
    await app?.close(); app = undefined;
    await pool?.end(); pool = undefined;
    await database?.close(); database = undefined;
  };
  try {
    await open();
    expect(app!.server.listening).toBe(false);
    expect(app!.server.address()).toBeNull();
    const session = await app!.inject({ url: '/api/auth/get-session', headers });
    expect(session.statusCode, session.body).toBe(200);
    expect(session.json()).toMatchObject({ mode: 'local', user: { id: 'desktop-local' } });
    expect((await app!.inject('/api/notes')).statusCode).toBe(401);
    expect((await app!.inject({ url: '/api/notes', headers: { origin: 'https://untrusted.example' } })).statusCode).toBe(401);
    const created = await app!.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: '独立笔记', document: textToDocument('离线保存') } });
    expect(created.statusCode, created.body).toBe(201);
    const note = created.json<Note>();
    const updates = await Promise.all(['并发甲', '并发乙'].map(title => app!.inject({ method: 'PATCH', url: `/api/notes/${note.id}`, headers, payload: { title, baseRevision: 1 } })));
    expect(updates.map(result => result.statusCode).sort()).toEqual([200, 409]);
    await close();
    await open();
    const restored = await app!.inject({ url: `/api/notes/${note.id}`, headers });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json<Note>()).toMatchObject({ id: note.id, revision: 2, document: textToDocument('离线保存') });
    expect((await app!.inject({ method: 'POST', url: '/api/auth/sign-up/email', headers, payload: { email: `${randomUUID()}@example.test` } })).statusCode).toBe(404);
  } finally {
    await close();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);
