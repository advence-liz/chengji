import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import Fastify from 'fastify';

const mocks = vi.hoisted(() => ({ open: vi.fn(), close: vi.fn(), send: vi.fn() }));
vi.mock('./runtime.ts', () => ({ openLocalRuntime: mocks.open }));
let handlers: Map<string, (...args: unknown[]) => unknown>;
let exited: ReturnType<typeof vi.spyOn>;
const originalSend = process.send;
const originalConnected = process.connected;
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
const tick = async () => { for (let index = 0; index < 20; index++) await Promise.resolve(); };
const emit = (event: string, message?: unknown) => handlers.get(event)?.(message);
beforeEach(() => {
  vi.resetModules(); vi.resetAllMocks(); handlers = new Map();
  const on = process.on.bind(process); const once = process.once.bind(process);
  vi.spyOn(process, 'on').mockImplementation(((event: string, handler: (...args: unknown[]) => unknown) => { if (['message', 'disconnect'].includes(event)) { handlers.set(event, handler); return process; } return on(event, handler); }) as typeof process.on);
  vi.spyOn(process, 'once').mockImplementation(((event: string, handler: (...args: unknown[]) => unknown) => { if (event === 'disconnect') { handlers.set(event, handler); return process; } return once(event, handler); }) as typeof process.once);
  exited = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  vi.spyOn(process, 'disconnect').mockImplementation(() => undefined);
  process.send = mocks.send as typeof process.send;
  process.connected = true;
  mocks.open.mockResolvedValue({ app: { inject: vi.fn() }, close: mocks.close });
  mocks.close.mockResolvedValue(undefined);
});
afterEach(() => { vi.restoreAllMocks(); process.send = originalSend; process.connected = originalConnected; });

it('does not open the database before receiving the persisted-PID initialization handshake', async () => {
  await import('./api-worker.ts');
  expect(mocks.open).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
  await emit('message', { kind: 'initialize' }); await tick();
  expect(mocks.open).toHaveBeenCalledOnce();
  expect(mocks.send).toHaveBeenCalledWith({ kind: 'ready' }, expect.any(Function));
});

it('exits on parent disconnection before initialization without touching the database', async () => {
  await import('./api-worker.ts'); emit('disconnect'); await tick();
  expect(mocks.open).not.toHaveBeenCalled(); expect(exited).toHaveBeenCalledWith(0);
});

it('waits for initialization and real database close before exiting after parent disconnection', async () => {
  const opening = deferred<{ app: { inject: ReturnType<typeof vi.fn> }; close: typeof mocks.close }>();
  const closing = deferred<void>(); mocks.open.mockReturnValue(opening.promise); mocks.close.mockReturnValue(closing.promise);
  await import('./api-worker.ts');
  const initialization = emit('message', { kind: 'initialize' }); emit('disconnect'); await tick();
  expect(exited).not.toHaveBeenCalled();
  opening.resolve({ app: { inject: vi.fn() }, close: mocks.close }); await tick();
  expect(mocks.close).toHaveBeenCalledOnce(); expect(exited).not.toHaveBeenCalled();
  closing.resolve(); await initialization; await tick();
  expect(exited).toHaveBeenCalledWith(0); expect(mocks.send).not.toHaveBeenCalled();
});

it('does not exit early if disconnection arrives during an already pending asynchronous close', async () => {
  await import('./api-worker.ts'); await emit('message', { kind: 'initialize' }); await tick();
  const closing = deferred<void>(); mocks.close.mockReturnValue(closing.promise);
  const shutdown = emit('message', { kind: 'close' }); await tick(); emit('disconnect'); await tick();
  expect(mocks.close).toHaveBeenCalledOnce(); expect(exited).not.toHaveBeenCalled();
  closing.resolve(); await shutdown; await tick(); expect(exited).toHaveBeenCalledWith(0);
});

async function streamingWorker(owned = false) {
  const body = new PassThrough();
  const execution = deferred<void>();
  let executionSignal: AbortSignal | undefined;
  const inject = vi.fn(async (options: { headers: Record<string, string>; signal: AbortSignal }) => {
    const request = { headers: options.headers };
    executionSignal = mocks.open.mock.calls[0][2](request);
    if (owned) mocks.open.mock.calls[0][3](request, execution.promise);
    options.signal.addEventListener('abort', () => body.destroy(), { once: true });
    return { statusCode: 200, headers: { 'content-type': 'text/event-stream', 'set-cookie': 'hidden', 'content-length': '999' }, stream: () => body, raw: { res: { destroy: vi.fn() } } };
  });
  mocks.open.mockResolvedValue({ app: { inject }, close: mocks.close });
  await import('./api-worker.ts'); await emit('message', { kind: 'initialize' });
  await emit('message', { kind: 'request', id: 1, method: 'POST', url: '/api/conversations', headers: {}, stream: true });
  return { body, execution, inject, signal: () => executionSignal };
}
const messages = (kind: string) => mocks.send.mock.calls.map(call => call[0]).filter(message => message.kind === kind);
const ioTick = async () => { await new Promise<void>(resolve => setImmediate(resolve)); await tick(); };

