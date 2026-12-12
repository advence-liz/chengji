import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../apps/api/src/app.js';
import { textToDocument, type DocumentNode, type Note, type Proposal } from '../../packages/core/src/index.js';

const databaseUrl = process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes';
const testDatabase = `api_test_${randomUUID().replaceAll('-', '')}`;
const admin = new Pool({ connectionString: databaseUrl });
const testUrl = new URL(databaseUrl);
testUrl.pathname = `/${testDatabase}`;
const pool = new Pool({ connectionString: testUrl.toString() });
let dataDir: string;
let app: Awaited<ReturnType<typeof createApp>>;
let alice: string;
let bob: string;

async function signup(email: string) {
  const response = await app.inject({ method: 'POST', url: '/api/auth/sign-up/email', headers: { origin: 'http://127.0.0.1:4317', 'content-type': 'application/json' }, payload: { email, password: 'test-only-password-789', name: 'Personal account' } });
  expect(response.statusCode, response.body).toBe(200);
  return response.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
}
async function note(cookie = alice) {
  const response = await app.inject({ method: 'POST', url: '/api/notes', headers: { cookie }, payload: { title: 'Travel plan', document: textToDocument('Original text') } });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<Note>();
}

describe.sequential('private notes API with real Postgres and Better Auth', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${testDatabase}`);
    dataDir = await mkdtemp(join(tmpdir(), 'ai-notes-api-'));
    app = await createApp({ pool, dataDir, authSecret: randomUUID() + randomUUID() });
    alice = await signup(`alice-${randomUUID()}@example.test`);
    bob = await signup(`bob-${randomUUID()}@example.test`);
  }, 60_000);
  afterAll(async () => {
    await app?.close();
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${testDatabase}`);
    await admin.end();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it.each([1, 3])('serializes concurrent first-start migrations (%i applications)', async (count) => {
    const name = `startup_test_${randomUUID().replaceAll('-', '')}`;
    const url = new URL(databaseUrl);
    url.pathname = `/${name}`;
    await admin.query(`CREATE DATABASE ${name}`);
    const startupPool = new Pool({ connectionString: url.toString() });
    const applications: Awaited<ReturnType<typeof createApp>>[] = [];
    try {
      // The single-start case deterministically catches late DDL; concurrent starts
      // also exercise the real database-wide lock, held by a separate session.
      await startupPool.query(`
        CREATE FUNCTION require_bootstrap_lock() RETURNS event_trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM pg_locks
            WHERE locktype = 'advisory' AND granted
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
              AND classid = hashtext(current_database())::bit(32)::bigint
              AND objid = hashtext('ai-notes:migrations')::bit(32)::bigint
              AND objsubid = 2
          ) THEN
            RAISE EXCEPTION 'Startup DDL escaped migration lock: %', tg_tag;
          END IF;
        END $$;
        CREATE EVENT TRIGGER check_bootstrap_lock ON ddl_command_start
          EXECUTE FUNCTION require_bootstrap_lock();
      `);
      const results = await Promise.allSettled(Array.from({ length: count }, () => createApp({ pool: startupPool, dataDir, authSecret: randomUUID() + randomUUID() })));
      for (const result of results) if (result.status === 'fulfilled') applications.push(result.value);
      expect(results.filter((result) => result.status === 'rejected').map((result) => (result as PromiseRejectedResult).reason)).toEqual([]);
      expect(applications).toHaveLength(count);
    } finally {
      await Promise.all(applications.map((instance) => instance.close()));
      await startupPool.end();
      await admin.query(`DROP DATABASE ${name}`);
    }
  });

  it('bounds connection acquisition for the owned database pool', async () => {
    let timeout: number | undefined;
    const instance = await createApp({ databaseUrl: testUrl.toString(), dataDir, authSecret: randomUUID() + randomUUID(), registerRoutes(_app, services) { timeout = services.pool.options.connectionTimeoutMillis; } });
    try { expect(timeout).toBe(5000); }
    finally { await instance.close(); }
  });

  it.each([undefined, '0', 'true', '1'])('requires the explicit production signup opt-in: %s', async (flag) => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('AI_NOTES_ALLOW_SIGNUP', flag);
    const instance = await createApp({ pool, dataDir, authSecret: randomUUID() + randomUUID() });
    const email = `production-${randomUUID()}@example.test`;
    try {
      const response = await instance.inject({ method: 'POST', url: '/api/auth/sign-up/email', headers: { origin: 'http://127.0.0.1:4317' }, payload: { email, password: 'test-only-password-789', name: 'Personal account' } });
      expect(response.statusCode, response.json<{ code?: string }>().code).toBe(flag === '1' ? 200 : 400);
      if (flag !== '1') expect(response.json<{ code: string }>().code).toBe('EMAIL_PASSWORD_SIGN_UP_DISABLED');
      const users = await pool.query('SELECT count(*)::int AS count FROM "user" WHERE email=$1', [email]);
      expect(users.rows[0].count).toBe(flag === '1' ? 1 : 0);
    } finally { await instance.close(); }
  });

  it('allows existing users to sign in while registration is disabled', async () => {
    const email = `existing-${randomUUID()}@example.test`;
    await signup(email);
    const instance = await createApp({ pool, dataDir, authSecret: randomUUID() + randomUUID(), allowSignUp: false });
    try {
      const registration = await instance.inject({ method: 'POST', url: '/api/auth/sign-up/email', headers: { origin: 'http://127.0.0.1:4317' }, payload: { email: `blocked-${randomUUID()}@example.test`, password: 'test-only-password-789', name: 'Blocked account' } });
      expect(registration.statusCode).toBe(400);
      expect(registration.json<{ code: string }>().code).toBe('EMAIL_PASSWORD_SIGN_UP_DISABLED');
      const login = await instance.inject({ method: 'POST', url: '/api/auth/sign-in/email', headers: { origin: 'http://127.0.0.1:4317' }, payload: { email, password: 'test-only-password-789' } });
      expect(login.statusCode, login.body).toBe(200);
      const cookie = login.cookies.map((entry) => `${entry.name}=${entry.value}`).join('; ');
      expect((await instance.inject({ url: '/api/notes', headers: { cookie } })).statusCode).toBe(200);
    } finally { await instance.close(); }
  });

  it('rejects anonymous requests and untrusted write origins', async () => {
    expect((await app.inject('/api/notes')).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/notes', headers: { cookie: alice, origin: 'https://untrusted.example' }, payload: { title: 'Unsafe', document: textToDocument('x') } })).statusCode).toBe(403);
  });

  it('uses real password login and invalidates a signed-out session', async () => {
    const email = `session-${randomUUID()}@example.test`;
    await signup(email);
    const login = await app.inject({ method: 'POST', url: '/api/auth/sign-in/email', headers: { origin: 'http://127.0.0.1:4317' }, payload: { email, password: 'test-only-password-789' } });
    expect(login.statusCode, login.body).toBe(200);
    const cookie = login.cookies.map((entry) => `${entry.name}=${entry.value}`).join('; ');
    expect((await app.inject({ url: '/api/notes', headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/auth/sign-out', headers: { cookie, origin: 'http://127.0.0.1:4317' }, payload: {} })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/notes', headers: { cookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/auth/sign-in/email', headers: { origin: 'http://127.0.0.1:4317' }, payload: { email, password: 'incorrect-password' } })).statusCode).toBe(401);
  });

  it('isolates notes, versions, proposals and folders by account', async () => {
    const created = await note();
    const other = { cookie: bob };
    expect((await app.inject({ url: `/api/notes/${created.id}`, headers: other })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/notes/${created.id}/versions`, headers: other })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PATCH', url: `/api/notes/${created.id}`, headers: other, payload: { baseRevision: 1, title: 'Stolen' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/notes/${created.id}/proposals`, headers: other, payload: { baseRevision: 1, title: 'Stolen', document: textToDocument('stolen'), summary: 'attack' } })).statusCode).toBe(404);
    const list = await app.inject({ url: '/api/notes', headers: other });
    expect(list.json<Note[]>().some((entry) => entry.id === created.id)).toBe(false);
  });

  it('preserves a new edit when a stale save arrives', async () => {
    const created = await note();
    const save = await app.inject({ method: 'PATCH', url: `/api/notes/${created.id}`, headers: { cookie: alice }, payload: { baseRevision: 1, title: 'New edit' } });
    expect(save.statusCode).toBe(200);
    expect(save.json<Note>().revision).toBe(2);
    const stale = await app.inject({ method: 'PATCH', url: `/api/notes/${created.id}`, headers: { cookie: alice }, payload: { baseRevision: 1, title: 'Old edit' } });
    expect(stale.statusCode).toBe(409);
    expect((await app.inject({ url: `/api/notes/${created.id}`, headers: { cookie: alice } })).json<Note>().title).toBe('New edit');
  });

  it('accepts an immutable proposal only once and refuses a stale proposal', async () => {
    const created = await note();
    const proposal = await app.inject({ method: 'POST', url: `/api/notes/${created.id}/proposals`, headers: { cookie: alice }, payload: { baseRevision: 1, title: 'AI edit', document: textToDocument('AI result'), summary: 'Rewrite' } });
    expect(proposal.statusCode, proposal.body).toBe(201);
    const id = proposal.json<Proposal>().id;
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${id}/accept`, headers: { cookie: alice } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${id}/accept`, headers: { cookie: alice }, payload: { baseRevision: 2 } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${id}/accept`, headers: { cookie: bob }, payload: { baseRevision: 1 } })).statusCode).toBe(404);
    const accepted = await app.inject({ method: 'POST', url: `/api/proposals/${id}/accept`, headers: { cookie: alice }, payload: { baseRevision: 1 } });
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json<Note>().revision).toBe(2);
    const repeated = await app.inject({ method: 'POST', url: `/api/proposals/${id}/accept`, headers: { cookie: alice }, payload: { baseRevision: 1 } });
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json<Note>().revision).toBe(2);
    const pending = (await app.inject({ method: 'POST', url: `/api/notes/${created.id}/proposals`, headers: { cookie: alice }, payload: { baseRevision: 2, title: 'Old AI edit', document: textToDocument('stale'), summary: 'Rewrite' } })).json<Proposal>();
    await app.inject({ method: 'PATCH', url: `/api/notes/${created.id}`, headers: { cookie: alice }, payload: { baseRevision: 2, title: 'Manual edit' } });
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${pending.id}/accept`, headers: { cookie: alice }, payload: { baseRevision: 2 } })).statusCode).toBe(409);
    const originalResult = await app.inject({ method: 'POST', url: `/api/proposals/${id}/accept`, headers: { cookie: alice }, payload: { baseRevision: 1 } });
    expect(originalResult.json<Note>()).toEqual(accepted.json<Note>());
    expect((await app.inject({ url: `/api/notes/${created.id}`, headers: { cookie: alice } })).json<Note>()).toMatchObject({ title: 'Manual edit', revision: 3 });
  });

  it('serializes simultaneous confirmations of one proposal', async () => {
    const created = await note();
    const proposal = (await app.inject({ method: 'POST', url: `/api/notes/${created.id}/proposals`, headers: { cookie: alice }, payload: { baseRevision: 1, title: 'Confirmed', document: textToDocument('One result'), summary: 'Rewrite' } })).json<Proposal>();
    const responses = await Promise.all(Array.from({ length: 3 }, () => app.inject({ method: 'POST', url: `/api/proposals/${proposal.id}/accept`, headers: { cookie: alice }, payload: { baseRevision: 1 } })));
    expect(responses.map((response) => response.statusCode)).toEqual([200, 200, 200]);
    expect(responses.map((response) => response.json<Note>())).toEqual(Array.from({ length: 3 }, () => responses[0].json<Note>()));
    expect(responses[0].json<Note>().revision).toBe(2);
    expect((await pool.query('SELECT count(*)::int AS count FROM note_versions WHERE note_id=$1', [created.id])).rows[0].count).toBe(2);
  });

  it('cannot accept a rejected proposal', async () => {
    const created = await note();
    const proposal = (await app.inject({ method: 'POST', url: `/api/notes/${created.id}/proposals`, headers: { cookie: alice }, payload: { baseRevision: 1, title: 'Reject me', document: textToDocument('no'), summary: 'Rejected edit' } })).json<Proposal>();
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposal.id}/reject`, headers: { cookie: alice } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/proposals/${proposal.id}/accept`, headers: { cookie: alice }, payload: { baseRevision: 1 } })).statusCode).toBe(409);
  });

  it('restores a historical version as a new version and persists trash state', async () => {
    const created = await note();
    await app.inject({ method: 'PATCH', url: `/api/notes/${created.id}`, headers: { cookie: alice }, payload: { baseRevision: 1, title: 'Edited' } });
    expect((await app.inject({ method: 'POST', url: `/api/notes/${created.id}/versions/1/restore`, headers: { cookie: alice }, payload: { baseRevision: 1 } })).statusCode).toBe(409);
    const restored = await app.inject({ method: 'POST', url: `/api/notes/${created.id}/versions/1/restore`, headers: { cookie: alice }, payload: { baseRevision: 2 } });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json<Note>()).toMatchObject({ title: 'Travel plan', revision: 3 });
    expect((await app.inject({ method: 'DELETE', url: `/api/notes/${created.id}`, headers: { cookie: alice } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/notes?trash=1', headers: { cookie: alice } })).json<Note[]>().some((entry) => entry.id === created.id)).toBe(true);
    expect((await app.inject({ method: 'POST', url: `/api/notes/${created.id}/restore`, headers: { cookie: alice } })).json<Note>().deletedAt).toBeNull();
    const versionCount = await pool.query('SELECT count(*)::int AS count FROM note_versions WHERE note_id=$1', [created.id]);
    expect(versionCount.rows[0].count).toBeGreaterThanOrEqual(3);
  });

  it('ranks quick lookup by title, returns summaries only and excludes trash and other accounts', async () => {
    const create = async (cookie: string, title: string, body: string) => {
      const result = await app.inject({ method: 'POST', url: '/api/notes', headers: { cookie }, payload: { title, document: textToDocument(body) } });
      expect(result.statusCode).toBe(201);
      return result.json<Note>();
    };
    const titleMatch = await create(alice, 'Q% lookup', 'hidden contents');
    const bodyMatch = await create(alice, 'Related note', 'Q% lookup');
    const trashed = await create(alice, 'Q% lookup trash', '');
    await create(bob, 'Q% lookup foreign', '');
    await create(alice, 'QA lookup literal mismatch', '');
    expect((await app.inject({ method: 'DELETE', url: `/api/notes/${trashed.id}`, headers: { cookie: alice } })).statusCode).toBe(200);
    const response = await app.inject({ url: `/api/notes/lookup?q=${encodeURIComponent('q% lookup')}`, headers: { cookie: alice } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual([titleMatch, bodyMatch].map(({ id, title, updatedAt }) => ({ id, title, updatedAt })));
    const formatted = await app.inject({ method: 'POST', url: '/api/notes', headers: { cookie: alice }, payload: {
      title: 'Formatted', document: { type: 'doc', content: [{ type: 'paragraph', content: [
        { type: 'text', text: '可见正' }, { type: 'text', text: '文', marks: [{ type: 'bold' }] },
      ] }] },
    } });
    expect(formatted.statusCode).toBe(201);
    const lookup = async (q: string) => (await app.inject({ url: `/api/notes/lookup?q=${encodeURIComponent(q)}`, headers: { cookie: alice } })).json();
    expect(await lookup('paragraph')).toEqual([]);
    expect(await lookup('可见正文')).toEqual([expect.objectContaining({ id: formatted.json<Note>().id })]);
  });

  it('reads an owned trashed note only with the explicit read-only trash flag', async () => {
    const created = await note();
    expect((await app.inject({ method: 'DELETE', url: `/api/notes/${created.id}`, headers: { cookie: alice } })).statusCode).toBe(200);
    expect((await app.inject({ url: `/api/notes/${created.id}`, headers: { cookie: alice } })).statusCode).toBe(404);
    const trashed = await app.inject({ url: `/api/notes/${created.id}?trash=1`, headers: { cookie: alice } });
    expect(trashed.statusCode, trashed.body).toBe(200);
    expect(trashed.json<Note>()).toMatchObject({ id: created.id, title: 'Travel plan', revision: 2 });
    expect(trashed.json<Note>().deletedAt).not.toBeNull();
    expect((await app.inject({ url: `/api/notes/${created.id}?trash=1`, headers: { cookie: bob } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PATCH', url: `/api/notes/${created.id}?trash=1`, headers: { cookie: alice }, payload: { baseRevision: 2, title: 'Not writable' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/notes/${created.id}/proposals`, headers: { cookie: alice }, payload: { baseRevision: 2, title: 'Not writable', document: textToDocument('AI change'), summary: 'Rewrite' } })).statusCode).toBe(404);
    const live = await note();
    expect((await app.inject({ url: `/api/notes/${live.id}?trash=1`, headers: { cookie: alice } })).statusCode).toBe(404);
  });

  it('rejects cross-account folders and nonempty folder deletion', async () => {
    const folderResponse = await app.inject({ method: 'POST', url: '/api/folders', headers: { cookie: alice }, payload: { name: 'Private folder' } });
    expect(folderResponse.statusCode, folderResponse.body).toBe(201);
    const folder = folderResponse.json<{ id: string }>();
    expect((await app.inject({ method: 'POST', url: '/api/notes', headers: { cookie: bob }, payload: { title: 'Attack', document: textToDocument('x'), folderId: folder.id } })).statusCode).toBe(404);
    await app.inject({ method: 'POST', url: '/api/notes', headers: { cookie: alice }, payload: { title: 'Inside', document: textToDocument('x'), folderId: folder.id } });
    expect((await app.inject({ method: 'DELETE', url: `/api/folders/${folder.id}`, headers: { cookie: alice } })).statusCode).toBe(409);
  });

  it('serializes simultaneous saves rather than losing one update', async () => {
    const created = await note();
    const responses = await Promise.all(['First', 'Second'].map((title) => app.inject({ method: 'PATCH', url: `/api/notes/${created.id}`, headers: { cookie: alice }, payload: { baseRevision: 1, title } })));
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    expect((await app.inject({ url: `/api/notes/${created.id}`, headers: { cookie: alice } })).json<Note>().revision).toBe(2);
  });

  it('keeps uploaded media private and rejects forged content types', async () => {
    const boundary = `test-${randomUUID()}`;
    const content = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
    function body(bytes: Buffer) {
      return Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="photo.png"\r\nContent-Type: image/png\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    }
    const uploaded = await app.inject({ method: 'POST', url: '/api/assets', headers: { cookie: alice, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: body(content) });
    expect(uploaded.statusCode, uploaded.body).toBe(201);
    const asset = uploaded.json<{ url: string }>();
    expect((await app.inject({ url: asset.url, headers: { cookie: alice } })).rawPayload).toEqual(content);
    expect((await app.inject({ url: asset.url, headers: { cookie: bob } })).statusCode).toBe(404);
    const doc = { type: 'doc', content: [{ type: 'image', attrs: { src: asset.url } }] };
    expect((await app.inject({ method: 'POST', url: '/api/notes', headers: { cookie: alice }, payload: { title: 'Image note', document: doc } })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: '/api/notes', headers: { cookie: bob }, payload: { title: 'Stolen image', document: doc } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/assets', headers: { cookie: alice, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: body(Buffer.from('<script>forged</script>')) })).statusCode).toBe(400);
  });

  it('rejects deeply nested input without overflowing the document parser', async () => {
    let nested: DocumentNode = { type: 'paragraph', content: [] };
    for (let depth = 0; depth < 2000; depth += 1) nested = { type: 'blockquote', content: [nested] };
    const response = await app.inject({ method: 'POST', url: '/api/notes', headers: { cookie: alice }, payload: { title: 'Deep document', document: { type: 'doc', content: [nested] } } });
    expect(response.statusCode, response.body).toBe(400);
  });

  it('validates document asset ownership rather than trusting a URL', async () => {
    const invalid = await app.inject({ method: 'POST', url: '/api/notes', headers: { cookie: alice }, payload: { title: 'Invalid asset', document: { type: 'doc', content: [{ type: 'image', attrs: { src: 'https://tracker.example/image.png' } }] } } });
    expect(invalid.statusCode).toBe(400);
  });
});
