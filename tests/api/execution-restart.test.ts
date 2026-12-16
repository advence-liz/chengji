import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { verificationEnvironment } from '../../scripts/verify.ts';
import { PostgresAgentCheckpointer } from '../../apps/api/src/agent-checkpoints.ts';
import { isAIMessage, isToolMessage, type BaseMessage } from '@langchain/core/messages';

it('kills the real worker process, waits for unchanged production leases and automatically continues the same clean checkpoint exactly once after restart', async () => {
  const env = verificationEnvironment(process.env);
  const database = `restart_acceptance_${randomUUID().replaceAll('-', '')}`;
  const source = new URL(env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
  const admin = new Pool({ connectionString: source.toString(), max: 1 });
  source.pathname = `/${database}`;
  const pool = new Pool({ connectionString: source.toString(), max: 2 });
  const directory = await mkdtemp(join(tmpdir(), 'ai-notes-process-restart-'));
  const children: ChildProcess[] = [];
  const launch = (phase: 'before' | 'after') => {
    const child = spawn(process.execPath, ['--import', 'tsx', resolve('tests/fixtures/execution-restart-child.ts')], { cwd: process.cwd(), env: { ...env, AI_NOTES_TEST_DATABASE_URL: source.toString(), AI_NOTES_RESTART_DATA_DIR: directory, AI_NOTES_RESTART_PHASE: phase }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    children.push(child);
    const messages: { type: string; status?: number }[] = [];
    let errors = '';
    child.on('message', message => messages.push(message as { type: string; status?: number }));
    child.stderr?.on('data', data => { errors = (errors + String(data)).slice(-4000); });
    return { child, messages, errors: () => errors };
  };
  const task = { id: randomUUID(), conversationId: randomUUID(), requestId: randomUUID(), content: 'Create an original and continue after interruption', create: true, noteId: null, allowWorkspaceWrites: true };
  try {
    await admin.query(`CREATE DATABASE ${database}`);
    const first = launch('before');
    await expect.poll(() => first.messages.some(message => message.type === 'ready'), { timeout: 30_000 }).toBe(true);
    first.child.send({ type: 'inject', id: 'queue', payload: task });
    await expect.poll(() => first.messages.find(message => message.type === 'response')?.status, { timeout: 10_000 }).toBe(202);
    await expect.poll(() => first.messages.some(message => message.type === 'model-boundary'), { timeout: 10_000 }).toBe(true);
    const run = (await pool.query('SELECT * FROM agent_runs WHERE request_id=$1', [task.requestId])).rows[0];
    const assistant = (await pool.query("SELECT * FROM agent_messages WHERE request_id=$1 AND role='assistant'", [task.requestId])).rows[0];
    // The model boundary signal reaches this process over IPC; wait until the tool result and note write are durably visible before killing the worker.
    await expect.poll(async () => {
      const checkpoint = await new PostgresAgentCheckpointer(pool, 'restart-owner', run.id).getTuple({ configurable: { thread_id: run.id } });
      const messages = checkpoint?.checkpoint.channel_values.messages as BaseMessage[] | undefined;
      const note = await pool.query("SELECT id FROM notes WHERE user_id='restart-owner' AND title='Restart original'");
      return Boolean(messages?.some(message => isToolMessage(message) && message.name === 'create_note')
        && messages.filter(isAIMessage).at(-1)?.tool_calls?.length === 1 && note.rowCount === 1);
    }, { timeout: 10_000, interval: 100 }).toBe(true);
    const stopped = once(first.child, 'exit'); first.child.kill('SIGKILL'); await stopped;
    // No injected clock or shortened lease: wait until task (15s), run (30s), and assistant (120s) leases really expire.
    await expect.poll(async () => (await pool.query(`SELECT NOT EXISTS(SELECT 1 FROM background_tasks WHERE id=$1 AND lease_expires_at>clock_timestamp())
      AND NOT EXISTS(SELECT 1 FROM agent_runs WHERE id=$2 AND lease_expires_at>clock_timestamp())
      AND NOT EXISTS(SELECT 1 FROM agent_messages WHERE id=$3 AND lease_expires_at>clock_timestamp()) AS expired`, [task.id, run.id, assistant.id])).rows[0].expired, { timeout: 135_000, interval: 1000 }).toBe(true);
    const second = launch('after');
    await expect.poll(() => second.messages.some(message => message.type === 'ready'), { timeout: 30_000 }).toBe(true);
    await expect.poll(async () => (await pool.query('SELECT status FROM background_tasks WHERE id=$1', [task.id])).rows[0].status, { timeout: 10_000, interval: 250 }).toBe('completed');
    expect(second.errors()).toBe('');
    const resumed = (await pool.query('SELECT * FROM agent_runs WHERE request_id=$1', [task.requestId])).rows[0];
    expect(resumed.id).toBe(run.id); expect(resumed.status).toBe('completed'); expect(resumed.budget_ms).toBe(run.budget_ms);
    expect(Number(resumed.consumed_ms)).toBeGreaterThanOrEqual(115_000);
    expect(resumed.automatic_recoveries).toBe(1);
    const reply = (await pool.query("SELECT * FROM agent_messages WHERE request_id=$1 AND role='assistant'", [task.requestId])).rows[0];
    expect(reply.id).toBe(assistant.id); expect(reply.status).toBe('completed'); expect(reply.content).toBe('Automatically continued from the durable checkpoint.');
    expect((await pool.query('SELECT id FROM agent_messages WHERE request_id=$1', [task.requestId])).rowCount).toBe(2);
    expect((await pool.query("SELECT id FROM notes WHERE user_id='restart-owner' AND title='Restart original'")).rowCount).toBe(1);
    expect((await pool.query('SELECT operation_key FROM agent_workspace_receipts WHERE request_id=$1 AND result IS NOT NULL', [task.requestId])).rowCount).toBe(1);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) { const exit = once(child, 'exit'); child.kill('SIGKILL'); await exit; }
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${database}`); await admin.end();
    await rm(directory, { recursive: true, force: true });
  }
}, 180_000);
