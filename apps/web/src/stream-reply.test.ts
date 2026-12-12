import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect,it } from 'vitest';
import { emptyAgentStream,reduceAgentStream } from './agent-stream.ts';
import { AgentStreamReply } from './stream-reply.tsx';
import { ConversationWorkerCards } from './worker-cards.tsx';
const requestId='00000000-0000-4000-8000-000000000001';
const workerId='00000000-0000-4000-8000-000000000002';
const view=reduceAgentStream(emptyAgentStream(requestId),{requestId,id:1,event:{kind:'text_delta',role:'master',messageId:'master-text',text:'首段正在生成'}});
it('renders received master text before completion and marks it provisional',()=>{
 const html=renderToStaticMarkup(createElement(AgentStreamReply,{view,parentStatus:'running'}));
 expect(html).toContain('首段正在生成');expect(html).toContain('尚未提交');expect(html).toContain('助手流式输出');
 expect(html).not.toContain('保存为新笔记');
});
it('renders provisional Master Markdown as semantic content without committing it',()=>{
 const markdown=reduceAgentStream(emptyAgentStream(requestId),{requestId,id:1,event:{kind:'text_delta',role:'master',messageId:'markdown',text:'# 核对结果\n\n**重点**\n\n- 条目'}});
 const html=renderToStaticMarkup(createElement(AgentStreamReply,{view:markdown,parentStatus:'running'}));
 expect(html).toContain('<h1>核对结果</h1>');expect(html).toContain('<strong>重点</strong>');expect(html).toContain('<li>条目</li>');
 expect(html).toContain('尚未提交');expect(html).not.toContain('保存为新笔记');
});
it('does not duplicate provisional master text after authoritative completion',()=>{
 expect(renderToStaticMarkup(createElement(AgentStreamReply,{view,parentStatus:'completed'}))).not.toContain('首段正在生成');
});
it('shows real tool lifecycle without claiming tool-end means a successful write',()=>{
 const tools=reduceAgentStream(view,{requestId,id:2,event:{kind:'tool_end',role:'master',toolCallId:'write-call',toolName:'create_note'}});
 const html=renderToStaticMarkup(createElement(AgentStreamReply,{view:tools,parentStatus:'running'}));
 expect(html).toContain('工具调用过程');expect(html).toContain('调用结束');expect(html).not.toContain('已保存');
});
it('shows fallback notice while preserving the received draft',()=>{
 const html=renderToStaticMarkup(createElement(AgentStreamReply,{view:{...view,notice:'STREAM_UNAVAILABLE'},parentStatus:'running'}));
 expect(html).toContain('首段正在生成');expect(html).toContain('普通请求与状态轮询');
});
it('uses authoritative Worker snapshots after the parent finishes, not stale replay cards',()=>{
 const stream=reduceAgentStream(view,{requestId,id:2,event:{kind:'worker_state',worker:{workerId,status:'running',startedAt:'2026-12-12T08:00:00.000Z',task:'旧尝试'}}});
 expect(renderToStaticMarkup(createElement(ConversationWorkerCards,{workers:[],parentStatus:'completed',stream}))).toBe('');
});
it('renders streamed Worker state and partial text before persistent summary exists',()=>{
 let stream=reduceAgentStream(view,{requestId,id:2,event:{kind:'worker_state',worker:{workerId,status:'running',startedAt:'2026-12-12T08:00:00.000Z',task:'核对资料'}}});
 stream=reduceAgentStream(stream,{requestId,id:3,event:{kind:'text_delta',role:'worker',workerId,messageId:'worker-text',text:'Worker 首段'}});
 const html=renderToStaticMarkup(createElement(ConversationWorkerCards,{workers:[],parentStatus:'running',stream}));
 expect(html).toContain('核对资料');expect(html).toContain('Worker 首段');expect(html).toContain('Worker 流式输出');
});
