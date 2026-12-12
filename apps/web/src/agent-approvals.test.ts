import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect,it } from 'vitest';
import type { AgentRun } from '../../../packages/core/src/runs';
import { AgentRunCard,agentRunLabel } from './agent-approvals';
const run:AgentRun={id:'run',conversationId:'conversation',requestId:'request',status:'waiting_approval',pending:{id:'pending',value:{kind:'approval',tool:'trash_note',toolCallId:'call',description:'Move existing note to trash',args:{id:'target',baseRevision:7,title:'<script>untrusted</script>'}}},error:null,createdAt:'',updatedAt:''};
it('shows immutable impact, explicit approve/reject/cancel and escapes untrusted source text',()=>{
  const html=renderToStaticMarkup(createElement(AgentRunCard,{run,busy:false,onResume:()=>{},onCancel:()=>{}}));
  expect(html).toContain('等待你确认操作');expect(html).toContain('baseRevision');expect(html).toContain('target');
  expect(html).toContain('批准并继续');expect(html).toContain('拒绝此操作');expect(html).toContain('取消整个任务');
  expect(html).not.toContain('<script>');expect(html).toContain('&lt;script&gt;');
});
it('makes accepted versus actually completed explicit and renders clarification as a required answer',()=>{
  expect(agentRunLabel({status:'queued'})).not.toContain('完成');
  const queued=renderToStaticMarkup(createElement(AgentRunCard,{run:{...run,status:'queued'},busy:false,onResume:()=>{},onCancel:()=>{}}));
  expect(queued).toContain('等待恢复执行');expect(queued).not.toContain('批准并继续');
  const html=renderToStaticMarkup(createElement(AgentRunCard,{run:{...run,status:'waiting_input',pending:{id:'question',value:{kind:'clarification',question:'Which note?'}}},busy:false,onResume:()=>{},onCancel:()=>{}}));
  expect(html).toContain('Which note?');expect(html).toContain('textarea');expect(html).toContain('补充并继续');expect(html).not.toContain('批准并继续');
});
