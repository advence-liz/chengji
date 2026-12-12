import { expect, it } from 'vitest';
import { createTaskPlanTool } from './task-plan.ts';
import type { TaskExecutionEvent, TaskPlan } from '../../core/src/tasks.ts';
const initial: TaskPlan = { id: 'research', title: '核对资料', steps: [{ id: 'read', title: '阅读来源', status: 'pending' }, { id: 'answer', title: '给出结论', status: 'pending' }] };

it('emits actual ordered plan and step snapshots only after the event sink accepts them', async () => {
  const events: TaskExecutionEvent[] = [];
  let fail = true;
  const plan = createTaskPlanTool({ signal: new AbortController().signal, onEvent: async event => { if (fail) throw new Error('sink unavailable'); events.push(event); } });
  await expect(plan.invoke(initial)).rejects.toThrow('sink unavailable');
  fail = false;
  await plan.invoke(initial);
  await plan.invoke({ ...initial, steps: [{ ...initial.steps[0], status: 'in_progress' }, initial.steps[1]] });
  await plan.invoke({ ...initial, steps: [{ ...initial.steps[0], status: 'completed' }, { ...initial.steps[1], status: 'in_progress' }] });
  expect(events.map(event => event.kind)).toEqual(['plan', 'step', 'step']);
  const event = events[2];
  expect(event.kind !== 'worker' && event.plan?.steps.map(step => step.status)).toEqual(['completed', 'in_progress']);
});

it('restores identity, ordering and terminal states on reopen and rejects out-of-order work', async () => {
  const snapshot: TaskPlan = { ...initial, steps: [{ ...initial.steps[0], status: 'completed' }, initial.steps[1]] };
  const events: TaskExecutionEvent[] = [];
  const plan = createTaskPlanTool({ signal: new AbortController().signal, initialPlan: snapshot, onEvent: async event => { events.push(event); } });
  await expect(plan.invoke(initial)).rejects.toHaveProperty('code', 'INVALID_PLAN_TRANSITION');
  await expect(plan.invoke({ ...snapshot, id: 'replacement' })).rejects.toHaveProperty('code', 'INVALID_PLAN_TRANSITION');
  await expect(plan.invoke({ ...snapshot, steps: [...snapshot.steps].reverse() })).rejects.toHaveProperty('code', 'INVALID_PLAN_TRANSITION');
  const next = { ...snapshot, steps: [snapshot.steps[0], { ...snapshot.steps[1], status: 'in_progress' as const }] };
  await plan.invoke(next); await plan.invoke(next);
  expect(events).toHaveLength(1);
  const fresh = createTaskPlanTool({ signal: new AbortController().signal, onEvent: async () => {} });
  await expect(fresh.invoke({ ...initial, steps: [initial.steps[0], { ...initial.steps[1], status: 'in_progress' }] })).rejects.toHaveProperty('code', 'INVALID_PLAN_TRANSITION');
});

it('bounds the plan and respects cancellation before producing state', async () => {
  const events: TaskExecutionEvent[] = [];
  const plan = createTaskPlanTool({ signal: AbortSignal.abort(), onEvent: async event => { events.push(event); } });
  await expect(plan.invoke(initial)).rejects.toHaveProperty('name', 'AbortError');
  expect(events).toEqual([]);
  const bounded = createTaskPlanTool({ signal: new AbortController().signal, onEvent: async () => {} });
  await expect(bounded.invoke({ ...initial, steps: Array.from({length:13}, (_,index)=>({id:`s${index}`,title:'step',status:'pending'})) })).rejects.toThrow();
});
