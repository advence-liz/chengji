import { randomUUID } from 'node:crypto';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { FastifyPluginAsync } from 'fastify';
import { classifyRequest } from '../../../packages/agent/src/triage.ts';
import { DomainError } from '../../../packages/core/src/index.ts';
import { triageInputSchema } from '../../../packages/core/src/triage.ts';
import type { ApiServices } from './app.ts';

type Options = {
  services: Pick<ApiServices, 'requireUser' | 'acquireAgentPermit' | 'requestSignal' | 'runtimeManagement'>;
  modelFactory: (config?: {provider:'anthropic'|'deepseek';model:string;maxOutputTokens?:number}) => Promise<BaseChatModel>;
};

export const triageRoutes: FastifyPluginAsync<Options> = async (app, { services, modelFactory }) => {
  app.post('/api/agents/triage', async (request, reply) => {
    const userId = await services.requireUser(request);
    const { text } = triageInputSchema.parse(request.body);
    const snapshot=services.runtimeManagement ? structuredClone(await services.runtimeManagement.snapshot(userId)) : undefined;
    if(snapshot?.disabledTools.includes('classify_request')) throw new DomainError('TOOL_DISABLED','分类工具已停用',403);
    const requestId=randomUUID();
    const disconnected = new AbortController();
    const requestSignal = services.requestSignal?.(request);
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(snapshot?.config.interactiveBudgetMs ?? 90_000), ...(requestSignal ? [requestSignal] : [])]);
    const cancel = () => { if (!reply.raw.writableEnded) disconnected.abort(); };
    reply.raw.once('close', cancel);
    if (reply.raw.destroyed) disconnected.abort();
    let rejectOnAbort!: () => void;
    const onAbort = new Promise<never>((_, reject) => { rejectOnAbort = () => reject(signal.reason); });
    signal.addEventListener('abort', rejectOnAbort, { once: true });
    try {
      signal.throwIfAborted();
      // End the response on time, but keep the permit until pending work settles.
      // Late acquisition or initialization never starts an agent.
      const work = (async () => {
        const release = await services.acquireAgentPermit(userId);
        try {
          signal.throwIfAborted();
          const model = snapshot ? await modelFactory(snapshot.config) : await modelFactory();
          signal.throwIfAborted();
          return await classifyRequest(model, text, signal, snapshot ? {promptSnapshot:snapshot.prompts,disabledTools:snapshot.disabledTools,contextBudget:snapshot.config,budgetMs:snapshot.config.interactiveBudgetMs,...services.runtimeManagement?.observation?.(userId,requestId,snapshot)} : {});
        } finally { await release(); }
      })();
      return await Promise.race([work, onAbort]);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new DomainError('TRIAGE_TIMEOUT', '分类超时，请重试。', 504);
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', rejectOnAbort);
      reply.raw.removeListener('close', cancel);
    }
  });
};