it('sends headers before EOF and the first small chunk only after one credit', async () => {
  const { body, inject } = await streamingWorker();
  expect(inject.mock.calls[0][0]).toMatchObject({ payloadAsStream: true });
  expect(messages('stream-start')).toEqual([{ kind: 'stream-start', id: 1, status: 200, headers: { 'content-type': 'text/event-stream' }, ownsExecution: false, executionDone: true }]);
  body.write('first'); await ioTick(); expect(messages('stream-chunk')).toEqual([]);
  await emit('message', { kind: 'stream-pull', id: 1, sequence: 1 }); await ioTick();
  expect(messages('stream-chunk')).toEqual([{ kind: 'stream-chunk', id: 1, sequence: 1, body: Buffer.from('first') }]);
  body.end(); await emit('message', { kind: 'stream-pull', id: 1, sequence: 2 }); await ioTick();
  expect(messages('stream-end')).toEqual([{ kind: 'stream-end', id: 1 }]);
});

it('bounds each credit to 64KiB and ignores duplicate or out-of-order credit', async () => {
  const { body } = await streamingWorker();
  await emit('message', { kind: 'stream-pull', id: 1, sequence: 1 });
  await emit('message', { kind: 'stream-pull', id: 1, sequence: 1 });
  await emit('message', { kind: 'stream-pull', id: 1, sequence: 2 });
  body.write(Buffer.alloc(200_000)); await ioTick();
  expect(messages('stream-chunk').map(message => [message.sequence, message.body.byteLength])).toEqual([[1, 65536]]);
  await emit('message', { kind: 'stream-pull', id: 1, sequence: 1 }); await ioTick();
  expect(messages('stream-chunk')).toHaveLength(1);
  await emit('message', { kind: 'stream-pull', id: 1, sequence: 2 }); await ioTick();
  expect(messages('stream-chunk').map(message => message.body.byteLength)).toEqual([65536, 65536]);
  await emit('message', { kind: 'stream-cancel', id: 1 });
});

it('detaches only the reader and retains shutdown ownership until actual execution settles', async () => {
  const { execution, signal } = await streamingWorker(true);
  expect(messages('stream-start')[0]).toMatchObject({ ownsExecution: true, executionDone: false });
  await emit('message', { kind: 'stream-cancel', id: 1 }); await ioTick();
  expect(signal()?.aborted).toBe(false);
  const shutdown = emit('message', { kind: 'close' }); await ioTick();
  expect(signal()?.aborted).toBe(true); expect(mocks.close).not.toHaveBeenCalled();
  execution.resolve(); await shutdown; await ioTick();
  expect(messages('stream-operation-end')).toEqual([{ kind: 'stream-operation-end', id: 1 }]);
  expect(mocks.close).toHaveBeenCalledOnce();
});

it('tracks operation completion independently of reader EOF', async () => {
  const { body, execution, signal } = await streamingWorker(true);
  body.end(); await emit('message', { kind: 'stream-pull', id: 1, sequence: 1 }); await ioTick();
  expect(messages('stream-end')).toHaveLength(1); expect(messages('stream-operation-end')).toHaveLength(0);
  await emit('message', { kind: 'cancel', id: 1 }); expect(signal()?.aborted).toBe(true);
  execution.resolve(); await ioTick(); expect(messages('stream-operation-end')).toHaveLength(1);
});

