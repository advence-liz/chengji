import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { verificationEnvironment } from '../scripts/verify.ts';

let child: ChildProcess | undefined;
let exited: Promise<unknown> | undefined;
let admin: Pool | undefined;
let directory = '';
let database = '';
let origin = '';
let cookie = '';

beforeAll(async () => {
  const env = verificationEnvironment(process.env);
  for (const key of Object.keys(env)) if (key.startsWith('AI_NOTES_') && key !== 'AI_NOTES_TEST_DATABASE_URL') delete env[key];
  env.AI_NOTES_ENABLE_MODEL = '0';
  const probe = createServer();
  await new Promise<void>((accept, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', accept); });
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((accept, reject) => probe.close(error => error ? reject(error) : accept()));
  origin = `http://127.0.0.1:${port}`;
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-native-fixture-test-'));
  admin = new Pool({ connectionString: env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes' });
  child = spawn(process.execPath, ['--import', 'tsx', resolve('apps/mobile/acceptance/media-server.mts')], { cwd: resolve('.'), env: { ...env, TMPDIR: directory, AI_NOTES_MEDIA_PORT: String(port), AI_NOTES_EXPO_PORT: '8087' }, stdio: ['ignore', 'pipe', 'pipe'] });
  exited = once(child, 'exit');
  await new Promise<void>((accept, reject) => {
    const timer = setTimeout(() => reject(new Error('Native fixture startup timed out')), 25_000);
    child!.once('error', error => { clearTimeout(timer); reject(error); });
    child!.once('exit', () => { clearTimeout(timer); reject(new Error('Native fixture exited before readiness')); });
    child!.stderr?.resume();
    let stdout = '';
    child!.stdout?.on('data', chunk => {
      stdout += String(chunk);
      const match = stdout.match(/Local media API ready on \d+; database (native_media_[a-f0-9]{32});/);
      if (match) { database = match[1]; clearTimeout(timer); accept(); }
    });
  });
  const registered = await fetch(`${origin}/api/auth/sign-up/email`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Synthetic native fixture', email: `native-fixture-${randomUUID()}@example.test`, password: randomUUID() }), signal: AbortSignal.timeout(10_000) });
  expect(registered.status).toBe(200);
  cookie = registered.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  expect(cookie).not.toBe('');
}, 30_000);

afterAll(async () => {
  try {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([exited, delay(10_000).then(() => { throw new Error('Native fixture did not stop'); })]);
      expect(child.exitCode).toBe(0);
    }
    if (database && admin) expect((await admin.query('SELECT datname FROM pg_database WHERE datname=$1', [database])).rowCount).toBe(0);
  } finally {
    if (child?.exitCode === null) child.kill('SIGKILL');
    await admin?.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

it.each([
  ['/api/tasks?limit=30', { items: [], nextOffset: null }],
  ['/api/conversations', { items: [], nextCursor: null }],
])('serves authenticated empty lists at %s from the running native fixture', async (path, expected) => {
  const response = await fetch(`${origin}${path}`, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(10_000) });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(expected);
});

it.each(['/api/tasks?limit=30', '/api/conversations'])('requires authentication at %s in the native fixture', async path => {
  const response = await fetch(`${origin}${path}`, { signal: AbortSignal.timeout(10_000) });
  expect(response.status).toBe(401);
});
