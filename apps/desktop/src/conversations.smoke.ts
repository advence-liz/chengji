import { _electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import electron from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConversationDetail, ConversationPage } from '../../../packages/core/src/index.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const temporary = await mkdtemp(path.join(root, '.data/desktop-conversations-'));
const profile = path.join(temporary, 'profile');
const output = path.join(root, 'test-results/native-desktop-conversations', path.basename(temporary));
await mkdir(output, { recursive: true });
const options = {
  executablePath: electron as unknown as string,
  args: [`--user-data-dir=${profile}`, path.join(root, 'apps/desktop/dist/main.mjs')],
  env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', AI_NOTES_ENABLE_MODEL: '0', AI_NOTES_DESKTOP_DEV: '0', LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false' },
  timeout: 30_000,
};
const account = { email: `desktop-conversations-${randomUUID()}@example.test`, password: randomUUID() };
const errors: string[] = [];
let application: ElectronApplication | undefined;
let page: Page | undefined;
let phase = 'launch';
const messages = (current: Page) => current.getByRole('log', { name: '对话消息' });

async function getDetail(current: Page): Promise<ConversationDetail> {
  const id = new URL(current.url()).hash.slice('#conversation='.length);
  expect(id).toMatch(/^[a-f0-9-]{36}$/);
  return current.evaluate(async (conversationId) => {
    const response = await fetch(`/api/conversations/${conversationId}`);
    if (!response.ok) throw new Error(`Conversation read returned ${response.status}`);
    return response.json();
  }, id) as Promise<ConversationDetail>;
}
async function getHistory(current: Page): Promise<ConversationPage> {
  return current.evaluate(async () => {
    const response = await fetch('/api/conversations');
    if (!response.ok) throw new Error(`Conversation history returned ${response.status}`);
    return response.json();
  }) as Promise<ConversationPage>;
}
async function sendFailed(current: Page, content: string, turns: number) {
  await current.getByRole('textbox', { name: '发送给 AI 助手' }).fill(content);
  await expect(current.getByRole('button', { name: '发送消息', exact: true })).toBeEnabled();
  await current.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(messages(current).getByText(content, { exact: true })).toBeVisible();
  await expect(current.getByRole('button', { name: '重试回复', exact: true })).toBeEnabled();
  const detail = await getDetail(current);
  expect(detail.messages).toHaveLength(turns * 2);
  expect(detail.messages.filter((message) => message.role === 'user')).toHaveLength(turns);
  expect(detail.messages.filter((message) => message.role === 'assistant').every((message) => message.status === 'failed' && message.error?.includes('AI 尚未启用'))).toBe(true);
  await expect(messages(current).getByRole('article', { name: '你的消息', exact: true })).toHaveCount(turns);
  await expect(current.getByRole('button', { name: '保存为新笔记', exact: true })).toHaveCount(0);
  return detail;
}
async function attachErrors(current: Page) {
  current.on('pageerror', (error) => errors.push(error.message));
  await expect(current.getByRole('button', { name: '历史对话', exact: true })).toBeVisible();
  await expect(messages(current)).toHaveAttribute('aria-busy', 'false');
}

