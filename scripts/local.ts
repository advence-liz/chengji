import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type LocalRuntime = { Config: { Env: string[]; Labels: Record<string, string> } };
export function localEnvironment(parent: NodeJS.ProcessEnv, existing: { postgres?: LocalRuntime; app?: LocalRuntime; postgresData?: boolean; assetsData?: boolean } = {}): NodeJS.ProcessEnv {
  function environment(runtime: LocalRuntime | undefined, service: string): Record<string, string> {
    if (!runtime) return {};
    if (runtime.Config.Labels['com.docker.compose.project'] !== 'ai-notes-local' || runtime.Config.Labels['com.docker.compose.service'] !== service) throw new Error('Local startup refuses unrelated containers');
    return Object.fromEntries(runtime.Config.Env.map(entry => { const index = entry.indexOf('='); return [entry.slice(0, index), entry.slice(index + 1)]; }));
  }
  const database = environment(existing.postgres, 'postgres');
  const app = environment(existing.app, 'app');
  if ((!existing.postgres && existing.postgresData && !parent.AI_NOTES_DB_PASSWORD) || (!existing.app && existing.assetsData && !parent.AI_NOTES_AUTH_SECRET)) throw new Error('Local retained volumes require original credentials; refusing to generate replacements');
  if ((existing.postgres && !database.POSTGRES_PASSWORD) || (existing.app && (!app.AI_NOTES_AUTH_SECRET || !existing.postgres))) throw new Error('Local runtime credentials are missing; refusing to replace existing data');
  const password = database.POSTGRES_PASSWORD ?? parent.AI_NOTES_DB_PASSWORD ?? randomBytes(32).toString('hex');
  const secret = app.AI_NOTES_AUTH_SECRET ?? parent.AI_NOTES_AUTH_SECRET ?? randomBytes(48).toString('hex');
  if ((existing.postgres && parent.AI_NOTES_DB_PASSWORD && parent.AI_NOTES_DB_PASSWORD !== password) || (existing.app && parent.AI_NOTES_AUTH_SECRET && parent.AI_NOTES_AUTH_SECRET !== secret)) throw new Error('Local startup is refusing to rotate existing credentials');
  const url = new URL('postgres://ainotes@postgres:5432/ainotes'); url.password = password;
  if ((existing.app && app.AI_NOTES_DATABASE_URL !== url.href) || (parent.AI_NOTES_LOCAL_DATABASE_URL && parent.AI_NOTES_LOCAL_DATABASE_URL !== url.href)) throw new Error('Local database configuration does not match its dedicated container');
  const enabled = parent.AI_NOTES_ENABLE_MODEL ?? app.AI_NOTES_ENABLE_MODEL ?? '0';
  const key = parent.DEEPSEEK_API_KEY ?? app.DEEPSEEK_API_KEY ?? '';
  if (!['0', '1'].includes(enabled) || (enabled === '1' && !key)) throw new Error('Explicit local model configuration requires DEEPSEEK_API_KEY and AI_NOTES_ENABLE_MODEL=1');
  const env: NodeJS.ProcessEnv = { AI_NOTES_DB_PASSWORD: password, AI_NOTES_LOCAL_DATABASE_URL: url.href, AI_NOTES_AUTH_SECRET: secret, AI_NOTES_ENABLE_MODEL: enabled, AI_NOTES_MODEL: parent.AI_NOTES_MODEL ?? app.AI_NOTES_MODEL ?? 'deepseek-flash', DEEPSEEK_API_KEY: key };
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH']) if (parent[name] !== undefined) env[name] = parent[name];
  for (const name of ['AI_NOTES_GITHUB_CLIENT_ID', 'AI_NOTES_GITHUB_CLIENT_SECRET', 'AI_NOTES_GITHUB_ALLOWED_IDS']) env[name] = parent[name] ?? app[name] ?? '';
  return env;
}

export function localComposeArguments(existingApp: boolean, rebuild = false, databaseOnly = false): string[] {
  return ['compose', '-f', 'infra/compose.local.yml', 'up', ...(databaseOnly ? [] : [rebuild || !existingApp ? '--build' : '--no-build']), '--detach', '--wait', ...(databaseOnly ? ['postgres'] : [])];
}

export async function startLocalRuntime(options: { rebuild?: boolean; databaseOnly?: boolean } = {}): Promise<NodeJS.ProcessEnv> {
  const slot = createServer(connection => connection.destroy());
  await new Promise<void>((accept, reject) => { slot.once('error', () => reject(new Error('Local startup is already running, or its coordination port 4341 is occupied'))); slot.listen(4341, '127.0.0.1', accept); });
  try {
    const names = execFileSync('docker', ['ps', '--all', '--format', '{{.Names}}'], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n');
    const existing: { postgres?: LocalRuntime; app?: LocalRuntime; postgresData?: boolean; assetsData?: boolean } = {};
    for (const service of ['postgres', 'app'] as const) {
      const name = `ai-notes-local-${service}-1`;
      if (names.includes(name)) existing[service] = JSON.parse(execFileSync('docker', ['inspect', name], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }))[0];
    }
    const volumes = execFileSync('docker', ['volume', 'ls', '--filter', 'label=com.docker.compose.project=ai-notes-local', '--format', '{{.Name}}'], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n');
    existing.postgresData = volumes.includes('ai-notes-local_postgres-data');
    existing.assetsData = volumes.includes('ai-notes-local_assets');
    const env = localEnvironment(process.env, existing);
    const result = spawnSync('docker', localComposeArguments(Boolean(existing.app), options.rebuild, options.databaseOnly), { cwd: fileURLToPath(new URL('..', import.meta.url)), env, stdio: 'inherit', timeout: 600_000 });
    if (result.status !== 0) throw new Error('Local Docker startup failed');
    if (!options.databaseOnly) {
      const deadline = Date.now() + 60_000;
      while (true) {
        if (await fetch('http://127.0.0.1:4340/api/health', { signal: AbortSignal.timeout(2_000) }).then(response => response.ok).catch(() => false)) break;
        if (Date.now() >= deadline) throw new Error('Local API readiness timed out');
        await new Promise(accept => setTimeout(accept, 500));
      }
      console.log('Local Docker runtime: http://127.0.0.1:4340; existing credentials and volumes preserved; no credential files written');
    }
    return env;
  } finally { await new Promise<void>(accept => slot.close(() => accept())); }
}
async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage: node scripts/local.ts [--rebuild | --status]\nFirst launch builds Docker; later launches reuse its image. --rebuild applies source changes. No host dependencies or credential files required.');
    return;
  }
  if (args.length === 1 && args[0] === '--status') {
    const available = await fetch('http://127.0.0.1:4340/api/health', { signal: AbortSignal.timeout(3_000) }).then(response => response.ok).catch(() => false);
    console.log(JSON.stringify({ url: 'http://127.0.0.1:4340', available, changedRuntime: false }));
    process.exitCode = available ? 0 : 1;
    return;
  }
  if (args.length > 1 || (args.length === 1 && args[0] !== '--rebuild')) throw new Error('Invalid local startup arguments');
  await startLocalRuntime({ rebuild: args[0] === '--rebuild' });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); } catch { console.error('Local startup failed; verify Docker availability, dedicated container ownership and matching process configuration. Runtime values suppressed; no data removed.'); process.exitCode = 1; }
}
