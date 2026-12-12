import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { shouldPollTasks, taskIsActive, taskStatusLabel, TaskPlanDetails } from './background-tasks';

it('shows ordered Agent-reported steps without fabricating percentages or successful operation receipts',()=>{
  const html=renderToStaticMarkup(createElement(TaskPlanDetails,{plan:{id:'plan',title:'核对来源',steps:[{id:'read',title:'读取资料',status:'completed'},{id:'answer',title:'给出结论',status:'in_progress'}]}}));
  expect(html).toContain('读取资料');expect(html).toContain('Agent 标记完成');expect(html).toContain('正在执行');
  expect(html.indexOf('读取资料')).toBeLessThan(html.indexOf('给出结论'));
  expect(html).toContain('不是操作回执');expect(html).not.toContain('<progress');expect(html).not.toContain('%');
});

it('distinguishes accepted, executing, cancellation requested and actually cancelled outcomes', () => {
  expect(taskStatusLabel({ status: 'queued', cancelRequested: false })).toBe('已排队，尚未处理');
  expect(taskStatusLabel({ status: 'running', cancelRequested: false })).toBe('正在处理');
  expect(taskStatusLabel({ status: 'running', cancelRequested: true })).toBe('已请求取消，等待执行停止');
  expect(taskStatusLabel({ status: 'cancelled', cancelRequested: true })).toBe('已取消');
  expect(taskStatusLabel({ status: 'completed', cancelRequested: false })).toBe('已完成');
  expect(taskStatusLabel({ status: 'waiting_approval', cancelRequested: false })).toBe('等待你确认操作');
  expect(taskStatusLabel({ status: 'waiting_input', cancelRequested: false })).toBe('等待你补充信息');
  expect(taskStatusLabel({ status: 'unknown', cancelRequested: false })).toBe('执行结果待核查');
  expect(taskStatusLabel({ status: 'failed', cancelRequested: false })).toBe('执行失败');
});

it('polls only visible pending work and stops after terminal states', () => {
  expect(shouldPollTasks([{ status: 'running' }], false)).toBe(false);
  expect(shouldPollTasks([{ status: 'queued' }], true)).toBe(true);
  expect(shouldPollTasks([{ status: 'waiting_approval' }], true)).toBe(true);
  expect(shouldPollTasks([{ status: 'waiting_input' }], true)).toBe(true);
  expect(shouldPollTasks([{ status: 'running' }], true)).toBe(true);
  expect(shouldPollTasks([{ status: 'completed' }, { status: 'failed' }, { status: 'cancelled' }], true)).toBe(false);
  expect(shouldPollTasks([], true)).toBe(false);
  expect(taskIsActive({ status: 'cancelled' })).toBe(false);
});
