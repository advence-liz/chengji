import { _electron, expect as baseExpect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

const executable = process.env.AI_NOTES_DESKTOP_PACKAGE;
if (process.platform !== 'win32' || process.arch !== 'x64' || !executable || !isAbsolute(executable) || !executable.toLowerCase().endsWith('.exe')) {
  throw new Error('Windows x64 and an absolute packaged .exe path are required');
}
const output = resolve('test-results/windows-desktop');
await mkdir(output, { recursive: true });
const profile = await mkdtemp(join(tmpdir(), 'ai-notes-windows-smoke-'));
const osVars = /^(path|systemroot|windir|userprofile|localappdata|appdata|temp|tmp|programdata|comspec)$/i;
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key, value]) => osVars.test(key) && value !== undefined)) as Record<string, string>, AI_NOTES_ENABLE_MODEL: '0', LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false', OTEL_ENABLED: 'false' };
const expect = baseExpect.configure({ timeout: 20_000 });
const title = `Windows smoke ${randomUUID().slice(0, 8)}`;
const body = '本机笔记 Windows x64';
const checks: string[] = [];
const errors: string[] = [];
let app: Awaited<ReturnType<typeof _electron.launch>> | undefined;
let page: Awaited<ReturnType<NonNullable<typeof app>['firstWindow']>> | undefined;
let status = 'failed';
try {
  const launch = () => _electron.launch({ executablePath: executable, args: [`--user-data-dir=${profile}`], env, timeout: 60_000 });
  app = await launch();
  const runtime = await app.evaluate(({ app }) => ({ packaged: app.isPackaged, platform: process.platform, arch: process.arch, executable: process.execPath }));
  expect(runtime).toMatchObject({ packaged: true, platform: 'win32', arch: 'x64' });
  expect(await realpath(runtime.executable)).toBe(await realpath(executable));
  page = await app.firstWindow({ timeout: 60_000 });
  page.on('pageerror', error => errors.push(error.message));
  await expect(page).toHaveURL('app://notes/');
  await expect.poll(() => app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(window => window.isVisible()))).toBe(true);
  await page.getByRole('button', { name: '新建空白笔记', exact: true }).click({ timeout: 20_000 });
  await expect(page.getByRole('button', { name: '退出登录', exact: true })).toHaveCount(0);
  checks.push('visible packaged Windows x64 window opened offline');
  await page.getByRole('textbox', { name: '笔记标题' }).fill(title, { timeout: 20_000 });
  await page.getByRole('textbox', { name: '笔记正文' }).fill(body, { timeout: 20_000 });
  await expect.poll(() => page!.evaluate(async ({ title, body }) => {
    const notes = await (await fetch('/api/notes')).json() as { title: string; document: { content?: { content?: { text?: string }[] }[] } }[];
    return notes.some(note => note.title === title && note.document.content?.some(block => block.content?.some(text => text.text === body)));
  }, { title, body })).toBe(true);
  checks.push('note created and saved through the packaged UI');
  const upload = async (button: string, name: string, mimeType: string, buffer: Buffer) => {
    const [chooser] = await Promise.all([
      page!.waitForEvent('filechooser', { timeout: 20_000 }),
      page!.getByRole('button', { name: button, exact: true }).click({ timeout: 20_000 }),
    ]);
    await chooser.setFiles({ name, mimeType, buffer });
  };
  await upload('插入图片', 'pixel.png', 'image/png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l4sAAAAASUVORK5CYII=', 'base64'));
  const wave = Buffer.alloc(32_044);
  wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(16000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
  wave.write('data', 36); wave.writeUInt32LE(wave.length - 44, 40);
  const transcriptionProbe = await page!.evaluate(async () => {
    const silence = new Uint8Array(16044);
    const view = new DataView(silence.buffer);
    silence.set([82, 73, 70, 70], 0); view.setUint32(4, silence.length - 8, true); silence.set([87, 65, 86, 69], 8);
    silence.set([102, 109, 116, 32], 12); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, 8000, true); view.setUint32(28, 16000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    silence.set([100, 97, 116, 97], 36); view.setUint32(40, 16000, true);
    const form = new FormData(); form.append('file', new File([silence], 'silence.wav', { type: 'audio/wav' }));
    const response = await fetch('/api/transcription', { method: 'POST', body: form });
    return { status: response.status, body: await response.json() };
  });
  expect(transcriptionProbe.status, JSON.stringify(transcriptionProbe.body)).toBe(200);
  expect(transcriptionProbe.body).toEqual({ text: '', model: expect.stringContaining('whisper-small') });
  checks.push('packaged offline Whisper model and worker transcribe a silent WAV without remote API, Docker or host ffmpeg');
  await upload('上传录音', 'silence.wav', 'audio/wav', wave);
  await expect(page.locator('.note-prose audio')).toBeVisible();
  await expect(page.getByText('未识别到语音内容，录音已保留。', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '录制系统声音', exact: true })).toBeVisible();
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await app.close();
  app = undefined;
  page = undefined;
  app = await launch();
  page = await app.firstWindow({ timeout: 60_000 });
  page.on('pageerror', error => errors.push(error.message));
  await expect(page).toHaveURL('app://notes/');
  await page.getByText(title, { exact: true }).click({ timeout: 20_000 });
  await expect(page.getByRole('textbox', { name: '笔记标题' })).toHaveValue(title);
  await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText(body);
  const image = page.locator('.note-prose img');
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0)).toBe(true);
  const audio = page.locator('.note-prose audio');
  await expect(audio).toBeVisible();
  await audio.evaluate(async (element: HTMLAudioElement) => { await element.play(); });
  await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBeGreaterThan(0);
  await audio.evaluate((element: HTMLAudioElement) => element.pause());
  checks.push('uploaded PNG decodes and uploaded WAV playback advances after restart');
  await page.screenshot({ path: join(output, 'after-restart.png'), timeout: 15_000 });
  expect(errors).toEqual([]);
  await app.close();
  app = undefined;
  checks.push('note title and body survived full app restart');
  status = 'passed';
} catch (error) {
  await page?.screenshot({ path: join(output, 'failure.png'), timeout: 5_000 }).catch(() => undefined);
  throw error;
} finally {
  try { await app?.close(); }
  finally { await writeFile(join(output, 'report.json'), JSON.stringify({ status, executable, platform: process.platform, arch: process.arch, checks, rendererErrors: errors, modelCalls: 0 }, null, 2)); }
}
console.log(`PASS Windows x64 packaged UI: ${checks.join('; ')}`);
