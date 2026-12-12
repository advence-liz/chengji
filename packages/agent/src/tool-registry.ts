import { z } from 'zod';
import { DomainError } from '../../core/src/index.ts';
export type ToolDescriptor = { name:string; description:string; schema:z.ZodObject; scope:'read'|'write'; requiredPermission?:string; defaultEnabled:boolean };
export class ToolRegistry {
  private readonly tools=new Map<string,ToolDescriptor>();
  private frozen=false;
  register(descriptor:ToolDescriptor):void {
    if(this.frozen) throw new DomainError('TOOL_REGISTRY_FROZEN','工具目录已冻结');
    if(!/^[a-z][a-z0-9_]{0,79}$/.test(descriptor.name)||!descriptor.description.trim()||!(descriptor.schema instanceof z.ZodObject)||!['read','write'].includes(descriptor.scope)||typeof descriptor.defaultEnabled!=='boolean'||descriptor.scope==='write'&&!descriptor.requiredPermission) throw new DomainError('INVALID_TOOL_DESCRIPTOR','工具定义缺少有效契约');
    if(this.tools.has(descriptor.name)) throw new DomainError('DUPLICATE_TOOL','工具名不能重复');
    this.tools.set(descriptor.name,Object.freeze({...descriptor}));
  }
  freeze():this { this.frozen=true;return this; }
  list():ToolDescriptor[] { return [...this.tools.values()]; }
  available({allowWrites=false,disabledTools=[]}:{allowWrites?:boolean;disabledTools?:string[]}={}):ToolDescriptor[] {
    if(disabledTools.some(name=>!this.tools.has(name))) throw new DomainError('UNKNOWN_TOOL','配置包含未注册工具');
    return this.list().filter(tool=>tool.defaultEnabled&&!disabledTools.includes(tool.name)&&(tool.scope==='read'||allowWrites));
  }
  metadata(options:{allowWrites?:boolean;disabledTools?:string[]}={}) { const available=new Set(this.available(options).map(tool=>tool.name)); return this.list().map(({schema,...tool})=>({...tool,inputSchema:z.toJSONSchema(schema),available:available.has(tool.name),disabledReason:available.has(tool.name)?null:options.disabledTools?.includes(tool.name)?'disabled':tool.scope==='write'&&!options.allowWrites?'permission-required':'disabled-by-default'})); }
}
