import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { test, expect, type Page } from '@playwright/test';
import { createApp } from '../../apps/api/src/app.ts';
import { registerAgentRoutes } from '../../apps/api/src/agent-routes.ts';
import { registerStaticWeb } from '../../apps/api/src/static-web.ts';
import { textToDocument, type ConversationDetail } from '../../packages/core/src/index.ts';
import { SyntheticStreamControl, SyntheticStreamingWorkerModel } from '../fixtures/streaming-worker-model.ts';

const database = `stream_chat_${randomUUID().replaceAll('-', '')}`;
const databaseUrl = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: databaseUrl.toString() }); databaseUrl.pathname = `/${database}`;
const pool = new Pool({ connectionString: databaseUrl.toString() }); const baseURL = 'http://127.0.0.1:4363';
let app: Awaited<ReturnType<typeof createApp>>, directory: string, control: SyntheticStreamControl;
test.beforeAll(async () => {
  await admin.query(`CREATE DATABASE ${database}`); directory = await mkdtemp(join(tmpdir(), 'notes-streaming-chat-'));
  app = await createApp({ pool, dataDir: directory, baseURL, authSecret: randomUUID() + randomUUID(), allowSignUp: true, registerRoutes: async (instance, services) => {
    await registerAgentRoutes(instance, services, async () => new SyntheticStreamingWorkerModel(control));
    await registerStaticWeb(instance, resolve('apps/web/dist'));
  } }); await app.listen({ port: 4363, host: '127.0.0.1' });
});
test.beforeEach(() => { control = new SyntheticStreamControl(); });
test.afterEach(async () => { control.releaseAll(); await expect.poll(() => control.active).toBe(0); });
test.afterAll(async () => { control?.releaseAll(); await app?.close(); await pool.end(); await admin.query(`DROP DATABASE IF EXISTS ${database}`); await admin.end(); if (directory) await rm(directory, { recursive: true, force: true }); });
async function register(page: Page) {
  await page.goto(baseURL); await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
  await page.getByLabel('称呼').fill('流式验收'); await page.getByLabel('邮箱').fill(`stream-${randomUUID()}@example.test`); await page.getByLabel('密码', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: '创建空间' }).click(); await expect(page.getByRole('button', { name: '新对话', exact: true })).toBeVisible();
}
async function send(page: Page, instruction = '核对合成行程后汇总，只回答，不修改资料') { await page.getByRole('textbox', { name: '发送给 AI 助手', exact: true }).fill(instruction); await page.getByRole('button', { name: '发送消息', exact: true }).click(); }
async function detail(page: Page): Promise<ConversationDetail> { const list = await page.request.get(`${baseURL}/api/conversations`).then(response => response.json()); return page.request.get(`${baseURL}/api/conversations/${list.items[0].id}`).then(response => response.json()); }
const master = (page: Page) => page.getByLabel('助手流式输出', { exact: true });
const worker = (page: Page) => page.getByLabel('Worker 流式输出', { exact: true });
const tools = (page: Page) => page.getByLabel('工具调用过程', { exact: true });
const log = (page: Page) => page.getByRole('log', { name: '对话消息' });
const cards = (page: Page) => log(page).getByRole('region', { name: 'Worker 子任务', exact: true });

// All holds are inside the model generator, not artificial typing timers in the UI.
test('first real Master and Worker chunks appear before final commit, refresh replays without execution, and phone layout fits', async ({ page }, testInfo) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message)); await register(page);
  await expect(page.getByRole('checkbox', { name: '流式回显', exact: true })).toBeChecked(); await send(page);
  await expect(master(page)).toContainText('主助手首段：准备核对'); expect(control.calls).toBe(1);
  expect((await detail(page)).messages.find(message => message.role === 'assistant')).toMatchObject({ status: 'running', content: '' });
  await page.screenshot({ path: testInfo.outputPath('streaming-master-partial-desktop.png'), fullPage: true });
  control.release('master'); await expect(worker(page)).toContainText('Worker 首段：正在核对');
  await expect(cards(page)).toContainText('正在执行'); await expect(tools(page)).toContainText('委派子任务'); expect(control.calls).toBe(2);
  expect((await detail(page)).messages.find(message => message.role === 'assistant')?.content).toBe('');
  await page.reload(); await expect(worker(page)).toContainText('Worker 首段：正在核对'); expect(control.calls).toBe(2);
  await page.setViewportSize({ width: 390, height: 844 }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await worker(page).scrollIntoViewIfNeeded(); await expect(worker(page)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('streaming-worker-partial-phone.png'), fullPage: true });
  control.release('worker'); await expect(cards(page)).toContainText('已完成'); await expect(master(page)).toContainText('主助手最终首段：已汇总');
  expect((await detail(page)).messages.find(message => message.role === 'assistant')?.content).toBe('');
  control.release('final'); await expect(log(page)).toContainText('主助手最终首段：已汇总，资料未被修改。');
  await expect.poll(async () => (await detail(page)).messages.find(message => message.role === 'assistant')?.status).toBe('completed');
  expect(control.calls).toBe(3); expect(control.streamingCalls).toBe(3);
  await page.reload(); await expect(log(page)).toContainText('主助手最终首段：已汇总，资料未被修改。'); expect(control.calls).toBe(3);
  await expect(log(page)).not.toContainText('PRIVATE_REASONING_NEVER_RENDER'); expect(errors).toEqual([]);
});

