import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { expect,it,vi } from 'vitest';
import * as runtime from './runtime.ts';
import { generateConversationReply, agentPromptCatalog } from './index.ts';
it('protects schedule recommendation verification even under a custom conversation template',async()=>{
 const invoke=vi.spyOn(runtime,'invokeAgent').mockResolvedValue('已复核');
 try{
  await generateConversationReply({model:fakeModel().respond(new AIMessage('Unused')),instruction:'给出不冲突的时间调整建议',note:null,history:[],promptSnapshot:agentPromptCatalog.snapshot(1,{conversation:'{{policy}}\nAnswer concisely.'})});
  const policy=invoke.mock.calls[0][0].systemPrompt;
  expect(policy).toContain('max(start) < min(end)');
  expect(policy).toContain('every retained or changed activity');
  expect(policy).toContain('Never invent source activities');
  expect(policy).toContain('unchecked suggestion conflict-free');
 }finally{invoke.mockRestore();}
});
