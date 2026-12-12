import { expect,it,vi } from 'vitest';
import { createWorkspaceTools } from './workspace-tools.ts';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { fakeModel } from '@langchain/core/testing';
import { AIMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { generateConversationReply, authorizedAgentTools, agentPromptCatalog } from './index.ts';

it.each([false, true])('omits globally disabled delegation from the actual model (durable=%s)', async durable => {
  const model = fakeModel().respond(new AIMessage('Done')); const bind = vi.spyOn(model, 'bindTools');
  await generateConversationReply({ model, note: null, history: [], instruction: 'Answer', disabledTools: ['delegate_task'], ...(durable ? { durable: { checkpointer: new MemorySaver(), threadId: 'disabled-delegation' } } : {}) });
  expect(bind.mock.calls.flatMap(([tools]) => tools.map(entry => entry.name))).not.toContain('delegate_task');
});

it('uses the current protected Worker policy when a persisted snapshot predates Worker prompts', async () => {
  const templates = { ...agentPromptCatalog.snapshot().templates }; delete templates.worker;
  const model = fakeModel().respondWithTools([{ name: 'delegate_task', args: { task: 'Analyze explicit context', context: 'facts' } }]).respond(new AIMessage('Worker facts')).respond(new AIMessage('Summary'));
  const result = await generateConversationReply({ model, note: null, history: [], instruction: 'Answer', promptSnapshot: { version: 3, templates } });
  expect(result.content).toBe('Summary');
  expect(JSON.stringify(model.calls[1].messages)).toContain('read-only research Worker');
});

it('rejects an SDK-style ephemeral read_file path contract masquerading as private workspace source IDs',()=>{
 const ephemeral=tool(()=> 'not reached',{name:'read_file',description:'Read ephemeral file by path',schema:z.object({path:z.string()}).strict()});
 expect(()=>authorizedAgentTools([ephemeral])).toThrowError(expect.objectContaining({code:'TOOL_CONTRACT_MISMATCH'}));
});

it.each([false,true])('uses final authorized tools for Skill compatibility (durable=%s)',async durable=>{
 const model=fakeModel().respond(new AIMessage('Not reached'));
 const input={model,note:null,history:[],instruction:'Answer only',workspace:{execute:async()=>({})},allowWorkspaceWrites:true,selectedSkill:{name:'edit',instructions:'Edit note',requiresTools:['edit_note']},...(durable?{durable:{checkpointer:new MemorySaver(),threadId:'test'}}:{})};
 await expect(generateConversationReply(input)).rejects.toHaveProperty('code','SKILL_INCOMPATIBLE');
 expect(model.callCount).toBe(0);
});

it('accepts globally disabled non-workspace tools without workspace registry rejection',async()=>{
 const model=fakeModel().respond(new AIMessage('Done'));
 await expect(generateConversationReply({model,note:null,history:[],instruction:'Answer',workspace:{execute:async()=>({})},disabledTools:['run_script','ask_user']})).resolves.toHaveProperty('content','Done');
});
it('does not expose a disabled workspace tool even with write permission',()=>{const options={workspace:{execute:async()=>({})},signal:new AbortController().signal,businessResults:[],allowWrites:true,disabledTools:['read_note','edit_note']};const tools=createWorkspaceTools(options);expect(tools.map(tool=>tool.name)).not.toContain('read_note');expect(tools.map(tool=>tool.name)).not.toContain('edit_note');expect(tools.map(tool=>tool.name)).toContain('list_notes');});
