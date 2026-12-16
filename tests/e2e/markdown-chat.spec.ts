import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { test, expect } from '@playwright/test';
import { AIMessage, AIMessageChunk, isToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel, type BaseChatModelCallOptions } from '@langchain/core/language_models/chat_models';
import { ChatGenerationChunk } from '@langchain/core/outputs';
import type { CallbackManagerForLLMRun } from '@langchain/core/callbacks/manager';
import { createApp } from '../../apps/api/src/app.ts';
import { registerAgentRoutes } from '../../apps/api/src/agent-routes.ts';
import { registerStaticWeb } from '../../apps/api/src/static-web.ts';
import type { ConversationDetail } from '../../packages/core/src/index.ts';
import { SyntheticStreamControl } from '../fixtures/streaming-worker-model';
import { isSyntheticWorkerInput } from '../fixtures/worker-model-input';

const markdown = '# 合成验收标题\n\n**重点**与*强调*\n\n- 第一条\n- 第二条\n\n| 项目 | 很长的合成描述字段 | 第三列内容 |\n| --- | --- | --- |\n| A | 手机表格内部滚动不扩展页面宽度的长文本 LONG_TABLE_CELL_WITHOUT_BREAKS_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ | 内部横向滚动 |\n\n```js\nconst example = "<script>";\n```\n\n[安全文档](https://example.test/docs) [危险链接](javascript:alert%281%29) [凭证链接](https://user:secret@example.test/) [应用链接](app://notes)\n\n![像素追踪](https://tracker.example.test/pixel)\n\n<script>window.markdownAttack = true</script>\n\n<iframe src="https://tracker.example.test/frame"></iframe>';
let release: (() => void) | undefined;
let active = 0, calls = 0;
class SyntheticMarkdownModel extends BaseChatModel {
  _llmType() { return 'synthetic-markdown-acceptance'; }
  bindTools(_tools: unknown[]) { return this.withConfig({}); }
  async _generate() { calls++; return { generations: [{ text: markdown, message: new AIMessage(markdown) }] }; }
  async *_streamResponseChunks(_messages: unknown[], options: BaseChatModelCallOptions, runManager?: CallbackManagerForLLMRun) {
    calls++; active++;
    try {
      const id = randomUUID();
      const first = new ChatGenerationChunk({ text: markdown, message: new AIMessageChunk({ id, content: markdown }) });yield first;
      await runManager?.handleLLMNewToken(markdown, undefined, undefined, undefined, undefined, { chunk: first });
      await new Promise<void>((resolve, reject) => {
        const done = () => { options.signal?.removeEventListener('abort', abort); resolve(); };
        const abort = () => { options.signal?.removeEventListener('abort', abort); reject(options.signal?.reason); };
        release = done; options.signal?.addEventListener('abort', abort, { once: true });
        if (options.signal?.aborted) abort();
      });
    } finally { active--; }
  }
}
const workerTask = '请逐项核对《合成长资料》的日期、行程与边界，保留尚未确认的问题，不修改笔记。'.repeat(4);
const workerMarkdown = markdown.replace('# 合成验收标题', '# Worker 核对标题');
let workerMode = false, workerControl = new SyntheticStreamControl();
class SyntheticMarkdownWorkerModel extends BaseChatModel {
  _llmType() { return 'synthetic-markdown-worker'; }
  bindTools(_tools: unknown[]) { return this.withConfig({}); }
  private response(messages: BaseMessage[]) {
    if (isSyntheticWorkerInput(messages)) return { text: workerMarkdown, hold: 'worker' };
    if (messages.some(isToolMessage)) return { text: markdown, hold: 'final' };
    return { text: '# 主助手准备核对', hold: 'master', call: { name: 'delegate_task', args: { task: workerTask, context: '合成测试内容；不修改资料' }, id: randomUUID() } };
  }
  async _generate(messages: BaseMessage[], options: BaseChatModelCallOptions) {
    const response = this.response(messages);workerControl.calls++;workerControl.active++;
    try { await workerControl.wait(response.hold, options.signal);return { generations: [{ text: response.text, message: new AIMessage({ content: response.text, ...(response.call ? { tool_calls: [response.call] } : {}) }) }] }; }
    finally { workerControl.active--; }
  }
  async *_streamResponseChunks(messages: BaseMessage[], options: BaseChatModelCallOptions, runManager?: CallbackManagerForLLMRun) {
    const response = this.response(messages);workerControl.calls++;workerControl.active++;
    try {
      const id = randomUUID();const first = new ChatGenerationChunk({ text: response.text, message: new AIMessageChunk({ id, content: response.text }) });yield first;
      await runManager?.handleLLMNewToken(response.text, undefined, undefined, undefined, undefined, { chunk: first });
      await workerControl.wait(response.hold, options.signal);
      const last = new ChatGenerationChunk({ text: '', message: new AIMessageChunk({ id, content: '', ...(response.call ? { tool_calls: [response.call] } : {}) }) });yield last;
      await runManager?.handleLLMNewToken('', undefined, undefined, undefined, undefined, { chunk: last });
    } finally { workerControl.active--; }
  }
}
const database = `markdown_${randomUUID().replaceAll('-', '')}`;
const databaseUrl = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: databaseUrl.toString() }); databaseUrl.pathname = `/${database}`;
const pool = new Pool({ connectionString: databaseUrl.toString() }); const baseURL = 'http://127.0.0.1:4364';
let app: Awaited<ReturnType<typeof createApp>>, directory: string;
test.beforeAll(async () => {
  await admin.query(`CREATE DATABASE ${database}`); directory = await mkdtemp(join(tmpdir(), 'notes-markdown-'));
  app = await createApp({ pool, dataDir: directory, baseURL, authSecret: randomUUID() + randomUUID(), allowSignUp: true, registerRoutes: async (instance, services) => {
    await registerAgentRoutes(instance, services, async () => workerMode ? new SyntheticMarkdownWorkerModel({}) : new SyntheticMarkdownModel({}));
    await registerStaticWeb(instance, resolve('apps/web/dist'));
  } }); await app.listen({ port: 4364, host: '127.0.0.1' });
});
test.beforeEach(() => { calls = 0; workerMode = false; workerControl = new SyntheticStreamControl(); });
test.afterEach(async () => { release?.(); workerControl.releaseAll(); await expect.poll(() => active + workerControl.active).toBe(0); });
test.afterAll(async () => { release?.(); await app?.close(); await pool.end(); await admin.query(`DROP DATABASE IF EXISTS ${database}`); await admin.end(); if (directory) await rm(directory, { recursive: true, force: true }); });

