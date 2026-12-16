import { migrateRuntimeManagement, registerRuntimeManagement, defaultRuntimeConfig, type RuntimeManagementStore } from './runtime-management.ts';
import { migrateSkillPackages, registerSkillPackageRoutes } from './skill-packages.ts';
import { agentToolRegistry, agentPromptDefinitions } from '../../../packages/agent/src/index.ts';
import { noteRoutes } from './note-routes.ts';
import { registerFileOrganization } from './file-organization.ts';
import { migrateWorkspace, registerWorkspaceRoutes, type WorkspaceSemanticSearch } from './workspace-service.ts';
import { migrateAgentStreams } from './agent-stream-store.ts';
import { migrateAgentRuns } from './agent-runs.ts';
import { migrateAgentCheckpoints } from './agent-checkpoints.ts';
import { migrateSelectionProposals } from './selection-proposals.ts';
import { migrateSemanticSearch, registerSemanticSearchRoutes } from './semantic-search.ts';
import { migrateLibrary, registerLibraryRoutes } from './library.ts';
import { migrateBackgroundTasks } from './background-tasks.ts';
import { migrateGeneratedFiles } from './generated-files.ts';
import { registerMaterialsRoutes } from './materials.ts';
import { createLocalAudioTranscriber, registerAudioTranscriptionRoutes, type AudioTranscriber } from './transcription.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join, resolve } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import { betterAuth } from 'better-auth';
import { expo } from '@better-auth/expo';
import { electron } from '@better-auth/electron';
import { getMigrations } from 'better-auth/db/migration';
import { Client, Pool } from 'pg';
import { z } from 'zod';
import { DomainError, type Asset, type Folder, type Note, type Proposal } from '../../../packages/core/src/index.js';
import { migrateNotes, NotesStore, type ProposalInput } from './store.js';
import { migrateConversationMemory } from './conversation-store.ts';
import { migratePersonalMemory } from './personal-memory.ts';
import { githubAuthConfiguration, privateAuthPolicy, validSocialSignIn } from './auth-policy.js';
import { databaseConnectionOptions } from './database-config.js';
import { localAgentPermit, postgresAgentPermit, type AcquireAgentPermit } from './agent-permit.ts';

export type ApiServices = {
  pool: Pool;
  dataDir: string;
  acquireAgentPermit: AcquireAgentPermit;
  runtimeManagement?: RuntimeManagementStore;
  workerReady?: () => boolean;
  semanticSearch?: WorkspaceSemanticSearch;
  requestSignal(request: FastifyRequest): AbortSignal | undefined;
  observeExecution?(request: FastifyRequest, execution: Promise<unknown>): void;
  requireUser(request: FastifyRequest): Promise<string>;
  getNote(userId: string, noteId: string): Promise<Note>;
  createProposal(userId: string, noteId: string, input: ProposalInput): Promise<Proposal>;
};
export type AppOptions = {
  pool?: Pool;
  localIdentity?: { id: string; name: string; email: string };
  requestSignal?(request: FastifyRequest): AbortSignal | undefined;
  observeExecution?(request: FastifyRequest, execution: Promise<unknown>): void;
  databaseUrl?: string;
  dataDir?: string;
  authSecret?: string;
  allowSignUp?: boolean;
  baseURL?: string;
  trustedOrigins?: string[];
  registerRoutes?(app: FastifyInstance, services: ApiServices): void | Promise<void>;
  transcribeAudio?: AudioTranscriber;
};
const id = z.string().uuid();
function headersFrom(request: FastifyRequest) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) for (const entry of value) headers.append(key, entry);
    else if (value !== undefined) headers.set(key, value);
  }
  return headers;
}
function mediaType(buffer: Buffer): string | undefined {
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(buffer.toString('ascii', 0, 6))) return 'image/gif';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav';
  if (buffer.toString('ascii', 0, 4) === 'OggS') return 'audio/ogg';
  if (buffer.toString('ascii', 0, 3) === 'ID3' || (buffer[0] === 255 && ((buffer[1] ?? 0) & 224) === 224)) return 'audio/mpeg';
  if (buffer.toString('ascii', 4, 8) === 'ftyp') return 'audio/mp4';
  if (buffer.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163]))) return 'audio/webm';
  return undefined;
}

