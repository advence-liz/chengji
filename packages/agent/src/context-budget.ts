import type { BaseMessage } from '@langchain/core/messages';
import type { ClientTool,ServerTool } from '@langchain/core/tools';
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import { createMiddleware } from 'langchain';
import { DomainError } from '../../core/src/index.ts';
export type ContextBudget={maxInputTokens?:number;maxOutputTokens?:number};
export function createContextBudget({maxInputTokens=128_000,maxOutputTokens=8192}:ContextBudget={}) {
  if(!Number.isSafeInteger(maxInputTokens)||maxInputTokens<1024||maxInputTokens>1_000_000||!Number.isSafeInteger(maxOutputTokens)||maxOutputTokens<1||maxOutputTokens>=maxInputTokens) throw new DomainError('INVALID_CONTEXT_BUDGET','模型上下文预算无效');
  const measure=(messages:BaseMessage[],system:unknown,availableTools:readonly(ClientTool|ServerTool)[]=[])=>{
    const definitions=availableTools.map(tool=>'schema' in tool?convertToOpenAITool(tool):tool);
    return Buffer.byteLength(JSON.stringify({system,messages:messages.map(message=>message.toJSON()),tools:definitions}),'utf8');
  };
  const fits=(messages:BaseMessage[],system:unknown,tools:readonly(ClientTool|ServerTool)[]=[])=>measure(messages,system,tools)+maxOutputTokens<=maxInputTokens;
  const check=(messages:BaseMessage[],system:unknown,tools:readonly(ClientTool|ServerTool)[]=[])=>{
    const bytes=measure(messages,system,tools);
    if(bytes+maxOutputTokens>maxInputTokens) throw new DomainError('CONTEXT_WINDOW_EXCEEDED',`本次模型输入超过可用上下文预算（输入上界 ${bytes}，输出预留 ${maxOutputTokens}，窗口 ${maxInputTokens}），请缩小资料范围或在下一轮继续。原始资料和历史未删除。`,413);
  };
  return {measure,fits,check};
}
export function contextFragment(text:string,fits:(fragment:string)=>boolean,check:(fragment:string)=>void):string {
  let lower=0;let upper=Math.min(24_000,text.length);
  while(lower<upper){const length=Math.ceil((lower+upper)/2);if(fits(text.slice(0,length)))lower=length;else upper=length-1;}
  if(lower&&lower<text.length&&/[\uD800-\uDBFF]/.test(text[lower-1])&&/[\uDC00-\uDFFF]/.test(text[lower]))lower--;
  if(!lower){lower=text.codePointAt(0)!>0xffff?2:1;check(text.slice(0,lower));}
  return text.slice(0,lower);
}
export function contextBudgetMiddleware({systemPrompt,tools,...config}:{systemPrompt:string;tools:readonly(ClientTool|ServerTool)[]}&ContextBudget) {
  const {check}=createContextBudget(config);
  return createMiddleware({name:'context_window_budget',beforeModel:state=>{check(state.messages,systemPrompt,tools);},wrapModelCall:(request,handler)=>{check(request.messages,request.systemMessage.toJSON(),request.tools);return handler(request);}});
}
