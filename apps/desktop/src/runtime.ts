import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { createApp } from '../../api/src/app.ts';
import { registerAgentRoutes } from '../../api/src/agent-routes.ts';
import type { FastifyRequest } from 'fastify';

export async function openLocalRuntime(directory: string, wasmDirectory?: string, requestSignal?: (request: FastifyRequest) => AbortSignal | undefined, observeExecution?: (request: FastifyRequest, execution: Promise<unknown>) => void) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const databaseDirectory = join(directory, 'postgres');
  await mkdir(databaseDirectory, { recursive: true, mode: 0o700 });
  const assets = wasmDirectory ? {
    pgliteWasmModule: await WebAssembly.compile(await readFile(join(wasmDirectory, 'pglite.wasm'))),
    initdbWasmModule: await WebAssembly.compile(await readFile(join(wasmDirectory, 'initdb.wasm'))),
    fsBundle: new Blob([await readFile(join(wasmDirectory, 'pglite.data'))]),
  } : {};
  const database = new PGlite(databaseDirectory, assets);
  await database.waitReady;
  const pool = new Pool({ ...createPgConfig(database), max: 1, connectionTimeoutMillis: 5000, idleTimeoutMillis: 0 });
  try {
    const app = await createApp({ pool, dataDir: directory, requestSignal, observeExecution, localIdentity: { id: 'desktop-local', name: '本地空间', email: 'local@device.invalid' }, registerRoutes: registerAgentRoutes });
    return { app, async close() { await app.close(); await pool.end(); await database.close(); } };
  } catch (reason) {
    await pool.end(); await database.close(); throw reason;
  }
}
