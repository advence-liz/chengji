import type { Pool } from 'pg';
import type { BetterAuthOptions } from 'better-auth';

const githubId = /^[1-9]\d*$/;
export function githubAuthConfiguration(env: NodeJS.ProcessEnv = process.env) {
  const values = [env.AI_NOTES_GITHUB_CLIENT_ID, env.AI_NOTES_GITHUB_CLIENT_SECRET, env.AI_NOTES_GITHUB_ALLOWED_IDS];
  if (values.every((value) => value === undefined || value === '')) return null;
  const [clientId, clientSecret, rawIds] = values;
  const ids = rawIds?.split(',').map((value) => value.trim()) ?? [];
  // Never echo supplied values: even validation errors may be logged at startup.
  if (!clientId || !/^[A-Za-z0-9._-]{1,256}$/.test(clientId) || !clientSecret || !/^[\x21-\x7e]{1,256}$/.test(clientSecret) || !ids.length || ids.some((value) => !githubId.test(value)) || new Set(ids).size !== ids.length) {
    throw new Error('Invalid GitHub configuration: provide CLIENT_ID, CLIENT_SECRET and comma-separated numeric ALLOWED_IDS together');
  }
  return { clientId, clientSecret, allowedIds: new Set(ids) };
}
export type GitHubConfiguration = ReturnType<typeof githubAuthConfiguration>;

export function privateAuthPolicy(config: NonNullable<GitHubConfiguration>, pool: Pool) {
  const admits = async (userId: string) => {
    const accounts = await pool.query<{ accountId: string }>('SELECT "accountId" FROM account WHERE "userId"=$1 AND "providerId"=$2', [userId, 'github']);
    return accounts.rows.some((account) => config.allowedIds.has(account.accountId));
  };
  const user: BetterAuthOptions['user'] = {
    validateUserInfo: ({ source }) => {
      // The SDK binds accountSubject to the raw GitHub profile.id; never use email/login.
      const rawId = source.oauth?.profile?.id;
      const id = typeof rawId === 'number' && Number.isSafeInteger(rawId) ? String(rawId) : typeof rawId === 'string' ? rawId : '';
      if (source.method !== 'oauth' || source.oauth?.providerId !== 'github' || !githubId.test(id) || !config.allowedIds.has(id)) return { error: 'GITHUB_ACCESS_DENIED', errorDescription: '此 GitHub 账号未获准访问私人空间。' };
    },
  };
  const databaseHooks: BetterAuthOptions['databaseHooks'] = {
    account: { create: { before: async (account) => account.providerId === 'github' && config.allowedIds.has(account.accountId) ? undefined : false } },
    session: { create: { before: async (session) => await admits(session.userId) ? undefined : false } },
  };
  return { admits, user, databaseHooks };
}

export function validSocialSignIn(body: unknown, origin: string, native = false) {
  if (!body || typeof body !== 'object') return false;
  const input = body as Record<string, unknown>;
  // Do not allow user-supplied scopes, tokens or linking controls to reach the SDK.
  if (Object.keys(input).some((key) => !['provider', 'callbackURL', 'errorCallbackURL', 'newUserCallbackURL'].includes(key)) || input.provider !== 'github' || typeof input.callbackURL !== 'string') return false;
  return ['callbackURL', 'errorCallbackURL', 'newUserCallbackURL'].every((key) => {
    const value = input[key];
    if (value === undefined) return true;
    if (native && value === 'ainotes://auth/callback') return true;
    if (typeof value !== 'string' || !value.startsWith(`${origin}/`) || value.includes('\\') || [...value].some((character) => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127)) return false;
    try { return new URL(value).origin === origin; } catch { return false; }
  });
}
