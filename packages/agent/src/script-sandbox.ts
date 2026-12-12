import { Worker } from 'node:worker_threads';
import { DomainError } from '../../core/src/index.ts';

export type SandboxFile = { name: string; mime: string; text: string };
export type ScriptSandboxInput = { code: string; input: unknown; signal?: AbortSignal };
export type ScriptSandboxResult = { value: unknown; files: SandboxFile[] };
const maxOutputBytes = 1024 * 1024;
let activeWorkers = 0;

export async function runSandboxScript({ code, input, signal }: ScriptSandboxInput): Promise<ScriptSandboxResult> {
  signal?.throwIfAborted();
  if (typeof code !== 'string' || !code.trim() || code.length > 20_000) throw new DomainError('INVALID_SCRIPT', '脚本不能为空且不能超过 20000 字符');
  let inputJson: string | undefined;
  try { inputJson = JSON.stringify(input); }
  catch { throw new DomainError('INVALID_SCRIPT_INPUT', '脚本输入必须为 JSON'); }
  if (inputJson === undefined || Buffer.byteLength(inputJson) > maxOutputBytes) throw new DomainError('INVALID_SCRIPT_INPUT', '脚本 JSON 输入不能超过 1 MB');
  if (activeWorkers >= 2) throw new DomainError('AGENT_BUSY', '脚本执行并发已满，请稍后重试', 429);
  const worker = new Worker(new URL('./script-sandbox-worker.cjs', import.meta.url), { workerData: { code, inputJson }, resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 } });
  activeWorkers += 1;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown, result?: ScriptSandboxResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      void worker.terminate().then(() => {
        activeWorkers -= 1;
        if (error) reject(error); else resolve(result!);
      }, reason => { activeWorkers -= 1; reject(error ?? reason); });
    };
    const abort = () => finish(signal?.reason ?? new DOMException('脚本已取消', 'AbortError'));
    const timer = setTimeout(() => finish(new DomainError('SCRIPT_TIMEOUT', '脚本超过执行时限', 408)), 3000);
    worker.once('message', (message: { error?: string; valueJson?: string; files?: SandboxFile[] }) => {
      if (message.error) return finish(new DomainError(message.error, message.error === 'SCRIPT_TIMEOUT' ? '脚本超过执行时限' : message.error === 'SCRIPT_OUTPUT_LIMIT' ? '脚本成果超出格式、数量或大小限制' : '脚本未能完成，请检查语法、输入和资源用量'));
      try { finish(undefined, { value: JSON.parse(message.valueJson!), files: message.files! }); }
      catch { finish(new DomainError('SCRIPT_FAILED', '脚本未返回有效 JSON')); }
    });
    worker.once('error', () => finish(new DomainError('SCRIPT_FAILED', '脚本隔离进程未能完成')));
    worker.once('exit', () => finish(new DomainError('SCRIPT_FAILED', '脚本隔离进程提前退出')));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}
