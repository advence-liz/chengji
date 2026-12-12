import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect,it } from 'vitest';
import { RuntimeManagement, RuntimeDiagnosticEntry } from './runtime-management.tsx';
const diagnostic = { id:'synthetic',requestId:'00000000-0000-4000-8000-000000000001',runId:'00000000-0000-4000-8000-000000000002',toolName:null,toolCallId:'call-safe',stage:'model',durationMs:12,errorCode:null,model:'configured-model',modelSource:'configured' as const,observedModel:'response-model',availableTools:['read_note','run_script'],configVersion:3,inputTokens:0,outputTokens:null,usageKnown:false };
it('shows configured and observed models, actual tools and call identity without inventing usage',()=>{
 const html=renderToStaticMarkup(createElement(RuntimeDiagnosticEntry,{diagnostic}));
 expect(html).toContain('配置模型');expect(html).toContain('configured-model');expect(html).toContain('响应模型');expect(html).toContain('response-model');
 expect(html).toContain('本轮工具');expect(html).toContain('read_note');expect(html).toContain('run_script');expect(html).toContain('call-safe');
 expect(html).toContain('0／未知');
});
it('labels worker diagnostics separately from the master and legacy unknown role',()=>{
 const workerId='00000000-0000-4000-8000-000000000003';
 const worker=renderToStaticMarkup(createElement(RuntimeDiagnosticEntry,{diagnostic:{...diagnostic,agentRole:'worker',workerId}}));
 const master=renderToStaticMarkup(createElement(RuntimeDiagnosticEntry,{diagnostic:{...diagnostic,agentRole:'master'}}));
 const legacy=renderToStaticMarkup(createElement(RuntimeDiagnosticEntry,{diagnostic}));
 expect(worker).toContain('Worker');expect(worker).toContain(workerId);
 expect(master).toContain('Master');expect(legacy).toContain('Agent 身份未知');
});
it('distinguishes an empty actual set from unobserved legacy metadata',()=>{
 const empty=renderToStaticMarkup(createElement(RuntimeDiagnosticEntry,{diagnostic:{...diagnostic,availableTools:[]}}));
 const unknown=renderToStaticMarkup(createElement(RuntimeDiagnosticEntry,{diagnostic:{...diagnostic,availableTools:null,observedModel:null}}));
 expect(empty).toContain('本轮工具：无');expect(unknown).toContain('本轮工具：未知');expect(unknown).toContain('响应模型：未知');
});
it('keeps capability management separate from credential entry and exposes diagnostic privacy limits',()=>{const html=renderToStaticMarkup(createElement(RuntimeManagement,{onClose(){}}));expect(html).toContain('工具、Prompt 与运行配置');expect(html).toContain('管理开关不会授予资料写权限');expect(html).toContain('此页不保存模型密钥');expect(html).toContain('未知用量显示为未知');expect(html).toContain('诊断请求 ID');expect(html).not.toContain('type="password"');});