// HTTP negotiation controls UI streaming; the API still records runtime events for safe replay.
test('unchecking streaming uses the original JSON result without streamed UI observation', async ({ page }) => {
  await register(page); await page.getByRole('checkbox', { name: '流式回显', exact: true }).uncheck();
  control.releaseAll(); const headers: string[] = [];
  page.on('request', request => { if (request.method() === 'POST' && /\/api\/conversations(?:\?|$)/.test(request.url())) headers.push(request.headers().accept ?? ''); });
  await send(page); await expect(log(page)).toContainText('主助手最终首段：已汇总，资料未被修改。');
  expect(control.calls).toBe(3); expect(control.streamingCalls).toBe(3); expect(headers).toHaveLength(1); expect(headers[0]).not.toContain('text/event-stream');
  await expect(master(page)).toHaveCount(0); await expect(worker(page)).toHaveCount(0);
});

test('a JSON response to an SSE request is displayed without replaying model calls', async ({ page }) => {
  await register(page); control.releaseAll(); let creates = 0;
  await page.route('**/api/conversations?**', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    creates++; const response = await route.fetch({ headers: { ...route.request().headers(), accept: 'application/json' } });
    await route.fulfill({ response });
  });
  await send(page); await expect(log(page)).toContainText('主助手最终首段：已汇总，资料未被修改。');
  expect(creates).toBe(1); expect(control.calls).toBe(3); expect(control.streamingCalls).toBe(3);
  expect((await detail(page)).messages.filter(message => message.role === 'assistant')).toHaveLength(1);
});

test('SSE negotiation failure falls back to one JSON execution', async ({ page }) => {
  await register(page); control.releaseAll(); let creates = 0;
  await page.route('**/api/conversations?**', async route => {
    if (route.request().method() !== 'POST') return route.continue(); creates++;
    if (route.request().headers().accept?.includes('text/event-stream')) return route.fulfill({ status: 406, json: { error: 'Synthetic stream unavailable' } });
    await route.continue();
  });
  await send(page); await expect(log(page)).toContainText('主助手最终首段：已汇总，资料未被修改。');
  expect(creates).toBe(2); expect(control.calls).toBe(3); expect(control.streamingCalls).toBe(3);
  expect((await detail(page)).messages.filter(message => message.role === 'assistant')).toHaveLength(1);
});

test('a lost SSE transport falls back to polling without resubmitting accepted work', async ({ page }) => {
  await register(page); control.release('master'); let creates = 0; let backend: Promise<unknown> | undefined;
  await page.route('**/requests/*/stream**', route => route.abort('failed'));
  await page.route('**/api/conversations?**', async route => {
    if (route.request().method() !== 'POST') return route.continue(); creates++;
    backend = page.request.post(route.request().url(), { data: route.request().postDataJSON(), headers: { accept: 'application/json' } }).catch(() => null);
    await route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: '' });
  });
  await send(page); await expect(cards(page)).toContainText('正在执行');
  await expect(log(page)).toContainText('流式连接不可用'); expect(control.calls).toBe(2); expect(creates).toBe(1);
  control.release('worker'); control.release('final'); await backend;
  await expect(log(page)).toContainText('主助手最终首段：已汇总，资料未被修改。');
  expect(control.calls).toBe(3); expect(creates).toBe(1);
});

test('cancelling during real Worker partial output settles the generator and cannot revive the turn', async ({ page }) => {
  await register(page); control.release('master'); await send(page);
  await expect(worker(page)).toContainText('Worker 首段：正在核对');
  await page.getByRole('button', { name: '取消整个任务', exact: true }).click();
  await expect(cards(page)).toContainText('已取消'); await expect.poll(() => control.active).toBe(0);
  control.releaseAll(); await page.reload(); await expect(cards(page)).toContainText('已取消');
  const cancelled = (await detail(page)).messages.find(message => message.role === 'assistant')!;
  // ConversationMessage keeps its historical failed envelope; durable run and Worker retain cancellation.
  expect(cancelled).toMatchObject({ status: 'failed', error: expect.stringContaining('任务已取消') });
  expect((await pool.query('SELECT status FROM agent_runs WHERE request_id=$1', [cancelled.requestId])).rows).toEqual([{ status: 'cancelled' }]);
  expect(control.calls).toBe(2);
});

