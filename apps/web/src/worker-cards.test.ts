import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { WorkerExecution } from '../../../packages/core/src/tasks.ts';
import { ConversationWorkerCards, mergeWorkerCards } from './worker-cards.tsx';
const startedAt = '2026-12-12T08:00:00.000Z';
const running: WorkerExecution = { workerId:'00000000-0000-4000-8000-000000000001',status:'running',startedAt };
const completed: WorkerExecution = { ...running,status:'completed',finishedAt:'2026-12-12T08:00:02.000Z',summary:'已核对两份合成资料' };
it('shows an expanded running worker in ordinary chat without claiming a saved result',()=>{
 const html=renderToStaticMarkup(createElement(ConversationWorkerCards,{workers:[running],parentStatus:'running'}));
 expect(html).toContain('Worker 子任务');expect(html).toContain('正在执行');expect(html).toContain('<details open=""');
 expect(html).toContain('不代表资料已保存');expect(html).not.toContain('100%');
});
it('retains a collapsed completed summary while the master is still replying',()=>{
 const html=renderToStaticMarkup(createElement(ConversationWorkerCards,{workers:[completed],parentStatus:'running'}));
 expect(html).toContain('已完成');expect(html).toContain('已核对两份合成资料');expect(html).not.toContain('<details open=""');
 expect(html).toContain('主助手仍在处理');
});
it('shows failed and cancelled states distinctly without a retry that creates another task',()=>{
 const html=renderToStaticMarkup(createElement(ConversationWorkerCards,{workers:[{...running,status:'failed',errorCode:'SOURCE_NOT_FOUND'},{...running,workerId:'00000000-0000-4000-8000-000000000002',status:'cancelled'}],parentStatus:'failed'}));
 expect(html).toContain('未完成');expect(html).toContain('已取消');expect(html).toContain('SOURCE_NOT_FOUND');expect(html).not.toContain('重新执行 Worker');
});
it('does not duplicate cards or revive a terminal worker from a late running snapshot',()=>{
 expect(mergeWorkerCards([completed],[running,running])).toEqual([completed]);
 expect(mergeWorkerCards([running],[completed,completed])).toEqual([completed]);
});
it('keeps a short heading and expandable bounded task description',()=>{
 const task='只读核对笔记《合成行程A》（source ID: 00000000-0000-4000-8000-000000000001，revision 1）。逐项核对时段和预算。';
 const html=renderToStaticMarkup(createElement(ConversationWorkerCards,{workers:[{...running,task}],parentStatus:'running'}));
 expect(html).toContain('class="worker-task">《合成行程A》</span>');expect(html).toContain('任务说明（摘要）');expect(html).toContain(task);
});
it('does not render an empty worker container',()=>{
 expect(renderToStaticMarkup(createElement(ConversationWorkerCards,{workers:[],parentStatus:'completed'}))).toBe('');
});
