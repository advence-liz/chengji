import { randomUUID } from 'node:crypto';
import { mkdtemp,mkdir,writeFile,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { expect,it } from 'vitest';
import { textToDocument,type Note } from '../../core/src/index.ts';
import { LocalFileWorkspace } from '../../local-files/src/index.ts';
import { agentPromptCatalog,generateNoteProposal,generateFileProposal } from './index.ts';
const note:Note={id:randomUUID(),title:'Original',document:textToDocument('Original'),revision:1,folderId:null,starred:false,createdAt:'',updatedAt:'',deletedAt:null};
it('forwards a pinned named proposal Prompt to note proposal model execution',async()=>{const promptSnapshot=agentPromptCatalog.snapshot(7,{proposal:'PINNED_NOTE_PROPOSAL'});const model=fakeModel().respond(new AIMessage({content:'',tool_calls:[{id:'proposal',name:'propose_note_changes',args:{title:'Candidate',document:textToDocument('Candidate'),summary:'Candidate only'}}]})).respond(new AIMessage('Review'));const result=await generateNoteProposal({model,note,instruction:'Propose edit',promptSnapshot});expect(result.baseRevision).toBe(1);expect(JSON.stringify(model.calls[0].messages[0].content)).toContain('PINNED_NOTE_PROPOSAL');expect(JSON.stringify(model.calls[0].messages[0].content)).toContain('No source file or note is writable');});
it('forwards the same named proposal snapshot to local-file proposal without changing original bytes',async()=>{const directory=await mkdtemp(join(tmpdir(),'ai-notes-proposal-prompt-'));const root=join(directory,'root');await mkdir(root);await writeFile(join(root,'source.md'),'original');try{const workspace=new LocalFileWorkspace(root,join(directory,'history'));const promptSnapshot=agentPromptCatalog.snapshot(8,{proposal:'PINNED_FILE_PROPOSAL'});const model=fakeModel().respond(new AIMessage({content:'',tool_calls:[{id:'proposal',name:'propose_file_changes',args:{after:'candidate'}}]})).respond(new AIMessage('Review'));await generateFileProposal({model,workspace,path:'source.md',instruction:'Propose edit',promptSnapshot});expect(JSON.stringify(model.calls[0].messages[0].content)).toContain('PINNED_FILE_PROPOSAL');expect(await readFile(join(root,'source.md'),'utf8')).toBe('original');}finally{await rm(directory,{recursive:true,force:true});}});

it('rejects a disabled direct proposal before any model execution',async()=>{const model=fakeModel().respond(new AIMessage('Must not run'));await expect(generateNoteProposal({model,note,instruction:'Propose',disabledTools:['propose_note_changes']})).rejects.toHaveProperty('code','TOOL_DISABLED');expect(model.callCount).toBe(0);});
