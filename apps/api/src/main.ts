import { createApp } from './app.js';
import { registerAgentRoutes } from './agent-routes.js';
import { registerStaticWeb } from './static-web.js';

const app = await createApp({ registerRoutes: async (app, services) => {
  await registerAgentRoutes(app, services);
  if (process.env.AI_NOTES_WEB_DIR) await registerStaticWeb(app, process.env.AI_NOTES_WEB_DIR);
} });
const close = async () => { await app.close(); process.exit(0); };
process.once('SIGINT', close);
process.once('SIGTERM', close);
await app.listen({ host: process.env.AI_NOTES_HOST ?? '127.0.0.1', port: Number(process.env.AI_NOTES_PORT ?? 4317) });
console.info(`AI Notes API listening on ${app.server.address() && process.env.AI_NOTES_PORT ? process.env.AI_NOTES_PORT : 4317}`);
