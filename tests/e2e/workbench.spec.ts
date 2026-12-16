import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { test, expect, type Page } from '@playwright/test';
import { createApp } from '../../apps/api/src/app.ts';
import { registerAgentRoutes } from '../../apps/api/src/agent-routes.ts';
import { registerStaticWeb } from '../../apps/api/src/static-web.ts';
import { DomainError } from '../../packages/core/src/index.ts';

const database = `workbench_browser_${randomUUID().replaceAll('-', '')}`;
const databaseUrl = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: databaseUrl.toString() });
databaseUrl.pathname = `/${database}`;
const pool = new Pool({ connectionString: databaseUrl.toString() });
const baseURL = 'http://127.0.0.1:4330';
let app: Awaited<ReturnType<typeof createApp>>;
let directory: string;

test.beforeAll(async () => {
  await admin.query(`CREATE DATABASE ${database}`);
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-workbench-web-'));
  app = await createApp({ pool, dataDir: directory, baseURL, authSecret: randomUUID() + randomUUID(), allowSignUp: true, transcribeAudio: async () => '自动转写结果', registerRoutes: async (instance, services) => {
    await registerAgentRoutes(instance, services, async () => { throw new DomainError('MODEL_DISABLED', 'AI 尚未启用：隔离浏览器测试不调用真实模型', 503); });
    await registerStaticWeb(instance, resolve('apps/web/dist'));
  } });
  await app.listen({ port: 4330, host: '127.0.0.1' });
});
test.afterAll(async () => {
  await app?.close();
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${database}`);
  await admin.end();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test.use({ baseURL, launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] } });

test('workbench runs against its own isolated service instead of a retained acceptance account', async ({ page }) => {
  await page.goto('/');
  expect(new URL(page.url()).port).toBe('4330');
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
});

async function register(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
  const account = { email: `notes-${randomUUID()}@example.test`, password: randomUUID() };
  await page.getByLabel('称呼').fill('浏览器验收');
  await page.getByLabel('邮箱').fill(account.email);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: '创建空间' }).click();
  await expect(page.getByRole('button', { name: '新建笔记', exact: true })).toBeVisible();
  return account;
}
async function login(page: Page, account: { email: string; password: string }) {
  await page.getByLabel('邮箱').fill(account.email);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}
test('quickly finds another note from the editor by keyboard without losing a draft', async ({ page }) => {
  await register(page);
  const template = page.getByRole('button', { name: '会议记录 讨论、结论与下一步行动' });
  await template.click();
  await page.getByRole('button', { name: '新建笔记', exact: true }).click();
  const editor = page.getByRole('textbox', { name: '笔记正文' });
  await expect(page.getByRole('textbox', { name: '笔记标题' })).toHaveValue('未命名笔记');
  await page.locator('[data-testid=note-body][contenteditable=true]').fill('切换之前必须保存的草稿');
  await page.keyboard.press('ControlOrMeta+k');
  const dialog = page.getByRole('dialog', { name: '快速查找笔记' });
  const input = dialog.getByRole('combobox', { name: '搜索所有笔记' });
  await expect(input).toBeFocused();
  await input.fill('新的会议记录');
  await expect(dialog.getByRole('option')).toHaveCount(1);
  await input.press('ArrowDown');
  await input.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(editor).toContainText('会议主题与日期');
  await expect(page.getByRole('textbox', { name: '笔记标题' })).toBeFocused();
  await page.getByRole('button', { name: /未命名笔记 切换之前必须保存的草稿/ }).click();
  await expect(editor).toContainText('切换之前必须保存的草稿');
});

test('quick lookup is available at phone width and no-match Enter creates nothing', async ({ page }) => {
  await register(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '收起 AI 助手', exact: true }).click();
  const trigger = page.getByRole('button', { name: '快速查找笔记', exact: true });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: '快速查找笔记' });
  const input = dialog.getByRole('combobox');
  await input.fill('不存在的笔记');
  await expect(dialog.getByRole('status')).toHaveText('没有找到匹配的笔记。');
  await input.press('Enter');
  await expect(dialog).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('quick-lookup-phone.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await input.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  expect(await page.request.get('/api/notes').then(response => response.json())).toHaveLength(0);
});

function wave() {
  const buffer = Buffer.alloc(16044);
  buffer.write('RIFF'); buffer.writeUInt32LE(buffer.length - 8, 4); buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(8000, 24); buffer.writeUInt32LE(16000, 28); buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36); buffer.writeUInt32LE(16000, 40); return buffer;
}
test('appending media preserves the selected image and existing text', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '新建空白笔记', exact: true }).click();
  await page.getByRole('textbox', { name: '笔记正文' }).fill('保留原来的文字');
  await expect(page.getByRole('button', { name: '插入图片', exact: true })).toBeEnabled();
  await page.getByLabel('选择图片', { exact: true }).setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l4sAAAAASUVORK5CYII=', 'base64') });
  await expect(page.locator('.note-prose img')).toBeVisible();
  await page.locator('.note-prose img').click();
  await expect(page.getByRole('button', { name: '上传录音', exact: true })).toBeEnabled();
  await page.getByLabel('选择录音', { exact: true }).setInputFiles({ name: 'silence.wav', mimeType: 'audio/wav', buffer: wave() });
  await expect(page.locator('.note-prose audio')).toBeVisible();
  await expect(page.locator('.note-prose img')).toHaveCount(1);
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('保留原来的文字');
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('转写：自动转写结果');
});

test('audio upload is transcribed automatically and the transcript persists after reload', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '新建空白笔记', exact: true }).click();
  await expect(page.getByRole('button', { name: '插入图片', exact: true })).toBeEnabled();
  await page.getByLabel('选择录音', { exact: true }).setInputFiles({ name: '会议录音.wav', mimeType: 'audio/wav', buffer: wave() });
  await expect(page.locator('.note-prose audio')).toBeVisible();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('转写：自动转写结果');
  await expect(page.locator('.note-audio-block').getByRole('button', { name: '重新转写', exact: true })).toBeVisible();
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: /^未命名笔记/ }).click();
  await expect(page.locator('.note-prose audio')).toBeVisible();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('转写：自动转写结果');
  await expect(page.locator('.note-audio-block').getByRole('button', { name: '重新转写', exact: true })).toBeVisible();
});

test('browser prepares uploaded audio as 16 kHz mono WAV before requesting transcription', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '新建空白笔记', exact: true }).click();
  await expect(page.getByRole('button', { name: '插入图片', exact: true })).toBeEnabled();
  let captured: { contentType: string; body: Buffer } | undefined;
  await page.route('**/api/assets/*/transcription', async route => {
    const request = route.request();
    captured = { contentType: request.headers()['content-type'] ?? '', body: request.postDataBuffer() ?? Buffer.alloc(0) };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: '已解码', model: 'test' }) });
  });
  await page.getByLabel('选择录音', { exact: true }).setInputFiles({ name: 'tone.wav', mimeType: 'audio/wav', buffer: wave() });
  await expect(page.locator('.note-prose audio')).toBeVisible();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('转写：已解码');
  expect(captured?.contentType).toContain('multipart/form-data');
  const multipart = captured!.body;
  expect(multipart.toString('latin1')).toContain('filename="transcription.wav"');
  expect(multipart.toString('latin1')).toContain('Content-Type: audio/wav');
  const start = multipart.indexOf(Buffer.from('RIFF'));
  expect(start).toBeGreaterThanOrEqual(0);
  const wav = multipart.subarray(start);
  expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
  expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
  expect(wav.readUInt16LE(20)).toBe(1);
  expect(wav.readUInt16LE(22)).toBe(1);
  expect(wav.readUInt32LE(24)).toBe(16000);
  expect(wav.readUInt16LE(34)).toBe(16);
});

test('audio stays saved without fabricated text when automatic transcription is unavailable', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '新建空白笔记', exact: true }).click();
  await expect(page.getByRole('button', { name: '插入图片', exact: true })).toBeEnabled();
  await page.route('**/api/assets/*/transcription', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '本地转写模型未准备好或校验失败，请先准备离线模型。录音已保留，可稍后重试。', code: 'TRANSCRIPTION_MODEL_UNAVAILABLE' }) }));
  await page.getByLabel('选择录音', { exact: true }).setInputFiles({ name: '会议录音.wav', mimeType: 'audio/wav', buffer: wave() });
  await expect(page.locator('.note-prose audio')).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('录音已保存，但自动转写失败');
  await expect(page.getByRole('alert')).toContainText('本地转写模型未准备好');
  await expect(page.getByRole('textbox', { name: '笔记正文' })).not.toContainText('转写：');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: /^未命名笔记/ }).click();
  const editor = page.getByRole('textbox', { name: '笔记正文' });
  await expect(page.locator('.note-prose audio')).toBeVisible();
  await expect(editor).not.toContainText('转写：');
  const audioBlock = page.locator('.note-audio-block');
  await expect(audioBlock).toHaveCount(1);
  await expect(audioBlock.getByRole('button', { name: '转写录音', exact: true })).toBeVisible();
  await page.unroute('**/api/assets/*/transcription');
  await audioBlock.getByRole('button', { name: '转写录音', exact: true }).click();
  await expect(editor).toContainText('转写：自动转写结果');
  await expect(audioBlock.getByRole('button', { name: '重新转写', exact: true })).toBeVisible();
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await page.route('**/api/assets/*/transcription', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: '第二次转写结果', model: 'test' }) }));
  await audioBlock.getByRole('button', { name: '重新转写', exact: true }).click();
  await expect(editor).toContainText('转写：第二次转写结果');
  await expect(editor).not.toContainText('自动转写结果');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: /^未命名笔记/ }).click();
  await expect(page.locator('.note-prose audio')).toBeVisible();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('转写：第二次转写结果');
  await expect(page.locator('.note-audio-block').getByRole('button', { name: '重新转写', exact: true })).toBeVisible();
});

test('real account, note editing, media, disabled AI, history, trash and phone layout', async ({ page }) => {
  const pageErrors: string[] = []; page.on('pageerror', error => pageErrors.push(error.message));
  await register(page);
  await page.getByRole('button', { name: '旅行计划 目的地、每日安排与准备清单' }).click();
  await page.getByRole('textbox', { name: '笔记标题' }).fill('雨天的旅行');
  await page.getByRole('textbox', { name: '笔记正文' }).fill('周六到达东京。下雨时先去博物馆。');
  await page.getByRole('button', { name: '收藏笔记', exact: true }).click();
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '插入图片', exact: true })).toBeEnabled();
  await page.getByLabel('选择图片', { exact: true }).setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l4sAAAAASUVORK5CYII=', 'base64') });
  await expect(page.locator('.note-prose img')).toBeVisible();
  await expect.poll(() => page.locator('.note-prose img').evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
  await expect(page.getByRole('button', { name: '上传录音', exact: true })).toBeEnabled();
  await page.getByLabel('选择录音', { exact: true }).setInputFiles({ name: 'silence.wav', mimeType: 'audio/wav', buffer: wave() });
  await expect(page.locator('.note-prose audio')).toBeVisible();
  await expect(page.locator('.note-prose img')).toHaveCount(1);
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('周六到达东京');
  await page.locator('.note-prose audio').evaluate((audio: HTMLAudioElement) => { audio.preload = 'metadata'; audio.load(); });
  await expect.poll(() => page.locator('.note-prose audio').evaluate((audio: HTMLAudioElement) => audio.duration)).toBe(1);
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: /^雨天的旅行/ }).click();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('周六到达东京');
  await expect(page.locator('.note-prose img')).toBeVisible();
  await expect(page.locator('.note-prose audio')).toBeVisible();
  await page.getByRole('textbox', { name: '发送给 AI 助手' }).fill('补充雨天的室内行程');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByText(/AI 尚未启用/).and(page.locator('.message-failure > p'))).toBeVisible();
  await expect(page.getByRole('button', { name: '重试回复', exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('周六到达东京');
  const revisionBeforeHistory = (await page.request.get('/api/notes').then(response => response.json()) as { revision: number }[])[0].revision;
  await page.getByRole('button', { name: '版本记录', exact: true }).click();
  const history = page.getByRole('dialog', { name: '版本记录', exact: true });
  await expect(history).toBeVisible();
  await history.getByRole('button', { name: '关闭版本记录' }).click();
  expect((await page.request.get('/api/notes').then(response => response.json()) as { revision: number }[])[0].revision).toBe(revisionBeforeHistory);
  await page.getByRole('button', { name: '版本记录', exact: true }).click();
  await expect(history).toBeVisible();
  await history.getByRole('button', { name: '恢复为新版本', exact: true }).last().click();
  await expect(page.getByRole('textbox', { name: '笔记标题' })).toHaveValue('新的旅行计划');
  await page.getByRole('button', { name: '移入回收站', exact: true }).click();
  await expect(page.getByRole('heading', { name: '从一份记录开始' })).toBeVisible();
  await page.getByRole('button', { name: '回收站', exact: true }).click();
  await page.getByRole('button', { name: /^新的旅行计划/ }).click();
  await page.getByRole('button', { name: '恢复笔记', exact: true }).click();
  await expect(page.getByRole('heading', { name: '为重要内容留一条退路' })).toBeVisible();
  await page.getByRole('button', { name: /^全部笔记/ }).click();
  await page.getByRole('button', { name: /^新的旅行计划/ }).click();
  await expect(page.getByRole('textbox', { name: '笔记标题' })).toHaveValue('新的旅行计划');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '收起 AI 助手', exact: true }).click();
  await page.getByRole('button', { name: '打开笔记导航', exact: true }).click();
  await page.getByRole('button', { name: /^新的旅行计划/ }).click();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toHaveAttribute('contenteditable', 'true');
  await page.getByRole('textbox', { name: '笔记正文' }).fill('手机浏览器也能编辑，刷新后不能丢失。');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: '打开笔记导航', exact: true }).click();
  await page.getByRole('button', { name: /^新的旅行计划/ }).click();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('手机浏览器也能编辑，刷新后不能丢失。');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('phone.png'), fullPage: true });
  expect(pageErrors).toEqual([]);
});

test('logout flushes pending edits, rejects wrong passwords and permits a fresh browser login', async ({ browser, page }) => {
  const account = await register(page);
  await page.getByRole('button', { name: '新建空白笔记', exact: true }).click();
  await page.getByRole('textbox', { name: '笔记标题' }).fill('重新登录验收');
  await page.getByRole('textbox', { name: '笔记正文' }).fill('退出前尚在防抖窗口内的内容也必须保存。');
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  expect((await page.request.get('/api/notes')).status()).toBe(401);
  await login(page, { ...account, password: randomUUID() });
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeEnabled();
  const context = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const fresh = await context.newPage(); await fresh.goto('/');
    await login(fresh, account);
    await fresh.getByRole('button', { name: /^重新登录验收/ }).click();
    await expect(fresh.getByRole('textbox', { name: '笔记正文' })).toContainText('退出前尚在防抖窗口内的内容也必须保存。');
    await fresh.screenshot({ path: test.info().outputPath('relogin.png'), fullPage: true });
  } finally { await context.close(); }
});

test('folders, search, favourites and JSON export/import preserve saved content', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '新建文件夹', exact: true }).click();
  await page.getByRole('textbox', { name: '文件夹名称' }).fill('验收旅行');
  await page.getByRole('button', { name: '创建文件夹', exact: true }).click();
  await page.getByRole('button', { name: '验收旅行', exact: true }).click();
  await page.getByRole('button', { name: '新建空白笔记', exact: true }).click();
  await page.getByRole('textbox', { name: '笔记标题' }).fill('湖边行程');
  await page.getByRole('textbox', { name: '笔记正文' }).fill('午后坐船，傍晚散步。');
  await page.getByRole('button', { name: '收藏笔记', exact: true }).click();
  await expect(page.getByRole('combobox', { name: '移动到文件夹' })).not.toHaveValue('');
  await page.getByRole('button', { name: '我的收藏', exact: true }).click();
  await expect(page.getByRole('button', { name: /^湖边行程/ })).toBeVisible();
  await page.getByRole('textbox', { name: '搜索笔记' }).fill('坐船');
  await expect(page.getByRole('button', { name: /^湖边行程/ })).toBeVisible();
  await page.getByRole('textbox', { name: '搜索笔记' }).fill('不存在的目的地');
  await expect(page.getByText('没有找到匹配的笔记。')).toBeVisible();
  await page.getByRole('textbox', { name: '搜索笔记' }).fill('');
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: '导出笔记 JSON' }).click()]);
  const stream = await download.createReadStream();
  const chunks: Buffer[] = []; for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const exported = Buffer.concat(chunks);
  expect(JSON.parse(exported.toString())).toMatchObject({ title: '湖边行程', document: { type: 'doc' } });
  await page.getByLabel('选择笔记 JSON', { exact: true }).setInputFiles({ name: 'trip.json', mimeType: 'application/json', buffer: exported });
  await expect(page.locator('.note-list-item').filter({ hasText: '湖边行程' })).toHaveCount(2);
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('午后坐船，傍晚散步。');
  await page.getByRole('button', { name: '删除空文件夹 验收旅行', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByRole('button', { name: '验收旅行', exact: true })).toBeVisible();
});

test('failed network saves retain the draft and retry successfully', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '新建空白笔记', exact: true }).click();
  await page.route('**/api/notes/*', route => route.request().method() === 'PATCH' ? route.abort('failed') : route.continue());
  await page.getByRole('textbox', { name: '笔记正文' }).fill('网络中断时不能丢失的会议结论。');
  await expect(page.getByText('保存失败', { exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('网络中断时不能丢失');
  await page.unroute('**/api/notes/*');
  await page.getByRole('button', { name: '重试保存', exact: true }).click();
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await page.reload(); await page.getByRole('button', { name: /^未命名笔记/ }).click();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('网络中断时不能丢失的会议结论。');
});

test('two editing tabs preserve conflicting content as a copy rather than overwriting', async ({ page, context }) => {
  await register(page);
  await page.getByRole('button', { name: '新建空白笔记', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toBeVisible();
  const other = await context.newPage(); await other.goto('/');
  await other.getByRole('button', { name: /^未命名笔记/ }).click();
  await expect(other.getByRole('textbox', { name: '笔记正文' })).toBeVisible();
  await page.getByRole('textbox', { name: '笔记正文' }).fill('第一个窗口的新内容');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await other.getByRole('textbox', { name: '笔记正文' }).fill('第二个窗口不能丢的草稿');
  await expect(other.getByText('保存失败', { exact: true })).toBeVisible();
  await other.getByRole('button', { name: '另存为新笔记', exact: true }).click();
  await expect(other.getByRole('textbox', { name: '笔记标题' })).toHaveValue('未命名笔记（草稿副本）');
  await expect(other.getByRole('textbox', { name: '笔记正文' })).toContainText('第二个窗口不能丢的草稿');
  await page.reload(); await page.getByRole('button', { name: /^未命名笔记 第一个窗口/ }).click();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('第一个窗口的新内容');
});

const syntheticMicrophone = () => {
  // Chromium's fake audio capture can leave getUserMedia pending on macOS; an in-browser Web Audio microphone exercises the same recording and MediaRecorder UI without physical hardware.
  const original = MediaDevices.prototype.getUserMedia;
  MediaDevices.prototype.getUserMedia = async function (constraints) {
    const audio = constraints?.audio;
    const video = constraints?.video;
    if (audio === undefined || audio === false || (video !== undefined && video !== false)) return original.call(this, constraints);
    const context = new AudioContext();
    void context.resume().catch(() => undefined);
    const oscillator = context.createOscillator();
    const destination = context.createMediaStreamDestination();
    oscillator.connect(destination);
    oscillator.start();
    const track = destination.stream.getAudioTracks()[0];
    const stop = track.stop.bind(track);
    track.stop = () => { stop(); oscillator.stop(); void context.close(); };
    return destination.stream;
  };
};

const syntheticTabAudio = () => {
  const original = MediaDevices.prototype.getDisplayMedia;
  MediaDevices.prototype.getDisplayMedia = async function (constraints) {
    if (!constraints?.audio || !constraints?.video) return original.call(this, constraints);
    const canvas = document.createElement('canvas'); canvas.width = 2; canvas.height = 2;
    const videoTrack = canvas.captureStream(1).getVideoTracks()[0];
    const stopVideo = videoTrack.stop.bind(videoTrack);
    videoTrack.stop = () => { stopVideo(); (window as unknown as { __tabVideoStopped?: boolean }).__tabVideoStopped = true; };
    const context = new AudioContext();
    void context.resume().catch(() => undefined);
    const oscillator = context.createOscillator();
    const destination = context.createMediaStreamDestination();
    oscillator.connect(destination);
    oscillator.start();
    const audioTrack = destination.stream.getAudioTracks()[0];
    const stopAudio = audioTrack.stop.bind(audioTrack);
    audioTrack.stop = () => { stopAudio(); oscillator.stop(); void context.close(); };
    return new MediaStream([videoTrack, audioTrack]);
  };
};

const syntheticTabWithoutAudio = () => {
  const original = MediaDevices.prototype.getDisplayMedia;
  MediaDevices.prototype.getDisplayMedia = async function (constraints) {
    if (!constraints?.audio || !constraints?.video) return original.call(this, constraints);
    const canvas = document.createElement('canvas'); canvas.width = 2; canvas.height = 2;
    const videoTrack = canvas.captureStream(1).getVideoTracks()[0];
    const stopVideo = videoTrack.stop.bind(videoTrack);
    videoTrack.stop = () => { stopVideo(); (window as unknown as { __tabVideoStopped?: boolean }).__tabVideoStopped = true; };
    return new MediaStream([videoTrack]);
  };
};

test.describe('recording another browser tab as audio, not the physical microphone', () => {
  test('records tab audio, releases the shared video track, uploads and transcribes', async ({ page }) => {
    await page.addInitScript(syntheticTabAudio);
    await register(page);
    await page.getByRole('button', { name: '新建空白笔记', exact: true }).click();
    const tabRecord = page.getByRole('button', { name: '录制标签页声音', exact: true });
    await expect(tabRecord).toBeVisible();
    await tabRecord.click();
    await expect(page.getByRole('button', { name: /^结束录音 0:0[1-9]/ })).toBeVisible();
    await expect(page.getByRole('button', { name: '开始录音', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: /^结束录音/ }).click();
    await expect(page.getByText('录音已停止，尚未上传', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __tabVideoStopped?: boolean }).__tabVideoStopped)).toBe(true);
    await page.getByRole('button', { name: '保存到笔记', exact: true }).click();
    await expect(page.getByText('录音已停止，尚未上传', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('转写：自动转写结果');
    await expect(page.locator('.note-prose audio')).toBeVisible();
  });

  test('explains how to share tab audio when no audio track was selected', async ({ page }) => {
    await page.addInitScript(syntheticTabWithoutAudio);
    await register(page);
    await page.getByRole('button', { name: '新建空白笔记', exact: true }).click();
    await page.getByRole('button', { name: '录制标签页声音', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('未获得标签页音频');
    await expect(page.getByRole('button', { name: '录制标签页声音', exact: true })).toBeEnabled();
    await expect(page.getByRole('button', { name: /^结束录音/ })).toHaveCount(0);
  });
});

test.describe('recording with a synthetic browser microphone, not the physical microphone', () => {
  test.use({ permissions: ['microphone'] });
  test('record, stop, protect the unsaved recording, upload and play after reload', async ({ page }) => {
    await page.addInitScript(syntheticMicrophone);
    await register(page);
    await page.getByRole('button', { name: '新建空白笔记', exact: true }).click();
    await page.getByRole('button', { name: '开始录音', exact: true }).click();
    await expect(page.getByRole('button', { name: /^结束录音 0:0[1-9]/ })).toBeVisible();
    await page.getByRole('button', { name: /^结束录音/ }).click();
    await expect(page.getByText('录音已停止，尚未上传', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '新建笔记', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: '保存到笔记', exact: true }).click();
    await expect(page.getByText('录音已停止，尚未上传', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('转写：自动转写结果');
    await expect(page.getByText('已保存', { exact: true })).toBeVisible();
    await page.reload(); await page.getByRole('button', { name: /^未命名笔记/ }).click();
    const audio = page.locator('.note-prose audio');
    await expect(audio).toBeVisible();
    await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('转写：自动转写结果');
    await audio.evaluate(async (element: HTMLAudioElement) => { await element.play(); });
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBeGreaterThan(0);
    await audio.evaluate((element: HTMLAudioElement) => element.pause());
  });

  test('voice input inserts dictated text into the note without keeping an audio attachment', async ({ page }) => {
    await page.addInitScript(syntheticMicrophone);
    await register(page);
    await page.getByRole('button', { name: '新建空白笔记', exact: true }).click();
    await expect(page.getByRole('textbox', { name: '笔记标题' })).toHaveValue('未命名笔记');
    const [note] = await page.request.get('/api/notes').then(response => response.json()) as { id: string; revision: number; title: string }[];
    const longDocument = { type: 'doc', content: Array.from({ length: 40 }, (_, index) => ({ type: 'paragraph', content: [{ type: 'text', text: `第 ${index + 1} 段较长的正文，语音输入入口不应被挤出首屏。` }] })) };
    await page.request.patch(`/api/notes/${note.id}`, { data: { baseRevision: note.revision, title: note.title, document: longDocument } });
    await page.reload(); await page.getByRole('button', { name: /^未命名笔记/ }).click();
    const formattingToolbar = page.getByRole('toolbar', { name: '文字格式' });
    const voiceInput = formattingToolbar.getByRole('button', { name: '语音输入', exact: true });
    await expect(voiceInput).toBeInViewport();
    await voiceInput.click();
    await expect(formattingToolbar.getByRole('button', { name: /^结束语音输入 0:0[1-9]/ })).toBeVisible();
    await formattingToolbar.getByRole('button', { name: /^结束语音输入/ }).click();
    await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('自动转写结果');
    await expect(page.locator('.note-prose audio')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '保存到笔记', exact: true })).toHaveCount(0);
    await expect(page.getByText('已保存', { exact: true })).toBeVisible();
    await page.reload(); await page.getByRole('button', { name: /^未命名笔记/ }).click();
    await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('自动转写结果');
    await expect(page.locator('.note-prose audio')).toHaveCount(0);
  });
});

test('two browser contexts cannot read each other’s notes or assets', async ({ browser, page }) => {
  await register(page);
  await page.getByRole('button', { name: '新建空白笔记', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '笔记标题' })).toBeVisible();
  const notes = await page.request.get('/api/notes').then(response => response.json()) as { id: string }[];
  expect(notes).toHaveLength(1);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l4sAAAAASUVORK5CYII=', 'base64');
  const asset = await page.request.post('/api/assets', { multipart: { file: { name: 'private.png', mimeType: 'image/png', buffer: png } } }).then(response => response.json()) as { id: string };
  const other = await browser.newContext({ baseURL: page.url() });
  try {
    const secondPage = await other.newPage(); await register(secondPage);
    expect((await secondPage.request.get(`/api/notes/${notes[0].id}`)).status()).toBe(404);
    expect((await secondPage.request.get(`/api/assets/${asset.id}`)).status()).toBe(404);
    await expect(secondPage.getByText('这里还没有笔记。')).toBeVisible();
  } finally { await other.close(); }
});
