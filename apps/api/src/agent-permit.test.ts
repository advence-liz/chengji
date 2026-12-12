import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { localAgentPermit, postgresAgentPermit } from './agent-permit.ts';

const busy = { code: 'AGENT_BUSY', status: 429 };

function postgresFixture(locks: (boolean | Error)[], unlockFailure?: string) {
  const query = vi.fn(async (sql: string, _values: unknown[]) => {
    if (sql.includes('pg_try_advisory_lock')) {
      const locked = locks.shift();
      if (locked instanceof Error) throw locked;
      return { rows: [{ locked }] };
    }
    if (unlockFailure && sql.includes(unlockFailure)) throw new Error('unlock failed');
    return { rows: [{}] };
  });
  const release = vi.fn();
  const connect = vi.fn(async () => ({ query, release }));
  return { acquire: postgresAgentPermit({ connect } as unknown as Pool), query, release, connect };
}

describe('postgresAgentPermit', () => {
  it('uses the existing user namespace and four-slot namespace and releases once', async () => {
    const fixture = postgresFixture([true, false, false, true]);
    const release = await fixture.acquire('one');
    expect(fixture.release).not.toHaveBeenCalled();
    await Promise.all([release(), release()]);
    await release();
    expect(fixture.query.mock.calls).toEqual([
      ['SELECT pg_try_advisory_lock(641926, hashtext($1)) AS locked', ['one']],
      ['SELECT pg_try_advisory_lock(641927, $1) AS locked', [0]],
      ['SELECT pg_try_advisory_lock(641927, $1) AS locked', [1]],
      ['SELECT pg_try_advisory_lock(641927, $1) AS locked', [2]],
      ['SELECT pg_advisory_unlock(641927, $1)', [2]],
      ['SELECT pg_advisory_unlock(641926, hashtext($1))', ['one']],
    ]);
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('rejects a locked user with 429 and destroys the connection without unlocking another task', async () => {
    const fixture = postgresFixture([false]);
    await expect(fixture.acquire('one')).rejects.toMatchObject(busy);
    expect(fixture.query).toHaveBeenCalledTimes(1);
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('tries exactly four slots and releases the user when all slots are full', async () => {
    const fixture = postgresFixture([true, false, false, false, false]);
    await expect(fixture.acquire('one')).rejects.toMatchObject(busy);
    expect(fixture.query.mock.calls.slice(1, 5).map(call => call[1])).toEqual([[0], [1], [2], [3]]);
    expect(fixture.query).toHaveBeenLastCalledWith('SELECT pg_advisory_unlock(641926, hashtext($1))', ['one']);
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it.each([false, true])('destroys a session on query failure after user lock=%s', async locked => {
    const failure = new Error('query failed');
    const fixture = postgresFixture(locked ? [true, failure] : [failure]);
    await expect(fixture.acquire('one')).rejects.toBe(failure);
    expect(fixture.query).toHaveBeenCalledTimes(locked ? 3 : 1);
    if (locked) expect(fixture.query).toHaveBeenLastCalledWith('SELECT pg_advisory_unlock(641926, hashtext($1))', ['one']);
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it.each(['641927', '641926'])('destroys the session and tries both unlocks when namespace %s unlock fails', async namespace => {
    const fixture = postgresFixture([true, true], namespace);
    const release = await fixture.acquire('one');
    await expect(release()).rejects.toThrow('unlock failed');
    await expect(release()).rejects.toThrow('unlock failed');
    expect(fixture.query).toHaveBeenCalledTimes(4);
    expect(fixture.query).toHaveBeenLastCalledWith('SELECT pg_advisory_unlock(641926, hashtext($1))', ['one']);
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('preserves the acquisition failure even if cleanup also fails', async () => {
    const failure = new Error('slot query failed');
    const fixture = postgresFixture([true, failure], '641926');
    await expect(fixture.acquire('one')).rejects.toBe(failure);
    expect(fixture.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('propagates connection acquisition errors without trying to release a missing session', async () => {
    const failure = new Error('connection failed');
    const connect = vi.fn(async () => { throw failure; });
    await expect(postgresAgentPermit({ connect } as unknown as Pool)('one')).rejects.toBe(failure);
    expect(connect).toHaveBeenCalledOnce();
  });
});

describe('localAgentPermit', () => {
  it('rejects a second task for the same user immediately', async () => {
    const acquire = localAgentPermit();
    const release = await acquire('one');
    try { await expect(acquire('one')).rejects.toMatchObject(busy); }
    finally { await release(); }
  });

  it('admits four distinct users and rejects a fifth without waiting', async () => {
    const acquire = localAgentPermit();
    const releases = await Promise.all(['one', 'two', 'three', 'four'].map(acquire));
    try { await expect(acquire('five')).rejects.toMatchObject(busy); }
    finally { await Promise.all(releases.map(release => release())); }
  });

  it('does not consume capacity when a duplicate user is rejected', async () => {
    const acquire = localAgentPermit();
    const first = await acquire('one');
    await expect(acquire('one')).rejects.toMatchObject(busy);
    const others = await Promise.all(['two', 'three', 'four'].map(acquire));
    await Promise.all([first, ...others].map(release => release()));
  });

  it('does not retain a denied user and allows reuse after capacity is released', async () => {
    const acquire = localAgentPermit();
    const releases = await Promise.all(['one', 'two', 'three', 'four'].map(acquire));
    await expect(acquire('five')).rejects.toMatchObject(busy);
    await releases[0]();
    const fifth = await acquire('five');
    await expect(acquire('six')).rejects.toMatchObject(busy);
    await Promise.all([...releases, fifth].map(release => release()));
    const reused = await acquire('one');
    await reused();
  });

  it('makes concurrent and stale releases idempotent without releasing a newer permit', async () => {
    const acquire = localAgentPermit();
    const release = await acquire('one');
    await Promise.all([release(), release()]);
    const next = await acquire('one');
    await release();
    await expect(acquire('one')).rejects.toMatchObject(busy);
    await next();
  });

  it('allows reuse when failed work releases its permit in finally', async () => {
    const acquire = localAgentPermit();
    await expect((async () => {
      const release = await acquire('one');
      try { throw new Error('task failed'); }
      finally { await release(); }
    })()).rejects.toThrow('task failed');
    const release = await acquire('one');
    try { await expect(acquire('one')).rejects.toMatchObject(busy); }
    finally { await release(); }
  });
});
