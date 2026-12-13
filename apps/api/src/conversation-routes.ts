import { AgentStreamStore } from './agent-stream-store.ts';
import { createAgentSse } from './agent-stream-sse.ts';
import type { TaskExecutionEvent } from '../../../packages/core/src/tasks.ts';
import type { AgentDiagnostic } from '../../../packages/agent/src/runtime-diagnostics.ts';
import { measureConversationStage } from './conversation-metrics.ts';
import type { FastifyInstance } from 'fastify';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { z } from 'zod';
import { DomainError } from '../../../packages/core/src/index.ts';
import type { ApiServices } from './app.ts';
import { ConversationStore } from './conversation-store.ts';
import { PersonalMemoryStore } from './personal-memory.ts';
import { createConversationTurn } from './conversation-turn.ts';
import { bindTurnOptions, loadTurnOptions, turnOptionsSchema, workspaceCapability } from './workspace-service.ts';
import { recoverInterruptedTask } from './task-recovery.ts';
import { registerBackgroundTasks } from './background-tasks.ts';
import { runSandboxScript } from '../../../packages/agent/src/script-sandbox.ts';
import { saveGeneratedFiles, recordGeneratedSource, previewGeneratedFiles } from './generated-files.ts';
import { registerConversationManagementRoutes } from './conversation-management.ts';
import { AgentRunStore, registerAgentRunRoutes } from './agent-runs.ts';

