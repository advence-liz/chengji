import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fork } from 'node:child_process';
import { LocalRuntimeProcess } from './api-process.ts';

vi.mock('node:child_process', () => ({ fork: vi.fn() }));

type Message = { kind: string; id: number };
class Worker extends EventEmitter {
  pid = process.pid;
  connected = true;
  sent: Message[] = [];
  send = vi.fn((message: Message, callback?: (error: Error | null) => void) => { this.sent.push(message); callback?.(null); return true; });
  kill = vi.fn(() => { this.connected = false; this.emit('exit', 0); return true; });
  respond(status = 200, message = this.sent.at(-1)!) {
    this.emit('message', { kind: 'response', id: message.id, status, headers: {}, body: new Uint8Array() });
  }
}
function observe<T>(promise: Promise<T>) {
  return promise.then(value => ({ value, error: undefined }), error => ({ value: undefined, error: error as Error }));
}
function upload(signal?: AbortSignal) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn(() => undefined);
  const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; }, cancel });
  const request = new Request('app://notes/api/assets', { method: 'POST', body, duplex: 'half', signal } as RequestInit);
  return { request, cancel, controller };
}
const tick = async () => { for (let index = 0; index < 8; index++) await Promise.resolve(); };

describe('runtime startup PID handshake', () => {
  let profile: string;
  beforeEach(() => { vi.mocked(fork).mockReset(); profile = mkdtempSync(join(tmpdir(), 'ai-notes-runtime-handshake-')); });
  afterEach(() => { rmSync(profile, { recursive: true, force: true }); });
  it('persists a restricted worker PID before authorizing database initialization', async () => {
    const worker = new Worker();
    worker.send.mockImplementation(message => {
      expect(message).toEqual({ kind: 'initialize' });
      const marker = join(profile, 'runtime-worker.pid');
      expect(readFileSync(marker, 'utf8')).toBe(`${worker.pid}\n`);
      expect(statSync(marker).mode & 0o777).toBe(0o600);
      worker.emit('message', { kind: 'ready' });
      return true;
    });
    vi.mocked(fork).mockReturnValue(worker as unknown as ReturnType<typeof fork>);
    const opening = LocalRuntimeProcess.start('/electron', '/api-worker.mjs', join(profile, 'workspace'), {});
    const outcome = await Promise.race([opening.then(value => ({ value })), new Promise<{ value: undefined }>(resolve => setTimeout(() => resolve({ value: undefined }), 200))]);
    worker.kill();
    expect(worker.send).toHaveBeenCalledWith({ kind: 'initialize' }, expect.any(Function));
    expect(outcome.value).toBeDefined();
  });
  it.each([`${process.pid}\n`, 'invalid', '0\n'])('refuses to fork over a live or invalid previous worker marker %j', async marker => {
    writeFileSync(join(profile, 'runtime-worker.pid'), marker);
    const worker = new Worker(); vi.mocked(fork).mockReturnValue(worker as unknown as ReturnType<typeof fork>);
    const opening = observe(LocalRuntimeProcess.start('/electron', '/api-worker.mjs', join(profile, 'workspace'), {}));
    worker.emit('message', { kind: 'ready' });
    const result = await opening;
    expect(result.error?.message).toContain('runtime');
    expect(fork).not.toHaveBeenCalled();
  });
  it('refuses to fork when OS permissions prevent confirming the previous worker is dead', async () => {
    writeFileSync(join(profile, 'runtime-worker.pid'), `${process.pid}\n`);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('synthetic permission refusal'), { code: 'EPERM' }); });
    try {
      await expect(LocalRuntimeProcess.start('/electron', '/api-worker.mjs', join(profile, 'workspace'), {})).rejects.toThrow('Cannot confirm previous runtime');
      expect(fork).not.toHaveBeenCalled();
    } finally { kill.mockRestore(); }
  });
  it('allows a translated worker to become ready after thirty seconds without relaxing native startup', async () => {
    vi.useFakeTimers();
    const worker = new Worker(); vi.mocked(fork).mockReturnValue(worker as unknown as ReturnType<typeof fork>);
    let runtime: LocalRuntimeProcess | undefined;
    try {
      const opening = observe(LocalRuntimeProcess.start('/electron', '/api-worker.mjs', join(profile, 'workspace'), {}, true));
      await vi.advanceTimersByTimeAsync(45_000);
      expect(worker.kill).not.toHaveBeenCalled();
      worker.emit('message', { kind: 'ready' });
      const result = await opening;
      runtime = result.value;
      expect(result.error).toBeUndefined();
      expect(runtime).toBeDefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally { runtime?.stop(); vi.useRealTimers(); }
  });
  it('terminates a translated worker that has not become ready within ninety seconds', async () => {
    vi.useFakeTimers();
    const worker = new Worker(); vi.mocked(fork).mockReturnValue(worker as unknown as ReturnType<typeof fork>);
    try {
      const opening = observe(LocalRuntimeProcess.start('/electron', '/api-worker.mjs', join(profile, 'workspace'), {}, true));
      await vi.advanceTimersByTimeAsync(89_999);
      expect(worker.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect((await opening).error?.message).toContain('启动超时');
      expect(worker.kill).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it('retains the original thirty second initialization timeout', async () => {
    vi.useFakeTimers();
    const worker = new Worker(); vi.mocked(fork).mockReturnValue(worker as unknown as ReturnType<typeof fork>);
    try {
      const opening = observe(LocalRuntimeProcess.start('/electron', '/api-worker.mjs', join(profile, 'workspace'), {}));
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await opening).error?.message).toContain('启动超时');
      expect(worker.kill).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

describe('local runtime process admission and cancellation', () => {
  let worker: Worker;
  let runtime: LocalRuntimeProcess;
  let profile: string;
  beforeEach(async () => {
    vi.useFakeTimers();
    profile = mkdtempSync(join(tmpdir(), 'ai-notes-runtime-process-'));
    worker = new Worker();
    vi.mocked(fork).mockReturnValue(worker as unknown as ReturnType<typeof fork>);
    const opening = LocalRuntimeProcess.start('/electron', '/api-worker.mjs', join(profile, 'workspace'), {});
    worker.emit('message', { kind: 'ready' });
    runtime = await opening;
    worker.sent = []; worker.send.mockClear();
  });
  afterEach(async () => { runtime.stop(); await tick(); vi.useRealTimers(); rmSync(profile, { recursive: true, force: true }); });

  it('reserves request slots before reading a body', async () => {
    const active = Array.from({ length: 8 }, () => observe(runtime.request(new Request('app://notes/api/notes'))));
    const body = upload();
    const result = observe(runtime.request(body.request));
    await tick();
    body.controller.close();
    await tick();
    const outcome = await result;
    expect(outcome.error?.message).toContain('过多');
    expect(body.request.bodyUsed).toBe(false);
    worker.kill();
    await Promise.all(active);
  });

  it('allows only two upload readers and releases both quotas after abort', async () => {
    const abort = new AbortController();
    const first = upload(abort.signal); const second = upload(); const third = upload();
    const pending = [observe(runtime.request(first.request)), observe(runtime.request(second.request))];
    const rejected = observe(runtime.request(third.request));
    await tick(); third.controller.close(); await tick();
    expect((await rejected).error?.message).toContain('上传');
    expect(third.request.bodyUsed).toBe(false);
    abort.abort(); await tick();
    expect((await pending[0]).error?.name).toBe('AbortError');
    const next = upload(); const nextResult = observe(runtime.request(next.request));
    await tick(); expect(next.request.bodyUsed).toBe(true);
    worker.kill(); await Promise.all([...pending, nextResult]);
  });

  it('cancels a pending reader and settles even if its source cancellation never resolves', async () => {
    const abort = new AbortController();
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    const body = new ReadableStream<Uint8Array>({ cancel });
    const result = observe(runtime.request(new Request('app://notes/api/assets', { method: 'POST', body, duplex: 'half', signal: abort.signal } as RequestInit)));
    abort.abort(); await tick();
    expect(cancel).toHaveBeenCalledOnce();
    expect((await result).error?.name).toBe('AbortError');
    expect(worker.sent).toHaveLength(0);
  });

  it('uses one 120 second deadline across body reading and worker response', async () => {
    const body = upload();
    const result = observe(runtime.request(body.request));
    await vi.advanceTimersByTimeAsync(119_000);
    body.controller.close(); await tick();
    expect(worker.sent[0]?.kind).toBe('request');
    await vi.advanceTimersByTimeAsync(1000);
    expect((await result).error?.name).toBe('TimeoutError');
    expect(worker.sent.at(-1)?.kind).toBe('cancel');
  });

  it('times out an unfinished upload and releases its reader', async () => {
    const body = upload(); const result = observe(runtime.request(body.request));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(body.cancel).toHaveBeenCalledOnce();
    expect((await result).error?.name).toBe('TimeoutError');
    expect(worker.sent).toHaveLength(0);
  });

  it.each(['exit', 'error', 'disconnect', 'close'] as const)('ends body reading on worker %s', async event => {
    const body = upload(); const result = observe(runtime.request(body.request));
    let closing: Promise<void> | undefined;
    if (event === 'close') { closing = runtime.close(); worker.kill(); }
    else if (event === 'error') worker.emit('error', new Error('synthetic failure'));
    else worker.emit(event, 1);
    await tick();
    expect(body.cancel).toHaveBeenCalledOnce();
    expect((await result).error?.message).toContain('关闭');
    await closing;
  });

  it('keeps one bounded configuration slot available when all request slots are full', async () => {
    const requests = Array.from({ length: 8 }, () => observe(runtime.request(new Request('app://notes/api/notes'))));
    const control = observe(runtime.configure(null)); await tick();
    const message = worker.sent.find(message => message.kind === 'configure');
    expect(message).toBeDefined();
    expect((await observe(runtime.configure(null))).error?.message).toContain('配置');
    worker.respond(200, message!);
    expect((await control).error).toBeUndefined();
    const retry = observe(runtime.configure(null)); worker.respond();
    expect((await retry).error).toBeUndefined();
    worker.kill(); await Promise.all(requests);
  });

  it('forwards a bounded binary body and releases admission after success', async () => {
    const body = upload();
    const result = observe(runtime.request(body.request));
    body.controller.enqueue(new Uint8Array([0, 128, 255])); body.controller.close(); await tick();
    expect(worker.sent.at(-1)).toMatchObject({ kind: 'request', method: 'POST', url: '/api/assets', headers: { origin: 'app://notes' }, body: Buffer.from([0, 128, 255]) });
    worker.respond(201);
    expect((await result).value?.status).toBe(201);
    const next = observe(runtime.request(new Request('app://notes/api/notes')));
    worker.respond(); expect((await next).value?.status).toBe(200);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('frees body admission when a stream fails', async () => {
    const body = upload(); const result = observe(runtime.request(body.request));
    body.controller.error(new Error('synthetic stream failure'));
    expect((await result).error?.message).toBe('synthetic stream failure');
    const uploads = [upload(), upload()];
    const next = uploads.map(body => observe(runtime.request(body.request)));
    await tick();
    expect(uploads.every(body => body.request.bodyUsed)).toBe(true);
    worker.kill(); await Promise.all(next);
  });

  it('cancels an in-flight worker request and reuses its request slot', async () => {
    const abort = new AbortController();
    const result = observe(runtime.request(new Request('app://notes/api/notes', { signal: abort.signal })));
    const message = worker.sent.at(-1)!;
    abort.abort();
    expect((await result).error?.name).toBe('AbortError');
    expect(worker.sent.at(-1)).toEqual({ kind: 'cancel', id: message.id });
    const next = observe(runtime.request(new Request('app://notes/api/notes')));
    worker.respond(); expect((await next).value?.status).toBe(200);
  });

  it.each(['/api/conversations', '/api/conversations/11111111-2222-4333-8444-555555555555/messages'])('detaches renderer cancellation for delivered persistent POST %s and accepts its late reply', async path => {
    const abort = new AbortController();
    const result = observe(runtime.request(new Request(`app://notes${path}`, { method: 'POST', body: '{}', signal: abort.signal })));
    await tick(); const message = worker.sent.at(-1)!;
    expect(message.kind).toBe('request');
    abort.abort(); expect((await result).error?.name).toBe('AbortError');
    expect(worker.sent.filter(message => message.kind === 'cancel')).toHaveLength(0);
    worker.respond(201, message); await tick();
    expect(vi.getTimerCount()).toBe(0);
    const next = observe(runtime.request(new Request('app://notes/api/notes')));
    worker.respond(); expect((await next).value?.status).toBe(200);
  });

  it('retains bounded admission until a detached persistent request actually completes', async () => {
    const abort = new AbortController();
    const result = observe(runtime.request(new Request('app://notes/api/conversations', { method: 'POST', body: '{}', signal: abort.signal })));
    await tick(); const persistent = worker.sent.at(-1)!;
    abort.abort(); await result;
    const waiting = Array.from({ length: 7 }, () => observe(runtime.request(new Request('app://notes/api/notes'))));
    expect((await observe(runtime.request(new Request('app://notes/api/notes')))).error?.message).toContain('过多');
    worker.respond(201, persistent); await tick();
    const next = observe(runtime.request(new Request('app://notes/api/notes')));
    worker.respond(); expect((await next).value?.status).toBe(200);
    worker.kill(); await Promise.all(waiting);
  });

  it('keeps the original deadline after a persistent renderer disconnects', async () => {
    const abort = new AbortController();
    const result = observe(runtime.request(new Request('app://notes/api/conversations', { method: 'POST', body: '{}', signal: abort.signal })));
    await tick(); const message = worker.sent.at(-1)!;
    abort.abort(); await result;
    expect(worker.sent.filter(message => message.kind === 'cancel')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(worker.sent.at(-1)).toEqual({ kind: 'cancel', id: message.id });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still cancels a detached persistent request when the runtime closes', async () => {
    const abort = new AbortController();
    const result = observe(runtime.request(new Request('app://notes/api/conversations', { method: 'POST', body: '{}', signal: abort.signal })));
    await tick(); const message = worker.sent.at(-1)!;
    abort.abort(); await result;
    const closing = runtime.close();
    expect(worker.sent).toContainEqual({ kind: 'cancel', id: message.id });
    worker.kill(); await closing;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels persistent request body reading before dispatch on renderer disconnect', async () => {
    const abort = new AbortController(); const body = upload(abort.signal);
    const request = new Request('app://notes/api/conversations', body.request);
    const result = observe(runtime.request(request));
    abort.abort(); await tick();
    expect(body.cancel).toHaveBeenCalledOnce();
    expect((await result).error?.name).toBe('AbortError');
    expect(worker.sent).toHaveLength(0);
  });

  it.each([
    ['POST', '/api/notes/11111111-2222-4333-8444-555555555555/agent'],
    ['POST', '/api/conversations/not-a-uuid/messages'],
    ['GET', '/api/conversations'],
    ['POST', '/api/conversations/11111111-2222-4333-8444-555555555555/messages/extra'],
  ])('still cancels transient %s %s on renderer disconnect', async (method, path) => {
    const abort = new AbortController();
    const result = observe(runtime.request(new Request(`app://notes${path}`, { method, signal: abort.signal })));
    const message = worker.sent.at(-1)!;
    abort.abort(); expect((await result).error?.name).toBe('AbortError');
    expect(worker.sent.at(-1)).toEqual({ kind: 'cancel', id: message.id });
  });

  it('times out configuration and frees its independent control slot', async () => {
    const result = observe(runtime.configure(null));
    await vi.advanceTimersByTimeAsync(120_000);
    expect((await result).error?.name).toBe('TimeoutError');
    const next = observe(runtime.configure(null)); worker.respond();
    expect((await next).error).toBeUndefined();
  });

  it('rejects unsuccessful configuration responses and frees the control slot', async () => {
    const result = observe(runtime.configure(null)); worker.respond(429);
    expect((await result).error?.message).toContain('配置');
    const retry = observe(runtime.configure(null)); worker.respond(204);
    expect((await retry).error).toBeUndefined();
  });
});
