import { expect, it, vi } from 'vitest';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { generateConversationReply } from './index.ts';

import { scriptTool } from './script-tools.ts';

it('accepts an explicit parent artifact only when saving and forwards its validated identity',async()=>{
  const run=vi.fn(async()=>({outcome:'succeeded'}));
  const input={code:'input',input:null,saveFiles:true,parentFileId:'00000000-0000-4000-8000-000000000001'};
  await scriptTool(run,new AbortController().signal,[],true).invoke(input);
  expect(run).toHaveBeenCalledWith(input,expect.any(AbortSignal));
  await expect(scriptTool(run,new AbortController().signal,[],true).invoke({...input,saveFiles:false})).rejects.toThrow();
});

it('executes a bounded data-only script through the supplied capability and archives its real result',async () => {
  const runScript = vi.fn(async () => ({ value:7319,files:[] }));
  const model = fakeModel().respondWithTools([{ name:'run_script',args:{ code:'input.costs.reduce((a,b)=>a+b,0)',input:{ costs:[7000,319] },saveFiles:false } }]).respond(new AIMessage('总计7319。'));
  const result = await generateConversationReply({ model,instruction:'计算总费用',history:[],note:null,runScript } as Parameters<typeof generateConversationReply>[0]);
  expect(runScript).toHaveBeenCalledOnce();
  expect(result.businessResults).toContainEqual({ tool:'run_script',query:{ code:'input.costs.reduce((a,b)=>a+b,0)',input:{ costs:[7000,319] },saveFiles:false },data:{ value:7319,files:[] } });
});

it.each([false,true])('permits explicitly requested generated-file saves while preserving original notes (attached=%s)',async attached=>{
 const runScript=vi.fn(async()=>({outcome:'succeeded',saved:true,items:[{source:{kind:'file',id:'synthetic',revision:1}}]}));
 const source={id:'00000000-0000-4000-8000-000000000001',title:'Original',document:{type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'Original bytes'}]}]},revision:1,folderId:null,starred:false,createdAt:'',updatedAt:'',deletedAt:null};
 const model=fakeModel().respondWithTools([{name:'run_script',args:{code:'emitFile("result.html","text/html","safe")',input:null,saveFiles:true}}]).respond(new AIMessage('Saved result'));
 const bind=vi.spyOn(model,'bindTools');
 const result=await generateConversationReply({model,instruction:'根据所选笔记生成HTML文件并保存根目录。不要修改原笔记，不要加载外部资源。',history:[],note:attached?source:null,allowWorkspaceWrites:true,runScript});
 expect(runScript).toHaveBeenCalledOnce();expect(result.noteAction).toBeUndefined();
 if(attached) {const prompt=JSON.stringify(model.calls[0].messages[0].content);expect(prompt).toContain('Keep the original note unchanged');expect(prompt).not.toContain('Answer only; do not edit or propose');}
 const tools=bind.mock.calls[0][0].map(tool=>tool.name);for(const name of ['append_to_note','undo_note_append','propose_note_changes'])expect(tools).not.toContain(name);
 expect(result.businessResults).toContainEqual(expect.objectContaining({tool:'run_script',data:expect.objectContaining({saved:true})}));
 expect(source.document.content[0].content[0].text).toBe('Original bytes');
});

it.each(['只回答，不要写任何资料','只读，生成文件并保存','不要写任何资料，生成HTML并保存'])('does not weaken global no-write requests: %s',async instruction=>{
 const runScript=vi.fn(async()=>({saved:true}));
 const model=fakeModel().respondWithTools([{name:'run_script',args:{code:'1',input:null,saveFiles:true}}]).respond(new AIMessage('No save'));
 await generateConversationReply({model,instruction,history:[],note:null,allowWorkspaceWrites:true,runScript});expect(runScript).not.toHaveBeenCalled();
});

it('does not let a script save generated files without this turn workspace write grant',async () => {
  const runScript = vi.fn(async () => ({ value:null,files:[] }));
  const model = fakeModel().respondWithTools([{ name:'run_script',args:{ code:'emitFile("result.md","text/markdown","内容")',input:null,saveFiles:true } }]).respond(new AIMessage('需要写入授权。'));
  const result = await generateConversationReply({ model,instruction:'生成文件',history:[],note:null,runScript } as Parameters<typeof generateConversationReply>[0]);
  expect(runScript).not.toHaveBeenCalled();
  expect(result.businessResults).toContainEqual(expect.objectContaining({ tool:'run_script',data:expect.objectContaining({ outcome:'failed',code:'WORKSPACE_READ_ONLY' }) }));
});
