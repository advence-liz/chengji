import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { DomainError, type Note } from '../../../packages/core/src/index.ts';
import { selectionRequestSchema, validateSelectionChanges, type SelectionChanges, type SelectionGeneration } from '../../../packages/agent/src/selection-proposal.ts';
import type { ApiServices } from './app.ts';
import { mapNote, NotesStore, transaction } from './store.ts';
import { selectedDocument } from './workspace-mutations.ts';
import type { RuntimeConfig } from './runtime-management.ts';

export async function migrateSelectionProposals(pool: Pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS selection_proposals (
    id uuid PRIMARY KEY, user_id text NOT NULL, note_id uuid NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    base_revision integer NOT NULL, edits jsonb NOT NULL, summary text NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted')),
    accepted_note jsonb, created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now()+interval '1 day'
  ); CREATE INDEX IF NOT EXISTS selection_proposals_user_idx ON selection_proposals(user_id,note_id);`);
}
function lifetime(services: ApiServices, request: FastifyRequest, reply: FastifyReply, budgetMs = 90_000) {
  const disconnected = new AbortController();
  const requestSignal = services.requestSignal?.(request);
  const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(budgetMs), ...(requestSignal ? [requestSignal] : [])]);
  const cancel = () => { if (!reply.raw.writableEnded) disconnected.abort(); };
  reply.raw.once('close', cancel);
  if (reply.raw.destroyed) disconnected.abort();
  return { signal, dispose: () => reply.raw.removeListener('close', cancel) };
}

export async function registerSelectionProposalRoutes(app: FastifyInstance, services: ApiServices, generate: (input: SelectionGeneration & { runtimeConfig?: RuntimeConfig }) => Promise<SelectionChanges>) {
  const notes = new NotesStore(services.pool);
  app.post('/api/notes/:id/selection-proposals', async (request, reply) => {
    const userId = await services.requireUser(request);
    const noteId = z.string().uuid().parse((request.params as { id: string }).id);
    const input = selectionRequestSchema.parse(request.body);
    if (JSON.stringify(input).length > 256_000) throw new DomainError('INPUT_TOO_LARGE', '所选内容超过单次局部编辑上限');
    const note = await notes.getNote(userId, noteId);
    if (note.revision !== input.baseRevision) throw new DomainError('REVISION_CONFLICT', '笔记已有新版本，请重新选择', 409);
    selectedDocument(note.document, input.anchors.map(anchor => ({ ...anchor, after: [anchor.before] })));
    // Capture once before waiting for a permit; later management updates cannot change this request.
    const runtimeSnapshot = services.runtimeManagement ? structuredClone(await services.runtimeManagement.snapshot(userId)) : undefined;
    if (runtimeSnapshot) {
      Object.freeze(runtimeSnapshot.config);
      Object.freeze(runtimeSnapshot.disabledTools);
      Object.freeze(runtimeSnapshot.prompts.templates);
      Object.freeze(runtimeSnapshot.prompts);
      Object.freeze(runtimeSnapshot);
    }
    if (runtimeSnapshot?.disabledTools.includes('propose_selected_changes')) throw new DomainError('TOOL_DISABLED', '局部编辑提案工具已停用，未生成修改提案', 403);
    const requestId=randomUUID();
    const { signal, dispose } = lifetime(services, request, reply, runtimeSnapshot?.config.interactiveBudgetMs);
    let rejectOnAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => { rejectOnAbort = () => reject(signal.reason); });
    signal.addEventListener('abort', rejectOnAbort, { once: true });
    try {
      signal.throwIfAborted();
      const work = (async () => {
        const release = await services.acquireAgentPermit(userId);
        try {
          signal.throwIfAborted();
          const generated = await generate({ anchors: input.anchors, instruction: input.instruction, signal, runtimeConfig: runtimeSnapshot?.config, promptSnapshot: runtimeSnapshot?.prompts, contextBudget: runtimeSnapshot ? { maxInputTokens: runtimeSnapshot.config.maxInputTokens, maxOutputTokens: runtimeSnapshot.config.maxOutputTokens } : undefined, budgetMs: runtimeSnapshot?.config.interactiveBudgetMs, disabledTools:runtimeSnapshot?.disabledTools, ...(runtimeSnapshot ? services.runtimeManagement?.observation?.(userId,requestId,runtimeSnapshot) : {}) });
          signal.throwIfAborted();
          const changes = validateSelectionChanges(input.anchors, { summary: generated.summary, edits: generated.edits.map(({ path, after }) => ({ path, after })) });
          return await transaction(services.pool, async client => {
            const row = await client.query('SELECT * FROM notes WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE', [noteId, userId]);
            if (!row.rowCount) throw new DomainError('NOT_FOUND', '笔记不存在', 404);
            const current = mapNote(row.rows[0]);
            if (current.revision !== input.baseRevision) throw new DomainError('REVISION_CONFLICT', '生成期间笔记已有变化，请重新选择', 409);
            await notes.validateDocument(client, userId, selectedDocument(current.document, changes.edits));
            const id = randomUUID();
            await client.query('INSERT INTO selection_proposals(id,user_id,note_id,base_revision,edits,summary) VALUES($1,$2,$3,$4,$5,$6)', [id, userId, noteId, input.baseRevision, JSON.stringify(changes.edits), changes.summary]);
            return { id, noteId, baseRevision: input.baseRevision, ...changes };
          }, signal);
        } finally { await release(); }
      })();
      return reply.code(201).send(await Promise.race([work, aborted]));
    } catch (error) {
      if (error instanceof DOMException && error.name === 'TimeoutError') throw new DomainError('SELECTION_TIMEOUT', '局部编辑生成超时，请重试', 504);
      throw error;
    } finally { signal.removeEventListener('abort', rejectOnAbort); dispose(); }
  });
  app.post('/api/notes/:id/selection-proposals/:proposalId/accept', async (request, reply) => {
    const userId = await services.requireUser(request);
    const params = z.object({ id: z.string().uuid(), proposalId: z.string().uuid() }).parse(request.params);
    z.object({}).strict().parse(request.body);
    const { signal, dispose } = lifetime(services, request, reply);
    try {
      return await transaction(services.pool, async client => {
        const result = await client.query('SELECT * FROM selection_proposals WHERE id=$1 AND user_id=$2 AND note_id=$3 FOR UPDATE', [params.proposalId, userId, params.id]);
        if (!result.rowCount) throw new DomainError('NOT_FOUND', '局部编辑候选稿不存在', 404);
        const proposal = result.rows[0];
        if (proposal.status === 'accepted') return proposal.accepted_note as Note;
        if (new Date(proposal.expires_at).getTime() <= Date.now()) throw new DomainError('SELECTION_EXPIRED', '候选稿已过期，请重新生成', 409);
        const row = await client.query('SELECT * FROM notes WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE', [params.id, userId]);
        if (!row.rowCount) throw new DomainError('NOT_FOUND', '笔记不存在', 404);
        const current = mapNote(row.rows[0]);
        if (current.revision !== Number(proposal.base_revision)) throw new DomainError('REVISION_CONFLICT', '笔记已有新版本，未应用候选稿，请重新选择', 409);
        const document = selectedDocument(current.document, proposal.edits as SelectionChanges['edits']);
        await notes.validateDocument(client, userId, document);
        const saved = mapNote((await client.query('UPDATE notes SET document=$2,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *', [params.id, JSON.stringify(document)])).rows[0]);
        await client.query('INSERT INTO note_versions(note_id,revision,title,document) VALUES($1,$2,$3,$4)', [saved.id, saved.revision, saved.title, JSON.stringify(saved.document)]);
        await client.query("UPDATE selection_proposals SET status='accepted',accepted_note=$2 WHERE id=$1", [params.proposalId, JSON.stringify(saved)]);
        return saved;
      }, signal);
    } finally { dispose(); }
  });
}
