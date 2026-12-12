import { _electron, expect as baseExpect } from '@playwright/test';
import { cp, lstat, mkdtemp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { packagedTransferExecutable, transferDesktopData, transferEnvironment } from '../../../scripts/desktop-data.ts';
import { smokeAssertionTimeout, smokeStartupTimeout } from './smoke-launch.ts';
import type { ConversationDetail, Note } from '../../../packages/core/src/index.ts';

const root = resolve('.');
const packaged = process.env.AI_NOTES_DESKTOP_PACKAGE;
if (!packaged) throw new Error('Explicit packaged .app or Windows x64 executable required via AI_NOTES_DESKTOP_PACKAGE');
await mkdir(join(root, '.data'), { recursive: true }); await mkdir(join(root, 'test-results'), { recursive: true });
const directory = await realpath(await mkdtemp(join(root, '.data/desktop-migration-')));
const evidenceRoot = process.env.AI_NOTES_DESKTOP_TEST_OUTPUT ?? join(root, 'test-results');
await mkdir(evidenceRoot, { recursive: true });
const output = await mkdtemp(join(evidenceRoot, 'desktop-migration-'));
const source = join(directory, 'source'); const destination = join(directory, 'restored'); const backup = join(directory, 'backup');
const env = transferEnvironment(process.env);
const startupTimeout = smokeStartupTimeout(process.env.AI_NOTES_DESKTOP_TEST_ARCH, process.arch);
const expect = baseExpect.configure({ timeout: smokeAssertionTimeout(process.env.AI_NOTES_DESKTOP_TEST_ARCH, process.arch) });
const launch = (profile: string) => _electron.launch({ executablePath: packagedTransferExecutable(packaged), args: [`--user-data-dir=${profile}`], env, timeout: startupTimeout });
const checks: string[] = [];
let application: Awaited<ReturnType<typeof _electron.launch>> | undefined;
try {
  application = await launch(source);
  const page = await application.firstWindow({ timeout: startupTimeout });
  await page.getByRole('button', { name: '新建空白笔记', exact: true }).click();
  await page.getByRole('textbox', { name: '笔记标题' }).fill('迁移验收合成笔记');
  await page.getByRole('textbox', { name: '笔记正文' }).fill('跨机器保留的合成正文。');
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  const id = await page.evaluate(async () => ((await (await fetch('/api/notes')).json()) as Note[]).find(note => note.title === '迁移验收合成笔记')!.id);
  await page.getByLabel('发送给 AI 助手', { exact: true }).fill('未启用模型也应保存这条合成消息');
  await page.locator('.send-button').click();
  await expect(page.locator('.message-failure')).toContainText('AI 尚未启用');
  const data = await page.evaluate(async id => {
    const note = await (await fetch(`/api/notes/${id}`)).json();
    const memories = await fetch('/api/memories', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: '合成偏好', value: '步行游览' }) });
    if (!memories.ok) throw new Error('Synthetic memory setup failed');
    const form = new FormData(); const bytes = Array.from(Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6kEAAAAAASUVORK5CYII='), value => value.charCodeAt(0))); form.append('file', new File([Uint8Array.from(bytes)], 'fixture.png', { type: 'image/png' }));
    const upload = await fetch('/api/assets', { method: 'POST', body: form });
    if (!upload.ok) throw new Error('Synthetic asset setup failed');
    const asset = await upload.json();
    const conversations = await (await fetch('/api/conversations')).json();
    const conversation = await (await fetch(`/api/conversations/${conversations.items[0].id}`)).json();
    return { note, memory: await memories.json(), asset, bytes, conversation };
  }, id);
  await expect(transferDesktopData(['backup', '--app', packaged, '--profile', source, '--output', backup])).rejects.toThrow('Desktop transfer failed');
  expect(await page.evaluate(async id => await (await fetch(`/api/notes/${id}`)).json(), id)).toEqual(data.note);
  checks.push('active profile backup refused without stopping or changing its application');
  await application.close(); application = undefined;
  await transferDesktopData(['backup', '--app', packaged, '--profile', source, '--output', backup]);
  const manifest = JSON.parse(await readFile(join(backup, 'manifest.json'), 'utf8'));
  expect(manifest.files.every((file: { path: string }) => file.path.startsWith('postgres/') || file.path.startsWith('assets/'))).toBe(true);
  checks.push('actual packaged backup acquired the closed profile and exported only workspace files with hashes');
  const damaged = join(directory, 'damaged-backup'); const rejectedProfile = join(directory, 'rejected');
  await cp(backup, damaged, { recursive: true, errorOnExist: true, force: false });
  const assetFile = manifest.files.find((file: { path: string }) => file.path.startsWith('assets/'));
  if (!assetFile) throw new Error('Backup is missing the synthetic binary asset');
  await writeFile(join(damaged, 'workspace', assetFile.path), 'synthetic corruption');
  await expect(transferDesktopData(['restore', '--app', packaged, '--profile', rejectedProfile, '--from', damaged])).rejects.toThrow('Desktop transfer failed');
  await expect(lstat(join(rejectedProfile, 'workspace'))).rejects.toMatchObject({ code: 'ENOENT' });
  checks.push('actual packaged restore rejects a corrupted backup before creating its destination workspace');
  await transferDesktopData(['restore', '--app', packaged, '--profile', destination, '--from', backup]);
  await expect(transferDesktopData(['restore', '--app', packaged, '--profile', destination, '--from', backup])).rejects.toThrow('must not exist');
  checks.push('restore created a fresh profile and refused to overwrite it on a second invocation');
  application = await launch(destination);
  const restored = await application.firstWindow({ timeout: startupTimeout });
  await restored.locator('.note-list-item').filter({ hasText: '迁移验收合成笔记' }).click();
  await expect(restored.getByRole('textbox', { name: '笔记正文' })).toContainText('跨机器保留的合成正文。');
  const persisted = await restored.evaluate(async data => ({
    note: await (await fetch(`/api/notes/${data.note.id}`)).json(),
    memories: await (await fetch('/api/memories')).json(),
    conversation: await (await fetch(`/api/conversations/${data.conversation.conversation.id}`)).json() as ConversationDetail,
    bytes: Array.from(new Uint8Array(await (await fetch(`/api/assets/${data.asset.id}`)).arrayBuffer())),
  }), data);
  expect(persisted.note).toEqual(data.note); expect(persisted.memories).toEqual([data.memory]); expect(persisted.conversation).toEqual(data.conversation); expect(persisted.bytes).toEqual(data.bytes);
  await restored.getByRole('button', { name: '模型设置', exact: true }).click();
  await expect(restored.getByRole('dialog')).toContainText('尚未配置 DeepSeek');
  await restored.getByRole('button', { name: '关闭模型设置' }).click();
  checks.push('restored packaged UI reads identical notes, binary assets, failed conversation and confirmed memory; no model credentials migrated');
  await restored.screenshot({ path: join(output, 'restored.png'), fullPage: true });
  await writeFile(join(output, 'report.json'), JSON.stringify({ status: 'passed', packaged, source, destination, backup, checks, modelCalls: 0 }, null, 2));
  console.log(`PASS desktop migration; report: ${join(output, 'report.json')}`);
} catch (reason) {
  await application?.windows()[0]?.screenshot({ path: join(output, 'failure.png'), fullPage: true }).catch(() => undefined);
  await writeFile(join(output, 'report.json'), JSON.stringify({ status: 'failed', checks, error: reason instanceof Error ? reason.message : 'Unknown failure', source, destination, backup, modelCalls: 0 }, null, 2));
  console.error(`FAIL desktop migration; report: ${join(output, 'report.json')}`);
  throw reason;
} finally { await application?.close(); }
