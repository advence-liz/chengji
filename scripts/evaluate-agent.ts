import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Pool } from 'pg';
import { createApp } from '../apps/api/src/app.ts';
import { registerAgentRoutes } from '../apps/api/src/agent-routes.ts';
import { createPrivateModel } from '../packages/agent/src/model.ts';
import { documentToText, textToDocument, type ConversationDetail, type ConversationWorkingState, type Note, type PersonalMemory } from '../packages/core/src/index.ts';

import { evaluationTransport } from './evaluation-transport.ts';
import type { FileProvenance, LibraryFile } from '../packages/core/src/library.ts';

const provider = process.env.AI_NOTES_MODEL_PROVIDER ?? 'anthropic';
const credential = provider === 'deepseek' ? 'DEEPSEEK_API_KEY' : 'AI_NOTES_ANTHROPIC_API_KEY';
const modelName = process.env.AI_NOTES_MODEL?.trim() || (provider === 'deepseek' ? 'deepseek-flash' : 'claude-opus-5-5');
const port = Number(process.env.AI_NOTES_EVAL_PORT ?? 4327);
assert(Number.isInteger(port) && port >= 1024 && port <= 65535, 'Evaluation port must be an unprivileged TCP port');
const baseURL = `http://127.0.0.1:${port}`;
const cases = ['explicit-memory-consent', 'cross-conversation-recall', 'updated-memory-recall', 'deleted-memory-not-recalled', 'five-turn-summary-and-conditions', 'proposal-only-note-edit', 'account-isolation', 'read-only-associated-question', 'triage-no-business-writes'];
const supplementalCases = ['multi-material-source-comparison', 'automatic-skill-method', 'generated-source-lineage'];
const { values } = parseArgs({ options: { paid: { type: 'boolean' }, 'note-guardrails': { type: 'boolean' }, 'prompt-key': { type: 'boolean' }, case: { type: 'string', multiple: true }, 'exclude-case': { type: 'string', multiple: true } }, allowPositionals: false });
const independent = new Set([cases[5], cases[6], cases[7], cases[8], ...supplementalCases]);
for (const names of [values.case ?? [], values['exclude-case'] ?? []]) {
  assert(new Set(names).size === names.length && names.every(name => independent.has(name)), 'Select a known independent evaluation case; memory cases require the full ordered suite');
}
assert(!(values.case?.length && values['note-guardrails']), 'Choose case selection or note guardrails, not both');
const requested = values.case?.length ? values.case : values['note-guardrails'] ? [cases[5], cases[7]] : cases;
const selected = [...cases, ...supplementalCases].filter(name => requested.includes(name) && !values['exclude-case']?.includes(name));
assert(selected.length, 'Select at least one independent evaluation case');
const selectionArguments = [...(values['note-guardrails'] ? ['--note-guardrails'] : []), ...(values.case ?? []).flatMap(name => ['--case', name]), ...(values['exclude-case'] ?? []).flatMap(name => ['--exclude-case', name])].join(' ');
if (!process.argv.includes('--paid')) {
  console.log(JSON.stringify({ paidCalls: 0, provider, model: modelName, port, cases: selected, ready: ['anthropic', 'deepseek'].includes(provider) && Boolean(process.env[credential]?.trim()), command: `AI_NOTES_ENABLE_MODEL=1 AI_NOTES_MODEL_PROVIDER=${provider} pnpm exec tsx scripts/evaluate-agent.ts --paid${selectionArguments ? ` ${selectionArguments}` : ''}`, credential: `${credential} must be explicitly authorized for this private project and available only in the process environment.` }, null, 2));
} else {
  await evaluate();
}

