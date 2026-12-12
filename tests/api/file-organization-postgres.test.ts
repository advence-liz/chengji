import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import type { Folder } from '../../packages/core/src/index.ts';

it('prevents folder cycles across independent PostgreSQL connections and API instances', async () => {
  const databaseUrl = process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes';
  const admin = new Pool({ connectionString: databaseUrl });
  const databaseName = `file_organization_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(databaseUrl);
  url.pathname = `/${databaseName}`;
  const pool = new Pool({ connectionString: url.toString(), max: 4, connectionTimeoutMillis: 3000 });
  const directory = await mkdtemp(join(tmpdir(), 'ai-notes-file-postgres-'));
  const apps: Awaited<ReturnType<typeof createApp>>[] = [];
  const headers = { origin: 'app://notes' };
  try {
    await admin.query(`CREATE DATABASE ${databaseName}`);
    const options = { pool, dataDir: directory, localIdentity: { id: 'folder-owner', name: '本地空间', email: 'local@device.invalid' } };
    apps.push(await createApp(options), await createApp(options));
    for (let round = 0; round < 4; round += 1) {
      const folders: Folder[] = [];
      for (const name of ['左', '右']) {
        const response = await apps[0]!.inject({ method: 'POST', url: '/api/folders', headers, payload: { name: `${round}-${name}` } });
        expect(response.statusCode, response.body).toBe(201);
        folders.push(response.json<Folder>());
      }
      const responses = await Promise.all(apps.map((app, index) => app.inject({ method: 'PATCH', url: `/api/folders/${folders[index]!.id}`, headers, payload: { parentId: folders[1 - index]!.id } })));
      expect(responses.map(response => response.statusCode).sort(), responses.map(response => response.body).join('\n')).toEqual([200, 409]);
      const edges = await pool.query('SELECT id,parent_id FROM folders WHERE id=ANY($1::uuid[])', [folders.map(folder => folder.id)]);
      expect(edges.rows.filter(row => row.parent_id !== null)).toHaveLength(1);
    }
  } finally {
    await Promise.all(apps.map(app => app.close()));
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.end();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);
