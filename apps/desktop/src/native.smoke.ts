import { _electron, expect as baseExpect } from '@playwright/test';
import electron from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { smokeAssertionTimeout, smokeStartupTimeout } from './smoke-launch.ts';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const screenshotDirectory = process.env.AI_NOTES_DESKTOP_TEST_OUTPUT ?? path.join(project, 'dist');
const keepProfile = process.argv.includes('--keep-profile');
const profileParent = keepProfile ? path.resolve(project, '../../.data') : os.tmpdir();
await mkdir(profileParent, { recursive: true });
const temporary = await realpath(await mkdtemp(path.join(profileParent, 'ai-notes-electron-')));
const root = path.join(temporary, 'notes'); const state = path.join(temporary, 'history');
await mkdir(root); await mkdir(state); await writeFile(path.join(root, 'plan.md'), '原始行程\n');
const web = process.argv.includes('--web');
const development = process.argv.includes('--development');
const profile = path.join(temporary, 'profile');
const packagedApp = process.env.AI_NOTES_DESKTOP_PACKAGE;
if (packagedApp && (!path.isAbsolute(packagedApp) || !packagedApp.endsWith('.app'))) throw new Error('AI_NOTES_DESKTOP_PACKAGE must be an absolute macOS .app path');
const serviceOrigin = process.env.AI_NOTES_DESKTOP_SERVICE_URL ?? (development ? 'http://127.0.0.1:4318' : 'http://127.0.0.1:4317');
const startupTimeout = smokeStartupTimeout(process.env.AI_NOTES_DESKTOP_TEST_ARCH, process.arch);
const expect = baseExpect.configure({ timeout: smokeAssertionTimeout(process.env.AI_NOTES_DESKTOP_TEST_ARCH, process.arch) });
const launchOptions = { executablePath: packagedApp ? path.join(packagedApp, 'Contents/MacOS/AI Notes') : electron as unknown as string, args: [`--user-data-dir=${profile}`, ...(packagedApp ? [] : [path.join(project, 'dist/main.mjs')]), ...(web ? [] : ['--local-files'])], env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', AI_NOTES_DESKTOP_SERVICE_URL: serviceOrigin, AI_NOTES_ENABLE_MODEL: '0', AI_NOTES_DESKTOP_DEV: development ? '1' : '0', LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false' }, timeout: startupTimeout };
const application = await _electron.launch(launchOptions);
try {
  expect(await application.evaluate(({ app }) => app.getPath('userData'))).toBe(profile);
  await application.evaluate(({ app, dialog }, fixture) => {
    app.setPath('userData', fixture.state);
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixture.root] });
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
  }, { root, state });
  const page = await application.firstWindow({ timeout: startupTimeout });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  if (web) {
    await page.locator('input[type="email"]').waitFor();
    expect(page.url()).toBe(`${serviceOrigin}/`);
    await page.screenshot({ path: path.join(screenshotDirectory, 'desktop-entry-smoke.png'), fullPage: true });
    const email = `desktop-${randomUUID()}@example.test`;
    const password = randomUUID();
    await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
    await page.getByLabel('称呼').fill('桌面验收');
    await page.getByLabel('邮箱').fill(email);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '创建空间', exact: true }).click();
    await page.getByRole('button', { name: '新建空白笔记', exact: true }).click();
    await page.getByRole('textbox', { name: '笔记标题' }).fill('桌面端旅行验收');
    await page.getByRole('textbox', { name: '笔记正文' }).fill('周六到达东京，雨天改去博物馆。');
    await expect(page.getByText('已保存', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '退出登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    expect(await page.evaluate(async () => (await fetch('/api/notes')).status)).toBe(401);
    await page.getByLabel('邮箱').fill(email);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.getByRole('button', { name: /^桌面端旅行验收/ }).click();
    await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('雨天改去博物馆');
    await page.reload();
    await page.getByRole('button', { name: /^桌面端旅行验收/ }).click();
    await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('周六到达东京');
    await page.screenshot({ path: path.join(screenshotDirectory, 'desktop-account-smoke.png'), fullPage: true });
    if (!keepProfile) {
      await page.getByRole('button', { name: '退出登录', exact: true }).click();
      await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    } else {
      console.log(`Preserved acceptance account: ${email}`);
    }
    console.log('PASS Electron account UI: isolated profile, register, create, edit, save, sign out, anonymous 401, sign in, reload persistence');
    await page.goto('app://notes/__desktop/local-files.html');
  }
  await expect(page.getByRole('heading', { level: 1 })).toContainText('授权');
  expect(await page.evaluate(() => typeof (window as unknown as { require?: unknown }).require)).toBe('undefined');
  expect(await page.evaluate(() => typeof (window as unknown as { process?: unknown }).process)).toBe('undefined');
  expect(await page.evaluate(() => Object.keys(window.aiNotesFiles).sort())).toEqual(['accept', 'browse', 'cancelBrowse', 'cancelGeneration', 'chooseDirectory', 'discover', 'generate', 'propose', 'read', 'reject', 'restore', 'revokeDirectory']);
  await page.locator('#choose').click(); await expect(page.locator('#directory')).toHaveText(root);
  await expect(page.locator('#files .directory-result')).toHaveCount(1);
  await page.locator('#query').fill('原始行程'); await page.locator('#browse').click();
  await expect(page.locator('#browse-status')).toContainText('没有匹配');
  await page.locator('#search-content').click(); await expect(page.locator('#files .directory-result')).toHaveCount(1);
  await page.locator('#files .directory-result').click(); await expect(page.locator('#before')).toHaveValue('原始行程\n');
  await page.locator('#path').fill('plan.md'); await page.locator('#read').click(); await expect(page.locator('#before')).toHaveValue('原始行程\n');
  await page.locator('#after').fill('修改后的行程\n'); await page.locator('#propose').click(); await expect(page.locator('#accept')).toBeEnabled();
  expect(await readFile(path.join(root, 'plan.md'), 'utf8')).toBe('原始行程\n');
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false }); });
  await page.locator('#accept').click(); await expect(page.locator('#status')).toHaveText('已取消写入');
  expect(await readFile(path.join(root, 'plan.md'), 'utf8')).toBe('原始行程\n');
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }); });
  await page.locator('#accept').click(); await expect(page.locator('#status')).toContainText('原文件已更新');
  expect(await readFile(path.join(root, 'plan.md'), 'utf8')).toBe('修改后的行程\n');
  await page.locator('#restore').click(); await expect(page.locator('#status')).toContainText('已恢复');
  await expect(page.locator('#before')).toHaveValue('原始行程\n'); expect(await readFile(path.join(root, 'plan.md'), 'utf8')).toBe('原始行程\n');
  await page.locator('#after').fill('不可覆盖外部修改'); await page.locator('#propose').click(); await expect(page.locator('#accept')).toBeEnabled();
  await writeFile(path.join(root, 'plan.md'), '外部编辑');
  await page.locator('#accept').click(); await expect(page.locator('#status')).toContainText('原文件已被其它程序修改');
  expect(await readFile(path.join(root, 'plan.md'), 'utf8')).toBe('外部编辑');
  await page.locator('#instruction').fill('优化行程'); await page.locator('#generate').click(); await expect(page.locator('#status')).toContainText('AI 尚未启用');
  await page.locator('#path').fill('../secret.md'); await page.locator('#read').click(); await expect(page.locator('#status')).toContainText('路径越界');
  expect(errors).toEqual([]);
  await page.locator('#path').fill('plan.md'); await page.locator('#read').click(); await expect(page.locator('#before')).toHaveValue('外部编辑');
  await page.locator('#after').fill('外部编辑\n补充的旅行信息'); await page.locator('#propose').click(); await expect(page.locator('#accept')).toBeEnabled();
  await page.screenshot({ path: path.join(screenshotDirectory, 'local-files-smoke.png'), fullPage: true });
  await page.locator('#reject').click(); await expect(page.locator('#status')).toHaveText('已拒绝，原文件未修改');
  expect(await readFile(path.join(root, 'plan.md'), 'utf8')).toBe('外部编辑');
  await page.locator('#after').fill('撤销授权后不能写入'); await page.locator('#propose').click(); await expect(page.locator('#accept')).toBeEnabled();
  const old = await page.evaluate(() => window.aiNotesFiles.propose({ path: 'plan.md', text: '旧提案不得重新生效' }));
  await page.locator('#revoke').click(); await expect(page.locator('#directory')).toHaveText('尚未授权目录');
  await expect(page.locator('#status')).toContainText('目录授权已撤销'); await expect(page.locator('#read')).toBeDisabled();
  expect(await page.evaluate(() => window.aiNotesFiles.read('plan.md').then(() => 'unexpected access', error => String(error)))).toContain('选择授权');
  await page.locator('#choose').click(); await expect(page.locator('#directory')).toHaveText(root);
  expect(await page.evaluate(id => window.aiNotesFiles.accept(id).then(() => 'unexpected write', error => String(error)), old.id)).toContain('预览');
  expect(await readFile(path.join(root, 'plan.md'), 'utf8')).toBe('外部编辑');
  console.log('PASS Electron UI: sandbox preload, authorized browsing, explicit content search, safe result read, preview, cancel write, apply, restore, conflict rejection, reject proposal, revoke/reselect invalidates old previews, AI opt-in, path boundary');
} finally {
  await application.close();
  if (keepProfile) console.log(`Preserved desktop profile: ${profile}`);
  else await rm(temporary, { recursive: true, force: true });
}
if (keepProfile && web) {
  const restarted = await _electron.launch(launchOptions);
  try {
    const page = await restarted.firstWindow({ timeout: startupTimeout });
    await page.getByRole('button', { name: /^桌面端旅行验收/ }).click();
    await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('雨天改去博物馆');
    await page.screenshot({ path: path.join(screenshotDirectory, 'desktop-retained-session.png'), fullPage: true });
    console.log('PASS Electron retained profile: process restart restores signed-in account and saved note');
  } finally { await restarted.close(); }
}
