import { DomainError } from '../../core/src/index.ts';
export type PromptDefinition={name:string;template:string;variables:string[];protectedPrefix:string};
export type PromptSnapshot={version:number;templates:Record<string,string>};
const placeholders=(template:string)=>[...template.matchAll(/\{\{([a-zA-Z][a-zA-Z0-9_]*)\}\}/g)].map(match=>match[1]!);
export class PromptCatalog {
 readonly definitions:readonly PromptDefinition[];
 constructor(definitions:PromptDefinition[]) {
   if(new Set(definitions.map(d=>d.name)).size!==definitions.length) throw new DomainError('DUPLICATE_PROMPT','提示词名称重复');
   this.definitions=Object.freeze(definitions.map(d=>Object.freeze({...d,variables:Object.freeze([...d.variables]) as unknown as string[]})));
   for(const d of definitions) if(!/^[a-z][a-z0-9_-]{0,79}$/.test(d.name)||!d.protectedPrefix.trim()||new Set(d.variables).size!==d.variables.length||d.variables.some(v=>!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(v))) throw new DomainError('INVALID_PROMPT','提示词定义无效');
   this.validate(Object.fromEntries(definitions.map(d=>[d.name,d.template])));
 }
 validate(templates:Record<string,string>):void {
   for(const [name,template] of Object.entries(templates)) {
     const definition=this.definitions.find(d=>d.name===name);
     if(!definition||typeof template!=='string'||!template.trim()||template.length>60_000) throw new DomainError('INVALID_PROMPT','提示词名称或内容无效');
     const slots=placeholders(template);
     if(slots.some(slot=>!definition.variables.includes(slot))||definition.variables.some(slot=>!slots.includes(slot))) throw new DomainError('PROMPT_VARIABLES','提示词变量不符合契约');
   }
 }
 snapshot(version=0,templates:Record<string,string>={}):PromptSnapshot {
   this.validate(templates);
   return Object.freeze({version,templates:Object.freeze(Object.fromEntries(this.definitions.map(d=>[d.name,templates[d.name]??d.template])))});
 }
 render(snapshot:PromptSnapshot,name:string,input:Record<string,string>):string {
   const definition=this.definitions.find(d=>d.name===name);
   if(!definition||!snapshot.templates[name]) throw new DomainError('UNKNOWN_PROMPT','提示词未注册');
   if(Object.keys(input).some(key=>!definition.variables.includes(key))||definition.variables.some(key=>typeof input[key]!=='string')) throw new DomainError('PROMPT_VARIABLES','提示词装配缺少变量或包含未声明变量');
   this.validate({[name]:snapshot.templates[name]!});
   return `${definition.protectedPrefix}\n\n${snapshot.templates[name]!.replace(/\{\{([a-zA-Z][a-zA-Z0-9_]*)\}\}/g,(_match,key:string)=>input[key]!)}`;
 }
}
