import assert from 'node:assert/strict';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createNativeDriver } from './native-driver.mjs';

const platform = process.env.AI_NOTES_NATIVE_PLATFORM;
const port = Number(process.env.AI_NOTES_MEDIA_PORT);
assert(['android', 'ios'].includes(platform), 'Explicitly select a dedicated test platform');
if (platform === 'android') assert(/^emulator-\d+$/.test(process.env.AI_NOTES_ANDROID_SERIAL ?? ''), 'Workspace smoke requires an explicit Android emulator; physical devices need separate HTTPS acceptance');
assert(Number.isInteger(port) && port >= 1024 && port <= 65535, 'Set AI_NOTES_MEDIA_PORT to your isolated synthetic service');
const root = resolve('test-results');
await mkdir(root, { recursive: true });
const output = await mkdtemp(`${root}/native-workspace-${platform}-`);
const driver = createNativeDriver({ platform, output });
const title = 'Native workspace acceptance';
const body = 'Current app saves this synthetic note.';
try {
  await driver.init();
  const account = await driver.register(port);
  await driver.tap('新建笔记');
  await driver.fill('笔记标题', title);
  await driver.fill('笔记正文', body);
  await driver.tap('保存到云笔记');
  await driver.wait('已保存到你的云服务');
  const rows = await driver.api(account, '/api/notes');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, title);
  assert(JSON.stringify(rows[0].document).includes(body));
  await driver.capture('saved');
  await driver.log('PASS registration, native editing, save and authenticated API readback; no model calls');
} catch (error) {
  await driver.fail(error);
  throw new Error(`Native workspace acceptance failed; see ${output}`);
} finally {
  await driver.close();
}
