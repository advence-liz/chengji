import assert from 'node:assert/strict';
import test from 'node:test';
import * as driver from './native-driver.mjs';
const { createNativeDriver, bounds, isPasswordPrompt, isVisibleNode, parseAndroidScreen, parseIosScreen, replyActionNode, swipeRegion } = driver;

test('iOS input refuses a listener whose executable belongs to a different simulator', () => {
  const selected = 'F81F41A4-75EE-4B9A-8183-855DA7F4ED84';
  const executable = `/fixtures/CoreSimulator/Devices/${selected}/data/Containers/Bundle/Application/other/maestro-driver-iosUITests-Runner.app/maestro-driver-iosUITests-Runner`;
  const belongs = (path, device) => driver.isIosRunnerExecutable?.(path, device) ?? false;
  assert.equal(belongs(executable, selected), true);
  assert.equal(belongs(executable.replace(selected, '3BC2135F-356E-4835-B008-51B943084C6F'), selected), false);
  assert.equal(belongs(executable.replace('maestro-driver-iosUITests-Runner.app', 'Other.app'), selected), false);
});

test('native driver rejects missing machine configuration before any device action', () => {
  assert.throws(() => createNativeDriver({ platform: 'android', env: {} }), /ANDROID_HOME/);
  assert.throws(() => createNativeDriver({ platform: 'ios', env: {} }), /AI_NOTES_NATIVE_TOOLS/);
});

test('personal-memory safety copy and placeholder do not impersonate an iOS password dialog', () => {
  assert.equal(isPasswordPrompt([
    { a11y: '只有你确认后才保存，请勿保存密码、访问令牌或密钥。' },
    { a11y: '个人记忆内容 你希望以后对话参考的内容' },
  ]), false);
  assert.equal(isPasswordPrompt([{ a11y: '保存密码？' }, { a11y: '以后' }]), true);
  assert.equal(isPasswordPrompt([{ a11y: '保存密码？' }, { a11y: '以后再说的旅行计划' }]), false);
});

test('an offscreen or clipped accessibility action is not a visible click target', () => {
  const viewport = [0, 62, 402, 840];
  assert.equal(isVisibleNode({ bounds: '[24,850][378,896]' }, viewport), false);
  assert.equal(isVisibleNode({ bounds: '[24,820][378,866]' }, viewport), false);
  assert.equal(isVisibleNode({ bounds: '[24,20][378,66]' }, viewport), false);
  assert.equal(isVisibleNode({ bounds: '[24,500][378,546]' }, viewport), true);
  assert.equal(isVisibleNode({ bounds: '[24,500][24,546]' }, viewport), false);
  assert.equal(isVisibleNode({ bounds: '[24,500][420,546]' }, viewport), false);
});

test('iOS screen parsing uses the retained application safe viewport and exact AX labels', () => {
  const screen = parseIosScreen(JSON.stringify({ elements: [{ b: '[0,0][402,874]', a11y: 'Expo Go', c: [{ b: '[0,62][402,840]', c: [{ b: '[24,500][378,546]', a11y: '取消删除记忆' }, { b: '[24,850][378,896]', a11y: '确认删除记忆' }] }] }] }));
  assert.deepEqual(screen.viewport, [0, 62, 402, 840]);
  assert.equal(screen.nodes.find(node => node.a11y === '取消删除记忆').bounds, '[24,500][378,546]');
});

test('iOS keeps disabled accessibility actions disabled for native acceptance', () => {
  const screen = parseIosScreen(JSON.stringify({ elements: [{ b: '[0,0][402,874]', a11y: 'Expo Go', c: [{ b: '[24,500][378,546]', a11y: '本次已确认记住', enabled: false }] }] }));
  assert.equal(screen.nodes.find(node => node.a11y === '本次已确认记住').disabled, true);
});

test('iOS real conversation header does not replace the larger safe-area viewport', () => {
  const current = parseIosScreen(JSON.stringify({ elements: [{ b: '[0,0][402,874]', a11y: 'Expo Go', c: [
    { b: '[0,62][402,177]' },
    { b: '[0,62][402,840]' },
    { b: '[0,177][402,240]' },
    { b: '[0,240][402,707]' },
    { b: '[0,707][402,840]' },
    { b: '[13,721][389,775]', a11y: '给 AI 助手的消息 说说你想整理什么…' },
  ] }] }));
  assert.deepEqual(current.viewport, [0, 62, 402, 840]);
  assert.equal(isVisibleNode(current.nodes.find(node => node.a11y?.startsWith('给 AI 助手的消息')), current.viewport), true);
});

test('default iOS swipe uses its real safe viewport without interpreting false as AX bounds', () => {
  const current = parseIosScreen(JSON.stringify({ elements: [{ b: '[0,0][402,874]', c: [{ b: '[0,62][402,840]' }] }] }));
  assert.deepEqual(swipeRegion(current), [0, 62, 402, 840]);
  assert.deepEqual(swipeRegion(current, true), [0, 62, 402, 840]);
});

test('Android body swipe stays inside the message scroll view', () => {
  const current = parseAndroidScreen(JSON.stringify([{ type: 'APPLICATION', active: true, bounds: '[0,0][1080,2400]', content: [{ class: 'android.widget.ScrollView', bounds: '[0,540][1080,1800]' }] }]));
  assert.deepEqual(swipeRegion(current, true), [0, 540, 1080, 1800]);
});

test('reply action refuses visible T26 when the T27 body has not entered the viewport', () => {
  const current = { viewport: [0, 0, 1080, 1600], nodes: [
    { label: 'T26 answer', bounds: '[42,300][1038,500]' },
    { a11y: '回答另存为笔记', bounds: '[42,540][1038,614]' },
    { label: 'T27 user', bounds: '[42,700][1038,900]' },
  ] };
  assert.equal(replyActionNode(current, 'T27 answer', '回答另存为笔记'), null);
  current.nodes.push({ label: 'T27 answer', bounds: '[42,1700][1038,1900]' });
  assert.equal(replyActionNode(current, 'T27 answer', '回答另存为笔记'), null);
});

test('reply action chooses the nearest action below T27 independently of AX ordering', () => {
  const target = { a11y: '回答另存为笔记', bounds: '[42,1200][1038,1300]' };
  const current = { viewport: [0, 0, 1080, 1600], nodes: [
    { a11y: '回答另存为笔记', bounds: '[42,1500][1038,1580]' },
    target,
    { label: 'T27 answer', bounds: '[42,1000][1038,1170]' },
    { label: '你', bounds: '[42,1400][1038,1450]' },
    { a11y: '回答另存为笔记', bounds: '[42,540][1038,614]' },
  ] };
  assert.equal(replyActionNode(current, 'T27 answer', '回答另存为笔记'), target);
});

test('Android parsing clips click targets above keyboard and native navigation', () => {
  const screen = parseAndroidScreen(JSON.stringify([
    { type: 'SYSTEM', 'window-title': 'Navigation bar', bounds: '[0,2274][1080,2400]' },
    { type: 'SYSTEM', bounds: '[0,0][1080,63]' },
    { type: 'INPUT_METHOD', bounds: '[0,1499][1080,2274]' },
    { type: 'APPLICATION', active: true, bounds: '[0,0][1080,2400]', content: [{ 'content-desc': '发送消息', bounds: '[828,1215][1050,1330]' }] },
  ]));
  assert.deepEqual(screen.viewport, [0, 63, 1080, 1499]);
  assert.equal(screen.keyboard, true);
  assert.deepEqual(bounds(screen.nodes[0].bounds), [828, 1215, 1050, 1330]);
});
