import { createApp } from './app.js';

const app = await createApp();
await app.close();
console.info('AI Notes database migrations complete');
