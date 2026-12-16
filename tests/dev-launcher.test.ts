import { describe, expect, it, vi } from 'vitest';
import { developmentEnvironment, externalDevelopmentEnvironment } from '../scripts/dev.ts';

describe('one-command hot development', () => {
  it('proxies Web hot reload to the explicitly isolated API rather than a retained acceptance service', async () => {
    vi.stubEnv('AI_NOTES_DEV_API_ORIGIN', 'http://127.0.0.1:4342');
    try {
      vi.resetModules();
      const { default: config } = await import('../apps/web/vite.config.ts');
      expect(config.server?.proxy?.['/api']).toMatchObject({ target: 'http://127.0.0.1:4342' });
    } finally { vi.unstubAllEnvs(); }
  });
  const runtime = { AI_NOTES_DB_PASSWORD: 'synthetic-local-db', AI_NOTES_AUTH_SECRET: 'synthetic-local-secret', DEEPSEEK_API_KEY: 'runtime-paid-key', AI_NOTES_ENABLE_MODEL: '1' };
  it('uses a separate local hot database and asset directory without inheriting deployment configuration', () => {
    const env = developmentEnvironment({ PATH: '/bin', HOME: '/synthetic', AI_NOTES_DATABASE_URL: 'postgres://production.example.test/private', AI_NOTES_DATA_DIR: '/private/user-data', ANTHROPIC_API_KEY: 'ambient-other-provider', LANGSMITH_API_KEY: 'ambient-tracing' }, runtime);
    const database = new URL(env.AI_NOTES_DATABASE_URL!);
    expect(database.hostname).toBe('127.0.0.1');
    expect(database.port).toBe('55440');
    expect(database.pathname).toBe('/ainotes_hot');
    expect(database.password).toBe('synthetic-local-db');
    expect(env.AI_NOTES_DATA_DIR).toMatch(/\.data\/hot-dev$/);
    expect(env.AI_NOTES_WHISPER_MODEL_DIR).toMatch(/\.data\/whisper-model$/);
    expect(env.AI_NOTES_PORT).toBe('4342');
    expect(env.AI_NOTES_AUTH_BASE_URL).toBe('http://127.0.0.1:4343');
    expect(env.AI_NOTES_DEV_API_ORIGIN).toBe('http://127.0.0.1:4342');
    expect(env.ANTHROPIC_API_KEY).toBeUndefined(); expect(env.LANGSMITH_API_KEY).toBeUndefined();
    expect(env.LANGSMITH_TRACING).toBe('false');
  });
  it('keeps local development sessions stable without reusing Docker app sessions or enabling ambient paid models', () => {
    const first = developmentEnvironment({ DEEPSEEK_API_KEY: 'ambient-key' }, runtime);
    const second = developmentEnvironment({}, runtime);
    expect(first.AI_NOTES_AUTH_SECRET).toBe(second.AI_NOTES_AUTH_SECRET);
    expect(first.AI_NOTES_AUTH_SECRET).not.toBe(runtime.AI_NOTES_AUTH_SECRET);
    expect(first.AI_NOTES_AUTH_SECRET!.length).toBeGreaterThanOrEqual(32);
    expect(first.AI_NOTES_ENABLE_MODEL).toBe('0'); expect(first.DEEPSEEK_API_KEY).toBeUndefined();
    const explicit = developmentEnvironment({ AI_NOTES_ENABLE_MODEL: '1', DEEPSEEK_API_KEY: 'explicit-deepseek' }, runtime);
    expect(explicit.DEEPSEEK_API_KEY).toBe('explicit-deepseek');
    expect(explicit.AI_NOTES_MODEL_PROVIDER).toBe('deepseek');
  });

  it('uses a persistent loopback PostgreSQL database for hot development while keeping a stable isolated auth secret', () => {
    const first = externalDevelopmentEnvironment({}, 'postgres://ainotes@127.0.0.1:55440/ainotes_hot');
    const second = externalDevelopmentEnvironment({ PATH: '/bin' }, 'postgres://ainotes@127.0.0.1:55440/ainotes_hot');
    expect(first.AI_NOTES_DATABASE_URL).toBe('postgres://ainotes@127.0.0.1:55440/ainotes_hot');
    expect(first.AI_NOTES_AUTH_SECRET).toBe(second.AI_NOTES_AUTH_SECRET);
    expect(first.AI_NOTES_AUTH_SECRET).toHaveLength(64);
    expect(first.AI_NOTES_DATA_DIR).toMatch(/\.data\/hot-dev$/);
    expect(first.AI_NOTES_WHISPER_MODEL_DIR).toMatch(/\.data\/whisper-model$/);
    expect(first.AI_NOTES_ENABLE_MODEL).toBe('0');
    expect(() => externalDevelopmentEnvironment({}, 'postgres://ainotes@10.0.0.2:55440/ainotes_hot')).toThrow(/local PostgreSQL/);
    expect(() => externalDevelopmentEnvironment({}, 'postgres://ainotes@127.0.0.1:55440/ainotes_hot?host=10.0.0.2')).toThrow(/query overrides/);
    expect(() => externalDevelopmentEnvironment({}, 'postgres://ainotes@127.0.0.1:55440/other;drop')).toThrow(/plain identifier/);
  });
});
