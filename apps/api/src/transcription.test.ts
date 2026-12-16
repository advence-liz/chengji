import { randomUUID } from 'node:crypto';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from './app.ts';

const headers = { origin: 'app://notes' };
function multipart(name: string, bytes: Buffer, mime: string) {
  const boundary = `media-${randomUUID()}`;
  return {
    headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]),
  };
}
function wave() {
  const buffer = Buffer.alloc(16044);
  buffer.write('RIFF'); buffer.writeUInt32LE(buffer.length - 8, 4); buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(8000, 24); buffer.writeUInt32LE(16000, 28); buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36); buffer.writeUInt32LE(16000, 40); return buffer;
}

let directory: string;
let database: PGlite;
let pool: Pool;
let app: Awaited<ReturnType<typeof createApp>>;
let unconfigured: Awaited<ReturnType<typeof createApp>>;
const calls: { path: string; mime: string; name: string }[] = [];

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-transcription-api-'));
  database = new PGlite();
  await database.waitReady;
  pool = new Pool({ ...createPgConfig(database), max: 1, idleTimeoutMillis: 0 });
  const identity = { id: 'transcription-owner', name: 'Test', email: 'transcription@device.invalid' };
  app = await createApp({
    pool, dataDir: directory, localIdentity: identity,
    transcribeAudio: async (input, signal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal.aborted).toBe(false);
      calls.push({ path: input.path, mime: input.mime, name: input.name });
      return '明天上午十点在三楼开会';
    },
  });
  unconfigured = await createApp({ pool, dataDir: join(directory, 'unconfigured'), localIdentity: identity });
}, 60_000);

