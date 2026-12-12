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
import { textToDocument } from '../../packages/core/src/index.ts';

const database = `conversation_controls_${randomUUID().replaceAll('-', '')}`;
const databaseUrl = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: databaseUrl.toString() });
databaseUrl.pathname = `/${database}`;
const pool = new Pool({ connectionString: databaseUrl.toString() });
const baseURL = 'http://127.0.0.1:4363';
let directory: string;
let app: Awaited<ReturnType<typeof createApp>>;
let activeModel: ReturnType<typeof fakeModel> | null = null;
let providerGate: Promise<void> | null = null;
test.afterEach(() => { activeModel = null; providerGate = null; });
test.beforeAll(async () => {
  await admin.query(`CREATE DATABASE ${database}`);
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-conversation-controls-browser-'));
  app = await createApp({ pool, dataDir: directory, baseURL, authSecret: randomUUID() + randomUUID(), allowSignUp: true, registerRoutes: async (instance, services) => {
    await registerAgentRoutes(instance, services, async () => { await providerGate; return activeModel ?? fakeModel().respond(new AIMessage('资料引用已收到，未修改任何资料。')); });
    await registerStaticWeb(instance, resolve('apps/web/dist'));
  } });
  await app.listen({ port: 4363, host: '127.0.0.1' });
});
test.afterAll(async () => {
  await app?.close(); await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${database}`); await admin.end();
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function register(page: Page) {
  await page.goto(baseURL);
  await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
  await page.getByLabel('称呼').fill('会话验收');
  await page.getByLabel('邮箱').fill(`conversation-${randomUUID()}@example.test`);
  await page.getByLabel('密码', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: '创建空间' }).click();
  await expect(page.getByRole('button', { name: '资料与方法', exact: true })).toBeVisible();
}

test('renames history without overwriting a concurrent edit and explicitly hides a conversation without destroying its archive', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await register(page);
  await page.getByRole('textbox', { name: '发送给 AI 助手', exact: true }).fill('需要管理的对话');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByRole('log', { name: '对话消息' })).toContainText('资料引用已收到');
  await page.getByRole('button', { name: '历史对话', exact: true }).click();
  await page.getByRole('button', { name: '重命名对话 需要管理的对话', exact: true }).click();
  await page.getByLabel('对话名称', { exact: true }).fill('整理后的会话');
  await page.getByRole('button', { name: '保存对话名称', exact: true }).click();
  await expect(page.getByRole('button', { name: '重命名对话 整理后的会话', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '重命名对话 整理后的会话', exact: true }).click();
  await page.getByLabel('对话名称', { exact: true }).fill('保留我的草稿');
  const { items: [source] } = await page.request.get(`${baseURL}/api/conversations`).then(response => response.json());
  expect((await page.request.patch(`${baseURL}/api/conversations/${source.id}`, { data: { title: '另一个页面的新名称', baseUpdatedAt: source.updatedAt } })).status()).toBe(200);
  await page.getByRole('button', { name: '保存对话名称', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('对话已更新');
  await expect(page.getByLabel('对话名称', { exact: true })).toHaveValue('保留我的草稿');
  await page.getByRole('button', { name: '取消管理对话', exact: true }).click();
  await page.getByRole('button', { name: '刷新历史对话', exact: true }).click();
  await page.getByRole('button', { name: '删除对话 另一个页面的新名称', exact: true }).click();
  await expect(page.getByRole('button', { name: '确认删除对话', exact: true })).toBeVisible();
  await expect(page.getByText('只从历史隐藏，笔记、个人记忆和原始消息档案仍保留。', { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: test.info().outputPath('history-phone.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
  await page.getByRole('button', { name: '确认删除对话', exact: true }).click();
  await expect(page.getByRole('button', { name: '资料与方法', exact: true })).toBeVisible();
  expect((await page.request.get(`${baseURL}/api/conversations/${source.id}`)).status()).toBe(404);
  expect((await pool.query('SELECT count(*)::int AS count FROM agent_messages WHERE conversation_id=$1', [source.id])).rows[0].count).toBe(2);
  await page.reload(); await page.getByRole('button', { name: '历史对话', exact: true }).click();
  await expect(page.getByText('还没有历史对话。发送第一条消息后，会自动保存在这里。', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('restores a waiting conversation without offering retry or allowing a new turn to bypass approval', async ({ page }) => {
  await register(page);
  await page.getByRole('textbox', { name: '发送给 AI 助手', exact: true }).fill('等待确认的会话');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByRole('log', { name: '对话消息' })).toContainText('资料引用已收到');
  const { items: [source] } = await page.request.get(`${baseURL}/api/conversations`).then(response => response.json());
  await pool.query("UPDATE agent_messages SET status='waiting_approval',content='',attempt=NULL,lease_expires_at=NULL WHERE conversation_id=$1 AND role='assistant'", [source.id]);
  await page.reload();
  await expect(page.getByRole('log', { name: '对话消息' })).toContainText('等待你确认操作');
  await page.getByRole('textbox', { name: '发送给 AI 助手', exact: true }).fill('未发送的下一条草稿');
  await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: '重试回复', exact: true })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: '后台执行', exact: false })).toBeDisabled();
  await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeDisabled();
  await expect(page.getByRole('textbox', { name: '发送给 AI 助手', exact: true })).toHaveValue('未发送的下一条草稿');
});

test('restores durable approval after reload and keeps a draft while approval is pending execution', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await register(page);
  const note = await page.request.post(`${baseURL}/api/notes`, { data: { title: '需要审批的原文', document: textToDocument('需要保留的正文') } }).then(response => response.json());
  activeModel = fakeModel().respondWithTools([{ name: 'trash_note', args: { id: note.id, baseRevision: note.revision } }]);
  await page.getByRole('button', { name: '资料与方法', exact: true }).click();
  await page.getByRole('checkbox', { name: '允许本轮整理资料（创建、改名、移动、回收）', exact: true }).check();
  await page.getByRole('textbox', { name: '发送给 AI 助手', exact: true }).fill('将指定笔记移入回收站，执行前请我确认');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByRole('button', { name: '批准并继续', exact: true })).toBeVisible();
  expect((await page.request.get(`${baseURL}/api/notes/${note.id}`)).status()).toBe(200);
  await page.reload();
  await expect(page.getByRole('button', { name: '批准并继续', exact: true })).toBeVisible();
  const compose = page.getByRole('textbox', { name: '发送给 AI 助手', exact: true });
  await compose.fill('审批期间保留的草稿');
  await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeDisabled();
  let release = () => {};
  providerGate = new Promise<void>(accept => { release = accept; });
  activeModel = fakeModel().respond(new AIMessage('审批通过后的实际回复'));
  try {
    await page.getByRole('button', { name: '批准并继续', exact: true }).click();
    await expect(page.getByRole('log', { name: '对话消息' })).not.toContainText('审批通过后的实际回复');
    await expect(page.getByText('正在执行', { exact: true })).toBeVisible();
    await expect(compose).toHaveValue('审批期间保留的草稿');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: test.info().outputPath('approval-running-phone.png') });
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
  } finally { release(); }
  await expect(page.getByRole('log', { name: '对话消息' })).toContainText('审批通过后的实际回复');
  await expect(compose).toHaveValue('审批期间保留的草稿');
  await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeEnabled();
  expect((await page.request.get(`${baseURL}/api/notes/${note.id}`)).status()).toBe(404);
  expect(errors).toEqual([]);
});

test('rejects a destructive operation and resumes a separate clarification without modifying the preserved note', async ({ page }) => {
  await register(page);
  const note = await page.request.post(`${baseURL}/api/notes`, { data: { title: '不应删除', document: textToDocument('拒绝后仍保留') } }).then(response => response.json());
  activeModel = fakeModel().respondWithTools([{ name: 'trash_note', args: { id: note.id, baseRevision: note.revision } }]);
  await page.getByRole('button', { name: '资料与方法', exact: true }).click();
  await page.getByRole('checkbox', { name: '允许本轮整理资料（创建、改名、移动、回收）', exact: true }).check();
  await page.getByRole('textbox', { name: '发送给 AI 助手', exact: true }).fill('尝试回收笔记，等我决定');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByRole('button', { name: '拒绝此操作', exact: true })).toBeVisible();
  activeModel = fakeModel().respond(new AIMessage('已经拒绝，没有删除这篇笔记。'));
  await page.getByRole('button', { name: '拒绝此操作', exact: true }).click();
  await expect(page.getByRole('log', { name: '对话消息' })).toContainText('已经拒绝，没有删除这篇笔记。');
  expect((await page.request.get(`${baseURL}/api/notes/${note.id}`)).status()).toBe(200);
  await page.getByRole('button', { name: '新对话', exact: true }).click();
  activeModel = fakeModel().respondWithTools([{ name: 'ask_user', args: { question: '这次整理按哪个月份？' } }]);
  await page.getByRole('textbox', { name: '发送给 AI 助手', exact: true }).fill('先确认月份再整理');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByLabel('补充信息', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText('这次整理按哪个月份？', { exact: true })).toBeVisible();
  await page.getByLabel('补充信息', { exact: true }).fill('十二月');
  activeModel = fakeModel().respond(new AIMessage('已收到十二月，会按该月份继续。'));
  await page.getByRole('button', { name: '补充并继续', exact: true }).click();
  await expect(page.getByRole('log', { name: '对话消息' })).toContainText('已收到十二月，会按该月份继续。');
  expect((await page.request.get(`${baseURL}/api/notes/${note.id}`)).status()).toBe(200);
});

test('selects mixed reference types with honest attachment limits and preserves all IDs for a turn', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await register(page);
  const note = await page.request.post(`${baseURL}/api/notes`, { data: { title: '预算笔记', document: textToDocument('预算 7319') } }).then(response => response.json());
  const folder = await page.request.post(`${baseURL}/api/folders`, { data: { name: '参考目录' } }).then(response => response.json());
  const file = await page.request.post(`${baseURL}/api/library/files`, { multipart: { file: { name: '参考文件.txt', mimeType: 'text/plain', buffer: Buffer.from('资料正文7319') } } }).then(response => response.json());
  const asset = await page.request.post(`${baseURL}/api/assets`, { multipart: { file: { name: '参考图片.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=', 'base64') } } }).then(response => response.json());
  await page.getByRole('button', { name: '资料与方法', exact: true }).click();
  await page.getByRole('checkbox', { name: '预算笔记', exact: true }).check();
  await page.getByRole('button', { name: '文档参考', exact: true }).click();
  await page.getByRole('checkbox', { name: '参考文件.txt', exact: true }).check();
  await page.getByRole('button', { name: '文件夹参考', exact: true }).click();
  await page.getByRole('checkbox', { name: '参考目录', exact: true }).check();
  await page.getByRole('button', { name: '附件参考', exact: true }).click();
  await page.getByRole('checkbox', { name: '参考图片.png', exact: true }).check();
  await expect(page.getByText('附件仅提供元数据和所属笔记摘录，不代表已识别图片或音频内容。', { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: test.info().outputPath('mixed-references-phone.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
  const sent = page.waitForRequest(request => request.method() === 'POST' && request.url().includes('/api/conversations?'));
  await page.getByRole('textbox', { name: '发送给 AI 助手', exact: true }).fill('比较这四份参考资料');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  expect((await sent).postDataJSON()).toMatchObject({ contextNoteIds: [note.id], contextFileIds: [file.id], contextFolderIds: [folder.id], contextAssetIds: [asset.id], allowWorkspaceWrites: false });
  await expect(page.getByRole('log', { name: '对话消息' })).toContainText('资料引用已收到');
  expect(errors).toEqual([]);
});
