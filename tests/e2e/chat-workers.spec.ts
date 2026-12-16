import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel, type BaseChatModelCallOptions } from '@langchain/core/language_models/chat_models';
import { test, expect, type Page } from '@playwright/test';
import { createApp } from '../../apps/api/src/app.ts';
import { registerAgentRoutes } from '../../apps/api/src/agent-routes.ts';
import { registerStaticWeb } from '../../apps/api/src/static-web.ts';
import { DomainError, type ConversationDetail } from '../../packages/core/src/index.ts';
import { isSyntheticWorkerInput } from '../fixtures/worker-model-input.ts';

const database=`worker_chat_${randomUUID().replaceAll('-','')}`;
const databaseUrl=new URL(process.env.AI_NOTES_TEST_DATABASE_URL??'postgres://postgres@127.0.0.1:55439/ainotes');
const admin=new Pool({connectionString:databaseUrl.toString()});databaseUrl.pathname=`/${database}`;
const pool=new Pool({connectionString:databaseUrl.toString()});
const baseURL='http://127.0.0.1:4367';
let app:Awaited<ReturnType<typeof createApp>>,directory:string;
let mode:'held'|'failed'='held';let release:(()=>void)|undefined;
class ChatWorkerModel extends BaseChatModel {
  index=0;readonly behavior=mode;
  _llmType(){return 'synthetic-chat-worker';}
  bindTools(_tools:unknown[]){return this.withConfig({});}
  async _generate(_messages:BaseMessage[],options:BaseChatModelCallOptions){
    const index=this.index++;
    let message:AIMessage;
    if(index===0)message=new AIMessage({content:'',tool_calls:[{id:randomUUID(),name:'delegate_task',args:{task:'核对两份行程的时间冲突',context:'只核对合成测试信息，不修改资料'}}]});
    else if(isSyntheticWorkerInput(_messages)){
      if(this.behavior==='failed')throw new DomainError('MODEL_UNAVAILABLE','模拟研究服务不可用');
      await new Promise<void>((accept,reject)=>{
        const abort=()=>{options.signal?.removeEventListener('abort',abort);reject(options.signal?.reason);};
        release=()=>{options.signal?.removeEventListener('abort',abort);accept();};
        options.signal?.addEventListener('abort',abort,{once:true});
        if(options.signal?.aborted)abort();
      });
      message=new AIMessage('研究摘要：两份合成行程没有时间冲突。');
    } else message=new AIMessage(this.behavior==='failed'?'主助手结论：子任务未完成，当前资料未修改。':'主助手结论：已汇总研究结果，当前资料未修改。');
    return {generations:[{message,text:String(message.content)}]};
  }
}
test.beforeAll(async()=>{
  await admin.query(`CREATE DATABASE ${database}`);directory=await mkdtemp(join(tmpdir(),'notes-chat-workers-'));
  app=await createApp({pool,dataDir:directory,baseURL,authSecret:randomUUID()+randomUUID(),allowSignUp:true,registerRoutes:async(instance,services)=>{
    await registerAgentRoutes(instance,services,async()=>new ChatWorkerModel({}));
    await registerStaticWeb(instance,resolve('apps/web/dist'));
  }});await app.listen({port:4367,host:'127.0.0.1'});
});
test.beforeEach(()=>{mode='held';release=undefined;});
test.afterEach(()=>{release?.();release=undefined;});
test.afterAll(async()=>{release?.();await app?.close();await pool.end();await admin.query(`DROP DATABASE IF EXISTS ${database}`);await admin.end();if(directory)await rm(directory,{recursive:true,force:true});});
async function register(page:Page){
  await page.goto(baseURL);await page.getByRole('button',{name:'第一次来？创建个人账号'}).click();
  await page.getByLabel('称呼').fill('聊天卡片测试');await page.getByLabel('邮箱').fill(`worker-${randomUUID()}@example.test`);await page.getByLabel('密码',{exact:true}).fill(randomUUID());
  await page.getByRole('button',{name:'创建空间'}).click();await expect(page.getByRole('button',{name:'新对话',exact:true})).toBeVisible();
}
async function send(page:Page){await page.getByRole('textbox',{name:'发送给 AI 助手',exact:true}).fill('独立核对行程后汇总，只回答，不修改资料');await page.getByRole('button',{name:'发送消息',exact:true}).click();}
async function detail(page:Page):Promise<ConversationDetail>{const list=await page.request.get(`${baseURL}/api/conversations`).then(response=>response.json());return page.request.get(`${baseURL}/api/conversations/${list.items[0].id}`).then(response=>response.json());}
const cards=(page:Page)=>page.getByRole('log',{name:'对话消息'}).getByRole('region',{name:'Worker 子任务',exact:true});
test('ordinary chat shows a live worker, survives refresh, and retains its completed summary',async({page},testInfo)=>{
  const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));await register(page);await send(page);
  await expect(cards(page)).toContainText('正在执行');await expect(cards(page)).toContainText('核对两份行程的时间冲突');
  expect((await detail(page)).messages.find(message=>message.role==='assistant')?.workers?.[0].status).toBe('running');
  await page.reload();await expect(cards(page)).toContainText('正在执行');await expect(cards(page).getByRole('article')).toHaveCount(1);
  await page.screenshot({path:testInfo.outputPath('chat-worker-running.png'),fullPage:true});
  release?.();await expect(cards(page)).toContainText('已完成');await expect(page.getByRole('log',{name:'对话消息'})).toContainText('主助手结论：已汇总研究结果');
  const card=cards(page).getByRole('article');await card.locator('summary').click();await expect(card).toContainText('研究摘要：两份合成行程没有时间冲突');
  await page.reload();await expect(cards(page)).toContainText('已完成');await cards(page).locator('summary').click();await expect(cards(page)).toContainText('研究摘要');
  await page.setViewportSize({width:390,height:844});await expect(cards(page)).toContainText('不代表资料已保存');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:testInfo.outputPath('chat-worker-completed-mobile.png'),fullPage:true});expect(errors).toEqual([]);
});
test('a failed worker remains visible with a safe error while the master completes its reply',async({page})=>{
  mode='failed';await register(page);await send(page);await expect(cards(page)).toContainText('未完成');await expect(cards(page)).toContainText('MODEL_UNAVAILABLE');
  await expect(page.getByRole('log',{name:'对话消息'})).toContainText('主助手结论：子任务未完成');
  await page.reload();await expect(cards(page)).toContainText('未完成');expect((await detail(page)).messages.find(message=>message.role==='assistant')?.workers?.[0].status).toBe('failed');
});
test('cancelling the parent stops the worker card and a late model result cannot revive it',async({page})=>{
  await register(page);await send(page);await expect(cards(page)).toContainText('正在执行');
  await page.getByRole('button',{name:'取消整个任务',exact:true}).click();await expect(cards(page)).toContainText('已取消');release?.();
  await page.reload();await expect(cards(page)).toContainText('已取消');await expect(cards(page).getByRole('article')).toHaveCount(1);
  expect((await detail(page)).messages.find(message=>message.role==='assistant')?.workers?.[0].status).toBe('cancelled');
});
