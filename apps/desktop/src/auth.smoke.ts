import { _electron, expect, type ElectronApplication } from '@playwright/test';
import electron from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { createApp } from '../../api/src/app.ts';

// A real local API + real Electron SDK. No live GitHub or retained database/profile.
const database = `desktop_auth_${randomUUID().replaceAll('-', '')}`;
const admin = new Pool({ connectionString: 'postgres://postgres@127.0.0.1:55439/postgres' });
const pool = new Pool({ connectionString: `postgres://postgres@127.0.0.1:55439/${database}` });
const directory = await mkdtemp(join(tmpdir(), 'ai-notes-desktop-auth-'));
const origin = 'http://127.0.0.1:44329';
const originalFetch = globalThis.fetch;
const saved = ['AI_NOTES_GITHUB_CLIENT_ID', 'AI_NOTES_GITHUB_CLIENT_SECRET', 'AI_NOTES_GITHUB_ALLOWED_IDS'].map((key) => [key, process.env[key]] as const);
process.env.AI_NOTES_GITHUB_CLIENT_ID = 'synthetic-client';
process.env.AI_NOTES_GITHUB_CLIENT_SECRET = 'synthetic-secret';
process.env.AI_NOTES_GITHUB_ALLOWED_IDS = '424242';
let application: ElectronApplication | undefined;
let server: Awaited<ReturnType<typeof createApp>> | undefined;
const launch = () => _electron.launch({ executablePath: electron as unknown as string, args: [`--user-data-dir=${join(directory, 'profile')}`, resolve('apps/desktop/dist/main.mjs')], env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', NODE_ENV: 'test', AI_NOTES_DESKTOP_SERVICE_URL: origin, AI_NOTES_ENABLE_MODEL: '0', LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false' }, timeout: 30_000 });
try {
  await admin.query(`CREATE DATABASE ${database}`);
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'synthetic-access-token', token_type: 'bearer' });
    if (url === 'https://api.github.com/user') return Response.json({ id: 424242, login: 'synthetic', name: 'Synthetic', email: 'synthetic@example.test' });
    if (url === 'https://api.github.com/user/emails') return Response.json([{ email: 'synthetic@example.test', primary: true, verified: true }]);
    if (url.startsWith(`${origin}/`)) return originalFetch(input, init);
    throw new Error('Non-local network request blocked by synthetic auth smoke');
  };
  server = await createApp({ pool, dataDir: join(directory, 'data'), baseURL: origin, authSecret: randomUUID() + randomUUID() });
  server.get('/', async (_request, reply) => reply.type('text/html; charset=utf-8').send('<!doctype html><meta charset="utf-8"><title>Synthetic native auth</title><h1>本地合成认证验收</h1><button onclick="window.requestAuth({provider:\'github\'})">使用 GitHub 登录</button>'));
  await server.listen({ port: 44329, host: '127.0.0.1' });
  application = await launch();
  await application.evaluate(({ shell }) => {
    shell.openExternal = async (url: string) => { (globalThis as unknown as { capturedAuthURL: string }).capturedAuthURL = url; };
  });
  let page = await application.firstWindow();
  await page.getByRole('button', { name: '使用 GitHub 登录' }).waitFor();
  expect(await page.evaluate(async () => {
    try { await (window as unknown as { requestAuth(value: unknown): Promise<void> }).requestAuth({ provider: 'github', callbackURL: 'https://invalid.example/' }); return true; }
    catch { return false; }
  })).toBe(false);
  await page.getByRole('button', { name: '使用 GitHub 登录' }).click();
  await expect.poll(() => application!.evaluate(() => (globalThis as unknown as { capturedAuthURL?: string }).capturedAuthURL)).toBeTruthy();
  const startURL = await application.evaluate(() => (globalThis as unknown as { capturedAuthURL: string }).capturedAuthURL);
  expect(new URL(startURL).origin).toBe(origin);
  expect(new URL(startURL).searchParams.get('provider')).toBe('github');
  const start = await originalFetch(startURL, { redirect: 'manual' });
  expect(start.status).toBe(302);
  const githubURL = new URL(start.headers.get('location')!);
  expect(githubURL.origin).toBe('https://github.com');
  const state = githubURL.searchParams.get('state');
  const callback = await originalFetch(`${origin}/api/auth/callback/github?code=synthetic-code&state=${encodeURIComponent(state!)}`, { redirect: 'manual', headers: { cookie: start.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ') } });
  expect(callback.status).toBe(302);
  const transfer = callback.headers.getSetCookie().find((value) => value.startsWith('better-auth.electron='))?.split(';')[0]?.slice('better-auth.electron='.length);
  expect(transfer).toBeTruthy();
  await application.evaluate(({ app }, token) => {
    const url = `ainotes://auth/callback#token=${token}`;
    if (process.platform === 'darwin') app.emit('open-url', { preventDefault() {} }, url);
    else app.emit('second-instance', {}, [url], '');
  }, transfer!);
  await expect.poll(() => page.evaluate(async () => (await fetch('/api/notes')).status), { timeout: 15_000 }).toBe(200);
  expect(await page.evaluate(() => document.cookie.includes('session_token'))).toBe(false);
  const cookie = await application.evaluate(async ({ session }, service) => (await session.defaultSession.cookies.get({ url: service })).find((item) => item.name === 'better-auth.session_token'), origin);
  expect(cookie?.httpOnly).toBe(true); expect(cookie?.sameSite).toBe('lax'); expect(cookie?.session).toBe(false);
  await application.close(); application = undefined;
  application = await launch(); page = await application.firstWindow();
  await page.getByRole('heading', { name: '本地合成认证验收' }).waitFor();
  expect(await page.evaluate(async () => (await fetch('/api/notes')).status)).toBe(200);
  await page.goto('app://notes/__desktop/local-files.html');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('授权');
  expect(await page.evaluate(async () => {
    try { await (window as unknown as { requestAuth(value: unknown): Promise<void> }).requestAuth({ provider: 'github' }); return true; }
    catch { return false; }
  })).toBe(false);
  console.log('PASS real Electron official SDK: intercepted system browser, GitHub synthetic callback, PKCE deep-link exchange, admitted session, HttpOnly exact-origin cookie, process-restart persistence');
} catch (error) {
  const page = application?.windows()[0];
  if (page) {
    await page.screenshot({ path: resolve('apps/desktop/dist/auth-smoke-failure.png') }).catch(() => {});
    console.error('Synthetic auth window state:', page.url(), await page.locator('body').innerText().catch(() => 'unavailable'));
  }
  throw error;
} finally {
  await application?.close(); await server?.close(); globalThis.fetch = originalFetch;
  for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await pool.end(); await admin.query(`DROP DATABASE IF EXISTS ${database}`); await admin.end();
  await rm(directory, { recursive: true, force: true });
}
