import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { DomainError, type BusinessResult } from '../../core/src/index.ts';

const inputSchema = z.object({ code:z.string().trim().min(1).max(20_000),input:z.json(),saveFiles:z.boolean().default(false),folderId:z.string().uuid().nullable().optional(),parentFileId:z.string().uuid().optional() }).strict().refine(input=>!input.parentFileId||input.saveFiles,'Parent artifact requires saved files');
export type ScriptToolInput = z.infer<typeof inputSchema>;
export type ScriptCapability = (input:ScriptToolInput,signal:AbortSignal) => Promise<unknown>;
export function scriptTool(run:ScriptCapability,signal:AbortSignal,results:BusinessResult[],allowWrites:boolean) {
  let used = false;
  return tool(async input => {
    signal.throwIfAborted();
    let data:unknown;
    try {
      if (used) throw new DomainError('SCRIPT_CALL_LIMIT','每轮只能执行一次受限脚本');
      used = true;
      if (JSON.stringify(input.input).length>64_000) throw new DomainError('SCRIPT_INPUT_LIMIT','脚本输入数据过大');
      if (input.saveFiles && !allowWrites) throw new DomainError('WORKSPACE_READ_ONLY','本轮未授权保存生成文件');
      data = await run(input,signal);
      signal.throwIfAborted();
      if (JSON.stringify(data).length>16_000) throw new DomainError('SCRIPT_OUTPUT_LIMIT','脚本回执过大，请减少输出');
    } catch (reason) {
      signal.throwIfAborted();
      data = reason instanceof DomainError ? { outcome:'failed',code:reason.code,error:reason.message } : { outcome:'failed',code:'SCRIPT_FAILED',error:'脚本未完成，请检查代码与任务回执。' };
    }
    results.push({ tool:'run_script',query:input,data });
    return JSON.stringify(data);
  },{ name:'run_script',description:'Compute JSON data in an isolated JavaScript sandbox with no filesystem, network, shell, process or host objects. Use an expression or (input)=>value. emitFile(name,mime,text) can produce at most five text artifacts; saveFiles=true persists them only under explicit workspace-write permission. Without it they are previews, not saved files. Only one script per turn, strict CPU/memory/output limits; cite actual saved source receipts.',schema:inputSchema });
}