test('renders safe Master draft and authoritative assistant Markdown while keeping user text literal and phone tables contained', async ({ page }, testInfo) => {
  const errors: string[] = [], outside: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (!request.url().startsWith(baseURL)) outside.push(request.url()); });
  await page.goto(baseURL); await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
  await page.getByLabel('称呼').fill('Markdown 验收'); await page.getByLabel('邮箱').fill(`markdown-${randomUUID()}@example.test`); await page.getByLabel('密码', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: '创建空间' }).click(); await expect(page.getByRole('button', { name: '新对话', exact: true })).toBeVisible();
  const instruction = '# 用户原文 **不应渲染**';
  await page.getByRole('textbox', { name: '发送给 AI 助手', exact: true }).fill(instruction); await page.getByRole('button', { name: '发送消息', exact: true }).click();
  const user = page.getByLabel('你的消息', { exact: true });
  await expect(user.getByText(instruction, { exact: true })).toBeVisible();await expect(user.locator('.message-text h1,.message-text strong')).toHaveCount(0);
  const draft = page.getByLabel('助手流式输出', { exact: true });
  await expect(draft.getByRole('heading', { name: '合成验收标题' })).toBeVisible(); await expect(draft).toContainText('尚未提交');
  await expect(draft.locator('strong')).toHaveText('重点'); await expect(draft.locator('li')).toHaveCount(2); await expect(draft.locator('pre code')).toContainText('const example');
  await expect(page.getByRole('button', { name: '保存为新笔记', exact: true })).toHaveCount(0);
  const list = await page.request.get(`${baseURL}/api/conversations`).then(response => response.json());
  const read = async (): Promise<ConversationDetail> => page.request.get(`${baseURL}/api/conversations/${list.items[0].id}`).then(response => response.json());
  expect((await read()).messages.find(message => message.role === 'assistant')).toMatchObject({ status: 'running', content: '' });
  await expect(draft.locator('a')).toHaveCount(1);const link = draft.getByRole('link', { name: '安全文档' });
  await expect(link).toHaveAttribute('href', 'https://example.test/docs');await expect(link).toHaveAttribute('rel', 'noopener noreferrer');await expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  await expect(draft.locator('img,iframe,script')).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  const table = draft.getByRole('region', { name: 'Markdown 表格' });await expect(table).toBeVisible();
  expect(await table.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await table.evaluate(element => { element.scrollLeft = element.scrollWidth; });expect(await table.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
  await page.screenshot({ path: testInfo.outputPath('markdown-safe-phone.png'), fullPage: true });
  release?.();await expect.poll(async () => (await read()).messages.find(message => message.role === 'assistant')?.status).toBe('completed');
  await expect(draft).toHaveCount(0);const reply = page.getByLabel('助手回复', { exact: true });
  await expect(reply.getByRole('heading', { name: '合成验收标题' })).toBeVisible();await expect(reply.getByRole('button', { name: '保存为新笔记', exact: true })).toBeVisible();
  expect((await read()).messages.find(message => message.role === 'assistant')?.content).toBe(markdown);
  await page.reload();await expect(page.getByLabel('助手回复', { exact: true }).getByRole('heading', { name: '合成验收标题' })).toBeVisible();
  expect(calls).toBe(1);expect(errors).toEqual([]);expect(outside).toEqual([]);expect(await page.evaluate(() => 'markdownAttack' in window)).toBe(false);
});

