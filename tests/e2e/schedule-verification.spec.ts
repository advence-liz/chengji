import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { AIMessage, isToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { test, expect, type Page } from '@playwright/test';
import { createApp } from '../../apps/api/src/app.ts';
import { registerAgentRoutes } from '../../apps/api/src/agent-routes.ts';
import { registerStaticWeb } from '../../apps/api/src/static-web.ts';
import { textToDocument, type ConversationDetail } from '../../packages/core/src/index.ts';
import { verifySchedule, type ScheduleVerificationInput } from '../../packages/core/src/schedule-verification.ts';

const texts = ['2027年1月10日09:00—10:00参观城市博物馆；10:30—11:00河畔散步。预算：交通40元，门票60元。','2027年1月10日09:30—10:30参观美术馆；11:00—11:30午间休息。预算：交通30元，门票80元。'];
let input: ScheduleVerificationInput, calls = 0, noTool = false;
class ScheduleModel extends BaseChatModel {
  _llmType() { return 'synthetic-schedule-browser'; }
  bindTools(_tools: unknown[]) { return this.withConfig({}); }
  async _generate(messages: BaseMessage[]) {
    calls++;
    const message = !noTool && !messages.some(isToolMessage)
      ? new AIMessage({content:'',tool_calls:[{name:'verify_schedule',args:input,id:randomUUID()}]})
      : new AIMessage('模型自称：B散步已验证，没有冲突。');
    return {generations:[{text:typeof message.content==='string'?message.content:'',message}]};
  }
}
const database = `schedule_browser_${randomUUID().replaceAll('-', '')}`;
const databaseUrl = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({connectionString:databaseUrl.toString()}); databaseUrl.pathname=`/${database}`;
const pool = new Pool({connectionString:databaseUrl.toString()}), baseURL='http://127.0.0.1:4365';
let app: Awaited<ReturnType<typeof createApp>>, directory:string;
test.beforeAll(async()=>{
  await admin.query(`CREATE DATABASE ${database}`); directory=await mkdtemp(join(tmpdir(),'notes-schedule-browser-'));
  app=await createApp({pool,dataDir:directory,baseURL,authSecret:randomUUID()+randomUUID(),allowSignUp:true,registerRoutes:async(instance,services)=>{
    await registerAgentRoutes(instance,services,async()=>new ScheduleModel({}));
    await registerStaticWeb(instance,resolve('apps/web/dist'));
  }}); await app.listen({port:4365,host:'127.0.0.1'});
});
test.beforeEach(()=>{calls=0;noTool=false;});
test.afterAll(async()=>{await app?.close();await pool.end();await admin.query(`DROP DATABASE IF EXISTS ${database}`);await admin.end();if(directory)await rm(directory,{recursive:true,force:true});});
async function setup(page:Page){
  await page.goto(baseURL);await page.getByRole('button',{name:'第一次来？创建个人账号'}).click();
  await page.getByLabel('称呼').fill('时间建议验收');await page.getByLabel('邮箱').fill(`schedule-${randomUUID()}@example.test`);await page.getByLabel('密码',{exact:true}).fill(randomUUID());
  await page.getByRole('button',{name:'创建空间'}).click();await expect(page.getByRole('button',{name:'资料与方法',exact:true})).toBeVisible();
  const notes=[];
  for(let index=0;index<texts.length;index++)notes.push(await page.request.post(`${baseURL}/api/notes`,{data:{title:`行程${index?'B':'A'}`,document:textToDocument(texts[index])}}).then(response=>response.json()));
  const sources=notes.map(note=>({kind:'note' as const,id:note.id,revision:note.revision}));
  // Deterministic fixture discovery only constructs model arguments; the live API independently reads and validates owned notes.
  const discovery=await verifySchedule({sources,plan:[]},async source=>({source,text:texts[sources.findIndex(ref=>ref.id===source.id)],offset:0,nextOffset:null}));
  expect(discovery.sourceActivities).toHaveLength(4);
  input={sources,plan:discovery.sourceActivities.map(activity=>({kind:'retained',activityId:activity.activityId,quote:activity.quote,offset:activity.offset,date:activity.date,start:activity.start,end:activity.end,label:activity.label}))};
  await page.getByRole('button',{name:'资料与方法',exact:true}).click();
  for(const title of ['行程A','行程B'])await page.getByRole('checkbox',{name:title,exact:true}).check();
  return notes;
}
async function send(page:Page){await page.getByRole('textbox',{name:'发送给 AI 助手',exact:true}).fill('核验完整时间方案，保留全部原文活动，不修改资料');await page.getByRole('button',{name:'发送消息',exact:true}).click();}
async function detail(page:Page):Promise<ConversationDetail>{const list=await page.request.get(`${baseURL}/api/conversations`).then(response=>response.json());if(!list.items.length)return {messages:[]} as unknown as ConversationDetail;return page.request.get(`${baseURL}/api/conversations/${list.items[0].id}`).then(response=>response.json());}
const card=(page:Page)=>page.getByLabel('时间建议核验',{exact:true});
function moveGallery(start:string,end:string){const entry=input.plan.find(activity=>activity.label.includes('美术馆'))!;entry.kind='modified';entry.start=start;entry.end=end;}

test('machine conflict includes the retained walk and survives SSE refresh without model execution',async({page},info)=>{
  const notes=await setup(page);moveGallery('10:30','11:30');await send(page);
  await expect.poll(async()=>(await detail(page)).messages.find(message=>message.role==='assistant')?.status).toBe('completed');
  expect((await detail(page)).messages.find(message=>message.role==='assistant')?.verification?.issues).toEqual([]);
  await expect(card(page)).toContainText('时间表存在冲突');await expect(card(page).getByLabel('时间冲突')).toContainText('河畔散步');
  expect((await detail(page)).messages.find(message=>message.role==='assistant')?.verification?.status).toBe('conflicted');
  await expect(page.getByLabel('助手回复',{exact:true})).not.toContainText('模型自称');
  await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await card(page).scrollIntoViewIfNeeded();await page.screenshot({path:info.outputPath('schedule-conflict-phone.png'),fullPage:true});
  const before=calls;await page.reload();await expect(card(page)).toContainText('时间表存在冲突');expect(calls).toBe(before);
  for(const note of notes)expect((await page.request.get(`${baseURL}/api/notes/${note.id}`).then(response=>response.json())).revision).toBe(1);
});
test('forged source activity name cannot acquire a green receipt',async({page})=>{
  await setup(page);moveGallery('11:30','12:30');input.plan.find(activity=>activity.label.includes('美术馆'))!.label='B散步';await send(page);
  await expect(card(page)).toContainText('时间表尚未核验');await card(page).getByText(/核验限制/).click();await expect(card(page)).toContainText('活动名称无法对应原文');await expect(card(page)).not.toContainText('时间表已核验');
});
test('omitting a retained source activity is unverified',async({page})=>{
  await setup(page);input.plan=input.plan.filter(activity=>!activity.label.includes('河畔散步'));await send(page);
  await expect(card(page)).toContainText('时间表尚未核验');await card(page).getByText(/核验限制/).click();await expect(card(page)).toContainText('完整方案遗漏原文活动');
});
test('boundary-only complete plan is verified but a deleted source downgrades persisted authority',async({page})=>{
  const notes=await setup(page);moveGallery('11:30','12:30');await send(page);await expect(card(page)).toContainText('时间表已核验');await expect(card(page)).toContainText('不证明交通可行');
  const before=calls;expect((await page.request.delete(`${baseURL}/api/notes/${notes[0].id}`)).ok()).toBe(true);
  await page.reload();await expect(card(page)).toContainText('时间表尚未核验');await expect(card(page)).not.toContainText('时间表已核验');expect(calls).toBe(before);
});
test('model prose without verifier has an unverified card, including JSON fallback',async({page})=>{
  await setup(page);noTool=true;await page.getByRole('checkbox',{name:'流式回显',exact:true}).uncheck();await send(page);
  await expect(card(page)).toContainText('时间表尚未核验');await expect(card(page)).not.toContainText('时间表已核验');expect(calls).toBe(1);
});
