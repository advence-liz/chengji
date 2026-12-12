import { afterEach, beforeEach, expect, it, vi } from 'vitest';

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
