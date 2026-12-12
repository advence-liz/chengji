import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { test, expect } from '@playwright/test';
import { Pool } from 'pg';
import { createApp } from '../../apps/api/src/app.ts';
import { registerAgentRoutes } from '../../apps/api/src/agent-routes.ts';
import { registerStaticWeb } from '../../apps/api/src/static-web.ts';

const baseURL = 'http://127.0.0.1:4351';
const database = `browser_test_${randomUUID().replaceAll('-', '')}`;
const url = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: url.toString() });
url.pathname = `/${database}`;
const pool = new Pool({ connectionString: url.toString() });
let app: Awaited<ReturnType<typeof createApp>> | undefined;
let directory: string | undefined;
let calls = 0;
const input = '客户无法登录，所有团队成员都被阻塞。';
const result = { category: 'support', priority: 'urgent', summary: '所有成员无法登录。' };

test.beforeAll(async () => {
  await admin.query(`CREATE DATABASE ${database}`);
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-triage-'));
  app = await createApp({ pool, dataDir: directory, baseURL, authSecret: randomUUID() + randomUUID(), allowSignUp: true, registerRoutes: async (instance, services) => {
    await registerAgentRoutes(instance, services, async () => {
      calls++;
      if (calls === 1) {
        const malformed = fakeModel();
        for (let index = 0; index < 12; index++) malformed.respond(new AIMessage({
          content: '', tool_calls: [{ id: `invalid-${index}`, name: 'classify_request', args: { ...result, category: 'invalid' } }],
        }));
        return malformed;
      }
      return fakeModel().respondWithTools([{ name: 'classify_request', args: result }]);
    });
    await registerStaticWeb(instance, resolve('apps/web/dist'));
  } });
  await app.listen({ port: 4351, host: '127.0.0.1' });
});

test.afterAll(async () => {
  try { await app?.close(); }
  finally {
    await pool.end();
    try { await admin.query(`DROP DATABASE IF EXISTS ${database}`); }
    finally { await admin.end(); if (directory) await rm(directory, { recursive: true, force: true }); }
  }
});

test('authenticated Web → HTTP → capability-only Agent → validated result, with recoverable failure and no note writes', async ({ page }) => {
  const endpoint = `${baseURL}/api/agents/triage`;
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  expect((await page.request.post(endpoint, { data: { text: input } })).status()).toBe(401);
  expect(calls).toBe(0);
  await page.goto(baseURL);
  await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
  await page.getByLabel('称呼').fill('分流测试');
  await page.getByLabel('邮箱').fill(`triage-${randomUUID()}@example.test`);
  await page.getByLabel('密码', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: '创建空间' }).click();
  await page.getByRole('button', { name: '请求分流', exact: true }).click();
  const panel = page.getByRole('dialog', { name: '请求分流' });
  expect((await page.request.post(endpoint, { data: { text: '  ' } })).status()).toBe(400);
  expect(calls).toBe(0);
  const text = panel.getByRole('textbox', { name: '请求内容' });
  await text.fill(input);
  const submit = async () => {
    const [response] = await Promise.all([page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'POST'), panel.getByRole('button', { name: '开始分类' }).click()]);
    expect(response.request().postDataJSON()).toEqual({ text: input });
    return response;
  };
  expect((await submit()).status()).toBe(502);
  await expect(panel.getByRole('alert')).toContainText('没有返回有效分类');
  await expect(text).toHaveValue(input);
  const response = await submit();
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual(result);
  await expect(panel.getByText('技术支持', { exact: true })).toBeVisible();
  await expect(panel.getByText('紧急', { exact: true })).toBeVisible();
  await expect(panel.getByText(result.summary, { exact: true })).toBeVisible();
  await expect(panel.getByRole('alert')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('triage.png') });
  await panel.getByRole('button', { name: '关闭' }).click();
  await expect(panel).not.toBeVisible();
  expect(await (await page.request.get(`${baseURL}/api/notes`)).json()).toEqual([]);
  const conversations = await (await page.request.get(`${baseURL}/api/conversations`)).json();
  expect(conversations.items).toEqual([]);
  expect(calls).toBe(2);
  expect(errors).toEqual([]);
});
