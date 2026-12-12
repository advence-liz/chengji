import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

function configuration(file: string) {
  return JSON.parse(execFileSync('docker', ['compose', '--profile', 'app', '-f', file, 'config', '--format', 'json'], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, AI_NOTES_DATABASE_URL: 'postgres://ainotes:synthetic@postgres:5432/ainotes', AI_NOTES_DB_PASSWORD: 'synthetic-database-password', AI_NOTES_LOCAL_DATABASE_URL: 'postgres://ainotes:synthetic@postgres:5432/ainotes', AI_NOTES_AUTH_SECRET: 'synthetic-auth-secret-not-for-real-use', AI_NOTES_AUTH_BASE_URL: 'https://notes.example.test', AI_NOTES_MODEL_PROVIDER: 'deepseek', AI_NOTES_MODEL: 'deepseek-flash', AI_NOTES_ENABLE_MODEL: '1', DEEPSEEK_API_KEY: 'synthetic-model-key', AI_NOTES_GITHUB_CLIENT_ID: 'synthetic-client', AI_NOTES_GITHUB_CLIENT_SECRET: 'synthetic-client-secret', AI_NOTES_GITHUB_ALLOWED_IDS: '12345' },
    encoding: 'utf8', timeout: 20_000,
  }));
}
const source = (file: string) => existsSync(file) ? readFileSync(file, 'utf8') : '';

describe('deployment and local delivery contracts', () => {
  it.each(['infra/compose.yml', 'infra/compose.dev.yml'])('passes the explicitly chosen model and GitHub configuration without changing providers: %s', file => {
    const app = configuration(file).services.app;
    expect(app.environment.AI_NOTES_MODEL_PROVIDER).toBe('deepseek');
    expect(app.environment.DEEPSEEK_API_KEY).toBe('synthetic-model-key');
    expect(app.environment.AI_NOTES_MODEL).toBe('deepseek-flash');
    expect(app.environment.AI_NOTES_GITHUB_CLIENT_ID).toBe('synthetic-client');
    expect(app.environment.AI_NOTES_GITHUB_CLIENT_SECRET).toBe('synthetic-client-secret');
    expect(app.environment.AI_NOTES_GITHUB_ALLOWED_IDS).toBe('12345');
    expect(app.ports.every((port: { host_ip: string }) => port.host_ip === '127.0.0.1')).toBe(true);
  });

  it('provides a separate local Docker environment without occupying retained acceptance ports or sharing their data', () => {
    const file = 'infra/compose.local.yml';
    expect(source(file)).toContain('ai-notes-local');
    const config = configuration(file);
    expect(config.services.app.ports[0]).toMatchObject({ host_ip: '127.0.0.1', published: '4340' });
    expect(config.services.postgres.ports[0]).toMatchObject({ host_ip: '127.0.0.1', published: '55440' });
    expect(config.services.app.environment.AI_NOTES_AUTH_SECRET).toBe('synthetic-auth-secret-not-for-real-use');
    expect(config.services.app.environment.AI_NOTES_AUTH_BASE_URL).toBe('http://127.0.0.1:4340');
    expect(config.services.postgres.environment.POSTGRES_HOST_AUTH_METHOD).toBeUndefined();
    expect(config.services.app.environment.LANGSMITH_TRACING).toBe('false');
  });

  it('keeps Render deployment single-instance with a persistent private data mount and externally supplied database', () => {
    const render = source('render.yaml');
    const blueprint = parse(render);
    expect(blueprint.services).toHaveLength(1);
    expect(blueprint.services[0]).toMatchObject({ type: 'web', runtime: 'docker', plan: 'starter', numInstances: 1, autoDeployTrigger: 'off', disk: { mountPath: '/app/.data', sizeGB: 5 } });
    const env = blueprint.services[0].envVars;
    for (const key of ['AI_NOTES_DATABASE_URL', 'AI_NOTES_GITHUB_CLIENT_ID', 'AI_NOTES_GITHUB_CLIENT_SECRET', 'AI_NOTES_GITHUB_ALLOWED_IDS', 'DEEPSEEK_API_KEY']) expect(env.find((entry: { key: string }) => entry.key === key)).toEqual({ key, sync: false });
    expect(env.find((entry: { key: string }) => entry.key === 'AI_NOTES_AUTH_SECRET')).toEqual({ key: 'AI_NOTES_AUTH_SECRET', generateValue: true });
    expect(render).toContain('runtime: docker');
    expect(render).toContain('healthCheckPath: /api/health');
    expect(render).toContain('mountPath: /app/.data');
    expect(render).toContain('key: AI_NOTES_DATABASE_URL');
    expect(render).toContain('key: AI_NOTES_GITHUB_ALLOWED_IDS');
    expect(render).not.toContain('fromDatabase:');
    expect(render).not.toMatch(/value:.*(?:postgres:\/\/|synthetic-model-key)/);
  });

  it('runs the full non-paid gate in CI with local PostgreSQL, Chrome and separate Mobile dependencies', () => {
    const workflow = source('.github/workflows/verify.yml');
    expect(workflow).toContain('permissions:');
    expect(workflow).toContain('contents: read');
    expect(workflow).toContain('postgres:17-alpine');
    expect(workflow).toContain('55439:5432');
    expect(workflow).toContain('pnpm --dir apps/mobile install --frozen-lockfile');
    expect(workflow).toContain('playwright install --with-deps chrome');
    expect(workflow).toContain('pnpm verify');
    expect(workflow).toContain('if: always()');
    expect(workflow).not.toContain('secrets.');
    expect(workflow).not.toContain('--paid');
  });
});