async function migrateAppSchema(pool: Pool) {
  await migrateNotes(pool);
  await migrateConversationMemory(pool);
  await migratePersonalMemory(pool);
  await migrateWorkspace(pool);
  await migrateRuntimeManagement(pool);
  await migrateSkillPackages(pool);
  await migrateLibrary(pool);
  await migrateSemanticSearch(pool);
  await migrateBackgroundTasks(pool);
  await migrateGeneratedFiles(pool);
  await migrateAgentRuns(pool);
  await migrateAgentStreams(pool);
  await migrateAgentCheckpoints(pool);
  await migrateSelectionProposals(pool);
}

export async function createApp(options: AppOptions = {}) {
  const localIdentity = options.localIdentity;
  if (localIdentity && !options.pool) throw new Error('本地空间必须使用显式嵌入式数据库');
  const github = localIdentity ? null : githubAuthConfiguration();
  const baseURL = localIdentity ? 'app://notes' : options.baseURL ?? process.env.AI_NOTES_AUTH_BASE_URL ?? 'http://127.0.0.1:4317';
  if (github && process.env.NODE_ENV === 'production' && new URL(baseURL).protocol !== 'https:') throw new Error('GitHub configuration requires an HTTPS auth base URL in production');
  const ownedPool = !options.pool;
  const pool = options.pool ?? new Pool({ ...databaseConnectionOptions(options.databaseUrl ?? process.env.AI_NOTES_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes'), max: 10, connectionTimeoutMillis: 5000 });
  const policy = github ? privateAuthPolicy(github, pool) : null;
  const allowedOrigins = localIdentity ? ['app://notes'] : [...(options.trustedOrigins ?? [new URL(baseURL).origin, 'http://127.0.0.1:4318', 'http://localhost:4318', 'ainotes://']), ...(github ? ['ainotes:/'] : [])];
  const secret = options.authSecret ?? process.env.AI_NOTES_AUTH_SECRET;
  if (!localIdentity && process.env.NODE_ENV === 'production' && !secret) throw new Error('AI_NOTES_AUTH_SECRET is required in production');
  const signUpSetting = process.env.AI_NOTES_ALLOW_SIGNUP;
  const allowSignUp = options.allowSignUp ?? (signUpSetting === undefined ? process.env.NODE_ENV !== 'production' : signUpSetting === '1');
  const auth = localIdentity ? null : betterAuth({
    database: pool, baseURL, secret: secret ?? randomBytes(48).toString('hex'), plugins: [expo(), ...(github ? [electron({ clientID: 'electron' })] : [])], trustedOrigins: allowedOrigins,
    emailAndPassword: { enabled: !github, minPasswordLength: 10, disableSignUp: !allowSignUp },
    ...(github && policy ? {
      socialProviders: { github: { clientId: github.clientId, clientSecret: github.clientSecret } },
      account: { encryptOAuthTokens: true, accountLinking: { enabled: false, disableImplicitLinking: true } },
      user: policy.user, databaseHooks: policy.databaseHooks,
    } : {}),
    advanced: { useSecureCookies: new URL(baseURL).protocol === 'https:' },
    session: { expiresIn: 60 * 60 * 24 * 7, cookieCache: { enabled: false } },
  });
  if (auth) {
    const migrationLock = new Client({ ...pool.options, connectionTimeoutMillis: 10_000, query_timeout: 60_000 });
    await migrationLock.connect();
    try {
      await migrationLock.query("SET lock_timeout = '30s'");
      await migrationLock.query("SELECT pg_advisory_lock(hashtext(current_database()), hashtext('ai-notes:migrations'))");
      const migration = await getMigrations(auth.options);
      await migration.runMigrations();
      // Route registration must not run any DDL after this lock is released.
      await migrateAppSchema(pool);
    } finally { await migrationLock.end(); }
  } else {
    await migrateAppSchema(pool);
  }
  const store = new NotesStore(pool);
  const dataDir = resolve(options.dataDir ?? process.env.AI_NOTES_DATA_DIR ?? '.data');
  const assetsDir = join(dataDir, 'assets');
  await mkdir(assetsDir, { recursive: true, mode: 0o700 });
  const app = Fastify({ bodyLimit: 2 * 1024 * 1024, logger: false });
  await app.register(multipart, { limits: { files: 1, fields: 0, fileSize: 200 * 1024 * 1024 } });
  app.setErrorHandler((error: Error & { statusCode?: number; code?: string }, _request, reply) => {
    if (error instanceof DomainError) return reply.code(error.status).send({ error: error.message, code: error.code });
    if (error instanceof z.ZodError) return reply.code(400).send({ error: '请求格式不正确', code: 'INVALID_REQUEST' });
    if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) return reply.code(error.statusCode).send({ error: error.statusCode === 413 ? '文件或请求过大' : '请求无法处理', code: error.code ?? 'INVALID_REQUEST' });
    return reply.code(500).send({ error: '服务暂时无法完成操作', code: 'INTERNAL_ERROR' });
  });
  app.addHook('onRequest', async (request) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && request.headers.origin && !allowedOrigins.includes(request.headers.origin)) throw new DomainError('UNTRUSTED_ORIGIN', '请求来源不受信任', 403);
  });
  const requireUser = async (request: FastifyRequest) => {
    if (localIdentity && request.headers.origin === 'app://notes') return localIdentity.id;
    const session = await auth?.api.getSession({ headers: headersFrom(request) });
    if (!session || (policy && !await policy.admits(session.user.id))) throw new DomainError('UNAUTHORIZED', '请先登录', 401);
    return session.user.id;
  };
  const services: ApiServices = { pool, dataDir, acquireAgentPermit: localIdentity ? localAgentPermit() : postgresAgentPermit(pool), requestSignal: options.requestSignal ?? (() => undefined), observeExecution: options.observeExecution, requireUser, getNote: store.getNote.bind(store), createProposal: store.createProposal.bind(store) };
  const runtimeManagement = services.runtimeManagement = registerRuntimeManagement(app, { pool, requireUser, toolRegistry: agentToolRegistry, promptDefinitions: agentPromptDefinitions, defaults: { ...defaultRuntimeConfig, provider: process.env.AI_NOTES_MODEL_PROVIDER === 'deepseek' ? 'deepseek' : 'anthropic', model: process.env.AI_NOTES_MODEL?.trim() || (process.env.AI_NOTES_MODEL_PROVIDER === 'deepseek' ? 'deepseek-flash' : 'claude-opus-5-5') }, workerReady: () => services.workerReady?.() ?? false });
  registerSkillPackageRoutes(app, { pool, requireUser, tools: async userId => agentToolRegistry.available({ allowWrites: true, disabledTools: (await runtimeManagement.snapshot(userId)).disabledTools }).map(tool => tool.name), engine: 'langchain' });
  app.decorate('aiNotes', services);
  app.get('/api/health', async () => ({ status: 'ok' }));
  app.get('/api/auth/providers', async (_request, reply) => reply.header('cache-control', 'no-store').send({ github: !!github, emailPassword: !localIdentity && !github }));
  app.route({ method: ['GET', 'POST'], url: '/api/auth/*', handler: async (request, reply) => {
    if (!auth) {
      await requireUser(request);
      if (request.method === 'GET' && request.url === '/api/auth/get-session') return reply.header('cache-control', 'no-store').send({ mode: 'local', user: localIdentity });
      return reply.code(404).send({ error: '本地空间不使用远程账号', code: 'NOT_FOUND' });
    }
    if (policy) {
      const path = request.url.split('?')[0];
      if (!['/api/auth/sign-in/social', '/api/auth/callback/github', '/api/auth/get-session', '/api/auth/sign-out', '/api/auth/error', '/api/auth/electron/init-oauth-proxy', '/api/auth/electron/token', '/api/auth/electron/transfer-user', '/api/auth/expo-authorization-proxy'].includes(path!)) throw new DomainError('GITHUB_ONLY', '请使用获准的 GitHub 账号登录', 403);
      const electronQuery = z.object({ client_id: z.literal('electron'), state: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/), code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).safeParse(request.query);
      if (path === '/api/auth/electron/init-oauth-proxy') {
        if (!electronQuery.success || (request.query as { provider?: string }).provider !== 'github') throw new DomainError('INVALID_REQUEST', '桌面登录参数无效', 400);
      }
      if (path === '/api/auth/sign-in/social') {
        if (Object.keys(request.query as object).length && !electronQuery.success) throw new DomainError('INVALID_REQUEST', '桌面登录参数无效', 400);
        // The official Electron proxy initiates social sign-in without a callback.
        // Supply only this server's own root, never a caller-controlled redirect.
        if (electronQuery.success && (request.body as { callbackURL?: unknown })?.callbackURL === undefined) request.body = { ...(request.body as object), callbackURL: `${new URL(baseURL).origin}/`, errorCallbackURL: `${new URL(baseURL).origin}/` };
        if (!validSocialSignIn(request.body, request.headers.origin ?? new URL(baseURL).origin, !request.headers.origin && request.headers['expo-origin'] === 'ainotes://')) throw new DomainError('INVALID_CALLBACK', '登录回调必须使用当前站点地址，且不可请求额外权限', 400);
      }
      if (path === '/api/auth/electron/transfer-user') {
        await requireUser(request);
        if (!electronQuery.success || !request.body || typeof request.body !== 'object' || Object.keys(request.body).length) throw new DomainError('INVALID_REQUEST', '桌面会话转移参数无效', 400);
      }
      if (path === '/api/auth/get-session') {
        const session = await auth.api.getSession({ headers: headersFrom(request) });
        if (!session || !await policy.admits(session.user.id)) return reply.header('cache-control', 'no-store').send(null);
      }
    }
    const headers = headersFrom(request);
    headers.delete('content-length');
    const response = await auth.handler(new Request(new URL(request.url, baseURL), { method: request.method, headers, ...(request.method !== 'GET' && request.body !== undefined ? { body: JSON.stringify(request.body) } : {}) }));
    reply.code(response.status);
    response.headers.forEach((value, key) => { if (key !== 'set-cookie') reply.header(key, value); });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) reply.header('set-cookie', cookies);
    return reply.send(await response.text());
  } });
  app.register(noteRoutes, { pool, store, requireUser });
  registerFileOrganization(app, { pool, store, requireUser });
  registerWorkspaceRoutes(app, { pool, requireUser });
  const semantic = await registerSemanticSearchRoutes(app, { pool, requireUser, modelDirectory: process.env.AI_NOTES_SEMANTIC_MODEL_DIR ?? join(dataDir, 'semantic-model') }, { migrate: false });
  services.semanticSearch = semantic.search;
  await registerLibraryRoutes(app, { pool, requireUser,dataDir }, { migrate: false });
  registerMaterialsRoutes(app, { pool, requireUser });
  app.get('/api/folders', async (request) => {
    const result = await pool.query('SELECT id,name,parent_id FROM folders WHERE user_id=$1 ORDER BY name', [await requireUser(request)]);
    return result.rows.map((row): Folder => ({ id: row.id as string, name: row.name as string, parentId: row.parent_id as string | null }));
  });
  app.post('/api/folders', async (request, reply) => {
    const userId = await requireUser(request);
    const input = z.object({ name: z.string().trim().min(1).max(120), parentId: id.nullable().optional() }).strict().parse(request.body);
    if (input.parentId && !(await pool.query('SELECT id FROM folders WHERE id=$1 AND user_id=$2', [input.parentId, userId])).rowCount) throw new DomainError('NOT_FOUND', '文件夹不存在', 404);
    const result = await pool.query('INSERT INTO folders(id,user_id,name,parent_id) VALUES($1,$2,$3,$4) RETURNING id,name,parent_id', [randomUUID(), userId, input.name, input.parentId ?? null]);
    return reply.code(201).send({ id: result.rows[0].id, name: result.rows[0].name, parentId: result.rows[0].parent_id });
  });
  app.delete('/api/folders/:id', async (request) => {
    const folderId = id.parse((request.params as { id: string }).id);
    const userId = await requireUser(request);
    if (!(await pool.query('SELECT id FROM folders WHERE id=$1 AND user_id=$2', [folderId, userId])).rowCount) throw new DomainError('NOT_FOUND', '文件夹不存在', 404);
    try { await pool.query('DELETE FROM folders WHERE id=$1 AND user_id=$2', [folderId, userId]); }
    catch (error) { if ((error as { code?: string }).code === '23503') throw new DomainError('FOLDER_NOT_EMPTY', '请先移出文件夹中的笔记和子文件夹', 409); throw error; }
    return { ok: true };
  });
  let activeUploads = 0;
  app.post('/api/assets', async (request, reply) => {
    const userId = await requireUser(request);
    if (activeUploads >= 2) throw new DomainError('UPLOAD_BUSY', '同时上传的文件过多，请稍后重试', 429);
    activeUploads += 1;
    try {
    const file = await request.file();
    if (!file) throw new DomainError('MISSING_FILE', '请选择文件');
    const buffer = await file.toBuffer();
    const actual = mediaType(buffer);
    const mime = file.mimetype === 'audio/x-wav' ? 'audio/wav' : file.mimetype;
    if (!actual || actual !== mime || !/^(image|audio)\//.test(mime)) throw new DomainError('INVALID_MEDIA', '不支持的媒体格式或文件类型不匹配');
    if (mime.startsWith('image/') && buffer.length > 20 * 1024 * 1024) throw new DomainError('FILE_TOO_LARGE', '图片不能超过 20 MB', 413);
    const assetId = randomUUID();
    const objectKey = randomUUID();
    await writeFile(join(assetsDir, objectKey), buffer, { mode: 0o600, flag: 'wx' });
    const name = file.filename.replace(/[\\/\p{Cc}]/gu, '_').slice(0, 180) || 'attachment';
    try { await pool.query('INSERT INTO assets(id,user_id,name,mime,size,object_key) VALUES($1,$2,$3,$4,$5,$6)', [assetId, userId, name, mime, buffer.length, objectKey]); }
    catch (error) { await rm(join(assetsDir, objectKey), { force: true }); throw error; }
    const asset: Asset = { id: assetId, name, mime, size: buffer.length, url: `/api/assets/${assetId}` };
    return reply.code(201).send(asset);
    } finally { activeUploads -= 1; }
  });
  app.get('/api/assets/:id', async (request, reply) => {
    const userId = await requireUser(request);
    const result = await pool.query('SELECT * FROM assets WHERE id=$1 AND user_id=$2', [id.parse((request.params as { id: string }).id), userId]);
    if (!result.rowCount) throw new DomainError('NOT_FOUND', '媒体文件不存在', 404);
    const asset = result.rows[0];
    reply.type(String(asset.mime)).header('x-content-type-options', 'nosniff').header('cache-control', 'private, no-store').header('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(String(asset.name))}`);
    return reply.send(createReadStream(join(assetsDir, String(asset.object_key))));
  });
  const localTranscriber = options.transcribeAudio ? undefined : createLocalAudioTranscriber({ modelDirectory: process.env.AI_NOTES_WHISPER_MODEL_DIR ?? join(dataDir, 'whisper-model') });
  registerAudioTranscriptionRoutes(app, { pool, requireUser, assetsDir, transcribe: options.transcribeAudio ?? localTranscriber!.transcribe });
  if (localTranscriber) app.addHook('onClose', async () => { await localTranscriber.close(); });
  if (options.registerRoutes) await options.registerRoutes(app, services);
  app.addHook('onClose', async () => { if (ownedPool) await pool.end(); });
  return app;
}
