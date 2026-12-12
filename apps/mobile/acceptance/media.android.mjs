import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { createNativeDriver } from '../../../tests/mobile/native-driver.mjs';
import { Pool } from 'pg';

const resume = process.argv.includes('--resume');
const recordingResumed = process.argv.includes('--recording');
const playOnly = process.argv.includes('--play-only');
const afterRecording = process.argv.includes('--after-recording') || playOnly;
const afterImage = process.argv.includes('--after-image') || recordingResumed || afterRecording;

const sdk = process.env.ANDROID_HOME;
const device = process.env.AI_NOTES_ANDROID_SERIAL;
const fixture = process.env.AI_NOTES_MEDIA_FIXTURE;
assert(sdk && device && fixture, 'Set ANDROID_HOME, AI_NOTES_ANDROID_SERIAL and AI_NOTES_MEDIA_FIXTURE');
assert.equal(device, 'emulator-5560', 'This acceptance script is only allowed on the separate media emulator');
const exec = promisify(execFile);
const adb = (...args) => exec(join(sdk, 'platform-tools/adb'), ['-s', device, ...args], { timeout: 60_000 });
// Recorder time updates keep accessibility non-idle; the official SDK CLI supports --no-idle.
async function liveScreen() {
  const result = await exec(join(sdk, 'cmdline-tools/latest/bin/android'), ['--no-metrics', `--sdk=${sdk}`, 'layout', `--device=${device}`, '--flat', '--no-idle'], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
  const windows = JSON.parse(result.stdout);
  return { raw: result.stdout, nodes: windows.find(window => window.type === 'APPLICATION' && window.active)?.content ?? [] };
}
async function liveWait(text) {
  const end = Date.now() + 20_000;
  do { if ((await liveScreen()).raw.includes(text)) return; } while (Date.now() < end);
  throw new Error(`Live recording screen missing ${text}`);
}
async function livePlaybackProgress() {
  const end = Date.now() + 20_000;
  do {
    const screen = await liveScreen();
    for (const node of screen.nodes) {
      const progress = (node.text ?? '').match(/^(\d+) \/ (\d+) 秒$/);
      if (progress && Number(progress[1]) >= 2 && Number(progress[2]) >= Number(progress[1])) return;
    }
  } while (Date.now() < end);
  throw new Error('Audio playback did not advance to at least 2 seconds within 20 seconds');
}
async function liveTap(pattern, direction) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const screen = await liveScreen();
    const node = screen.nodes.find(node => pattern.test(node['content-desc'] ?? node.text ?? ''));
    const box = node?.bounds?.match(/-?\d+/g)?.map(Number);
    if (box && box[1] >= 132 && box[3] <= 2274 && box[3] > box[1]) { await adb('shell', 'input', 'tap', String(Math.round((box[0] + box[2]) / 2)), String(Math.round((box[1] + box[3]) / 2))); return; }
    const down = box ? box[1] < 132 : direction === 'down';
    await adb('shell', 'input', 'swipe', '540', down ? '650' : '1800', '540', down ? '1800' : '650', '400');
  }
  throw new Error('Live recording action not visible');
}
assert.match((await adb('emu', 'avd', 'name')).stdout, /^ai_notes_media\r?\n/);
const driver = createNativeDriver({ platform: 'android', output: process.env.AI_NOTES_MEDIA_OUTPUT ?? '/tmp/ai-notes-media-evidence' });
try {
  await driver.init();
  let current = await driver.screen();
  if (current.raw.includes('Continue')) await driver.tap('Continue');
  current = await driver.screen();
  if (current.raw.includes('Go home') && current.raw.includes('Close')) await driver.tap('Close');
  if (recordingResumed) {
    const permission = current.nodes.find(node => /while using|使用应用时|仅在使用/i.test(node.label ?? ''));
    if (permission) await driver.tap(permission.label);
  }
  let account;
  if (!resume && !afterImage) {
    await driver.wait('连接我的服务');
    account = await driver.register(4332);
    await driver.tap('新建笔记');
    await driver.fill('笔记标题', 'Native media acceptance');
    await driver.fill('笔记正文', 'Unsaved text must survive adding a photo.');
    await adb('push', fixture, '/sdcard/Pictures/media-acceptance.png');
    await adb('shell', 'am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', 'file:///sdcard/Pictures/media-acceptance.png');
    await driver.tap('添加图片');
    await driver.capture('image-picker');
    current = await driver.screen();
    const photo = current.nodes.find(node => /Photo taken|照片|media-acceptance/.test(node.a11y ?? '') && !/tab|标签/i.test(node.a11y ?? ''));
    if (!photo) { await driver.log(`PICKER LABELS ${JSON.stringify(current.nodes.map(node => node.a11y ?? node.label).filter(Boolean))}`); throw new Error('Select synthetic photo: picker has no recognized photo cell'); }
    await driver.tap(photo.a11y);
  } else if (resume) {
    assert(current.raw.includes('待保存附件'), 'Original failed draft must still be present; do not recreate it');
    await driver.capture('original-draft-before-retry');
  }
  async function readNotes() {
    if (account) return driver.api(account, '/api/notes');
    const admin = new Pool({ connectionString: 'postgres://postgres@127.0.0.1:55439/postgres' });
    const databases = await admin.query("SELECT datname FROM pg_database WHERE datname LIKE 'native_media_%'");
    await admin.end();
    const configuredDatabase = process.env.AI_NOTES_MEDIA_DATABASE;
    if (!configuredDatabase) assert.equal(databases.rows.length, 1, 'Set AI_NOTES_MEDIA_DATABASE when multiple isolated media databases exist');
    const database = configuredDatabase ?? databases.rows[0].datname;
    assert(/^native_media_[a-f0-9]+$/.test(database));
    assert(databases.rows.some(row => row.datname === database), 'Configured media database must exist');
    const pool = new Pool({ connectionString: `postgres://postgres@127.0.0.1:55439/${database}` });
    try { return (await pool.query('SELECT id,title,revision,document FROM notes')).rows; } finally { await pool.end(); }
  }
  if (!afterImage) {
    await driver.wait('待保存附件');
    await driver.capture('image-draft');
    await driver.tap('保存到云笔记'); await driver.ensureVisible('已保存到你的云服务'); await driver.wait('已保存到你的云服务');
  }
  let rows = await readNotes();
  let saved = rows.find(note => note.title === 'Native media acceptance');
  const initialSaved = { id: saved.id, revision: saved.revision };
  assert(saved.document.content.some(node => node.type === 'image'));
  assert(saved.document.content.some(node => node.content?.some(child => child.text === 'Unsaved text must survive adding a photo.')));
  if (!recordingResumed && !afterRecording) {
    await driver.tap('返回笔记列表', { direction: 'down' }); await driver.tap('Native media acceptance', { prefix: true });
    await driver.wait('含富文本或附件');
    await driver.capture('image-reopened');
    await driver.ensureVisible('添加图片');
    current = await driver.screen();
    const previewError = current.nodes.find(node => node.label?.includes('图片加载失败'));
    assert(!previewError, previewError?.label ?? 'Authenticated image preview');
    await driver.capture('private-image-loaded');
    await driver.tap('开始录音');
    current = await driver.screen();
    const permission = current.nodes.find(node => /while using|使用应用时|仅在使用/i.test(node.label ?? ''));
    if (permission) await driver.tap(permission.label);
  }
  if (!afterRecording) {
    await liveWait('正在录音');
    // A real recording is started/stopped through the native recorder. Emulator input is synthetic/silent.
    await liveTap(/^返回笔记列表$/, 'down');
    await liveWait('请先停止录音');
    await driver.capture('recording-leave-protected');
    await liveTap(/^停止录音/, 'up');
  }
  if (!playOnly) {
    await driver.wait('待保存附件');
    await driver.capture('recording-draft');
    await driver.tap('保存到云笔记'); await driver.ensureVisible('已保存到你的云服务'); await driver.wait('已保存到你的云服务');
  }
  rows = await readNotes(); saved = rows.find(note => note.id === saved.id);
  assert(saved.document.content.some(node => node.type === 'image'));
  assert(saved.document.content.some(node => node.type === 'audio'));
  await driver.tap('返回笔记列表', { direction: 'down' }); await driver.tap('Native media acceptance', { prefix: true });
  await driver.wait('含富文本或附件');
  await driver.ensureVisible('播放音频', { prefix: true });
  await driver.capture('media-reopened');
  await liveTap(/^播放 /, 'up'); await liveWait('暂停');
  await livePlaybackProgress();
  await driver.capture('media-playing');
  await liveTap(/^暂停 /, 'up');
  await liveWait('播放音频');
  await driver.capture('media-paused');
  if (playOnly) {
    const final = (await readNotes()).find(note => note.id === initialSaved.id);
    assert.deepEqual({ id: final?.id, revision: final?.revision }, initialSaved, 'Playback must not change the original note or revision');
    await driver.log(`PASS play-only: playback advanced >=2 seconds; paused; note ${initialSaved.id} revision ${initialSaved.revision} unchanged`);
  }
  await driver.log(`PASS native image selection + unsaved text + multipart save + reopen; native recorder + save + reopen. Leave protection ${afterRecording ? 'not exercised in this resume' : 'verified'}. Silent emulator recording; no model/OAuth.`);
} catch (error) { await driver.capture(`failure-${Date.now()}`).catch(() => {}); await driver.fail(error); process.exitCode = 1; }
finally { await driver.close(); }
