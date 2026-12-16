import { _electron, expect as baseExpect, type Locator } from '@playwright/test';
import type { DownloadItem, Event as ElectronEvent } from 'electron';
import electron from 'electron';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncEntry } from '@napi-rs/keyring';
import { smokeAssertionTimeout, smokeStartupTimeout } from './smoke-launch.ts';
import type { Asset, ConversationDetail, Note } from '../../../packages/core/src/index.ts';

type NativeExportDownload = { state: string; filename: string; mime: string; bytes: number; url: string; path: string };
declare global { var aiNotesNativeExportDownload: Promise<NativeExportDownload> | undefined; }
async function downloadNativeExport(application: Awaited<ReturnType<typeof _electron.launch>>, control: Locator, filename: string) {
  const href = await control.getAttribute('href');
  if (!href) throw new Error('Export control has no download URL');
  const expectedURL = new URL(href, 'app://notes/').href;
  await application.evaluate(({ session }, { filename, expectedURL }) => {
    globalThis.aiNotesNativeExportDownload = new Promise(resolve => {
      let settled = false; let captured: DownloadItem | undefined;
      const handlers = {
        finish(result: NativeExportDownload) {
          if (settled) return; settled = true; clearTimeout(timer);
          session.defaultSession.removeListener('will-download', handlers.capture); resolve(result);
        },
        capture(_event: ElectronEvent, item: DownloadItem) {
          if (item.getURL() !== expectedURL) return;
          captured = item; item.setSavePath(filename);
          item.once('done', (_event, state) => handlers.finish({ state, filename: item.getFilename(), mime: item.getMimeType(), bytes: item.getReceivedBytes(), url: item.getURL(), path: item.getSavePath() }));
        },
      };
      const timer = setTimeout(() => {
        captured?.cancel();
        handlers.finish({ state: 'timeout', filename: '', mime: '', bytes: 0, url: expectedURL, path: filename });
      }, 30_000);
      session.defaultSession.on('will-download', handlers.capture);
    });
  }, { filename, expectedURL });
  await control.click();
  const result = await application.evaluate(() => globalThis.aiNotesNativeExportDownload);
  if (!result) throw new Error('Native export capture was not initialized');
  expect(result.state).toBe('completed'); expect(result.url).toBe(expectedURL); expect(result.path).toBe(filename);
  return result;
}

