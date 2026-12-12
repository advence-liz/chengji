import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { test, expect } from '@playwright/test';
import { createApp } from '../../apps/api/src/app.ts';
import { registerAgentRoutes } from '../../apps/api/src/agent-routes.ts';
import { registerStaticWeb } from '../../apps/api/src/static-web.ts';
import { textToDocument, type ConversationDetail, type Note } from '../../packages/core/src/index.ts';

const database = `browser_test_${randomUUID().replaceAll('-', '')}`;
const databaseUrl = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: databaseUrl.toString() });
databaseUrl.pathname = `/${database}`;
const pool = new Pool({ connectionString: databaseUrl.toString() });
const baseURL = 'http://127.0.0.1:4319';
let app: Awaited<ReturnType<typeof createApp>> | undefined;
let directory: string | undefined;
let modelCalls = 0;

test.beforeAll(async () => {
  await admin.query(`CREATE DATABASE ${database}`);
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-browser-'));
  app = await createApp({ pool, dataDir: directory, baseURL, authSecret: randomUUID() + randomUUID(), allowSignUp: true, registerRoutes: async (instance, services) => {
    await registerAgentRoutes(instance, services, async () => {
      modelCalls++;
      return fakeModel().respondWithTools([{ name: 'propose_note_changes', args: { title: '会议结论与行动项', document: textToDocument('结论：周五发布。\n行动项：补齐回归用例。'), summary: '整理原始会议内容，不增加负责人' } }]).respond(new AIMessage('已生成待审提案'));
    });
    await registerStaticWeb(instance, resolve('apps/web/dist'));
  } });
  await app.listen({ port: 4319, host: '127.0.0.1' });
});
test.afterAll(async () => {
  await app?.close();
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${database}`);
  await admin.end();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test('browser → HTTP → Deep Agents with explicit fake model → Postgres → reject, apply, reload and stale rejection', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(baseURL);
  await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
  await page.getByLabel('称呼').fill('模型替身验收');
  await page.getByLabel('邮箱').fill(`agent-${randomUUID()}@example.test`);
  await page.getByLabel('密码', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: '创建空间' }).click();
  await page.getByRole('button', { name: '会议记录 讨论、结论与下一步行动' }).click();
  await page.getByRole('textbox', { name: '笔记正文' }).fill('周五发布，发布前补齐回归用例。');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  const readNote = async () => (await page.request.get(`${baseURL}/api/notes`).then(response => response.json()) as Note[])[0];
  const original = await readNote();
  const generate = async () => {
    await page.getByRole('textbox', { name: '发送给 AI 助手' }).fill('整理结论与行动项，不要编造负责人');
    const [response] = await Promise.all([page.waitForResponse(response => /\/api\/conversations(?:\/[^/]+\/messages)?$/.test(new URL(response.url()).pathname) && response.request().method() === 'POST'), page.getByRole('button', { name: '发送消息', exact: true }).click()]);
    expect(response.status(), await response.text()).toBe(201);
    await expect(page.getByText('待你确认', { exact: true })).toBeVisible();
    const detail = await response.json() as ConversationDetail;
    const proposal = detail.messages.at(-1)?.proposal;
    expect(proposal).toBeTruthy();
    return proposal!;
  };
  const rejected = await generate();
  expect((await readNote()).revision).toBe(original.revision);
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('周五发布，发布前补齐回归用例。');
  await page.getByRole('button', { name: '拒绝', exact: true }).click();
  await expect(page.getByText('待你确认', { exact: true })).toHaveCount(0);
  expect((await pool.query('SELECT status FROM proposals WHERE id=$1', [rejected.id])).rows[0].status).toBe('rejected');
  expect((await readNote()).revision).toBe(original.revision);
  const accepted = await generate();
  await page.screenshot({ path: test.info().outputPath('proposal-review-fake-model.png'), fullPage: true });
  await page.getByRole('button', { name: '确认应用', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '笔记标题' })).toHaveValue('会议结论与行动项');
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('行动项：补齐回归用例。');
  expect((await readNote()).revision).toBe(original.revision + 1);
  expect((await pool.query('SELECT status FROM proposals WHERE id=$1', [accepted.id])).rows[0].status).toBe('accepted');
  const repeated = await page.request.post(`${baseURL}/api/proposals/${accepted.id}/accept`, { data: { baseRevision: accepted.baseRevision } });
  expect(repeated.status()).toBe(200);
  expect((await readNote()).revision).toBe(original.revision + 1);
  await page.reload(); await page.getByRole('button', { name: /^会议结论与行动项/ }).click();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('行动项：补齐回归用例。');
  const stale = await generate();
  await page.getByRole('textbox', { name: '笔记正文' }).fill('用户在提案生成后补充的新结论');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '确认应用', exact: true })).toBeDisabled();
  await expect(page.getByText('笔记已有新版本，此建议不能直接应用。', { exact: true })).toBeVisible();
  const staleResponse = await page.request.post(`${baseURL}/api/proposals/${stale.id}/accept`, { data: { baseRevision: stale.baseRevision } });
  expect(staleResponse.status()).toBe(409);
  await page.reload(); await page.getByRole('button', { name: /^会议结论与行动项/ }).click();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('用户在提案生成后补充的新结论');
  expect(modelCalls).toBe(3);
  expect(errors).toEqual([]);
});
