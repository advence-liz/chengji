import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { fakeModel } from '@langchain/core/testing';
import { test, expect, type Page } from '@playwright/test';
import { createApp } from '../../apps/api/src/app.ts';
import { registerStaticWeb } from '../../apps/api/src/static-web.ts';
import { registerConversationRoutes } from '../../apps/api/src/conversation-routes.ts';
import { migrateSelectionProposals, registerSelectionProposalRoutes } from '../../apps/api/src/selection-proposals.ts';
import { generateSelectionProposal } from '../../packages/agent/src/selection-proposal.ts';
import { DomainError, textToDocument, type Note } from '../../packages/core/src/index.ts';

const database = `selection_browser_${randomUUID().replaceAll('-', '')}`;
const databaseUrl = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: databaseUrl.toString() });
databaseUrl.pathname = `/${database}`;
const pool = new Pool({ connectionString: databaseUrl.toString() });
const baseURL = 'http://127.0.0.1:4337';
let app: Awaited<ReturnType<typeof createApp>>;
let directory: string;
test.beforeAll(async () => {
  await admin.query(`CREATE DATABASE ${database}`);
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-selection-browser-'));
  app = await createApp({ pool, dataDir: directory, baseURL, authSecret: randomUUID() + randomUUID(), allowSignUp: true, registerRoutes: async (instance, services) => {
    registerConversationRoutes(instance, services, async () => { throw new DomainError('MODEL_DISABLED', '隔离浏览器验收不调用真实模型', 503); });
    await migrateSelectionProposals(pool);
    await registerSelectionProposalRoutes(instance, services, input => generateSelectionProposal({ ...input, model: fakeModel().respondWithTools([{ name: 'propose_selected_changes', args: { summary: '只精简选中段落', edits: input.anchors.map(anchor => ({ path: anchor.path, after: textToDocument('优化后的选中段落').content! })) } }]) }));
    await registerStaticWeb(instance, resolve('apps/web/dist'));
  } });
  await app.listen({ port: 4337, host: '127.0.0.1' });
});
test.afterAll(async () => {
  await app?.close(); await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${database}`); await admin.end();
  if (directory) await rm(directory, { recursive: true, force: true });
});
test.use({ baseURL });
async function register(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
  await page.getByLabel('称呼').fill('局部编辑验收');
  await page.getByLabel('邮箱').fill(`selection-${randomUUID()}@example.test`);
  await page.getByLabel('密码', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: '创建空间' }).click();
  await expect(page.getByRole('button', { name: '新建笔记', exact: true })).toBeVisible();
}
async function seed(page: Page): Promise<Note> {
  const asset = await page.request.post('/api/assets', { multipart: { file: { name: 'pixel.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l4sAAAAASUVORK5CYII=', 'base64') } } });
  expect(asset.status()).toBe(201);
  const image = await asset.json();
  const response = await page.request.post('/api/notes', { data: { title: '局部修改验收', document: { type: 'doc', content: [...textToDocument('保留前段\n需要精简的选中段落').content!, { type: 'image', attrs: { src: image.url } }, ...textToDocument('保留结尾').content!] } } });
  expect(response.status()).toBe(201);
  const note = await response.json() as Note;
  await page.reload();
  await page.getByRole('button', { name: /^局部修改验收/ }).click();
  return note;
}
async function generate(page: Page) {
  const selected = page.locator('.note-prose > p').nth(1);
  await selected.click();
  await selected.evaluate(element => {
    const selection = window.getSelection()!;
    const range = document.createRange(); range.selectNodeContents(element);
    selection.removeAllRanges(); selection.addRange(range);
  });
  await page.getByRole('button', { name: '局部编辑所选内容块', exact: true }).click();
  const preview = page.getByRole('region', { name: '局部编辑预览' });
  await expect(preview).toContainText('1 个完整内容块');
  await page.getByLabel('局部修改要求').fill('精简表达');
  await page.getByRole('button', { name: '生成局部修改预览', exact: true }).click();
  await expect(page.getByRole('button', { name: '确认应用局部修改', exact: true })).toBeEnabled();
  return preview;
}

test('native tables edit rows and columns, persist, and remain inside phone-width content', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '新建空白笔记', exact: true }).click();
  await page.getByRole('textbox', { name: '笔记正文' }).fill('表格前正文');
  await page.keyboard.press('End'); await page.keyboard.press('Enter');
  await page.getByRole('button', { name: '插入表格', exact: true }).click();
  const table = page.locator('.note-prose table');
  await expect(table.locator('tr')).toHaveCount(3);
  await page.keyboard.type('项目');
  await page.getByRole('button', { name: '添加行', exact: true }).click();
  await expect(table.locator('tr')).toHaveCount(4);
  await page.getByRole('button', { name: '添加列', exact: true }).click();
  await expect(table.locator('tr').first().locator('th,td')).toHaveCount(4);
  await page.getByRole('button', { name: '删除行', exact: true }).click();
  await expect(table.locator('tr')).toHaveCount(3);
  await page.getByRole('button', { name: '删除列', exact: true }).click();
  await expect(table.locator('tr').first().locator('th,td')).toHaveCount(3);
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: /^未命名笔记/ }).click();
  await expect(page.locator('.note-prose table tr')).toHaveCount(3);
  await page.setViewportSize({ width: 390, height: 844 });
  const closeAssistant = page.getByRole('button', { name: '收起 AI 助手', exact: true });
  if (await closeAssistant.isVisible()) await closeAssistant.click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('table-phone.png') });
});

test('selection candidate changes nothing until confirmed and preserves unrelated text and private media', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await register(page);
  const note = await seed(page);
  const preview = await generate(page);
  expect((await page.request.get(`/api/notes/${note.id}`).then(response => response.json())).document).toEqual(note.document);
  await expect(preview).toContainText('需要精简的选中段落');
  await expect(preview).toContainText('优化后的选中段落');
  await preview.scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('selected-block-preview.png') });
  await page.getByRole('button', { name: '确认应用局部修改', exact: true }).click();
  await expect(preview).toBeHidden();
  const saved = await page.request.get(`/api/notes/${note.id}`).then(response => response.json()) as Note;
  expect(saved.document.content).toEqual([note.document.content![0], textToDocument('优化后的选中段落').content![0], note.document.content![2], note.document.content![3]]);
  expect(saved.revision).toBe(note.revision + 1);
  await expect(page.locator('.note-prose img')).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('editing a draft after preview refuses stale confirmation without losing the draft', async ({ page }) => {
  await register(page);
  const note = await seed(page);
  const preview = await generate(page);
  await page.getByRole('textbox', { name: '笔记标题' }).fill('预览后修改的标题');
  await page.getByRole('button', { name: '确认应用局部修改', exact: true }).click();
  await expect(preview.getByRole('alert')).toContainText('笔记已变化');
  const saved = await page.request.get(`/api/notes/${note.id}`).then(response => response.json()) as Note;
  expect(saved.title).toBe('预览后修改的标题');
  expect(saved.document).toEqual(note.document);
  await expect(page.locator('.note-prose img')).toHaveCount(1);
});
