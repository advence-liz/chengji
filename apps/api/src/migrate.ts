import { createApp } from './app.js';

const app = await createApp();
await app.close();
console.info('Chengji database migrations complete');
