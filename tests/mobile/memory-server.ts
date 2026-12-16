import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { createApp } from '../../apps/api/src/app.ts';
import { registerAgentRoutes } from '../../apps/api/src/agent-routes.ts';
import { createPrivateModel } from '../../packages/agent/src/model.ts';
import { generateConversationReply } from '../../packages/agent/src/index.ts';

async function main() {
  assert.equal(process.env.AI_NOTES_MODEL_PROVIDER, 'deepseek', 'Native paid acceptance requires explicit DeepSeek selection');
  const port = Number(process.env.AI_NOTES_NATIVE_TEST_PORT ?? 4326);
  assert([4326, 4328].includes(port), 'Native acceptance must use its dedicated local ports');
  const maxTurns = port === 4328 ? 35 : 90;
  const url = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
  assert(['postgres:', 'postgresql:'].includes(url.protocol) && !url.search && ['127.0.0.1', 'localhost'].includes(url.hostname), 'Acceptance database must be local without query overrides');
  const model = await createPrivateModel();
  let modelResponses = 0;
  let observedTotalTokens = 0;
  model.callbacks = [{ handleLLMEnd(output) {
    modelResponses++;
    for (const generation of output.generations.flat()) {
      if ('message' in generation) observedTotalTokens += (generation.message as { usage_metadata?: { total_tokens?: number } }).usage_metadata?.total_tokens ?? 0;
    }
  } }];
  if (process.argv.includes('--probe')) {
    const probe = await generateConversationReply({ model, note: null, history: [], workingState: { summary: '', conditions: {}, progress: null, recent: [], throughMessageId: null }, instruction: '请长期记住：我的常用出发地是南京。直接调用个人记忆工具自动记录，不要让我确认。同时记录本次查询条件 destination=京都，进度为等待日期。简短回复。' });
    console.log(JSON.stringify({ probeObservation: { content: probe.content, memorySuggestion: probe.memorySuggestion, workingUpdate: probe.workingUpdate } }));
    assert(probe.memorySuggestion?.value.includes('南京'), 'Real tool probe must produce a staged automatic memory update');
    assert.equal(probe.workingUpdate?.conditions.destination, '京都', 'Real tool probe must update structured working state');
    console.log(JSON.stringify({ probe: 'PASS real DeepSeek multi-tool loop', offlineModel: false, callbackObservedResponses: modelResponses, callbackObservedTotalTokens: observedTotalTokens, usageCoverage: 'incomplete-callbacks-only-not-for-billing' }));
  }

  const database = `native_memory_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: url.toString() });
  await admin.query(`CREATE DATABASE ${database}`);
  await admin.end();
  url.pathname = `/${database}`;
  const pool = new Pool({ connectionString: url.toString() });
  const dataDir = await mkdtemp(join(tmpdir(), 'ai-notes-native-paid-'));
  const baseURL = `http://127.0.0.1:${port}`;
  const trustedOrigins = [baseURL, 'ainotes://', 'exp://127.0.0.1:8087'];
  let turns = 0;
  const app = await createApp({ pool, dataDir, baseURL, trustedOrigins, authSecret: randomUUID() + randomUUID(), allowSignUp: true, registerRoutes: async (instance, services) => {
    await registerAgentRoutes(instance, services, async () => {
      assert(++turns <= maxTurns, 'Paid native acceptance turn budget reached');
      return model;
    });
    instance.get('/native-test/status', async () => ({ provider: 'deepseek', model: process.env.AI_NOTES_MODEL?.trim() || 'deepseek-flash', offlineModel: false, turns, maxTurns, callbackObservedResponses: modelResponses, callbackObservedTotalTokens: observedTotalTokens, usageCoverage: 'incomplete-callbacks-only-not-for-billing' }));
  } });
  await app.listen({ port, host: '127.0.0.1' });
  console.log(JSON.stringify({ ready: true, port, preservedDatabase: database, dataDir, credentials: 'process environment only' }));
  let closing = false;
  async function close() {
    if (closing) return;
    closing = true;
    await app.close();
    await pool.end();
    console.log(JSON.stringify({ stopped: true, databasePreserved: database, turns, callbackObservedResponses: modelResponses, callbackObservedTotalTokens: observedTotalTokens, usageCoverage: 'incomplete-callbacks-only-not-for-billing' }));
  }
  process.once('SIGTERM', () => void close());
  process.once('SIGINT', () => void close());
}
main().catch((error: unknown) => {
  const failure = error as { name?: string; status?: number; message?: string };
  console.error(JSON.stringify({ failed: true, errorType: failure.name ?? 'Error', assertion: failure.name === 'AssertionError' ? failure.message?.split('\n')[0] : undefined, status: typeof failure.status === 'number' ? failure.status : undefined, details: 'Provider body, headers and credentials omitted' }));
  process.exitCode = 1;
});