const root = resolve('.');
await mkdir(join(root, 'test-results'), { recursive: true });
await mkdir(join(root, '.data'), { recursive: true });
const output = await mkdtemp(join(root, 'test-results/desktop-standalone-'));
const directory = await mkdtemp(join(root, '.data/desktop-standalone-'));
const profile = join(directory, 'profile');
const appendMode = process.argv.includes('--append');
const exportsMode = process.argv.includes('--exports');
const keychainModel = process.argv.includes('--keychain-model');
if (keychainModel && ['--model', '--append', '--credentials'].some(mode => process.argv.includes(mode))) throw new Error('--keychain-model must run separately from other model or credential modes');
const paid = process.argv.includes('--model') || appendMode || keychainModel;
if (exportsMode && paid) throw new Error('--exports is a nonpaid acceptance mode and cannot be combined with paid modes');
if (paid && !process.env.DEEPSEEK_API_KEY) throw new Error('本轮模型验收需要已授权的 DEEPSEEK_API_KEY 环境变量');
const packaged = process.env.AI_NOTES_DESKTOP_PACKAGE;
if (keychainModel && !packaged) throw new Error('--keychain-model requires an explicit packaged macOS .app');
const credential = keychainModel ? new AsyncEntry('app.ainotes.desktop', `deepseek:${createHash('sha256').update(profile).digest('hex')}`) : undefined;
const startupTimeout = smokeStartupTimeout(process.env.AI_NOTES_DESKTOP_TEST_ARCH, process.arch);
const inferenceTimeout = Math.max(startupTimeout, 90_000);
const expect = baseExpect.configure({ timeout: smokeAssertionTimeout(process.env.AI_NOTES_DESKTOP_TEST_ARCH, process.arch) });
const options = {
  executablePath: packaged ? join(packaged, 'Contents/MacOS/Chengji') : electron as unknown as string,
  args: [`--user-data-dir=${profile}`, '--use-fake-device-for-media-stream', ...(packaged ? [] : [join(root, 'apps/desktop/dist/main.mjs')])],
  env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', AI_NOTES_ENABLE_MODEL: paid ? '1' : '0', ...(paid && !keychainModel ? { DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY! } : {}), LANGSMITH_TRACING: 'false', LANGSMITH_TRACING_V2: 'false', LANGCHAIN_TRACING_V2: 'false', OTEL_ENABLED: 'false', LANGSMITH_OTEL_ENABLED: 'false', LANGCHAIN_OTEL_ENABLED: 'false' },
  timeout: startupTimeout,
};
const checks: string[] = [];
const errors: string[] = [];
let noteId = '';
let assetId = '';
let conversationId = '';
let libraryId = '';
const title = `独立桌面 ${randomUUID().slice(0, 8)}`;
let application: Awaited<ReturnType<typeof _electron.launch>> | undefined;
let failure: unknown;
let credentialCleaned = false;
try {
  application = await _electron.launch(options);
  let page = await application.firstWindow({ timeout: startupTimeout });
  page.on('pageerror', error => errors.push(keychainModel ? 'renderer-error' : error.message));
  if (keychainModel) {
    expect(await application.evaluate(() => Boolean(process.env.DEEPSEEK_API_KEY))).toBe(false);
    checks.push('fresh packaged process starts with no model key in its environment');
  }
  await expect(page).toHaveURL('app://notes/');
  await page.getByRole('button', { name: '新建空白笔记', exact: true }).click();
  await expect(page.getByRole('button', { name: '退出登录', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => ({ require: typeof window.require, process: typeof window.process }))).toEqual({ require: 'undefined', process: 'undefined' });
  checks.push('bundled UI opens without login, external API, Docker or renderer Node access');
  await page.getByRole('textbox', { name: '笔记标题' }).fill(title);
  await page.getByRole('textbox', { name: '笔记正文' }).fill('本机独立保存，原始内容。');
  await expect.poll(async () => page.evaluate(async value => {
    const notes = await (await fetch('/api/notes')).json() as Note[];
    return notes.find(note => note.title === value)?.document;
  }, title)).toMatchObject({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '本机独立保存，原始内容。' }] }] });
  noteId = await page.evaluate(async value => ((await (await fetch('/api/notes')).json()) as Note[]).find(note => note.title === value)!.id, title);
  const uploaded = await page.evaluate(async () => {
    const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6kEAAAAAASUVORK5CYII='), value => value.charCodeAt(0));
    const form = new FormData(); form.append('file', new File([bytes], 'local.png', { type: 'image/png' }));
    const response = await fetch('/api/assets', { method: 'POST', body: form });
    return { status: response.status, value: await response.json() as Asset, bytes: Array.from(bytes) };
  });
  expect(uploaded.status).toBe(201); assetId = uploaded.value.id;
  expect(await page.evaluate(async id => Array.from(new Uint8Array(await (await fetch(`/api/assets/${id}`)).arrayBuffer())), assetId)).toEqual(uploaded.bytes);
  checks.push('notes and binary multipart assets persist through the app protocol');
  const stream='BT /F1 12 Tf 72 720 Td (Packaged document budget 7319) Tj ET';
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
  let pdf='%PDF-1.4\n'; const offsets=[0];
  objects.forEach((object,index) => { offsets.push(pdf.length); pdf+=`${index+1} 0 obj\n${object}\nendobj\n`; });
  const xref=pdf.length;
  pdf+=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10,'0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  await page.getByRole('button',{name:'资料库',exact:true}).click();
  await page.getByLabel('选择资料文件',{exact:true}).setInputFiles({name:'packaged.pdf',mimeType:'application/pdf',buffer:Buffer.from(pdf)});
  await page.getByRole('button',{name:'预览资料 packaged.pdf',exact:true}).click();
  await expect(page.locator('.library-text')).toContainText('Packaged document budget 7319');
  const libraryFile=await page.evaluate(async () => (await (await fetch('/api/library/files?q=7319')).json()).items[0]);
  libraryId=libraryFile.id;
  expect(libraryFile.extraction).toBe('ready');
  expect(await page.evaluate(async id => await (await fetch(`/api/library/files/${id}/content`)).text(),libraryId)).toBe(pdf);
  await page.screenshot({path:join(output,'library-parsed.png'),fullPage:true});
  if (exportsMode) {
    const text = '中文导出验收：杭州出发，京都旅行预算7319元。\n第二行：保留中文、标点和原文内容。';
    await page.getByLabel('选择资料文件', { exact: true }).setInputFiles({ name: '中文导出验收.txt', mimeType: 'text/plain', buffer: Buffer.from(text) });
    await page.getByRole('button', { name: '预览资料 中文导出验收.txt', exact: true }).click();
    await expect(page.locator('.library-text')).toContainText('京都旅行预算7319元');
    const original = await page.evaluate(async () => (await (await fetch('/api/library/files?q=京都旅行预算')).json()).items[0]);
    expect(original.extraction).toBe('ready');
    for (const format of ['docx', 'pdf'] as const) {
      const control = page.getByRole('link', { name: `导出 ${format.toUpperCase()}`, exact: true });
      await expect(control).toHaveAttribute('href', `/api/library/files/${original.id}/export?format=${format}&revision=${original.revision}`);
      const filename = join(output, `中文导出验收.${format}`);
      const download = await downloadNativeExport(application, control, filename);
      expect(download.filename).toBe(`中文导出验收.${format}`);
      expect(download.mime).toBe(format === 'pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      const bytes = await readFile(filename);
      expect(bytes.length).toBe(download.bytes); expect(bytes.length).toBeGreaterThan(0); expect(bytes.length).toBeLessThanOrEqual(16 * 1024 * 1024);
      if (format === 'docx') {
        expect(bytes.subarray(0, 2).toString()).toBe('PK');
        const { extractRawText } = await import('mammoth');
        const extracted = await extractRawText({ buffer: bytes });
        expect(extracted.value).toContain('中文导出验收：杭州出发，京都旅行预算7319元。');
        expect(extracted.value).toContain('第二行：保留中文、标点和原文内容。');
      } else {
        expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
        const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
        const task = getDocument({ data: new Uint8Array(bytes), disableFontFace: true, useWorkerFetch: false });
        try {
          const document = await task.promise; const content: string[] = [];
          for (let number = 1; number <= document.numPages; number++) {
            const page = await document.getPage(number); const result = await page.getTextContent();
            content.push(result.items.flatMap(item => 'str' in item ? [item.str] : []).join(''));
          }
          expect(content.join('')).toContain('中文导出验收：杭州出发，京都旅行预算7319元。');
          expect(content.join('')).toContain('第二行：保留中文、标点和原文内容。');
        } finally { await task.destroy(); }
      }
      checks.push(`packaged ${format.toUpperCase()} actual library link downloads ${bytes.length} bytes, Chinese text verified; SHA-256 ${createHash('sha256').update(bytes).digest('hex')}`);
    }
    expect(await page.evaluate(async id => await (await fetch(`/api/library/files/${id}`)).json(), original.id)).toMatchObject({ text, revision: original.revision });
    await page.screenshot({ path: join(output, 'chinese-exports.png'), fullPage: true });
  }
  await page.evaluate(async () => {
    for (const [title, text] of [['离线旅行预算', '选择青年旅舍和公交，提前买特价车票，可以控制旅游预算。'], ['离线账户安全', '登录需要校验密码和身份验证，保护账户安全。']]) {
      const response = await fetch('/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title, document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } }) });
      if (response.status !== 201) throw new Error('Semantic fixture could not be created');
    }
  });
  await page.getByRole('button', { name: '语义搜索', exact: true }).click();
  await page.getByRole('textbox', { name: '搜索资料', exact: true }).fill('这次出行我不想花太多钱');
  await expect(page.locator('.library-semantic-hit').first()).toHaveAccessibleName('打开语义来源 离线旅行预算', { timeout: startupTimeout });
  await expect(page.locator('.library-semantic-status')).toContainText('multilingual-minilm-q8');
  await page.screenshot({ path: join(output, 'offline-semantic.png'), fullPage: true });
  await page.getByRole('button', { name: '打开语义来源 离线旅行预算', exact: true }).click();
  await expect(page.locator('.workspace-source-preview')).toContainText('控制旅游预算');
  await expect(page.getByRole('textbox', { name: '笔记标题' })).toHaveValue(title);
  await page.getByRole('button', { name: '另行打开当前笔记', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '笔记标题' })).toHaveValue('离线旅行预算');
  checks.push('packaged offline tokenizer and native ONNX model retrieve a Chinese paraphrase, preview its exact source without changing the editor, and open the current note only on explicit action without paid model configuration');
  const scriptResult=await application.evaluate(async ({app}) => {
    const {Worker}=process.getBuiltinModule('node:worker_threads');
    const {join}=process.getBuiltinModule('node:path');
    const worker=new Worker(join(app.getAppPath(),'script-sandbox-worker.cjs'),{workerData:{code:'(input)=>{emitFile("result.csv","text/csv","total\\n"+input.total);return {total:input.total,process:typeof process,fetch:typeof fetch}}',inputJson:JSON.stringify({total:42})},env:{}});
    return await new Promise<{valueJson:string;files:{name:string;mime:string;text:string}[]}>((resolve,reject) => {
      const timeout=setTimeout(() => { void worker.terminate(); reject(new Error('Packaged sandbox worker timed out')); },10000);
      worker.once('message',message => { clearTimeout(timeout); void worker.terminate(); resolve(message); });
      worker.once('error',error => { clearTimeout(timeout); reject(error); });
    });
  });
  expect(JSON.parse(scriptResult.valueJson)).toEqual({total:42,process:'undefined',fetch:'undefined'});
  expect(scriptResult.files).toEqual([{name:'result.csv',mime:'text/csv',text:'total\n42'}]);
  checks.push('packaged document extraction worker reads a real PDF through the library UI and packaged QuickJS worker executes without host process or network access');
  const transcriptionProbe = await page.evaluate(async () => {
    const wave = new Uint8Array(16044);
    const view = new DataView(wave.buffer);
    wave.set([82, 73, 70, 70], 0); view.setUint32(4, wave.length - 8, true); wave.set([87, 65, 86, 69], 8);
    wave.set([102, 109, 116, 32], 12); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, 8000, true); view.setUint32(28, 16000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    wave.set([100, 97, 116, 97], 36); view.setUint32(40, 16000, true);
    const form = new FormData(); form.append('file', new File([wave], 'silence.wav', { type: 'audio/wav' }));
    const response = await fetch('/api/transcription', { method: 'POST', body: form });
    return { status: response.status, body: await response.json() };
  });
  expect(transcriptionProbe.status, JSON.stringify(transcriptionProbe.body)).toBe(200);
  expect(transcriptionProbe.body).toEqual({ text: '', model: expect.stringContaining('whisper-small') });
  const inferenceProbe = await page.evaluate(async () => {
    const rate = 16000, frames = rate;
    const wave = new Uint8Array(44 + frames * 2);
    const view = new DataView(wave.buffer);
    wave.set([82, 73, 70, 70], 0); view.setUint32(4, wave.length - 8, true); wave.set([87, 65, 86, 69], 8);
    wave.set([102, 109, 116, 32], 12); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    wave.set([100, 97, 116, 97], 36); view.setUint32(40, frames * 2, true);
    for (let index = 0; index < frames; index += 1) view.setInt16(44 + index * 2, Math.round(Math.sin(2 * Math.PI * 440 * index / rate) * 0.3 * 32767), true);
    const form = new FormData(); form.append('file', new File([wave], 'tone.wav', { type: 'audio/wav' }));
    const response = await fetch('/api/transcription', { method: 'POST', body: form });
    return { status: response.status, body: await response.json() };
  });
  expect(inferenceProbe.status, JSON.stringify(inferenceProbe.body)).toBe(200);
  expect(typeof inferenceProbe.body.text).toBe('string');
  expect(inferenceProbe.body.text.length).toBeGreaterThan(0);
  checks.push('packaged offline Whisper model loads and performs silent and non-silent native inference without remote API, Docker or host ffmpeg');
  await page.getByRole('button', { name: '新建笔记', exact: true }).click();
  await page.getByRole('textbox', { name: '笔记标题' }).fill(`${title} 媒体`);
  const [imageChooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: startupTimeout }),
    page.getByRole('button', { name: '插入图片', exact: true }).click({ timeout: startupTimeout }),
  ]);
  await imageChooser.setFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l4sAAAAASUVORK5CYII=', 'base64') });
  await expect.poll(() => page.locator('.note-prose img').evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
  const wave = Buffer.alloc(16044);
  wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(16000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
  wave.write('data', 36); wave.writeUInt32LE(16000, 40);
  const [audioChooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: startupTimeout }),
    page.getByRole('button', { name: '上传录音', exact: true }).click({ timeout: startupTimeout }),
  ]);
  await audioChooser.setFiles({ name: 'silence.wav', mimeType: 'audio/wav', buffer: wave });
  const audio = page.locator('.note-prose audio');
  await expect(audio).toBeVisible();
  await audio.evaluate(async (element: HTMLAudioElement) => { await element.play(); });
  await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBeGreaterThan(0);
  await audio.evaluate((element: HTMLAudioElement) => element.pause());
  await expect(page.getByText('未识别到语音内容，录音已保留。', { exact: true })).toBeVisible({ timeout: startupTimeout });
  await page.locator('.note-audio-block').getByRole('button', { name: '转写录音', exact: true }).click();
  await expect(page.getByText('未识别到语音内容，原有内容未修改。', { exact: true })).toBeVisible({ timeout: startupTimeout });
  await expect(page.getByRole('button', { name: '录制系统声音', exact: true })).toBeVisible();
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  checks.push('bundled editor displays an uploaded image, actually plays uploaded WAV audio, keeps silence without fabricated text after in-app decoding and manual asset retranscription, and exposes desktop system-audio capture');
  await page.getByRole('button', { name: '新建笔记', exact: true }).click();
  await page.getByRole('textbox', { name: '笔记标题' }).fill(`${title} 录音`);
  await page.getByRole('button', { name: '开始录音', exact: true }).click();
  await expect(page.getByRole('button', { name: /^结束录音 0:0[1-9]/ })).toBeVisible({ timeout: startupTimeout });
  await page.getByRole('button', { name: /^结束录音/ }).click();
  await expect(page.getByText('录音已停止，尚未上传', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '保存到笔记', exact: true }).click();
  const recordedAudio = page.locator('.note-prose audio');
  await expect(recordedAudio).toBeVisible();
  await expect(page.getByRole('button', { name: '录制系统声音', exact: true })).toBeEnabled({ timeout: inferenceTimeout });
  const recordingAlerts = await page.locator('[role=alert]').allInnerTexts();
  expect(recordingAlerts.filter(text => text.includes('转写失败'))).toEqual([]);
  const recordingBody = await page.getByRole('textbox', { name: '笔记正文' }).innerText();
  if (!recordingBody.includes('转写：')) await expect(page.getByText('未识别到语音内容，录音已保留。', { exact: true })).toBeVisible();
  await recordedAudio.evaluate(async (element: HTMLAudioElement) => { await element.play(); });
  await expect.poll(() => recordedAudio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBeGreaterThan(0);
  await recordedAudio.evaluate((element: HTMLAudioElement) => element.pause());
  checks.push('packaged microphone capture, WAV preparation and offline transcription complete through the real Electron media permission path');
  await page.keyboard.press('ControlOrMeta+k');
  const lookup = page.getByRole('dialog', { name: '快速查找笔记' });
  const search = lookup.getByRole('combobox', { name: '搜索所有笔记' });
  await expect(search).toBeFocused();
  await search.fill(title);
  await expect(lookup.getByRole('option', { name: title, exact: true })).toHaveAttribute('aria-selected', 'true');
  await search.press('Enter');
  await expect(lookup).toBeHidden();
  await expect(page.getByRole('textbox', { name: '笔记标题' })).toHaveValue(title);
  checks.push('keyboard note lookup ranks the exact title first through the app protocol and opens the local note');
  const network = await page.evaluate(async () => {
    try { await fetch('http://127.0.0.1:4340/api/health'); return 'unexpected access'; } catch { return 'blocked'; }
  });
  expect(network).toBe('blocked');
  checks.push('renderer cannot fall back to retained loopback services');
  await page.getByRole('button', { name: '模型设置', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText(paid && !keychainModel ? 'DeepSeek 已配置' : '尚未配置 DeepSeek');
  await expect(page.getByLabel('DeepSeek API Key', { exact: true })).toHaveValue('');
  await page.screenshot({ path: join(output, 'model-settings.png') });
  if (keychainModel) {
    await expect(page.getByLabel('DeepSeek API Key', { exact: true })).toHaveAttribute('type', 'password');
    await page.getByLabel('DeepSeek API Key', { exact: true }).fill(process.env.DEEPSEEK_API_KEY!);
    await page.getByRole('button', { name: '保存到系统钥匙串', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('DeepSeek 已配置');
    await expect(page.getByLabel('DeepSeek API Key', { exact: true })).toHaveValue('');
    checks.push('settings password input saves the authorized key and clears its value before any further screenshot');
    await application.close(); application = undefined;
    application = await _electron.launch(options);
    expect(await application.evaluate(() => Boolean(process.env.DEEPSEEK_API_KEY))).toBe(false);
    page = await application.firstWindow({ timeout: startupTimeout });
    page.on('pageerror', () => errors.push('renderer-error'));
    await page.getByRole('button', { name: '模型设置', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('DeepSeek 已配置');
    await expect(page.getByLabel('DeepSeek API Key', { exact: true })).toHaveValue('');
    await page.getByRole('button', { name: '关闭模型设置' }).click();
    await page.locator('.note-list-item').filter({ has: page.locator('.note-item-title', { hasText: new RegExp(`^${title}$`) }) }).click();
    checks.push('real key entered through settings, saved to OS Keychain, masked and loaded after a complete restart without environment key injection');
  } else await page.getByRole('button', { name: '关闭模型设置' }).click();
  await page.getByRole('button', { name: '个人记忆', exact: true }).click();
  await page.getByLabel('记忆名称', { exact: true }).fill('出发地');
  await page.getByLabel('记忆内容', { exact: true }).fill('杭州');
  await page.getByRole('button', { name: '添加记忆', exact: true }).click();
  await expect(page.getByRole('heading', { name: '出发地', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '返回当前对话', exact: true }).click();
  if (appendMode) {
    const original = await page.evaluate(async id => await (await fetch(`/api/notes/${id}`)).json() as Note, noteId);
    await page.getByLabel('发送给 AI 助手', { exact: true }).fill('补充一项安排：周六下午两点参观博物馆，预算100元。请整理成一小段新内容，自动追加到这篇笔记，不要重复或替换我的原始内容。');
    await page.locator('.send-button').click();
    await expect(page.getByText('已追加到笔记', { exact: true })).toBeVisible({ timeout: 100_000 });
    await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('原始内容');
    await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('博物馆');
    await expect(page.getByRole('button', { name: '确认应用', exact: true })).toHaveCount(0);
    const appended = await page.evaluate(async id => await (await fetch(`/api/notes/${id}`)).json() as Note, noteId);
    expect(appended.title).toBe(original.title);
    expect(appended.document.content?.slice(0, original.document.content!.length)).toEqual(original.document.content);
    expect(appended.revision).toBe(original.revision + 1);
    await page.screenshot({ path: join(output, 'automatic-append.png'), fullPage: true });
    await page.reload();
    await page.locator('.note-list-item').filter({ has: page.locator('.note-item-title', { hasText: new RegExp(`^${title}$`) }) }).click();
    await expect(page.getByText('已追加到笔记', { exact: true })).toBeVisible();
    expect(await page.evaluate(async id => await (await fetch(`/api/notes/${id}`)).json() as Note, noteId)).toEqual(appended);
    await page.getByLabel('发送给 AI 助手', { exact: true }).fill('不满意，撤回你刚才追加的那一段，保留我的原始内容。');
    await page.locator('.send-button').click();
    await expect(page.getByText('已撤回', { exact: true }).first()).toBeVisible({ timeout: 100_000 });
    await expect(page.locator('.conversation-running')).toHaveCount(0, { timeout: 100_000 });
    await expect(page.getByRole('textbox', { name: '笔记正文' })).not.toContainText('博物馆');
    const undone = await page.evaluate(async id => await (await fetch(`/api/notes/${id}`)).json() as Note, noteId);
    expect(undone.document).toEqual(original.document);
    expect(undone.title).toBe(original.title);
    expect(undone.revision).toBe(appended.revision + 1);
    const detail = await page.evaluate(async () => {
      const list = await (await fetch('/api/conversations')).json() as { items: { id: string }[] };
      return await (await fetch(`/api/conversations/${list.items[0].id}`)).json() as ConversationDetail;
    });
    conversationId = detail.conversation.id;
    expect(detail.messages).toHaveLength(4);
    expect(detail.messages[1].noteChange).toMatchObject({ kind: 'append', undoneBy: detail.messages[3].id });
    expect(detail.messages[3].noteChange).toMatchObject({ kind: 'undo', undoOf: detail.messages[1].id });
    checks.push('real DeepSeek automatically appends new content, keeps original title/body, reloads without duplicate writes and undoes only that append on a natural-language request');
    await page.screenshot({ path: join(output, 'natural-language-undo.png'), fullPage: true });
  } else if (paid) {
    await page.getByLabel('发送给 AI 助手', { exact: true }).fill('先调用 search_personal_memories 查询我的出发地，再调用 propose_note_changes 将当前笔记正文完整替换为一段“从杭州出发，周六参观博物馆。”，标题保持不变。只生成建议，等待我确认。');
    await page.locator('.send-button').click();
    await expect.poll(() => page.evaluate(async () => (await (await fetch('/api/conversations')).json()).items.length)).toBe(1);
    await page.reload();
    await page.locator('.note-list-item').filter({ has: page.locator('.note-item-title', { hasText: new RegExp(`^${title}$`) }) }).click();
    await expect(page.locator('.conversation-proposal')).toContainText('待你确认', { timeout: 100_000 });
    const original = await page.evaluate(async id => (await (await fetch(`/api/notes/${id}`)).json()) as Note, noteId);
    expect(JSON.stringify(original.document)).toContain('原始内容');
    await page.locator('.conversation-proposal').getByRole('button', { name: '确认应用', exact: true }).click();
    await expect(page.getByRole('textbox', { name: '笔记正文' })).toContainText('从杭州出发');
    const details = await page.evaluate(async () => {
      const list = await (await fetch('/api/conversations')).json() as { items: { id: string }[] };
      return await (await fetch(`/api/conversations/${list.items[0].id}`)).json() as ConversationDetail;
    });
    conversationId = details.conversation.id;
    expect(details.messages.at(-1)?.status).toBe('completed');
    expect(details.messages.at(-1)?.businessResults?.some(result => result.tool === 'search_personal_memories')).toBe(true);
    checks.push('real DeepSeek local Agent searches confirmed memory and proposes an edit, applied only after UI confirmation');
  } else {
    await page.getByLabel('发送给 AI 助手', { exact: true }).fill('离线时保留这条消息');
    await page.locator('.send-button').click();
    await expect(page.locator('.message-failure')).toContainText('AI 尚未启用');
    checks.push('disabled model retains the failed conversation without fabricating a reply');
  }
  await page.screenshot({ path: join(output, 'workspace.png'), fullPage: true });
  expect(errors).toEqual([]);
  await application.close(); application = undefined;
  application = await _electron.launch(options);
  const restarted = await application.firstWindow({ timeout: startupTimeout });
  if (keychainModel) restarted.on('pageerror', () => errors.push('renderer-error'));
  await restarted.locator('.note-list-item').filter({ has: restarted.locator('.note-item-title', { hasText: new RegExp(`^${title} 媒体$`) }) }).click();
  await expect.poll(() => restarted.locator('.note-prose img').evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
  await restarted.locator('.note-prose audio').evaluate(async (element: HTMLAudioElement) => { await element.play(); });
  await expect.poll(() => restarted.locator('.note-prose audio').evaluate((element: HTMLAudioElement) => element.currentTime)).toBeGreaterThan(0);
  await restarted.locator('.note-prose audio').evaluate((element: HTMLAudioElement) => element.pause());
  await restarted.locator('.note-list-item').filter({ has: restarted.locator('.note-item-title', { hasText: new RegExp(`^${title}$`) }) }).click();
  await expect(restarted.getByRole('textbox', { name: '笔记正文' })).toContainText(paid && !appendMode ? '从杭州出发' : '原始内容');
  expect(await restarted.evaluate(async id => (await fetch(`/api/assets/${id}`)).status, assetId)).toBe(200);
  expect(await restarted.evaluate(async () => (await (await fetch('/api/memories')).json()).some((memory: { key: string; value: string }) => memory.key === '出发地' && memory.value === '杭州'))).toBe(true);
  if (paid) expect(await restarted.evaluate(async id => (await (await fetch(`/api/conversations/${id}/working-state`)).json()).recent.length, conversationId)).toBeGreaterThanOrEqual(2);
  expect(await restarted.evaluate(async id => (await (await fetch(`/api/library/files/${id}`)).json()).text,libraryId)).toContain('Packaged document budget 7319');
  checks.push('process restart restores notes, assets, imported document originals, confirmed personal memories and conversation state');
  await restarted.screenshot({ path: join(output, 'after-restart.png'), fullPage: true });
  if (keychainModel) {
    expect(await application.evaluate(() => Boolean(process.env.DEEPSEEK_API_KEY))).toBe(false);
    await restarted.getByRole('button', { name: '模型设置', exact: true }).click();
    await expect(restarted.getByRole('dialog')).toContainText('DeepSeek 已配置');
    await restarted.getByRole('button', { name: '移除密钥并停用 AI', exact: true }).click();
    await expect(restarted.getByRole('dialog')).toContainText('尚未配置 DeepSeek');
    await expect(restarted.getByLabel('DeepSeek API Key', { exact: true })).toHaveValue('');
    await application.close(); application = undefined;
    application = await _electron.launch(options);
    expect(await application.evaluate(() => Boolean(process.env.DEEPSEEK_API_KEY))).toBe(false);
    const disabled = await application.firstWindow({ timeout: startupTimeout });
    disabled.on('pageerror', () => errors.push('renderer-error'));
    await disabled.getByRole('button', { name: '模型设置', exact: true }).click();
    await expect(disabled.getByRole('dialog')).toContainText('尚未配置 DeepSeek');
    await expect(disabled.getByLabel('DeepSeek API Key', { exact: true })).toHaveValue('');
    await disabled.getByRole('button', { name: '关闭模型设置' }).click();
    await disabled.locator('.note-list-item').filter({ has: disabled.locator('.note-item-title', { hasText: new RegExp(`^${title}$`) }) }).click();
    await expect(disabled.getByRole('textbox', { name: '笔记正文' })).toContainText('从杭州出发');
    const savedNote = await disabled.evaluate(async id => await (await fetch(`/api/notes/${id}`)).json() as Note, noteId);
    await disabled.getByLabel('发送给 AI 助手', { exact: true }).fill('移除密钥后应保留此消息并明确停用 AI');
    await disabled.locator('.send-button').click();
    await expect(disabled.locator('.message-failure')).toContainText('AI 尚未启用');
    expect(await disabled.evaluate(async id => await (await fetch(`/api/notes/${id}`)).json() as Note, noteId)).toEqual(savedNote);
    checks.push('UI removes the real Keychain credential, another restart remains unconfigured, a new turn is disabled and local notes remain readable');
    await disabled.screenshot({ path: join(output, 'keychain-removed.png'), fullPage: true });
  }
  if (process.argv.includes('--credentials')) {
    if (paid) throw new Error('合成钥匙串验收不能与真实模型验收混跑');
    await application.close(); application = undefined;
    const credentialOptions = { ...options, env: { ...options.env, AI_NOTES_ENABLE_MODEL: '1' } };
    application = await _electron.launch(credentialOptions);
    let settings = await application.firstWindow({ timeout: startupTimeout });
    await settings.getByRole('button', { name: '模型设置', exact: true }).click();
    await expect(settings.getByRole('dialog')).toContainText('尚未配置 DeepSeek');
    await settings.getByLabel('DeepSeek API Key', { exact: true }).fill(`synthetic-${randomUUID()}`);
    await settings.getByRole('button', { name: '保存到系统钥匙串', exact: true }).click();
    await expect(settings.getByRole('dialog')).toContainText('DeepSeek 已配置');
    await expect(settings.getByLabel('DeepSeek API Key', { exact: true })).toHaveValue('');
    await application.close(); application = undefined;
    application = await _electron.launch(credentialOptions);
    settings = await application.firstWindow({ timeout: startupTimeout });
    await settings.getByRole('button', { name: '模型设置', exact: true }).click();
    await expect(settings.getByRole('dialog')).toContainText('DeepSeek 已配置');
    await expect(settings.getByLabel('DeepSeek API Key', { exact: true })).toHaveValue('');
    await settings.getByRole('button', { name: '移除密钥并停用 AI', exact: true }).click();
    await expect(settings.getByRole('dialog')).toContainText('尚未配置 DeepSeek');
    await application.close(); application = undefined;
    application = await _electron.launch(credentialOptions);
    settings = await application.firstWindow({ timeout: startupTimeout });
    await settings.getByRole('button', { name: '模型设置', exact: true }).click();
    await expect(settings.getByRole('dialog')).toContainText('尚未配置 DeepSeek');
    checks.push('isolated synthetic OS Keychain save, masked input, process restart read and durable removal; zero model calls');
  }
  expect(errors).toEqual([]);
} catch (reason) {
  if (keychainModel) failure = new Error('Keychain model acceptance failed; credential diagnostics are intentionally omitted');
  else {
    failure = reason;
    const page = application?.windows()[0];
    if (page) {
      await page.screenshot({ path: join(output, 'failure.png'), fullPage: true }).catch(() => undefined);
      await writeFile(join(output, 'failure.html'), await page.content().catch(() => 'unavailable'));
      const diagnostic = await page.evaluate(async () => ({ text: document.body.innerText, session: await fetch('/api/auth/get-session').then(async response => ({ status: response.status, body: await response.text() })).catch(error => String(error)) })).catch(() => null);
      await writeFile(join(output, 'diagnostic.json'), JSON.stringify(diagnostic, null, 2));
    }
  }
} finally {
  try { await application?.close(); }
  catch { failure = new Error('Desktop acceptance could not close its application'); }
  if (credential) {
    try {
      await credential.deleteCredential();
      credentialCleaned = await credential.getPassword() === null;
      if (credentialCleaned) checks.push('finally verified that the dedicated profile Keychain entry is absent');
      else failure = new Error('Dedicated profile credential cleanup failed; acceptance cannot pass');
    } catch { failure = new Error('Dedicated profile credential cleanup failed; acceptance cannot pass'); }
  }
}
await writeFile(join(output, 'report.json'), JSON.stringify({ status: failure ? 'failed' : 'passed', packaged: packaged ?? null, profile, noteId, assetId, conversationId, paidModel: paid, exportsMode, appendUndo: appendMode, keychainModel, ...(keychainModel ? { environmentKeyInjected: false, credentialCleaned } : {}), checks, rendererErrors: errors, remoteService: false, dockerRequired: false, ...(failure ? { error: failure instanceof Error ? failure.message : 'Unknown failure' } : {}) }, null, 2));
console.log(`${failure ? 'FAIL' : 'PASS'} desktop standalone ${checks.length} checks; report: ${join(output, 'report.json')}`);
if (failure) throw failure;
