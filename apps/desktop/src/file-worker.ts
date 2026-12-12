import { LocalFileWorkspace } from '../../../packages/local-files/src/index.ts';
import { assertOperationId, assertRelativeFile, parseAgentRequest, parseDiscoveryRequest, parseFileProposal } from './security.ts';
import { discoverLocalFiles } from '../../../packages/agent/src/local-discovery.ts';
import { randomUUID } from 'node:crypto';
import { defaultRuntimeSnapshot, freezeRuntimeSnapshot } from '../../../packages/agent/src/runtime-config.ts';
import { agentPromptCatalog, agentToolRegistry, generateFileProposal } from '../../../packages/agent/src/index.ts';
import { createPrivateModel } from '../../../packages/agent/src/model.ts';
import type { AgentDiagnostic } from '../../../packages/agent/src/runtime-diagnostics.ts';
import type { FileRequest, FileResponse, FileWorkerMessage } from './contracts.ts';
import { z } from 'zod';

const root = process.argv[2];
const stateDir = process.argv[3];
if (!root || !stateDir || !process.send) throw new Error('本地文件进程必须由桌面应用启动');
const workspace = new LocalFileWorkspace(root, stateDir);
let sequence = Promise.resolve();
let activeRun: AbortController | undefined;
let activeBrowse: AbortController | undefined;
let browseEpoch = 0;
let generationEpoch = 0;
process.on('message', (message: FileRequest) => {
  if (message?.method === 'cancelBrowse' && Number.isSafeInteger(message.id)) {
    browseEpoch++; activeBrowse?.abort(new Error('目录浏览已取消，原文件未修改'));
    process.send?.({ id: message.id, ok: true, value: '' } satisfies FileResponse);
    return;
  }
  if (message?.method === 'cancel' && Number.isSafeInteger(message.id)) {
    generationEpoch++; activeRun?.abort(new Error('用户已取消 AI 生成；未应用任何修改'));
    process.send?.({ id: message.id, ok: true, value: '' } satisfies FileResponse);
    return;
  }
  const queuedBrowseEpoch = browseEpoch;
  const queuedGenerationEpoch = generationEpoch;
  sequence = sequence.then(async () => {
    if (!message || !Number.isSafeInteger(message.id)) return;
    let response: FileResponse;
    try {
      let value;
      switch (message.method) {
        case 'read': value = await workspace.read(assertRelativeFile(message.argument)); break;
        case 'browse': {
          if (queuedBrowseEpoch !== browseEpoch) throw new Error('目录浏览已取消');
          const input = z.object({ query: z.string().trim().max(200).optional(), content: z.boolean().optional() }).strict().parse(message.argument);
          const controller = new AbortController(); activeBrowse = controller;
          try { value = await workspace.browse({ ...input, signal: controller.signal }); }
          finally { activeBrowse = undefined; }
          break;
        }
        case 'propose': {
          const input = parseFileProposal(message.argument);
          value = await workspace.propose(input.path, input.text);
          break;
        }
        case 'discover': {
          if (queuedGenerationEpoch !== generationEpoch) throw new Error('目录 AI 检索已取消');
          const input = parseDiscoveryRequest(message.argument);
          const controller = new AbortController(); activeRun = controller;
          try {
            const snapshot=message.runtimeSnapshot ? freezeRuntimeSnapshot(message.runtimeSnapshot,agentPromptCatalog,agentToolRegistry) : defaultRuntimeSnapshot(agentPromptCatalog,agentToolRegistry);
            const requestId=z.string().uuid().parse(message.requestId ?? randomUUID());
            const observation={effectiveModel:snapshot.config.model,configVersion:snapshot.version,onDiagnostic:async(event:AgentDiagnostic)=>{process.send?.({kind:'diagnostic',requestId,event} satisfies FileWorkerMessage);}};
            const model = await createPrivateModel(snapshot.config); controller.signal.throwIfAborted();
            value = await discoverLocalFiles({ model, workspace, ...input, signal: controller.signal, promptSnapshot:snapshot.prompts,disabledTools:snapshot.disabledTools,contextBudget:snapshot.config,budgetMs:snapshot.config.interactiveBudgetMs,...observation });
          } finally { activeRun = undefined; }
          break;
        }
        case 'generate': {
          if (queuedGenerationEpoch !== generationEpoch) throw new Error('AI 提案已取消');
          const input = parseAgentRequest(message.argument);
          const controller = new AbortController(); activeRun = controller;
          try {
            const snapshot=message.runtimeSnapshot ? freezeRuntimeSnapshot(message.runtimeSnapshot,agentPromptCatalog,agentToolRegistry) : defaultRuntimeSnapshot(agentPromptCatalog,agentToolRegistry);
            const requestId=z.string().uuid().parse(message.requestId ?? randomUUID());
            const observation={effectiveModel:snapshot.config.model,configVersion:snapshot.version,onDiagnostic:async(event:AgentDiagnostic)=>{process.send?.({kind:'diagnostic',requestId,event} satisfies FileWorkerMessage);}};
            const model = await createPrivateModel(snapshot.config);
            controller.signal.throwIfAborted();
            value = await generateFileProposal({ model, workspace, ...input, signal: controller.signal, promptSnapshot:snapshot.prompts,disabledTools:snapshot.disabledTools,contextBudget:snapshot.config,budgetMs:snapshot.config.interactiveBudgetMs,...observation });
          } finally { activeRun = undefined; }
          break;
        }
        case 'accept': value = await workspace.accept(assertOperationId(message.argument)); break;
        case 'reject': value = await workspace.reject(assertOperationId(message.argument)); break;
        case 'restore': value = await workspace.restore(assertOperationId(message.argument)); break;
        default: throw new Error('不支持的本地文件操作');
      }
      response = { id: message.id, ok: true, value };
    } catch (error) { response = { id: message.id, ok: false, error: error instanceof Error ? error.message : '文件操作失败' }; }
    process.send?.(response);
  }).catch(() => { process.exitCode = 1; process.disconnect?.(); });
});
process.on('disconnect', () => process.exit());
