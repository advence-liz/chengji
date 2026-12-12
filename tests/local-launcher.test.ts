import { describe, expect, it } from 'vitest';
import { localComposeArguments, localEnvironment, type LocalRuntime } from '../scripts/local.ts';

function runtime(service: string, env: Record<string, string>): LocalRuntime {
  return { Config: { Env: Object.entries(env).map(([key, value]) => `${key}=${value}`), Labels: { 'com.docker.compose.project': 'ai-notes-local', 'com.docker.compose.service': service } } };
}
const database = runtime('postgres', { POSTGRES_PASSWORD: 'synthetic-stable-db' });
const application = runtime('app', { AI_NOTES_AUTH_SECRET: 'synthetic-stable-auth', AI_NOTES_DATABASE_URL: 'postgres://ainotes:synthetic-stable-db@postgres:5432/ainotes', AI_NOTES_ENABLE_MODEL: '1', DEEPSEEK_API_KEY: 'synthetic-stable-model' });

describe('repeatable local environment', () => {
  it('starts an existing image quickly, rebuilding only on first launch or explicit request', () => {
    expect(localComposeArguments(true)).toEqual(['compose', '-f', 'infra/compose.local.yml', 'up', '--no-build', '--detach', '--wait']);
    expect(localComposeArguments(false)).toContain('--build');
    expect(localComposeArguments(true, true)).toContain('--build');
    expect(localComposeArguments(false, false, true)).toEqual(['compose', '-f', 'infra/compose.local.yml', 'up', '--detach', '--wait', 'postgres']);
  });
  it('creates independent credentials in memory and never enables paid calls from an ambient key', () => {
    const parent = { PATH: '/bin', DEEPSEEK_API_KEY: 'synthetic-configured-key', ANTHROPIC_API_KEY: 'not-authorized', LANGSMITH_API_KEY: 'not-authorized', AI_NOTES_DATABASE_URL: 'postgres://production.example.test/notes' };
    const first = localEnvironment(parent); const second = localEnvironment(parent);
    expect(first.AI_NOTES_DB_PASSWORD).toMatch(/^[a-f0-9]{64}$/);
    expect(first.AI_NOTES_AUTH_SECRET).toMatch(/^[a-f0-9]{96}$/);
    expect(first.AI_NOTES_AUTH_SECRET).not.toBe(second.AI_NOTES_AUTH_SECRET);
    const url = new URL(first.AI_NOTES_LOCAL_DATABASE_URL!);
    expect(url.hostname).toBe('postgres'); expect(url.username).toBe('ainotes'); expect(url.password).toBe(first.AI_NOTES_DB_PASSWORD);
    expect(first.AI_NOTES_ENABLE_MODEL).toBe('0');
    expect(first.AI_NOTES_DATABASE_URL).toBeUndefined();
    expect(first.ANTHROPIC_API_KEY).toBeUndefined(); expect(first.LANGSMITH_API_KEY).toBeUndefined();
    expect(parent.DEEPSEEK_API_KEY).toBe('synthetic-configured-key');
  });
  it('reuses only its own runtime credentials without silently rotating sessions or database passwords', () => {
    const env = localEnvironment({ PATH: '/bin' }, { postgres: database, app: application });
    expect(env.AI_NOTES_DB_PASSWORD).toBe('synthetic-stable-db');
    expect(env.AI_NOTES_AUTH_SECRET).toBe('synthetic-stable-auth');
    expect(env.AI_NOTES_ENABLE_MODEL).toBe('1');
    expect(env.DEEPSEEK_API_KEY).toBe('synthetic-stable-model');
    expect(() => localEnvironment({ AI_NOTES_AUTH_SECRET: 'unintended-rotation' }, { postgres: database, app: application })).toThrow('refusing to rotate');
    expect(() => localEnvironment({ AI_NOTES_DB_PASSWORD: 'unintended-rotation' }, { postgres: database, app: application })).toThrow('refusing to rotate');
  });
  it('does not generate replacement credentials for retained volumes whose containers were removed', () => {
    expect(() => localEnvironment({}, { postgresData: true })).toThrow('retained volumes');
    expect(() => localEnvironment({}, { assetsData: true })).toThrow('retained volumes');
    const env = localEnvironment({ AI_NOTES_DB_PASSWORD: 'explicit-recovery-db', AI_NOTES_AUTH_SECRET: 'explicit-recovery-auth' }, { postgresData: true, assetsData: true });
    expect(env.AI_NOTES_DB_PASSWORD).toBe('explicit-recovery-db');
    expect(env.AI_NOTES_AUTH_SECRET).toBe('explicit-recovery-auth');
  });
  it('rejects unrelated containers, incomplete existing credentials and broken local database pairing', () => {
    const unrelated = runtime('app', {}); unrelated.Config.Labels['com.docker.compose.project'] = 'other';
    expect(() => localEnvironment({}, { app: unrelated })).toThrow('unrelated');
    expect(() => localEnvironment({}, { postgres: runtime('postgres', {}) })).toThrow('missing');
    expect(() => localEnvironment({}, { app: application })).toThrow('missing');
    expect(() => localEnvironment({}, { postgres: database, app: runtime('app', { AI_NOTES_AUTH_SECRET: 'fixture', AI_NOTES_DATABASE_URL: 'postgres://external.example.test/notes' }) })).toThrow('database');
  });
});
