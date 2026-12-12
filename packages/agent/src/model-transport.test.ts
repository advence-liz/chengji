import { afterEach, expect, it, vi } from 'vitest';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { createPrivateModel } from './model.ts';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
it('sends DeepSeek chat completions and tool schemas without ambient gateway credentials or tenant headers', async () => {
  vi.stubEnv('AI_NOTES_ENABLE_MODEL', '1');
  vi.stubEnv('AI_NOTES_MODEL_PROVIDER', 'deepseek');
  vi.stubEnv('AI_NOTES_MODEL', 'deepseek-flash');
  vi.stubEnv('DEEPSEEK_API_KEY', 'private-deepseek-fixture');
  vi.stubEnv('OPENAI_API_KEY', 'ambient-openai-fixture');
  vi.stubEnv('OPENAI_ADMIN_KEY', 'ambient-admin-fixture');
  vi.stubEnv('OPENAI_BASE_URL', 'https://invalid.test');
  vi.stubEnv('OPENAI_API_BASE', 'https://invalid.test');
  vi.stubEnv('OPENAI_ORGANIZATION', 'ambient-organization');
  vi.stubEnv('OPENAI_ORG_ID', 'ambient-organization');
  vi.stubEnv('OPENAI_PROJECT_ID', 'ambient-project');
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', '');
  vi.stubEnv('LANGSMITH_TRACING', 'false');
  vi.stubEnv('LANGCHAIN_TRACING_V2', 'false');
  vi.stubEnv('LANGCHAIN_TRACING', '');
  const requests: Request[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    return Response.json({ id: 'synthetic', object: 'chat.completion', created: 0, model: 'deepseek-flash', choices: [{ index: 0, message: { role: 'assistant', content: 'Synthetic response' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  }));
  const model = await createPrivateModel();
  await model.bindTools!([tool(({ destination }) => destination, { name: 'synthetic_lookup', description: 'Synthetic test only', schema: z.object({ destination: z.string() }) })]).invoke('Synthetic input');
  expect(requests).toHaveLength(1);
  const request = requests[0];
  expect(request.url).toBe('https://api.deepseek.com/chat/completions');
  expect(request.headers.get('authorization')).toBe('Bearer private-deepseek-fixture');
  expect(request.headers.has('openai-organization')).toBe(false);
  expect(request.headers.has('openai-project')).toBe(false);
  expect(JSON.stringify([...request.headers])).not.toContain('ambient-');
  expect(await request.json()).toMatchObject({ model: 'deepseek-flash', thinking: { type: 'disabled' }, tools: [{ type: 'function', function: { name: 'synthetic_lookup', parameters: { type: 'object' } } }] });
});
