import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPrivateModel } from './model.ts';

const construct = vi.hoisted(() => vi.fn());
const constructDeepSeek = vi.hoisted(() => vi.fn());
vi.mock('@langchain/anthropic', () => ({ ChatAnthropic: class { constructor(options: unknown) { construct(options); } } }));
vi.mock('@langchain/openai', () => ({ ChatOpenAI: class { constructor(options: unknown) { constructDeepSeek(options); } } }));
beforeEach(() => { vi.stubEnv('AI_NOTES_MODEL_PROVIDER', 'anthropic'); });
afterEach(() => { vi.unstubAllEnvs(); construct.mockClear(); constructDeepSeek.mockClear(); });
it('constructs the pinned run model and output budget instead of ambient model settings', async () => {
  vi.stubEnv('AI_NOTES_ENABLE_MODEL', '1');
  vi.stubEnv('AI_NOTES_MODEL_PROVIDER', 'anthropic');
  vi.stubEnv('DEEPSEEK_API_KEY', 'synthetic-private-key');
  vi.stubEnv('AI_NOTES_ANTHROPIC_API_KEY', 'synthetic-other-key');
  vi.stubEnv('AI_NOTES_MODEL', 'ambient-model');
  await createPrivateModel({ provider: 'deepseek', model: 'deepseek-flash', maxOutputTokens: 2048 });
  expect(construct).not.toHaveBeenCalled();
  expect(constructDeepSeek).toHaveBeenCalledWith(expect.objectContaining({ model: 'deepseek-flash', maxTokens: 2048 }));
});
it('does not use ambient credentials without a private project opt-in', async () => {
  vi.stubEnv('AI_NOTES_ENABLE_MODEL', '0');
  vi.stubEnv('ANTHROPIC_API_KEY', 'ambient-test-fixture');
  await expect(createPrivateModel()).rejects.toMatchObject({ code: 'MODEL_DISABLED' });
  expect(construct).not.toHaveBeenCalled();
});
it('requires a dedicated credential even when enabled', async () => {
  vi.stubEnv('AI_NOTES_ENABLE_MODEL', '1'); vi.stubEnv('AI_NOTES_ANTHROPIC_API_KEY', '');
  vi.stubEnv('ANTHROPIC_API_KEY', 'ambient-test-fixture');
  await expect(createPrivateModel()).rejects.toMatchObject({ code: 'MODEL_DISABLED' });
  expect(construct).not.toHaveBeenCalled();
});
it('rejects ambient custom headers before constructing a billed project client', async () => {
  vi.stubEnv('AI_NOTES_ENABLE_MODEL', '1'); vi.stubEnv('AI_NOTES_ANTHROPIC_API_KEY', 'private-test-fixture');
  vi.stubEnv('ANTHROPIC_CUSTOM_HEADERS', 'Authorization: Bearer ambient-fixture');
  await expect(createPrivateModel()).rejects.toMatchObject({ code: 'MODEL_NOT_CONFIGURED' });
  expect(construct).not.toHaveBeenCalled();
});
it('pins the official endpoint instead of inheriting a gateway', async () => {
  vi.stubEnv('AI_NOTES_ENABLE_MODEL', '1'); vi.stubEnv('AI_NOTES_ANTHROPIC_API_KEY', 'private-test-fixture');
  vi.stubEnv('ANTHROPIC_BASE_URL', 'https://invalid.test');
  await createPrivateModel();
  expect(construct).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'private-test-fixture', anthropicApiUrl: 'https://api.anthropic.com', clientOptions: expect.objectContaining({ baseURL: 'https://api.anthropic.com' }), maxRetries: 0 }));
});
it('constructs explicitly selected DeepSeek with only its credential and the official endpoint', async () => {
  vi.stubEnv('AI_NOTES_MODEL_PROVIDER', 'deepseek');
  vi.stubEnv('AI_NOTES_ENABLE_MODEL', '1');
  vi.stubEnv('DEEPSEEK_API_KEY', 'deepseek-test-fixture');
  vi.stubEnv('AI_NOTES_MODEL', '');
  vi.stubEnv('OPENAI_API_KEY', 'ambient-test-fixture');
  vi.stubEnv('OPENAI_BASE_URL', 'https://invalid.test');
  vi.stubEnv('OPENAI_API_BASE', 'https://invalid.test');
  vi.stubEnv('OPENAI_ORGANIZATION', 'ambient-org');
  vi.stubEnv('OPENAI_ORG_ID', 'ambient-org');
  vi.stubEnv('OPENAI_PROJECT_ID', 'ambient-project');
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', '');
  await createPrivateModel();
  expect(construct).not.toHaveBeenCalled();
  expect(constructDeepSeek).toHaveBeenCalledWith(expect.objectContaining({
    apiKey: 'deepseek-test-fixture', model: 'deepseek-flash', useResponsesApi: false,
    modelKwargs: { thinking: { type: 'disabled' } },
    configuration: expect.objectContaining({ baseURL: 'https://api.deepseek.com', organization: null, project: null, adminAPIKey: null, timeout: 55_000, logLevel: 'off' }),
    maxTokens: 8192, maxRetries: 0,
  }));
});
it('never falls back to other credentials when the selected DeepSeek key is absent', async () => {
  vi.stubEnv('AI_NOTES_MODEL_PROVIDER', 'deepseek');
  vi.stubEnv('AI_NOTES_ENABLE_MODEL', '1');
  vi.stubEnv('DEEPSEEK_API_KEY', '');
  vi.stubEnv('AI_NOTES_ANTHROPIC_API_KEY', 'other-provider-fixture');
  vi.stubEnv('OPENAI_API_KEY', 'ambient-test-fixture');
  await expect(createPrivateModel()).rejects.toMatchObject({ code: 'MODEL_DISABLED' });
  expect(construct).not.toHaveBeenCalled();
  expect(constructDeepSeek).not.toHaveBeenCalled();
});
it('requires the explicit model opt-in for DeepSeek', async () => {
  vi.stubEnv('AI_NOTES_MODEL_PROVIDER', 'deepseek');
  vi.stubEnv('AI_NOTES_ENABLE_MODEL', '0');
  vi.stubEnv('DEEPSEEK_API_KEY', 'deepseek-test-fixture');
  await expect(createPrivateModel()).rejects.toMatchObject({ code: 'MODEL_DISABLED' });
  expect(constructDeepSeek).not.toHaveBeenCalled();
});
it('rejects ambient OpenAI custom headers for DeepSeek', async () => {
  vi.stubEnv('AI_NOTES_MODEL_PROVIDER', 'deepseek');
  vi.stubEnv('AI_NOTES_ENABLE_MODEL', '1');
  vi.stubEnv('DEEPSEEK_API_KEY', 'deepseek-test-fixture');
  vi.stubEnv('AI_NOTES_ANTHROPIC_API_KEY', 'other-provider-fixture');
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'Authorization: Bearer ambient-fixture');
  await expect(createPrivateModel()).rejects.toMatchObject({ code: 'MODEL_NOT_CONFIGURED' });
  expect(construct).not.toHaveBeenCalled();
  expect(constructDeepSeek).not.toHaveBeenCalled();
});
it('rejects an unknown provider instead of silently billing another provider', async () => {
  vi.stubEnv('AI_NOTES_MODEL_PROVIDER', 'unknown');
  vi.stubEnv('AI_NOTES_ENABLE_MODEL', '1');
  vi.stubEnv('AI_NOTES_ANTHROPIC_API_KEY', 'other-provider-fixture');
  await expect(createPrivateModel()).rejects.toMatchObject({ code: 'MODEL_NOT_CONFIGURED' });
  expect(construct).not.toHaveBeenCalled();
  expect(constructDeepSeek).not.toHaveBeenCalled();
});
