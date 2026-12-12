import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { hashPassword } from 'better-auth/crypto';
import { Pool } from 'pg';

export async function recoverIosAccount(driver, { archive = false } = {}) {
  assert.equal(driver.platform, 'ios');
  const database = 'native_memory_172532dca83f44a1af3b6c4c5a0fe21e';
  const email = 'native-memory-ios-c219c2c6-30dd-47af-9615-237b3e46c61c@example.test';
  const conversationId = '152bf755-40ef-4800-a50d-1268320adef4';
  const previous = JSON.parse(await readFile(resolve('test-results/native-memories-ios-4328-attempt2/evidence.json'), 'utf8'));
  assert.equal(previous.accountEmail, email);
  assert.equal(previous.actualServerTurnsDelta, 7);
  assert.equal(previous.completedTurns, 7);
  assert.equal(previous.failedPhase, 'six real UI turns compact into working state');
  if (archive) {
    const continuation = JSON.parse(await readFile(resolve('test-results/native-memories-ios-4328-resume/evidence.json'), 'utf8'));
    assert.equal(continuation.accountEmail, email);
    assert.equal(continuation.conversationId, conversationId);
    assert.equal(continuation.completedTurns, 20);
    assert.equal(continuation.actualServerTurnsDelta, 20);
    assert.equal(continuation.failedPhase, 'real HTTP pagination turns with explicitly synthetic inputs');
  }
  const pool = new Pool({ connectionString: `postgres://postgres@127.0.0.1:55439/${database}`, max: 1, connectionTimeoutMillis: 5000 });
  const password = randomUUID();
  try {
    const users = await pool.query('SELECT id FROM "user" WHERE email=$1', [email]);
    assert.equal(users.rowCount, 1);
    const owner = users.rows[0].id;
    const conversations = await pool.query('SELECT user_id FROM agent_conversations WHERE id=$1', [conversationId]);
    assert.equal(conversations.rowCount, 1); assert.equal(conversations.rows[0].user_id, owner);
    const messages = await pool.query('SELECT role,status,content FROM agent_messages WHERE conversation_id=$1 ORDER BY ordinal', [conversationId]);
    assert.equal(messages.rowCount, archive ? 52 : 12); assert.equal(messages.rows.at(-1).role, 'assistant');
    assert(messages.rows.every(message => message.status === 'completed'));
    assert(messages.rows.at(-2).content.startsWith(archive ? '[NATIVE-ios-T26]' : '[NATIVE-ios-T06]'));
    const credentials = await pool.query('SELECT id,"accountId" FROM account WHERE "userId"=$1 AND "providerId"=$2', [owner, 'credential']);
    assert.equal(credentials.rowCount, 1); assert.equal(credentials.rows[0].accountId, owner);
    const notes = await pool.query('SELECT id FROM notes WHERE user_id=$1', [owner]);
    assert.equal(notes.rowCount, 0);
    const updated = await pool.query('UPDATE account SET password=$1,"updatedAt"=NOW() WHERE id=$2 AND "userId"=$3 AND "providerId"=$4', [await hashPassword(password), credentials.rows[0].id, owner, 'credential']);
    assert.equal(updated.rowCount, 1);
    await driver.log('RESET TEST PASSWORD: exact retained iOS synthetic credential only, verified database/email/conversation owner; better-auth/crypto hash, random password in RAM, existing sessions preserved.');
  } finally { await pool.end(); }
  const response = await fetch('http://127.0.0.1:4328/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:4328' }, body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(20_000) });
  assert(response.ok, 'Retained synthetic iOS API login must succeed');
  const account = { email, password, port: 4328, cookie: response.headers.getSetCookie().map(item => item.split(';')[0]).join('; ') };
  assert(account.cookie);
  const detail = await driver.api(account, `/api/conversations/${conversationId}`);
  const memories = await driver.api(account, '/api/memories');
  assert.equal(detail.messages.length, archive ? 52 : 12); assert.equal(memories.length, 1);
  assert.deepEqual(memories[0], previous.personalMemory);
  await driver.log(archive ? 'RESUME ARCHIVE ONLY: original attempt2 remains exit 1 with 7 turns; first continuation remains exit 1 with 20 further turns. Scan existing 52 messages, then only one new history turn; no prior model replay.' : 'RESUME ONLY: original iOS attempt2 remains exit 1 with 7 actual completed model turns; continue materials and remaining 21 turns without replaying prior messages.');
  return { account, detail, memories };
}
