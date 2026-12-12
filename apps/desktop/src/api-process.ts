import type { RuntimeSnapshot } from '../../../packages/agent/src/runtime-config.ts';
import type { AgentDiagnostic } from '../../../packages/agent/src/runtime-diagnostics.ts';
import { fork, type ChildProcess } from 'node:child_process';
import { closeSync, constants, fchmodSync, fsyncSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import type { HTTPMethods } from 'fastify';
import type { ApiRequest, ApiResponse } from './api-worker.ts';

import { assertRuntimeStopped, runtimePidFile } from './workspace-transfer.ts';

function persistRuntimePid(profile: string, pid: number | undefined) {
  if (!Number.isSafeInteger(pid) || !pid || pid <= 0) throw new Error('Invalid runtime worker PID');
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const descriptor = openSync(runtimePidFile(profile), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try { fchmodSync(descriptor, 0o600); writeSync(descriptor, `${pid}\n`); fsyncSync(descriptor); }
  finally { closeSync(descriptor); }
}

type Pending = { resolve(response: ApiResponse): void; reject(error: Error): void; finish(): void };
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
      child.on('message', (message: ApiResponse | { kind: 'ready' }) => {
        if (message.kind === 'ready') { clearTimeout(timer); child.removeListener('error', failed); child.removeListener('exit', failed); resolve(); return; }
        const item = instance.pending.get(message.id);
        if (!item) return;
        item.finish(); item.resolve(message);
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
  private fail() {
    this.stopped = true;
    this.lifetime.abort(new Error('本地空间已关闭，请重新打开应用'));
    for (const item of [...this.pending.values()]) { item.finish(); item.reject(new Error('本地空间已关闭，请重新打开应用')); }
  }
  private send(message: Omit<ApiRequest, 'id'> | { kind: 'configure'; key: string | null } | {kind:'diagnostic';requestId:string;event:AgentDiagnostic}, signal: AbortSignal, disconnectSignal?: AbortSignal, onFinish?: () => void) {
    if (this.stopped || !this.child.connected) { onFinish?.(); return Promise.reject(new Error('本地空间未连接')); }
    if (signal.aborted) { onFinish?.(); return Promise.reject(signal.reason); }
    const id = ++this.nextId;
    return new Promise<ApiResponse>((resolve, reject) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        signal.removeEventListener('abort', cancel);
        disconnectSignal?.removeEventListener('abort', disconnect);
        this.pending.delete(id);
        onFinish?.();
      };
      const cancel = () => { finish(); if (this.child.connected) this.child.send({ kind: 'cancel', id }, () => undefined); reject(signal.reason); };
      const disconnect = () => { if (signal.aborted) cancel(); else reject(disconnectSignal?.reason); };
      this.pending.set(id, { resolve, reject, finish });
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
      dispatched = true;
      const response = await this.send({ kind: 'request', method: request.method as HTTPMethods, url: `${url.pathname}${url.search}`, headers, body }, persistent ? AbortSignal.any([this.lifetime.signal, deadline.signal]) : signal, persistent ? request.signal : undefined, finish);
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