test('streamed approval survives refresh and resumes once with the final reply and actual write receipt', async ({ page }) => {
  await register(page); control.scenario = 'approval';
  control.note = await page.request.post(`${baseURL}/api/notes`, { data: { title: '审批合成笔记', document: textToDocument('批准前必须保留') } }).then(response => response.json());
  await page.getByRole('button', { name: '资料与方法', exact: true }).click();
  await page.getByRole('checkbox', { name: '允许本轮整理资料（创建、改名、移动、回收）', exact: true }).check();
  control.release('master'); await send(page, '将指定的审批合成笔记移入回收站，执行前请我确认'); await expect(page.getByRole('button', { name: '批准并继续', exact: true })).toBeVisible();
  expect((await page.request.get(`${baseURL}/api/notes/${control.note!.id}`)).status()).toBe(200);
  await page.reload(); await expect(page.getByRole('button', { name: '批准并继续', exact: true })).toBeVisible(); expect(control.calls).toBe(1);
  await page.getByRole('button', { name: '批准并继续', exact: true }).click(); await expect(master(page)).toContainText('主助手最终首段：已汇总');
  expect((await detail(page)).messages.find(message => message.role === 'assistant')?.status).toBe('running');
  control.release('final'); await expect(log(page)).toContainText('主助手最终首段：已汇总，指定笔记的实际操作以回执为准。');
  expect((await page.request.get(`${baseURL}/api/notes/${control.note!.id}`)).status()).toBe(404); expect(control.calls).toBe(2); expect(control.streamingCalls).toBe(2);
  await page.reload(); expect(control.calls).toBe(2);
});

test('streamed clarification survives refresh and resumes the same turn without extra model calls', async ({ page }) => {
  await register(page); control.scenario = 'clarification'; control.release('master'); await send(page);
  await expect(page.getByLabel('补充信息', { exact: true })).toBeVisible(); await page.reload();
  await expect(page.getByText('选择哪一份行程？', { exact: true })).toBeVisible(); expect(control.calls).toBe(1);
  await page.getByLabel('补充信息', { exact: true }).fill('第一份');
  await page.getByRole('button', { name: '补充并继续', exact: true }).click(); await expect(master(page)).toContainText('主助手最终首段：已汇总');
  control.release('final'); await expect(log(page)).toContainText('主助手最终首段：已汇总，资料未被修改。');
  expect(control.calls).toBe(2); expect(control.streamingCalls).toBe(2); expect((await detail(page)).messages.filter(message => message.role === 'assistant')).toHaveLength(1);
});

test('a transient SSE notice preserves the durable cursor when streaming is re-enabled',async({page})=>{
  await register(page);control.release('master');await send(page);
  await expect(worker(page)).toContainText('Worker 首段：正在核对');expect(control.calls).toBe(2);
  const after:number[]=[];let injected=false;
  await page.route('**/requests/*/stream**',async route=>{
    const url=new URL(route.request().url());const cursor=Number(url.searchParams.get('after')??0);after.push(cursor);
    if(injected)return route.continue();injected=true;
    const requestId=url.pathname.split('/').at(-2)!;
    const notice={requestId,id:cursor+1,event:{kind:'stream_notice',code:'STREAM_UNAVAILABLE'}};
    await route.fulfill({status:200,headers:{'Content-Type':'text/event-stream'},body:`event: agent\nid: ${notice.id}\ndata: ${JSON.stringify(notice)}\n\n`});
  });
  await page.reload();await expect(log(page)).toContainText('流式连接不可用');expect(after).toEqual([0]);
  await page.getByRole('checkbox',{name:'流式回显',exact:true}).uncheck();
  await page.getByRole('checkbox',{name:'流式回显',exact:true}).check();
  await expect(worker(page)).toContainText('Worker 首段：正在核对');expect(after.slice(0,2)).toEqual([0,0]);expect(control.calls).toBe(2);
  control.release('worker');control.release('final');
  await expect.poll(async()=>(await detail(page)).messages.find(message=>message.role==='assistant')?.status).toBe('completed');
  expect(control.calls).toBe(3);await page.reload();expect(control.calls).toBe(3);
});