try {
  application = await _electron.launch(options);
  page = await application.firstWindow();
  expect(page.url()).toBe('http://127.0.0.1:4317/');
  expect(await application.evaluate(({ app }) => app.getPath('userData'))).toBe(profile);
  await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
  await page.getByLabel('称呼').fill('Desktop 会话验收');
  await page.getByLabel('邮箱').fill(account.email);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: '创建空间', exact: true }).click();
  await attachErrors(page);
  const expectedScripts = [...(await readFile(path.join(root, 'apps/web/dist/index.html'), 'utf8')).matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/g)].map((match) => match[1]);
  const scripts = await page.locator('script[src]').evaluateAll((elements) => elements.map((element) => element.getAttribute('src')));
  console.log(`Actual Desktop renderer bundles: ${JSON.stringify(scripts)}`);
  expect(expectedScripts.length).toBeGreaterThan(0);
  expect(scripts).toEqual(expectedScripts);
  expect(await page.evaluate(() => typeof (window as unknown as { require?: unknown }).require)).toBe('undefined');
  expect(await page.evaluate(() => typeof (window as unknown as { process?: unknown }).process)).toBe('undefined');

  phase = 'automatic first conversation and two recorded failed turns';
  await page.getByRole('button', { name: '新对话', exact: true }).click();
  expect((await getHistory(page)).items).toHaveLength(0);
  const first = 'Desktop 会话验收：京都旅行';
  const second = '第二轮：请保留雨天备选安排';
  const initial = await sendFailed(page, first, 1);
  expect(initial.conversation.noteId).toBeNull();
  await sendFailed(page, second, 2);
  expect((await getHistory(page)).items).toHaveLength(1);
  await page.screenshot({ path: path.join(output, 'two-turns-model-disabled.png'), fullPage: true });
  console.log('PASS actual Electron registration, automatic first conversation, two persisted failed turns, explicit model-disabled error and no fabricated answer');

  phase = 'retry idempotence and refresh persistence';
  await page.getByRole('button', { name: '重试回复', exact: true }).click();
  await expect(page.getByRole('button', { name: '重试回复', exact: true })).toBeEnabled();
  expect((await getDetail(page)).messages).toHaveLength(4);
  await page.reload();
  await attachErrors(page);
  await expect(messages(page)).toContainText(first);
  await expect(messages(page)).toContainText(second);
  expect((await getDetail(page)).messages).toHaveLength(4);
  console.log('PASS retry does not duplicate the recorded turn; reload restores both requests and failures');

  phase = 'new conversation and history continuation';
  await page.getByRole('button', { name: '新对话', exact: true }).click();
  await expect(messages(page)).not.toContainText(first);
  expect((await getHistory(page)).items).toHaveLength(1);
  await page.getByRole('button', { name: '历史对话', exact: true }).click();
  await page.getByRole('button', { name: new RegExp(first) }).click();
  await expect(messages(page)).toContainText(second);
  await sendFailed(page, '第三轮：从历史对话继续', 3);
  expect((await getHistory(page)).items).toHaveLength(1);
  console.log('PASS empty new conversation does not create a record; actual history selection continues the existing conversation');

  phase = 'reference note remains fixed while switching notes';
  await page.getByRole('button', { name: '新建笔记', exact: true }).click();
  await page.getByRole('textbox', { name: '笔记标题' }).fill('Desktop 会话参考 A');
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toHaveAttribute('contenteditable', 'true');
  await page.getByRole('textbox', { name: '笔记正文' }).fill('参考 A：周五讨论发布，等待人工确认。');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await expect(page.getByText('未关联笔记', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '新对话', exact: true }).click();
  const referencedFirst = '参考会话：只参考 A，不跟随切换';
  const referencedSecond = '切到 B 后仍然参考 A';
  const reference = await sendFailed(page, referencedFirst, 1);
  expect(reference.conversation.noteId).not.toBeNull();
  expect(reference.conversation.noteTitle).toBe('Desktop 会话参考 A');
  await page.getByRole('button', { name: '新建笔记', exact: true }).click();
  await page.getByRole('textbox', { name: '笔记标题' }).fill('Desktop 当前查看 B');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await expect(page.getByText('参考笔记：Desktop 会话参考 A', { exact: true })).toBeVisible();
  await expect(page.getByText('当前查看的笔记不同，对话仍参考原笔记。', { exact: true })).toBeVisible();
  await expect(messages(page)).toContainText(referencedFirst);
  const continued = await sendFailed(page, referencedSecond, 2);
  expect(continued.conversation.noteId).toBe(reference.conversation.noteId);
  await page.screenshot({ path: path.join(output, 'fixed-reference-after-switch.png'), fullPage: true });
  await page.getByRole('button', { name: '打开参考笔记', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '笔记标题' })).toHaveValue('Desktop 会话参考 A');
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('等待人工确认');
  expect((await getHistory(page)).items).toHaveLength(2);
  console.log('PASS independent conversation stays unassociated; reference conversation remains bound to A after opening B and sending again; open reference restores A');

  phase = 'logout and real login history recovery';
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  expect(await page.evaluate(async () => (await fetch('/api/conversations')).status)).toBe(401);
  await page.getByLabel('邮箱').fill(account.email);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await attachErrors(page);
  await expect(messages(page)).toContainText(referencedFirst);
  await expect(messages(page)).toContainText(referencedSecond);
  expect((await getDetail(page)).conversation.noteId).toBe(reference.conversation.noteId);
  console.log('PASS actual logout blocks anonymous history, real login restores recorded conversation and original reference');

  phase = 'actual Electron process restart';
  await application.close();
  application = undefined;
  application = await _electron.launch(options);
  page = await application.firstWindow();
  await attachErrors(page);
  await expect(messages(page)).toContainText(referencedFirst);
  await expect(messages(page)).toContainText(referencedSecond);
  expect((await getDetail(page)).conversation.noteId).toBe(reference.conversation.noteId);
  await page.getByRole('button', { name: '历史对话', exact: true }).click();
  await page.getByRole('button', { name: new RegExp(first) }).click();
  await expect(messages(page)).toContainText('第三轮：从历史对话继续');
  await expect(messages(page).getByRole('article', { name: '你的消息', exact: true })).toHaveCount(3);
  await page.screenshot({ path: path.join(output, 'process-restart-history.png'), fullPage: true });
  expect(errors).toEqual([]);
  console.log('PASS real Electron process restart restores session, conversations, reference and earlier history; no renderer page errors');
  console.log('Desktop conversations acceptance: PASS (real model-disabled path only; successful replies, save-answer and proposal actions not independently exercised here)');
} catch (error) {
  const message = (error instanceof Error ? error.message : String(error)).replaceAll(account.password, '[REDACTED]');
  console.error(`FAIL during ${phase}: ${message}`);
  if (page && await page.getByRole('button', { name: '退出登录', exact: true }).count()) await page.screenshot({ path: path.join(output, 'failure.png'), fullPage: true }).catch(() => undefined);
  process.exitCode = 1;
} finally {
  await application?.close();
  console.log(`Preserved Desktop conversation profile: ${profile}`);
  console.log(`Desktop conversation screenshots: ${output}`);
  console.log(`Reopen: env -u ELECTRON_RUN_AS_NODE AI_NOTES_ENABLE_MODEL=0 pnpm --dir ${root} exec electron --user-data-dir=${profile} ${path.join(root, 'apps/desktop/dist/main.mjs')}`);
}
