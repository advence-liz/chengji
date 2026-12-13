import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { _electron, expect, type ElectronApplication } from '@playwright/test';
import type { ConversationDetail, Note } from '../packages/core/src/index.ts';

const packaged=process.env.AI_NOTES_DESKTOP_PACKAGE;
const paid=process.argv.includes('--paid'),reconcile=process.argv.includes('--reconcile');
if(!paid&&!reconcile){console.log(JSON.stringify({mode:'preflight',paid:false,packageSelected:Boolean(packaged),keyAvailable:Boolean(process.env.DEEPSEEK_API_KEY),modelCalls:0}));process.exit(0);}
if(!packaged||(paid&&!process.env.DEEPSEEK_API_KEY)||(paid&&reconcile))throw new Error('Select exactly one authorized paid turn or model-disabled reconciliation with an explicit package');
const previousPath=process.env.AI_NOTES_DESKTOP_PRIOR_REPORT,previousProfile=process.env.AI_NOTES_DESKTOP_PROFILE;
const previous=reconcile&&previousPath?JSON.parse(await readFile(previousPath,'utf8')):undefined;
if(reconcile&&(!previous||previous.mode!=='packaged-official-deepseek'||previous.packaged!==packaged||previous.conversationPosts!==1||!previous.partialBeforeCommit||!previous.negotiatedSse||!previousProfile||!resolve(previousProfile).startsWith(resolve('.data/desktop-stream-paid-'))||!previousProfile.endsWith('/profile')))throw new Error('Reconciliation requires this harness’s own prior synthetic run with observed SSE partial output');
await mkdir(resolve('test-results'),{recursive:true});await mkdir(resolve('.data'),{recursive:true});
const output=await mkdtemp(resolve('test-results/desktop-stream-paid-'));
const temporary=reconcile?resolve(previousProfile!,'..'):await mkdtemp(resolve('.data/desktop-stream-paid-'));
let application:ElectronApplication|undefined,failure:unknown;
const checks:string[]=[],errors:string[]=[],outside:string[]=[];
let observedModelInvocations:number|null=null,conversationPosts=0,requestId:string|undefined;
let negotiatedSse=false,partialBeforeCommit=false,phase='launch';
const sourceTexts=['2027年1月10日09:00—10:00参观城市博物馆；10:30—11:00河畔散步。预算：交通40元，门票60元。','2027年1月10日09:30—10:30参观美术馆；11:00—11:30午间休息。预算：交通30元，门票80元。'];
try{
  application=await _electron.launch({executablePath:join(packaged,'Contents/MacOS/AI Notes'),args:[`--user-data-dir=${join(temporary,'profile')}`],env:{PATH:process.env.PATH??'',HOME:process.env.HOME??'',AI_NOTES_ENABLE_MODEL:paid?'1':'0',AI_NOTES_MODEL_PROVIDER:'deepseek',AI_NOTES_MODEL:'deepseek-flash',...(paid?{DEEPSEEK_API_KEY:process.env.DEEPSEEK_API_KEY!}:{}),LANGCHAIN_TRACING:'',LANGSMITH_TRACING:'false',LANGSMITH_TRACING_V2:'false',LANGCHAIN_TRACING_V2:'false',OTEL_ENABLED:'false',LANGSMITH_OTEL_ENABLED:'false',LANGCHAIN_OTEL_ENABLED:'false'},timeout:60000});
  const page=await application.firstWindow({timeout:60000});page.on('pageerror',()=>errors.push('renderer-error'));
  page.on('request',request=>{if(/^https?:/.test(request.url()))outside.push(new URL(request.url()).origin);if(request.method()==='POST'&&new URL(request.url()).pathname==='/api/conversations'){conversationPosts++;try{requestId=JSON.parse(request.postData()??'{}').requestId;}catch{/* No raw bodies in diagnostics. */}}});
  page.on('response',response=>{if(response.request().method()==='POST'&&new URL(response.url()).pathname==='/api/conversations'&&response.headers()['content-type']?.includes('text/event-stream'))negotiatedSse=true;});
  await expect(page.getByRole('button',{name:'新对话',exact:true})).toBeVisible({timeout:30000});
  if(reconcile){
    phase='reconcile-existing-completed-turn';negotiatedSse=previous.negotiatedSse;partialBeforeCommit=previous.partialBeforeCommit;
    const read=()=>page.evaluate(async()=>{const list=await fetch('/api/conversations').then(response=>response.json());if(list.items.length!==1)throw new Error('Unexpected conversation count');const value=await fetch(`/api/conversations/${list.items[0].id}`).then(response=>response.json());const assistant=value.messages.find((message:{role:string})=>message.role==='assistant');const diagnostics=await fetch(`/api/runtime/diagnostics?requestId=${assistant.requestId}`).then(response=>response.json());const notes=await fetch('/api/notes').then(response=>response.json());return {value,assistant,models:diagnostics.items.filter((item:{stage:string})=>item.stage==='model'),notes};});
    const before=await read();expect(before.assistant.status).toBe('completed');expect(before.assistant.workers).toHaveLength(1);expect(before.assistant.workers[0].status).toBe('completed');expect(before.assistant.content.length).toBeGreaterThan(20);expect(before.assistant.noteChange??null).toBeNull();expect(before.assistant.proposal??null).toBeNull();expect(before.models.length).toBeGreaterThanOrEqual(3);expect(before.models.every((item:{errorCode:string|null})=>item.errorCode===null)).toBe(true);
    observedModelInvocations=before.models.length;checks.push(previous.checks[0]);checks.push('the original paid turn completed one Worker and a canonical reply; initial harness failed only because nullable proposal was asserted as undefined');
    expect(before.notes).toHaveLength(2);for(const [index,text] of sourceTexts.entries())expect(before.notes.find((note:Note)=>note.title===`合成行程 ${index+1}`)).toMatchObject({revision:1,document:{type:'doc',content:[{type:'paragraph',content:[{type:'text',text}]}]}});
    await page.reload();await expect(page.getByLabel('助手回复',{exact:true}).locator('.message-text').first()).toBeVisible();const after=await read();expect(after.value.messages).toEqual(before.value.messages);expect(after.notes).toEqual(before.notes);expect(after.models).toEqual(before.models);expect(conversationPosts).toBe(0);expect(errors).toEqual([]);expect(outside).toEqual([]);
    checks.push('model-disabled reconciliation and reload preserve sources and prior diagnostics with zero new conversation POSTs');await page.screenshot({path:join(output,'completed-after-reload.png'),fullPage:true});
  }else{
  phase='prepare-synthetic-sources';const originals=await page.evaluate(async texts=>{
    const snapshot=await fetch('/api/runtime').then(response=>response.json());
    const catalog=await fetch('/api/runtime/tools').then(response=>response.json());
    const keep=new Set(['delegate_task','list_notes','read_note','read_note_structure']);
    const response=await fetch('/api/runtime',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({baseVersion:snapshot.version,config:{...snapshot.config,provider:'deepseek',model:'deepseek-flash',interactiveBudgetMs:90000,maxOutputTokens:1024},disabledTools:catalog.items.map((tool:{name:string})=>tool.name).filter((name:string)=>!keep.has(name))})});
    if(!response.ok)throw new Error('Synthetic runtime limit setup failed');
    const notes=[];
    for(const [index,text] of texts.entries()){
      const created=await fetch('/api/notes',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:`合成行程 ${index+1}`,document:{type:'doc',content:[{type:'paragraph',content:[{type:'text',text}]}]}})});
      if(!created.ok)throw new Error('Synthetic source setup failed');notes.push(await created.json());
    }
    return notes;
  },sourceTexts) as Note[];
  await page.reload();await page.getByRole('button',{name:'新对话',exact:true}).click();
  await expect(page.getByRole('checkbox',{name:'流式回显',exact:true})).toBeChecked();
  await page.getByRole('textbox',{name:'发送给 AI 助手',exact:true}).fill(`这是合成测试。只回答，不修改、不追加、不保存任何资料。请先委派恰好一个只读 Worker，任务是分别用 read_note 读取笔记 ${originals[0].id} 和 ${originals[1].id}，逐项核对两份行程，输出约300字的研究说明，列明原始活动、时间和预算，不能修改资料。你收到 Worker 结果后用约150字汇总，明确来源存在重叠，但不要声称已经修改、保存或完成机器核验。不调用其他 Worker，不生成提案。`);
  phase='await-first-worker-partial';await page.getByRole('button',{name:'发送消息',exact:true}).click();
  const detail=()=>page.evaluate(async()=>{const list=await fetch('/api/conversations').then(response=>response.json());if(list.items.length!==1)throw new Error('Unexpected conversation count');return fetch(`/api/conversations/${list.items[0].id}`).then(response=>response.json());}) as Promise<ConversationDetail>;
  await expect(page.getByLabel('Worker 流式输出',{exact:true})).toBeVisible({timeout:100000});
  const partial=await detail();partialBeforeCommit=partial.messages.some(message=>message.role==='assistant'&&message.status==='running'&&message.content==='');
  expect(partialBeforeCommit).toBe(true);expect(negotiatedSse).toBe(true);
  await page.getByLabel('Worker 流式输出',{exact:true}).scrollIntoViewIfNeeded();await page.screenshot({path:join(output,'worker-before-commit.png'),fullPage:true});
  checks.push('official DeepSeek Worker partial text arrives through packaged app SSE before authoritative commit');
  phase='await-canonical-final';await expect.poll(async()=>(await detail()).messages.find(message=>message.role==='assistant')?.status,{timeout:100000}).toBe('completed');
  const completed=await detail();const assistant=completed.messages.find(message=>message.role==='assistant')!;
  expect(assistant.workers).toHaveLength(1);expect(assistant.workers![0].status).toBe('completed');expect(assistant.content.length).toBeGreaterThan(20);expect(assistant.noteChange??null).toBeNull();expect(assistant.proposal??null).toBeNull();expect(conversationPosts).toBe(1);
  await expect(page.getByLabel('助手流式输出',{exact:true})).toHaveCount(0);
  await expect(page.getByLabel('助手回复',{exact:true}).locator('.message-text').first()).toBeVisible();
  const diagnostics=()=>page.evaluate(async id=>fetch(`/api/runtime/diagnostics?requestId=${id}`).then(response=>response.json()),requestId);
  await expect.poll(async()=> (await diagnostics()).items.filter((item:{stage:string})=>item.stage==='model').length).toBeGreaterThanOrEqual(3);
  const before=await diagnostics();const invocationCount:number=before.items.filter((item:{stage:string})=>item.stage==='model').length;observedModelInvocations=invocationCount;
  expect(before.items.some((item:{stage:string;agentRole:string})=>item.stage==='model'&&item.agentRole==='worker')).toBe(true);
  checks.push('one user POST completes one Worker and a canonical final reply without source mutations');
  phase='reload-without-execution';await page.reload();await expect(page.getByLabel('助手回复',{exact:true}).locator('.message-text').first()).toBeVisible();
  expect((await detail()).messages).toEqual(completed.messages);expect((await diagnostics()).items.filter((item:{stage:string})=>item.stage==='model')).toHaveLength(invocationCount);expect(conversationPosts).toBe(1);
  for(const original of originals)expect(await page.evaluate(async id=>fetch(`/api/notes/${id}`).then(response=>response.json()),original.id)).toEqual(original);
  expect(errors).toEqual([]);expect(outside).toEqual([]);
  checks.push('reload reads the durable final result with no new model invocation or duplicate POST');
  await page.screenshot({path:join(output,'completed-after-reload.png'),fullPage:true});
  }
}catch{failure=new Error(`Packaged official DeepSeek streaming acceptance failed at ${phase}; raw provider diagnostics intentionally omitted`);}
finally{try{await application?.close();}catch{failure??=new Error('Isolated packaged application cleanup failed');}}
await writeFile(join(output,'report.json'),JSON.stringify({passed:!failure,packaged,executionMode:reconcile?'model-disabled-reconciliation':'one-paid-turn',profile:join(temporary,'profile'),...(reconcile?{priorReport:previousPath,newModelCalls:0}:{}),mode:'packaged-official-deepseek',provider:'deepseek',model:'deepseek-flash',syntheticSourcesOnly:true,automaticProviderRetries:0,conversationPosts,observedModelInvocations,negotiatedSse,partialBeforeCommit,checks,rendererErrors:errors,rendererOutsideOrigins:outside,...(failure?{error:(failure as Error).message}:{})},null,2));
console.log(`${failure?'FAIL':'PASS'} packaged official DeepSeek streaming; report: ${join(output,'report.json')}`);if(failure)throw failure;
