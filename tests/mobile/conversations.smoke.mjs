import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const platform = process.env.AI_NOTES_NATIVE_PLATFORM ?? 'android';
assert(['android', 'ios'].includes(platform));
const sdk = process.env.ANDROID_HOME ?? '/private/tmp/ai-notes-android.6mwyJS/sdk';
const tools = process.env.AI_NOTES_NATIVE_TOOLS ?? '/private/tmp/ai-notes-native.rNUZOk';
const device = platform === 'android' ? (process.env.AI_NOTES_ANDROID_SERIAL ?? 'emulator-5556') : (process.env.AI_NOTES_IOS_DEVICE ?? '768045C8-9CF8-408B-AF95-5749620BDDE6');
const output = resolve(`test-results/native-conversations-${platform}`);
const exec = promisify(execFile);
const commandOptions = { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 };
const cli = join(sdk, 'cmdline-tools/latest/bin/android');
const adb = join(sdk, 'platform-tools/adb');
let stage = 'initialize native driver';
let child;
let sequence = 0;
const pending = new Map();
async function adbRun(...args) { return (await exec(adb, ['-s', device, ...args], commandOptions)).stdout; }
async function android(...args) { return (await exec(cli, ['--no-metrics', `--sdk=${sdk}`, ...args], commandOptions)).stdout; }
function rpc(method, params) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Native driver RPC timeout')); }, 180_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
async function tool(name, args) {
  const result = await rpc('tools/call', { name, arguments: args });
  assert(!result.isError, 'Native driver rejected command');
  return result.content?.filter((item) => item.type === 'text').map((item) => item.text).join('\n') ?? '';
}
async function iosRun(commands) { return tool('run', { device_id: device, yaml: `appId: host.exp.Exponent\n---\n${commands}` }); }
async function init() {
  await mkdir(output, { recursive: true });
  if (platform === 'android') return;
  child = spawn(join(tools, 'tools/maestro/maestro/bin/maestro'), ['mcp', '--no-viewer'], { env: { PATH: process.env.PATH, HOME: process.env.HOME, JAVA_HOME: join(tools, 'tools/java/jdk-17.0.21.1+2-jre/Contents/Home'), JAVA_OPTS: `-Duser.home=${tools}/maestro-home -Djava.io.tmpdir=${tools}/maestro-tmp`, XDG_STATE_HOME: join(tools, 'maestro-state'), MAESTRO_CLI_NO_ANALYTICS: '1', MAESTRO_DISABLE_UPDATE_CHECK: 'true', MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED: 'true', MAESTRO_API_URL: 'http://127.0.0.1:9', OS_ACTIVITY_MODE: 'disable', USE_XCODE_TEST_RUNNER: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  createInterface({ input: child.stdout }).on('line', (line) => {
    let value; try { value = JSON.parse(line); } catch { return; }
    const request = pending.get(value.id);
    if (!request) return;
    clearTimeout(request.timer); pending.delete(value.id);
    if (value.error) request.reject(new Error('Native driver RPC failed')); else request.resolve(value.result);
  });
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'native-conversation-acceptance', version: '1.0.0' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
  stage = 'discover the retained iOS simulator';
  assert((await tool('list_devices', {})).includes(device), 'Retained iOS simulator must be listed');
  stage = 'inspect retained iOS app through XCTest';
}
async function screen() {
  if (platform === 'android') {
    const windows = JSON.parse(await android('layout', `--device=${device}`, '--flat'));
    return { windows, raw: JSON.stringify(windows), nodes: windows.filter((item) => item.type === 'APPLICATION').flatMap((item) => item.content ?? []).map((item) => ({ label: item.text ?? item['content-desc'], a11y: item['content-desc'], value: item.text, bounds: item.bounds })), keyboard: windows.some((item) => item.type === 'INPUT_METHOD') };
  }
  let raw = await tool('inspect_screen', { device_id: device });
  if (raw.includes('保存密码') && raw.includes('以后')) {
    await iosRun('- tapOn:\n    text: "以后"');
    raw = await tool('inspect_screen', { device_id: device });
  }
  const flatten = (nodes) => nodes.flatMap((node) => [node, ...flatten(node.c ?? [])]);
  return { raw, nodes: flatten(JSON.parse(raw).elements).map((item) => ({ label: item.a11y, a11y: item.a11y, value: item.val, hint: item.hint, bounds: item.b })) };
}
async function tap(label) {
  stage = `tap ${label}`;
  const current = await screen();
  const node = current.nodes.find((item) => item.a11y === label && item.bounds) ?? current.nodes.find((item) => item.label === label && item.bounds);
  assert(node, `Native action not found: ${label}`);
  const [x1, y1, x2, y2] = node.bounds.match(/-?\d+/g).map(Number);
  const x = Math.round(x1 + Math.min(12, (x2 - x1) / 4));
  const y = Math.round((y1 + y2) / 2);
  if (platform === 'android') await adbRun('shell', 'input', 'tap', `${x}`, `${y}`);
  else await iosRun(`- tapOn:\n    point: "${x},${y}"`);
}
async function tapLast(label) {
  stage = `tap visible ${label}`;
  const nodes = (await screen()).nodes.filter((item) => (item.label === label || item.a11y === label || item.a11y?.startsWith(`${label},`) || item.a11y?.startsWith(`${label} `)) && item.bounds);
  assert(nodes.length, `Native action not found: ${label}`);
  const [x1, y1, x2, y2] = nodes.at(-1).bounds.match(/-?\d+/g).map(Number);
  if (platform === 'android') await adbRun('shell', 'input', 'tap', `${Math.round((x1 + x2) / 2)}`, `${Math.round((y1 + y2) / 2)}`);
  else await iosRun(`- tapOn:\n    point: "${Math.round((x1 + x2) / 2)},${Math.round((y1 + y2) / 2)}"`);
}
async function wait(text) {
  stage = `wait for ${text}`;
  const until = Date.now() + 45_000;
  do { if ((await screen()).raw.includes(text)) return; } while (Date.now() < until);
  throw new Error(`Native screen did not show ${text}`);
}
async function hideKeyboard() {
  if (platform === 'android') { if ((await screen()).keyboard) await adbRun('shell', 'input', 'keyevent', '4'); }
  else await iosRun('- tapOn:\n    point: "5,120"');
}
async function fill(label, value, secret = false, keepKeyboard = false) {
  stage = `fill ${label}`;
  if (platform === 'android') {
    if (secret) { await android('input', `--device=${device}`, 'tap', '--wait=15000', `desc=/^${label}$/`); await adbRun('shell', 'input', 'text', value); }
    else await android('input', `--device=${device}`, 'text', '--wait=15000', value, `desc=/^${label}$/`);
  } else {
    const fields = (await screen()).nodes.filter((item) => item.a11y === label || item.a11y?.startsWith(`${label} `));
    const field = fields.find((item) => item.hint) ?? fields.find((item) => item.value) ?? fields.at(-1);
    assert(field, `Native field not found: ${label}`);
    const [x1, y1, x2, y2] = field.bounds.match(/-?\d+/g).map(Number);
    if (field.value === value) { if (!keepKeyboard) await hideKeyboard(); return; }
    await iosRun(`- tapOn:\n    point: "${Math.max(x1 + 4, x2 - 12)},${Math.round((y1 + y2) / 2)}"`);
    if (field.value) await iosRun(`- eraseText: ${field.value.length}`);
    const response = await fetch('http://127.0.0.1:22087/inputText', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: value, appIds: ['host.exp.Exponent'] }), signal: AbortSignal.timeout(30_000) });
    assert(response.ok, 'Native input failed');
  }
  if (!keepKeyboard) await hideKeyboard();
}
async function capture(name) {
  if (platform === 'android') {
    const result = await exec(adb, ['-s', device, 'exec-out', 'screencap', '-p'], { ...commandOptions, encoding: 'buffer' });
    await writeFile(join(output, `${name}.png`), result.stdout);
  } else await exec('xcrun', ['simctl', 'io', device, 'screenshot', join(output, `${name}.png`)], commandOptions);
}
async function switchService(port) {
  let current = await screen();
  if (current.raw.includes('Go home') && current.raw.includes('Close')) { await tap('Close'); current = await screen(); }
  if (current.nodes.some((item) => item.label === '返回笔记' || item.a11y === '返回笔记')) { await tap('返回笔记'); current = await screen(); }
  if (current.raw.includes('返回笔记列表')) {
    await tap('返回笔记列表'); current = await screen();
    if (current.raw.includes('离开未保存的草稿')) { await tap('继续编辑'); throw new Error('An existing unsaved draft was preserved; stop instead of discarding it'); }
  }
  if (current.raw.includes('退出账号')) { await tap('退出账号'); await wait('更换服务地址'); current = await screen(); }
  if (current.raw.includes('更换服务地址')) await tap('更换服务地址');
  await wait('连接我的服务');
  await fill('服务地址', `http://${platform === 'android' ? '10.0.2.2' : '127.0.0.1'}:${port}`);
  await tap('连接我的服务'); await wait('第一次使用，创建账号');
}
async function register(port) {
  await switchService(port);
  const account = { email: `native-chat-${platform}-${randomUUID()}@example.test`, password: randomUUID(), port };
  await tap('第一次使用，创建账号');
  await fill('名字', `Native ${platform} conversations`); await fill('邮箱', account.email); await fill('密码（至少10位）', account.password, true); await tap('注册并登录');
  await waitWorkspace();
  const response = await fetch(`http://127.0.0.1:${port}/api/auth/sign-in/email`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` }, body: JSON.stringify({ email: account.email, password: account.password }) });
  assert(response.ok, 'Same-account API verification login failed');
  account.cookie = response.headers.getSetCookie().map((item) => item.split(';')[0]).join('; ');
  return account;
}
async function waitWorkspace() {
  const current = await screen();
  if (current.raw.includes('保存密码')) await tap('以后');
  await wait('新建笔记');
}
async function api(account, path) {
  const response = await fetch(`http://127.0.0.1:${account.port}${path}`, { headers: { Cookie: account.cookie } });
  assert(response.ok, `Verification read failed: ${path}`); return response.json();
}
async function list(account) { return (await api(account, '/api/conversations')).items; }
async function assertComposerInsets(keyboard = false) {
  if (platform !== 'android') return;
  const current = await screen();
  const button = current.nodes.find((item) => item.a11y === '发送消息');
  assert(button, 'Assistant send action exists');
  const bounds = (value) => value.match(/-?\d+/g).map(Number);
  const navigation = current.windows.find((item) => item['window-title'] === 'Navigation bar');
  assert(navigation, 'Native navigation area is visible');
  assert(bounds(button.bounds)[3] <= bounds(navigation.bounds)[1], 'Send button must remain entirely above the native system navigation bar');
  if (keyboard) {
    const input = current.windows.find((item) => item.type === 'INPUT_METHOD');
    assert(input, 'Native keyboard is expanded');
    assert(bounds(button.bounds)[3] <= bounds(input.bounds)[1], 'Send button must remain visible above the expanded keyboard');
    console.log(`PASS Android send bounds ${button.bounds}, navigation ${navigation.bounds}, expanded keyboard ${input.bounds}`);
  }
}
async function send(text) {
  await assertComposerInsets();
  await fill('给 AI 助手的消息', text, false, true);
  if (platform === 'android') await android('input', `--device=${device}`, 'tap', '--wait=15000', 'desc=/^给 AI 助手的消息$/');
  await assertComposerInsets(true); await capture('keyboard-send-visible');
  await tapLast('发送消息'); await hideKeyboard();
}
async function reopen(title) { await tap('会话历史'); await wait(title); await tapLast(title); await wait('刷新当前对话'); }
async function createReference(title) {
  await tap('新建笔记'); await wait('笔记标题'); await fill('笔记标题', title); await fill('笔记正文', 'Original reference remains unchanged.'); await tap('保存到云笔记'); await wait('已保存到你的云服务');
}
async function login(account) {
  if ((await screen()).raw.includes('已有账号，去登录')) await tap('已有账号，去登录');
  await fill('邮箱', account.email); await fill('密码（至少10位）', account.password, true); await tap('登录'); await waitWorkspace();
}

try {
  await init();
  const real = await register(4317);
  const reference = `Native ${platform} reference`;
  await createReference(reference);
  await fill('笔记正文', 'Updated reference kept through assistant entry.'); await tap('AI 助手'); await wait('先保存笔记再对话？'); await tap('继续编辑'); await wait('Updated reference kept through assistant entry.');
  await tap('AI 助手'); await tap('保存并打开助手'); await wait('参考笔记');
  await tap('新对话'); assert.equal((await list(real)).length, 0, 'New button must not create an empty session');
  const first = `Native ${platform} durable ${randomUUID().slice(0, 6)}`;
  await send(first); await wait('重试这次回复');
  let rows = await list(real); assert.equal(rows.length, 1);
  const id = rows[0].id;
  const failed = await api(real, `/api/conversations/${id}`);
  assert.equal(failed.messages.length, 2); assert.equal(failed.messages[1].status, 'failed'); assert(failed.conversation.noteId);
  await tap('重试这次回复'); await wait('重试这次回复');
  const retried = await api(real, `/api/conversations/${id}`);
  assert.equal(retried.messages.length, 2); assert.equal(retried.messages[1].requestId, failed.messages[1].requestId);
  await send('Keep the prior conversation context'); await wait('重试这次回复');
  assert.equal((await api(real, `/api/conversations/${id}`)).messages.length, 4);
  await capture('real-disabled-retry'); await tap('新对话'); await reopen(first); await wait('Keep the prior conversation context');
  await tap('返回笔记'); await tap('返回笔记列表'); await tap('AI 助手'); await wait('参考笔记');
  await tap('新对话'); await wait('未关联笔记');
  await capture('real-independent-new');
  await tap('返回笔记'); await tap('退出账号'); await wait('更换服务地址'); await login(real); await tap('AI 助手'); await reopen(first); await wait('Keep the prior conversation context');
  console.log(`PASS ${platform} real API: entry draft guard, no empty session, disabled persistence, original-turn retry, continuation, fixed reference, independent start, history and cross-login restore`);

  const fake = await register(4324);
  await createReference(`Offline ${platform} reference`); await tap('AI 助手');
  const success = `Offline ${platform} travel ${randomUUID().slice(0, 6)}`;
  await send(success); await wait('Offline native reply');
  rows = await list(fake); assert.equal(rows.length, 1);
  const successId = rows[0].id;
  await send('Add a rainy day plan'); await wait('Add a rainy day plan');
  const until = Date.now() + 30_000;
  let savedDetail;
  do { savedDetail = await api(fake, `/api/conversations/${successId}`); if (savedDetail.messages.length === 4 && savedDetail.messages[3].status === 'completed') break; } while (Date.now() < until);
  assert.equal(savedDetail.messages.length, 4); assert.equal(savedDetail.messages[3].status, 'completed');
  await wait('回答另存为笔记'); await tap('新对话'); await reopen(success); await wait('Add a rainy day plan');
  const before = (await api(fake, '/api/notes')).length;
  await tapLast('回答另存为笔记'); await wait('打开已存笔记'); await capture('offline-answer-saved');
  savedDetail = await api(fake, `/api/conversations/${successId}`);
  const savedAnswer = savedDetail.messages.find((item) => item.savedNote);
  assert(savedAnswer); const savedId = savedAnswer.savedNote.id;
  assert.equal((await api(fake, '/api/notes')).length, before + 1);
  await tapLast('打开已存笔记'); await wait('笔记正文'); await wait('Offline native reply');
  const original = await api(fake, `/api/notes/${savedDetail.conversation.noteId}`);
  assert.match(JSON.stringify(original.document), /Original reference remains unchanged/);
  await capture('offline-saved-note-open');
  await tap('AI 助手'); await tap('新对话'); await reopen(success); await wait('打开已存笔记'); await tapLast('打开已存笔记'); await wait('笔记正文');
  savedDetail = await api(fake, `/api/conversations/${successId}`);
  assert.equal(savedDetail.messages.find((item) => item.savedNote)?.savedNote.id, savedId);
  assert.equal((await api(fake, '/api/notes')).length, before + 1);
  console.log(`PASS ${platform} explicit OFFLINE fakeModel: success, second turn, history reopen, save answer, open saved note, reopen preserves same note, original reference unchanged`);
  await switchService(4317); await login(real); await tap('AI 助手'); await reopen(first); await capture('real-final-history');
  console.log(`Preserved real API acceptance account: ${real.email}; original accounts and notes were not removed; final native session uses 4317`);
} catch (error) {
  await capture('failure').catch(() => {});
  const reason = error instanceof Error && !('cmd' in error) ? error.message : 'Native command failed; arguments omitted';
  console.error(`Native ${platform} conversation acceptance failed during ${stage}: ${reason}; credentials omitted; inspect screenshot in ${output}`);
  process.exitCode = 1;
} finally {
  if (child) { child.stdin.end(); child.kill('SIGTERM'); }
  for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error('Native runner closed')); }
  pending.clear();
}
