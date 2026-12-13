import type { RuntimeSnapshot } from '../../../packages/agent/src/runtime-config.ts';
import type { AgentDiagnostic } from '../../../packages/agent/src/runtime-diagnostics.ts';
import { fork, type ChildProcess } from 'node:child_process';
import { closeSync, constants, fchmodSync, fsyncSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import type { HTTPMethods } from 'fastify';
import type { ApiRequest, ApiResponse, ApiWorkerMessage, ApiStreamStart, ApiStreamChunk } from './api-worker.ts';

import { assertRuntimeStopped, runtimePidFile } from './workspace-transfer.ts';

function persistRuntimePid(profile: string, pid: number | undefined) {
  if (!Number.isSafeInteger(pid) || !pid || pid <= 0) throw new Error('Invalid runtime worker PID');
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const descriptor = openSync(runtimePidFile(profile), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try { fchmodSync(descriptor, 0o600); writeSync(descriptor, `${pid}\n`); fsyncSync(descriptor); }
  finally { closeSync(descriptor); }
}

const streamChunkBytes = 64 * 1024;
type RuntimeResponse = ApiResponse | Response;
type StreamState = {
  controller?: ReadableStreamDefaultController<Uint8Array>;
  ownsExecution: boolean; executionDone: boolean; ended: boolean;
  nextSequence: number; awaitingChunk: boolean; pullPromise?: Promise<void>; finishPull?: () => void;
};
type Pending = {
  resolve(response: RuntimeResponse): void; reject(error: Error): void; finish(): void;
  disconnected: boolean; persistent: boolean; streamRequested: boolean; operationDone: boolean; stream?: StreamState;
};
export class LocalRuntimeProcess {
  private pending = new Map<number, Pending>();
  private nextId = 0;
  private stopped = false;
  private requests = 0;
  private uploads = 0;
  private configuring = false;
  private lifetime = new AbortController();
  private constructor(private child: ChildProcess) {}

  static async start(executable: string, worker: string, directory: string, env: NodeJS.ProcessEnv, translated = false) {
    const profile = dirname(directory);
    assertRuntimeStopped(profile);
    const child = fork(worker, [directory], { execPath: executable, env, serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const instance = new LocalRuntimeProcess(child);
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error('本地空间启动超时')); instance.stop(); }, translated ? 90_000 : 30_000);
      const failed = () => { clearTimeout(timer); reject(new Error('本地空间未能启动')); };
      child.once('error', failed);
      child.once('exit', failed);
      child.on('message', (message: ApiWorkerMessage | { kind: 'ready' }) => {
        if (message.kind === 'ready') { clearTimeout(timer); child.removeListener('error', failed); child.removeListener('exit', failed); resolve(); return; }
        instance.receive(message);
      });
    });
    child.on('error', () => instance.fail());
    child.on('exit', () => instance.fail());
    child.on('disconnect', () => instance.fail());
    try {
      persistRuntimePid(profile, child.pid);
      child.send({ kind: 'initialize' }, error => { if (error) instance.stop(); });
    } catch (error) { instance.stop(); await ready.catch(() => undefined); throw error; }
    await ready;
    return instance;
  }
  private finishStream(item: Pending) {
    const stream = item.stream;
    if (stream?.ended && (!stream.ownsExecution || stream.executionDone)) item.finish();
  }
  private settlePull(stream: StreamState) {
    stream.awaitingChunk = false;
    stream.finishPull?.(); stream.finishPull = undefined; stream.pullPromise = undefined;
  }
  private detachStream(id: number, item: Pending, error?: Error) {
    const stream = item.stream;
    if (!stream || stream.ended) return;
    stream.ended = true; this.settlePull(stream);
    if (error) { try { stream.controller?.error(error); } catch { /* Reader already closed. */ } }
    if (this.child.connected) this.child.send({ kind: 'stream-cancel', id }, () => undefined);
    this.finishStream(item);
  }
  private pullStream(id: number, item: Pending): Promise<void> {
    const stream = item.stream!;
    if (stream.ended || item.disconnected) return Promise.resolve();
    if (stream.awaitingChunk) return stream.pullPromise!;
    stream.awaitingChunk = true;
    stream.pullPromise = new Promise(resolve => { stream.finishPull = resolve; });
    const pending = stream.pullPromise;
    if (!this.child.connected) this.detachStream(id, item, new Error('本地流式连接已关闭'));
    else this.child.send({ kind: 'stream-pull', id, sequence: stream.nextSequence }, error => {
      if (error && this.pending.get(id) === item) this.detachStream(id, item, new Error('本地流式读取失败'));
    });
    return pending;
  }
  private startStream(message: ApiStreamStart, item: Pending) {
    if (!item.streamRequested || item.stream) {
      const error = new Error('本地流式响应无效'); item.reject(error);
      if (item.stream) this.detachStream(message.id, item, error); else item.finish();
      return;
    }
    if (!Number.isInteger(message.status) || message.status < 200 || message.status > 599 || typeof message.ownsExecution !== 'boolean' || typeof message.executionDone !== 'boolean' || !message.headers || typeof message.headers !== 'object' || Array.isArray(message.headers) || Object.values(message.headers).some(value => typeof value !== 'string')) {
      item.disconnected = true; item.reject(new Error('本地流式响应无效'));
      if (this.child.connected) this.child.send({ kind: 'stream-cancel', id: message.id }, () => undefined);
      if (!item.persistent || item.operationDone) item.finish();
      return;
    }
    const stream: StreamState = { ownsExecution: message.ownsExecution, executionDone: message.executionDone || item.operationDone, ended: false, nextSequence: 1, awaitingChunk: false };
    item.stream = stream;
    if (item.disconnected) { this.detachStream(message.id, item); return; }
    try {
      const body = [204,205,304].includes(message.status) ? null : new ReadableStream<Uint8Array>({
        start: controller => { stream.controller = controller; },
        pull: () => this.pullStream(message.id, item),
        cancel: () => { this.detachStream(message.id, item); },
      }, { highWaterMark: streamChunkBytes, size: chunk => chunk.byteLength });
      const response = new Response(body, { status: message.status, headers: message.headers });
      item.resolve(response);
      if (!body) this.detachStream(message.id, item);
    } catch {
      const error = new Error('本地流式响应无效'); item.reject(error); this.detachStream(message.id, item, error);
    }
  }
  private chunkStream(message: ApiStreamChunk, item: Pending) {
    const stream = item.stream;
    if (!stream || stream.ended) return;
    if (!stream.awaitingChunk || message.sequence !== stream.nextSequence || !(message.body instanceof Uint8Array) || !message.body.byteLength || message.body.byteLength > streamChunkBytes) {
      this.detachStream(message.id, item, new Error('本地流式响应无效')); return;
    }
    stream.nextSequence++;
    try { stream.controller!.enqueue(new Uint8Array(message.body)); }
    catch { this.detachStream(message.id, item, new Error('本地流式读取已关闭')); return; }
    this.settlePull(stream);
  }
  private receive(message: ApiWorkerMessage) {
    if (!message || typeof message !== 'object' || message.kind === 'ready' || !Number.isSafeInteger(message.id) || message.id <= 0) return;
    const item = this.pending.get(message.id);
    if (!item) return;
    switch (message.kind) {
      case 'response':
        if (item.stream) this.detachStream(message.id, item, new Error('本地流式响应无效'));
        else { item.finish(); item.resolve(message); }
        break;
      case 'stream-start': this.startStream(message, item); break;
      case 'stream-chunk': this.chunkStream(message, item); break;
      case 'stream-end': {
        const stream = item.stream;
        if (!stream) return;
        if (!stream.ended) { stream.ended = true; this.settlePull(stream); try { stream.controller?.close(); } catch { /* Reader already closed. */ } }
        this.finishStream(item); break;
      }
      case 'stream-operation-end':
        item.operationDone = true;
        if (item.stream) { item.stream.executionDone = true; this.finishStream(item); }
        else if (item.disconnected) item.finish();
        break;
      case 'stream-error': {
        const error = new Error('本地流式读取失败');
        if (item.stream) this.detachStream(message.id, item, error);
        else { item.disconnected = true; item.reject(error); if (!item.persistent || item.operationDone) item.finish(); }
        break;
      }
    }
  }
  private fail() {
    this.stopped = true;
    const error = new Error('本地空间已关闭，请重新打开应用');
    this.lifetime.abort(error);
    for (const item of [...this.pending.values()]) {
      if (item.stream) { item.stream.ended = true; this.settlePull(item.stream); try { item.stream.controller?.error(error); } catch { /* Reader already closed. */ } }
      item.finish(); item.reject(error);
    }
  }
  private send(message: Omit<ApiRequest, 'id'> | { kind: 'configure'; key: string | null } | {kind:'diagnostic';requestId:string;event:AgentDiagnostic}, signal: AbortSignal, disconnectSignal?: AbortSignal, onFinish?: () => void) {
    if (this.stopped || !this.child.connected) { onFinish?.(); return Promise.reject(new Error('本地空间未连接')); }
    if (signal.aborted) { onFinish?.(); return Promise.reject(signal.reason); }
    const id = ++this.nextId;
    return new Promise<RuntimeResponse>((resolve, reject) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        signal.removeEventListener('abort', cancel);
        disconnectSignal?.removeEventListener('abort', disconnect);
        this.pending.delete(id);
        onFinish?.();
      };
      const cancel = () => {
        if (item.stream && !item.stream.ended) {
          item.stream.ended = true; this.settlePull(item.stream);
          try { item.stream.controller?.error(signal.reason); } catch { /* Reader already closed. */ }
        }
        // Aborting a client wait is not proof that an owned execution settled.
        // Runtime shutdown may release locally because no further admission is possible.
        if (!item.stream?.ownsExecution || item.stream.executionDone || this.stopped) finish();
        if (this.child.connected) this.child.send({ kind: 'cancel', id }, () => undefined); reject(signal.reason);
      };
      const disconnect = () => {
        if (signal.aborted) cancel();
        else { item.disconnected = true; if (item.stream) this.detachStream(id, item, disconnectSignal?.reason); reject(disconnectSignal?.reason); }
      };
      const item: Pending = { resolve, reject, finish, disconnected: false, persistent: !!disconnectSignal, streamRequested: message.kind === 'request' && !!message.stream, operationDone: false };
      this.pending.set(id, item);
      signal.addEventListener('abort', cancel, { once: true });
      disconnectSignal?.addEventListener('abort', disconnect, { once: true });
      this.child.send({ ...message, id }, error => { if (error) { finish(); reject(new Error('本地操作发送失败')); } });
      if (disconnectSignal?.aborted) disconnect();
    });
  }
  async runtimeSnapshot():Promise<RuntimeSnapshot> {
    const response=await this.request(new Request('app://notes/api/runtime'));
    if(!response.ok) throw new Error('无法读取本地运行配置');
    return response.json() as Promise<RuntimeSnapshot>;
  }
  async recordDiagnostic(requestId:string,event:AgentDiagnostic):Promise<void> {
    if(this.pending.size>=8) return;
    const response=await this.send({kind:'diagnostic',requestId,event},AbortSignal.any([this.lifetime.signal,AbortSignal.timeout(5000)]));
    if(response.status!==200) throw new Error('本地诊断未记录');
  }
  async configure(key: string | null) {
    if (this.configuring) throw new Error('模型配置正在更新，请稍后重试');
    this.configuring = true;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new DOMException('本地操作超时', 'TimeoutError')), 120_000);
    try {
      const response = await this.send({ kind: 'configure', key }, AbortSignal.any([this.lifetime.signal, deadline.signal]));
      if (response.status < 200 || response.status >= 300) throw new Error('模型配置未能更新，请重试');
    } finally { clearTimeout(timer); this.configuring = false; }
  }
  async request(request: Request) {
    const url = new URL(request.url);
    if (url.protocol !== 'app:' || url.host !== 'notes' || !url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });
    if (this.stopped || !this.child.connected) throw new Error('本地空间已关闭，请重新打开应用');
    if (this.requests >= 8) throw new Error('本地操作过多，请稍后重试');
    if (request.body && this.uploads >= 2) throw new Error('同时上传的文件过多，请稍后重试');
    this.requests += 1;
    if (request.body) this.uploads += 1;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new DOMException('本地操作超时', 'TimeoutError')), 120_000);
    const signal = AbortSignal.any([request.signal, this.lifetime.signal, deadline.signal]);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let dispatched = false;
    const cancelBody = () => { void reader?.cancel().catch(() => undefined); };
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancelBody);
      reader?.releaseLock();
      this.requests -= 1;
      if (request.body) this.uploads -= 1;
    };
    signal.addEventListener('abort', cancelBody, { once: true });
    try {
      signal.throwIfAborted();
      let body: Uint8Array | undefined;
      if (request.body) {
        reader = request.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        for (;;) {
          const { done, value } = await reader.read();
          signal.throwIfAborted();
          if (done) break;
          size += value.byteLength;
          if (size > 201 * 1024 * 1024) { cancelBody(); return new Response('文件过大', { status: 413 }); }
          chunks.push(value);
        }
        body = Buffer.concat(chunks);
      }
      const headers: Record<string, string> = { origin: 'app://notes' };
      for (const name of ['content-type', 'range']) if (request.headers.has(name)) headers[name] = request.headers.get(name)!;
      const persistent = request.method === 'POST' && /^\/api\/conversations(?:\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/messages)?$/i.test(url.pathname);
      const replay = request.method === 'GET' && /^\/api\/conversations\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/requests\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/stream$/i.test(url.pathname);
      const streaming = (persistent || replay) && !!request.headers.get('accept')?.toLowerCase().includes('text/event-stream');
      if (streaming) headers.accept = request.headers.get('accept')!;
      dispatched = true;
      const response = await this.send({ kind: 'request', method: request.method as HTTPMethods, url: `${url.pathname}${url.search}`, headers, body, ...(streaming ? { stream: true } : {}) }, persistent ? AbortSignal.any([this.lifetime.signal, deadline.signal]) : signal, persistent ? request.signal : undefined, finish);
      if (response instanceof Response) return response;
      return new Response(response.status === 204 || request.method === 'HEAD' ? null : new Uint8Array(response.body), { status: response.status, headers: response.headers });
    } finally { if (!dispatched) finish(); }
  }
  async close() {
    if (this.stopped) return;
    const exited = new Promise<void>(resolve => this.child.once('exit', () => resolve()));
    this.fail();
    if (this.child.connected) this.child.send({ kind: 'close' }, () => undefined);
    const timer = setTimeout(() => this.child.kill(), 10_000);
    await exited;
    clearTimeout(timer);
  }
  stop() { this.fail(); this.child.kill(); }
}
