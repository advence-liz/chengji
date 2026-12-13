import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { _electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import type { PersonalMemory } from '../packages/core/src/index.ts';

const forget=process.argv.includes('--forget');
if(process.argv.slice(2).some(arg=>arg!=='--forget'))throw new Error('Only --forget is supported');
const mode=forget?'forget':'correction';
const packaged=process.env.AI_NOTES_DESKTOP_PACKAGE;
if(!packaged)throw new Error('Select the current production .app with AI_NOTES_DESKTOP_PACKAGE');
await mkdir(resolve('test-results'),{recursive:true});await mkdir(resolve('.data'),{recursive:true});
const output=await mkdtemp(resolve(`test-results/desktop-memory-${mode}-`));
const directory=await mkdtemp(resolve(`.data/desktop-memory-${mode}-`)),profile=join(directory,'profile');
let application:ElectronApplication|undefined,failure:unknown,phase='initialize';
const errors:string[]=[],outside:string[]=[],checks:string[]=[];
const launch=async()=>{
  application=await _electron.launch({executablePath:join(packaged,'Contents/MacOS/AI Notes'),args:[`--user-data-dir=${profile}`],env:{PATH:process.env.PATH??'',HOME:process.env.HOME??'',AI_NOTES_ENABLE_MODEL:'0',LANGCHAIN_TRACING:'',LANGSMITH_TRACING:'false',LANGSMITH_TRACING_V2:'false',LANGCHAIN_TRACING_V2:'false',LANGSMITH_OTEL_ENABLED:'false',OTEL_ENABLED:'false'},timeout:60000});
  const page=await application.firstWindow({timeout:60000});page.on('pageerror',()=>errors.push('renderer-error'));page.on('request',request=>{if(/^https?:/.test(request.url()))outside.push(new URL(request.url()).origin);});
  await expect(page.getByRole('button',{name:'新对话',exact:true})).toBeVisible({timeout:30000});return page;
};
const memories=(page:Page)=>page.evaluate(async()=>fetch('/api/memories').then(response=>response.json())) as Promise<PersonalMemory[]>;
try{
  let page=await launch();const id=randomUUID(),requestId=randomUUID();
  const original=await page.evaluate(async({id,requestId})=>{
    const memory=await fetch('/api/memories',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:'旅行偏好',value:'优先公园'})});if(!memory.ok)throw new Error('Synthetic memory setup failed');
    const conversation=await fetch('/api/conversations',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,requestId,noteId:null,content:'合成测试：请提出记忆更正建议'})});if(!conversation.ok)throw new Error('Synthetic conversation setup failed');
    return memory.json();
  },{id,requestId}) as PersonalMemory;
  await application!.close();application=undefined;
  // Seed only this newly-created, CLOSED synthetic profile. No product test endpoint,
  // renderer injection or provider substitute is added to the production package.
  phase='seed-closed-synthetic-history';const database=new PGlite(join(profile,'workspace','postgres'));await database.waitReady;
  try{const seeded=await database.query("UPDATE agent_messages SET status='completed',content=$2,error=NULL,memory_suggestion=$3,business_results=$4 WHERE conversation_id=$1 AND role='assistant' RETURNING id",[id,'合成助手建议：等待用户确认记忆操作',JSON.stringify(forget?{action:'delete',key:'旅行偏好',value:'优先公园',reason:'合成用户请求忘记偏好'}:{key:'旅行偏好',value:'优先安排博物馆',reason:'合成用户请求更正偏好'}),JSON.stringify(forget?[{tool:'search_personal_memories',query:{query:'旅行偏好'},data:{memories:[{key:'旅行偏好',value:'优先公园'}]}}]:[])]);expect(seeded.rows).toHaveLength(1);}finally{await database.close();}
  page=await launch();await page.goto(`app://notes/#conversation=${id}`);
  const card=page.getByRole('region',{name:'待确认个人记忆'});
  if(forget){
    phase='forget-revision-conflict';await expect(card).toContainText('即将忘记');await expect(card).toContainText('优先公园');await expect(card).toContainText('不会删除原来的聊天和摘要');expect(await memories(page)).toEqual([original]);
    const recall=page.getByRole('region',{name:'本轮查询到的个人记忆'});await expect(recall).toContainText('优先公园');await expect(recall).toContainText('查询时的内容');checks.push('synthetic historical query is visible with an explicit historical boundary');
    const button=card.getByRole('button',{name:'确认忘记这条记忆',exact:true});await button.scrollIntoViewIfNeeded();await page.screenshot({path:join(output,'before-forget.png'),fullPage:true});
    const changed=await page.evaluate(async id=>fetch(`/api/memories/${id}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:'旅行偏好',value:'优先河边散步',baseRevision:1})}).then(response=>response.status),original.id);expect(changed).toBe(200);
    await button.click();await expect(card.getByRole('alert')).toContainText('新版本');await expect(button).toBeDisabled();expect(await memories(page)).toEqual([expect.objectContaining({id:original.id,value:'优先河边散步',revision:2})]);checks.push('stale packaged forget preserves the new revision and requires explicit re-review');
    await button.scrollIntoViewIfNeeded();await page.screenshot({path:join(output,'stale-forget.png'),fullPage:true});
    await card.getByRole('button',{name:'重新核对记忆',exact:true}).click();await expect(card).toContainText('优先河边散步');await button.click();await expect(card).toContainText('已确认删除这条记忆');expect(await memories(page)).toEqual([]);checks.push('explicit packaged review and confirmation delete the displayed memory');
    await page.reload();await expect(card).toContainText('当前没有这条记忆');await expect(button).toHaveCount(0);await expect(card).not.toContainText('已确认删除');await expect(recall).toContainText('优先公园');checks.push('reload does not invent a confirmation receipt or erase historical query evidence');
  }else{
  phase='confirm-update';await expect(card).toContainText('当前已确认');await expect(card).toContainText('优先公园');await expect(card).toContainText('建议改为');expect(await memories(page)).toEqual([original]);
  await card.scrollIntoViewIfNeeded();await expect(card).toBeVisible();await page.screenshot({path:join(output,'before-confirmation.png'),fullPage:true});
  await card.getByRole('button',{name:'确认更正记忆',exact:true}).click();await expect(card).toContainText('已保存到个人记忆');expect(await memories(page)).toEqual([expect.objectContaining({id:original.id,value:'优先安排博物馆',revision:2})]);checks.push('packaged app displays old and proposed values, and confirmation updates the same memory with revision protection');
  await page.reload();await expect(card).toContainText('已保存到个人记忆');checks.push('packaged reload recognizes the confirmed value without another write');
  phase='stale-version-conflict';const patch=(value:string,baseRevision:number)=>page.evaluate(async({id,value,baseRevision})=>fetch(`/api/memories/${id}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:'旅行偏好',value,baseRevision})}).then(response=>response.status),{id:original.id,value,baseRevision});
  expect(await patch('优先河边散步',2)).toBe(200);await page.reload();await expect(card).toContainText('优先河边散步');expect(await patch('优先城市步行',3)).toBe(200);
  await card.getByRole('button',{name:'确认更正记忆',exact:true}).click();await expect(card.getByRole('alert')).toContainText('新版本');await expect(card.getByRole('button',{name:'确认更正记忆',exact:true})).toBeDisabled();expect(await memories(page)).toEqual([expect.objectContaining({id:original.id,value:'优先城市步行',revision:4})]);
  await card.scrollIntoViewIfNeeded();await page.screenshot({path:join(output,'stale-version-preserved.png'),fullPage:true});
  await card.getByRole('button',{name:'重新核对记忆',exact:true}).click();await expect(card).toContainText('优先城市步行');await card.getByRole('button',{name:'确认更正记忆',exact:true}).click();await expect(card).toContainText('已保存到个人记忆');expect(await memories(page)).toEqual([expect.objectContaining({id:original.id,value:'优先安排博物馆',revision:5})]);checks.push('stale correction does not overwrite another revision; explicit review and another confirmation succeed');
  }
  expect(errors).toEqual([]);expect(outside).toEqual([]);checks.push('production app protocol and API execute the confirmation with no renderer network calls or paid model calls');
}catch(error){failure=error;}
finally{try{await application?.close();}catch(error){failure??=error;}}
await writeFile(join(output,'report.json'),JSON.stringify({passed:!failure,packaged,profile,mode:`packaged-synthetic-memory-${mode}`,seededAssistantFixture:true,modelCalls:0,scope:'Actual packaged app/API and revision checks; a completed suggestion is seeded only while the newly-created synthetic profile is closed. Not a real provider or signing/release acceptance.',checks,rendererErrors:errors,rendererOutsideOrigins:outside,...(failure?{phase,error:failure instanceof Error?failure.message:'Unknown failure'}:{})},null,2));
console.log(`${failure?'FAIL':'PASS'} packaged memory ${mode} ${checks.length} checks; report: ${join(output,'report.json')}`);if(failure)throw failure;
