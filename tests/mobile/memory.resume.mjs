import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { hashPassword } from 'better-auth/crypto';
import { Pool } from 'pg';
import { createNativeDriver } from './native-driver.mjs';

const database = 'native_memory_147f505aa0f64a9aa43175a150212574';
const email = 'native-memory-android-64681410-2f26-417b-8c86-bc52cdd94f0f@example.test';
const conversationId = 'e98a0b0e-2ba0-446a-bc4d-18260ce791d1';
const messageId = 'd1cb8c9e-2ac5-4e0a-9285-bd0c46b279e9';
const previousMessageId = 'b095c5cb-beec-4bb8-9521-73dc82a931bc';
const retainedNoteId = '815c75ac-93b4-4251-898c-3bcd5dfdadca';
const driver = createNativeDriver({ platform: 'android', output: resolve('test-results/native-memories-android-resume') });
const pool = new Pool({ connectionString: `postgres://postgres@127.0.0.1:55439/${database}`, max: 1, connectionTimeoutMillis: 5000 });
const evidence = { platform: 'android', originalCommand: 'AI_NOTES_NATIVE_PLATFORM=android node tests/mobile/memory.smoke.mjs', originalExitCode: 1, scope: 'Failure-point continuation, not a replay or replacement of the failed complete journey', conversationId, messageId, retainedNoteId, stages: [] };
let phase = 'validate exact synthetic account ownership';
async function checkpoint(name, data = {}) {
  evidence.stages.push({ name, ...data });
  await driver.log(`PASS ${name} ${JSON.stringify(data)}`);
  await writeFile(join(driver.output, 'evidence.json'), JSON.stringify(evidence, null, 2));
}
async function status() {
  const response = await fetch('http://127.0.0.1:4326/native-test/status', { signal: AbortSignal.timeout(20_000) });
  assert(response.ok);
  const value = await response.json();
  assert.equal(value.provider, 'deepseek'); assert.equal(value.offlineModel, false);
  return { provider: value.provider, model: value.model, turns: value.turns };
}
const documentText = node => node.type === 'text' ? node.text : (node.content ?? []).map(documentText).join(node.type === 'doc' ? '\n' : '');
try {
  await driver.init();
  await driver.log('ANDROID FAILURE-POINT CONTINUATION: original complete command exited 1 and stays failed. No new model turns, no old data deletion, no service/device restart.');
  const original = JSON.parse(await readFile(resolve('test-results/native-memories-android/evidence.json'), 'utf8'));
  assert.equal(original.accountEmail, email); assert.equal(original.conversationId, conversationId);
  assert.equal(original.failedPhase, 'save and open a real answer with idempotent persistence');
  evidence.statusBefore = await status();
  const identity = await pool.query('SELECT id,email FROM "user" WHERE email=$1', [email]);
  assert.equal(identity.rowCount, 1);
  const owner = identity.rows[0].id;
  const conversation = await pool.query('SELECT id,user_id FROM agent_conversations WHERE id=$1', [conversationId]);
  assert.equal(conversation.rowCount, 1); assert.equal(conversation.rows[0].user_id, owner);
  const messages = await pool.query('SELECT id,role,status,saved_note_id,content FROM agent_messages WHERE conversation_id=$1 ORDER BY ordinal', [conversationId]);
  assert.equal(messages.rowCount, 54);
  const latest = messages.rows.at(-1);
  assert.equal(latest.id, messageId); assert.equal(latest.role, 'assistant'); assert.equal(latest.status, 'completed'); assert.equal(latest.saved_note_id, null);
  assert.equal(messages.rows.find(message => message.id === previousMessageId)?.saved_note_id, retainedNoteId);
  const credential = await pool.query('SELECT id,"accountId","userId" FROM account WHERE "userId"=$1 AND "providerId"=$2', [owner, 'credential']);
  assert.equal(credential.rowCount, 1); assert.equal(credential.rows[0].accountId, owner);
  const noteCount = await pool.query('SELECT id FROM notes WHERE user_id=$1', [owner]);
  assert.deepEqual(noteCount.rows.map(note => note.id), [retainedNoteId]);
  await checkpoint(phase, { database, email, messageCount: 54, baselineNotes: 1 });

  phase = 'reset this synthetic account test password only';
  const password = randomUUID();
  const updated = await pool.query('UPDATE account SET password=$1,"updatedAt"=NOW() WHERE id=$2 AND "userId"=$3 AND "providerId"=$4', [await hashPassword(password), credential.rows[0].id, owner, 'credential']);
  assert.equal(updated.rowCount, 1);
  await driver.log('RESET TEST PASSWORD: only the exact synthetic Android credential hash updated using better-auth/crypto; random password in process memory only; existing sessions not revoked.');
  const response = await fetch('http://127.0.0.1:4326/api/auth/sign-in/email', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:4326' }, body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(20_000) });
  assert(response.ok, 'Synthetic account sign-in after reset must succeed');
  const account = { email, password, port: 4326, cookie: response.headers.getSetCookie().map(item => item.split(';')[0]).join('; ') };
  assert(account.cookie);
  const memories = await driver.api(account, '/api/memories'); assert.equal(memories.length, 1);
  let detail = await driver.api(account, `/api/conversations/${conversationId}`);
  assert.equal(detail.messages.at(-1).id, messageId);
  const answer = detail.messages.at(-1);
  await checkpoint(phase);

  phase = 'save exact T27 reply without touching the retained T26 note';
  await driver.tapReplyAction(answer.content, '回答另存为笔记');
  await driver.wait('打开已存笔记'); await driver.capture('exact-t27-answer-saved');
  detail = await driver.api(account, `/api/conversations/${conversationId}`);
  const savedId = detail.messages.find(message => message.id === messageId)?.savedNote?.id;
  assert(savedId); assert.notEqual(savedId, retainedNoteId);
  assert.equal(detail.messages.find(message => message.id === previousMessageId)?.savedNote?.id, retainedNoteId);
  const savedNote = await driver.api(account, `/api/notes/${savedId}`);
  assert.equal(documentText(savedNote.document), answer.content);
  assert.equal((await driver.api(account, '/api/notes')).length, 2);
  const stored = await pool.query('SELECT saved_note_id FROM agent_messages WHERE id=$1 AND conversation_id=$2', [messageId, conversationId]);
  assert.equal(stored.rows[0].saved_note_id, savedId);
  evidence.savedNoteId = savedId;
  await checkpoint(phase, { savedNoteId: savedId, baselineNotes: 1, additionalNotes: 1, finalNotes: 2 });

  phase = 'open exact reply, reopen history and verify idempotent save';
  await driver.tapReplyAction(answer.content, '打开已存笔记'); await driver.wait('笔记正文'); await driver.capture('exact-t27-note-opened');
  await driver.tap('AI 助手'); await driver.reopen(detail.conversation.title);
  await driver.tapReplyAction(answer.content, '打开已存笔记'); await driver.wait('笔记正文'); await driver.capture('exact-t27-note-opened-after-history');
  const repeated = await driver.api(account, `/api/conversations/${conversationId}/messages/${messageId}/note`, { method: 'POST' });
  assert.equal(repeated.id, savedId); assert.equal((await driver.api(account, '/api/notes')).length, 2);
  await checkpoint(phase, { savedNoteId: savedId, notes: 2 });

  phase = 'logout and login restore 54 messages and one personal memory';
  await driver.tap('返回笔记列表'); await driver.tap('退出账号'); await driver.wait('更换服务地址'); await driver.login(account);
  await driver.tap('AI 助手'); await driver.reopen(detail.conversation.title);
  const restored = await driver.api(account, `/api/conversations/${conversationId}`);
  assert.equal(restored.messages.length, 54); assert.equal(restored.messages.find(message => message.id === messageId)?.savedNote?.id, savedId);
  assert.equal(restored.messages.find(message => message.id === previousMessageId)?.savedNote?.id, retainedNoteId);
  assert.deepEqual(await driver.api(account, '/api/memories'), memories);
  assert.equal((await driver.api(account, '/api/notes')).length, 2);
  await driver.tap('个人记忆'); await driver.wait('已确认的记忆（1）'); await driver.capture('memory-restored-after-login');
  await driver.tap('返回对话'); await driver.capture('final-retained-conversation');
  evidence.statusAfter = await status();
  assert.equal(evidence.statusAfter.turns, evidence.statusBefore.turns, 'Continuation must issue zero model turns');
  evidence.additionalHttpModelTurns = 0;
  await checkpoint(phase, { messages: 54, personalMemories: 1, notes: 2, additionalHttpModelTurns: 0 });
  await driver.log('PASS ANDROID FAILURE-POINT CONTINUATION ONLY; original complete journey remains exit 1. All accounts, sessions and notes retained.');
} catch (error) {
  evidence.failedPhase = phase;
  await driver.fail(error);
  await writeFile(join(driver.output, 'evidence.json'), JSON.stringify(evidence, null, 2));
  process.exitCode = 1;
} finally {
  await pool.end(); await driver.close();
}
