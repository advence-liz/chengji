import type { Pool } from 'pg';
import { DomainError } from '../../../packages/core/src/index.ts';

export type AcquireAgentPermit = (userId: string) => Promise<() => Promise<void>>;

export function postgresAgentPermit(pool: Pool): AcquireAgentPermit {
  return async userId => {
    const client = await pool.connect();
    let userLocked = false;
    let slot = -1;
    let releasing: Promise<void> | undefined;
    const release = () => releasing ??= (async () => {
      try {
        try {
          if (slot >= 0) await client.query('SELECT pg_advisory_unlock(641927, $1)', [slot]);
        } finally {
          if (userLocked) await client.query('SELECT pg_advisory_unlock(641926, hashtext($1))', [userId]);
        }
      } finally { client.release(true); }
    })();
    try {
      userLocked = (await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(641926, hashtext($1)) AS locked', [userId])).rows[0].locked;
      if (!userLocked) throw new DomainError('AGENT_BUSY', '当前账号已有 AI 任务正在运行', 429);
      for (let index = 0; index < 4; index++) {
        if ((await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(641927, $1) AS locked', [index])).rows[0].locked) { slot = index; break; }
      }
      if (slot < 0) throw new DomainError('AGENT_BUSY', 'AI 任务已满，请稍后重试', 429);
      return release;
    } catch (reason) {
      // Destroying the session also clears locks if an acquisition/unlock query failed.
      await release().catch(() => undefined);
      throw reason;
    }
  };
}

export function localAgentPermit(): AcquireAgentPermit {
  const users = new Set<string>();
  return async userId => {
    if (users.has(userId)) throw new DomainError('AGENT_BUSY', '当前账号已有 AI 任务正在运行', 429);
    if (users.size >= 4) throw new DomainError('AGENT_BUSY', 'AI 任务已满，请稍后重试', 429);
    users.add(userId);
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      users.delete(userId);
    };
  };
}
