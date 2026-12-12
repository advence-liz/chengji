import Fastify from 'fastify';
import { fakeModel } from '@langchain/core/testing';
import { AIMessage } from '@langchain/core/messages';
import { expect, it, vi } from 'vitest';
import { textToDocument, type Note } from '../../../packages/core/src/index.ts';
import type { ApiServices } from './app.ts';
import { registerAgentRoutes } from './agent-routes.ts';
import { localAgentPermit } from './agent-permit.ts';

const note: Note = { id: 'a1738448-1403-49e8-9526-a3eeb72c9fa1', title: '旅程', document: textToDocument('原内容'), revision: 4, folderId: null, starred: false, createdAt: '', updatedAt: '', deletedAt: null };
it('applies the 90-second deadline and releases the permit without saving an aborted proposal', async () => {
  const app = Fastify();
  const release = vi.fn(async () => undefined);
  const acquireAgentPermit = vi.fn(async () => release);
  const createProposal = vi.fn();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort(new DOMException('Timed out', 'TimeoutError')));
  const services = { pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) }, requireUser: async () => 'personal-user', getNote: async () => note, acquireAgentPermit, createProposal } as unknown as ApiServices;
  try {
    await registerAgentRoutes(app, services, async () => fakeModel());
    const response = await app.inject({ method: 'POST', url: `/api/notes/${note.id}/agent`, payload: { instruction: '补充计划' } });
    expect(response.statusCode).toBe(500);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(90_000);
    expect(acquireAgentPermit).toHaveBeenCalledExactlyOnceWith('personal-user');
    expect(release).toHaveBeenCalledOnce();
    expect(createProposal).not.toHaveBeenCalled();
  } finally { timeout.mockRestore(); await app.close(); }
});
it('sends a model tool proposal to the normal versioned proposal service without editing the note', async () => {
  const app = Fastify();
  const proposals: unknown[] = [];
  const services = { pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) },
    acquireAgentPermit: localAgentPermit(),
    requireUser: async () => 'personal-user',
    getNote: async () => note,
    createProposal: async (_user: string, _id: string, input: unknown) => { proposals.push(input); return { id: 'proposal', ...(input as object), status: 'pending' }; },
  } as unknown as ApiServices;
  const model = fakeModel().respondWithTools([{ name: 'propose_note_changes', args: { title: '旅程', document: textToDocument('新内容'), summary: '补充计划' }, id: 'call-1' }]).respond(new AIMessage('待确认'));
  try {
    await registerAgentRoutes(app, services, async () => model);
    const response = await app.inject({ method: 'POST', url: `/api/notes/${note.id}/agent`, payload: { instruction: '补充计划' } });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ status: 'pending', baseRevision: 4 });
    expect(proposals).toHaveLength(1);
    expect(note.document).toEqual(textToDocument('原内容'));
  } finally { await app.close(); }
});
it('returns the explicit disabled-model response instead of fabricating a proposal', async () => {
  const app = Fastify();
  app.setErrorHandler((error: Error & { status?: number; code?: string }, _request, reply) => reply.code(error.status ?? 500).send({ error: error.message, code: error.code }));
  const services = { pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) }, requireUser: async () => 'personal-user', getNote: async () => note } as unknown as ApiServices;
  try {
    await registerAgentRoutes(app, services, async () => { throw Object.assign(new Error('模型未启用'), { status: 503, code: 'MODEL_DISABLED' }); });
    const response = await app.inject({ method: 'POST', url: `/api/notes/${note.id}/agent`, payload: { instruction: '补充计划' } });
    expect(response.statusCode).toBe(503); expect(response.json().code).toBe('MODEL_DISABLED');
  } finally { await app.close(); }
});
