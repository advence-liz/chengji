import { Pool } from 'pg';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { createApp } from '../../apps/api/src/app.ts';
import { registerAgentRoutes } from '../../apps/api/src/agent-routes.ts';

const pool = new Pool({ connectionString: process.env.AI_NOTES_TEST_DATABASE_URL, max: 4 });
let calls = 0;
class RestartModel extends BaseChatModel {
  _llmType() { return 'synthetic-process-restart'; }
  bindTools() { return this; }
  async _generate(_messages: BaseMessage[]) {
    calls++;
    if (process.env.AI_NOTES_RESTART_PHASE === 'before') {
      if (calls === 1) return { generations: [{ text: '', message: new AIMessage({ content: '', tool_calls: [{ id: 'restart-create', name: 'create_note', args: { title: 'Restart original', document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'committed exactly once' }] }] } } }] }) }] };
      process.send?.({ type: 'model-boundary' });
      await new Promise<void>(() => {});
    }
    return { generations: [{ text: '', message: new AIMessage('Automatically continued from the durable checkpoint.') }] };
  }
}
const app = await createApp({ pool, dataDir: process.env.AI_NOTES_RESTART_DATA_DIR!, localIdentity: { id: 'restart-owner', name: 'Synthetic', email: 'restart@device.invalid' }, registerRoutes(instance, services) { registerAgentRoutes(instance, services, async () => new RestartModel({})); } });
await app.ready();
process.on('message', async (message: { type: string; id?: string; payload?: unknown }) => {
  if (message.type === 'inject') {
    const result = await app.inject({ method: 'POST', url: '/api/tasks', headers: { origin: 'app://notes' }, payload: message.payload as Record<string, unknown> });
    process.send?.({ type: 'response', id: message.id, status: result.statusCode, body: result.json() });
  }
  if (message.type === 'close') { await app.close(); await pool.end(); process.exit(0); }
});
process.send?.({ type: 'ready' });
