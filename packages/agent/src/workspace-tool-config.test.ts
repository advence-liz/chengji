import { expect,it } from 'vitest';
import { createWorkspaceTools } from './workspace-tools.ts';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { fakeModel } from '@langchain/core/testing';
import { AIMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { generateConversationReply, authorizedAgentTools } from './index.ts';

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