test('Worker partial and completed summary render Markdown with a short expandable task heading', async ({ page }, testInfo) => {
  workerMode = true;
  const outside: string[] = [];page.on('request', request => { if (!request.url().startsWith(baseURL)) outside.push(request.url()); });
  await page.goto(baseURL);await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
  await page.getByLabel('称呼').fill('Worker 验收');await page.getByLabel('邮箱').fill(`worker-${randomUUID()}@example.test`);await page.getByLabel('密码', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: '创建空间' }).click();await expect(page.getByRole('button', { name: '新对话', exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: '发送给 AI 助手', exact: true }).fill('请委派核对合成资料');await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByLabel('助手流式输出', { exact: true })).toContainText('主助手准备核对');workerControl.release('master');
  const card = page.getByLabel('Worker 子任务 1', { exact: true });const partial = card.getByLabel('Worker 流式输出', { exact: true });
  await expect(partial.getByRole('heading', { name: 'Worker 核对标题' })).toBeVisible();await expect(partial).toContainText('尚未提交');
  await expect(card.locator('.worker-task')).toHaveText('《合成长资料》');expect(await card.locator('.worker-task').evaluate(element => Array.from(element.textContent ?? '').length)).toBeLessThanOrEqual(36);
  await expect(card.getByText(workerTask.slice(0, 200), { exact: true })).not.toBeVisible();await card.getByText('任务说明（摘要）', { exact: true }).click();await expect(card.getByText(workerTask.slice(0, 200), { exact: true })).toBeVisible();
  await expect(partial.locator('a')).toHaveCount(1);await expect(partial.locator('img,iframe,script')).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });const table = partial.getByRole('region', { name: 'Markdown 表格' });await table.scrollIntoViewIfNeeded();
  expect(await table.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('worker-markdown-partial-phone.png'), fullPage: true });
  workerControl.release('worker');await expect(card.locator('.worker-state')).toHaveText('已完成');
  await card.locator(':scope > details > summary').click();await expect(card.locator('.worker-summary').getByRole('heading', { name: 'Worker 核对标题' })).toBeVisible();await expect(partial).toHaveCount(0);
  await expect(card.locator('.worker-summary a')).toHaveCount(1);await expect(card.locator('img,iframe,script')).toHaveCount(0);await expect(page.getByRole('button', { name: '保存为新笔记', exact: true })).toHaveCount(0);
  workerControl.release('final');await expect(page.getByLabel('助手回复', { exact: true }).getByRole('button', { name: '保存为新笔记', exact: true })).toBeVisible();
  await page.reload();const persisted = page.getByLabel('Worker 子任务 1', { exact: true });await persisted.locator(':scope > details > summary').click();
  await expect(persisted.locator('.worker-summary').getByRole('heading', { name: 'Worker 核对标题' })).toBeVisible();expect(workerControl.calls).toBe(3);expect(outside).toEqual([]);
});
