import type { ApiServices } from "../../api/src/app.ts";
import type { FastifyRequest } from "fastify";
import type { Readable } from "node:stream";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { openLocalRuntime } from "./runtime.ts";
import type { ApiWorkerMessage, ApiParentMessage } from "./api-worker.ts";

export function installApiWorker(openRuntime: typeof openLocalRuntime): void {
  type Operation = { fullCancelled: boolean; injecting: boolean; id: number; execution: AbortController; reader: AbortController; ownsExecution: boolean; executionDone: boolean; readerDone: boolean; started: boolean; sequence: number; credit: boolean; body?: Readable; closeReader?: () => void; pump?: () => void };
  const active = new Map<number, Operation>();
  let runtime: Awaited<ReturnType<typeof openLocalRuntime>> | undefined;
  let initialization: Promise<Awaited<ReturnType<typeof openLocalRuntime>>> | undefined;
  let closing = false;
  let shutdown: Promise<void> | undefined;
  let drained: (() => void) | undefined;
  function send(message: ApiWorkerMessage) {
    if (process.connected) process.send?.(message, error => { if (error) void close(); });
  }
  function release(operation: Operation) {
    if (operation.injecting || !operation.readerDone || (operation.ownsExecution && !operation.executionDone)) return;
    if (active.get(operation.id) === operation) active.delete(operation.id);
    if (!active.size) drained?.();
  }
  function detach(operation: Operation) {
    operation.readerDone = true;
    operation.credit = false;
    // Before headers, let route acceptance publish its execution promise first.
    // Aborting injection early can reject while the accepted handler still runs.
    if (!operation.injecting || operation.started) operation.reader.abort();
    operation.closeReader?.();
    operation.body?.destroy();
    release(operation);
  }
  function cancel(operation: Operation) {
    operation.fullCancelled = true;
    if (operation.started && !operation.readerDone) send({ kind: 'stream-error', id: operation.id });
    operation.execution.abort();
    detach(operation);
  }
  function observeExecution(request: FastifyRequest, execution: Promise<unknown>) {
    const operation = active.get(Number(request.headers['x-ai-notes-local-request-id']));
    if (!operation || operation.ownsExecution) return;
    operation.ownsExecution = true;
    operation.executionDone = false;
    const settled = () => {
      operation.executionDone = true;
      if (operation.started) send({ kind: 'stream-operation-end', id: operation.id });
      release(operation);
    };
    void execution.then(settled, settled);
  }
  function close() {
    if (shutdown) return shutdown;
    closing = true;
    for (const operation of active.values()) cancel(operation);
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
  function startReader(operation: Operation, body: Readable) {
    operation.body = body;
    const finish = (error = false) => {
      if (operation.readerDone) return;
      operation.readerDone = true;
      operation.credit = false;
      send({ kind: error ? 'stream-error' : 'stream-end', id: operation.id });
      release(operation);
    };
    const pump = () => {
      if (operation.readerDone || !operation.credit) return;
      if (body.readableLength) {
        const chunk = body.read(Math.min(body.readableLength, 65536)) as Buffer | null;
        if (chunk) {
          operation.credit = false;
          send({ kind: 'stream-chunk', id: operation.id, sequence: operation.sequence++, body: chunk });
        }
      } else body.read(0);
    };
    operation.pump = pump;
    body.on('readable', pump);
    body.once('end', () => finish());
    body.once('error', () => finish(true));
    body.once('close', () => finish(!body.readableEnded));
    if (operation.readerDone || operation.reader.signal.aborted) body.destroy();
    else if (body.readableEnded) finish();
    else pump();
  }
  process.on('message', async (message: ApiParentMessage) => {
    if (message.kind === 'close') { await close(); return; }
    if (message.kind === 'initialize') {
      if (initialization || closing) return;
      initialization = openRuntime(process.argv[2]!, join(dirname(fileURLToPath(import.meta.url)), 'resources/postgres'), request => active.get(Number(request.headers['x-ai-notes-local-request-id']))?.execution.signal, observeExecution);
      try { runtime = await initialization; if (!closing) send({ kind: 'ready' }); }
      catch { process.exit(1); }
      return;
    }
    if (!runtime || closing) return;
    if (message.kind === 'diagnostic') {
      try {
        const services = runtime.app.getDecorator<ApiServices>('aiNotes');
        await services.runtimeManagement?.recordDiagnostic('desktop-local', { requestId: message.requestId, ...message.event });
        send({ kind: 'response', id: message.id, status: 200, headers: {}, body: Buffer.from('{}') });
      } catch { send({ kind: 'response', id: message.id, status: 400, headers: {}, body: Buffer.from('{}') }); }
      return;
    }
    if (message.kind === 'stream-pull') {
      const operation = active.get(message.id);
      if (operation && !operation.readerDone && !operation.credit && message.sequence === operation.sequence) { operation.credit = true; operation.pump?.(); }
      return;
    }
    if (message.kind === 'stream-cancel') { const operation = active.get(message.id); if (operation) detach(operation); return; }
    if (message.kind === 'cancel') { const operation = active.get(message.id); if (operation) cancel(operation); return; }
    if (message.kind === 'configure') {
      for (const operation of active.values()) cancel(operation);
      if (message.key) process.env.DEEPSEEK_API_KEY = message.key;
      else delete process.env.DEEPSEEK_API_KEY;
      process.env.AI_NOTES_ENABLE_MODEL = message.key ? '1' : '0';
      send({ kind: 'response', id: message.id, status: 200, headers: {}, body: Buffer.from('{}') });
      return;
    }
    if (message.kind !== "request") return;
    if (active.has(message.id) || active.size >= 8) {
      send({ kind: 'response', id: message.id, status: 429, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ error: '本地任务过多，请稍后重试', code: 'LOCAL_BUSY' })) });
      return;
    }
    const operation: Operation = { fullCancelled: false, injecting: true, id: message.id, execution: new AbortController(), reader: new AbortController(), ownsExecution: false, executionDone: true, readerDone: false, started: false, sequence: 1, credit: false };
    active.set(message.id, operation);
    try {
      const response = await runtime.app.inject({ method: message.method, url: message.url, headers: { ...message.headers, 'x-ai-notes-local-request-id': String(message.id) }, payload: message.body ? Buffer.from(message.body) : undefined, signal: message.stream ? operation.reader.signal : operation.execution.signal, ...(message.stream ? { payloadAsStream: true } : {}) });
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(response.headers)) if (value !== undefined && key !== 'content-length' && key !== 'transfer-encoding' && key !== 'set-cookie') headers[key] = Array.isArray(value) ? value.join(', ') : String(value);
      if (message.stream) {
        operation.started = true;
        send({ kind: 'stream-start', id: message.id, status: response.statusCode, headers, ownsExecution: operation.ownsExecution, executionDone: operation.executionDone });
        if (operation.fullCancelled) send({ kind: 'stream-error', id: message.id });
        operation.closeReader = () => { response.raw.res.destroy(); };
        startReader(operation, response.stream());
        if (operation.readerDone) detach(operation);
      } else {
        send({ kind: 'response', id: message.id, status: response.statusCode, headers, body: response.rawPayload });
        operation.readerDone = true;
      }
    } catch {
      operation.readerDone = true;
      if (message.stream) { if (!operation.reader.signal.aborted) send({ kind: 'stream-error', id: message.id }); }
      else if (!operation.execution.signal.aborted) send({ kind: 'response', id: message.id, status: 500, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ error: '本地操作未完成，请重试', code: 'LOCAL_ERROR' })) });
    } finally { operation.injecting = false; release(operation); }
  });
  process.once('disconnect', () => { void close(); });
}
