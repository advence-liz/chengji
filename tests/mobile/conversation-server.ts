import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { createApp } from '../../apps/api/src/app.ts';
import { registerAgentRoutes } from '../../apps/api/src/agent-routes.ts';

const database = `native_conversation_${randomUUID().replaceAll('-', '')}`;
const url = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: url.toString() });
await admin.query(`CREATE DATABASE ${database}`);
url.pathname = `/${database}`;
const pool = new Pool({ connectionString: url.toString() });
const dataDir = await mkdtemp(join(tmpdir(), 'ai-notes-native-conversations-'));
const baseURL = 'http://127.0.0.1:4324';
let calls = 0;
const app = await createApp({ pool, dataDir, baseURL, authSecret: randomUUID() + randomUUID(), allowSignUp: true, registerRoutes: async (instance, services) => {
  await registerAgentRoutes(instance, services, async () => {
    calls++;
    return fakeModel().respond(new AIMessage('Offline native reply: Kyoto museums and riverside walks.'));
  });
  instance.get('/native-test/status', async () => ({ calls, offlineFakeModel: true }));
} });
await app.listen({ port: 4324, host: '127.0.0.1' });
process.stdout.write(`Offline native test API ready on 4324; isolated database ${database}; no external model\n`);
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await app.close(); await pool.end();
  await admin.query(`DROP DATABASE ${database}`); await admin.end();
  process.stdout.write('Offline native test API stopped; its isolated database removed\n');
}
process.on('SIGTERM', () => void close());
process.on('SIGINT', () => void close());
