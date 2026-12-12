import { z } from 'zod';

const uuid = z.string().uuid();
export const backgroundTaskInputSchema = z.object({
  id: uuid,
  conversationId: uuid,
  requestId: uuid,
  content: z.string().trim().min(1).max(8000),
  noteId: uuid.nullable(),
  create: z.boolean(),
  contextNoteIds: z.array(uuid).max(10).refine(ids => new Set(ids).size === ids.length, 'Duplicate context note').default([]),
  contextFileIds: z.array(uuid).max(10).refine(ids => new Set(ids).size === ids.length, 'Duplicate context file').default([]),
  contextFolderIds: z.array(uuid).max(10).refine(ids => new Set(ids).size === ids.length, 'Duplicate context folder').default([]),
  contextAssetIds: z.array(uuid).max(10).refine(ids => new Set(ids).size === ids.length, 'Duplicate context asset').default([]),
  skillId: uuid.nullable().default(null),
  materialScope: z.enum(['library','selected']).default('library'),
  skillPackageId: uuid.nullable().default(null),
  autoSkill: z.boolean().default(false),
  allowWorkspaceWrites: z.boolean().default(false),
}).strict();
export type BackgroundTaskInput = z.infer<typeof backgroundTaskInputSchema>;
const planId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export const taskPlanSchema = z.object({
  id: planId,
  title: z.string().trim().min(1).max(200),
  steps: z.array(z.object({ id: planId, title: z.string().trim().min(1).max(200), status: z.enum(['pending', 'in_progress', 'completed', 'failed']) }).strict()).min(1).max(12),
}).strict().refine(plan => new Set(plan.steps.map(step => step.id)).size === plan.steps.length, 'Duplicate plan step')
  .refine(plan => plan.steps.filter(step => step.status === 'in_progress').length <= 1, 'Only one step may be in progress');
export type TaskPlan = z.infer<typeof taskPlanSchema>;
export const workerExecutionSchema = z.object({
  task: z.string().trim().min(1).max(200).optional(),
  workerId: uuid,
  status: z.enum(['running', 'completed', 'failed', 'cancelled']),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().optional(),
  summary: z.string().max(2000).optional(),
  errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,79}$/).optional(),
}).strict();
export type WorkerExecution = z.infer<typeof workerExecutionSchema>;
export type BackgroundTaskWorker = WorkerExecution & { requestId: string };
export type TaskExecutionEvent = { kind: 'plan' | 'step' | 'tool' | 'result'; text: string; plan?: TaskPlan; toolName?: string; errorCode?: string } | { kind: 'worker'; text: string; worker: WorkerExecution; plan?: never; toolName?: never; errorCode?: never };
export type BackgroundTaskExecutionInput = BackgroundTaskInput & { retry: boolean; executionBudgetMs?: number; originalRequestId?: string; initialPlan?: TaskPlan };
export type BackgroundTaskEvent = { id: number; kind: string; text: string; createdAt: string; plan?: TaskPlan; worker?: WorkerExecution };
export type BackgroundTaskFollowup = { id: string; content: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'; createdAt: string; error: string | null };
export type BackgroundTaskStatus = 'queued' | 'running' | 'waiting_approval' | 'waiting_input' | 'completed' | 'failed' | 'cancelled' | 'unknown';
export type BackgroundTask = {
  id: string;
  conversationId: string;
  requestId: string;
  activeRequestId?: string;
  executionOutcome?: 'succeeded' | 'partial' | 'unknown' | 'not_started';
  successfulOperations?: number;
  replyStatus?: 'completed' | 'failed' | 'pending';
  workers?: BackgroundTaskWorker[];
  plan?: TaskPlan;
  planRequestId?: string;
  input: BackgroundTaskInput;
  status: BackgroundTaskStatus;
  attempt: number;
  progress: number;
  result: unknown;
  error: string | null;
  cancelRequested: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};
export type BackgroundTaskPage = { items: BackgroundTask[]; nextOffset: number | null };
