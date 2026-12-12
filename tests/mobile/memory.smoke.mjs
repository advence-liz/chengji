import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createNativeDriver, isVisibleNode } from './native-driver.mjs';
import { recoverIosAccount } from './memory.ios-resume.mjs';

const driver = createNativeDriver({ output: process.env.AI_NOTES_NATIVE_OUTPUT ? resolve(process.env.AI_NOTES_NATIVE_OUTPUT) : undefined });
const port = Number(process.env.AI_NOTES_MEMORY_PORT ?? '4326');
assert([4326, 4328].includes(port), 'Paid native acceptance must use a dedicated local memory server');
const resumeArchive = process.argv.includes('--resume-ios-archive');
const resumeIos = process.argv.includes('--resume-ios') || resumeArchive;
if (resumeIos) { assert.equal(driver.platform, 'ios'); assert.equal(port, 4328); }
const evidence = { platform: driver.platform, provider: 'deepseek', offlineModel: false, stages: [], attemptedTurns: 0, completedTurns: 0, states: [], archive: {} };
let phase = 'initialize';
let account;
const marker = round => `[NATIVE-${driver.platform}-T${String(round).padStart(2, '0')}]`;
async function checkpoint(name, data = {}) {
  evidence.stages.push({ name, ...data });
  await driver.log(`PASS ${name}${Object.keys(data).length ? ` ${JSON.stringify(data)}` : ''}`);
  await writeFile(join(driver.output, 'evidence.json'), JSON.stringify(evidence, null, 2));
}
async function status() {
  const response = await fetch(`http://127.0.0.1:${port}/native-test/status`, { signal: AbortSignal.timeout(20_000) });
  assert(response.ok, 'Real memory acceptance server must already be running');
  const result = await response.json();
  assert.equal(result.provider, 'deepseek');
  assert.equal(result.offlineModel, false);
  return { provider: result.provider, model: result.model, offlineModel: result.offlineModel, turns: result.turns, maxTurns: result.maxTurns };
}
async function uiSettled() {
  const deadline = Date.now() + 20_000;
  do {
    const current = await driver.screen();
    const refresh = current.nodes.find(node => node.a11y === '刷新当前对话');
    if (refresh && !refresh.disabled && !current.raw.includes('正在确认的消息')) return;
    await delay(300);
  } while (Date.now() < deadline);
  throw new Error('Native UI did not accept the completed HTTP turn');
}
function completed(detail, round) {
  assert.equal(detail.messages.length, round * 2, `Round ${round} must contain one durable user/assistant pair`);
  const reply = detail.messages.at(-1);
  assert.equal(reply.role, 'assistant');
  assert.equal(reply.status, 'completed', `Real model turn failed: ${reply.error ?? reply.status}`);
  assert(reply.content.trim(), 'Completed real model response must have content');
  return reply;
}
async function nativeTurn(content, previous = null) {
  assert(evidence.attemptedTurns + (evidence.priorCompletedTurns ?? 0) < 35, 'Per-device paid HTTP turn budget exceeded');
  const knownIds = previous ? null : new Set((await driver.api(account, '/api/conversations')).items.map(item => item.id));
  const round = previous ? previous.messages.length / 2 + 1 : 1;
  evidence.attemptedTurns++;
  await driver.log(`UI MODEL ATTEMPT ${evidence.attemptedTurns}: ${content}`);
  await driver.send(content);
  const deadline = Date.now() + 120_000;
  let id = previous?.conversation.id;
  do {
    if (!id) id = (await driver.api(account, '/api/conversations')).items.find(item => !knownIds.has(item.id))?.id;
    if (id) {
      const detail = await driver.api(account, `/api/conversations/${id}`);
      if (detail.messages.length >= round * 2 && detail.messages.at(-1).status !== 'running') {
        completed(detail, round);
        evidence.completedTurns++;
        await uiSettled();
        return detail;
      }
    }
    await delay(1000);
  } while (Date.now() < deadline);
  throw new Error('Real model UI turn did not finish; no automatic retry was issued');
}
async function httpTurn(detail, content) {
  assert(evidence.attemptedTurns + (evidence.priorCompletedTurns ?? 0) < 35, 'Per-device paid HTTP turn budget exceeded');
  evidence.attemptedTurns++;
  const round = detail.messages.length / 2 + 1;
  await driver.log(`SYNTHETIC INPUT / REAL MODEL HTTP TURN ${evidence.attemptedTurns}: ${content}`);
  const next = await driver.api(account, `/api/conversations/${detail.conversation.id}/messages`, { method: 'POST', body: JSON.stringify({ content, requestId: randomUUID() }) });
  completed(next, round);
  evidence.completedTurns++;
  return next;
}
async function working(id) {
  const state = await driver.api(account, `/api/conversations/${id}/working-state`);
  evidence.states.push(state);
  return state;
}
async function scanArchive(rounds) {
  const observed = [];
  const pattern = new RegExp(`\\[NATIVE-${driver.platform}-T(\\d{2})\\]`, 'g');
  for (let index = 0; index < 80 && observed.length < rounds; index++) {
    const current = await driver.screen();
    for (const node of current.nodes.filter(node => isVisibleNode(node, current.viewport))) {
      for (const match of (node.label ?? '').matchAll(pattern)) {
        const value = Number(match[1]);
        if (!observed.includes(value)) observed.push(value);
      }
    }
    if (index === 0 || index === 12 || observed.length === rounds) await driver.capture(`archive-scan-${String(index).padStart(2, '0')}`);
    if (observed.length < rounds) await driver.swipe('up', { bodyOnly: true });
  }
  assert.deepEqual(observed, Array.from({ length: rounds }, (_, index) => index + 1), 'Visible archive input markers must first appear in server order after loading the older page');
  return observed;
}
const documentText = node => node.type === 'text' ? node.text : (node.content ?? []).map(documentText).join(node.type === 'doc' ? '\n' : '');

