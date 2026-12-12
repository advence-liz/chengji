import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';

const root = process.env.AI_NOTES_NATIVE_TOOLS;
assert(root, 'Set AI_NOTES_NATIVE_TOOLS to the isolated Maestro and Java installation');
const device = process.env.AI_NOTES_IOS_DEVICE ?? '768045C8-9CF8-408B-AF95-5749620BDDE6';
const metro = process.env.AI_NOTES_METRO_PORT ?? '8087';
const output = resolve('test-results/native-ios');
await mkdir(output, { recursive: true });
const child = spawn(join(root, 'tools/maestro/maestro/bin/maestro'), ['mcp', '--no-viewer'], {
  env: {
    PATH: process.env.PATH, HOME: process.env.HOME,
    JAVA_HOME: join(root, 'tools/java/jdk-17.0.21.1+2-jre/Contents/Home'),
    JAVA_OPTS: `-Duser.home=${root}/maestro-home -Djava.io.tmpdir=${root}/maestro-tmp`,
    XDG_STATE_HOME: join(root, 'maestro-state'),
    MAESTRO_CLI_NO_ANALYTICS: '1', MAESTRO_DISABLE_UPDATE_CHECK: 'true',
    MAESTRO_API_URL: 'http://127.0.0.1:9', OS_ACTIVITY_MODE: 'disable',
    USE_XCODE_TEST_RUNNER: '1',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
child.stderr.resume();
let sequence = 0;
let stage = 'connect to the externally running XCTest driver';
let browser;
const pending = new Map();
createInterface({ input: child.stdout }).on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const request = pending.get(message.id);
  if (request) {
    clearTimeout(request.timer); pending.delete(message.id);
    if (message.error) request.reject(new Error('Native driver RPC failed'));
    else request.resolve(message.result);
  }
});
child.on('error', () => {
  for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error('Native driver failed to start')); }
  pending.clear();
});
child.on('exit', (code) => {
  for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error(`Native driver exited ${code}`)); }
  pending.clear();
});
function rpc(method, params) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Native driver timed out')); }, 180_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
async function tool(name, args) {
  const result = await rpc('tools/call', { name, arguments: args });
  if (result.isError) throw new Error('Native driver command failed');
  return result.content?.filter((item) => item.type === 'text').map((item) => item.text).join('\n') ?? '';
}
async function inspect() { return await tool('inspect_screen', { device_id: device }); }
async function run(commands) { return await tool('run', { device_id: device, yaml: `appId: host.exp.Exponent\n---\n${commands}` }); }
async function tap(text) { stage = `tap ${text}`; await run(`- tapOn:\n    text: ${JSON.stringify(text)}`); }
async function wait(text) { stage = `wait for ${text}`; await run(`- extendedWaitUntil:\n    visible: ${JSON.stringify(text)}\n    timeout: 30000`); }
async function waitForWorkspace() {
  await wait('保存密码.*|新建笔记');
  if ((await inspect()).includes('保存密码')) await tap('以后');
  await wait('新建笔记');
}
async function fill(label, value) {
  stage = `fill ${label}`;
  const flatten = (nodes) => nodes.flatMap((node) => [node, ...flatten(node.c ?? [])]);
  const fields = flatten(JSON.parse(await inspect()).elements).filter((node) => node.a11y === label);
  const field = fields.find((node) => node.hint) ?? fields.find((node) => node.val) ?? fields.at(-1);
  assert.ok(field, `Native field not found: ${label}`);
  const [x1, y1, x2, y2] = field.b.match(/-?\d+/g).map(Number);
  await run(`- tapOn:\n    point: "${Math.round((x1 + x2) / 2)},${Math.round((y1 + y2) / 2)}"`);
  if (field.val !== value) {
    if (field.val) await run(`- eraseText: ${field.val.length}`);
    const response = await fetch('http://127.0.0.1:22087/inputText', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: value, appIds: ['host.exp.Exponent'] }),
      signal: AbortSignal.timeout(30_000),
    });
    assert.equal(response.ok, true, 'Native input failed');
  }
  await run('- tapOn:\n    point: "5,120"');
}
function capture(name) {
  execFileSync('xcrun', ['simctl', 'io', device, 'screenshot', join(output, name)], { stdio: 'pipe', timeout: 30_000 });
}
try {
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'local-native-acceptance', version: '1.0.0' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
  let screen = await inspect();
  if (screen.includes('打开')) { await tap('打开'); screen = await inspect(); }
  if (screen.includes('Continue')) { await tap('Continue'); screen = await inspect(); }
  if (screen.includes('Go home') && screen.includes('Close')) { await tap('Close'); screen = await inspect(); }
  if (screen.includes('保存密码')) { await tap('以后'); screen = await inspect(); }
  if (screen.includes('退出账号')) {
    assert.match(screen, /ios-[\w-]+@example\.test/);
    await tap('退出账号');
    screen = await inspect();
    if (screen.includes('放弃草稿并离开')) { await tap('放弃草稿并离开'); screen = await inspect(); }
  }
  if (screen.includes('更换服务地址')) { await tap('更换服务地址'); screen = await inspect(); }
  if (screen.includes('服务地址') && !screen.includes('更换服务地址')) {
    await fill('服务地址', 'http://127.0.0.1:4317');
    await tap('连接我的服务');
  }
  await wait('第一次使用，创建账号');
  await tap('第一次使用，创建账号');
  const email = `ios-${randomUUID()}@example.test`;
  const password = randomUUID();
  await fill('名字', 'Native acceptance');
  await fill('邮箱', email);
  await fill('密码（至少10位）', password);
  await tap('注册并登录');
  await waitForWorkspace();
  await tap('新建笔记');
  await wait('笔记标题');
  const title = `Native iOS ${randomUUID().slice(0, 8)}`;
  await fill('笔记标题', title);
  await fill('笔记正文', 'Original native travel plan');
  await tap('保存到云笔记');
  await wait('已保存到你的云服务');
  capture('ios-saved.png');

  stage = 'Web sign in and native-to-Web persistence';
  browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:4317');
  await page.getByLabel('邮箱').fill(email);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('button', { name: new RegExp(`^${title}`) }).click();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('Original native travel plan');
  const saved = await page.evaluate(async () => {
    const response = await fetch('/api/notes');
    if (!response.ok) throw new Error('Unable to inspect saved note');
    return (await response.json())[0];
  });
  assert.equal(saved.title, title);
  await fill('笔记正文', 'Unsaved native draft');
  await tap('返回笔记列表');
  await wait('离开未保存的草稿？');
  await tap('继续编辑');
  assert.match(await inspect(), /Unsaved native draft/);
  console.log('PASS iOS: register, create, save, server persistence, draft-leave protection');

  stage = 'Web edit and revision persistence';
  const webSave = page.waitForResponse((response) => response.request().method() === 'PATCH' && response.url().includes(`/api/notes/${saved.id}`));
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toHaveAttribute('contenteditable', 'true');
  await page.getByRole('textbox', { name: '笔记正文' }).fill('External cloud revision');
  assert.equal((await webSave).status(), 200);
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await tap('保存到云笔记');
  await wait('笔记已有新版本.*');
  assert.match(await inspect(), /Unsaved native draft/);
  const latest = await page.evaluate(async (id) => (await fetch(`/api/notes/${id}`)).json(), saved.id);
  assert.match(JSON.stringify(latest.document), /External cloud revision/);
  capture('ios-conflict.png');
  await tap('返回笔记列表');
  await tap('放弃草稿并离开');
  await tap('刷新列表');
  await wait('.*External cloud revision.*');
  await tap(`${title}.*`);
  await fill('笔记正文', 'Final native plan after reload');
  await tap('保存到云笔记');
  await wait('已保存到你的云服务');
  await tap('退出账号');
  await tap('已有账号，去登录');
  await wait('登录');
  await fill('邮箱', email);
  await fill('密码（至少10位）', password);
  await tap('登录');
  await waitForWorkspace();
  await tap(`${title}.*`);
  assert.match(await inspect(), /Final native plan after reload/);
  console.log('PASS iOS: real external revision conflict preserves draft, sign out and sign in');

  stage = 'Web reload and final bidirectional synchronization';
  await page.reload();
  await page.getByRole('button', { name: new RegExp(`^${title}`) }).click();
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('Final native plan after reload');
  await page.screenshot({ path: join(output, 'ios-web-synced.png'), fullPage: true });
  console.log('PASS iOS/Web: same-account bidirectional synchronization through real Web and native UI');

  stage = 'process restart and SecureStore session restore';
  execFileSync('xcrun', ['simctl', 'terminate', device, 'host.exp.Exponent'], { stdio: 'pipe', timeout: 30_000 });
  execFileSync('xcrun', ['simctl', 'launch', device, 'host.exp.Exponent'], { stdio: 'pipe', timeout: 30_000 });
  execFileSync('xcrun', ['simctl', 'openurl', device, `exp://127.0.0.1:${metro}`], { stdio: 'pipe', timeout: 30_000 });
  screen = await inspect();
  if (screen.includes('打开')) await tap('打开');
  await wait('服务地址');
  assert.match(await inspect(), /127\.0\.0\.1:4317/);
  await tap('连接我的服务');
  await wait('新建笔记');
  await tap(`${title}.*`);
  assert.match(await inspect(), /Final native plan after reload/);
  capture('ios-restarted.png');
  console.log('PASS iOS: actual process restart restores secure-store session and saved note');
  console.log(`Preserved acceptance account: ${email}; native session remains signed in`);
} catch {
  try { capture('ios-failed.png'); } catch { /* A stopped simulator cannot provide a screenshot. */ }
  console.error(`iOS acceptance failed during ${stage}; inspect ios-failed.png without logging credential arguments`);
  process.exitCode = 1;
} finally {
  await browser?.close();
  child.stdin.end();
  child.kill('SIGTERM');
}