const uuid = z.string().uuid();
const recentView = (query: unknown) => z.object({ view: z.literal('recent').optional() }).parse(query).view === 'recent';
const messageInput = z.object({ content: z.string().trim().min(1).max(8000), requestId: uuid, retry: z.boolean().optional(), ...turnOptionsSchema.shape }).strict();
const createInput = messageInput.omit({ retry: true }).extend({ id: uuid, noteId: uuid.nullable() }).strict();
export function registerConversationRoutes(app: FastifyInstance, services: ApiServices, modelFactory: () => Promise<BaseChatModel>) {
  registerConversationManagementRoutes(app, services);
  const store = new ConversationStore(services.pool);
  const memories = new PersonalMemoryStore(services.pool);
  const runs = new AgentRunStore(services.pool);
  const streams = new AgentStreamStore(services.pool);
  const stream = createAgentSse(app,streams);
  const active = new Map<string, AbortController>();
  const executeTurn = createConversationTurn({ store, memories, modelFactory, runs, streams, acquireAgentPermit: services.acquireAgentPermit, getNote: services.getNote,
    turnOptions: async (userId,requestId) => { const options = await loadTurnOptions(services.pool,userId,requestId); if (options.runtimeSnapshot && services.runtimeManagement) services.runtimeManagement.assertCompatible(options.runtimeSnapshot, await services.runtimeManagement.snapshot(userId)); return options; },
    workspace: (userId,requestId,allowWrites,binding) => {
      const capability = workspaceCapability(services.pool,userId,requestId,allowWrites,services.dataDir,binding,services.semanticSearch);
      return { revalidateSchedule: capability.revalidateSchedule, execute: async (...args) => {
        const result = await capability.execute(...args);
        const object = result as { source?: { kind: string; id: string; revision: number }; items?: { source?: { kind: string; id: string; revision: number } }[] };
        if (['read_note', 'read_note_structure', 'read_file', 'semantic_search', 'list_notes', 'list_files'].includes(args[0].kind)) {
          for (const source of [object.source, ...(object.items ?? []).map(item => item.source)]) if (source && (source.kind === 'note' || source.kind === 'file')) await recordGeneratedSource(services.pool,userId,requestId,{kind:source.kind,id:source.id,revision:source.revision});
        }
        return result;
      } };
    },
    script: (userId,requestId,allowWrites,binding) => async (input,signal) => {
      if (input.saveFiles && !allowWrites) throw new DomainError('WORKSPACE_READ_ONLY','本轮未授权保存生成文件',403);
      const result = await runSandboxScript({ code:input.code,input:input.input,signal });
      signal.throwIfAborted();
      if (JSON.stringify(result.value).length>8000) throw new DomainError('SCRIPT_OUTPUT_LIMIT','计算结果过大，请将长内容生成为文件');
      if (!input.saveFiles) return { outcome:'succeeded',value:result.value,saved:false,items:await previewGeneratedFiles(services.pool,userId,requestId,result.files),notice:'文件仅预览，未保存到资料库' };
      const current = await services.pool.query(`SELECT m.id,r.context FROM agent_messages m JOIN agent_conversations c ON c.id=m.conversation_id LEFT JOIN agent_runs r ON r.user_id=c.user_id AND r.request_id=m.request_id WHERE c.user_id=$1 AND m.request_id=$2 AND m.role='assistant'`, [userId, requestId]);
      const context = current.rows[0]?.context;
      for (const note of [context?.note, ...(context?.options?.contextNotes ?? [])]) if (note?.id && Number.isInteger(note.revision)) await recordGeneratedSource(services.pool,userId,requestId,{kind:'note',id:note.id,revision:note.revision});
      for (const item of context?.options?.contextSources ?? []) if (item.source && ['note','file'].includes(item.source.kind) && Number.isInteger(item.source.revision)) await recordGeneratedSource(services.pool,userId,requestId,{kind:item.source.kind,id:item.source.id,revision:item.source.revision});
      const files = await saveGeneratedFiles(services.pool,services.dataDir,userId,requestId,result.files.map(file => ({ ...file,folderId:input.folderId })),signal,binding,{messageId:current.rows[0]?.id,parentFileId:input.parentFileId});
      return { outcome:'succeeded',value:result.value,saved:true,items:files.map(file => ({ source:{ kind:'file',id:file.id,title:file.name,revision:file.revision },size:file.size } )) };
    },
  });
  const checkAttachedScope = async (userId: string, requestId: string, noteId: string) => { await workspaceCapability(services.pool,userId,requestId).execute({kind:'read_note',id:noteId,offset:0,limit:1},new AbortController().signal); };
  const execute: typeof executeTurn = async (userId, id, claim, signal, recent, executionOptions) => {
    if (!claim) return executeTurn(userId, id, claim, signal, recent, executionOptions);
    const key = `${userId}:${claim.requestId}`;
    const controller = new AbortController();
    active.set(key, controller);
    const started = Date.now();
    const record = async (event: Omit<Partial<AgentDiagnostic>, 'stage'> & { stage: 'request' | 'model' | 'tool' | 'run' }) => {
      if (!services.runtimeManagement) return;
      try {
        const result = await services.pool.query(`SELECT r.id,o.options->'runtimeSnapshot' AS snapshot FROM agent_turn_options o LEFT JOIN agent_runs r ON r.user_id=o.user_id AND r.request_id=o.request_id WHERE o.user_id=$1 AND o.request_id=$2`, [userId, claim.requestId]);
        const row = result.rows[0];
        await services.runtimeManagement.recordDiagnostic(userId, { ...event, requestId: claim.requestId, runId: row?.id ?? null, configVersion: event.configVersion ?? row?.snapshot?.version, model: event.model ?? row?.snapshot?.config?.model });
      } catch { /* Diagnostics cannot change an already executed business outcome. */ }
    };
    const onEvent = async (event: TaskExecutionEvent) => { await executionOptions?.onEvent?.(event); };
    const onDiagnostic = async (event: AgentDiagnostic) => { await executionOptions?.onDiagnostic?.(event); await record(event); };
    try { return await executeTurn(userId, id, claim, AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]), recent, { ...executionOptions, onEvent, onDiagnostic }); }
    finally { if (active.get(key) === controller) active.delete(key); await record({ stage:'request', durationMs:Date.now()-started }); }
  };
  app.addHook('onClose', async () => { for (const controller of active.values()) controller.abort(new DOMException('Runtime closed', 'AbortError')); });
  const taskControls = registerBackgroundTasks(app,{ pool:services.pool,requireUser:services.requireUser,recoverExpired:recoverInterruptedTask,
    executionBudget: async (userId, input) => {
      await bindTurnOptions(services.pool,userId,input.conversationId,input.requestId,input.content,{contextNoteIds:input.contextNoteIds,contextFileIds:input.contextFileIds,contextFolderIds:input.contextFolderIds,contextAssetIds:input.contextAssetIds,materialScope:input.materialScope,skillPackageId:input.skillPackageId,autoSkill:input.autoSkill,skillId:input.skillId,allowWorkspaceWrites:input.allowWorkspaceWrites}, services.runtimeManagement);
      return (await loadTurnOptions(services.pool,userId,input.requestId)).runtimeSnapshot?.config.backgroundBudgetMs ?? 300_000;
    },
    onCancel: async (userId, requestId) => {
      const run = (await runs.list(userId, requestId))[0];
      if (run) { await runs.cancel(userId, run.id); active.get(`${userId}:${requestId}`)?.abort(); await store.cancelRequest(userId, run.conversationId, requestId); }
    },
    execute:async (userId,input,signal,reportEvent) => {
    await bindTurnOptions(services.pool,userId,input.conversationId,input.requestId,input.content,{ contextNoteIds:input.contextNoteIds,contextFileIds:input.contextFileIds,contextFolderIds:input.contextFolderIds,contextAssetIds:input.contextAssetIds,materialScope:input.materialScope,skillPackageId:input.skillPackageId,autoSkill:input.autoSkill,skillId:input.skillId,allowWorkspaceWrites:input.allowWorkspaceWrites }, services.runtimeManagement, input.originalRequestId);
    if (input.materialScope === 'selected' && input.noteId) await checkAttachedScope(userId,input.requestId,input.noteId);
    signal.throwIfAborted();
    const run = (await runs.list(userId, input.requestId))[0];
    if (input.retry && run && ['failed', 'unknown', 'cancelled'].includes(run.status)) await runs.queueRetry(userId,input.conversationId,input.requestId);
    const claim = run?.status === 'queued' && run.pending ? await store.resumeClaim(userId,input.conversationId,input.requestId) : await store.claim(userId,input.conversationId,{ content:input.content,requestId:input.requestId,retry:input.retry },input.create ? { noteId:input.noteId } : undefined);
    const result = await execute(userId,input.conversationId,claim,signal,true,{budgetMs:input.executionBudgetMs,onEvent:reportEvent,initialPlan:input.initialPlan});
    signal.throwIfAborted();
    const message = result.messages.findLast(item => item.requestId===input.requestId && item.role==='assistant');
    if (message?.status === 'waiting_approval' || message?.status === 'waiting_input') throw new DomainError(message.status === 'waiting_approval' ? 'AGENT_WAITING_APPROVAL' : 'AGENT_WAITING_INPUT', '任务已暂停，等待你确认或补充信息', 409);
    if (message?.status!=='completed') throw new DomainError('TASK_EXECUTION_FAILED',message?.error ?? '本次任务未完成，请核查对话与操作回执',409);
    return result;
  } });

  services.workerReady = taskControls.ready;
  registerAgentRunRoutes(app, { pool: services.pool, requireUser: services.requireUser,
    onResume: async (userId, run) => {
      if (await taskControls.resume(userId, run.requestId)) return;
      const claim = await store.resumeClaim(userId, run.conversationId, run.requestId);
      await execute(userId, run.conversationId, claim, undefined, true);
    },
    onCancel: async (userId, run) => {
      active.get(`${userId}:${run.requestId}`)?.abort();
      await taskControls.cancel(userId, run.requestId);
      await store.cancelRequest(userId, run.conversationId, run.requestId);
    },
  });

  const memoryInput = z.object({ key: z.string().trim().min(1).max(80), value: z.string().trim().min(1).max(1000) }).strict();
  app.get('/api/memories', async request => memories.list(await services.requireUser(request)));
  app.post('/api/memories', async (request, reply) => {
    const userId = await services.requireUser(request);
    return reply.code(201).send(await memories.create(userId, memoryInput.parse(request.body)));
  });
  app.patch('/api/memories/:id', async request => {
    const userId = await services.requireUser(request);
    return memories.update(userId, uuid.parse((request.params as { id: string }).id), memoryInput.extend({ baseRevision: z.number().int().positive() }).parse(request.body));
  });
  app.delete('/api/memories/:id', async (request, reply) => {
    const userId = await services.requireUser(request);
    const input = z.object({ baseRevision: z.number().int().positive() }).strict().parse(request.body);
    await memories.delete(userId, uuid.parse((request.params as { id: string }).id), input.baseRevision);
    return reply.code(204).send();
  });
  app.get('/api/conversations/:id/archive', async request => {
    const userId = await services.requireUser(request);
    const query = z.object({ cursor: z.string().max(100).optional() }).strict().parse(request.query);
    return store.archive(userId, uuid.parse((request.params as { id: string }).id), query.cursor);
  });
  app.get('/api/conversations/:id/working-state', async request => {
    const userId = await services.requireUser(request);
    return (await store.workingState(userId, uuid.parse((request.params as { id: string }).id))).state;
  });
  app.get('/api/conversations', async (request) => {
    const userId = await services.requireUser(request);
    const query = z.object({ cursor: z.string().max(500).optional() }).strict().parse(request.query);
    return store.list(userId, query.cursor);
  });
  app.get('/api/conversations/:id', async (request) => store.detail(await services.requireUser(request), uuid.parse((request.params as { id: string }).id), recentView(request.query)));
  app.get('/api/conversations/:id/requests/:requestId/stream',async(request,reply)=>{
    const userId=await services.requireUser(request);
    const params=z.object({id:uuid,requestId:uuid}).parse(request.params);
    const query=z.object({after:z.coerce.number().int().min(0).max(2147483647).default(0)}).strict().parse(request.query);
    return stream(reply,userId,params.id,params.requestId,query.after);
  });
  app.post('/api/conversations', async (request, reply) => {
    const userId = await services.requireUser(request);
    const recent = recentView(request.query);
    const input = createInput.parse(request.body);
    await bindTurnOptions(services.pool,userId,input.id,input.requestId,input.content,{ contextNoteIds:input.contextNoteIds,contextFileIds:input.contextFileIds,contextFolderIds:input.contextFolderIds,contextAssetIds:input.contextAssetIds,materialScope:input.materialScope,skillPackageId:input.skillPackageId,autoSkill:input.autoSkill,skillId:input.skillId,allowWorkspaceWrites:input.allowWorkspaceWrites }, services.runtimeManagement);
    if (input.materialScope === 'selected' && input.noteId) await checkAttachedScope(userId,input.requestId,input.noteId);
    const claim = await measureConversationStage('claim', () => store.claim(userId, input.id, input, { noteId: input.noteId }));
    if(request.headers.accept?.split(',').some(value=>value.trim().split(';')[0]==='text/event-stream')) {
      if(claim) await streams.accept(userId,input.id,claim).catch(()=>undefined);
      return stream(reply,userId,input.id,input.requestId,0,()=>{
        const execution = execute(userId,input.id,claim,services.requestSignal(request),recent);
        if (claim) services.observeExecution?.(request, execution);
        return execution;
      });
    }
    return reply.code(claim?.created ? 201 : 200).send(await execute(userId, input.id, claim, services.requestSignal?.(request), recent));
  });
  app.post('/api/conversations/:id/messages/:messageId/note', async (request) => {
    const userId = await services.requireUser(request);
    const params = z.object({ id: uuid, messageId: uuid }).parse(request.params);
    if (request.body !== undefined) throw new DomainError('INVALID_REQUEST', '另存回复不接受额外内容');
    return store.saveAnswer(userId, params.id, params.messageId);
  });
  app.post('/api/conversations/:id/messages/:messageId/undo', async request => {
    const userId = await services.requireUser(request);
    const params = z.object({ id: uuid, messageId: uuid }).parse(request.params);
    if (request.body !== undefined) throw new DomainError('INVALID_REQUEST', '撤回不接受额外内容');
    const recent = recentView(request.query);
    await store.undoAppend(userId, params.id, params.messageId);
    return store.detail(userId, params.id, recent);
  });
  app.post('/api/conversations/:id/messages', async (request, reply) => {
    const userId = await services.requireUser(request);
    const id = uuid.parse((request.params as { id: string }).id);
    const recent = recentView(request.query);
    const input = messageInput.parse(request.body);
    const existing = await store.detail(userId,id,true);
    await bindTurnOptions(services.pool,userId,id,input.requestId,input.content,{ contextNoteIds:input.contextNoteIds,contextFileIds:input.contextFileIds,contextFolderIds:input.contextFolderIds,contextAssetIds:input.contextAssetIds,materialScope:input.materialScope,skillPackageId:input.skillPackageId,autoSkill:input.autoSkill,skillId:input.skillId,allowWorkspaceWrites:input.allowWorkspaceWrites }, services.runtimeManagement);
    if (input.materialScope === 'selected' && existing.conversation.noteId) await checkAttachedScope(userId,input.requestId,existing.conversation.noteId);
    const claim = await measureConversationStage('claim', () => store.claim(userId, id, input));
    if (claim && input.retry && (await runs.list(userId, input.requestId)).length) await runs.queueRetry(userId,id,input.requestId);
    if(request.headers.accept?.split(',').some(value=>value.trim().split(';')[0]==='text/event-stream')) {
      if(claim) await streams.accept(userId,id,claim).catch(()=>undefined);
      return stream(reply,userId,id,input.requestId,0,()=>{
        const execution = execute(userId,id,claim,services.requestSignal(request),recent);
        if (claim) services.observeExecution?.(request, execution);
        return execution;
      });
    }
    return reply.code(claim?.created ? 201 : 200).send(await execute(userId, id, claim, services.requestSignal?.(request), recent));
  });
}
