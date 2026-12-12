import { isDeepStrictEqual } from 'node:util';
import { tool } from '@langchain/core/tools';
import { DomainError } from '../../core/src/index.ts';
import { taskPlanSchema, type TaskExecutionEvent, type TaskPlan } from '../../core/src/tasks.ts';

export function validateTaskPlanTransition(previous: TaskPlan | undefined, next: TaskPlan) {
  const invalid = () => { throw new DomainError('INVALID_PLAN_TRANSITION', '计划标识、顺序及已结束步骤必须保持一致；按顺序逐步执行。', 409); };
  if (previous && (previous.id !== next.id || previous.title !== next.title || previous.steps.length !== next.steps.length)) invalid();
  for (const [index, step] of next.steps.entries()) {
    const old = previous?.steps[index];
    if (old && (old.id !== step.id || old.title !== step.title)) invalid();
    if (old && (old.status === 'completed' || old.status === 'failed') && old.status !== step.status) invalid();
    if (old?.status === 'in_progress' && step.status === 'pending') invalid();
    if (step.status !== 'pending' && next.steps.slice(0, index).some(before => before.status !== 'completed')) invalid();
    if (!old && (step.status === 'completed' || step.status === 'failed')) invalid();
    if (old?.status === 'pending' && (step.status === 'completed' || step.status === 'failed')) invalid();
  }
}

export function createTaskPlanTool({ signal, onEvent, initialPlan }: { signal: AbortSignal; onEvent: (event: TaskExecutionEvent) => Promise<void>; initialPlan?: TaskPlan }) {
  let current = initialPlan && taskPlanSchema.parse(initialPlan);
  let busy = false;
  let updates = 0;
  return tool(async input => {
    signal.throwIfAborted();
    if (busy) throw new DomainError('PLAN_BUSY', '计划更新正在保存，请等待上次更新结束', 409);
    const next = taskPlanSchema.parse(input);
    validateTaskPlanTransition(current, next);
    if (!isDeepStrictEqual(current, next)) {
      if (updates >= 40) throw new DomainError('PLAN_UPDATE_LIMIT', '每轮最多更新四十次计划');
      busy = true;
      try {
        await onEvent({ kind: current ? 'step' : 'plan', text: current ? 'Agent 更新计划步骤' : 'Agent 建立任务计划', plan: next });
        signal.throwIfAborted();
        current = next;
        updates++;
      } finally { busy = false; }
    }
    return JSON.stringify({ plan: current, notice: 'Agent-reported plan, not an operation receipt or proof of task success. Keep IDs and order stable on subsequent updates.' });
  }, { name: 'update_task_plan', description: 'Report the actual ordered work plan for a multi-step task, then update it at execution boundaries. Supply 1–12 steps with stable IDs/titles/order. Start pending (first may be in_progress), advance pending to in_progress before completed/failed, and only start the next step after the preceding steps are completed. Terminal states cannot be reset; cancelled/failed execution does not imply plan completion. This only saves Agent-reported status, never performs workspace operations or proves they succeeded. No percentage is inferred.', schema: taskPlanSchema });
}
