import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { LocalRuntimeProcess } from '../apps/desktop/src/api-process.ts';
import { AgentSseDecoder } from '../apps/web/src/agent-stream.ts';
import type { AgentStreamEnvelope } from '../packages/core/src/agent-stream.ts';
import type { ConversationDetail } from '../packages/core/src/index.ts';

let profile: string, runtime: LocalRuntimeProcess;
beforeAll(async () => {
  profile = await mkdtemp(join(tmpdir(), 'notes-real-stream-ipc-'));
  runtime = await LocalRuntimeProcess.start(process.execPath, resolve('tests/fixtures/desktop-stream-worker.ts'), join(profile, 'workspace'), {
    PATH: process.env.PATH, HOME: process.env.HOME, NODE_OPTIONS: '--import=tsx',
    AI_NOTES_ENABLE_MODEL: '0', LANGCHAIN_TRACING: '', LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false',
  });
}, 60000);
async function json<T>(path: string, data?: unknown): Promise<T> {
  const response = await runtime.request(new Request(`app://notes${path}`, data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }));
  expect(response.ok).toBe(true); return response.json() as Promise<T>;
}
const stats = () => json<{ calls: number; streamingCalls: number; active: number }>('/api/_fixture/stats');
const release = (phase: string) => json('/api/_fixture/release', { phase });
beforeEach(async () => { await json('/api/_fixture/reset', {}); });
afterEach(async () => { await release('all'); await vi.waitFor(async () => expect((await stats()).active).toBe(0), { timeout: 10000 }); });
afterAll(async () => { await runtime?.close(); if (profile) await rm(profile, { recursive: true, force: true }); }, 30000);
function collector(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const decoder = new AgentSseDecoder(), utf8 = new TextDecoder(), events: AgentStreamEnvelope[] = [];
  return { events, async until(predicate: (event: AgentStreamEnvelope) => boolean) {
    while (!events.some(predicate)) {
      const next = await reader.read();
      if (next.done) { events.push(...decoder.push(utf8.decode()), ...decoder.finish()); expect(events.some(predicate), 'Stream closed before target event').toBe(true); break; }
      events.push(...decoder.push(utf8.decode(next.value, { stream: true })));
    }
  } };
}
const text = (role: 'master' | 'worker', needle: string) => (event: AgentStreamEnvelope) => event.event.kind === 'text_delta' && event.event.role === role && event.event.text.includes(needle);

it('real IPC delivers Master and Worker chunks before commit and replays after reader-only cancellation', async () => {
  const id = randomUUID(), requestId = randomUUID();
  const response = await runtime.request(new Request('app://notes/api/conversations', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ id, requestId, noteId: null, content: '核对合成行程，委派只读 Worker；只回答，不修改资料' }), signal: AbortSignal.timeout(30000),
  }));
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const reader = response.body!.getReader(), first = collector(reader);
  await first.until(text('master', '主助手首段')); expect((await stats()).calls).toBe(1);
  const detail = () => json<ConversationDetail>(`/api/conversations/${id}`);
  expect((await detail()).messages.find(message => message.role === 'assistant')).toMatchObject({ status: 'running', content: '' });
  await release('master'); await first.until(text('worker', 'Worker 首段')); expect((await stats()).calls).toBe(2);
  const cursor = first.events.at(-1)!.id; await reader.cancel(); reader.releaseLock();
  expect((await stats()).active).toBe(1); expect((await detail()).messages.find(message => message.role === 'assistant')?.status).toBe('running');
  const replay = await runtime.request(new Request(`app://notes/api/conversations/${id}/requests/${requestId}/stream?after=${cursor}`, { headers: { Accept: 'text/event-stream' }, signal: AbortSignal.timeout(30000) }));
  expect(replay.headers.get('content-type')).toContain('text/event-stream'); expect((await stats()).calls).toBe(2);
  const replayReader = replay.body!.getReader(), resumed = collector(replayReader);
  await release('worker'); await resumed.until(text('master', '主助手最终首段')); expect((await stats()).calls).toBe(3);
  expect((await detail()).messages.find(message => message.role === 'assistant')?.content).toBe('');
  await release('final'); await resumed.until(event => event.event.kind === 'turn_end' && event.event.status === 'completed');
  await replayReader.cancel(); replayReader.releaseLock();
  const final = (await detail()).messages.find(message => message.role === 'assistant')!;
  expect(final.status).toBe('completed'); expect(final.content).toContain('资料未被修改'); expect(final.workers).toHaveLength(1);
  expect((await stats()).calls).toBe(3); expect((await stats()).streamingCalls).toBe(3); expect(await json('/api/notes')).toEqual([]);
}, 60000);

it('real process JSON requests remain authoritative and do not create duplicate model turns', async () => {
  await release('all'); const id = randomUUID(), requestId = randomUUID();
  const result = await json<ConversationDetail>('/api/conversations', { id, requestId, noteId: null, content: '只回答，不修改资料' });
  expect(result.messages.find(message => message.role === 'assistant')?.status).toBe('completed');
  expect((await stats()).calls).toBe(3);
  const recorded = await json<ConversationDetail>(`/api/conversations/${id}`); expect(recorded.messages.filter(message => message.role === 'assistant')).toHaveLength(1); expect((await stats()).calls).toBe(3);
}, 30000);
