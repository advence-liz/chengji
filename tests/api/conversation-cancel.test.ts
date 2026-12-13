import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createApp, type ApiServices } from '../../apps/api/src/app.ts';
import { registerAgentRoutes } from '../../apps/api/src/agent-routes.ts';
import { ConversationStore } from '../../apps/api/src/conversation-store.ts';
import { textToDocument, type Note } from '../../packages/core/src/index.ts';

class BlockingSyntheticModel extends BaseChatModel {
  private notifyStarted!: () => void;
  private notifyFinished!: () => void;
  readonly started = new Promise<void>(resolve => { this.notifyStarted = resolve; });
  readonly finished = new Promise<void>(resolve => { this.notifyFinished = resolve; });
  receivedSignal: AbortSignal | undefined;
  abortObserved = false;
  stop = () => {};

  _llmType() { return 'bounded-blocking-synthetic-model'; }
  bindTools() { return this; }

  async _generate(_messages: BaseMessage[], options?: this['ParsedCallOptions']): Promise<ChatResult> {
    const signal = options?.signal;
    this.receivedSignal = signal;
    this.notifyStarted();
    try {
      return await new Promise<never>((_resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
          this.abortObserved = true;
          cleanup();
          reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        const timer = setTimeout(() => { cleanup(); reject(new Error('Synthetic model cleanup deadline')); }, 2000);
        this.stop = () => { cleanup(); reject(new Error('Synthetic model test cleanup')); };
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
    } finally { this.notifyFinished(); }
  }
}

describe('explicit conversation request cancellation with a bounded synthetic model, not real-model evaluation', () => {
  it('does not commit a reply if cancelled between the last action check and COMMIT',async () => {
    const directory=await mkdtemp(join(tmpdir(),'ai-notes-cancel-commit-'));
    const database=new PGlite(); await database.waitReady;
    const pool=new Pool({...createPgConfig(database),max:1});
    const app=await createApp({pool,dataDir:directory,localIdentity:{id:'cancel-owner',name:'Test',email:'cancel@device.invalid'}});
    const id=randomUUID(); const store=new ConversationStore(pool);
    const claim=(await store.claim('cancel-owner',id,{requestId:randomUUID(),content:'保留问题'},{noteId:null}))!;
    const controller=new AbortController(); const client=await pool.connect(); const original=client.query.bind(client);
    const spy=vi.spyOn(client,'query').mockImplementation((...args:unknown[]) => {
      const promise=(original as (...values:unknown[])=>Promise<unknown>)(...args);
      return String(args[0]).startsWith('UPDATE agent_conversations SET updated_at=') ? promise.then(value => {queueMicrotask(() => queueMicrotask(() => controller.abort())); return value;}) : promise;
    });
    try {
      const intercepted=new ConversationStore({connect:async () => client} as unknown as Pool);
      await expect(intercepted.complete('cancel-owner',id,claim,{content:'不应提交'},undefined,controller.signal)).rejects.toMatchObject({name:'AbortError'});
      spy.mockRestore();
      const detail=await store.detail('cancel-owner',id);
      expect(detail.messages.at(-1)).toMatchObject({content:'',status:'running'});
    } finally {spy.mockRestore(); await app.close(); await pool.end(); await database.close(); await rm(directory,{recursive:true,force:true});}
  });
  it.each(['create', 'follow-up', 'note', 'stream-create', 'stream-follow-up'] as const)('cancels active %s work without publishing and releases its permit', async (entrypoint) => {
    const streaming = entrypoint.startsWith('stream-');
    const creating = entrypoint === 'create' || entrypoint === 'stream-create';
    const following = entrypoint === 'follow-up' || entrypoint === 'stream-follow-up';
    const observed = vi.fn();
    const directory = await mkdtemp(join(tmpdir(), 'ai-notes-conversation-cancel-'));
    const database = new PGlite(join(directory, 'postgres'));
    await database.waitReady;
    const pool = new Pool({ ...createPgConfig(database), max: 1, idleTimeoutMillis: 0, connectionTimeoutMillis: 1000 });
    const model = new BlockingSyntheticModel({});
    const controller = new AbortController();
    const headers = { origin: 'app://notes' };
    let services!: ApiServices;
    let app: Awaited<ReturnType<typeof createApp>> | undefined;
    let pending: Promise<unknown> | undefined;
    try {
      app = await createApp({
        pool, dataDir: directory, requestSignal: () => controller.signal, observeExecution: observed,
        localIdentity: { id: 'desktop-local', name: 'Local cancellation test', email: 'cancel@device.invalid' },
        registerRoutes(instance, registered) {
          services = registered;
          return registerAgentRoutes(instance, registered, async () => model);
        },
      });
      const created = await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { title: 'Cancellation source', document: textToDocument('Original text must survive') } });
      expect(created.statusCode, created.body).toBe(201);
      const note = created.json<Note>();
      const store = new ConversationStore(pool);
      const id = randomUUID();
      if (following) {
        const initial = (await store.claim('desktop-local', id, { requestId: randomUUID(), content: 'Initial retained question' }, { noteId: note.id }))!;
        await store.complete('desktop-local', id, initial, { content: 'Initial retained answer' });
      }
      const turn = { requestId: randomUUID(), content: 'Begin the blocking synthetic generation' };
      pending = app.inject({
        method: 'POST', url: entrypoint === 'note' ? `/api/notes/${note.id}/agent` : creating ? '/api/conversations' : `/api/conversations/${id}/messages`,
        headers: { ...headers, ...(streaming ? { accept: 'text/event-stream' } : {}) }, signal: streaming ? undefined : controller.signal,
        ...(streaming ? { payloadAsStream: true } : {}),
        payload: entrypoint === 'note' ? { instruction: turn.content } : creating ? { ...turn, id, noteId: note.id } : turn,
      }).catch(() => undefined);
      await expect.poll(() => model.receivedSignal !== undefined, { timeout: 2000 }).toBe(true);
      await model.started;
      if (streaming) {
        expect(observed).toHaveBeenCalledOnce();
        const response = await pending as Awaited<ReturnType<typeof app.inject>>;
        expect(response.statusCode).toBe(200);
        response.stream().destroy(); response.raw.res.destroy();
        expect(model.receivedSignal?.aborted).toBe(false);
      }
      controller.abort();
      await expect.poll(() => model.abortObserved, { timeout: 500 }).toBe(true);
      expect(model.receivedSignal!.aborted).toBe(true);
      if (entrypoint !== 'note') {
        await expect.poll(async () => (await store.detail('desktop-local', id)).messages.at(-1)?.status, { timeout: 1500 }).toBe('failed');
        const detail = await store.detail('desktop-local', id);
        expect(detail.messages).toHaveLength(creating ? 2 : 4);
        expect(detail.messages.at(-2)).toMatchObject({ role: 'user', requestId: turn.requestId, content: turn.content, status: 'completed' });
        expect(detail.messages.at(-1)).toMatchObject({ role: 'assistant', requestId: turn.requestId, status: 'failed', content: '', proposal: null, error: expect.any(String) });
        if (following) expect(detail.messages.slice(0, 2).map(message => message.content)).toEqual(['Initial retained question', 'Initial retained answer']);
        expect((await store.workingState('desktop-local', id)).state).toBeNull();
      }
      await pending;
      expect(controller.signal.aborted).toBe(true);
      expect((await pool.query('SELECT id FROM proposals WHERE note_id=$1', [note.id])).rowCount).toBe(0);
      expect(await services.getNote('desktop-local', note.id)).toEqual(note);
      const release = await services.acquireAgentPermit('desktop-local');
      await release();
    } finally {
      controller.abort();
      model.stop();
      if (model.receivedSignal) await model.finished;
      await pending;
      await app?.close();
      await pool.end();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);
});
