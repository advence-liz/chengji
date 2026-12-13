import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { createApp } from '../../apps/api/src/app.ts';
import { registerAgentRoutes } from '../../apps/api/src/agent-routes.ts';
import { installApiWorker } from '../../apps/desktop/src/api-worker-runtime.ts';
import { SyntheticStreamControl, SyntheticStreamingWorkerModel } from './streaming-worker-model.ts';

// Test-only runtime factory. It reuses the production IPC installer, never opens
// a network listener, and cannot enter the packaged production worker graph.
let control = new SyntheticStreamControl();
installApiWorker(async (directory, _wasm, requestSignal, observeExecution) => {
  await mkdir(directory, { recursive: true });
  const database = new PGlite(join(directory, 'postgres')); await database.waitReady;
  const pool = new Pool({ ...createPgConfig(database), max: 1 });
  try {
    const app = await createApp({ pool, dataDir: directory, requestSignal, observeExecution,
      localIdentity: { id: 'desktop-local', name: 'Synthetic', email: 'synthetic@device.invalid' },
      registerRoutes: async (instance, services) => {
        await registerAgentRoutes(instance, services, async () => new SyntheticStreamingWorkerModel(control));
        instance.get('/api/_fixture/stats', async () => ({ calls: control.calls, streamingCalls: control.streamingCalls, active: control.active }));
        instance.post('/api/_fixture/reset', async (_request, reply) => {
          if (control.active) return reply.code(409).send({ error: 'Synthetic turn still active' });
          control = new SyntheticStreamControl(); return { reset: true };
        });
        instance.post('/api/_fixture/release', async (request, reply) => {
          const phase = (request.body as { phase?: unknown })?.phase;
          if (!['master', 'worker', 'final', 'all'].includes(String(phase))) return reply.code(400).send({ error: 'Unknown synthetic phase' });
          if (phase === 'all') control.releaseAll(); else control.release(String(phase));
          return { released: phase };
        });
      },
    });
    return { app, async close() { control.releaseAll(); await app.close(); await pool.end(); await database.close(); } };
  } catch (error) { await pool.end(); await database.close(); throw error; }
});
