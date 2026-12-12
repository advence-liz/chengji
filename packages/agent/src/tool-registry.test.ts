import { expect,it } from 'vitest';
import { z } from 'zod';
import { ToolRegistry } from './tool-registry.ts';
const read={name:'read_note',description:'Read bounded content',schema:z.object({id:z.string()}).strict(),scope:'read' as const,defaultEnabled:true};
const write={...read,name:'edit_note',scope:'write' as const,requiredPermission:'workspace-write'};
it('validates unique registration before freezing startup registry',()=>{const r=new ToolRegistry();r.register(read);expect(()=>r.register(read)).toThrow();r.freeze();expect(()=>r.register(write)).toThrow();expect(r.list()).toHaveLength(1);});
it('never grants write permission via tool configuration and describes concrete schemas',()=>{const r=new ToolRegistry();r.register(read);r.register(write);r.freeze();expect(r.available().map(x=>x.name)).toEqual(['read_note']);expect(r.available({allowWrites:true,disabledTools:['edit_note']}).map(x=>x.name)).toEqual(['read_note']);expect(r.list()[0]!.schema.parse({id:'x'})).toEqual({id:'x'});expect(()=>r.available({disabledTools:['missing']})).toThrow();});
it('rejects incomplete names descriptions and write permissions',()=>{expect(()=>new ToolRegistry().register({...read,name:'../bad'})).toThrow();expect(()=>new ToolRegistry().register({...read,description:''})).toThrow();expect(()=>new ToolRegistry().register({...write,requiredPermission:undefined})).toThrow();});
