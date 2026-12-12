import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { Pool } from 'pg';
import { createApp } from '../../apps/api/src/app.ts';
import { registerStaticWeb } from '../../apps/api/src/static-web.ts';

const baseURL = 'http://127.0.0.1:4366';
const database = `file_versions_browser_${randomUUID().replaceAll('-', '')}`;
const url = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: url.toString() });
url.pathname = `/${database}`;
const pool = new Pool({ connectionString: url.toString() });
let app: Awaited<ReturnType<typeof createApp>> | undefined;
let directory: string | undefined;
test.beforeAll(async () => {
  await admin.query(`CREATE DATABASE ${database}`);
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-file-versions-browser-'));
  app = await createApp({ pool, dataDir: directory, baseURL, authSecret: randomUUID() + randomUUID(), allowSignUp: true, registerRoutes: instance => registerStaticWeb(instance, resolve('apps/web/dist')) });
  await app.listen({ port: 4366, host: '127.0.0.1' });
});
test.afterAll(async () => {
  try { await app?.close(); }
  finally {
    await pool.end();
    try { await admin.query(`DROP DATABASE IF EXISTS ${database}`); }
    finally { await admin.end(); if (directory) await rm(directory, { recursive: true, force: true }); }
  }
});
test.use({ baseURL });
async function open(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
  await page.getByLabel('称呼').fill('版本验收');
  await page.getByLabel('邮箱').fill(`versions-${randomUUID()}@example.test`);
  await page.getByLabel('密码', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: '创建空间' }).click();
  await expect(page.getByRole('button', { name: '新建笔记', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '资料库', exact: true }).click();
  return page.getByRole('dialog', { name: '资料库', exact: true });
}

test('edits and restores original file versions through real UI and immutable downloads', async ({ page }, info) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  const dialog = await open(page);
  await dialog.getByLabel('选择资料文件', { exact: true }).setInputFiles({ name: 'report.html', mimeType: 'text/html', buffer: Buffer.from('<h1>Original 7319</h1><script>window.versionInjected=true</script>') });
  await expect(dialog.getByRole('heading', { name: 'report.html', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '编辑文件正文', exact: true }).click();
  const editor = dialog.getByLabel('编辑文件正文内容', { exact: true });
  await expect(editor).toHaveValue('<h1>Original 7319</h1><script>window.versionInjected=true</script>');
  await editor.fill('<h1>Edited 8426</h1><script>window.versionInjected=true</script>');
  await dialog.getByRole('button', { name: '预览正文差异', exact: true }).click();
  await expect(dialog.getByLabel('文件正文差异')).toContainText('Original 7319');
  await expect(dialog.getByLabel('文件正文差异')).toContainText('Edited 8426');
  await dialog.getByRole('button', { name: '确认保存文件新版本', exact: true }).click();
  await expect(dialog.locator('.library-text')).toHaveText('Edited 8426');
  await expect(dialog.getByRole('button', { name: '预览文件版本 1', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '预览文件版本 1', exact: true }).click();
  await expect(dialog.locator('.library-version-preview>pre')).toContainText('<h1>Original 7319</h1>');
  const download = page.waitForEvent('download');
  await dialog.getByRole('link', { name: '下载此版本原件', exact: true }).click();
  expect(await readFile((await (await download).path())!, 'utf8')).toContain('<h1>Original 7319</h1>');
  await dialog.getByRole('button', { name: '恢复到此文件版本', exact: true }).click();
  await dialog.getByRole('button', { name: '确认恢复文件版本', exact: true }).click();
  await expect(dialog.locator('.library-text')).toHaveText('Original 7319');
  await expect(dialog.getByRole('button', { name: '预览文件版本 3', exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as Window & { versionInjected?: boolean }).versionInjected)).toBeUndefined();
  await page.screenshot({ path: info.outputPath('versions-restored.png'), fullPage: true });
  expect(errors).toEqual([]);
});

test('keeps conflicting file drafts and replaces binary originals only after explicit confirmation', async ({ page }, info) => {
  const dialog = await open(page);
  await dialog.getByLabel('选择资料文件', { exact: true }).setInputFiles({ name: 'conflict.txt', mimeType: 'text/plain', buffer: Buffer.from('before') });
  await expect(dialog.getByRole('heading', { name: 'conflict.txt', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '编辑文件正文', exact: true }).click();
  const editor = dialog.getByLabel('编辑文件正文内容', { exact: true });
  await editor.fill('my unsaved draft');
  const file = (await (await page.request.get('/api/library/files')).json()).items.find((item: { name: string }) => item.name === 'conflict.txt');
  expect((await page.request.post(`/api/library/files/${file.id}/content`, { data: { baseRevision: file.revision, text: 'other window saved' } })).status()).toBe(200);
  await dialog.getByRole('button', { name: '预览正文差异', exact: true }).click();
  await dialog.getByRole('button', { name: '确认保存文件新版本', exact: true }).click();
  await expect(dialog.locator('.library-version-error')).toContainText('当前草稿');
  await expect(editor).toHaveValue('my unsaved draft');
  expect((await page.request.get(`/api/library/files/${file.id}/content`).then(response => response.text()))).toBe('other window saved');
  await dialog.getByRole('button', { name: '放弃当前文件草稿', exact: true }).click();
  await dialog.getByLabel('选择资料文件', { exact: true }).setInputFiles({ name: 'scan.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7\nold fixture') });
  await expect(dialog.getByRole('heading', { name: 'scan.pdf', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '编辑文件正文', exact: true })).toHaveCount(0);
  await dialog.getByLabel('选择新版本原件', { exact: true }).setInputFiles({ name: 'scan-new.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7\nnew fixture') });
  await expect(dialog.getByRole('heading', { name: '将「scan-new.pdf」作为新版本？' })).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'scan.pdf', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '确认上传新版本', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'scan-new.pdf', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '版本历史', exact: true }).click();
  await dialog.getByRole('button', { name: '预览文件版本 1', exact: true }).click();
  const download = page.waitForEvent('download'); await dialog.getByRole('link', { name: '下载此版本原件', exact: true }).click();
  expect(await readFile((await (await download).path())!, 'utf8')).toBe('%PDF-1.7\nold fixture');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: info.outputPath('versions-phone.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
