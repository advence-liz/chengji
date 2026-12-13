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
import type { ConversationDetail, PersonalMemory } from '../../packages/core/src/index.ts';

const database = `memory_browser_${randomUUID().replaceAll('-', '')}`;
const databaseUrl = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: databaseUrl.toString() });
databaseUrl.pathname = `/${database}`;
const pool = new Pool({ connectionString: databaseUrl.toString() });
const baseURL = 'http://127.0.0.1:4325';
let app: Awaited<ReturnType<typeof createApp>>;
let directory: string;
let suggestion = false;
let forget = false;
let recall = false;

test.beforeAll(async () => {
  await admin.query(`CREATE DATABASE ${database}`);
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-memory-web-'));
  app = await createApp({ pool, dataDir: directory, baseURL, authSecret: randomUUID() + randomUUID(), allowSignUp: true, registerRoutes: async (instance, services) => {
    await registerAgentRoutes(instance, services, async () => forget
      ? fakeModel().respondWithTools([{ name: 'suggest_personal_memory', args: { action: 'delete', key: '旅行偏好', value: '优先公园', reason: '用户明确要求忘记' } }]).respond(new AIMessage('请确认删除这条长期记忆。'))
      : recall
      ? fakeModel().respondWithTools([{ name: 'search_personal_memories', args: { query: '旅行偏好' } }]).respond(new AIMessage('已查询个人记忆。'))
      : suggestion
      ? fakeModel().respondWithTools([{ name: 'suggest_personal_memory', args: { key: '旅行偏好', value: '优先安排博物馆', reason: '用户明确要求记住' } }]).respond(new AIMessage('这个偏好需要你确认后才会记住。'))
      : fakeModel().respondWithTools([{ name: 'update_working_state', args: { conditions: { destination: '京都', budget: '8000元' }, progress: '等待确认出发日期' } }]).respond(new AIMessage('京都预算8000元，先确认日期。')));
    await registerStaticWeb(instance, resolve('apps/web/dist'));
  } });
  await app.listen({ port: 4325, host: '127.0.0.1' });
});
test.afterAll(async () => {
  await app?.close();
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${database}`);
  await admin.end();
  if (directory) await rm(directory, { recursive: true, force: true });
});
test.beforeEach(() => { suggestion = false; forget = false; recall = false; });

async function register(page: Page) {
  await page.goto(baseURL);
  await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
  await page.getByLabel('称呼').fill('三层记忆验收');
  await page.getByLabel('邮箱').fill(`memory-${randomUUID()}@example.test`);
  await page.getByLabel('密码', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: '创建空间' }).click();
  await expect(page.getByRole('button', { name: 'AI 助手', exact: true })).toBeVisible();
}
async function send(page: Page, text: string) {
  await page.getByRole('textbox', { name: '发送给 AI 助手' }).fill(text);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
}
const manager = (page: Page) => page.getByRole('region', { name: '个人记忆管理' });

test('personal memory has an explicit entry, editable persistence and confirmed deletion', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await register(page);
  await page.getByRole('button', { name: '个人记忆', exact: true }).click();
  await expect(manager(page)).toContainText('只有你确认的信息才会跨对话使用');
  await page.getByLabel('记忆名称', { exact: true }).fill('常用出发地');
  await page.getByLabel('记忆内容', { exact: true }).fill('上海');
  await page.getByRole('button', { name: '添加记忆', exact: true }).click();
  await expect(manager(page).getByText('上海', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: '个人记忆', exact: true }).click();
  await expect(manager(page).getByText('上海', { exact: true })).toBeVisible();
  await manager(page).getByRole('button', { name: '编辑常用出发地', exact: true }).click();
  await page.getByLabel('记忆内容', { exact: true }).fill('杭州');
  await page.getByRole('button', { name: '保存记忆', exact: true }).click();
  await expect(manager(page).getByText('杭州', { exact: true })).toBeVisible();
  await manager(page).getByRole('button', { name: '删除常用出发地', exact: true }).click();
  await expect(manager(page)).toContainText('删除后，新对话不会再读取这条记忆');
  await page.getByRole('button', { name: '取消删除', exact: true }).click();
  await expect(manager(page).getByText('杭州', { exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('memory-desktop.png'), fullPage: true });
  await manager(page).getByRole('button', { name: '删除常用出发地', exact: true }).click();
  await page.getByRole('button', { name: '确认删除记忆', exact: true }).click();
  await expect(manager(page)).toContainText('还没有个人记忆');
  await page.reload();
  await page.getByRole('button', { name: '个人记忆', exact: true }).click();
  await expect(manager(page)).toContainText('还没有个人记忆');
  expect(await page.request.get(`${baseURL}/api/memories`).then(response => response.json())).toEqual([]);
  expect(errors).toEqual([]);
});

test('memory conflicts preserve edits until refresh and do not overwrite another revision', async ({ page }) => {
  await register(page);
  const created = await page.request.post(`${baseURL}/api/memories`, { data: { key: '饮食偏好', value: '清淡' } });
  expect(created.status()).toBe(201);
  const memory = await created.json() as PersonalMemory;
  await page.getByRole('button', { name: '个人记忆', exact: true }).click();
  await manager(page).getByRole('button', { name: '编辑饮食偏好', exact: true }).click();
  await page.getByLabel('记忆内容', { exact: true }).fill('不吃辣');
  expect((await page.request.patch(`${baseURL}/api/memories/${memory.id}`, { data: { key: memory.key, value: '素食', baseRevision: 1 } })).status()).toBe(200);
  await page.getByRole('button', { name: '保存记忆', exact: true }).click();
  await expect(manager(page).getByRole('alert')).toContainText('新版本');
  await expect(page.getByLabel('记忆内容', { exact: true })).toHaveValue('不吃辣');
  await manager(page).getByRole('button', { name: '刷新记忆列表', exact: true }).click();
  await expect(manager(page).getByText('素食', { exact: true })).toBeVisible();
  await expect(page.getByLabel('记忆内容', { exact: true })).toHaveValue('不吃辣');
});

test('assistant memory suggestions await explicit confirmation and cannot double-save', async ({ page }) => {
  suggestion = true;
  await register(page);
  await send(page, '请长期记住我旅行喜欢博物馆');
  await expect(page.getByRole('region', { name: '待确认个人记忆' })).toContainText('优先安排博物馆');
  expect(await page.request.get(`${baseURL}/api/memories`).then(response => response.json())).toEqual([]);
  let release: (() => void) | undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let creates = 0;
  await page.route('**/api/memories', async route => {
    if (route.request().method() === 'POST') { creates++; await gate; }
    await route.continue();
  });
  try {
    const confirm = page.getByRole('button', { name: '确认记住', exact: true });
    await confirm.click();
    await expect(confirm).toBeDisabled();
    release?.();
    await expect(page.getByRole('region', { name: '待确认个人记忆' })).toContainText('已保存到个人记忆');
    expect(creates).toBe(1);
    const memories = await page.request.get(`${baseURL}/api/memories`).then(response => response.json()) as PersonalMemory[];
    expect(memories).toHaveLength(1);
    expect(memories[0]).toMatchObject({ key: '旅行偏好', value: '优先安排博物馆' });
  } finally { release?.(); }
});

test('a conversational correction shows both values and updates the same memory only on confirmation', async ({ page }) => {
  suggestion=true;await page.setViewportSize({width:390,height:844});await register(page);
  const created=await page.request.post(`${baseURL}/api/memories`,{data:{key:'旅行偏好',value:'优先公园'}});expect(created.status()).toBe(201);const original=await created.json() as PersonalMemory;
  let patches=0,posts=0;let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.route('**/api/memories',async route=>{if(route.request().method()==='POST')posts++;await route.continue();});
  await page.route('**/api/memories/*',async route=>{if(route.request().method()==='PATCH'){patches++;expect(route.request().postDataJSON()).toMatchObject({key:original.key,value:'优先安排博物馆',baseRevision:1});await gate;}await route.continue();});
  await send(page,'把长期旅行偏好更正为优先安排博物馆');const card=page.getByRole('region',{name:'待确认个人记忆'});
  await expect(card).toContainText('当前已确认');await expect(card).toContainText('优先公园');await expect(card).toContainText('建议改为');
  expect(await page.request.get(`${baseURL}/api/memories`).then(response=>response.json())).toEqual([original]);expect(patches).toBe(0);expect(posts).toBe(0);
  await card.getByRole('button',{name:'确认更正记忆',exact:true}).scrollIntoViewIfNeeded();await expect(card.getByText('当前已确认',{exact:true})).toBeInViewport({ratio:1});await expect(card.getByText('建议改为',{exact:true})).toBeInViewport({ratio:1});
  await page.screenshot({path:test.info().outputPath('memory-correction-phone.png'),fullPage:true});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  try{const confirm=card.getByRole('button',{name:'确认更正记忆',exact:true});await confirm.click();await expect(confirm).toBeDisabled();release();await expect(card).toContainText('已保存到个人记忆');
    const saved=await page.request.get(`${baseURL}/api/memories`).then(response=>response.json()) as PersonalMemory[];expect(saved).toHaveLength(1);expect(saved[0]).toMatchObject({id:original.id,key:original.key,value:'优先安排博物馆',revision:2});expect(patches).toBe(1);expect(posts).toBe(0);
    await page.reload();await expect(page.getByRole('region',{name:'待确认个人记忆'})).toContainText('已保存到个人记忆');expect(patches).toBe(1);
  }finally{release();}
});

test('a stale correction preserves the suggestion and requires a fresh review before another confirmation',async({page})=>{
  suggestion=true;await register(page);const original=await page.request.post(`${baseURL}/api/memories`,{data:{key:'旅行偏好',value:'优先公园'}}).then(response=>response.json()) as PersonalMemory;
  await send(page,'更正长期旅行偏好');const card=page.getByRole('region',{name:'待确认个人记忆'});await expect(card).toContainText('优先公园');
  expect((await page.request.patch(`${baseURL}/api/memories/${original.id}`,{data:{key:original.key,value:'优先河边散步',baseRevision:1}})).status()).toBe(200);
  let patches=0;await page.route('**/api/memories/*',async route=>{if(route.request().method()==='PATCH')patches++;await route.continue();});
  await card.getByRole('button',{name:'确认更正记忆',exact:true}).click();await expect(card.getByRole('alert')).toContainText('新版本');await expect(card).toContainText('优先安排博物馆');await expect(card.getByRole('button',{name:'确认更正记忆',exact:true})).toBeDisabled();expect(patches).toBe(1);
  expect(await page.request.get(`${baseURL}/api/memories`).then(response=>response.json())).toEqual([expect.objectContaining({id:original.id,value:'优先河边散步',revision:2})]);
  await card.getByRole('button',{name:'重新核对记忆',exact:true}).click();await expect(card).toContainText('优先河边散步');expect(patches).toBe(1);
  await card.getByRole('button',{name:'确认更正记忆',exact:true}).click();await expect(card).toContainText('已保存到个人记忆');expect(patches).toBe(2);
  expect(await page.request.get(`${baseURL}/api/memories`).then(response=>response.json())).toEqual([expect.objectContaining({id:original.id,value:'优先安排博物馆',revision:3})]);
});

test('a failed memory lookup cannot write a suggestion and can be explicitly retried',async({page})=>{
  suggestion=true;await register(page);let failed=false,writes=0;
  await page.route('**/api/memories',async route=>{if(route.request().method()==='GET'&&!failed){failed=true;await route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({message:'合成记忆读取失败'})});return;}if(route.request().method()==='POST')writes++;await route.continue();});
  await send(page,'请记住旅行偏好');const card=page.getByRole('region',{name:'待确认个人记忆'});await expect(card.getByRole('alert')).toContainText('读取失败');await expect(card.getByRole('button',{name:'确认记住',exact:true})).toBeDisabled();expect(writes).toBe(0);
  await card.getByRole('button',{name:'重新核对记忆',exact:true}).click();await expect(card.getByRole('button',{name:'确认记住',exact:true})).toBeEnabled();expect(writes).toBe(0);
  await card.getByRole('button',{name:'确认记住',exact:true}).click();await expect(card).toContainText('已保存到个人记忆');expect(writes).toBe(1);
});

test('a newly created same-key memory requires review instead of automatically changing create into update',async({page})=>{
  suggestion=true;await register(page);await send(page,'请记住旅行偏好');const card=page.getByRole('region',{name:'待确认个人记忆'});await expect(card.getByRole('button',{name:'确认记住',exact:true})).toBeEnabled();
  const original=await page.request.post(`${baseURL}/api/memories`,{data:{key:'旅行偏好',value:'优先公园'}}).then(response=>response.json()) as PersonalMemory;
  let patches=0;await page.route('**/api/memories/*',async route=>{if(route.request().method()==='PATCH')patches++;await route.continue();});
  await card.getByRole('button',{name:'确认记住',exact:true}).click();await expect(card.getByRole('alert')).toContainText('同名记忆');await expect(card.getByRole('button',{name:'确认记住',exact:true})).toBeDisabled();expect(patches).toBe(0);
  await card.getByRole('button',{name:'重新核对记忆',exact:true}).click();await expect(card).toContainText('优先公园');expect(patches).toBe(0);
  await card.getByRole('button',{name:'确认更正记忆',exact:true}).click();await expect(card).toContainText('已保存到个人记忆');expect(patches).toBe(1);
  expect(await page.request.get(`${baseURL}/api/memories`).then(response=>response.json())).toEqual([expect.objectContaining({id:original.id,value:'优先安排博物馆',revision:2})]);
});

test('a deleted memory is not silently recreated by a stale correction',async({page})=>{
  suggestion=true;await register(page);const original=await page.request.post(`${baseURL}/api/memories`,{data:{key:'旅行偏好',value:'优先公园'}}).then(response=>response.json()) as PersonalMemory;
  await send(page,'更正长期旅行偏好');const card=page.getByRole('region',{name:'待确认个人记忆'});await expect(card).toContainText('优先公园');
  expect((await page.request.delete(`${baseURL}/api/memories/${original.id}`,{data:{baseRevision:1}})).status()).toBe(204);let posts=0;
  await page.route('**/api/memories',async route=>{if(route.request().method()==='POST')posts++;await route.continue();});
  await card.getByRole('button',{name:'确认更正记忆',exact:true}).click();await expect(card.getByRole('alert')).toContainText('不存在');await expect(card.getByRole('button',{name:'确认更正记忆',exact:true})).toBeDisabled();expect(posts).toBe(0);expect(await page.request.get(`${baseURL}/api/memories`).then(response=>response.json())).toEqual([]);
  await card.getByRole('button',{name:'重新核对记忆',exact:true}).click();await expect(card.getByRole('button',{name:'确认记住',exact:true})).toBeEnabled();expect(posts).toBe(0);
  await card.getByRole('button',{name:'确认记住',exact:true}).click();await expect(card).toContainText('已保存到个人记忆');const entries=await page.request.get(`${baseURL}/api/memories`).then(response=>response.json()) as PersonalMemory[];
  expect(entries).toHaveLength(1);expect(entries[0]).toMatchObject({key:original.key,value:'优先安排博物馆',revision:1});expect(entries[0].id).not.toBe(original.id);expect(posts).toBe(1);
});

test('working state and paged original archive stay readable at phone width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await register(page);
  await send(page, '京都预算8000元，等待确认日期');
  await expect(page.getByRole('log', { name: '对话消息' })).toContainText('京都预算8000元，先确认日期。');
  await page.getByRole('button', { name: '本次对话状态', exact: true }).click();
  await expect(page.getByRole('region', { name: '本次对话工作状态' })).toContainText('8000元');
  await expect(page.getByRole('region', { name: '本次对话工作状态' })).toContainText('等待确认出发日期');
  const id = new URL(page.url()).hash.slice('#conversation='.length);
  for (let index = 0; index < 26; index++) {
    const requestId = randomUUID();
    await pool.query("INSERT INTO agent_messages(id,conversation_id,request_id,role,content,status) VALUES($1,$2,$3,'user',$4,'completed'),($5,$2,$3,'assistant',$6,'completed')", [randomUUID(), id, requestId, `归档问题${index}`, randomUUID(), `归档回答${index}`]);
  }
  await page.getByRole('button', { name: '返回当前对话', exact: true }).click();
  await page.getByRole('button', { name: '查看完整档案', exact: true }).click();
  const archive = page.getByRole('region', { name: '完整对话档案' });
  await expect(archive).toContainText('归档回答25');
  await expect(archive).not.toContainText('京都预算8000元，等待确认日期');
  await page.getByRole('button', { name: '加载更早消息', exact: true }).click();
  await expect(archive).toContainText('京都预算8000元，等待确认日期');
  await page.screenshot({ path: test.info().outputPath('memory-archive-phone.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole('button', { name: '返回当前对话', exact: true }).click();
  let fullReads = 0;
  await page.route(`${baseURL}/api/conversations/${id}`, async route => { fullReads++; await route.continue(); });
  await page.reload();
  const log = page.getByRole('log', { name: '对话消息' });
  const older = page.getByRole('button', { name: '载入较早消息及操作' });
  await expect(older).toBeVisible();
  await expect(log).not.toContainText('京都预算8000元，等待确认日期');
  await older.click();
  await expect(log.getByText('京都预算8000元，等待确认日期', { exact: true })).toBeInViewport();
  expect(fullReads).toBe(1);
  await page.getByRole('button', { name: '个人记忆', exact: true }).click();
  await page.getByLabel('记忆名称', { exact: true }).fill('旅行偏好');
  await page.getByLabel('记忆内容', { exact: true }).fill('优先安排博物馆和河边散步');
  await page.getByRole('button', { name: '添加记忆', exact: true }).click();
  await expect(manager(page).locator('.personal-memory-item')).toContainText('优先安排博物馆和河边散步');
  await page.screenshot({ path: test.info().outputPath('memory-manager-phone.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const conversation = await page.request.get(`${baseURL}/api/conversations/${id}`).then(response => response.json()) as ConversationDetail;
  expect(conversation.messages).toHaveLength(54);
});

async function beginForget(page: Page) {
  forget = true; await register(page);
  const response = await page.request.post(`${baseURL}/api/memories`, { data: { key: '旅行偏好', value: '优先公园' } });
  expect(response.status()).toBe(201);
  const original = await response.json() as PersonalMemory;
  await send(page, '忘记我的旅行偏好');
  const card = page.getByRole('region', { name: '待确认个人记忆' });
  await expect(card.getByRole('button', { name: '确认忘记这条记忆', exact: true })).toBeEnabled();
  return { original, card };
}

test('conversational forget shows the actual memory and deletes only after explicit confirmation', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { original, card } = await beginForget(page);
  await expect(card).toContainText('即将忘记'); await expect(card).toContainText('优先公园');
  await expect(card).toContainText('不会删除原来的聊天和摘要');
  expect(await page.request.get(`${baseURL}/api/memories`).then(response => response.json())).toEqual([original]);
  let deletes = 0; let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/memories/*', async route => { if (route.request().method() === 'DELETE') { deletes++; expect(route.request().url()).toBe(`${baseURL}/api/memories/${original.id}`); expect(route.request().postDataJSON()).toEqual({ baseRevision: 1 }); await gate; } await route.continue(); });
  const button = card.getByRole('button', { name: '确认忘记这条记忆', exact: true });
  await button.scrollIntoViewIfNeeded(); await expect(card.getByText('即将忘记', { exact: true })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath('memory-forget-phone.png'), fullPage: true });
  try { await button.click(); await expect(button).toBeDisabled(); release(); await expect(card).toContainText('已确认删除这条记忆'); expect(deletes).toBe(1); expect(await page.request.get(`${baseURL}/api/memories`).then(response => response.json())).toEqual([]); }
  finally { release(); }
  await page.reload(); await expect(card).toContainText('当前没有这条记忆'); expect(deletes).toBe(1);
  await expect(card).not.toContainText('已确认删除这条记忆');
  const id = new URL(page.url()).hash.slice('#conversation='.length);
  const history = await page.request.get(`${baseURL}/api/conversations/${id}`).then(response => response.json()) as ConversationDetail;
  expect(history.messages.some(message => message.content === '忘记我的旅行偏好')).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('a stale forget suggestion cannot delete the new revision without review and another confirmation', async ({ page }) => {
  const { original, card } = await beginForget(page);
  expect((await page.request.patch(`${baseURL}/api/memories/${original.id}`, { data: { key: original.key, value: '优先河边散步', baseRevision: 1 } })).status()).toBe(200);
  let deletes = 0; await page.route('**/api/memories/*', async route => { if (route.request().method() === 'DELETE') deletes++; await route.continue(); });
  const button = card.getByRole('button', { name: '确认忘记这条记忆', exact: true }); await button.click();
  await expect(card.getByRole('alert')).toContainText('新版本'); await expect(button).toBeDisabled(); expect(deletes).toBe(1);
  expect(await page.request.get(`${baseURL}/api/memories`).then(response => response.json())).toEqual([expect.objectContaining({ id: original.id, value: '优先河边散步', revision: 2 })]);
  await card.getByRole('button', { name: '重新核对记忆', exact: true }).click(); await expect(card).toContainText('优先河边散步'); expect(deletes).toBe(1);
  await button.click(); await expect(card).toContainText('已确认删除这条记忆'); expect(deletes).toBe(2);
});

test('forget never creates missing memories or claims that a missing entry was confirmed deleted', async ({ page }) => {
  forget = true; await register(page); let writes = 0;
  await page.route('**/api/memories{,/**}', async route => { if (route.request().method() !== 'GET') writes++; await route.continue(); });
  await send(page, '忘记我的旅行偏好'); const card = page.getByRole('region', { name: '待确认个人记忆' });
  await expect(card).toContainText('当前没有这条记忆'); await expect(card.getByRole('button', { name: '确认忘记这条记忆', exact: true })).toHaveCount(0);
  await expect(card.getByRole('button', { name: '确认记住', exact: true })).toHaveCount(0); await expect(card).not.toContainText('已确认删除'); expect(writes).toBe(0);
});

test('a replaced same-key memory is not deleted by the stale forget target', async ({ page }) => {
  const { original, card } = await beginForget(page);
  expect((await page.request.delete(`${baseURL}/api/memories/${original.id}`, { data: { baseRevision: 1 } })).status()).toBe(204);
  const replacement = await page.request.post(`${baseURL}/api/memories`, { data: { key: original.key, value: '新偏好：城市步行' } }).then(response => response.json()) as PersonalMemory;
  let deletes = 0; await page.route('**/api/memories/*', async route => { if (route.request().method() === 'DELETE') deletes++; await route.continue(); });
  await card.getByRole('button', { name: '确认忘记这条记忆', exact: true }).click(); await expect(card.getByRole('alert')).toContainText('不存在'); expect(deletes).toBe(1);
  expect(await page.request.get(`${baseURL}/api/memories`).then(response => response.json())).toEqual([replacement]);
  await card.getByRole('button', { name: '重新核对记忆', exact: true }).click(); await expect(card).toContainText(replacement.value); expect(deletes).toBe(1);
  await card.getByRole('button', { name: '确认忘记这条记忆', exact: true }).click(); await expect(card).toContainText('已确认删除这条记忆'); expect(deletes).toBe(2);
});

test('failed forget lookup and uncertain delete require explicit review, never automatic retries', async ({ page }) => {
  forget = true; await register(page); const original = await page.request.post(`${baseURL}/api/memories`, { data: { key: '旅行偏好', value: '优先公园' } }).then(response => response.json()) as PersonalMemory;
  let failed = false, deletes = 0;
  await page.route('**/api/memories', async route => { if (route.request().method() === 'GET' && !failed) { failed = true; await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: '合成记忆读取失败' }) }); return; } await route.continue(); });
  await send(page, '忘记我的旅行偏好'); const card = page.getByRole('region', { name: '待确认个人记忆' });
  await expect(card.getByRole('alert')).toContainText('读取失败'); const button = card.getByRole('button', { name: '确认忘记这条记忆', exact: true }); await expect(button).toBeDisabled();
  await card.getByRole('button', { name: '重新核对记忆', exact: true }).click(); await expect(card).toContainText(original.value);
  await page.route('**/api/memories/*', async route => { if (route.request().method() === 'DELETE') { deletes++; await route.abort(); return; } await route.continue(); });
  await button.click(); await expect(card.getByRole('alert')).toBeVisible(); await expect(button).toBeDisabled(); expect(deletes).toBe(1);
  expect(await page.request.get(`${baseURL}/api/memories`).then(response => response.json())).toEqual([original]);
  await page.unroute('**/api/memories/*'); await card.getByRole('button', { name: '重新核对记忆', exact: true }).click(); await expect(button).toBeEnabled();
  await button.click(); await expect(card).toContainText('已确认删除这条记忆');
});

test('memory query results show bounded historical matches rather than claiming current memory use', async ({ page }) => {
  recall = true; await register(page);
  await page.request.post(`${baseURL}/api/memories`, { data: { key: '旅行偏好', value: '优先公园' } });
  await send(page, '查一下我的旅行偏好'); const card = page.getByRole('region', { name: '本轮查询到的个人记忆' });
  await expect(card).toContainText('旅行偏好'); await expect(card).toContainText('优先公园'); await expect(card).toContainText('查询时的内容');
  await page.reload(); await expect(card).toContainText('优先公园');
});

test('an empty personal memory query is visible without inventing remembered preferences', async ({ page }) => {
  recall = true; await register(page); await send(page, '查一下我的旅行偏好');
  await expect(page.getByRole('region', { name: '本轮查询到的个人记忆' })).toContainText('没有匹配的个人记忆');
});