it('keeps the original buffered JSON response path', async () => {
  const inject = vi.fn().mockResolvedValue({ statusCode: 201, headers: { 'content-type': 'application/json', 'set-cookie': 'secret' }, rawPayload: Buffer.from('{"ok":true}') });
  mocks.open.mockResolvedValue({ app: { inject }, close: mocks.close });
  await import('./api-worker.ts'); await emit('message', { kind: 'initialize' });
  await emit('message', { kind: 'request', id: 2, method: 'POST', url: '/api/notes', headers: {} });
  expect(messages('response')).toEqual([{ kind: 'response', id: 2, status: 201, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"ok":true}') }]);
});

it('retains a cancelled pre-header reader until the accepted execution becomes observable', async () => {
  const opening = deferred<void>(); const execution = deferred<void>(); const body = new PassThrough();
  let injectionSignal!: AbortSignal; let executionSignal!: AbortSignal;
  const inject = vi.fn(async (options: { headers: Record<string, string>; signal: AbortSignal }) => {
    injectionSignal = options.signal;
    await opening.promise;
    const request = { headers: options.headers };
    executionSignal = mocks.open.mock.calls[0][2](request);
    mocks.open.mock.calls[0][3](request, execution.promise);
    return { statusCode: 200, headers: {}, stream: () => body, raw: { res: { destroy: vi.fn() } } };
  });
  mocks.open.mockResolvedValue({ app: { inject }, close: mocks.close });
  await import('./api-worker.ts'); await emit('message', { kind: 'initialize' });
  const request = emit('message', { kind: 'request', id: 1, method: 'POST', url: '/api/conversations', headers: {}, stream: true });
  await emit('message', { kind: 'stream-cancel', id: 1 });
  expect(injectionSignal.aborted).toBe(false);
  opening.resolve(); await request; await ioTick();
  expect(executionSignal.aborted).toBe(false);
  expect(body.destroyed).toBe(true);
  expect(messages('stream-start')[0]).toMatchObject({ ownsExecution: true, executionDone: false });
  await emit('message', { kind: 'cancel', id: 1 }); expect(executionSignal.aborted).toBe(true);
  execution.resolve(); await ioTick(); expect(messages('stream-operation-end')).toHaveLength(1);
});

it('puts early execution settlement in metadata rather than preceding it with operation-end', async () => {
  const body = new PassThrough();
  const inject = vi.fn(async (options: { headers: Record<string, string> }) => {
    mocks.open.mock.calls[0][3]({ headers: options.headers }, Promise.resolve());
    await tick();
    return { statusCode: 200, headers: {}, stream: () => body, raw: { res: { destroy: vi.fn() } } };
  });
  mocks.open.mockResolvedValue({ app: { inject }, close: mocks.close });
  await import('./api-worker.ts'); await emit('message', { kind: 'initialize' });
  await emit('message', { kind: 'request', id: 1, method: 'POST', url: '/api/conversations', headers: {}, stream: true });
  expect(messages('stream-start')[0]).toMatchObject({ ownsExecution: true, executionDone: true });
  expect(messages('stream-operation-end')).toHaveLength(0);
  await emit('message', { kind: 'stream-cancel', id: 1 });
});

it('streams negotiated JSON with its real status and sanitized headers', async () => {
  const app = Fastify(); app.post('/json', async (_request, reply) => reply.code(409).header('set-cookie', 'private').send({ code: 'CONFLICT' }));
  mocks.open.mockResolvedValue({ app, close: () => app.close() });
  await import('./api-worker.ts'); await emit('message', { kind: 'initialize' });
  await emit('message', { kind: 'request', id: 1, method: 'POST', url: '/json', headers: {}, stream: true });
  expect(messages('stream-start')[0]).toMatchObject({ status: 409, headers: { 'content-type': 'application/json; charset=utf-8' }, ownsExecution: false, executionDone: true });
  expect(messages('stream-start')[0].headers).not.toHaveProperty('set-cookie');
  await emit('message', { kind: 'stream-pull', id: 1, sequence: 1 }); await ioTick();
  expect(Buffer.from(messages('stream-chunk')[0].body).toString()).toBe('{"code":"CONFLICT"}');
  await emit('message', { kind: 'stream-pull', id: 1, sequence: 2 }); await ioTick();
  expect(messages('stream-end')).toHaveLength(1); await app.close();
});

it('retains all eight detached admission slots until actual execution settlement', async () => {
  const executions = Array.from({ length: 9 }, () => deferred<void>());
  const inject = vi.fn(async (options: { headers: Record<string, string> }) => {
    const id = Number(options.headers['x-ai-notes-local-request-id']);
    mocks.open.mock.calls[0][3]({ headers: options.headers }, executions[id - 1].promise);
    return { statusCode: 200, headers: {}, stream: () => new PassThrough(), raw: { res: { destroy: vi.fn() } } };
  });
  mocks.open.mockResolvedValue({ app: { inject }, close: mocks.close });
  await import('./api-worker.ts'); await emit('message', { kind: 'initialize' });
  for (let id = 1; id <= 8; id++) {
    await emit('message', { kind: 'request', id, method: 'POST', url: '/api/conversations', headers: {}, stream: true });
    await emit('message', { kind: 'stream-cancel', id });
  }
  await emit('message', { kind: 'request', id: 9, method: 'POST', url: '/api/conversations', headers: {}, stream: true });
  expect(messages('response').at(-1)).toMatchObject({ id: 9, status: 429 }); expect(inject).toHaveBeenCalledTimes(8);
  executions[0].resolve(); await ioTick();
  await emit('message', { kind: 'request', id: 9, method: 'POST', url: '/api/conversations', headers: {}, stream: true });
  expect(inject).toHaveBeenCalledTimes(9);
  await emit('message', { kind: 'stream-cancel', id: 9 });
  for (const execution of executions) execution.resolve(); await ioTick();
});

it.each(['cancel', 'configure', 'close'] as const)('settles an open streamed reader once when full %s aborts execution', async kind => {
  const { body, execution, signal } = await streamingWorker(true);
  await emit('message', { kind: 'stream-pull', id: 1, sequence: 1 });
  expect(messages('stream-chunk')).toHaveLength(0);
  const command = emit('message', kind === 'configure' ? { kind, id: 2, key: null } : kind === 'cancel' ? { kind, id: 1 } : { kind });
  await ioTick();
  expect(messages('stream-error')).toEqual([{ kind: 'stream-error', id: 1 }]);
  expect(body.destroyed).toBe(true); expect(signal()?.aborted).toBe(true);
  expect(messages('stream-operation-end')).toHaveLength(0);
  execution.resolve(); await command; await ioTick();
  expect(messages('stream-error')).toHaveLength(1);
  expect(messages('stream-operation-end')).toEqual([{ kind: 'stream-operation-end', id: 1 }]);
});

it('settles a pre-header full cancellation immediately after stream metadata arrives', async () => {
  const opening = deferred<void>(); const execution = deferred<void>(); const body = new PassThrough();
  const inject = vi.fn(async (options: { headers: Record<string, string> }) => {
    await opening.promise;
    const request = { headers: options.headers };
    expect(mocks.open.mock.calls[0][2](request).aborted).toBe(true);
    mocks.open.mock.calls[0][3](request, execution.promise);
    return { statusCode: 200, headers: {}, stream: () => body, raw: { res: { destroy: vi.fn() } } };
  });
  mocks.open.mockResolvedValue({ app: { inject }, close: mocks.close });
  await import('./api-worker.ts'); await emit('message', { kind: 'initialize' });
  const request = emit('message', { kind: 'request', id: 1, method: 'POST', url: '/api/conversations', headers: {}, stream: true });
  await emit('message', { kind: 'configure', id: 2, key: null });
  expect(messages('stream-error')).toHaveLength(0);
  opening.resolve(); await request; await ioTick();
  expect(mocks.send.mock.calls.map(call => call[0].kind).filter(kind => kind.startsWith('stream-'))).toEqual(['stream-start', 'stream-error']);
  expect(body.destroyed).toBe(true);
  execution.resolve(); await ioTick(); expect(messages('stream-operation-end')).toHaveLength(1);
});

it('reader-only detach emits no terminal error and never cancels owned execution', async () => {
  const { execution, signal } = await streamingWorker(true);
  await emit('message', { kind: 'stream-pull', id: 1, sequence: 1 });
  await emit('message', { kind: 'stream-cancel', id: 1 }); await ioTick();
  expect(messages('stream-error')).toHaveLength(0); expect(messages('stream-end')).toHaveLength(0);
  expect(signal()?.aborted).toBe(false);
  await emit('message', { kind: 'cancel', id: 1 });
  expect(messages('stream-error')).toHaveLength(0);
  execution.resolve(); await ioTick();
});

it('sends sanitized stream-error once on reader failure without cancelling owned execution', async () => {
  const { body, execution, signal } = await streamingWorker(true);
  body.destroy(new Error('hidden model arguments and secret')); await ioTick();
  expect(messages('stream-error')).toEqual([{ kind: 'stream-error', id: 1 }]);
  expect(signal()?.aborted).toBe(false); expect(messages('stream-end')).toHaveLength(0);
  execution.resolve(); await ioTick(); expect(messages('stream-operation-end')).toHaveLength(1);
});

it('real Fastify injection exposes headers and chunks without EOF or a listener', async () => {
  const app = Fastify(); const finish = deferred<void>();
  app.get('/stream', async (_request, reply) => { reply.hijack(); reply.raw.writeHead(200, { 'content-type': 'text/event-stream' }); reply.raw.write('first'); await finish.promise; reply.raw.end('last'); });
  try {
    const response = await app.inject({ method: 'GET', url: '/stream', payloadAsStream: true });
    expect(response.statusCode).toBe(200); const body = response.stream();
    expect(body.read(body.readableLength)?.toString()).toBe('first');
    finish.resolve(); await ioTick(); expect(body.read(body.readableLength)?.toString()).toBe('last');
  } finally { finish.resolve(); await app.close(); }
});
