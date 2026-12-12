import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { test, expect, type Page } from '@playwright/test';
import { createApp } from '../../apps/api/src/app.ts';
import { registerStaticWeb } from '../../apps/api/src/static-web.ts';
import { registerAgentRoutes } from '../../apps/api/src/agent-routes.ts';
import { DomainError, textToDocument, type Folder, type Note } from '../../packages/core/src/index.ts';

const database = `file_organization_${randomUUID().replaceAll('-', '')}`;
const databaseUrl = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: databaseUrl.toString() });
databaseUrl.pathname = `/${database}`;
const pool = new Pool({ connectionString: databaseUrl.toString() });
let app: Awaited<ReturnType<typeof createApp>>;
let directory: string;
let baseURL: string;

test.beforeAll(async () => {
  const reservation = createServer();
  await new Promise<void>((accept, reject) => { reservation.once('error', reject); reservation.listen(0, '127.0.0.1', accept); });
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>((accept, reject) => reservation.close(error => error ? reject(error) : accept()));
  baseURL = `http://127.0.0.1:${port}`;
  await admin.query(`CREATE DATABASE ${database}`);
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-files-web-'));
  app = await createApp({ pool, dataDir: directory, baseURL, authSecret: randomUUID() + randomUUID(), allowSignUp: true, registerRoutes: async (instance, services) => {
    await registerAgentRoutes(instance, services, async () => { throw new DomainError('MODEL_DISABLED', '隔离浏览器测试不调用真实模型', 503); });
    await registerStaticWeb(instance, resolve('apps/web/dist'));
  } });
  await app.listen({ port, host: '127.0.0.1' });
});
test.afterAll(async () => {
  await app?.close(); await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${database}`); await admin.end();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function register(page: Page) {
  await page.goto(baseURL);
  await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
  await page.getByLabel('称呼').fill('文件整理验收');
  await page.getByLabel('邮箱').fill(`files-${randomUUID()}@example.test`);
  await page.getByLabel('密码', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: '创建空间' }).click();
  await expect(page.getByRole('button', { name: '新建笔记', exact: true })).toBeVisible();
}
async function createFolder(page: Page, name: string) {
  await page.getByRole('button', { name: '新建文件夹', exact: true }).click();
  await page.getByRole('textbox', { name: '文件夹名称', exact: true }).fill(name);
  await page.getByRole('button', { name: '创建文件夹', exact: true }).click();
  await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
}

test('nested folders, breadcrumbs, rename and safe parent selection work through the real API', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await register(page);
  await createFolder(page, '旅行目录');
  await page.getByRole('button', { name: '旅行目录', exact: true }).click();
  await createFolder(page, '京都目录');
  await page.getByRole('button', { name: '京都目录', exact: true }).click();
  await expect(page.getByRole('button', { name: '打开路径文件夹 旅行目录' })).toBeVisible();
  await expect(page.getByRole('button', { name: '打开路径文件夹 京都目录' })).toBeVisible();
  const folders = await page.request.get(`${baseURL}/api/folders`).then(response => response.json()) as Folder[];
  const parent = folders.find(folder => folder.name === '旅行目录')!;
  const child = folders.find(folder => folder.name === '京都目录')!;
  expect(child.parentId).toBe(parent.id);
  await page.getByRole('button', { name: '整理文件夹 旅行目录', exact: true }).click();
  const form = page.getByRole('form', { name: '整理文件夹', exact: true });
  await expect(form.getByRole('option', { name: /京都目录/ })).toHaveCount(0);
  await form.getByRole('textbox', { name: '新的文件夹名称' }).fill('日本旅行');
  await form.getByRole('button', { name: '保存文件夹' }).click();
  await expect(page.getByRole('button', { name: '打开路径文件夹 日本旅行' })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('nested-folders.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '打开笔记导航', exact: true }).click();
  await expect(page.getByRole('button', { name: '京都目录', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('nested-folders-phone.png') });
  await page.getByRole('button', { name: '整理文件夹 京都目录', exact: true }).click();
  const childForm = page.getByRole('form', { name: '整理文件夹', exact: true });
  await childForm.getByRole('combobox', { name: '文件夹上级', exact: true }).selectOption('');
  await childForm.getByRole('button', { name: '保存文件夹', exact: true }).click();
  await expect(childForm).toHaveCount(0);
  const movedFolders = await page.request.get(`${baseURL}/api/folders`).then(response => response.json()) as Folder[];
  expect(movedFolders.find(folder => folder.id === child.id)?.parentId).toBeNull();
  expect(errors).toEqual([]);
});

test('pagination loads later notes and resetting a sort does not keep the old page', async ({ page }) => {
  await register(page);
  for (let index = 0; index < 53; index += 1) {
    const response = await page.request.post(`${baseURL}/api/notes`, { data: { title: `分页笔记 ${String(index).padStart(2, '0')}`, document: textToDocument(`正文 ${index}`) } });
    expect(response.status()).toBe(201);
  }
  await page.reload();
  await expect(page.locator('.note-list-item')).toHaveCount(50);
  await page.getByRole('button', { name: '加载更多笔记', exact: true }).click();
  await expect(page.locator('.note-list-item')).toHaveCount(53);
  await expect(page.getByRole('button', { name: '加载更多笔记', exact: true })).toHaveCount(0);
  await page.getByRole('combobox', { name: '笔记排序' }).selectOption('title');
  await expect(page.locator('.note-list-item')).toHaveCount(50);
  await expect(page.locator('.note-item-title').first()).toHaveText('分页笔记 00');
  await page.getByRole('textbox', { name: '搜索笔记', exact: true }).fill('分页笔记 52');
  await expect(page.locator('.note-list-item')).toHaveCount(1);
  await expect(page.locator('.note-item-title')).toHaveText('分页笔记 52');
});

test('bulk actions flush drafts, show partial failure, restore and require explicit permanent-delete confirmation', async ({ page }) => {
  await register(page);
  await createFolder(page, '归档');
  for (const title of ['可整理笔记', '并发冲突笔记']) {
    expect((await page.request.post(`${baseURL}/api/notes`, { data: { title, document: textToDocument('原文') } })).status()).toBe(201);
  }
  await page.reload();
  await page.getByRole('button', { name: /^可整理笔记 原文/ }).click();
  await page.getByRole('textbox', { name: '笔记正文', exact: true }).fill('批量整理前还未自动保存的草稿');
  await page.getByRole('button', { name: '批量整理', exact: true }).click();
  await page.getByRole('checkbox', { name: '选择本页笔记' }).check();
  const notes = await page.request.get(`${baseURL}/api/notes`).then(response => response.json()) as Note[];
  const stale = notes.find(note => note.title === '并发冲突笔记')!;
  expect((await page.request.patch(`${baseURL}/api/notes/${stale.id}`, { data: { title: stale.title, baseRevision: stale.revision } })).status()).toBe(200);
  const folders = await page.request.get(`${baseURL}/api/folders`).then(response => response.json()) as Folder[];
  await page.getByRole('combobox', { name: '批量移动目标' }).selectOption(folders[0].id);
  await page.getByRole('button', { name: '移动所选', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '成功 1 项，失败 1 项' })).toBeVisible();
  const moved = await page.request.get(`${baseURL}/api/notes/${notes.find(note => note.title === '可整理笔记')!.id}`).then(response => response.json()) as Note;
  expect(moved.folderId).toBe(folders[0].id);
  expect(JSON.stringify(moved.document)).toContain('批量整理前还未自动保存的草稿');
  await page.getByRole('checkbox', { name: '选择本页笔记' }).check();
  await page.getByRole('button', { name: '回收所选', exact: true }).click();
  await expect(page.locator('.note-list-item')).toHaveCount(0);
  await page.getByRole('button', { name: '回收站', exact: true }).click();
  await expect(page.locator('.note-list-item')).toHaveCount(2);
  await page.getByRole('checkbox', { name: '选择笔记 并发冲突笔记', exact: true }).check();
  await page.getByRole('button', { name: '恢复所选', exact: true }).click();
  await expect(page.locator('.note-list-item')).toHaveCount(1);
  await page.getByRole('button', { name: /^可整理笔记/ }).click();
  await page.getByRole('button', { name: '永久删除笔记', exact: true }).click();
  await expect(page.getByRole('button', { name: '确认永久删除', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '取消永久删除', exact: true }).click();
  expect((await page.request.get(`${baseURL}/api/notes/${moved.id}?trash=1`)).status()).toBe(200);
  await page.getByRole('button', { name: '永久删除笔记', exact: true }).click();
  await page.getByRole('button', { name: '确认永久删除', exact: true }).click();
  await expect(page.locator('.note-list-item')).toHaveCount(0);
  expect((await page.request.get(`${baseURL}/api/notes/${moved.id}?trash=1`)).status()).toBe(404);
});
