import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as settle } from 'node:timers/promises';
import { Pool } from 'pg';

const device = process.env.AI_NOTES_IOS_SIMULATOR_UUID;
const port = process.env.AI_NOTES_IOS_INPUT_PORT;
assert.equal(device, 'F81F41A4-75EE-4B9A-8183-855DA7F4ED84', 'Use only the separate iOS media simulator');
assert.equal(port, '22089', 'Use only the separate official XCTest HTTP runner');
const output = process.env.AI_NOTES_MEDIA_OUTPUT ?? '/tmp/ai-notes-ios-media-evidence';
const exec = promisify(execFile);
const devices = JSON.parse((await exec('xcrun', ['simctl', 'list', 'devices', '--json'])).stdout);
assert(Object.values(devices.devices).flat().some(row => row.udid === device && row.name === 'AI-Notes-Media-Acceptance' && row.state === 'Booted'));
await mkdir(output, { recursive: true });
const appIds = ['host.exp.Exponent'];
async function request(path, body) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
  });
  assert(response.ok, `${path}: HTTP ${response.status}`);
  const text = await response.text();
  if (path === '/touch' || path === '/swipe') await settle(500);
  return text ? JSON.parse(text) : undefined;
}
async function screen() {
  const tree = await request('/viewHierarchy', { appIds, excludeKeyboardElements: false });
  const nodes = [];
  function walk(node) { nodes.push(node); for (const child of node.children ?? []) walk(child); }
  walk(tree.axElement);
  return { nodes, raw: nodes.map(node => `${node.label ?? ''} ${node.value ?? ''}`).join('\n') };
}
async function wait(pattern, timeout = 30_000) {
  const end = Date.now() + timeout;
  do {
    const current = await screen();
    if (pattern.test(current.raw)) return current;
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${pattern}`);
}
async function tap(pattern, { scroll = false, field = false } = {}) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const current = await screen();
    if (current.raw.includes('保存密码？')) {
      const later = current.nodes.find(node => node.label === '以后' && node.elementType === 9);
      assert(later, 'Decline saving the synthetic password');
      await request('/touch', { x: later.frame.X + later.frame.Width / 2, y: later.frame.Y + later.frame.Height / 2 });
      continue;
    }
    const matches = current.nodes.filter(node => pattern.test(node.label ?? '') && node.enabled && (!field || [49, 50, 51, 52].includes(node.elementType)));
    const keyboardKeys = current.nodes.filter(node => node.elementType === 20 && node.frame.Height > 0);
    const bottom = Math.min(850, ...keyboardKeys.map(node => node.frame.Y - 54));
    const visible = matches.find(node => node.frame.Width > 0 && node.frame.Y > 54 && (field ? node.frame.Y + 40 < bottom : node.frame.Y + node.frame.Height < bottom));
    if (visible) {
      const { X, Y, Width, Height } = visible.frame;
      await request('/touch', { x: field ? X + Width - 12 : X + Width / 2, y: field ? Math.min(Y + Height / 2, bottom - 24) : Y + Height / 2 });
      return;
    }
    if (!scroll) continue;
    if (keyboardKeys.length) {
      await request('/touch', { x: 8, y: 200 });
      continue;
    }
    const up = matches.some(node => node.frame.Y < 54);
    await request('/swipe', { appId: appIds[0], appIds, startX: 200, startY: up ? 150 : bottom - 30, endX: 200, endY: up ? bottom - 30 : 150, duration: 0.4 });
  }
  throw new Error(`No visible element ${pattern}`);
}
async function input(text) { await request('/inputText', { text, appIds }); }
async function fill(label, text) {
  const field = (await screen()).nodes.find(node => node.label === label && [49, 50, 51, 52].includes(node.elementType));
  await tap(new RegExp(`^${label}$`), { scroll: true, field: true });
  if (field?.value) await request('/eraseText', { charactersToErase: field.value.length, appIds });
  await input(text);
}
async function savedNote(expectedMedia) {
  const database = process.env.AI_NOTES_MEDIA_DATABASE;
  assert(database, 'Set the exact preserved iOS media fixture database name');
  assert.match(database, /^native_media_[a-f0-9]+$/);
  const pool = new Pool({ connectionString: `postgres://postgres@127.0.0.1:55439/${database}` });
  try {
    const result = await pool.query('SELECT id,title,document,revision FROM notes WHERE title = $1', ['iOS media acceptance']);
    assert.equal(result.rows.length, 1, 'Do not recreate a failed draft as a second note');
    const note = result.rows[0];
    assert(JSON.stringify(note.document).includes('Unsaved iOS text survives image and recording.'));
    for (const type of expectedMedia) assert(note.document.content.some(node => node.type === type), `Saved note missing ${type}`);
    return { id: note.id, revision: note.revision };
  } finally { await pool.end(); }
}
async function playbackEvidence(name) {
  await wait(/0 \/ [1-9]\d* 秒/);
  await tap(/^播放 /, { scroll: true });
  const current = await wait(/[2-9]\d* \/ [1-9]\d* 秒/);
  const progress = current.raw.match(/(\d+) \/ (\d+) 秒/);
  assert(progress && Number(progress[1]) >= 2 && Number(progress[2]) >= Number(progress[1]));
  await capture(name);
  await tap(/^暂停 /, { scroll: true });
  const paused = await wait(/播放 /);
  const pausedTime = paused.raw.match(/(\d+) \/ (\d+) 秒/)?.[1];
  await settle(1200);
  assert.equal((await screen()).raw.match(/(\d+) \/ (\d+) 秒/)?.[1], pausedTime, 'Paused playback must stop advancing');
  await capture(`${name}-paused`);
  return { currentTime: Number(progress[1]), duration: Number(progress[2]), paused: true };
}
async function capture(name) {
  const path = join(output, `${name}.png`);
  await exec('xcrun', ['simctl', 'io', device, 'screenshot', path]);
  console.log(`Screenshot: ${path}`);
}
const arg = process.argv[2];
try {
  if (arg === '--inspect') {
    console.log((await screen()).nodes.filter(node => node.label || node.value).map(node => ({ label: node.label, value: node.value, type: node.elementType, frame: node.frame })));
  } else if (arg === '--tap') {
    await tap(new RegExp(process.argv[3]), { scroll: true });
  } else if (arg === '--fill') {
    await fill(process.argv[3], process.argv[4]);
  } else if (arg === '--input') {
    await input(process.argv[3]);
  } else if (arg === '--capture') {
    await capture(process.argv[3] ?? 'current');
  } else {
    let current = await screen();
    if (current.raw.includes('Continue')) await tap(/^Continue$/);
    current = await screen();
    if (current.nodes.some(node => node.label === 'Close' && node.frame.Y < 850)) await tap(/^Close$/);
    if (arg !== '--after-image' && arg !== '--after-recording' && arg !== '--resume-image' && arg !== '--recording' && arg !== '--play-only') {
      if (arg !== '--start-note') {
        await wait(/连接我的服务/);
        await fill('服务地址', `http://127.0.0.1:${process.env.AI_NOTES_MEDIA_PORT ?? '4334'}`);
        await tap(/^连接我的服务$/, { scroll: true });
        await wait(/第一次使用，创建账号/);
        await tap(/^第一次使用，创建账号$/);
        const email = `ios-media-${randomUUID()}@example.test`;
        await fill('名字', 'iOS media acceptance');
        await fill('邮箱', email);
        await fill('密码（至少10位）', randomBytes(24).toString('hex'));
        await tap(/^注册并登录$/, { scroll: true });
        await wait(/新建笔记/);
        console.log(`Preserved synthetic account: ${email}`);
      }
      await tap(/^新建笔记$/);
      await fill('笔记标题', 'iOS media acceptance');
      await fill('笔记正文', 'Unsaved iOS text survives image and recording.');
      await tap(/^添加图片$/, { scroll: true });
      await capture('image-picker');
      console.log('Select the imported synthetic photo, then use --resume-image; keep the same draft.');
    } else if (arg === '--resume-image') {
      await wait(/待保存附件/);
      await capture('image-draft');
      await tap(/^保存到云笔记$/, { scroll: true });
      await wait(/已保存到你的云服务/);
      await savedNote(['image']);
      await tap(/^返回笔记列表$/, { scroll: true });
      await tap(/^iOS media acceptance/, { scroll: true });
      await wait(/含富文本或附件/);
      await capture('private-image-reopened');
      assert(!(await screen()).raw.includes('图片加载失败'));
      console.log('Image saved and reopened. Continue recording with --after-image.');
    } else if (arg === '--after-image' || arg === '--recording') {
      if (arg !== '--recording') await tap(/^开始录音$/, { scroll: true });
      current = await wait(/停止录音|麦克风|microphone/i);
      const allow = current.nodes.find(node => node.elementType === 9 && /^(允许|Allow|好)$/.test(node.label));
      if (allow) await tap(new RegExp(`^${allow.label}$`));
      await wait(/停止录音/);
      await wait(/停止录音（(?:[5-9]|[1-9]\d+) 秒）/);
      await capture('recording-active');
      await tap(/^返回笔记列表$/, { scroll: true });
      await wait(/请先停止录音/);
      await capture('recording-leave-protected');
      await tap(/^停止录音/, { scroll: true });
      await wait(/待保存附件/);
      await playbackEvidence('recording-local-playing');
      console.log('Same recording stopped and local playback advanced. Continue with --after-recording.');
    } else {
      if (arg !== '--play-only') {
        await wait(/待保存附件/);
        await capture('recording-draft');
        await tap(/^保存到云笔记$/, { scroll: true });
        await wait(/已保存到你的云服务/);
      }
      const note = await savedNote(['image', 'audio']);
      await tap(/^返回笔记列表$/, { scroll: true });
      await tap(/^iOS media acceptance/, { scroll: true });
      await wait(/含富文本或附件/);
      await tap(/^media-acceptance.png$/, { scroll: true });
      assert(!(await screen()).raw.includes('图片加载失败'));
      await capture('private-image-reopened');
      const playback = await playbackEvidence('audio-reopened-playing');
      assert.deepEqual(await savedNote(['image', 'audio']), note, 'Playback-only verification must not change the original note');
      await writeFile(join(output, 'report.json'), JSON.stringify({ passed: true, continuation: arg === '--play-only', note, playback, device, port: Number(port), evidence: output, nativeMedia: true, simulatorMicrophone: 'synthetic or silent', modelRequests: 0, realOAuth: false }, null, 2));
      console.log('PASS iOS same-note image and recording save/reopen with playback progress.');
    }
  }
} catch (error) {
  await capture(`failure-${Date.now()}`).catch(() => {});
  console.error(error.message);
  process.exitCode = 1;
}
