import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from './app.js';

const origin = 'http://127.0.0.1:4317';
const database = `auth_test_${randomUUID().replaceAll('-', '')}`;
const admin = new Pool({ connectionString: 'postgres://postgres@127.0.0.1:55439/postgres' });
const pool = new Pool({ connectionString: `postgres://postgres@127.0.0.1:55439/${database}` });
const secret = randomUUID() + randomUUID();
let dataDir: string;
const apps: Awaited<ReturnType<typeof createApp>>[] = [];
async function app() { const instance = await createApp({ pool, dataDir, authSecret: secret }); apps.push(instance); return instance; }
function configure(ids = '12345') {
  vi.stubEnv('AI_NOTES_GITHUB_CLIENT_ID', 'synthetic-client');
  vi.stubEnv('AI_NOTES_GITHUB_CLIENT_SECRET', 'synthetic-client-secret');
  vi.stubEnv('AI_NOTES_GITHUB_ALLOWED_IDS', ids);
}
type App = Awaited<ReturnType<typeof app>>;
function cookie(response: { cookies: { name: string; value: string }[] }) { return response.cookies.map((c) => `${c.name}=${c.value}`).join('; '); }
async function oauth(instance: App, id: number, email = `github-${id}@example.test`, electronQuery = '', useProxy = false) {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(`${origin}/api/auth/`)) {
      const response = await instance.inject({ method: 'POST', url: url.slice(origin.length), headers: { origin, 'content-type': 'application/json' }, payload: JSON.parse(String(init?.body ?? '{}')) });
      const headers = new Headers();
      for (const [key, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) for (const entry of value) headers.append(key, entry);
        else if (value !== undefined) headers.set(key, String(value));
      }
      return new Response(response.body, { status: response.statusCode, headers });
    }
    if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'synthetic-access-token', token_type: 'bearer', scope: 'read:user,user:email' });
    if (url === 'https://api.github.com/user') return Response.json({ id, login: 'mutable-login', name: 'Synthetic user', email, avatar_url: null });
    if (url === 'https://api.github.com/user/emails') return Response.json([{ email, primary: true, verified: true }]);
    throw new Error('Unexpected outbound OAuth request');
  }));
  const start = useProxy ? await instance.inject({ url: `/api/auth/electron/init-oauth-proxy?provider=github&${electronQuery}` }) : await instance.inject({ method: 'POST', url: `/api/auth/sign-in/social${electronQuery ? `?${electronQuery}` : ''}`, headers: { origin }, payload: { provider: 'github', callbackURL: `${origin}/` } });
  expect(start.statusCode, start.body).toBe(useProxy ? 302 : 200);
  const url = new URL(useProxy ? String(start.headers.location) : start.json<{ url: string }>().url);
  expect(url.origin).toBe('https://github.com');
  expect(url.searchParams.get('scope')?.split(' ').sort()).toEqual(['read:user', 'user:email']);
  return instance.inject({ url: `/api/auth/callback/github?code=synthetic-code&state=${encodeURIComponent(url.searchParams.get('state')!)}`, headers: { cookie: cookie(start) } });
}

