import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';

const sdk = process.env.ANDROID_HOME;
assert(sdk, 'Set ANDROID_HOME to the isolated Android SDK');
const cli = join(sdk, 'cmdline-tools/latest/bin/android');
const adb = join(sdk, 'platform-tools/adb');
const device = process.env.AI_NOTES_ANDROID_SERIAL ?? 'emulator-5556';
const metro = process.env.AI_NOTES_METRO_PORT ?? '8087';
const output = resolve('test-results/native-android');
const run = promisify(execFile);
const options = { timeout: 45_000, maxBuffer: 8 * 1024 * 1024 };
let stage = 'launch';
async function adbRun(...args) { return (await run(adb, ['-s', device, ...args], options)).stdout; }
async function hideKeyboard() {
  if (!(await layout()).some((window) => window.type === 'INPUT_METHOD')) return;
  await adbRun('shell', 'input', 'keyevent', '4');
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    if (!(await layout()).some((window) => window.type === 'INPUT_METHOD')) return;
  }
  throw new Error('Native keyboard did not dismiss');
}
async function android(...args) { return (await run(cli, ['--no-metrics', `--sdk=${sdk}`, ...args], options)).stdout; }
async function layout() { return JSON.parse(await android('layout', `--device=${device}`, '--flat')); }
async function shown(text) { return JSON.stringify(await layout()).includes(text); }
async function expectText(text) {
  const until = Date.now() + 30_000;
  while (Date.now() < until) if (await shown(text)) return;
  throw new Error(`Native screen did not show expected text: ${text}`);
}
async function tap(text) { stage = `tap ${text}`; await android('input', `--device=${device}`, 'tap', '--wait=15000', `txt=/^${text}$/`); }
async function fill(label, value) { stage = `fill ${label}`; await android('input', `--device=${device}`, 'text', '--wait=15000', value, `desc=/^${label}$/`); }
async function screenshot(name) {
  const result = await run(adb, ['-s', device, 'exec-out', 'screencap', '-p'], { ...options, encoding: 'buffer' });
  await writeFile(join(output, name), result.stdout);
}
async function password(value) {
  stage = 'password entry';
  await android('input', `--device=${device}`, 'tap', '--wait=15000', 'desc=/^密码（至少10位）$/');
  await adbRun('shell', 'input', 'text', value);
  await hideKeyboard();
}
async function openApp() {
  await adbRun('shell', 'am', 'start', '-W', '-n', 'host.exp.exponent/.experience.HomeActivity');
  await expectText('Development servers');
  await adbRun('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', `exp://127.0.0.1:${metro}`, '-p', 'host.exp.exponent');
}

let browser;
try {
  assert.match(await adbRun('emu', 'avd', 'name'), /^ai_notes/);
  await mkdir(output, { recursive: true });
  await adbRun('reverse', `tcp:${metro}`, `tcp:${metro}`);
  await adbRun('shell', 'am', 'force-stop', 'host.exp.exponent');
  await openApp();
  await expectText('连接我的服务');
  await fill('服务地址', 'http://10.0.2.2:4317');
  await hideKeyboard();
  await tap('连接我的服务');
  await tap('第一次使用，创建账号');
  const account = { email: `android-${randomUUID()}@example.test`, password: randomUUID() };
  await fill('名字', 'Android acceptance');
  await fill('邮箱', account.email);
  await password(account.password);
  await tap('注册并登录');
  await expectText('新建笔记');
  await tap('新建笔记');
  await fill('笔记标题', 'Android travel acceptance');
  await fill('笔记正文', 'Created and saved from the native Android application.');
  await hideKeyboard();
  await tap('保存到云笔记');
  await expectText('已保存到你的云服务');
  await screenshot('android-saved.png');
  await fill('笔记正文', 'Unsaved native draft must survive cancelling navigation.');
  await hideKeyboard();
  await tap('返回笔记列表');
  await tap('继续编辑');
  await expectText('Unsaved native draft must survive cancelling navigation.');
  await tap('保存到云笔记');
  await expectText('已保存到你的云服务');

  browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:4317');
  await page.getByLabel('邮箱').fill(account.email);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('button', { name: /^Android travel acceptance/ }).click();
  await assert.equal(await page.getByRole('textbox', { name: '笔记正文' }).innerText(), 'Unsaved native draft must survive cancelling navigation.');
  await page.getByRole('textbox', { name: '笔记正文' }).fill('A newer revision saved from the Web.');
  await page.getByText('已保存', { exact: true }).waitFor();
  await fill('笔记正文', 'Conflicting Android draft must not overwrite the Web.');
  await hideKeyboard();
  await tap('保存到云笔记');
  await expectText('笔记已有新版本');
  await expectText('Conflicting Android draft must not overwrite the Web.');
  await screenshot('android-conflict.png');
  await tap('返回笔记列表');
  await tap('放弃草稿并离开');
  await tap('刷新列表');
  await tap('Android travel acceptance');
  await expectText('A newer revision saved from the Web.');
  await fill('笔记正文', 'Updated again from the native Android application.');
  await hideKeyboard();
  await tap('保存到云笔记');
  await expectText('已保存到你的云服务');
  await page.reload();
  await page.getByRole('button', { name: /^Android travel acceptance/ }).click();
  assert.match(await page.getByRole('textbox', { name: '笔记正文' }).innerText(), /Updated again from the native Android/);
  await page.screenshot({ path: join(output, 'web-android-sync.png'), fullPage: true });
  await tap('退出账号');
  await expectText('已有账号，去登录');
  await tap('已有账号，去登录');
  await expectText('回到你的笔记');
  await fill('邮箱', account.email);
  await password(account.password);
  await tap('登录');
  await tap('Android travel acceptance');
  await expectText('Updated again from the native Android application.');
  await adbRun('shell', 'am', 'force-stop', 'host.exp.exponent');
  await openApp();
  await expectText('连接我的服务');
  await tap('连接我的服务');
  await expectText('新建笔记');
  await tap('Android travel acceptance');
  await expectText('Updated again from the native Android application.');
  await screenshot('android-restarted.png');
  console.log('PASS Android native UI: register, edit, save, draft protection, Web sync, conflict, sign out/in, process restart and SecureStore session restore');
  console.log(`Preserved acceptance account: ${account.email}; native session remains signed in`);
} catch (error) {
  await screenshot('android-failure.png').catch(() => {});
  console.error(error instanceof Error && !('cmd' in error) ? error.message : `Native driver command failed during ${stage}; inspect android-failure.png without printing credential arguments`);
  process.exitCode = 1;
} finally { await browser?.close(); }
