import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { expect, it, vi } from 'vitest';
import { agentPromptCatalog } from './index.ts';
import { classifyRequest } from './triage.ts';
import { discoverLocalFiles } from './local-discovery.ts';
import { LocalFileWorkspace } from '../../local-files/src/index.ts';
import type { AgentDiagnostic } from './runtime-diagnostics.ts';

it('triage honors a frozen named prompt, final disables and actual model usage', async () => {
 const events: AgentDiagnostic[]=[];
 const options={promptSnapshot:agentPromptCatalog.snapshot(3,{triage:'PINNED_TRIAGE {{policy}}'}),disabledTools:[],effectiveModel:'test-model',configVersion:3,onDiagnostic:async(event:AgentDiagnostic)=>{events.push(event);}};
 const model=fakeModel().respond(new AIMessage({content:'',usage_metadata:{input_tokens:17,output_tokens:5,total_tokens:22},tool_calls:[{id:'classify-1',name:'classify_request',args:{category:'support',priority:'normal',summary:'Question'}}]}));
 await classifyRequest(model,'Question',undefined,options);
 expect(JSON.stringify(model.calls[0].messages[0].content)).toContain('PINNED_TRIAGE');
 expect(events).toContainEqual(expect.objectContaining({stage:'model',inputTokens:17,outputTokens:5,model:'test-model',configVersion:3}));
 const disabled=fakeModel().respond(new AIMessage('Not reached'));
 await expect(classifyRequest(disabled,'Question',undefined,{...options,disabledTools:['classify_request']})).rejects.toHaveProperty('code','TOOL_DISABLED');
 expect(disabled.callCount).toBe(0);
});

it('authorized local discovery applies named snapshots and exposes only final enabled tools',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'notes-managed-local-')); const root=join(directory,'root'); await mkdir(root); await writeFile(join(root,'a.md'),'synthetic');
 try {
 const model=fakeModel().respond(new AIMessage('Done')); const bind=vi.spyOn(model,'bindTools');
 const options={model,workspace:new LocalFileWorkspace(root,join(directory,'state')),instruction:'Find sources',allowProposals:true,promptSnapshot:agentPromptCatalog.snapshot(4,{'local-discovery':'PINNED_LOCAL {{policy}}'}),disabledTools:['propose_local_file','read_local_file']};
 await discoverLocalFiles(options);
 expect(bind.mock.calls[0][0].map(tool=>tool.name)).toEqual(['browse_local_files']);
 expect(JSON.stringify(model.calls[0].messages[0].content)).toContain('PINNED_LOCAL');
 expect(JSON.stringify(model.calls[0].messages[0].content)).toContain('explicitly authorized local root');
 } finally {await rm(directory,{recursive:true,force:true});}
});
