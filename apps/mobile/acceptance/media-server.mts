import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { Pool } from 'pg';
import { createApp } from '../../api/src/app.ts';
import { registerConversationRoutes } from '../../api/src/conversation-routes.ts';
import { DomainError } from '../../../packages/core/src/index.ts';

const port = Number(process.env.AI_NOTES_MEDIA_PORT ?? 4332);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid local port');
const expoPort = Number(process.env.AI_NOTES_EXPO_PORT ?? 8087);
if (!Number.isInteger(expoPort) || expoPort < 1024 || expoPort > 65535) throw new Error('Invalid local Expo port');
const database = `native_media_${randomUUID().replaceAll('-', '')}`;
const url = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('Media acceptance requires a loopback database');
const admin = new Pool({ connectionString: url.toString() });
await admin.query(`CREATE DATABASE ${database}`);
url.pathname = `/${database}`;
const pool = new Pool({ connectionString: url.toString() });
const dataDir = await mkdtemp(join(tmpdir(), 'ai-notes-media-'));
const fixturePath = join(dataDir, 'media-acceptance.png');
const width = 360, height = 220;
const raw = Buffer.alloc(height * (1 + width * 3));
for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const i = y * (width * 3 + 1) + 1 + x * 3; raw[i] = 30 + Math.round(x / width * 110); raw[i + 1] = 100 + Math.round(y / height * 100); raw[i + 2] = 140; }
function crc32(data: Buffer) { let crc = 0xffffffff; for (const byte of data) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); } return (crc ^ 0xffffffff) >>> 0; }
function chunk(type: string, body: Buffer) { const name = Buffer.from(type); const size = Buffer.alloc(4); size.writeUInt32BE(body.length); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([name, body]))); return Buffer.concat([size, name, body, crc]); }
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
await writeFile(fixturePath, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
const app = await createApp({ pool, dataDir, baseURL: `http://127.0.0.1:${port}`, authSecret: randomUUID() + randomUUID(), allowSignUp: true, trustedOrigins: [`http://127.0.0.1:${port}`, 'ainotes://', `exp://127.0.0.1:${expoPort}`], registerRoutes(instance, services) { registerConversationRoutes(instance, services, async () => { throw new DomainError('MODEL_DISABLED', '验收禁用模型', 503); }); } });
await app.listen({ port, host: '127.0.0.1' });
console.log(`Local media API ready on ${port}; database ${database}; fixture ${fixturePath}; no OAuth/model/external services`);
let closing = false;
async function close() { if (closing) return; closing = true; await app.close(); await pool.end(); await admin.query(`DROP DATABASE ${database}`); await admin.end(); await rm(dataDir, { recursive: true, force: true }); }
process.on('SIGTERM', () => void close()); process.on('SIGINT', () => void close());
