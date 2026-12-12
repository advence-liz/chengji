import { _electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import electron from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PersonalMemory } from '../../../packages/core/src/index.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const temporary = await mkdtemp(path.join(root, '.data/desktop-memories-'));
const profile = path.join(temporary, 'profile');
const output = path.join(root, 'test-results/native-desktop-memories', path.basename(temporary));
await mkdir(output, { recursive: true });
const account = { email: `desktop-memories-${randomUUID()}@example.test`, password: randomUUID() };
const options = {
  executablePath: electron as unknown as string,
  args: [`--user-data-dir=${profile}`, path.join(root, 'apps/desktop/dist/main.mjs')],
  env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', AI_NOTES_ENABLE_MODEL: '0', AI_NOTES_DESKTOP_DEV: '0', LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false' },
  timeout: 30_000,
};
const errors: string[] = [];
let application: ElectronApplication | undefined;
let page: Page | undefined;
let phase = 'launch';
let deleteRequests = 0;
const manager = (current: Page) => current.getByRole('region', { name: '个人记忆管理' });

async function memories(current: Page): Promise<PersonalMemory[]> {
  return current.evaluate(async () => {
    const response = await fetch('/api/memories');
    if (!response.ok) throw new Error(`Memory read returned ${response.status}`);
    return response.json();
  }) as Promise<PersonalMemory[]>;
}

try {
  application = await _electron.launch(options);
  page = await application.firstWindow();
  const current = page;
  current.on('pageerror', error => errors.push(error.message));
  current.on('request', request => {
    if (request.method() === 'DELETE' && new URL(request.url()).pathname.startsWith('/api/memories/')) deleteRequests++;
  });
  expect(current.url()).toBe('http://127.0.0.1:4317/');
  expect(await application.evaluate(({ app }) => app.getPath('userData'))).toBe(profile);
  expect(await current.evaluate(async () => (await fetch('/api/memories')).status)).toBe(401);
  const scripts = await current.locator('script[src]').evaluateAll(elements => elements.map(element => element.getAttribute('src')));
  const expected = [...(await readFile(path.join(root, 'apps/web/dist/index.html'), 'utf8')).matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/g)].map(match => match[1]);
  expect(expected.length).toBeGreaterThan(0);
  expect(scripts).toEqual(expected);
  console.log(`Actual Electron renderer bundles: ${JSON.stringify(scripts)}`);

  phase = 'register and memory entry';
  await current.getByRole('button', { name: '第一次来？创建个人账号', exact: true }).click();
  await current.getByLabel('称呼').fill('Desktop 个人记忆验收');
  await current.getByLabel('邮箱').fill(account.email);
  await current.getByLabel('密码', { exact: true }).fill(account.password);
  await current.getByRole('button', { name: '创建空间', exact: true }).click();
  await current.getByRole('button', { name: '个人记忆', exact: true }).click();
  await expect(manager(current)).toContainText('只有你确认的信息才会跨对话使用');
  expect(await memories(current)).toEqual([]);

  phase = 'create and reload persistence';
  await current.getByLabel('记忆名称', { exact: true }).fill('常用出发地');
  await current.getByLabel('记忆内容', { exact: true }).fill('上海');
  const created = current.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/memories');
  await current.getByRole('button', { name: '添加记忆', exact: true }).click();
  expect((await created).status()).toBe(201);
  await expect(manager(current).getByText('上海', { exact: true })).toBeVisible();
  const [original] = await memories(current);
  expect(original).toMatchObject({ key: '常用出发地', value: '上海', revision: 1 });
  await current.reload();
  await current.getByRole('button', { name: '个人记忆', exact: true }).click();
  await expect(manager(current).getByText('上海', { exact: true })).toBeVisible();
  expect((await memories(current)).map(memory => memory.id)).toEqual([original.id]);
  await current.screenshot({ path: path.join(output, 'created-reloaded.png'), fullPage: true });
  console.log('PASS actual Electron account, memory entry, UI create (201), API persistence and reload');

  phase = 'edit and cancel deletion';
  await manager(current).getByRole('button', { name: '编辑常用出发地', exact: true }).click();
  await current.getByLabel('记忆内容', { exact: true }).fill('杭州');
  const edited = current.waitForResponse(response => response.request().method() === 'PATCH' && new URL(response.url()).pathname === `/api/memories/${original.id}`);
  await current.getByRole('button', { name: '保存记忆', exact: true }).click();
  expect((await edited).status()).toBe(200);
  await expect(manager(current).getByText('杭州', { exact: true })).toBeVisible();
  expect(await memories(current)).toMatchObject([{ id: original.id, key: '常用出发地', value: '杭州', revision: 2 }]);
  await manager(current).getByRole('button', { name: '删除常用出发地', exact: true }).click();
  await expect(manager(current)).toContainText('删除后，新对话不会再读取这条记忆');
  await current.getByRole('button', { name: '取消删除', exact: true }).click();
  await expect(current.getByRole('button', { name: '确认删除记忆', exact: true })).toHaveCount(0);
  await expect(manager(current).getByText('杭州', { exact: true })).toBeVisible();
  expect(deleteRequests).toBe(0);
  expect(await memories(current)).toMatchObject([{ id: original.id, value: '杭州', revision: 2 }]);
  await current.screenshot({ path: path.join(output, 'edited-deletion-cancelled.png'), fullPage: true });
  console.log('PASS UI edit (200/revision 2), delete confirmation and cancellation without DELETE or data loss');

  phase = 'confirm deletion and reload empty';
  await manager(current).getByRole('button', { name: '删除常用出发地', exact: true }).click();
  const deleted = current.waitForResponse(response => response.request().method() === 'DELETE' && new URL(response.url()).pathname === `/api/memories/${original.id}`);
  await current.getByRole('button', { name: '确认删除记忆', exact: true }).click();
  expect((await deleted).status()).toBe(204);
  await expect(manager(current)).toContainText('还没有个人记忆');
  expect(deleteRequests).toBe(1);
  expect(await memories(current)).toEqual([]);
  await current.reload();
  await current.getByRole('button', { name: '个人记忆', exact: true }).click();
  await expect(manager(current)).toContainText('还没有个人记忆');
  expect(await memories(current)).toEqual([]);
  expect(errors).toEqual([]);
  await current.screenshot({ path: path.join(output, 'deleted-reloaded-empty.png'), fullPage: true });
  console.log('PASS confirmed UI deletion (204), exactly one DELETE, reload remains empty and no renderer errors');
  console.log('Desktop memory acceptance: PASS; successful-model working state, paginated completed archives, local file chooser and paid model calls were not exercised');
} catch (error) {
  const message = (error instanceof Error ? error.message : String(error)).replaceAll(account.password, '[REDACTED]');
  console.error(`FAIL during ${phase}: ${message}`);
  if (page && await page.getByRole('button', { name: '退出登录', exact: true }).count()) await page.screenshot({ path: path.join(output, 'failure.png'), fullPage: true }).catch(() => undefined);
  process.exitCode = 1;
} finally {
  await application?.close();
  console.log(`Retained Desktop account: ${account.email}`);
  console.log(`Preserved Desktop memory profile: ${profile}`);
  console.log(`Desktop memory screenshots: ${output}`);
  console.log(`Reopen: env -u ELECTRON_RUN_AS_NODE AI_NOTES_ENABLE_MODEL=0 pnpm --dir ${root} exec electron --user-data-dir=${profile} ${path.join(root, 'apps/desktop/dist/main.mjs')}`);
}
