import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

it('preflights the selected DeepSeek credential without calling a model or exposing its value', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/evaluate-agent.ts'], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, AI_NOTES_MODEL_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: 'synthetic-secret-fixture', AI_NOTES_EVAL_PORT: '4327' },
    timeout: 15_000,
  });
  const result = JSON.parse(stdout);
  expect(result).toMatchObject({ paidCalls: 0, provider: 'deepseek', model: 'deepseek-flash', ready: true, port: 4327 });
  expect(result.credential).toContain('DEEPSEEK_API_KEY');
  expect(stdout).not.toContain('synthetic-secret-fixture');
});

it.each([
  ['scripts/evaluate-agent.ts', ['--paid']],
  ['tests/mobile/memory-server.ts', []],
] as const)('rejects database query overrides before starting a paid acceptance service: %s', async (entrypoint, args) => {
  const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', entrypoint, ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, AI_NOTES_ENABLE_MODEL: '1', AI_NOTES_MODEL_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: 'synthetic-never-invoked', AI_NOTES_TEST_DATABASE_URL: 'postgres://postgres@127.0.0.1:1/ainotes?host=127.0.0.2&port=1', LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false' },
    timeout: 15_000,
  }).then(() => ({ code: 0, stderr: '' }), (error: { code: number; stderr: string }) => error);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('database must be local');
  expect(result.stderr).not.toContain('synthetic-never-invoked');
});
