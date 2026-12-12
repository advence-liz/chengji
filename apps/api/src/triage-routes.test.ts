import Fastify from 'fastify';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { expect, it, vi } from 'vitest';
import { DomainError } from '../../../packages/core/src/index.ts';
import { triageRoutes } from './triage-routes.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it('ends a timed-out response promptly but holds its permit until pending model initialization settles', async () => {
  const app = Fastify();
  const controller = new AbortController();
  const model = fakeModel().respond(new AIMessage('Must not be invoked'));
  const bindTools = vi.spyOn(model, 'bindTools');
  const started = deferred<void>();
  const factory = deferred<typeof model>();
  const release = vi.fn(async () => {});
  app.setErrorHandler((error, _request, reply) => reply.code(error instanceof DomainError ? error.status : 500).send({}));
  app.register(triageRoutes, {
    services: { requireUser: async () => 'test-user', acquireAgentPermit: async () => release, requestSignal: () => controller.signal },
    modelFactory: () => { started.resolve(); return factory.promise; },
  });
  try {
    const response = app.inject({ method: 'POST', url: '/api/agents/triage', payload: { text: 'A request' } });
    await started.promise;
    controller.abort(new DOMException('test timeout', 'TimeoutError'));
    const pending = Symbol('response still pending');
    const outcome = await Promise.race([response, new Promise<typeof pending>(resolve => setTimeout(resolve, 250, pending))]);
    expect(outcome).not.toBe(pending);
    if (outcome === pending) return;
    expect(outcome.statusCode).toBe(504);
    expect(release).not.toHaveBeenCalled();
    factory.resolve(model);
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
    expect(bindTools).not.toHaveBeenCalled();
  } finally { factory.resolve(model); await app.close(); }
});
