import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { LocalFileWorkspace } from '../../../packages/local-files/src/index.ts';
import { agentPromptCatalog, agentToolRegistry, generateFileProposal } from '../../../packages/agent/src/index.ts';
import { DomainError } from '../../../packages/core/src/index.ts';
import { defaultRuntimeSnapshot, freezeRuntimeSnapshot } from '../../../packages/agent/src/runtime-config.ts';
import { createPrivateModel } from '../../../packages/agent/src/model.ts';
import type { AgentDiagnostic } from '../../../packages/agent/src/runtime-diagnostics.ts';

export async function runCliFileAgent(input:{workspace:LocalFileWorkspace;path:string;instruction:string;runtimeSnapshot?:unknown;onDiagnostic?:(event:AgentDiagnostic)=>Promise<void>},modelFactory:(config?:Parameters<typeof createPrivateModel>[0])=>Promise<BaseChatModel>=createPrivateModel) {
 const snapshot=input.runtimeSnapshot ? freezeRuntimeSnapshot(input.runtimeSnapshot,agentPromptCatalog,agentToolRegistry) : defaultRuntimeSnapshot(agentPromptCatalog,agentToolRegistry);
 if(snapshot.disabledTools.includes('propose_file_changes')) throw new DomainError('TOOL_DISABLED','原文件提案工具已停用',403);
 return generateFileProposal({model:await modelFactory(snapshot.config),workspace:input.workspace,path:input.path,instruction:input.instruction,promptSnapshot:snapshot.prompts,disabledTools:snapshot.disabledTools,contextBudget:snapshot.config,budgetMs:snapshot.config.interactiveBudgetMs,effectiveModel:snapshot.config.model,configVersion:snapshot.version,onDiagnostic:input.onDiagnostic});
}
