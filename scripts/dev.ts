import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { access, mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { startLocalRuntime } from './local.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
function hotDevelopmentEnvironment(parent: NodeJS.ProcessEnv, databaseUrl: string, secretSeed: string): NodeJS.ProcessEnv {
  const enabled = parent.AI_NOTES_ENABLE_MODEL === '1';
  if (enabled && !parent.DEEPSEEK_API_KEY?.trim()) throw new Error('Explicit development models require DEEPSEEK_API_KEY');
  const env: NodeJS.ProcessEnv = {
    PATH: parent.PATH, HOME: parent.HOME, TMPDIR: parent.TMPDIR,
    NODE_ENV: 'development', AI_NOTES_HOST: '127.0.0.1', AI_NOTES_PORT: '4342',
    AI_NOTES_DATABASE_URL: databaseUrl, AI_NOTES_DATA_DIR: resolve(root, '.data/hot-dev'),
    AI_NOTES_WHISPER_MODEL_DIR: parent.AI_NOTES_WHISPER_MODEL_DIR ?? resolve(root, '.data/whisper-model'),
    AI_NOTES_AUTH_SECRET: createHmac('sha256', secretSeed).update('ai-notes-isolated-hot-development').digest('hex'),
    AI_NOTES_AUTH_BASE_URL: 'http://127.0.0.1:4343', AI_NOTES_ALLOW_SIGNUP: '1',
    AI_NOTES_DEV_API_ORIGIN: 'http://127.0.0.1:4342', AI_NOTES_ENABLE_MODEL: enabled ? '1' : '0',
    AI_NOTES_MODEL_PROVIDER: 'deepseek', AI_NOTES_MODEL: parent.AI_NOTES_MODEL ?? 'deepseek-flash',
    LANGSMITH_TRACING: 'false', LANGSMITH_TRACING_V2: 'false', LANGCHAIN_TRACING: '', LANGCHAIN_TRACING_V2: 'false',
    OTEL_ENABLED: 'false', LANGSMITH_OTEL_ENABLED: 'false', LANGCHAIN_OTEL_ENABLED: 'false',
  };
  if (enabled) env.DEEPSEEK_API_KEY = parent.DEEPSEEK_API_KEY;
  for (const name of ['AI_NOTES_GITHUB_CLIENT_ID', 'AI_NOTES_GITHUB_CLIENT_SECRET', 'AI_NOTES_GITHUB_ALLOWED_IDS']) if (parent[name]) env[name] = parent[name];
  return env;
}
export function developmentEnvironment(parent: NodeJS.ProcessEnv, runtime: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!runtime.AI_NOTES_DB_PASSWORD) throw new Error('Dedicated local database credentials are missing');
  const url = new URL('postgres://ainotes@127.0.0.1:55440/ainotes_hot');
  url.password = runtime.AI_NOTES_DB_PASSWORD;
  return hotDevelopmentEnvironment(parent, url.href, runtime.AI_NOTES_DB_PASSWORD);
}
export function externalDevelopmentEnvironment(parent: NodeJS.ProcessEnv, databaseUrl: string): NodeJS.ProcessEnv {
  const url = new URL(databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.search || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('External development database must be a local PostgreSQL URL without query overrides');
  const database = decodeURIComponent(url.pathname.slice(1));
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(database)) throw new Error('External development database name must be a plain identifier');
  return hotDevelopmentEnvironment(parent, url.href, url.password || 'ai-notes-external-hot-development');
}
async function prepareExternalDatabase(databaseUrl: string, explicit: boolean): Promise<boolean> {
  let url: URL;
  try { url = new URL(databaseUrl); } catch { url = new URL('postgres://invalid'); }
  const database = decodeURIComponent(url.pathname.slice(1));
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.search || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(database)) {
    if (explicit) throw new Error('External development database must be a local PostgreSQL URL with a plain database name and no query overrides');
    return false;
  }
  const admin = new URL(url.href);
  admin.pathname = '/postgres';
  const client = new Client({ connectionString: admin.href, connectionTimeoutMillis: explicit ? 5_000 : 1_500 });
  client.on('error', () => undefined);
  try {
    await client.connect();
    const exists = await client.query('SELECT 1 FROM pg_database WHERE datname=$1', [database]);
    if (!exists.rowCount) await client.query(`CREATE DATABASE "${database.replaceAll('"', '""')}"`);
    return true;
  } catch (error) {
    if (explicit) throw error;
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}
async function available(port: number) {
  const server = createServer(connection => connection.destroy());
  await new Promise<void>((accept, reject) => { server.once('error', () => reject(new Error(`Local development port ${port} is occupied; no process was stopped`))); server.listen(port, '127.0.0.1', accept); });
  return server;
}
async function main() {
  if (process.argv.length > 2) throw new Error('Usage: pnpm dev (loopback or Docker PostgreSQL, isolated hot API 4342 and Web 4343)');
  const slot = await available(4344);
  const children: ChildProcess[] = [];
  let stopping = false;
  function stop(code: number) {
    if (stopping) return;
    stopping = true;
    for (const child of children) {
      if (!child.pid) continue;
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* The owned process group may already have exited. */ }
    }
    const timer = setTimeout(() => {
      for (const child of children) if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ } }
    }, 5_000);
    timer.unref();
    slot.close();
    process.exitCode = code;
  }
  process.once('SIGINT', () => stop(0)); process.once('SIGTERM', () => stop(0));
  try {
    for (const port of [4342, 4343]) { const probe = await available(port); await new Promise<void>(accept => probe.close(() => accept())); }
    const installEnv = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, AI_NOTES_ENABLE_MODEL: '0' };
    try { await access(resolve(root, 'node_modules/.bin/tsx')); await access(resolve(root, 'node_modules/.bin/vite')); }
    catch {
      const install = spawnSync('pnpm', ['install', '--frozen-lockfile'], { cwd: root, env: installEnv, stdio: 'inherit', timeout: 600_000 });
      if (install.status !== 0) throw new Error('Root dependencies could not be installed');
    }
    if (stopping) return;
    const explicitExternal = process.env.AI_NOTES_DEV_DATABASE_URL?.trim();
    const externalUrl = explicitExternal || 'postgres://ainotes@127.0.0.1:55440/ainotes_hot';
    let env: NodeJS.ProcessEnv;
    let databaseLabel: string;
    if (await prepareExternalDatabase(externalUrl, Boolean(explicitExternal))) {
      env = externalDevelopmentEnvironment(process.env, externalUrl);
      databaseLabel = 'external persistent database';
    } else {
      const runtime = await startLocalRuntime({ databaseOnly: true });
      if (stopping) return;
      env = developmentEnvironment(process.env, runtime);
      const sql = ['exec', 'ai-notes-local-postgres-1', 'psql', '-U', 'ainotes', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-tAc'];
      const exists = execFileSync('docker', [...sql, "SELECT 1 FROM pg_database WHERE datname='ainotes_hot'"], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      if (!exists) execFileSync('docker', [...sql, 'CREATE DATABASE ainotes_hot OWNER ainotes'], { timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
      databaseLabel = 'isolated database/assets';
    }
    await mkdir(env.AI_NOTES_DATA_DIR!, { recursive: true, mode: 0o700 });
    for (const args of [['exec', 'tsx', 'watch', 'apps/api/src/main.ts'], ['exec', 'vite', '--config', 'apps/web/vite.config.ts', '--port', '4343']]) {
      const child = spawn('pnpm', args, { cwd: root, env, detached: true, stdio: 'inherit' });
      children.push(child);
      child.on('error', () => stop(1)); child.on('exit', code => { if (!stopping) stop(code ?? 1); });
    }
    const deadline = Date.now() + 60_000;
    while (!stopping) {
      const ready = await Promise.all([4342, 4343].map(port => fetch(`http://127.0.0.1:${port}${port === 4342 ? '/api/health' : '/'}`, { signal: AbortSignal.timeout(2_000) }).then(response => response.ok).catch(() => false)));
      if (ready.every(Boolean)) { console.log(`READY hot development: http://127.0.0.1:4343; API 4342; ${databaseLabel}; Ctrl+C stops only these children, data stays`); break; }
      if (Date.now() >= deadline) throw new Error('Hot development readiness timed out');
      await new Promise(accept => setTimeout(accept, 500));
    }
  } catch { console.error('Hot development failed; check Docker, local port availability and dependency installation. Credentials suppressed; no existing data or processes removed.'); stop(1); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
