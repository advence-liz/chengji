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
import type { BackgroundTaskPage } from '../../packages/core/src/tasks.ts';

const database = `background_ui_${randomUUID().replaceAll('-', '')}`;
const databaseUrl = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: databaseUrl.toString() });
databaseUrl.pathname = `/${database}`;
const pool = new Pool({ connectionString: databaseUrl.toString() });
const baseURL = 'http://127.0.0.1:4359';
let app: Awaited<ReturnType<typeof createApp>>;
let directory: string;
let holdNext = false;
let release: (() => void) | undefined;
let calls = 0;
let producePlan = false;
let produceWorkers = false;

test.beforeAll(async () => {
  await admin.query(`CREATE DATABASE ${database}`);
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-background-ui-'));
  app = await createApp({ pool, dataDir: directory, baseURL, authSecret: randomUUID() + randomUUID(), allowSignUp: true, registerRoutes: async (instance, services) => {
    await registerAgentRoutes(instance, services, async () => {
      calls++;
      if (holdNext) { holdNext = false; await new Promise<void>(resolve => { release = resolve; }); }
      if (produceWorkers) return fakeModel()
        .respond(new AIMessage({content:'',tool_calls:[{id:randomUUID(),name:'delegate_task',args:{task:'核对独立资料线索',context:'仅研究合成测试上下文，不修改资料'}}]}))
        .respond(new AIMessage('Worker 私有研究摘要：合成线索已核对，没有保存任何资料。'))
        .respond(new AIMessage('Master 汇总结论：Worker 提供研究参考；本轮没有资料写入。'));
      if (producePlan) {
        const plan = {id:'review',title:'核对计划',steps:[{id:'source',title:'核对资料来源',status:'in_progress'}]};
        const step = {...plan,steps:[{...plan.steps[0],status:'completed'}]};
        const call=(args:Record<string,unknown>)=>new AIMessage({content:'',tool_calls:[{id:randomUUID(),name:'update_task_plan',args}]});
        return fakeModel().respond(call(plan)).respond(call(step)).respond(new AIMessage('计划步骤已报告；完整结果在任务会话。'));
      }
      return fakeModel().respond(new AIMessage('后台处理结果已保存：比较了资料，保留了原文。'));
    });
    await registerStaticWeb(instance, resolve('apps/web/dist'));
  } });
  await app.listen({ port: 4359, host: '127.0.0.1' });
});
test.afterEach(() => { release?.(); release = undefined; holdNext = false; producePlan = false; produceWorkers = false; });
test.afterAll(async () => {
  release?.(); await app?.close(); await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${database}`); await admin.end();
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function register(page: Page) {
  await page.goto(baseURL);
  await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
  await page.getByLabel('称呼').fill('后台任务验收');
  await page.getByLabel('邮箱').fill(`task-${randomUUID()}@example.test`);
  await page.getByLabel('密码', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: '创建空间' }).click();
  await expect(page.getByRole('button', { name: '后台任务', exact: true })).toBeVisible();
}
async function queue(page: Page, content: string) {
  const checkbox = page.getByRole('checkbox', { name: /后台执行/ });
  await checkbox.check();
  await page.getByRole('textbox', { name: '发送给 AI 助手', exact: true }).fill(content);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByRole('region', { name: '后台任务列表', exact: true })).toBeVisible();
}
async function tasks(page: Page) { return page.request.get(`${baseURL}/api/tasks`).then(response => response.json()) as Promise<BackgroundTaskPage>; }
const card = (page: Page, content: string) => page.getByRole('article', { name: `后台任务 ${content}`, exact: true });

test('executes Master to Worker to Master through the real graph and preserves private results on reopening',async({page},testInfo)=>{
  const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  await register(page);produceWorkers=true;
  await queue(page,'委派独立研究后汇总');
  await expect.poll(async()=> (await tasks(page)).items[0].status).toBe('completed');
  const task=(await tasks(page)).items[0];
  expect(task.workers).toHaveLength(1);
  expect(task.workers![0]).toMatchObject({status:'completed',requestId:task.requestId,summary:'Worker 私有研究摘要：合成线索已核对，没有保存任何资料。'});
  const taskCard=card(page,'委派独立研究后汇总');
  await taskCard.getByRole('button',{name:'查看计划、步骤与追加要求',exact:true}).click();
  const workers=taskCard.getByRole('region',{name:'Worker 执行',exact:true});
  await expect(workers).toContainText('Worker 已完成');await expect(workers).toContainText('不代表资料已保存');
  await expect(workers).toContainText('Worker 私有研究摘要');
  await expect(taskCard).toContainText('已确认成功回执 0 项');
  const conversation=await page.request.get(`${baseURL}/api/conversations/${task.conversationId}`).then(response=>response.json());
  expect(conversation.messages.some((message:{role:string;content:string})=>message.role==='assistant'&&message.content.includes('Master 汇总结论'))).toBe(true);
  const diagnostics=await page.request.get(`${baseURL}/api/runtime/diagnostics?requestId=${task.requestId}`).then(response=>response.json());
  const worker=diagnostics.items.find((entry:{agentRole:string})=>entry.agentRole==='worker');
  const master=diagnostics.items.find((entry:{agentRole:string})=>entry.agentRole==='master');
  expect(worker).toMatchObject({workerId:task.workers![0].workerId,requestId:task.requestId});
  expect(worker.runId).toBeTruthy();expect(worker.runId).toBe(master.runId);
  expect(JSON.stringify(diagnostics)).not.toContain('Worker 私有研究摘要');expect(JSON.stringify(diagnostics)).not.toContain('Master 汇总结论');
  await page.reload();await page.getByRole('button',{name:'后台任务',exact:true}).click();
  await taskCard.getByRole('button',{name:'查看计划、步骤与追加要求',exact:true}).click();
  await expect(workers).toContainText('Worker 私有研究摘要');
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
  await page.screenshot({path:testInfo.outputPath('master-worker-reopened-mobile.png'),fullPage:true});
  await page.getByRole('button',{name:'运行能力管理',exact:true}).click();
  const runtime=page.getByRole('region',{name:'运行能力管理',exact:true});
  // Configuration loads asynchronously; measure the populated panel, not its loading shell.
  await expect(runtime.getByRole('heading',{name:'工具目录',exact:true})).toBeVisible();
  const geometry=await runtime.evaluate(element=>({bottom:element.getBoundingClientRect().bottom,viewport:innerHeight,scrollHeight:element.scrollHeight,clientHeight:element.clientHeight}));
  expect(geometry.bottom).toBeLessThanOrEqual(geometry.viewport);
  expect(geometry.scrollHeight).toBeGreaterThan(geometry.clientHeight);
  await runtime.getByRole('textbox',{name:'诊断请求 ID',exact:true}).fill(task.requestId);
  await runtime.getByRole('button',{name:'查询诊断',exact:true}).click();
  await expect(runtime).toContainText(`Worker ID：${task.workers![0].workerId}`);
  await expect(runtime).toContainText(`运行 ${worker.runId}`);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
  await page.screenshot({path:testInfo.outputPath('master-worker-diagnostics-mobile.png'),fullPage:true});
  expect(errors).toEqual([]);
});

test('renders real Agent plan state separately from receipts and rebuilds it after page reopening', async ({ page }, testInfo) => {
  await register(page); producePlan = true;
  await queue(page,'分步骤核对资料');
  await expect.poll(async()=> (await tasks(page)).items[0].status).toBe('completed');
  const taskCard=card(page,'分步骤核对资料');
  await taskCard.getByRole('button',{name:'查看计划、步骤与追加要求',exact:true}).click();
  const plan=taskCard.getByRole('region',{name:'Agent 任务计划'});
  await expect(plan).toContainText('核对资料来源 · Agent 标记完成');
  await expect(plan).toContainText('不是操作回执');
  await expect(taskCard).toContainText('已确认成功回执 0 项');
  expect(await taskCard.locator('progress').count()).toBe(0);
  await page.reload();await page.getByRole('button',{name:'后台任务',exact:true}).click();
  await taskCard.getByRole('button',{name:'查看计划、步骤与追加要求',exact:true}).click();
  await expect(plan).toContainText('核对资料来源 · Agent 标记完成');
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
  await page.screenshot({path:testInfo.outputPath('task-plan-reopened-mobile.png'),fullPage:true});
});

test('persists original-task followups once and replays their event timeline after reload', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await register(page); holdNext = true;
  await queue(page, '先比较现有资料');
  await expect.poll(async () => (await tasks(page)).items[0]).toMatchObject({ status: 'running', error: null });
  const first = (await tasks(page)).items[0];
  const firstCard=card(page,'先比较现有资料');
  await firstCard.getByRole('button',{name:'查看计划、步骤与追加要求',exact:true}).click();
  await firstCard.getByRole('textbox',{name:'向原任务追加要求'}).fill('追加要求：单独列出冲突');
  const posted = page.waitForResponse(response => new URL(response.url()).pathname === `/api/tasks/${first.id}/followups` && response.request().method() === 'POST');
  await firstCard.getByRole('button',{name:'追加到原任务',exact:true}).click();
  expect((await posted).status()).toBe(202);
  await expect(firstCard).toContainText('追加要求：单独列出冲突');
  const acceptedResponse=await page.request.get(`${baseURL}/api/tasks/${first.id}/followups`);
  expect(acceptedResponse.ok()).toBe(true);
  const accepted= (await acceptedResponse.json()).items[0];
  expect(accepted.status).toBe('queued');
  expect((await tasks(page)).items).toHaveLength(1);
  const duplicate=await page.request.post(`${baseURL}/api/tasks/${first.id}/followups`,{data:{id:accepted.id,content:accepted.content}});
  expect(duplicate.status()).toBe(202);
  const before=await page.request.get(`${baseURL}/api/conversations/${first.conversationId}`).then(response=>response.json());
  expect(before.messages.some((message:{content:string})=>message.content===accepted.content)).toBe(false);
  release?.();release=undefined;
  await expect.poll(async()=> (await page.request.get(`${baseURL}/api/tasks/${first.id}/followups`).then(response=>response.json())).items[0].status).toBe('completed');
  await expect.poll(async()=> (await tasks(page)).items[0].status).toBe('completed');
  expect((await tasks(page)).items).toHaveLength(1);
  expect((await tasks(page)).items[0]).toMatchObject({id:first.id,requestId:first.requestId,input:first.input});
  const after=await page.request.get(`${baseURL}/api/conversations/${first.conversationId}`).then(response=>response.json());
  expect(after.messages.filter((message:{role:string;requestId:string})=>message.role==='user'&&message.requestId===accepted.id)).toHaveLength(1);
  const timeline=await page.request.get(`${baseURL}/api/tasks/${first.id}/events`).then(response=>response.json());
  expect(timeline.items.some((event:{kind:string})=>event.kind==='followup')).toBe(true);
  expect(timeline.items.some((event:{kind:string;text:string})=>event.kind==='status'&&event.text==='completed')).toBe(true);
  const empty=await page.request.get(`${baseURL}/api/tasks/${first.id}/events?after=${timeline.items.at(-1).id}`).then(response=>response.json());
  expect(empty.items).toEqual([]);
  await page.reload();await page.getByRole('button',{name:'后台任务',exact:true}).click();
  await firstCard.getByRole('button',{name:'查看计划、步骤与追加要求',exact:true}).click();
  await expect(firstCard.getByRole('list',{name:'任务事件时间线'})).toContainText('已受理追加要求');
  await expect(firstCard).toContainText('已处理');
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
  expect(errors).toEqual([]);
});

test('cancels queued work durably, retries the same identity and distinguishes cancellation requested from stopped', async ({ page }) => {
  await register(page); holdNext = true; const initialCalls = calls;
  await queue(page, '保持首个任务运行');
  await expect.poll(async () => (await tasks(page)).items[0]).toMatchObject({ status: 'running', error: null });
  await page.getByRole('button', { name: '新对话', exact: true }).click();
  await queue(page, '等待执行的第二个任务');
  const second = card(page, '等待执行的第二个任务');
  await expect(second).toContainText('已排队，尚未处理');
  const queued = (await tasks(page)).items.find(task => task.input.content === '等待执行的第二个任务')!;
  await second.getByRole('button', { name: '取消任务', exact: true }).click();
  await expect(second).toContainText('已取消');
  expect(calls - initialCalls).toBe(1);
  await second.getByRole('button', { name: '核查回执后重试', exact: true }).click();
  await expect(second).toContainText('已查到 0 项已提交操作回执');
  expect((await tasks(page)).items.find(task=>task.id===queued.id)?.status).toBe('cancelled');
  expect(calls-initialCalls).toBe(1);
  await second.getByRole('button',{name:'已核对结果，确认重试',exact:true}).click();
  await expect(second).toContainText('已排队，尚未处理');
  const retried = (await tasks(page)).items.find(task => task.id === queued.id)!;
  expect(retried).toMatchObject({ id: queued.id, requestId: queued.requestId, attempt: 2, input: queued.input });
  await second.getByRole('button', { name: '取消任务', exact: true }).click();
  await expect(second).toContainText('已取消');
  const first = card(page, '保持首个任务运行');
  await first.getByRole('button', { name: '取消任务', exact: true }).click();
  await expect(first.getByRole('status')).toHaveText('已请求取消，等待执行停止');
  release?.(); release = undefined;
  await expect.poll(async () => (await tasks(page)).items.find(task => task.input.content === '保持首个任务运行')?.status).toBe('cancelled');
  await expect(first).toContainText('已取消');
  await page.reload();
  await page.getByRole('button', { name: '后台任务', exact: true }).click();
  await expect(card(page, '等待执行的第二个任务')).toContainText('已取消');
  expect(calls - initialCalls).toBe(1);
});