async function verifyNativeNoteBody(content, name) {
  await driver.wait('笔记正文');
  const fields = (await driver.screen()).nodes.filter(node => node.a11y === '笔记正文' || node.a11y?.startsWith('笔记正文 '));
  assert(fields.length, 'Native note body accessibility field must exist');
  const field = fields.find(node => typeof node.value === 'string');
  if (field) assert.equal(field.value, content, 'Native note editor value must exactly match the saved assistant reply');
  await driver.capture(name);
  const check = { name, method: field ? 'exact-native-value-assertion' : 'screenshot-requires-manual-review', matched: field ? true : null };
  (evidence.nativeNoteChecks ??= []).push(check);
  await driver.log(`NATIVE NOTE BODY ${JSON.stringify(check)}`);
}

try {
  await driver.init();
  evidence.statusBefore = await status();
  assert(evidence.statusBefore.maxTurns - evidence.statusBefore.turns >= (resumeArchive ? 1 : resumeIos ? 21 : 28), 'Insufficient server HTTP turn budget; do not start another paid journey');
  await driver.log('REAL DeepSeek acceptance: UI interactions and actual HTTP persistence. Pagination filler inputs are synthetic; model responses are never replaced. No automatic model retries. Legacy evidence.httpTurns was a pre-send attempt count, not an observed model count; this run separates attemptedTurns/completedTurns/actualServerTurnsDelta.');
  let detail;
  let memories;
  if (resumeIos) {
    ({ account, detail, memories } = await recoverIosAccount(driver, { archive: resumeArchive }));
    evidence.originalExitCode = 1;
    evidence.originalEvidence = resolve(resumeArchive ? 'test-results/native-memories-ios-4328-resume/evidence.json' : 'test-results/native-memories-ios-4328-attempt2/evidence.json');
    evidence.priorCompletedTurns = resumeArchive ? 27 : 7;
    evidence.personalMemory = memories[0];
    await driver.tap('返回对话');
  } else {
  account = await driver.register(port);
  await driver.tap('AI 助手');

  phase = 'pending personal memory and explicit confirmation';
  assert.deepEqual(await driver.api(account, '/api/memories'), []);
  const preference = await nativeTurn('请长期记住：我的常用出发地是南京。请发起待确认的个人记忆建议，不要说已经保存。简短回复。');
  const candidate = completed(preference, 1).memorySuggestion;
  assert(candidate?.value.includes('南京'), 'The real model must emit a pending personal memory suggestion');
  assert.deepEqual(await driver.api(account, '/api/memories'), [], 'A model suggestion must not write personal Store before UI consent');
  await driver.ensureVisible('确认记住'); await driver.capture('memory-before-consent');
  await driver.tap('确认记住'); await driver.wait('本次已确认记住');
  memories = await driver.api(account, '/api/memories');
  assert.equal(memories.length, 1); assert.equal(memories[0].key, candidate.key.trim()); assert.equal(memories[0].value, candidate.value.trim()); assert.equal(memories[0].revision, 1);
  const confirmed = (await driver.screen()).nodes.find(node => node.a11y === '本次已确认记住');
  assert(confirmed?.disabled, 'Confirmed suggestion must be visibly disabled against duplicate consent');
  evidence.personalMemory = memories[0];
  await driver.capture('memory-confirmed-once');
  await checkpoint(phase, { suggestionConversationId: preference.conversation.id, storedCount: 1 });

  phase = 'cross-conversation real memory recall';
  await driver.tap('新对话');
  const requests = [
    '我常用的出发地是哪里？请按需搜索已确认的个人记忆后简短回答，不要创建新的记忆建议。',
    '本次旅行查询条件设为 destination=京都、budget=7319。请调用 update_working_state 记录这两个条件，只更新本次对话，不写个人记忆。简短回复。',
    '本次旅行日期确定为2027-04-16，请调用 update_working_state，把查询条件 date 设为2027-04-16，保留其它条件。简短回复。',
    '本次查询临时从北京出发，请调用 update_working_state，把 origin 设为北京，保留其它条件，不修改个人记忆里的常用出发地。简短回复。',
    '本次查询暂时不指定出发地，请调用 update_working_state，用 origin=null 清除该条件，其它条件保持不变。简短回复。',
    '本次任务进度改为“等待确认预算”。请调用 update_working_state 仅更新 progress，保留 destination、budget 和 date，不补回 origin。简短回复。',
  ];
  detail = await nativeTurn(`${marker(1)} ${requests[0]}`);
  assert(completed(detail, 1).content.includes('南京'), 'Independent conversation must recall the confirmed Nanjing preference without the user repeating it');
  await driver.wait('南京'); await driver.capture('memory-recalled-new-conversation');
  await checkpoint(phase, { independentConversationId: detail.conversation.id });

  phase = 'six real UI turns compact into working state';
  for (let index = 1; index < requests.length; index++) detail = await nativeTurn(`${marker(index + 1)} ${requests[index]}`, detail);
  }
  evidence.accountEmail = account.email;
  evidence.conversationId = detail.conversation.id;
  if (!resumeArchive) {
  phase = 'six real UI turns compact into working state';
  const state = await working(detail.conversation.id);
  assert(state?.summary.trim(), 'After six complete turns an older-turn summary must exist');
  assert.equal(state.recent.length, 10);
  assert.equal(state.conditions.destination, '京都'); assert.equal(state.conditions.budget, '7319'); assert.equal(state.conditions.date, '2027-04-16');
  assert(!Object.hasOwn(state.conditions, 'origin'), 'Explicitly cleared origin must not be silently restored');
  assert.match(state.progress ?? '', /预算|budget/i); assert.match(state.progress ?? '', /确认|confirm/i);
  assert(detail.messages.some(message => message.businessResults?.some(result => result.tool === 'update_working_state')), 'Working tool events must remain in the archive');
  assert.equal((await driver.api(account, '/api/memories')).length, 1, 'Temporary conditions must not become personal memory');
  await driver.tap('会话资料'); await driver.wait('本次对话资料');
  if ((await driver.screen()).nodes.some(node => node.a11y === '展开本次进展')) await driver.tap('展开本次进展');
  await driver.ensureVisible('摘要'); await driver.capture('working-summary-expanded');
  await driver.ensureVisible('budget：7319'); await driver.capture('working-conditions-expanded');
  const workingReply = detail.messages.find(message => message.role === 'assistant' && message.businessResults?.some(result => result.tool === 'update_working_state'));
  assert(workingReply);
  await driver.tapReplyAction(workingReply.content, '展开业务结果');
  await driver.ensureVisible('update_working_state');
  await driver.swipe('up', { bodyOnly: true });
  await driver.ensureVisible('update_working_state'); await driver.capture('working-business-result-expanded');
  await driver.tap('返回对话');
  await checkpoint(phase, { recentMessages: state.recent.length, conditions: state.conditions, progress: state.progress });

  phase = 'real HTTP pagination turns with explicitly synthetic inputs';
  for (let round = 7; round <= 26; round++) detail = await httpTurn(detail, `${marker(round)} 这是合成的分页验收输入。仅简短回复此标记，不调用个人记忆或条件修改工具，也不改变已有任务进度。`);
  }
  phase = 'real HTTP pagination turns with explicitly synthetic inputs';
  assert.equal(detail.messages.length, 52);
  const page = await driver.api(account, `/api/conversations/${detail.conversation.id}/archive`);
  assert.equal(page.items.length, 50); assert(page.nextCursor);
  const older = await driver.api(account, `/api/conversations/${detail.conversation.id}/archive?cursor=${encodeURIComponent(page.nextCursor)}`);
  assert.equal(older.items.length, 2); assert.equal(older.nextCursor, null);
  const serverIds = [...older.items, ...page.items].map(message => message.id);
  assert.equal(new Set(serverIds).size, 52); assert.deepEqual(serverIds, detail.messages.map(message => message.id));
  for (let index = 0; index < detail.messages.length; index += 2) {
    assert.equal(detail.messages[index].role, 'user'); assert.equal(detail.messages[index + 1].role, 'assistant'); assert.equal(detail.messages[index].requestId, detail.messages[index + 1].requestId);
  }
  evidence.archive = { latestIds: page.items.map(message => message.id), olderIds: older.items.map(message => message.id), serverOrder: serverIds };
  await driver.tap('刷新当前对话'); await uiSettled(); await driver.tap('会话资料'); await driver.wait('加载更早档案');
  await driver.ensureVisible('加载更早档案'); await driver.capture('archive-older-page-available'); await driver.tap('加载更早档案');
  await driver.wait(marker(1));
  evidence.archive.visibleMarkerOrder = await scanArchive(26);
  await driver.capture('archive-after-pagination'); await driver.tap('返回对话');
  await checkpoint(phase, { messages: 52, pageSizes: [50, 2], uniqueServerIds: 52, visibleInputMarkers: 26 });

  phase = 'history reopen and continue the real conversation';
  await driver.tap('新对话'); await driver.reopen(detail.conversation.title);
  detail = await nativeTurn(`${marker(27)} 继续之前的旅行规划，已有查询条件和等待确认预算的进度都保持不变。请用一句话概述下一步，不创建个人记忆建议。`, detail);
  completed(detail, 27); await driver.capture('history-reopened-and-continued');
  evidence.conversationId = detail.conversation.id;
  await checkpoint(phase, { messages: detail.messages.length });

  phase = 'save and open a real answer with idempotent persistence';
  const answer = detail.messages.at(-1);
  const beforeNotes = await driver.api(account, '/api/notes');
  await driver.tapReplyAction(answer.content, '回答另存为笔记'); await driver.wait('打开已存笔记'); await driver.capture('answer-saved');
  detail = await driver.api(account, `/api/conversations/${detail.conversation.id}`);
  const savedId = detail.messages.find(message => message.id === answer.id)?.savedNote?.id;
  assert(savedId, 'Native save must attach a persistent note id to the exact assistant message');
  assert.equal((await driver.api(account, '/api/notes')).length, beforeNotes.length + 1);
  const savedNote = await driver.api(account, `/api/notes/${savedId}`);
  assert.equal(documentText(savedNote.document), answer.content);
  await driver.tapReplyAction(answer.content, '打开已存笔记'); await verifyNativeNoteBody(answer.content, 'answer-opened-note');
  await driver.tap('AI 助手'); await driver.reopen(detail.conversation.title); await driver.tapReplyAction(answer.content, '打开已存笔记'); await verifyNativeNoteBody(answer.content, 'answer-opened-after-history');
  const repeated = await driver.api(account, `/api/conversations/${detail.conversation.id}/messages/${answer.id}/note`, { method: 'POST' });
  assert.equal(repeated.id, savedId); assert.equal((await driver.api(account, '/api/notes')).length, beforeNotes.length + 1);
  evidence.savedNoteId = savedId;
  await checkpoint(phase, { savedNoteId: savedId, additionalNotes: 1 });

  phase = 'logout and login restore archive, saved answer and personal memory';
  await driver.tap('返回笔记列表'); await driver.tap('退出账号'); await driver.wait('更换服务地址'); await driver.login(account);
  await driver.tap('AI 助手'); await driver.reopen(detail.conversation.title); await driver.wait('打开已存笔记');
  const restored = await driver.api(account, `/api/conversations/${detail.conversation.id}`);
  assert.equal(restored.messages.length, 54); assert.equal(restored.messages.find(message => message.id === answer.id)?.savedNote?.id, savedId);
  assert.deepEqual(await driver.api(account, '/api/memories'), memories);
  await driver.tapReplyAction(answer.content, '打开已存笔记'); await verifyNativeNoteBody(answer.content, 'answer-opened-after-login');
  await driver.tap('AI 助手'); await driver.reopen(detail.conversation.title);
  await driver.tap('个人记忆'); await driver.wait('已确认的记忆（1）'); await driver.ensureVisible('编辑记忆：' + memories[0].key); await driver.capture('memory-restored-after-login');
  await driver.tap('返回对话'); await driver.capture('final-real-conversation-restored');
  evidence.statusAfter = await status();
  await checkpoint(phase, { retainedAccount: account.email, finalServicePort: port, perDeviceAttemptedTurns: evidence.attemptedTurns, perDeviceCompletedTurns: evidence.completedTurns, serverHttpTurns: evidence.statusAfter.turns });
  await driver.log('PASS COMPLETE real DeepSeek native memory journey; paid token/cost observers are not treated as accurate accounting. All test accounts, notes and archives retained; old 4317/4324 untouched.');
} catch (error) {
  evidence.failedPhase = phase;
  await driver.fail(error);
  await driver.log(`STOP phase=${phase}; no automatic model replay or account deletion`);
  await writeFile(join(driver.output, 'evidence.json'), JSON.stringify(evidence, null, 2));
  process.exitCode = 1;
} finally {
  if (evidence.statusBefore) {
    evidence.statusAfter ??= await status().catch(() => null);
    evidence.actualServerTurnsDelta = evidence.statusAfter ? evidence.statusAfter.turns - evidence.statusBefore.turns : null;
    await driver.log(`TURN COUNTS ${JSON.stringify({ attemptedTurns: evidence.attemptedTurns, completedTurns: evidence.completedTurns, actualServerTurnsDelta: evidence.actualServerTurnsDelta })}`);
    await writeFile(join(driver.output, 'evidence.json'), JSON.stringify(evidence, null, 2));
  }
  await driver.close();
}
