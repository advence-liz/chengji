import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { test, expect, type Page } from '@playwright/test';
import { createApp } from '../../apps/api/src/app.ts';
import { registerAgentRoutes } from '../../apps/api/src/agent-routes.ts';
import { registerStaticWeb } from '../../apps/api/src/static-web.ts';
import type { ConversationDetail, PersonalMemory } from '../../packages/core/src/index.ts';

const database = `memory_browser_${randomUUID().replaceAll('-', '')}`;
const databaseUrl = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: databaseUrl.toString() });
databaseUrl.pathname = `/${database}`;
const pool = new Pool({ connectionString: databaseUrl.toString() });
const baseURL = 'http://127.0.0.1:4325';
const secret = 'synthetic-not-a-real-secret-value';
let app: Awaited<ReturnType<typeof createApp>>;
let directory: string;
let suggestion = false;
let forget = false;
let recall = false;
let sensitive = false;

test.beforeAll(async () => {
  await admin.query(`CREATE DATABASE ${database}`);
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-memory-web-'));
  app = await createApp({ pool, dataDir: directory, baseURL, authSecret: randomUUID() + randomUUID(), allowSignUp: true, registerRoutes: async (instance, services) => {
    await registerAgentRoutes(instance, services, async () => sensitive
      ? fakeModel().respondWithTools([{ name: 'suggest_personal_memory', args: { key: '登录密码', value: secret, reason: `记住 ${secret}` } }]).respond(new AIMessage('好的。'))
      : forget
      ? fakeModel().respondWithTools([{ name: 'suggest_personal_memory', args: { action: 'delete', key: '旅行偏好', value: '优先公园', reason: '用户明确要求忘记' } }]).respond(new AIMessage('已忘记。'))
      : recall
      ? fakeModel().respondWithTools([{ name: 'search_personal_memories', args: { query: '旅行偏好' } }]).respond(new AIMessage('已查询个人记忆。'))
      : suggestion
      ? fakeModel().respondWithTools([{ name: 'suggest_personal_memory', args: { key: '旅行偏好', value: '优先安排博物馆', reason: '用户主动说明的长期偏好' } }]).respond(new AIMessage('记下了。'))
      : fakeModel().respondWithTools([{ name: 'update_working_state', args: { conditions: { destination: '京都', budget: '8000元' }, progress: '等待确认出发日期' } }]).respond(new AIMessage('京都预算8000元，先确认日期。')));
    await registerStaticWeb(instance, resolve('apps/web/dist'));
  } });
  await app.listen({ port: 4325, host: '127.0.0.1' });
});
test.afterAll(async () => {
  await app?.close();
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${database}`);
  await admin.end();
  if (directory) await rm(directory, { recursive: true, force: true });
});
test.beforeEach(() => { suggestion = false; forget = false; recall = false; sensitive = false; });

async function register(page: Page) {
  await page.goto(baseURL);
  await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
  await page.getByLabel('称呼').fill('三层记忆验收');
  await page.getByLabel('邮箱').fill(`memory-${randomUUID()}@example.test`);
  await page.getByLabel('密码', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: '创建空间' }).click();
  await expect(page.getByRole('button', { name: 'AI 助手', exact: true })).toBeVisible();
}
async function send(page: Page, text: string) {
  await page.getByRole('textbox', { name: '发送给 AI 助手' }).fill(text);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
}
const manager = (page: Page) => page.getByRole('region', { name: '个人记忆管理' });
const updateCard = (page: Page) => page.getByRole('region', { name: '个人记忆更新' });
const memories = (page: Page) => page.request.get(`${baseURL}/api/memories`).then(response => response.json()) as Promise<PersonalMemory[]>;

test('personal memory has an explicit viewable entry with manual add, edit and delete', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await register(page);
  await page.getByRole('button', { name: '个人记忆', exact: true }).click();
  await expect(manager(page)).toContainText('助手会自动维护个人记忆');
  await page.getByLabel('记忆名称', { exact: true }).fill('常用出发地');
  await page.getByLabel('记忆内容', { exact: true }).fill('上海');
  await page.getByRole('button', { name: '添加记忆', exact: true }).click();
  await expect(manager(page).getByText('上海', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: '个人记忆', exact: true }).click();
  await expect(manager(page).getByText('上海', { exact: true })).toBeVisible();
  await manager(page).getByRole('button', { name: '编辑常用出发地', exact: true }).click();
  await page.getByLabel('记忆内容', { exact: true }).fill('杭州');
  await page.getByRole('button', { name: '保存记忆', exact: true }).click();
  await expect(manager(page).getByText('杭州', { exact: true })).toBeVisible();
  await manager(page).getByRole('button', { name: '删除常用出发地', exact: true }).click();
  await expect(manager(page)).toContainText('删除后，新对话不会再读取这条记忆');
  await page.getByRole('button', { name: '取消删除', exact: true }).click();
  await expect(manager(page).getByText('杭州', { exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('memory-desktop.png'), fullPage: true });
  await manager(page).getByRole('button', { name: '删除常用出发地', exact: true }).click();
  await page.getByRole('button', { name: '确认删除记忆', exact: true }).click();
  await expect(manager(page)).toContainText('还没有个人记忆');
  await page.reload();
  await page.getByRole('button', { name: '个人记忆', exact: true }).click();
  await expect(manager(page)).toContainText('还没有个人记忆');
  expect(await memories(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test('memory conflicts preserve edits until refresh and do not overwrite another revision', async ({ page }) => {
  await register(page);
  const created = await page.request.post(`${baseURL}/api/memories`, { data: { key: '饮食偏好', value: '清淡' } });
  expect(created.status()).toBe(201);
  const memory = await created.json() as PersonalMemory;
  await page.getByRole('button', { name: '个人记忆', exact: true }).click();
  await manager(page).getByRole('button', { name: '编辑饮食偏好', exact: true }).click();
  await page.getByLabel('记忆内容', { exact: true }).fill('不吃辣');
  expect((await page.request.patch(`${baseURL}/api/memories/${memory.id}`, { data: { key: memory.key, value: '素食', baseRevision: 1 } })).status()).toBe(200);
  await page.getByRole('button', { name: '保存记忆', exact: true }).click();
  await expect(manager(page).getByRole('alert')).toContainText('新版本');
  await expect(page.getByLabel('记忆内容', { exact: true })).toHaveValue('不吃辣');
  await manager(page).getByRole('button', { name: '刷新记忆列表', exact: true }).click();
  await expect(manager(page).getByText('素食', { exact: true })).toBeVisible();
  await expect(page.getByLabel('记忆内容', { exact: true })).toHaveValue('不吃辣');
});

test('assistant automatically saves personal memory and shows the applied status without confirmation', async ({ page }) => {
  suggestion = true;
  await register(page);
  await send(page, '我喜欢逛博物馆，以后行程优先安排博物馆');
  const card = updateCard(page);
  await expect(card).toContainText('已自动记住');
  await expect(card).toContainText('优先安排博物馆');
  await expect(card).toContainText('已自动保存到个人记忆');
  await expect(card.getByRole('button', { name: '确认记住', exact: true })).toHaveCount(0);
  await expect(card.getByRole('button', { name: '确认更正记忆', exact: true })).toHaveCount(0);
  const stored = await memories(page);
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({ key: '旅行偏好', value: '优先安排博物馆', revision: 1 });
  await card.getByRole('button', { name: '管理个人记忆', exact: true }).click();
  await expect(manager(page).getByText('优先安排博物馆', { exact: true })).toBeVisible();
  await page.reload();
  await expect(updateCard(page)).toContainText('已自动记住');
  expect(await memories(page)).toEqual([expect.objectContaining({ key: '旅行偏好', value: '优先安排博物馆', revision: 1 })]);
});

test('a conversational correction automatically updates the same memory at phone width', async ({ page }) => {
  suggestion = true; await page.setViewportSize({ width: 390, height: 844 }); await register(page);
  const created = await page.request.post(`${baseURL}/api/memories`, { data: { key: '旅行偏好', value: '优先公园' } });
  expect(created.status()).toBe(201);
  const original = await created.json() as PersonalMemory;
  let patches = 0, posts = 0;
  await page.route('**/api/memories', async route => { if (route.request().method() === 'POST') posts++; await route.continue(); });
  await page.route('**/api/memories/*', async route => { if (route.request().method() === 'PATCH') patches++; await route.continue(); });
  await send(page, '把长期旅行偏好更正为优先安排博物馆');
  const card = updateCard(page);
  await expect(card).toContainText('已自动更新个人记忆');
  await expect(card).toContainText('优先公园');
  await expect(card).toContainText('优先安排博物馆');
  await card.getByText('之前', { exact: true }).scrollIntoViewIfNeeded();
  await expect(card.getByText('之前', { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(card.getByText('现在', { exact: true })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath('memory-correction-phone.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(patches).toBe(0); expect(posts).toBe(0);
  const saved = await memories(page);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ id: original.id, key: original.key, value: '优先安排博物馆', revision: 2 });
  await page.reload();
  await expect(updateCard(page)).toContainText('已自动更新个人记忆');
  await expect(updateCard(page)).toContainText('优先安排博物馆');
});

test('a conversational forget automatically deletes the matching memory and keeps the archive', async ({ page }) => {
  forget = true; await page.setViewportSize({ width: 390, height: 844 }); await register(page);
  const original = await page.request.post(`${baseURL}/api/memories`, { data: { key: '旅行偏好', value: '优先公园' } }).then(response => response.json()) as PersonalMemory;
  await send(page, '忘记我的旅行偏好');
  const card = updateCard(page);
  await expect(card).toContainText('已自动删除这条记忆');
  await expect(card).toContainText('优先公园');
  await expect(card).toContainText('不会删除原来的聊天和摘要');
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('memory-forget-phone.png'), fullPage: true });
  expect(await memories(page)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.reload();
  await expect(updateCard(page)).toContainText('已自动删除这条记忆');
  const id = new URL(page.url()).hash.slice('#conversation='.length);
  const history = await page.request.get(`${baseURL}/api/conversations/${id}`).then(response => response.json()) as ConversationDetail;
  expect(history.messages.some(message => message.content === '忘记我的旅行偏好')).toBe(true);
  expect(history.messages.at(-1)?.memorySuggestion).toMatchObject({ action: 'delete', key: original.key, value: original.value, result: { status: 'applied', operation: 'deleted' } });
});

test('automatic forget does not invent deletion when the entry is missing or changed', async ({ page }) => {
  forget = true; await register(page);
  await send(page, '忘记我的旅行偏好');
  await expect(updateCard(page)).toContainText('当前没有这条记忆');
  await expect(updateCard(page)).not.toContainText('已自动删除');
  expect(await memories(page)).toEqual([]);
  const existing = await page.request.post(`${baseURL}/api/memories`, { data: { key: '旅行偏好', value: '优先河边散步' } }).then(response => response.json()) as PersonalMemory;
  await send(page, '再次忘记旧的旅行偏好');
  const cards = updateCard(page);
  await expect(cards.last()).toContainText('未自动删除');
  await expect(cards.last()).toContainText('不一致');
  expect(await memories(page)).toEqual([existing]);
});

test('unsafe automatic memory is rejected, redacted and never blocks the assistant reply', async ({ page }) => {
  sensitive = true; await register(page);
  await send(page, '记住我的登录密码');
  await expect(page.getByRole('log', { name: '对话消息' })).toContainText('好的。');
  const card = updateCard(page);
  await expect(card).toContainText('未自动保存');
  await expect(card).toContainText('密码');
  expect(await page.locator('body').innerText()).not.toContain(secret);
  expect(await memories(page)).toEqual([]);
});

test('legacy unapplied memory suggestions stay visible for manual management without fake confirmation', async ({ page }) => {
  await register(page);
  await send(page, '旧对话');
  await expect(page.getByRole('log', { name: '对话消息' })).toContainText('京都预算8000元，先确认日期。');
  const id = new URL(page.url()).hash.slice('#conversation='.length);
  await pool.query("UPDATE agent_messages SET memory_suggestion=$2 WHERE conversation_id=$1 AND role='assistant'", [id, JSON.stringify({ key: '旅行偏好', value: '历史偏好', reason: '旧版本建议' })]);
  await page.reload();
  const card = updateCard(page);
  await expect(card).toContainText('历史记忆建议（未执行）');
  await expect(card).toContainText('历史偏好');
  await expect(card.getByRole('button', { name: '确认记住', exact: true })).toHaveCount(0);
  await expect(card.getByRole('button', { name: '管理个人记忆', exact: true })).toBeVisible();
  expect(await memories(page)).toEqual([]);
});

test('working state and paged original archive stay readable at phone width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await register(page);
  await send(page, '京都预算8000元，等待确认日期');
  await expect(page.getByRole('log', { name: '对话消息' })).toContainText('京都预算8000元，先确认日期。');
  await page.getByRole('button', { name: '本次对话状态', exact: true }).click();
  await expect(page.getByRole('region', { name: '本次对话工作状态' })).toContainText('8000元');
  await expect(page.getByRole('region', { name: '本次对话工作状态' })).toContainText('等待确认出发日期');
  const id = new URL(page.url()).hash.slice('#conversation='.length);
  for (let index = 0; index < 26; index++) {
    const requestId = randomUUID();
    await pool.query("INSERT INTO agent_messages(id,conversation_id,request_id,role,content,status) VALUES($1,$2,$3,'user',$4,'completed'),($5,$2,$3,'assistant',$6,'completed')", [randomUUID(), id, requestId, `归档问题${index}`, randomUUID(), `归档回答${index}`]);
  }
  await page.getByRole('button', { name: '返回当前对话', exact: true }).click();
  await page.getByRole('button', { name: '查看完整档案', exact: true }).click();
  const archive = page.getByRole('region', { name: '完整对话档案' });
  await expect(archive).toContainText('归档回答25');
  await expect(archive).not.toContainText('京都预算8000元，等待确认日期');
  await page.getByRole('button', { name: '加载更早消息', exact: true }).click();
  await expect(archive).toContainText('京都预算8000元，等待确认日期');
  await page.screenshot({ path: test.info().outputPath('memory-archive-phone.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole('button', { name: '返回当前对话', exact: true }).click();
  let fullReads = 0;
  await page.route(`${baseURL}/api/conversations/${id}`, async route => { fullReads++; await route.continue(); });
  await page.reload();
  const log = page.getByRole('log', { name: '对话消息' });
  const older = page.getByRole('button', { name: '载入较早消息及操作' });
  await expect(older).toBeVisible();
  await expect(log).not.toContainText('京都预算8000元，等待确认日期');
  await older.click();
  await expect(log.getByText('京都预算8000元，等待确认日期', { exact: true })).toBeInViewport();
  expect(fullReads).toBe(1);
  await page.getByRole('button', { name: '个人记忆', exact: true }).click();
  await page.getByLabel('记忆名称', { exact: true }).fill('旅行偏好');
  await page.getByLabel('记忆内容', { exact: true }).fill('优先安排博物馆和河边散步');
  await page.getByRole('button', { name: '添加记忆', exact: true }).click();
  await expect(manager(page).locator('.personal-memory-item')).toContainText('优先安排博物馆和河边散步');
  await page.screenshot({ path: test.info().outputPath('memory-manager-phone.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const conversation = await page.request.get(`${baseURL}/api/conversations/${id}`).then(response => response.json()) as ConversationDetail;
  expect(conversation.messages).toHaveLength(54);
});

test('memory query results show bounded historical matches rather than claiming current memory use', async ({ page }) => {
  recall = true; await register(page);
  await page.request.post(`${baseURL}/api/memories`, { data: { key: '旅行偏好', value: '优先公园' } });
  await send(page, '查一下我的旅行偏好'); const card = page.getByRole('region', { name: '本轮查询到的个人记忆' });
  await expect(card).toContainText('旅行偏好'); await expect(card).toContainText('优先公园'); await expect(card).toContainText('查询时的内容');
  await page.reload(); await expect(card).toContainText('优先公园');
});

test('an empty personal memory query is visible without inventing remembered preferences', async ({ page }) => {
  recall = true; await register(page); await send(page, '查一下我的旅行偏好');
  await expect(page.getByRole('region', { name: '本轮查询到的个人记忆' })).toContainText('没有匹配的个人记忆');
});
