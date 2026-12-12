import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeConfiguration } from './native-environment.mjs';

export function bounds(value) {
  const numbers = value?.match(/-?\d+/g)?.map(Number);
  return numbers?.length === 4 ? numbers : null;
}
export function flattenIos(nodes) {
  return nodes.flatMap(node => [node, ...flattenIos(node.c ?? [])]);
}
export function isPasswordPrompt(nodes) {
  return nodes.some(node => node.a11y === '以后') && nodes.some(node => /^保存密码[？?]?$/.test(node.a11y ?? ''));
}
export function isVisibleNode(node, viewport) {
  const box = bounds(node.bounds);
  return !!box && box[2] > box[0] && box[3] > box[1] && box[0] >= viewport[0] && box[1] >= viewport[1] && box[2] <= viewport[2] && box[3] <= viewport[3];
}
export function parseIosScreen(raw) {
  const tree = JSON.parse(raw);
  const all = flattenIos(tree.elements);
  const root = bounds(tree.elements[0]?.b);
  assert(root, 'iOS application bounds are required');
  const safe = all.map(node => bounds(node.b)).filter(box => box && box[0] === root[0] && box[2] === root[2] && box[1] > root[1] && box[3] < root[3]).sort((a, b) => (b[3] - b[1]) - (a[3] - a[1]))[0];
  return { raw, viewport: safe ?? root, nodes: all.map(node => ({ label: node.a11y, a11y: node.a11y, value: node.val, hint: node.hint, bounds: node.b, disabled: node.enabled === false })), keyboard: all.some(node => /^(Keyboard|键盘)$/.test(node.a11y ?? '')) };
}
export function parseAndroidScreen(raw) {
  const windows = JSON.parse(raw);
  const app = windows.find(window => window.type === 'APPLICATION' && window.active) ?? windows.find(window => window.type === 'APPLICATION');
  const viewport = bounds(app?.bounds);
  assert(viewport, 'Android application bounds are required');
  for (const window of windows) {
    const box = bounds(window.bounds);
    if (!box) continue;
    if (window.type === 'INPUT_METHOD' || window['window-title'] === 'Navigation bar') viewport[3] = Math.min(viewport[3], box[1]);
    if (window.type === 'SYSTEM' && box[1] === 0 && box[3] < viewport[3]) viewport[1] = Math.max(viewport[1], box[3]);
  }
  return { raw, windows, viewport, nodes: (app.content ?? []).map(node => ({ label: node.text ?? node['content-desc'], a11y: node['content-desc'], value: node.text, bounds: node.bounds, disabled: node.disabled })), keyboard: windows.some(window => window.type === 'INPUT_METHOD') };
}

export function swipeRegion(current, bodyOnly = false) {
  const scrollBox = bodyOnly ? current.windows?.find(window => window.type === 'APPLICATION')?.content?.find(node => node.class === 'android.widget.ScrollView')?.bounds : undefined;
  return bounds(scrollBox) ?? current.viewport;
}

export function replyActionNode(current, content, label) {
  const anchor = current.nodes.filter(node => (node.label === content || node.value === content) && isVisibleNode(node, current.viewport)).sort((a, b) => bounds(a.bounds)[1] - bounds(b.bounds)[1]).at(-1);
  if (!anchor) return null;
  const bottom = bounds(anchor.bounds)[3];
  const nextRole = current.nodes.filter(node => ['你', 'AI 助手'].includes(node.label) && bounds(node.bounds)?.[1] >= bottom).reduce((next, node) => Math.min(next, bounds(node.bounds)[1]), Infinity);
  const accessible = current.nodes.filter(node => node.a11y === label);
  return (accessible.length ? accessible : current.nodes.filter(node => node.label === label)).filter(node => isVisibleNode(node, current.viewport) && bounds(node.bounds)[1] >= bottom && bounds(node.bounds)[3] <= nextRole).sort((a, b) => bounds(a.bounds)[1] - bounds(b.bounds)[1])[0] ?? null;
}

export function isIosRunnerExecutable(path, device) {
  return path.toLowerCase().includes(`/coresimulator/devices/${device.toLowerCase()}/data/containers/bundle/application/`)
    && path.endsWith('/maestro-driver-iosUITests-Runner.app/maestro-driver-iosUITests-Runner');
}

