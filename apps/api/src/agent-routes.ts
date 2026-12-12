import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { z } from 'zod';
import { DomainError } from '../../../packages/core/src/index.ts';
import { generateNoteProposal } from '../../../packages/agent/src/index.ts';
import { createPrivateModel } from '../../../packages/agent/src/model.ts';
import type { ApiServices } from './app.ts';
import { registerConversationRoutes } from './conversation-routes.ts';
import { triageRoutes } from './triage-routes.ts';
import { registerSelectionProposalRoutes } from './selection-proposals.ts';
import { generateSelectionProposal } from '../../../packages/agent/src/selection-proposal.ts';

export async function registerAgentRoutes(app: FastifyInstance, services: ApiServices, modelFactory: (config?: Parameters<typeof createPrivateModel>[0]) => Promise<BaseChatModel> = createPrivateModel) {
  registerConversationRoutes(app, services, modelFactory);
  await registerSelectionProposalRoutes(app, services, async ({ runtimeConfig, ...input }) => {
    const model = runtimeConfig ? await modelFactory(runtimeConfig) : await modelFactory();
    input.signal.throwIfAborted();
    return generateSelectionProposal({ model, ...input });
  });
  app.register(triageRoutes, { services, modelFactory });
  app.post('/api/notes/:id/agent', async (request, reply) => {
    const userId = await services.requireUser(request);
    const noteId = z.string().uuid().parse((request.params as { id: string }).id);
    const { instruction } = z.object({ instruction: z.string().trim().min(1).max(8000) }).strict().parse(request.body);
    const note = await services.getNote(userId, noteId);
    const runtimeSnapshot = services.runtimeManagement ? structuredClone(await services.runtimeManagement.snapshot(userId)) : undefined;
    if (runtimeSnapshot?.disabledTools.includes('propose_note_changes')) throw new DomainError('TOOL_DISABLED', '笔记提案工具已停用，未生成修改提案', 403);
    const model = runtimeSnapshot ? await modelFactory(runtimeSnapshot.config) : await modelFactory();
    const requestId=randomUUID();
    const release = await services.acquireAgentPermit(userId);
    const abort = new AbortController();
    const requestSignal = services.requestSignal?.(request);
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(runtimeSnapshot?.config.interactiveBudgetMs ?? 90_000), ...(requestSignal ? [requestSignal] : [])]);
    const cancel = () => { if (!reply.raw.writableEnded) abort.abort(); };
    reply.raw.once('close', cancel);
    if (reply.raw.destroyed) abort.abort();
    try {
      signal.throwIfAborted();
      const generated = await generateNoteProposal({ model, note, instruction, signal, promptSnapshot: runtimeSnapshot?.prompts, contextBudget: runtimeSnapshot ? { maxInputTokens: runtimeSnapshot.config.maxInputTokens, maxOutputTokens: runtimeSnapshot.config.maxOutputTokens } : undefined, budgetMs: runtimeSnapshot?.config.interactiveBudgetMs, disabledTools:runtimeSnapshot?.disabledTools, ...(runtimeSnapshot ? services.runtimeManagement?.observation?.(userId,requestId,runtimeSnapshot) : {}) });
      signal.throwIfAborted();
      const proposal = await services.createProposal(userId, noteId, generated);
      return reply.code(201).send(proposal);
    } finally {
      reply.raw.removeListener('close', cancel);
      await release();
    }
  });
}
