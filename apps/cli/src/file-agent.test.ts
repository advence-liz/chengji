import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { expect,it,vi } from 'vitest';
import { agentPromptCatalog } from '../../../packages/agent/src/index.ts';
import { defaultRuntimeConfig } from '../../../packages/agent/src/runtime-config.ts';
import type { AgentDiagnostic } from '../../../packages/agent/src/runtime-diagnostics.ts';
import { LocalFileWorkspace } from '../../../packages/local-files/src/index.ts';
import { runCliFileAgent } from './file-agent.ts';

it('CLI pins governed model/tools/prompt and emits actual sanitized usage without changing original bytes',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'notes-cli-managed-'));const root=join(directory,'root');await mkdir(root);await writeFile(join(root,'source.md'),'PRIVATE_SOURCE');
 try {
 const model=fakeModel().respond(new AIMessage({content:'',usage_metadata:{input_tokens:17,output_tokens:5,total_tokens:22},tool_calls:[{id:'proposal-1',name:'propose_file_changes',args:{after:'PRIVATE_CANDIDATE'}}]})).respond(new AIMessage('Review'));
 const factory=vi.fn(async()=>model);const events:AgentDiagnostic[]=[];
 const snapshot={version:9,config:{...defaultRuntimeConfig,model:'cli-test-model'},disabledTools:[],prompts:agentPromptCatalog.snapshot(9,{proposal:'PINNED_CLI'})};
 const input={workspace:new LocalFileWorkspace(root,join(directory,'state')),path:'source.md',instruction:'PRIVATE_INSTRUCTION',runtimeSnapshot:snapshot,onDiagnostic:async(event:AgentDiagnostic)=>{events.push(event);}};
 await runCliFileAgent(input,factory);
 expect(factory).toHaveBeenCalledExactlyOnceWith(snapshot.config);
 expect(JSON.stringify(model.calls[0].messages[0].content)).toContain('PINNED_CLI');
 expect(events).toContainEqual(expect.objectContaining({stage:'model',inputTokens:17,outputTokens:5,model:'cli-test-model',configVersion:9}));
 expect(JSON.stringify(events)).not.toMatch(/PRIVATE_/);expect(await readFile(join(root,'source.md'),'utf8')).toBe('PRIVATE_SOURCE');
 factory.mockClear();await expect(runCliFileAgent({...input,runtimeSnapshot:{...snapshot,disabledTools:['propose_file_changes']}},factory)).rejects.toHaveProperty('code','TOOL_DISABLED');expect(factory).not.toHaveBeenCalled();
 }finally{await rm(directory,{recursive:true,force:true});}
});