afterAll(async () => {
  await app?.close();
  await unconfigured?.close();
  await pool?.end();
  await database?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe('automatic audio transcription API', () => {
  it('transcribes an owned audio asset through the injected local transcriber', async () => {
    const upload = await app.inject({ method: 'POST', url: '/api/assets', ...multipart('会议录音.wav', wave(), 'audio/wav') });
    expect(upload.statusCode, upload.body).toBe(201);
    const asset = upload.json<{ id: string; url: string; mime: string }>();
    const response = await app.inject({ method: 'POST', url: `/api/assets/${asset.id}/transcription`, headers });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ text: '明天上午十点在三楼开会', model: expect.stringContaining('whisper-small') });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ mime: 'audio/wav', name: '会议录音.wav' });
    expect(calls[0]!.path.endsWith('.wav')).toBe(false);
    const saved = await pool.query('SELECT object_key FROM assets WHERE id=$1', [asset.id]);
    expect(calls[0]!.path).toBe(join(directory, 'assets', saved.rows[0].object_key));
  });

  it('rejects non-audio assets without invoking transcription', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l4sAAAAASUVORK5CYII=', 'base64');
    const upload = await app.inject({ method: 'POST', url: '/api/assets', ...multipart('pixel.png', png, 'image/png') });
    expect(upload.statusCode, upload.body).toBe(201);
    const before = calls.length;
    const response = await app.inject({ method: 'POST', url: `/api/assets/${upload.json<{ id: string }>().id}/transcription`, headers });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'INVALID_MEDIA' });
    expect(calls).toHaveLength(before);
  });

  it('does not reveal another account asset or a missing asset', async () => {
    const foreignId = randomUUID();
    await pool.query('INSERT INTO assets(id,user_id,name,mime,size,object_key) VALUES($1,$2,$3,$4,$5,$6)', [foreignId, 'another-account', 'foreign.wav', 'audio/wav', 4, randomUUID()]);
    expect((await app.inject({ method: 'POST', url: `/api/assets/${foreignId}/transcription`, headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/assets/${randomUUID()}/transcription`, headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/assets/${foreignId}/transcription` })).statusCode).toBe(401);
  });

  it('reports a missing local model explicitly instead of fabricating a transcript', async () => {
    const upload = await app.inject({ method: 'POST', url: '/api/assets', ...multipart('未配置模型.wav', wave(), 'audio/wav') });
    expect(upload.statusCode, upload.body).toBe(201);
    const asset = upload.json<{ id: string }>();
    const before = calls.length;
    const response = await unconfigured.inject({ method: 'POST', url: `/api/assets/${asset.id}/transcription`, headers });
    expect(response.statusCode, response.body).toBe(503);
    expect(response.json()).toMatchObject({ code: 'TRANSCRIPTION_MODEL_UNAVAILABLE' });
    expect(response.json<{ error: string }>().error).toContain('录音已保留');
    expect(calls).toHaveLength(before);
  });

  it('transcribes direct voice input without storing an audio attachment', async () => {
    const before = await pool.query('SELECT count(*)::int AS count FROM assets');
    const callCount = calls.length;
    const response = await app.inject({ method: 'POST', url: '/api/transcription', ...multipart('语音输入.wav', wave(), 'audio/wav') });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ text: '明天上午十点在三楼开会', model: expect.stringContaining('whisper-small') });
    expect(calls).toHaveLength(callCount + 1);
    expect(calls[callCount]).toMatchObject({ mime: 'audio/wav', name: '语音输入.wav' });
    await expect(access(calls[callCount]!.path)).rejects.toThrow();
    const after = await pool.query('SELECT count(*)::int AS count FROM assets');
    expect(after.rows[0].count).toBe(before.rows[0].count);
  });

  it('transcribes an explicitly attached prepared WAV for an asset without replacing the original asset', async () => {
    const upload = await app.inject({ method: 'POST', url: '/api/assets', ...multipart('原始录音.wav', wave(), 'audio/wav') });
    expect(upload.statusCode, upload.body).toBe(201);
    const asset = upload.json<{ id: string }>();
    const before = calls.length;
    const response = await app.inject({ method: 'POST', url: `/api/assets/${asset.id}/transcription`, ...multipart('prepared.wav', wave(), 'audio/wav') });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ text: '明天上午十点在三楼开会', model: expect.stringContaining('whisper-small') });
    expect(calls).toHaveLength(before + 1);
    expect(calls.at(-1)).toMatchObject({ mime: 'audio/wav', name: 'prepared.wav' });
    expect(calls.at(-1)!.path.endsWith('.wav')).toBe(false);
    await expect(access(calls.at(-1)!.path)).rejects.toThrow();
    expect((await app.inject({ method: 'GET', url: `/api/assets/${asset.id}`, headers })).statusCode).toBe(200);
  });

  it('rejects invalid prepared audio and keeps asset ownership and authentication checks', async () => {
    const created = await app.inject({ method: 'POST', url: '/api/assets', ...multipart('原始录音.wav', wave(), 'audio/wav') });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json<{ id: string }>().id;
    const foreign = randomUUID();
    await pool.query('INSERT INTO assets(id,user_id,name,mime,size,object_key) VALUES($1,$2,$3,$4,$5,$6)', [foreign, 'another-account', 'foreign.wav', 'audio/wav', 4, randomUUID()]);
    const before = calls.length;
    const invalid = await app.inject({ method: 'POST', url: `/api/assets/${id}/transcription`, ...multipart('prepared.wav', Buffer.from('not audio'), 'audio/wav') });
    expect(invalid.statusCode, invalid.body).toBe(400);
    expect(invalid.json()).toMatchObject({ code: 'INVALID_MEDIA' });
    const foreignResponse = await app.inject({ method: 'POST', url: `/api/assets/${foreign}/transcription`, ...multipart('prepared.wav', wave(), 'audio/wav') });
    expect(foreignResponse.statusCode).toBe(404);
    const unauthenticatedBody = multipart('prepared.wav', wave(), 'audio/wav');
    const unauthenticated = await app.inject({ method: 'POST', url: `/api/assets/${id}/transcription`, payload: unauthenticatedBody.payload, headers: { 'content-type': unauthenticatedBody.headers['content-type'] } });
    expect(unauthenticated.statusCode).toBe(401);
    expect(calls).toHaveLength(before);
  });

  it('rejects invalid or unauthenticated direct voice input without transcribing', async () => {
    const before = calls.length;
    const invalid = await app.inject({ method: 'POST', url: '/api/transcription', ...multipart('伪装.wav', Buffer.from('not audio'), 'audio/wav') });
    expect(invalid.statusCode, invalid.body).toBe(400);
    expect(invalid.json()).toMatchObject({ code: 'INVALID_MEDIA' });
    const unauthenticatedBody = multipart('语音输入.wav', wave(), 'audio/wav');
    const unauthenticated = await app.inject({ method: 'POST', url: '/api/transcription', payload: unauthenticatedBody.payload, headers: { 'content-type': unauthenticatedBody.headers['content-type'] } });
    expect(unauthenticated.statusCode).toBe(401);
    expect(calls).toHaveLength(before);
  });
});
