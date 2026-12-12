import {expect,it,vi} from 'vitest';
import {AIMessage} from '@langchain/core/messages';
import {fakeModel} from '@langchain/core/testing';
import {MemorySaver} from '@langchain/langgraph';
import {randomUUID} from 'node:crypto';
import {documentNodeTypes, documentSchema, textToDocument, type Note} from '../../core/src/index.ts';
import {generateConversationReply} from './index.ts';
import {workspaceToolRegistry} from './workspace-tools.ts';
import {modelDocumentSchema} from './model-document.ts';
import {z} from 'zod';
import {agentToolRegistry} from './index.ts';

const node={type:'bulletList',content:[{type:'listItem',content:[{type:'paragraph',content:[{type:'text',text:'synthetic indoor plan'}]}]}]};
const document={type:'doc',content:[node]};
const alias={...document,content:[{...node,type:'bullet_list',content:[{...node.content[0],type:'list_item'}]}]};
const id='6ba7b810-9dad-41d1-80b4-00c04fd430c8';
function schema(name:string){const value=agentToolRegistry.list().find(item=>item.name===name);if(!value)throw new Error('Missing existing tool');return value.schema;}

it.each([false,true])('keeps a 25k note within 64k/8192 with the complete enabled tool set (durable=%s)', async durable => {
 const note:Note={id,title:'Example',document:textToDocument('a'.repeat(25000)),revision:1,folderId:null,starred:false,createdAt:'',updatedAt:'',deletedAt:null};
 const original=structuredClone(note);
 const model=fakeModel().respond(new AIMessage('Synthetic completed response'));
 const bind=vi.spyOn(model,'bindTools');
 const result=await generateConversationReply({model,note,instruction:'Summarize the attached note',history:[],searchMemories:async()=>[],workingState:{summary:'',conditions:{},progress:null,recent:[],throughMessageId:null},allowWorkspaceWrites:true,workspace:{execute:async()=>({})},runScript:async()=>null,onEvent:async()=>undefined,maxInputTokens:64000,maxOutputTokens:8192,...(durable?{durable:{checkpointer:new MemorySaver(),threadId:randomUUID()}}:{})});
 expect(result.content).toBe('Synthetic completed response');
 expect(note).toEqual(original);
 expect(model.callCount).toBe(1);
 const bound=bind.mock.calls.flatMap(([tools])=>tools);
 const names=bound.map(tool=>tool.name);
 for(const entry of bound) if ('schema' in entry && entry.schema instanceof z.ZodObject) expect(z.toJSONSchema(entry.schema),`Registry contract ${entry.name}`).toEqual(z.toJSONSchema(schema(entry.name))); 
 for(const name of [...workspaceToolRegistry.list().map(tool=>tool.name),'update_task_plan','append_to_note','propose_note_changes','undo_note_append','run_script','update_working_state','suggest_personal_memory','search_personal_memories']) expect(names).toContain(name);
});

it('expresses deeply nested valid nodes but rejects invalid deeper nodes through full core validation',()=>{
 let block={type:'paragraph',content:[{type:'text',text:'deep'}]} as Note['document'];
 for(let depth=0;depth<8;depth++) block={type:'blockquote',content:[block]};
 const doc={type:'doc',content:[block]};
 expect(documentSchema.safeParse(doc).success).toBe(true);
 expect(modelDocumentSchema.safeParse(doc).success).toBe(true);
 const invalid=structuredClone(doc);
 let child=invalid.content[0];for(let depth=0;depth<8;depth++)child=child.content![0];
 child.type='bullet_list';
 expect(modelDocumentSchema.safeParse(invalid).success).toBe(false);
 const tooDeep=structuredClone(doc);let nested=tooDeep.content[0];for(let depth=0;depth<70;depth++){nested.content=[{type:'blockquote',content:[]}];nested=nested.content[0];}
 expect(modelDocumentSchema.safeParse(tooDeep).success).toBe(false);
});
it.each(['propose_note_changes','append_to_note','create_note'])('%s advertises the exact doc root and rejects unsupported list aliases before staging',name=>{
 const input={document,...(name==='append_to_note'?{summary:'synthetic'}:name==='create_note'?{title:'synthetic'}:{title:'synthetic',summary:'synthetic'})};
 const contract=schema(name);
 expect(contract.safeParse(input).success).toBe(true);
 expect(contract.safeParse({...input,document:alias}).success).toBe(false);
 const json=z.toJSONSchema(contract);
 expect(json.properties?.document).toMatchObject({type:'object',properties:{type:{const:'doc'}}});
 const advertisedDocument=json.properties?.document as {properties?:{content?:{description?:string}}};
 for(const type of documentNodeTypes) expect(advertisedDocument.properties?.content?.description).toContain(type);
 const encoded=JSON.stringify(json);
 expect(encoded).toContain('bulletList');expect(encoded).toContain('listItem');
 expect(encoded).not.toContain('"$ref"');expect(encoded.length).toBeLessThan(20_000);
});
it.each(['propose_selected_changes','edit_note'])('%s uses the same node-name contract for selected replacement blocks',name=>{
 const input=name==='edit_note'?{id,baseRevision:1,edits:[{path:[0],before:node,after:[node]}]}:{summary:'synthetic',edits:[{path:[0],after:[node]}]};
 expect(schema(name).safeParse(input).success).toBe(true);
 expect(schema(name).safeParse({...input,edits:[{...input.edits[0],after:alias.content}]}).success).toBe(false);
});