describe.sequential('GitHub private admission with real isolated Postgres and synthetic SDK OAuth', () => {
  beforeAll(async () => { await admin.query(`CREATE DATABASE ${database}`); dataDir = await mkdtemp(join(tmpdir(), 'ai-notes-auth-')); }, 60_000);
  afterEach(async () => { for (const instance of apps.splice(0)) await instance.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => { await pool.end(); await admin.query(`DROP DATABASE IF EXISTS ${database}`); await admin.end(); if (dataDir) await rm(dataDir, { recursive: true, force: true }); });
  it('defaults to email/password without changing existing signup or sessions', async () => {
    const instance = await app();
    expect((await instance.inject('/api/auth/providers')).json()).toEqual({ github: false, emailPassword: true });
    const signup = await instance.inject({ method: 'POST', url: '/api/auth/sign-up/email', headers: { origin }, payload: { email: 'legacy@example.test', password: 'synthetic-password-123', name: 'Legacy' } });
    expect(signup.statusCode).toBe(200);
    expect((await instance.inject({ url: '/api/notes', headers: { cookie: cookie(signup) } })).statusCode).toBe(200);
  });
  it('treats three empty optional deployment values as disabled, but never a partial configuration', async () => {
    vi.stubEnv('AI_NOTES_GITHUB_CLIENT_ID', ''); vi.stubEnv('AI_NOTES_GITHUB_CLIENT_SECRET', ''); vi.stubEnv('AI_NOTES_GITHUB_ALLOWED_IDS', '');
    const instance = await app();
    expect((await instance.inject('/api/auth/providers')).json()).toEqual({ github: false, emailPassword: true });
  });
  it('accepts only the exact official native callback and permits the SDK authorization proxy', async () => {
    configure(); const instance = await app();
    const start = await instance.inject({ method: 'POST', url: '/api/auth/sign-in/social', headers: { 'expo-origin': 'ainotes://' }, payload: { provider: 'github', callbackURL: 'ainotes://auth/callback' } });
    expect(start.statusCode, start.body).toBe(200);
    const proxy = await instance.inject({ url: `/api/auth/expo-authorization-proxy?authorizationURL=${encodeURIComponent(start.json<{ url: string }>().url)}` });
    expect(proxy.statusCode, proxy.body).toBe(302);
    expect(new URL(String(proxy.headers.location)).origin).toBe('https://github.com');
    for (const callbackURL of ['ainotes://evil', 'ainotes:///evil', 'ainotes://?url=https://evil.example', 'evil://', 'https://evil.example/']) {
      expect((await instance.inject({ method: 'POST', url: '/api/auth/sign-in/social', headers: { 'expo-origin': 'ainotes://' }, payload: { provider: 'github', callbackURL } })).statusCode).toBe(400);
    }
  });
  it.each([
    ['synthetic-client', undefined, '12345'],
    [undefined, 'synthetic-secret', '12345'],
    ['synthetic-client', 'synthetic-secret', undefined],
    ['', 'synthetic-secret', '12345'],
    ['synthetic-client', 'synthetic-secret', ''],
    ['synthetic-client', 'synthetic-secret', 'mutable-login'],
    ['synthetic-client', 'synthetic-secret', '12345,,67890'],
    ['synthetic-client', 'synthetic-secret', '00123'],
    ['bad client', 'synthetic-secret', '12345'],
    ['synthetic-client', 'bad secret\n', '12345'],
  ])('rejects partial or malformed configuration case %#', async (client, clientSecret, ids) => {
    vi.stubEnv('AI_NOTES_GITHUB_CLIENT_ID', client); vi.stubEnv('AI_NOTES_GITHUB_CLIENT_SECRET', clientSecret); vi.stubEnv('AI_NOTES_GITHUB_ALLOWED_IDS', ids);
    let failure: unknown;
    try { await app(); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/GitHub configuration/);
  });
  it('advertises GitHub-only mode and blocks email bypass and redirect/scope injection', async () => {
    configure(); const instance = await app();
    expect((await instance.inject('/api/auth/providers')).json()).toEqual({ github: true, emailPassword: false });
    for (const path of ['sign-in/email', 'sign-up/email', 'link-social']) expect((await instance.inject({ method: 'POST', url: `/api/auth/${path}`, headers: { origin }, payload: {} })).statusCode).toBe(403);
    for (const payload of [{ callbackURL: 'https://evil.example/' }, { callbackURL: '//evil.example/' }, { callbackURL: `${origin}/`, errorCallbackURL: 'https://evil.example/' }, { callbackURL: `${origin}/`, scopes: ['repo'] }]) {
      expect((await instance.inject({ method: 'POST', url: '/api/auth/sign-in/social', headers: { origin }, payload: { provider: 'github', ...payload } })).statusCode).toBe(400);
    }
  });
  it('denies a new unlisted identity before any user/account/session is persisted', async () => {
    configure(); const instance = await app();
    const before = await pool.query('SELECT (SELECT count(*) FROM "user") AS users, (SELECT count(*) FROM account) AS accounts, (SELECT count(*) FROM session) AS sessions');
    const response = await oauth(instance, 99999);
    expect(response.headers.location).not.toBe(`${origin}/`);
    const after = await pool.query('SELECT (SELECT count(*) FROM "user") AS users, (SELECT count(*) FROM account) AS accounts, (SELECT count(*) FROM session) AS sessions');
    expect(after.rows).toEqual(before.rows);
  });
  it('creates an allowed user, encrypts tokens, signs in again by ID, and rejects revoked sessions and returning OAuth', async () => {
    configure(); const instance = await app();
    const first = await oauth(instance, 12345);
    expect(first.headers.location, first.body).toBe(`${origin}/`);
    const headers = { cookie: cookie(first) };
    expect((await instance.inject({ url: '/api/notes', headers })).statusCode).toBe(200);
    const row = (await pool.query('SELECT "accessToken", "userId" FROM account WHERE "providerId"=$1 AND "accountId"=$2', ['github', '12345'])).rows[0];
    expect(row.accessToken).toBeTruthy(); expect(row.accessToken).not.toBe('synthetic-access-token');
    const second = await oauth(instance, 12345, 'renamed@example.test');
    expect(second.headers.location).toBe(`${origin}/`);
    expect((await pool.query('SELECT count(*)::int AS count FROM account WHERE "providerId"=$1 AND "accountId"=$2', ['github', '12345'])).rows[0].count).toBe(1);
    configure('67890'); const revoked = await app();
    expect((await revoked.inject({ url: '/api/notes', headers })).statusCode).toBe(401);
    expect((await revoked.inject({ url: '/api/auth/get-session', headers })).json()).toBeNull();
    const count = (await pool.query('SELECT count(*) FROM session')).rows;
    expect((await oauth(revoked, 12345)).headers.location).not.toBe(`${origin}/`);
    expect((await pool.query('SELECT count(*) FROM session')).rows).toEqual(count);
  });
  it('uses the official Electron proxy and PKCE single-use exchange, and gates transfer and exchange after revocation', async () => {
    configure('22222'); const instance = await app();
    const verifier = randomBytes(32).toString('base64url');
    const state = randomBytes(32).toString('base64url');
    const query = new URLSearchParams({ client_id: 'electron', state, code_challenge: createHash('sha256').update(verifier).digest('base64url') }).toString();
    const first = await oauth(instance, 22222, 'electron@example.test', query, true);
    expect(first.headers.location, first.body).toBe(`${origin}/`);
    expect(first.cookies.some((entry) => entry.name === 'better-auth.electron')).toBe(true);
    const headers = { cookie: cookie(first), origin };
    const transfer = () => instance.inject({ method: 'POST', url: `/api/auth/electron/transfer-user?${query}`, headers, payload: {} });
    const code = (await transfer()).json<{ electron_authorization_code: string }>().electron_authorization_code;
    expect(code).toBeTruthy();
    const exchange = (token: string, extra = {}) => instance.inject({ method: 'POST', url: '/api/auth/electron/token', headers: { origin }, payload: { token, state, code_verifier: verifier, ...extra } });
    const authenticated = await exchange(code);
    expect(authenticated.statusCode, authenticated.body).toBe(200);
    expect((await instance.inject({ url: '/api/notes', headers: { cookie: cookie(authenticated) } })).statusCode).toBe(200);
    expect((await exchange(code)).statusCode).toBe(404);
    const wrongCode = (await transfer()).json<{ electron_authorization_code: string }>().electron_authorization_code;
    expect((await exchange(wrongCode, { code_verifier: 'wrong-proof' })).statusCode).toBe(400);
    const pending = (await transfer()).json<{ electron_authorization_code: string }>().electron_authorization_code;
    configure('33333'); const revoked = await app();
    expect((await revoked.inject({ method: 'POST', url: `/api/auth/electron/transfer-user?${query}`, headers, payload: {} })).statusCode).toBe(401);
    const sessions = (await pool.query('SELECT count(*) FROM session')).rows;
    const denied = await revoked.inject({ method: 'POST', url: '/api/auth/electron/token', headers: { origin }, payload: { token: pending, state, code_verifier: verifier } });
    expect(denied.statusCode).toBeGreaterThanOrEqual(400);
    expect((await pool.query('SELECT count(*) FROM session')).rows).toEqual(sessions);
    expect((await revoked.inject({ url: '/api/auth/get-session', headers: { cookie: cookie(authenticated) } })).json()).toBeNull();
  });
  it('never implicitly links an allowed GitHub ID to an email/password user or admits an email-only old session', async () => {
    const legacy = await app();
    const signup = await legacy.inject({ method: 'POST', url: '/api/auth/sign-up/email', headers: { origin }, payload: { email: 'collision@example.test', password: 'synthetic-password-123', name: 'Legacy' } });
    expect(signup.statusCode).toBe(200);
    await pool.query('UPDATE "user" SET "emailVerified"=true WHERE email=$1', ['collision@example.test']);
    configure('54321'); const privateApp = await app();
    expect((await privateApp.inject({ url: '/api/notes', headers: { cookie: cookie(signup) } })).statusCode).toBe(401);
    expect((await oauth(privateApp, 54321, 'collision@example.test')).headers.location).not.toBe(`${origin}/`);
    expect((await pool.query('SELECT count(*)::int AS count FROM account a JOIN "user" u ON u.id=a."userId" WHERE u.email=$1 AND a."providerId"=$2', ['collision@example.test', 'github'])).rows[0].count).toBe(0);
  });
});