export function createNativeDriver({ platform = process.env.AI_NOTES_NATIVE_PLATFORM ?? 'android', output = resolve(`test-results/native-memories-${platform}`), env = process.env } = {}) {
  const configuration = nativeConfiguration(env, platform);
  const { sdk, tools, device, cli, adb } = configuration;
  const exec = promisify(execFile);
  const commandOptions = { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 };
  const pending = new Map();
  const secrets = new Set();
  let stage = 'initialize native driver';
  let child;
  let sequence = 0;
  let initialized = false;
  function keepSecret(value) { if (value) secrets.add(value); return value; }
  function redact(value) {
    let text = String(value);
    for (const secret of secrets) text = text.replaceAll(secret, '[redacted]');
    return text;
  }
  async function log(message) {
    const line = `${new Date().toISOString()} ${redact(message)}\n`;
    process.stdout.write(line);
    await appendFile(join(output, 'run.log'), line);
  }
  async function adbRun(...args) { return (await exec(adb, ['-s', device, ...args], commandOptions)).stdout; }
  async function android(...args) { return (await exec(cli, ['--no-metrics', `--sdk=${sdk}`, ...args], commandOptions)).stdout; }
  function rpc(method, params) {
    const id = ++sequence;
    return new Promise((resolveRequest, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('Native driver RPC timeout')); }, 180_000);
      pending.set(id, { resolve: resolveRequest, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async function tool(name, args) {
    const result = await rpc('tools/call', { name, arguments: args });
    const text = result.content?.filter(item => item.type === 'text').map(item => item.text).join('\n') ?? '';
    assert(!result.isError, redact(`Native ${name}: ${text}`).slice(0, 1000));
    return text;
  }
  async function iosRequest(action, body) {
    const response = await fetch(new URL(action, configuration.inputTextURL), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    assert(response.ok, `XCTest ${action} failed: HTTP ${response.status}`);
    return response;
  }
  const iosAppIds = ['host.exp.Exponent'];
  async function iosField(label) {
    const { axElement } = await (await iosRequest('viewHierarchy', { appIds: iosAppIds, excludeKeyboardElements: false })).json();
    const flatten = node => [node, ...(node.children ?? []).flatMap(flatten)];
    const fields = flatten(axElement).filter(node => node.label === label && [49, 50, 51, 52].includes(node.elementType) && node.enabled && node.frame.Width > 0);
    assert.equal(fields.length, 1, `Expected one editable iOS field: ${label}`);
    return fields[0];
  }
  async function init() {
    await mkdir(output, { recursive: true });
    await log(`START ${platform} retained device ${device}; screenshots and redacted logs only`);
    if (platform === 'ios') {
      const listener = new URL(configuration.inputTextURL);
      const { stdout } = await exec('lsof', ['-nP', `-iTCP:${listener.port}`, '-sTCP:LISTEN', '-Fp'], commandOptions)
        .catch(() => ({ stdout: '' }));
      const pids = [...new Set([...stdout.matchAll(/^p(\d+)$/gm)].map(match => match[1]))];
      assert.equal(pids.length, 1, 'Expected one listener on the configured XCTest port');
      const { stdout: executable } = await exec('ps', ['-p', pids[0], '-o', 'comm='], commandOptions);
      assert(isIosRunnerExecutable(executable.trim(), device), 'XCTest listener does not belong to the selected simulator');
      child = spawn(configuration.maestro, ['mcp', '--no-viewer'], { env: { PATH: env.PATH, HOME: env.HOME, JAVA_HOME: configuration.javaHome, JAVA_OPTS: `-Duser.home=${tools}/maestro-home -Djava.io.tmpdir=${tools}/maestro-tmp`, XDG_STATE_HOME: join(tools, 'maestro-state'), MAESTRO_CLI_NO_ANALYTICS: '1', MAESTRO_DISABLE_UPDATE_CHECK: 'true', MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED: 'true', MAESTRO_API_URL: 'http://127.0.0.1:9', OS_ACTIVITY_MODE: 'disable', USE_XCODE_TEST_RUNNER: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
      child.stderr.resume();
      child.on('error', error => { for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error); } pending.clear(); });
      child.on('exit', () => { for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error('Native MCP client exited')); } pending.clear(); });
      createInterface({ input: child.stdout }).on('line', line => {
        let value; try { value = JSON.parse(line); } catch { return; }
        const request = pending.get(value.id);
        if (!request) return;
        clearTimeout(request.timer); pending.delete(value.id);
        if (value.error) request.reject(new Error('Native driver RPC failed')); else request.resolve(value.result);
      });
      await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'native-memory-acceptance', version: '1.0.0' } });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
      assert((await tool('list_devices', {})).includes(device), 'Retained iOS simulator must be listed');
    }
    initialized = true;
  }
  async function screen() {
    if (platform === 'android') return parseAndroidScreen(await android('layout', `--device=${device}`, '--flat'));
    async function inspect() {
      const { axElement } = await (await iosRequest('viewHierarchy', { appIds: iosAppIds, excludeKeyboardElements: false })).json();
      function convert(node) {
        const { X, Y, Width, Height } = node.frame ?? { X: 0, Y: 0, Width: 0, Height: 0 };
        return { a11y: node.elementType === 19 ? 'Keyboard' : node.label, val: node.value, enabled: node.enabled, b: `[${Math.round(X)},${Math.round(Y)}][${Math.round(X + Width)},${Math.round(Y + Height)}]`, c: (node.children ?? []).map(convert) };
      }
      const app = [axElement, ...(axElement.children ?? [])].find(node => node.elementType === 2 && node.frame?.Width > 0);
      assert(app, 'XCTest hierarchy has no visible application root');
      return parseIosScreen(JSON.stringify({ elements: [convert(app)] }));
    }
    let current = await inspect();
    if (isPasswordPrompt(current.nodes)) {
      await pressNode(matching(current, '以后')[0], '以后');
      current = await inspect();
    }
    return current;
  }
  function matching(current, label, prefix = false) {
    const matches = value => value === label || (prefix && (value?.startsWith(`${label},`) || value?.startsWith(`${label} `)));
    const accessible = current.nodes.filter(node => matches(node.a11y));
    return accessible.length ? accessible : current.nodes.filter(node => matches(node.label));
  }
  async function swipe(direction = 'up', { bodyOnly = false } = {}) {
    const current = await screen();
    const [left, top, right, bottom] = swipeRegion(current, bodyOnly);
    if (platform === 'android') {
      const high = Math.round(top + (bottom - top) * (bodyOnly ? 0.3 : 0.22));
      const low = Math.round(top + (bottom - top) * (bodyOnly ? 0.65 : 0.82));
      await adbRun('shell', 'input', 'swipe', `${Math.round((left + right) / 2)}`, `${direction === 'up' ? low : high}`, `${Math.round((left + right) / 2)}`, `${direction === 'up' ? high : low}`, '400');
    } else {
      const x = Math.round((left + right) / 2);
      const high = Math.round(top + (bottom - top) * 0.3);
      const low = Math.round(top + (bottom - top) * (bodyOnly ? 0.55 : 0.82));
      await iosRequest('swipe', { appId: iosAppIds[0], appIds: iosAppIds, startX: x, endX: x, startY: direction === 'up' ? low : high, endY: direction === 'up' ? high : low, duration: 0.4 });
      await delay(500);
    }
  }
  async function ensureVisible(label, { prefix = false, last = false, direction = 'up', maxSwipes = 12 } = {}) {
    for (let attempt = 0; attempt <= maxSwipes; attempt++) {
      const current = await screen();
      const candidates = matching(current, label, prefix);
      const visible = candidates.filter(node => isVisibleNode(node, current.viewport));
      const target = last ? candidates.at(-1) : visible[0];
      if (target && isVisibleNode(target, current.viewport)) return { current, node: target };
      if (attempt === maxSwipes) break;
      const position = bounds((last ? candidates.at(-1) : candidates[0])?.bounds);
      await swipe(position && position[1] < current.viewport[1] ? 'down' : direction);
    }
    throw new Error(`Native action not visible: ${label}`);
  }
  async function pressNode(node, label) {
    assert(!node.disabled, `Native action is disabled: ${label}`);
    const [left, top, right, bottom] = bounds(node.bounds);
    const x = Math.round(left + Math.min(12, (right - left) / 4));
    const y = Math.round((top + bottom) / 2);
    if (platform === 'android') await adbRun('shell', 'input', 'tap', `${x}`, `${y}`);
    else {
      await iosRequest('touch', { x: Math.round((left + right) / 2), y });
      await delay(500);
    }
  }
  async function tap(label, options = {}) {
    stage = `tap ${label}`;
    const { node } = await ensureVisible(label, options);
    await pressNode(node, label);
  }
  async function tapReplyAction(content, label) {
    stage = `tap reply-associated ${label}`;
    for (let attempt = 0; attempt < 20; attempt++) {
      const current = await screen();
      const node = replyActionNode(current, content, label);
      if (node) {
        await log(`REPLY ACTION ${label} at ${node.bounds}; exact body anchor verified`);
        await pressNode(node, label); return;
      }
      const anchor = matching(current, content).at(-1);
      if (anchor && isVisibleNode(anchor, current.viewport) && attempt % 2 === 0) await delay(300);
      else await swipe(bounds(anchor?.bounds)?.[1] < current.viewport[1] ? 'down' : 'up', { bodyOnly: true });
    }
    throw new Error(`Reply body and associated action did not become visible: ${label}`);
  }
  async function tapLast(label) { return tap(label, { last: true, prefix: true }); }
  async function wait(text, { timeout = 45_000, visible = false } = {}) {
    stage = `wait for ${text}`;
    const deadline = Date.now() + timeout;
    do {
      const current = await screen();
      if (visible ? current.nodes.some(node => (node.label?.includes(text) || node.value?.includes(text)) && isVisibleNode(node, current.viewport)) : current.raw.includes(text)) return current;
      await delay(250);
    } while (Date.now() < deadline);
    throw new Error(`Native screen did not show ${text}`);
  }
  async function hideKeyboard() {
    if (platform === 'android') { if ((await screen()).keyboard) await adbRun('shell', 'input', 'keyevent', '4'); }
    else if ((await screen()).keyboard) {
      await iosRequest('touch', { x: 8, y: 200 });
      await delay(500);
    }
  }
  async function fill(label, value, { secret = false, keepKeyboard = false } = {}) {
    stage = `fill ${label}`;
    if (secret) keepSecret(value);
    await ensureVisible(label, { prefix: true });
    if (platform === 'android') {
      const expression = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (secret) { await android('input', `--device=${device}`, 'tap', '--wait=15000', `desc=/^${expression}$/`); await adbRun('shell', 'input', 'text', value); }
      else await android('input', `--device=${device}`, 'text', '--wait=15000', value, `desc=/^${expression}$/`);
    } else {
      // Focus, erase and type on the same XCTest runner. Maestro's snapshot can omit an existing text value.
      const field = await iosField(label);
      if (field.value !== value) {
        const { X, Y, Width, Height } = field.frame;
        await iosRequest('touch', field.elementType === 52
          ? { x: X + 20, y: Y + Math.min(24, Height / 2) }
          : { x: X + Width - 12, y: Y + Height / 2 });
        await delay(500);
        if (field.value && field.value !== field.placeholderValue) await iosRequest('eraseText', { charactersToErase: field.value.length, appIds: iosAppIds });
        await iosRequest('inputText', { text: value, appIds: iosAppIds });
        if (!secret) assert((await iosField(label)).value === value, `XCTest did not enter ${label}`);
      }
    }
    if (!keepKeyboard) await hideKeyboard();
  }
  async function capture(name) {
    assert(/^[a-z0-9_-]+$/i.test(name), 'Screenshot name must be a plain filename');
    if (platform === 'android') {
      const result = await exec(adb, ['-s', device, 'exec-out', 'screencap', '-p'], { ...commandOptions, encoding: 'buffer' });
      await writeFile(join(output, `${name}.png`), result.stdout);
    } else await exec('xcrun', ['simctl', 'io', device, 'screenshot', join(output, `${name}.png`)], commandOptions);
    await log(`SCREENSHOT ${join(output, `${name}.png`)}`);
  }
  async function api(account, path, init = {}) {
    const response = await fetch(`http://127.0.0.1:${account.port}${path}`, { ...init, headers: { Cookie: account.cookie, Origin: `http://127.0.0.1:${account.port}`, ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...init.headers }, signal: AbortSignal.timeout(init.method === 'POST' && path.startsWith('/api/conversations') ? 120_000 : 20_000) });
    await log(`HTTP ${init.method ?? 'GET'} ${path} -> ${response.status}`);
    assert(response.ok, `Verification HTTP ${response.status}: ${path}`);
    return response.status === 204 ? undefined : response.json();
  }
  async function switchService(port) {
    let current = await screen();
    const has = label => current.nodes.some(node => node.a11y === label && isVisibleNode(node, current.viewport));
    if (has('返回对话')) { await tap('返回对话'); current = await screen(); }
    if (has('Close') && current.raw.includes('Go home')) { await tap('Close'); current = await screen(); }
    if (has('返回笔记')) { await tap('返回笔记'); current = await screen(); }
    if (has('返回笔记列表')) {
      await tap('返回笔记列表'); current = await screen();
      if (current.raw.includes('离开未保存的草稿')) { await tap('继续编辑'); throw new Error('Existing unsaved note draft preserved; refusing to discard it'); }
    }
    if (has('退出账号')) { await tap('退出账号'); await wait('更换服务地址'); current = await screen(); }
    const target = `http://${platform === 'android' ? '10.0.2.2' : '127.0.0.1'}:${port}`;
    const isAtTargetAuth = screen => screen.nodes.some(node => node.label === target || node.value === target)
      && screen.nodes.some(node => node.label === '更换服务地址');
    if (isAtTargetAuth(current)) return current;
    if (has('更换服务地址')) await tap('更换服务地址');
    await wait('连接我的服务');
    await fill('服务地址', target);
    await tap('连接我的服务');
    const auth = await wait('更换服务地址');
    assert(isAtTargetAuth(auth), 'Native auth screen is not connected to the selected synthetic service');
    return auth;
  }
  async function register(port) {
    const authScreen = await switchService(port);
    const account = { email: `native-memory-${platform}-${randomUUID()}@example.test`, password: keepSecret(randomUUID()), port };
    if (!authScreen.raw.includes('注册并登录')) await tap('第一次使用，创建账号');
    await wait('注册并登录');
    await fill('名字', `Native ${platform} memory acceptance`); await fill('邮箱', account.email); await fill('密码（至少10位）', account.password, { secret: true }); await tap('注册并登录'); await wait('新建笔记');
    const response = await fetch(`http://127.0.0.1:${port}/api/auth/sign-in/email`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` }, body: JSON.stringify({ email: account.email, password: account.password }), signal: AbortSignal.timeout(20_000) });
    assert(response.ok, 'Same-account API verification login failed');
    account.cookie = keepSecret(response.headers.getSetCookie().map(item => item.split(';')[0]).join('; '));
    await log(`ACCOUNT retained ${account.email} on ${port}; credentials only in memory`);
    return account;
  }
  async function login(account) {
    if ((await screen()).raw.includes('已有账号，去登录')) await tap('已有账号，去登录');
    await fill('邮箱', account.email); await fill('密码（至少10位）', account.password, { secret: true }); await tap('登录'); await wait('新建笔记');
  }
  async function send(text) {
    await fill('给 AI 助手的消息', text, { keepKeyboard: true });
    await tapLast('发送消息'); await hideKeyboard();
  }
  async function reopen(title) {
    await tap('会话历史'); await wait(title); await tap(title, { prefix: true }); await wait('刷新当前对话');
  }
  async function fail(error) {
    if (initialized) await capture('failure').catch(() => {});
    const reason = error instanceof Error && !('cmd' in error) ? error.message : 'Native command failed; arguments omitted';
    await log(`FAIL ${platform} during ${stage}: ${redact(reason).slice(0, 1000)}; credentials omitted`);
  }
  async function close() {
    if (child) { child.stdin.end(); child.kill('SIGTERM'); }
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error('Native runner closed')); }
    pending.clear();
  }
  return { platform, device, output, init, log, screen, tap, tapLast, tapReplyAction, ensureVisible, swipe, wait, hideKeyboard, fill, capture, api, switchService, register, login, send, reopen, fail, close };
}