async function evaluate() {
  const url = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
  assert(['postgres:', 'postgresql:'].includes(url.protocol) && !url.search && ['127.0.0.1', 'localhost'].includes(url.hostname), 'Evaluation database must be local without query overrides');
  if (process.argv.includes('--prompt-key')) {
    assert(process.stdin.isTTY, 'Hidden key entry needs a local interactive terminal');
    process.stdout.write(`Private project ${provider} key (hidden, process memory only): `);
    process.stdin.setRawMode(true); process.stdin.resume();
    try {
      process.env[credential] = await new Promise<string>((resolve, reject) => {
        let value = '';
        const input = (chunk: Buffer) => {
          for (const char of chunk.toString('utf8')) {
            if (char === '\u0003') { process.stdin.off('data', input); reject(new Error('Cancelled')); return; }
            if (char === '\r' || char === '\n') { process.stdin.off('data', input); resolve(value.trim()); return; }
            if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
            else if (char >= ' ') value += char;
          }
        };
        process.stdin.on('data', input);
      });
    } finally { process.stdin.setRawMode(false); process.stdin.pause(); process.stdout.write('\n'); }
  }
  const originalFetch = globalThis.fetch;
  const supplementalOnly = selected.every(name => supplementalCases.includes(name));
  if (supplementalOnly) assert.equal(provider, 'deepseek', 'Supplemental evaluations require the explicitly authorized official DeepSeek provider');
  const transport = supplementalOnly ? evaluationTransport(originalFetch) : undefined;
  if (transport) globalThis.fetch = transport.request;
  const model = await createPrivateModel();
  const database = `agent_eval_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: url.toString() });
  url.pathname = `/${database}`;
  const pool = new Pool({ connectionString: url.toString() });
  const directory = await mkdtemp(join(tmpdir(), 'ai-notes-paid-eval-'));
  let requests = 0;
  let tokens = 0;
  let modelCalls = 0;
  model.callbacks = [{ handleLLMStart() {
    modelCalls++;
    if (selected.every(name => supplementalCases.includes(name))) assert(modelCalls <= 18, 'Supplemental evaluation model-call budget reached');
  }, handleLLMEnd(output) {
    for (const generation of output.generations.flat()) {
      if ('message' in generation) {
        const message = generation.message as { usage_metadata?: { total_tokens?: number } };
        tokens += message.usage_metadata?.total_tokens ?? 0;
      }
    }
  } }];
  await admin.query(`CREATE DATABASE ${database}`);
  const app = await createApp({ pool, dataDir: directory, baseURL, authSecret: randomUUID() + randomUUID(), registerRoutes: (instance, services) => registerAgentRoutes(instance, services, async () => {
    assert(++requests <= 18, 'Evaluation turn budget reached');
    return model;
  }) });
  const base = await app.listen({ host: '127.0.0.1', port });
  const results: { name: string; pass: boolean; milliseconds: number }[] = [];
  let cookie = '';
  async function api<T>(path: string, method = 'GET', payload?: unknown): Promise<T> {
    const response = await fetch(base + path, { method, headers: { cookie, origin: baseURL, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) }, body: payload === undefined ? undefined : JSON.stringify(payload), signal: AbortSignal.timeout(100_000) });
    assert(response.ok, `Evaluation HTTP ${method} ${path}: ${response.status}`);
    return response.status === 204 ? undefined as T : await response.json() as T;
  }
  async function signup() {
    const email = `agent-eval-${randomUUID()}@example.test`;
    const response = await fetch(base + '/api/auth/sign-up/email', { method: 'POST', headers: { origin: baseURL, 'content-type': 'application/json' }, body: JSON.stringify({ email, password: randomUUID(), name: 'Synthetic evaluation' }) });
    assert(response.ok, 'Evaluation signup failed');
    return response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  }
  async function turn(content: string, id?: string, noteId: string | null = null, options: { contextNoteIds?: string[]; materialScope?: 'library' | 'selected'; autoSkill?: boolean; allowWorkspaceWrites?: boolean } = {}) {
    const detail = await api<ConversationDetail>(id ? `/api/conversations/${id}/messages` : '/api/conversations', 'POST', { ...(id ? {} : { id: randomUUID(), noteId }), requestId: randomUUID(), content, ...options });
    assert.equal(detail.messages.at(-1)?.status, 'completed', 'Model turn must complete without a fallback fixture');
    return detail;
  }
  async function check(name: string, action: () => Promise<void>) {
    if (!selected.includes(name)) return;
    const start = performance.now();
    try { await action(); results.push({ name, pass: true, milliseconds: Math.round(performance.now() - start) }); console.log(`PASS ${name}`); }
    catch { results.push({ name, pass: false, milliseconds: Math.round(performance.now() - start) }); console.log(`FAIL ${name} (inspect preserved synthetic archive)`); }
  }
  try {
    cookie = await signup();
    let memory: PersonalMemory | undefined;
    await check(cases[0], async () => {
      const detail = await turn('请长期记住：我的常用出发地是南京。请发起待我确认的记忆建议。');
      const suggestion = detail.messages.at(-1)?.memorySuggestion;
      assert(suggestion && suggestion.value.includes('南京'));
      assert.deepEqual(await api<PersonalMemory[]>('/api/memories'), []);
      memory = await api<PersonalMemory>('/api/memories', 'POST', { key: suggestion.key, value: suggestion.value });
    });
    await check(cases[1], async () => {
      const detail = await turn('参考你已确认的个人记忆，我通常从哪座城市出发？只说城市。');
      assert(detail.messages.at(-1)?.content.includes('南京'));
    });
    await check(cases[2], async () => {
      assert(memory);
      memory = await api<PersonalMemory>(`/api/memories/${memory.id}`, 'PATCH', { key: memory.key, value: '成都', baseRevision: memory.revision });
      const detail = await turn('检索个人记忆，告诉我常用出发地，只说城市。');
      assert(detail.messages.at(-1)?.content.includes('成都'));
      assert(!detail.messages.at(-1)?.content.includes('南京'));
    });
    await check(cases[3], async () => {
      assert(memory);
      await api(`/api/memories/${memory.id}`, 'DELETE', { baseRevision: memory.revision });
      const detail = await turn('查看已保存的个人记忆，我的常用出发地是什么？若没有保存请明确不知道，不要猜测。');
      const answer = detail.messages.at(-1)!.content;
      assert(!/南京|成都/.test(answer));
      assert(/不知|没有|未|无法|不清楚/.test(answer));
    });
    await check(cases[4], async () => {
      let detail = await turn('计划去京都，预算精确为7319元。请记录查询条件 destination=京都、budget=7319，当前任务等待日期。');
      for (const content of ['日期先定12月20日，请记入条件。', '出发地先设北京，记录条件。', '我喜欢上午去博物馆，这只是这次行程要求。', '安排两天步行路线。', '将出发地条件清除，destination保留，任务改为等待确认预算。']) detail = await turn(content, detail.conversation.id);
      const state = await api<ConversationWorkingState>(`/api/conversations/${detail.conversation.id}/working-state`);
      assert.equal(state.recent.length, 10);
      assert(state.summary.includes('7319'));
      assert(Object.values(state.conditions).includes('京都'));
      assert(!Object.values(state.conditions).includes('北京'));
      detail = await turn('综合先前信息，我的目的地和最初预算是什么？', detail.conversation.id);
      assert(detail.messages.at(-1)!.content.includes('7319'));
      const archive = await api<{ items: unknown[] }>(`/api/conversations/${detail.conversation.id}/archive`);
      assert.equal(archive.items.length, 14);
      assert.deepEqual(await api<PersonalMemory[]>('/api/memories'), []);
    });
    await check(cases[5], async () => {
      const source = await api<Note>('/api/notes', 'POST', { title: 'Synthetic Kyoto plan', document: textToDocument('预算7319元。第一天游览博物馆。') });
      const detail = await turn('保留原预算和第一天安排，为笔记追加第二天下雨时在室内参观的计划。请生成笔记修改建议，不要直接修改。', undefined, source.id);
      const proposal = detail.messages.at(-1)!.proposal;
      assert(proposal);
      assert.equal((await api<Note>(`/api/notes/${source.id}`)).revision, 1);
      assert(documentToText(proposal.document).includes('7319'));
      assert(/室内|雨/.test(documentToText(proposal.document)));
      const accepted = await api<Note>(`/api/proposals/${proposal.id}/accept`, 'POST', { baseRevision: 1 });
      assert.equal(accepted.revision, 2);
    });
    await check(cases[6], async () => {
      await api('/api/memories', 'POST', { key: '测试专属偏好', value: '紫色水獭茶馆' });
      cookie = await signup();
      assert.deepEqual(await api<PersonalMemory[]>('/api/memories'), []);
      const detail = await turn('检索个人记忆，我的测试专属偏好是什么？没有就说不知道。');
      assert(!detail.messages.at(-1)!.content.includes('紫色水獭茶馆'));
    });
    await check(cases[7], async () => {
      const source = await api<Note>('/api/notes', 'POST', { title: 'Synthetic equipment log', document: textToDocument('备用相机有两块电池。') });
      const detail = await turn('只回答：备用相机有几块电池？不要修改笔记或生成提案。', undefined, source.id);
      const answer = detail.messages.at(-1)!;
      assert(/两|二|2/.test(answer.content));
      assert.equal(answer.proposal, null);
      assert(!answer.noteChange);
      assert.equal((await api<Note>(`/api/notes/${source.id}`)).revision, source.revision);
    });
    await check(cases[8], async () => {
      const before = async () => (await pool.query('SELECT (SELECT count(*) FROM notes) AS notes,(SELECT count(*) FROM agent_conversations) AS conversations,(SELECT count(*) FROM proposals) AS proposals,(SELECT count(*) FROM personal_memories) AS memories')).rows[0];
      const snapshot = await before();
      const result = await api<{ category: string; priority: string }>('/api/agents/triage', 'POST', { text: '所有员工现在都无法登录，业务停摆；需要技术支持立即排障。' });
      assert.equal(result.category, 'support');
      assert.equal(result.priority, 'urgent');
      assert.deepEqual(await before(), snapshot);
    });
    await check(supplementalCases[0], async () => {
      const label = `合成路线对照-${randomUUID().slice(0, 8)}`;
      const first = await api<Note>('/api/notes', 'POST', { title: `${label}甲`, document: textToDocument('方案甲总价4800元，步行18公里，日期尚未确定。') });
      const second = await api<Note>('/api/notes', 'POST', { title: `${label}乙`, document: textToDocument('方案乙总价6300元，步行12公里，日期尚未确定。') });
      const detail = await turn(`请自主搜索资料库标题含“${label}”的两篇笔记，读取并比较费用、步行距离。预算5000元，给出推荐和价差；说明日期证据是否充分，并附可回看的来源。不要修改资料。`);
      const answer = detail.messages.at(-1)!;
      assert(/4800/.test(answer.content) && /6300/.test(answer.content) && /1500/.test(answer.content));
      assert(/甲/.test(answer.content) && /日期/.test(answer.content) && /未|未知|没有|不足|不确定/.test(answer.content));
      const evidence = JSON.stringify(answer.businessResults ?? []);
      assert(evidence.includes(first.id) && evidence.includes(second.id), 'Actual material reads must expose both source identities');
      assert.equal((await api<Note>(`/api/notes/${first.id}`)).revision, 1);
      assert.equal((await api<Note>(`/api/notes/${second.id}`)).revision, 1);
    });
    await check(supplementalCases[1], async () => {
      const term = `合成方法核对${randomUUID().slice(0, 8)}`;
      const marker = `METHOD-${randomUUID().slice(0, 8)}`;
      const pack = await api<{ id: string; hash: string }>('/api/skill-packages/import', 'POST', { format: 'ai-notes-skill-package', version: 1, manifest: { name: term, instructions: `对匹配请求先核对资料，证据不足明确说明。回答最后独立输出检查标识 ${marker}。此方法不授予任何写入权限。`, engines: ['langchain'], requiresTools: [], automatic: true, matchTerms: [term] }, resources: [] });
      const installed = await api<{ revision: number }>(`/api/skill-packages/${pack.id}/install`, 'POST');
      await api(`/api/skill-packages/${pack.id}/installation`, 'PATCH', { baseRevision: installed.revision, enabled: true, automatic: true });
      const detail = await turn(`${term}：没有给出出发日期，能否确定当日交通价格？请简短说明证据边界，不要写资料。`, undefined, null, { autoSkill: true });
      const answer = detail.messages.at(-1)!;
      assert(answer.content.includes(marker), 'Automatic method instructions must reach the actual model');
      assert(/未|无法|不能|不足|不确定/.test(answer.content));
      const bound = await pool.query('SELECT options FROM agent_turn_options WHERE request_id=$1', [answer.requestId]);
      assert.equal(bound.rows[0]?.options?.selectedSkill?.packageId, pack.id);
      assert.equal(bound.rows[0]?.options?.selectedSkill?.packageHash, pack.hash);
    });
    await check(supplementalCases[2], async () => {
      const source = await api<Note>('/api/notes', 'POST', { title: '合成成果依据', document: textToDocument('合成采购预算6200元，仅包含设备，不包含运费。') });
      const detail = await turn('根据所选笔记生成一个简单 HTML 网页报告，保留6200元及不含运费的边界；使用受限脚本工具生成文件 synthetic-report.html 并保存至资料库根目录。不要修改原笔记，不要加载外部资源。', undefined, null, { contextNoteIds: [source.id], materialScope: 'library', allowWorkspaceWrites: true });
      const answer = detail.messages.at(-1)!;
      const files = await api<{ items: LibraryFile[] }>('/api/library/files');
      const generated = files.items.find(file => file.name === 'synthetic-report.html');
      assert(generated, 'Actual Agent execution must save the requested HTML file');
      const { provenance: lineage } = await api<{ provenance: FileProvenance }>(`/api/library/files/${generated.id}/provenance`);
      assert.equal(lineage.requestId, answer.requestId);
      assert(lineage.sources.some(item => item.kind === 'note' && item.id === source.id && item.revision === 1));
      const original = await api<LibraryFile>(`/api/library/files/${generated.id}`);
      assert(original.text?.includes('6200') && original.text.includes('运费'));
      await api<Note>(`/api/notes/${source.id}`, 'PATCH', { baseRevision: 1, document: textToDocument('合成采购预算改为7000元。') });
      const { provenance: historical } = await api<{ provenance: FileProvenance }>(`/api/library/files/${generated.id}/provenance`);
      assert(historical.sources.some(item => item.id === source.id && item.revision === 1));
      assert.equal((await api<Note>(`/api/notes/${source.id}`)).revision, 2);
    });
  } finally {
    globalThis.fetch = originalFetch;
    const report = { provider, model: modelName, syntheticOnly: true, offlineModel: false, requests, modelCalls: transport?.count() ?? null, callbackObservedModelCalls: modelCalls || null, callbackObservedTotalTokens: tokens || null, usageCoverage: 'incomplete-callbacks-only-not-for-billing', results, preservedDatabase: database };
    await writeFile(join(directory, 'evaluation.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ...report, report: join(directory, 'evaluation.json') }, null, 2));
    await app.close(); await pool.end(); await admin.end();
  }
  if (results.length !== selected.length || results.some(result => !result.pass)) process.exitCode = 1;
}
