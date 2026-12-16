import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { test, expect, type Page } from '@playwright/test';
import { createApp } from '../../apps/api/src/app.ts';
import { registerAgentRoutes } from '../../apps/api/src/agent-routes.ts';
import { registerStaticWeb } from '../../apps/api/src/static-web.ts';
import { DomainError, textToDocument, type Note } from '../../packages/core/src/index.ts';

const database = `conversation_browser_${randomUUID().replaceAll('-', '')}`;
const databaseUrl = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: databaseUrl.toString() });
databaseUrl.pathname = `/${database}`;
const pool = new Pool({ connectionString: databaseUrl.toString() });
const baseURL = 'http://127.0.0.1:4322';
let app: Awaited<ReturnType<typeof createApp>>;
let directory: string;
let mode: 'chat' | 'proposal' | 'append' | 'undo' | 'disabled' | 'delayed' = 'chat';
let release: (() => void) | undefined;
let calls = 0;

test.beforeAll(async () => {
  await admin.query(`CREATE DATABASE ${database}`);
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-conversations-'));
  app = await createApp({ pool, dataDir: directory, baseURL, authSecret: randomUUID() + randomUUID(), allowSignUp: true, transcribeAudio: async () => '自动转写结果', registerRoutes: async (instance, services) => {
    await registerAgentRoutes(instance, services, async () => {
      calls++;
      if (mode === 'disabled') throw new DomainError('MODEL_DISABLED', '模型未启用，对话已保存。', 503);
      if (mode === 'delayed') await new Promise<void>((resolve) => { release = resolve; });
      if (mode === 'append') return fakeModel().respondWithTools([{ name: 'append_to_note', args: { document: { type: 'doc', content: [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '下一步行动' }] }, ...textToDocument('周五发布前补齐回归用例。').content!] }, summary: '追加行动项' } }]).respond(new AIMessage('行动项已整理。'));
      if (mode === 'undo') return fakeModel().respondWithTools([{ name: 'undo_note_append', args: {} }]).respond(new AIMessage('已撤回上一次追加。'));
      if (mode === 'proposal') return fakeModel().respondWithTools([{ name: 'propose_note_changes', args: { title: '会议结论与行动项', document: textToDocument('结论：周五发布。\n行动项：补齐回归用例。'), summary: '整理会议内容，保留原始信息' } }]).respond(new AIMessage('修改建议已准备好，请确认后再写入笔记。'));
      return fakeModel().respond(new AIMessage('京都旅行建议先确定日期，再安排博物馆与河边散步。'));
    });
    await registerStaticWeb(instance, resolve('apps/web/dist'));
  } });
  await app.listen({ port: 4322, host: '127.0.0.1' });
});
test.afterAll(async () => {
  release?.();
  await app?.close();
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${database}`);
  await admin.end();
  if (directory) await rm(directory, { recursive: true, force: true });
});
test.beforeEach(() => { mode = 'chat'; calls = 0; release = undefined; });

async function register(page: Page) {
  const account = { email: `conversation-${randomUUID()}@example.test`, password: randomUUID() };
  await page.goto(baseURL);
  await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
  await page.getByLabel('称呼').fill('会话体验验收');
  await page.getByLabel('邮箱').fill(account.email);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: '创建空间' }).click();
  await expect(page.getByRole('button', { name: 'AI 助手', exact: true })).toBeVisible();
  return account;
}
async function send(page: Page, text: string) {
  await page.getByRole('textbox', { name: '发送给 AI 助手' }).fill(text);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
}
const messages = (page: Page) => page.getByRole('log', { name: '对话消息' });
const syntheticMicrophone = () => {
  const original = MediaDevices.prototype.getUserMedia;
  MediaDevices.prototype.getUserMedia = async function (constraints) {
    const audio = constraints?.audio;
    const video = constraints?.video;
    if (audio === undefined || audio === false || (video !== undefined && video !== false)) return original.call(this, constraints);
    const context = new AudioContext();
    void context.resume().catch(() => undefined);
    const oscillator = context.createOscillator();
    const destination = context.createMediaStreamDestination();
    oscillator.connect(destination);
    oscillator.start();
    const track = destination.stream.getAudioTracks()[0];
    const stop = track.stop.bind(track);
    track.stop = () => { stop(); oscillator.stop(); void context.close(); };
    return destination.stream;
  };
};


test('conversations are automatic, durable, independent of notes and continue after reload and login', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', (error) => errors.push(error.message));
  const account = await register(page);
  await expect(page.getByRole('button', { name: '历史对话', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '新对话', exact: true }).click();
  expect((await page.request.get(`${baseURL}/api/conversations`).then((response) => response.json())).items).toHaveLength(0);
  await send(page, '我准备去京都旅行');
  await expect(messages(page)).toContainText('我准备去京都旅行');
  await expect(messages(page)).toContainText('京都旅行建议先确定日期');
  await expect(page.getByRole('button', { name: '保存为新笔记', exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('conversation-desktop.png'), fullPage: true });
  const list = await page.request.get(`${baseURL}/api/conversations`).then((response) => response.json());
  expect(list.items).toHaveLength(1);
  await page.reload();
  await expect(messages(page)).toContainText('我准备去京都旅行');
  await send(page, '刚才的计划加一天雨天安排');
  await expect(messages(page)).toContainText('刚才的计划加一天雨天安排');
  await expect.poll(() => calls).toBe(2);
  await expect(messages(page).getByText('京都旅行建议先确定日期', { exact: false })).toHaveCount(2);
  await page.getByRole('button', { name: '新对话', exact: true }).click();
  await expect(messages(page)).not.toContainText('我准备去京都旅行');
  await page.getByRole('button', { name: '历史对话', exact: true }).click();
  await page.getByRole('button', { name: /我准备去京都旅行/ }).and(page.locator('.conversation-item')).click();
  await expect(messages(page)).toContainText('刚才的计划加一天雨天安排');
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await page.getByLabel('邮箱').fill(account.email);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(messages(page)).toContainText('我准备去京都旅行');
  expect(errors).toEqual([]);
});

test('a reply becomes a note only on explicit save, without replacing conversation context', async ({ page }) => {
  await register(page);
  await send(page, '给我一个京都旅行的准备建议');
  await expect(messages(page)).toContainText('京都旅行建议先确定日期');
  expect(await page.request.get(`${baseURL}/api/notes`).then(response => response.json())).toEqual([]);
  const originalHash = new URL(page.url()).hash;
  await page.getByRole('button', { name: '保存为新笔记', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('京都旅行建议先确定日期');
  expect(new URL(page.url()).hash).toBe(originalHash);
  await expect(page.getByText('未关联笔记', { exact: true })).toBeVisible();
  await page.reload();
  await expect(messages(page)).toContainText('给我一个京都旅行的准备建议');
  const notes = await page.request.get(`${baseURL}/api/notes`).then((response) => response.json()) as Note[];
  expect(notes).toHaveLength(1);
});

test('note-side replies append automatically and can be undone without replacing the original', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '会议记录 讨论、结论与下一步行动' }).click();
  const editor = page.getByRole('textbox', { name: '笔记正文' });
  await editor.fill('原始会议结论不可覆盖。');
  await expect(editor).toHaveText('原始会议结论不可覆盖。');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await send(page, '补充下一步安排');
  await expect(editor).toContainText('京都旅行建议先确定日期');
  await expect(editor).toContainText('原始会议结论不可覆盖。');
  await expect(page.getByRole('textbox', { name: '笔记标题' })).toHaveValue('新的会议记录');
  await expect(messages(page).getByText('已追加到笔记', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '确认应用', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '保存为新笔记', exact: true })).toHaveCount(0);
  const saved = await page.request.get(`${baseURL}/api/notes`).then(response => response.json()) as Note[];
  expect(saved).toHaveLength(1);
  const revision = saved[0].revision;
  await page.screenshot({ path: test.info().outputPath('note-automatic-append.png'), fullPage: true });
  await page.reload();
  await expect(page.getByRole('button', { name: '撤回本次追加', exact: true })).toBeVisible();
  await page.getByRole('button', { name: /^新的会议记录/ }).click();
  await expect(editor).toContainText('京都旅行建议先确定日期');
  const unchanged = await page.request.get(`${baseURL}/api/notes/${saved[0].id}`).then(response => response.json()) as Note;
  expect(unchanged.revision).toBe(revision);
  expect(calls).toBe(1);
  await page.getByRole('button', { name: '撤回本次追加', exact: true }).click();
  await expect(messages(page).getByText('已撤回', { exact: true })).toBeVisible();
  await expect(editor).toHaveText('原始会议结论不可覆盖。');
  await page.screenshot({ path: test.info().outputPath('note-append-undone.png'), fullPage: true });
  await page.reload();
  await page.getByRole('button', { name: /^新的会议记录/ }).click();
  await expect(editor).toHaveText('原始会议结论不可覆盖。');
  await expect(messages(page).getByText('已撤回', { exact: true })).toBeVisible();
  expect(calls).toBe(1);
});

test('structured append keeps formatting and a natural-language undo removes only that append', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '会议记录 讨论、结论与下一步行动' }).click();
  const editor = page.getByRole('textbox', { name: '笔记正文' });
  await editor.fill('原始记录。');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  mode = 'append';
  await send(page, '整理成行动项附在后面');
  await expect(editor.getByRole('heading', { name: '下一步行动' })).toBeVisible();
  await expect(editor).toContainText('原始记录。');
  await expect(editor).toContainText('周五发布前补齐回归用例。');
  mode = 'undo';
  await send(page, '不满意，撤回刚才的追加');
  await expect(messages(page)).toContainText('已撤回上一次追加。');
  await expect(editor).toHaveText('原始记录。');
  await expect(messages(page).getByText('已撤回', { exact: true })).toBeVisible();
  expect(calls).toBe(2);
});

test('a note-side append completes once after a reload while generation is running', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '会议记录 讨论、结论与下一步行动' }).click();
  const editor = page.getByRole('textbox', { name: '笔记正文' });
  await editor.fill('刷新前的原文。');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  mode = 'delayed';
  await send(page, '追加刷新后可恢复的内容');
  await expect.poll(() => Boolean(release)).toBe(true);
  await page.reload();
  await expect(messages(page)).toContainText('追加刷新后可恢复的内容');
  await page.getByRole('button', { name: /^新的会议记录/ }).click();
  release?.();
  await expect(editor).toContainText('京都旅行建议先确定日期');
  await expect(editor).toContainText('刷新前的原文。');
  await expect(messages(page).getByText('已追加到笔记', { exact: true })).toBeVisible();
  expect(calls).toBe(1);
});

test('automatic append never replaces an in-flight manual draft', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '会议记录 讨论、结论与下一步行动' }).click();
  const editor = page.getByRole('textbox', { name: '笔记正文' });
  await editor.fill('服务器原文。');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  const [source] = await page.request.get(`${baseURL}/api/notes`).then(response => response.json()) as Note[];
  mode = 'delayed';
  await send(page, '追加 AI 整理结果');
  await expect.poll(() => Boolean(release)).toBe(true);
  let resumeSave!: () => void;
  const gate = new Promise<void>(resolve => { resumeSave = resolve; });
  let saving = false;
  await page.route(`**/api/notes/${source.id}`, async route => {
    if (route.request().method() === 'PATCH') { saving = true; await gate; }
    await route.continue();
  });
  try {
    await editor.fill('用户正在输入且尚未保存的新草稿。');
    await expect.poll(() => saving).toBe(true);
    release?.();
    await expect(messages(page).getByText('已追加到笔记', { exact: true })).toBeVisible();
    await expect(editor).toHaveText('用户正在输入且尚未保存的新草稿。');
    await expect(page.getByRole('alert')).toContainText('请先另存为新笔记');
    resumeSave();
    await expect(page.getByText('保存失败', { exact: true })).toBeVisible();
    const saved = await page.request.get(`${baseURL}/api/notes/${source.id}`).then(response => response.json()) as Note;
    expect(saved.document).toEqual(textToDocument('服务器原文。\n京都旅行建议先确定日期，再安排博物馆与河边散步。'));
    await expect(editor).toHaveText('用户正在输入且尚未保存的新草稿。');
    await page.screenshot({ path: test.info().outputPath('note-append-preserves-manual-draft.png'), fullPage: true });
  } finally { resumeSave(); release?.(); }
});

test('a background conversation append updates its visible note without reopening that conversation', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '会议记录 讨论、结论与下一步行动' }).click();
  const editor = page.getByRole('textbox', { name: '笔记正文' });
  await editor.fill('后台追加前的原文。');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  mode = 'delayed';
  await send(page, '切换对话后继续完成追加');
  await expect.poll(() => Boolean(release)).toBe(true);
  await page.getByRole('button', { name: '新对话', exact: true }).click();
  await expect(messages(page)).not.toContainText('切换对话后继续完成追加');
  release?.();
  await expect(editor).toContainText('京都旅行建议先确定日期');
  await expect(editor).toContainText('后台追加前的原文。');
  await expect(messages(page)).not.toContainText('切换对话后继续完成追加');
  expect(new URL(page.url()).hash).toBe('');
  expect(calls).toBe(1);
});

test('a late successful manual-save response cannot leave the editor behind the appended note', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '会议记录 讨论、结论与下一步行动' }).click();
  const editor = page.getByRole('textbox', { name: '笔记正文' });
  await editor.fill('原始记录。');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  const [source] = await page.request.get(`${baseURL}/api/notes`).then(response => response.json()) as Note[];
  mode = 'delayed';
  await send(page, '补充 AI 结果');
  await expect.poll(() => Boolean(release)).toBe(true);
  let resumeResponse!: () => void;
  const gate = new Promise<void>(resolve => { resumeResponse = resolve; });
  let committed = false;
  await page.route(`**/api/notes/${source.id}`, async route => {
    if (route.request().method() !== 'PATCH') { await route.continue(); return; }
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    committed = true;
    await gate;
    await route.fulfill({ response });
  });
  try {
    await editor.fill('已保存但响应尚未到达的用户新原文。');
    await expect.poll(() => committed).toBe(true);
    release?.();
    await expect(messages(page).getByText('已追加到笔记', { exact: true })).toBeVisible();
    resumeResponse();
    await expect(editor).toContainText('已保存但响应尚未到达的用户新原文。');
    await expect(editor).toContainText('京都旅行建议先确定日期');
    await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  } finally { resumeResponse(); release?.(); }
});

test('switching the editor keeps the bound write target and offers an explicit new conversation', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '会议记录 讨论、结论与下一步行动' }).click();
  await send(page, '追加到原会议笔记');
  await expect(messages(page).getByText('已追加到笔记', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '新建笔记', exact: true }).click();
  await expect(page.getByRole('button', { name: '为当前笔记新建对话', exact: true })).toBeVisible();
  await send(page, '继续追加到这段对话的原笔记');
  await expect(messages(page).getByText('已追加到笔记', { exact: true })).toHaveCount(2);
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toHaveText('');
  await page.getByRole('button', { name: '为当前笔记新建对话', exact: true }).click();
  await expect(page.getByText('参考笔记：未命名笔记', { exact: true })).toBeVisible();
  await send(page, '现在追加到当前空白笔记');
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('京都旅行建议先确定日期');
  expect((await page.request.get(`${baseURL}/api/conversations`).then(response => response.json())).items).toHaveLength(2);
});

test('proposal history survives switching notes, rejection, application, reload and stale revisions', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '会议记录 讨论、结论与下一步行动' }).click();
  await page.getByRole('textbox', { name: '笔记正文' }).fill('周五发布，发布前补齐回归用例。');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  mode = 'proposal';
  await send(page, '整理会议结论');
  await expect(page.getByText('待你确认', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '保存为新笔记', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '新建笔记', exact: true }).click();
  await expect(page.getByText('参考笔记：新的会议记录', { exact: true })).toBeVisible();
  await expect(messages(page)).toContainText('整理会议结论');
  await expect(page.getByRole('button', { name: '确认应用', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: '打开参考笔记', exact: true }).click();
  await page.getByRole('button', { name: '拒绝', exact: true }).click();
  await expect(messages(page)).toContainText('已拒绝');
  await page.reload();
  await expect(messages(page)).toContainText('已拒绝');
  await page.getByRole('button', { name: /^新的会议记录/ }).click();
  await send(page, '再生成一版建议');
  await page.getByRole('button', { name: '确认应用', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '笔记标题' })).toHaveValue('会议结论与行动项');
  await expect(messages(page)).toContainText('已应用');
  await send(page, '再检查一遍');
  await expect(page.getByText('待你确认', { exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: '笔记正文' }).fill('用户新增的不可覆盖内容');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await expect(page.getByText('笔记已有新版本，此建议不能直接应用。', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '确认应用', exact: true })).toBeDisabled();
  await page.reload();
  await page.getByRole('button', { name: /^会议结论与行动项/ }).click();
  await expect(messages(page)).toContainText('已应用');
  await expect(messages(page)).toContainText('已拒绝');
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('用户新增的不可覆盖内容');
});

test('failed model calls retain the user message and retry the same turn without duplicating it', async ({ page }) => {
  await register(page); mode = 'disabled';
  await send(page, '失败后也要保留这条请求');
  await expect(messages(page)).toContainText('失败后也要保留这条请求');
  await expect(page.getByRole('button', { name: '重试回复', exact: true })).toBeVisible();
  await page.reload();
  await expect(messages(page)).toContainText('失败后也要保留这条请求');
  await expect(page.getByRole('button', { name: '重试回复', exact: true })).toBeVisible();
  mode = 'chat';
  await page.getByRole('button', { name: '重试回复', exact: true }).click();
  await expect(messages(page)).toContainText('京都旅行建议先确定日期');
  await expect(messages(page).getByText('失败后也要保留这条请求', { exact: true })).toHaveCount(1);
  expect(calls).toBe(2);
});

test('refresh while generating recovers the recorded turn rather than starting another run', async ({ page }) => {
  await register(page); mode = 'delayed';
  await send(page, '刷新也不会丢掉的消息');
  await expect.poll(() => Boolean(release)).toBe(true);
  await page.reload();
  await expect(messages(page)).toContainText('刷新也不会丢掉的消息');
  release?.();
  await expect(messages(page)).toContainText('京都旅行建议先确定日期');
  expect(calls).toBe(1);
});

test('reconciles a committed send whose response never reaches the browser', async ({ page }) => {
  await register(page);
  let posts = 0;
  await page.route(`${baseURL}/api/conversations?view=recent`, async route => {
    if (route.request().method() !== 'POST') return route.continue();
    posts++;
    const saved = await route.fetch({ maxRetries: 0 });
    expect(saved.status()).toBe(200);
    expect(saved.headers()['content-type']).toContain('text/event-stream');
    // Confirm the upstream turn committed, then drop only its body. Headers still prove
    // acceptance, so the client must replay via GET without resubmitting this POST.
    expect(await saved.text()).toContain('"kind":"turn_end","status":"completed"');
    await route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: '' });
  });
  await send(page, '响应丢失但服务端已完成的消息');
  await expect(messages(page)).toContainText('京都旅行建议先确定日期');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '重试发送', exact: true })).toHaveCount(0);
  expect(posts).toBe(1);
  expect(calls).toBe(1);
});

test('switching away from a running turn does not leave another conversation unable to send', async ({ page }) => {
  await register(page);
  await send(page, '已经完成的第一段对话');
  await expect(messages(page)).toContainText('京都旅行建议先确定日期');
  await page.getByRole('button', { name: '新对话', exact: true }).click();
  mode = 'delayed';
  const secondTurn = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/conversations' && (response.request().postData() ?? '').includes('仍在生成的第二段对话'));
  await send(page, '仍在生成的第二段对话');
  const secondResponse = await secondTurn;
  await expect.poll(() => Boolean(release)).toBe(true);
  await page.getByRole('button', { name: '历史对话', exact: true }).click();
  await page.getByRole('button', { name: /已经完成的第一段对话/ }).and(page.locator('.conversation-item')).click();
  await expect(messages(page)).toContainText('已经完成的第一段对话');
  release?.();
  await secondResponse.finished();
  mode = 'chat';
  await page.getByRole('textbox', { name: '发送给 AI 助手' }).fill('回来继续第一段对话');
  await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(messages(page).getByText('京都旅行建议先确定日期', { exact: false })).toHaveCount(2);
  expect(calls).toBe(3);
});

test('a send committed after reopening the same conversation appears without manual refresh', async ({ page }) => {
  await register(page);
  await send(page, '用于重新打开的会话');
  await expect(messages(page)).toContainText('京都旅行建议先确定日期');
  const id = new URL(page.url()).hash.slice('#conversation='.length);
  let releasePost!: () => void;
  let receivedPost!: () => void;
  const postGate = new Promise<void>(resolve => { releasePost = resolve; });
  const postStarted = new Promise<void>(resolve => { receivedPost = resolve; });
  await page.route(`${baseURL}/api/conversations/${id}/messages?view=recent`, async route => {
    receivedPost();
    await postGate;
    await route.continue();
  });
  try {
    await send(page, '重新打开之后才提交的消息');
    await postStarted;
    await page.getByRole('button', { name: '历史对话', exact: true }).click();
    await page.getByRole('button', { name: /用于重新打开的会话/ }).and(page.locator('.conversation-item')).click();
    await expect(messages(page)).toContainText('用于重新打开的会话');
    await expect(messages(page)).not.toContainText('重新打开之后才提交的消息');
  } finally { releasePost(); }
  await expect(messages(page)).toContainText('重新打开之后才提交的消息');
  await expect(messages(page).getByText('京都旅行建议先确定日期', { exact: false })).toHaveCount(2);
  expect(calls).toBe(2);
});

test('double Enter while saving a reference note creates only one conversation and turn', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '会议记录 讨论、结论与下一步行动' }).click();
  let resumeSave: (() => void) | undefined;
  const saveGate = new Promise<void>((resolve) => { resumeSave = resolve; });
  let saving = false;
  await page.route('**/api/notes/*', async (route) => {
    if (route.request().method() === 'PATCH') { saving = true; await saveGate; }
    await route.continue();
  });
  try {
    await page.getByRole('textbox', { name: '笔记正文' }).fill('发送前仍在保存的会议结论');
    await expect.poll(() => saving).toBe(true);
    const composer = page.getByRole('textbox', { name: '发送给 AI 助手' });
    await composer.fill('只发送一次这条请求');
    await composer.press('Enter');
    await composer.press('Enter');
    const response = page.waitForResponse((response) => response.url().endsWith('/api/conversations?view=recent') && response.request().method() === 'POST');
    resumeSave?.();
    await response;
    await page.waitForLoadState('networkidle');
    const list = await page.request.get(`${baseURL}/api/conversations`).then((response) => response.json());
    expect(list.items).toHaveLength(1);
    await expect(messages(page)).toContainText('京都旅行建议先确定日期');
    expect(calls).toBe(1);
  } finally { resumeSave?.(); }
});

test('a failed history read blocks sending until the original conversation is restored', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '会议记录 讨论、结论与下一步行动' }).click();
  await expect(page.getByText('参考笔记：新的会议记录', { exact: true })).toBeVisible();
  await send(page, '已有参考笔记的对话');
  await expect(messages(page)).toContainText('京都旅行建议先确定日期');
  const hash = new URL(page.url()).hash;
  const id = hash.slice('#conversation='.length);
  await page.route(`**/api/conversations/${id}?view=recent`, (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '历史暂时无法读取，请重试' }) }));
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('历史暂时无法读取');
  await page.getByRole('textbox', { name: '发送给 AI 助手' }).fill('继续原来的上下文');
  await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeDisabled();
  await page.unroute(`**/api/conversations/${id}?view=recent`);
  await page.getByRole('button', { name: '刷新对话', exact: true }).click();
  await expect(messages(page)).toContainText('已有参考笔记的对话');
  await expect(page.getByText('参考笔记：新的会议记录', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(messages(page)).toContainText('继续原来的上下文');
  await expect(messages(page).getByText('京都旅行建议先确定日期', { exact: false })).toHaveCount(2);
  expect(new URL(page.url()).hash).toBe(hash);
  expect((await page.request.get(`${baseURL}/api/conversations`).then((response) => response.json())).items).toHaveLength(1);
});

test('a history list failure does not prevent restoring the selected conversation', async ({ page }) => {
  await register(page);
  await page.getByRole('button', { name: '会议记录 讨论、结论与下一步行动' }).click();
  await expect(page.getByText('参考笔记：新的会议记录', { exact: true })).toBeVisible();
  await send(page, '历史列表失败时仍恢复这段对话');
  await expect(messages(page)).toContainText('京都旅行建议先确定日期');
  const hash = new URL(page.url()).hash;
  await page.route('**/api/conversations', (route) => route.request().method() === 'GET' ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '列表暂时不可用' }) }) : route.continue());
  await page.reload();
  await expect(messages(page)).toContainText('历史列表失败时仍恢复这段对话');
  await expect(page.getByText('参考笔记：新的会议记录', { exact: true })).toBeVisible();
  expect(new URL(page.url()).hash).toBe(hash);
});

test('keeps the chat composer visible while reviewing a long note proposal on a laptop viewport', async ({ page }) => {
  await page.setViewportSize({ width: 1353, height: 854 });
  await register(page);
  await page.getByRole('button', { name: '会议记录 讨论、结论与下一步行动' }).click();
  await page.getByRole('textbox', { name: '笔记正文' }).fill('原始会议记录。');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  const [source] = await page.request.get(`${baseURL}/api/notes`).then(response => response.json()) as Note[];
  const longDocument = { type: 'doc', content: Array.from({ length: 40 }, (_, index) => ({ type: 'paragraph', content: [{ type: 'text', text: `第 ${index + 1} 段较长的会议记录，用于让正文超过一屏并验证对话区不会把输入框挤出视口。` }] })) };
  const updated = await page.request.patch(`${baseURL}/api/notes/${source.id}`, { data: { baseRevision: source.revision, title: source.title, document: longDocument } });
  expect(updated.ok()).toBe(true);
  await page.reload();
  await page.getByRole('button', { name: /^新的会议记录/ }).click();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('第 40 段较长的会议记录');
  mode = 'proposal';
  await send(page, '整理会议结论');
  await expect(page.getByText('待你确认', { exact: true })).toBeVisible();
  const composer = page.getByRole('textbox', { name: '发送给 AI 助手' });
  await expect(composer).toBeVisible();
  const box = await composer.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(854);
  const panel = await page.locator('.assistant-panel').boundingBox();
  expect(panel).not.toBeNull();
  expect(panel!.y + panel!.height).toBeLessThanOrEqual(854);
  await page.screenshot({ path: test.info().outputPath('conversation-composer-visible.png') });
});


test.describe('assistant chat voice input', () => {
  test.use({ permissions: ['microphone'] });
  test('dictates into the chat compose box for review without sending, then sends normally', async ({ page }) => {
    await page.addInitScript(syntheticMicrophone);
    await register(page);
    await page.getByRole('button', { name: '新对话', exact: true }).click();
    const compose = page.getByRole('textbox', { name: '发送给 AI 助手' });
    await compose.fill('已有草稿');
    const assistantPanel = page.getByRole('complementary', { name: 'AI 助手' });
    const voiceInput = assistantPanel.getByRole('button', { name: '语音输入', exact: true });
    await expect(voiceInput).toBeVisible();
    await voiceInput.click();
    await expect(assistantPanel.getByRole('button', { name: /^结束语音输入 0:0[1-9]/ })).toBeVisible();
    await assistantPanel.getByRole('button', { name: /^结束语音输入/ }).click();
    await expect(compose).toHaveValue('已有草稿自动转写结果');
    await expect(messages(page)).not.toContainText('自动转写结果');
    await page.screenshot({ path: test.info().outputPath('chat-voice-input-draft.png') });
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(messages(page)).toContainText('已有草稿自动转写结果');
    await expect.poll(() => calls).toBe(1);
  });
});

test('composer uses a unified card with voice and send controls in one toolbar', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await register(page);
  await page.getByRole('button', { name: '会议记录 讨论、结论与下一步行动' }).click();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toBeVisible();
  await send(page, '检查聊天输入框布局');
  await expect(messages(page)).toContainText('京都旅行建议先确定日期');
  const rects = await page.evaluate(() => {
    const panel = document.querySelector('.assistant-panel')!;
    const box = document.querySelector('.assistant-compose')!;
    const card = box.querySelector('.composer-card')!;
    const toolbar = card.querySelector('.composer-toolbar')!;
    const voice = toolbar.querySelector('.chat-voice-button')!;
    const sendButton = toolbar.querySelector('.send-button')!;
    const textarea = card.querySelector('textarea')!;
    const options = box.querySelector('.composer-options')!;
    const r = (el: Element) => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height }; };
    return { panel: r(panel), box: r(box), card: r(card), toolbar: r(toolbar), voice: r(voice), send: r(sendButton), textarea: r(textarea), options: r(options), toolbarScroll: toolbar.scrollWidth, toolbarClient: toolbar.clientWidth };
  });
  console.log('COMPOSER_RECTS', JSON.stringify(rects));
  expect(rects.panel.width).toBeGreaterThanOrEqual(410);
  expect(rects.card.left).toBeGreaterThanOrEqual(rects.box.left);
  expect(rects.card.right).toBeLessThanOrEqual(rects.box.right);
  expect(rects.textarea.top).toBeGreaterThanOrEqual(rects.card.top);
  expect(rects.textarea.right).toBeLessThanOrEqual(rects.card.right);
  expect(rects.toolbar.top).toBeGreaterThanOrEqual(rects.textarea.bottom - 1);
  expect(rects.toolbar.bottom).toBeLessThanOrEqual(rects.card.bottom + 1);
  expect(rects.voice.left).toBeGreaterThanOrEqual(rects.toolbar.left);
  expect(rects.voice.right).toBeLessThan(rects.send.left);
  expect(rects.send.right).toBeLessThanOrEqual(rects.toolbar.right);
  expect(rects.toolbarScroll).toBeLessThanOrEqual(rects.toolbarClient + 1);
  expect(rects.options.bottom).toBeLessThanOrEqual(rects.card.top + 1);
  await page.screenshot({ path: test.info().outputPath('composer-redesign.png') });
});

test('phone width keeps conversation, history and composer within the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await register(page);
  await send(page, '在手机上查看会话');
  await expect(messages(page)).toContainText('京都旅行建议先确定日期');
  await page.screenshot({ path: test.info().outputPath('conversation-phone.png'), fullPage: true });
  await page.getByRole('button', { name: '历史对话', exact: true }).click();
  await expect(page.getByRole('button', { name: /在手机上查看会话/ }).and(page.locator('.conversation-item'))).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('conversation-phone-history.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('agent floats above the note workspace and conversations live in the sidebar alongside notes', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await register(page);
  await page.getByRole('button', { name: '会议记录 讨论、结论与下一步行动' }).click();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toBeVisible();
  await send(page, '把会话放进侧栏管理');
  await expect(messages(page)).toContainText('京都旅行建议先确定日期');
  const geometry = await page.evaluate(() => {
    const panel = document.querySelector('.assistant-panel')!;
    const style = getComputedStyle(panel);
    const panelRect = panel.getBoundingClientRect();
    const meta = document.querySelector('.document-meta-actions')!.getBoundingClientRect();
    const workspace = document.querySelector('.workspace')!;
    return {
      position: style.position,
      borderRadius: style.borderRadius,
      boxShadow: style.boxShadow,
      panelLeft: panelRect.left,
      metaRight: meta.right,
      gridColumns: getComputedStyle(workspace).gridTemplateColumns.split(' ').filter(Boolean),
    };
  });
  expect(geometry.position).toBe('fixed');
  expect(geometry.borderRadius).not.toBe('0px');
  expect(geometry.boxShadow).not.toBe('none');
  expect(geometry.gridColumns).toHaveLength(2);
  expect(geometry.metaRight).toBeLessThanOrEqual(geometry.panelLeft - 4);

  const sidebar = page.getByRole('complementary', { name: '笔记导航' });
  await expect(sidebar.getByRole('tab', { name: 'AI 对话' })).toBeVisible();
  await page.getByRole('tab', { name: 'AI 对话' }).click();
  await expect(page.getByRole('tab', { name: 'AI 对话' })).toHaveAttribute('aria-selected', 'true');
  const history = sidebar.getByRole('region', { name: '历史会话列表' });
  await expect(history).toBeVisible();
  const item = history.locator('.conversation-item').filter({ hasText: '把会话放进侧栏管理' });
  await expect(item).toBeVisible();
  await expect(page.locator('.note-list')).toHaveCount(0);

  await page.getByRole('tab', { name: '笔记' }).click();
  await expect(page.locator('.note-list')).toBeVisible();
  await page.getByRole('button', { name: '历史对话', exact: true }).click();
  await expect(history).toBeVisible();
  await sidebar.getByRole('button', { name: '新建对话', exact: true }).click();
  await expect(messages(page)).not.toContainText('把会话放进侧栏管理');
  await item.click();
  await expect(messages(page)).toContainText('把会话放进侧栏管理');
  await expect(page.locator('.assistant-panel')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('floating-agent-sidebar.png') });
});
