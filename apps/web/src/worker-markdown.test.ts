import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect,it } from 'vitest';
import { ConversationWorkerCards } from './worker-cards.tsx';
import { emptyAgentStream,reduceAgentStream } from './agent-stream.ts';
const worker={workerId:'00000000-0000-4000-8000-000000000002',status:'running' as const,startedAt:'2026-12-12T08:00:00.000Z'};
it('renders completed Worker summaries as safe semantic Markdown',()=>{
 const html=renderToStaticMarkup(createElement(ConversationWorkerCards,{workers:[{...worker,status:'completed',summary:'### 核对结果\n\n**预算100元**\n\n- 原笔记未修改'}],parentStatus:'completed'}));
 expect(html).toContain('<h3>核对结果</h3>');expect(html).toContain('<strong>预算100元</strong>');expect(html).toContain('<li>原笔记未修改</li>');expect(html).toContain('不代表资料已保存');
});
it('renders Worker partial Markdown without losing its provisional status',()=>{
 const requestId='00000000-0000-4000-8000-000000000001';
 const stream=reduceAgentStream(emptyAgentStream(requestId),{requestId,id:1,event:{kind:'text_delta',role:'worker',workerId:worker.workerId,messageId:'partial',text:'**正在核对**\n\n<script>danger()</script>'}});
 const html=renderToStaticMarkup(createElement(ConversationWorkerCards,{workers:[worker],parentStatus:'running',stream}));
 expect(html).toContain('<strong>正在核对</strong>');expect(html).toContain('部分输出 · 尚未提交');expect(html).not.toContain('<script>');expect(html).not.toContain('danger()');
});
