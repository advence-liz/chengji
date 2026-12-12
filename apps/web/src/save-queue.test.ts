import { describe, expect, it } from 'vitest';
import { SaveQueue, safeAssetUrl, mediaMimeKind } from './save-queue';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('serialized note saves', () => {
  it('never writes simultaneous snapshots against the same revision', async () => {
    const first = deferred<{ revision: number }>();
    const calls: Array<[string, number]> = [];
    const queue = new SaveQueue({ revision: 1 }, async (text: string, revision) => {
      calls.push([text, revision]);
      return text === 'first' ? first.promise : { revision: revision + 1 };
    });
    queue.push('first');
    await Promise.resolve();
    queue.push('second');
    const flushed = queue.flush();
    expect(calls).toEqual([['first', 1]]);
    first.resolve({ revision: 2 });
    expect(await flushed).toEqual({ revision: 3 });
    expect(calls).toEqual([['first', 1], ['second', 2]]);
  });

  it('retains the newest unsaved draft on failure and does not silently retry', async () => {
    const first = deferred<{ revision: number }>();
    let calls = 0;
    const queue = new SaveQueue({ revision: 1 }, async (_text: string, revision) => {
      calls++;
      return calls === 1 ? first.promise : { revision: revision + 1 };
    });
    queue.push('first');
    await Promise.resolve();
    queue.push('newest');
    first.reject(new Error('connection lost'));
    await expect(queue.flush()).rejects.toThrow('connection lost');
    expect(queue.pendingDraft).toBe('newest');
    expect(calls).toBe(1);
    expect(await queue.retry()).toEqual({ revision: 2 });
    expect(queue.pendingDraft).toBeUndefined();
  });

  it('keeps reporting the error when more typing updates a failed queue', async () => {
    const states: string[] = [];
    const queue = new SaveQueue({ revision: 1 }, async (_text: string) => { throw new Error('conflict'); }, undefined, (state) => states.push(state));
    queue.push('first');
    await expect(queue.flush()).rejects.toThrow('conflict');
    const count = states.length;
    queue.push('revised draft');
    expect(queue.pendingDraft).toBe('revised draft');
    expect(states.slice(count)).toEqual(['error']);
  });

  it('flushes a pending snapshot even if a previous save was already finishing', async () => {
    const queue = new SaveQueue({ revision: 1 }, async (_text: string, revision) => ({ revision: revision + 1 }));
    queue.push('one');
    await queue.flush();
    queue.push('two');
    expect((await queue.flush()).revision).toBe(3);
  });
});

describe('private media sources', () => {
  it('accepts only canonical same-origin asset routes', () => {
    expect(safeAssetUrl('/api/assets/845c6450-b6c1-40f8-ad20-dd1b65cc9f47')).toBeTruthy();
    for (const path of ['https://tracker.example/pixel', '//tracker.example/x', 'javascript:alert(1)', 'data:image/svg+xml,test', '/api/assets/../auth', '/api/assets/x?token=secret']) {
      expect(safeAssetUrl(path)).toBe(false);
    }
  });
  it('does not treat arbitrary uploads as images or audio', () => {
    expect(mediaMimeKind('image/png')).toBe('image');
    expect(mediaMimeKind('audio/webm')).toBe('audio');
    expect(mediaMimeKind('image/svg+xml')).toBeNull();
    expect(mediaMimeKind('text/html')).toBeNull();
  });
});
