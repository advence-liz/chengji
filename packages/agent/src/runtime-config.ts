import { z } from 'zod';
import { DomainError } from '../../core/src/index.ts';
import type { PromptCatalog, PromptSnapshot } from './prompt-catalog.ts';
import type { ToolRegistry } from './tool-registry.ts';

export const runtimeConfigSchema=z.object({provider:z.enum(['anthropic','deepseek']),model:z.string().trim().min(1).max(120).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/),interactiveBudgetMs:z.number().int().min(10_000).max(1_800_000),backgroundBudgetMs:z.number().int().min(10_000).max(1_800_000),maxInputTokens:z.number().int().min(1024).max(200_000),maxOutputTokens:z.number().int().min(256).max(32_768)}).strict().refine(config=>config.maxOutputTokens<config.maxInputTokens,{path:['maxOutputTokens'],message:'输出预留必须小于模型上下文窗口'});
export type RuntimeConfig=z.infer<typeof runtimeConfigSchema>;
export type RuntimeSnapshot={version:number;config:RuntimeConfig;disabledTools:string[];prompts:PromptSnapshot};
export const defaultRuntimeConfig:RuntimeConfig={provider:'deepseek',model:'deepseek-flash',interactiveBudgetMs:90_000,backgroundBudgetMs:600_000,maxInputTokens:64_000,maxOutputTokens:8192};
const snapshotSchema=z.object({version:z.number().int().min(0),config:runtimeConfigSchema,disabledTools:z.array(z.string().regex(/^[a-z][a-z0-9_]{0,79}$/)).max(100).refine(names=>new Set(names).size===names.length),prompts:z.object({version:z.number().int().min(0),templates:z.record(z.string(),z.string().max(60_000))}).strict()}).strict();
/** Validate untrusted IPC/CLI input and freeze a non-sensitive run snapshot. */
export function freezeRuntimeSnapshot(input:unknown,catalog:PromptCatalog,registry:ToolRegistry):RuntimeSnapshot {
 const snapshot=snapshotSchema.parse(input);
 if(snapshot.prompts.version!==snapshot.version) throw new DomainError('RUNTIME_VERSION_CONFLICT','提示词与运行配置版本不一致',409);
 registry.available({allowWrites:true,disabledTools:snapshot.disabledTools});
 return Object.freeze({version:snapshot.version,config:Object.freeze(snapshot.config),disabledTools:Object.freeze(snapshot.disabledTools) as unknown as string[],prompts:catalog.snapshot(snapshot.version,snapshot.prompts.templates)});
}
export function defaultRuntimeSnapshot(catalog:PromptCatalog,registry:ToolRegistry,environment:NodeJS.ProcessEnv=process.env):RuntimeSnapshot {
 const provider=environment.AI_NOTES_MODEL_PROVIDER==='deepseek'?'deepseek':'anthropic';
 return freezeRuntimeSnapshot({version:0,config:{...defaultRuntimeConfig,provider,model:environment.AI_NOTES_MODEL?.trim()||(provider==='deepseek'?'deepseek-flash':'claude-opus-5-5')},disabledTools:[],prompts:catalog.snapshot()},catalog,registry);
}
