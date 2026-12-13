import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import electron from 'electron';
import { build } from 'esbuild';
import { _electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import type { ConversationDetail } from '../packages/core/src/index.ts';

const root=resolve('.');await mkdir(resolve('test-results'),{recursive:true});
const output=await mkdtemp(resolve('test-results/desktop-stream-'));
const temporary=await mkdtemp(join(tmpdir(),'notes-desktop-stream-harness-'));
let application:ElectronApplication|undefined,failure:unknown;
const errors:string[]=[],outside:string[]=[],checks:string[]=[];
const stats=(page:Page)=>page.evaluate(async()=>fetch('/api/_fixture/stats').then(response=>response.json())) as Promise<{calls:number;streamingCalls:number;active:number}>;
const release=(page:Page,phase:string)=>page.evaluate(async phase=>fetch('/api/_fixture/release',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({phase})}).then(response=>response.json()),phase);
const detail=(page:Page)=>page.evaluate(async()=>{const list=await fetch('/api/conversations').then(response=>response.json());return fetch(`/api/conversations/${list.items[0].id}`).then(response=>response.json());}) as Promise<ConversationDetail>;
try{
  await build({entryPoints:[resolve('tests/fixtures/desktop-stream-electron-main.ts')],outfile:join(temporary,'main.mjs'),bundle:true,platform:'node',format:'esm',external:['electron'],logLevel:'silent'});
  application=await _electron.launch({executablePath:electron as unknown as string,args:[`--user-data-dir=${join(temporary,'profile')}`,join(temporary,'main.mjs')],env:{PATH:process.env.PATH??'',HOME:process.env.HOME??'',AI_NOTES_FIXTURE_ROOT:root,AI_NOTES_FIXTURE_NODE:process.execPath,AI_NOTES_ENABLE_MODEL:'0'},timeout:60000});
  const page=await application.firstWindow({timeout:60000});page.on('pageerror',error=>errors.push(error.message));page.on('request',request=>{if(/^https?:/.test(request.url()))outside.push(request.url());});
  await expect(page.getByRole('button',{name:'新对话',exact:true})).toBeVisible({timeout:30000});
  await expect(page.getByRole('checkbox',{name:'流式回显',exact:true})).toBeChecked();
  const send=async()=>{await page.getByRole('textbox',{name:'发送给 AI 助手',exact:true}).fill('核对合成资料，委派只读 Worker；只回答，不修改资料');await page.getByRole('button',{name:'发送消息',exact:true}).click();};
  await send();await expect(page.getByLabel('助手流式输出',{exact:true})).toContainText('主助手首段');
  expect((await stats(page)).calls).toBe(1);expect((await detail(page)).messages.find(message=>message.role==='assistant')).toMatchObject({status:'running',content:''});
  checks.push('native app protocol displays first Master chunk before authoritative commit');
  await page.screenshot({path:join(output,'master-before-commit.png'),fullPage:true});
  await release(page,'master');const worker=page.getByLabel('Worker 流式输出',{exact:true});await expect(worker).toContainText('Worker 首段');await worker.scrollIntoViewIfNeeded();await expect(worker).toBeVisible();expect((await stats(page)).calls).toBe(2);
  await page.screenshot({path:join(output,'worker-before-commit.png'),fullPage:true});
  await page.reload();await expect(page.getByLabel('Worker 流式输出',{exact:true})).toContainText('Worker 首段');expect((await stats(page)).calls).toBe(2);
  checks.push('native reader detach and refresh replay Worker chunks without another model turn');
  await release(page,'worker');await expect(page.getByLabel('助手流式输出',{exact:true})).toContainText('主助手最终首段');expect((await stats(page)).calls).toBe(3);
  expect((await detail(page)).messages.find(message=>message.role==='assistant')?.content).toBe('');
  await release(page,'final');await expect.poll(async()=>(await detail(page)).messages.find(message=>message.role==='assistant')?.status).toBe('completed');
  await expect(page.getByLabel('助手回复',{exact:true})).toContainText('资料未被修改');expect((await stats(page)).calls).toBe(3);expect((await stats(page)).streamingCalls).toBe(3);
  await page.reload();await expect(page.getByLabel('助手回复',{exact:true})).toContainText('资料未被修改');expect((await stats(page)).calls).toBe(3);
  checks.push('native authoritative final reply replaces provisional output and persists');
  await page.evaluate(async()=>fetch('/api/_fixture/reset',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}).then(response=>response.json()));
  await page.getByRole('button',{name:'新对话',exact:true}).click();await page.getByRole('checkbox',{name:'流式回显',exact:true}).uncheck();await release(page,'all');await send();
  await expect(page.getByLabel('助手回复',{exact:true})).toContainText('资料未被修改');await expect(page.getByLabel('助手流式输出',{exact:true})).toHaveCount(0);expect((await stats(page)).calls).toBe(3);
  checks.push('native JSON mode remains authoritative with one conversation and no provisional stream');
  await page.screenshot({path:join(output,'final-json-mode.png'),fullPage:true});
  await page.evaluate(async()=>fetch('/api/_fixture/reset',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}).then(response=>response.json()));
  await page.getByRole('button',{name:'新对话',exact:true}).click();await page.getByRole('checkbox',{name:'流式回显',exact:true}).check();await send();
  await expect(page.getByLabel('助手流式输出',{exact:true})).toContainText('主助手首段');expect((await stats(page)).calls).toBe(1);
  await application.evaluate(async()=>{await (globalThis as typeof globalThis & {__notesStreamFixture:{configure():Promise<void>}}).__notesStreamFixture.configure();});
  await expect.poll(async()=>(await stats(page)).active).toBe(0);
  await expect.poll(async()=>(await detail(page)).messages.find(message=>message.role==='assistant')?.status).toBe('failed');
  // Failed turns deliberately retain clearly marked, uncommitted partial output.
  // A settled reader must release the UI wait, not erase that evidence.
  const partial=page.getByLabel('助手流式输出',{exact:true});await expect(partial).toContainText('部分输出');await expect(partial).toContainText('尚未提交');await expect(partial).not.toContainText('正在生成');
  await expect(page.locator('.message-failure')).toBeVisible();await expect(page.locator('.conversation-running')).toHaveCount(0);await expect(page.getByRole('button',{name:'重试回复',exact:true})).toBeEnabled();expect((await stats(page)).calls).toBe(1);
  checks.push('native model configuration cancellation settles the open reader and records failure without waiting for its deadline');
  expect(await page.evaluate(async()=>fetch('/api/notes').then(response=>response.json()))).toEqual([]);
  await expect(page.getByRole('log',{name:'对话消息'})).not.toContainText('PRIVATE_REASONING_NEVER_RENDER');expect(errors).toEqual([]);expect(outside).toEqual([]);
  checks.push('synthetic sources stay unchanged, hidden reasoning stays private, and no HTTP model calls occur');
  await page.screenshot({path:join(output,'configuration-cancelled.png'),fullPage:true});
}catch(error){failure=error;}
finally{try{await application?.close();}catch(error){failure??=error;}finally{await rm(temporary,{recursive:true,force:true});}}
await writeFile(join(output,'report.json'),JSON.stringify({passed:!failure,mode:'development-electron-synthetic-ipc',packaged:false,childEngine:'Node 24',productionProtocolInstaller:true,modelCalls:0,...(!failure?{syntheticProviderInvocations:7}:{}),checks,rendererErrors:errors,outsideRequests:outside,scope:'Real Electron window and app protocol use production LocalRuntimeProcess/IPC installer with a test-only synthetic Fastify/PGlite worker. Not a production package, real provider, signing or release-artifact acceptance.',...(failure?{error:failure instanceof Error?failure.message:'Unknown failure'}:{})},null,2));
console.log(`${failure?'FAIL':'PASS'} native desktop streaming ${checks.length} checks; report: ${join(output,'report.json')}`);
if(failure)throw failure;
