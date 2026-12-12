import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openLocalRuntime } from './runtime.ts';

const mocks = vi.hoisted(() => ({ database: vi.fn(), pool: vi.fn(), adapter: vi.fn(), app: vi.fn() }));
vi.mock('@electric-sql/pglite', () => ({ PGlite: mocks.database }));
vi.mock('@electric-sql/pglite/node-postgres', () => ({ createPgConfig: mocks.adapter }));
vi.mock('pg', () => ({ Pool: mocks.pool }));
vi.mock('../../api/src/app.ts', () => ({ createApp: mocks.app }));
vi.mock('../../api/src/agent-routes.ts', () => ({ registerAgentRoutes: vi.fn() }));

let directory: string;
beforeEach(async () => { vi.clearAllMocks(); directory = await mkdtemp(join(tmpdir(), 'ai-notes-runtime-ready-')); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

it('waits for cold database initialization before creating a timed pool connection', async () => {
  let ready!: () => void;
  const database = { waitReady: new Promise<void>(resolve => { ready = resolve; }), close: vi.fn() };
  const pool = { end: vi.fn() };
  const app = { close: vi.fn() };
  mocks.database.mockImplementation(function () { return database; });
  mocks.adapter.mockReturnValue({});
  mocks.pool.mockImplementation(function () { return pool; });
  mocks.app.mockResolvedValue(app);
  const opening = openLocalRuntime(directory);
  let runtime: Awaited<ReturnType<typeof openLocalRuntime>> | undefined;
  try {
    await expect.poll(() => mocks.database.mock.calls.length).toBe(1);
    expect(mocks.adapter).not.toHaveBeenCalled();
    expect(mocks.pool).not.toHaveBeenCalled();
    expect(mocks.app).not.toHaveBeenCalled();
    ready();
    runtime = await opening;
    expect(mocks.adapter).toHaveBeenCalledWith(database);
    expect(mocks.pool).toHaveBeenCalledWith({ max: 1, connectionTimeoutMillis: 5000, idleTimeoutMillis: 0 });
    expect(runtime.app).toBe(app);
  } finally {
    ready();
    runtime ??= await opening;
    await runtime.close();
  }
  expect(app.close).toHaveBeenCalledOnce();
  expect(pool.end).toHaveBeenCalledOnce();
  expect(database.close).toHaveBeenCalledOnce();
});
