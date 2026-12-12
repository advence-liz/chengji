import type { ApiServices } from '../../api/src/app.ts';
import type { AgentDiagnostic } from '../../../packages/agent/src/runtime-diagnostics.ts';
import type { HTTPMethods } from 'fastify';
import type { IncomingHttpHeaders } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLocalRuntime } from './runtime.ts';

export type ApiRequest = { kind: 'request'; id: number; method: HTTPMethods; url: string; headers: IncomingHttpHeaders; body?: Uint8Array };
export type ApiResponse = { kind: 'response'; id: number; status: number; headers: Record<string, string>; body: Uint8Array };
const active = new Map<number, AbortController>();
let runtime: Awaited<ReturnType<typeof openLocalRuntime>> | undefined;
let initialization: Promise<Awaited<ReturnType<typeof openLocalRuntime>>> | undefined;
let closing = false;
let shutdown: Promise<void> | undefined;
let drained: (() => void) | undefined;
function send(message: ApiResponse | { kind: 'ready' }) {
  if (process.connected) process.send?.(message, error => { if (error) void close(); });
}
function close() {
  if (shutdown) return shutdown;
  closing = true;
  for (const controller of active.values()) controller.abort();
  shutdown = (async () => {
    try {
      const opened = await initialization;
      if (active.size) await new Promise<void>(resolve => { drained = resolve; });
      await opened?.close();
      process.exit(0);
    } catch { process.exit(1); }
  })();
  return shutdown;
}
process.on('message', async (message: ApiRequest | { kind: 'initialize' } | { kind: 'cancel'; id: number } | { kind: 'configure'; id: number; key: string | null } | {kind:'diagnostic';id:number;requestId:string;event:AgentDiagnostic} | { kind: 'close' }) => {
  if (message.kind === 'close') { await close(); return; }
  if (message.kind === 'initialize') {
    if (initialization || closing) return;
    initialization = openLocalRuntime(process.argv[2]!, join(dirname(fileURLToPath(import.meta.url)), 'resources/postgres'), request => active.get(Number(request.headers['x-ai-notes-local-request-id']))?.signal);
    try { runtime = await initialization; if (!closing) send({ kind: 'ready' }); }
    catch { process.exit(1); }
    return;
  }
  if (!runtime || closing) return;
  if(message.kind==='diagnostic') {
    try {
      const services=runtime.app.getDecorator<ApiServices>('aiNotes');
      await services.runtimeManagement?.recordDiagnostic('desktop-local',{requestId:message.requestId,...message.event});
      send({kind:'response',id:message.id,status:200,headers:{},body:Buffer.from('{}')});
    } catch {send({kind:'response',id:message.id,status:400,headers:{},body:Buffer.from('{}')});}
    return;
  }
  if (message.kind === 'cancel') { active.get(message.id)?.abort(); return; }
  if (message.kind === 'configure') {
    for (const controller of active.values()) controller.abort();
    if (message.key) process.env.DEEPSEEK_API_KEY = message.key;
    else delete process.env.DEEPSEEK_API_KEY;
    process.env.AI_NOTES_ENABLE_MODEL = message.key ? '1' : '0';
    send({ kind: 'response', id: message.id, status: 200, headers: {}, body: Buffer.from('{}') } satisfies ApiResponse);
    return;
  }
  if (closing || active.size >= 8) {
    send({ kind: 'response', id: message.id, status: 429, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ error: '本地任务过多，请稍后重试', code: 'LOCAL_BUSY' })) } satisfies ApiResponse);
    return;
  }
  const controller = new AbortController();
  active.set(message.id, controller);
  try {
    const response = await runtime.app.inject({ method: message.method, url: message.url, headers: { ...message.headers, 'x-ai-notes-local-request-id': String(message.id) }, payload: message.body ? Buffer.from(message.body) : undefined, signal: controller.signal });
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(response.headers)) if (value !== undefined && key !== 'content-length' && key !== 'transfer-encoding' && key !== 'set-cookie') headers[key] = Array.isArray(value) ? value.join(', ') : String(value);
    send({ kind: 'response', id: message.id, status: response.statusCode, headers, body: response.rawPayload } satisfies ApiResponse);
  } catch {
    if (!controller.signal.aborted) send({ kind: 'response', id: message.id, status: 500, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ error: '本地操作未完成，请重试', code: 'LOCAL_ERROR' })) } satisfies ApiResponse);
  } finally { active.delete(message.id); if (!active.size) drained?.(); }
});
process.once('disconnect', () => { void close(); });
