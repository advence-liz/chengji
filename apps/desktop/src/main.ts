import { app, BrowserWindow, desktopCapturer, dialog, ipcMain, Menu, protocol, session, type IpcMainInvokeEvent } from 'electron';
import { fork, type ChildProcess } from 'node:child_process';
import type { RuntimeSnapshot } from '../../../packages/agent/src/runtime-config.ts';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { channels, type DirectoryBrowse, type LocalDiscoveryResult, type FileProposal, type FileRequest, type FileWorkerMessage } from './contracts.ts';
import { assertOperationId, assertRelativeFile, desktopServiceUrl, desktopWorkerEnvironment, displayMediaRequestAllowed, displayMediaStreams, parseAgentRequest, parseDiscoveryRequest, parseFileProposal, resolveBundledAsset, trustedRenderer } from './security.ts';
import { installDesktopAuth } from './auth.ts';
import { LocalRuntimeProcess } from './api-process.ts';
import { AsyncEntry } from '@napi-rs/keyring';
import { z } from 'zod';
import { backupWorkspace, restoreWorkspace } from './workspace-transfer.ts';

const transferArguments = process.argv.filter(argument => argument.startsWith('--ai-notes-workspace-'));
const transferring = transferArguments.length > 0;
const explicitProfile = process.argv.some(argument => argument === '--user-data-dir' || argument.startsWith('--user-data-dir='));
app.setName('Chengji');
// Keep the historical directory name so existing local workspaces are not silently orphaned.
if (!explicitProfile) app.setPath('userData', path.join(app.getPath('appData'), 'AI Notes'));
const here = path.dirname(fileURLToPath(import.meta.url));
const development = process.env.AI_NOTES_DESKTOP_DEV === '1';
const serviceOrigin = process.env.AI_NOTES_DESKTOP_SERVICE_URL ? desktopServiceUrl(process.env.AI_NOTES_DESKTOP_SERVICE_URL) : development ? 'http://127.0.0.1:4318' : undefined;
let localRuntime: LocalRuntimeProcess | undefined;
let modelKey: string | null = process.env.AI_NOTES_ENABLE_MODEL === '0' ? null : process.env.DEEPSEEK_API_KEY?.trim() || null;
let credentialError = '';
let workerRoot: string | undefined;
function modelEnvironment() {
  return desktopWorkerEnvironment({ AI_NOTES_ENABLE_MODEL: modelKey ? '1' : '0', AI_NOTES_MODEL_PROVIDER: 'deepseek', AI_NOTES_MODEL: 'deepseek-flash', ...(modelKey ? { DEEPSEEK_API_KEY: modelKey } : {}) });
}
const resources = path.resolve(here, 'resources');
const pending = new Map<number, { method: FileRequest['method']; resolve(value: string | FileProposal | DirectoryBrowse | LocalDiscoveryResult): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
const previews = new Map<string, FileProposal>();
const accepted = new Set<string>();
let worker: ChildProcess | undefined;
let nextId = 0;
let authorizationEpoch = 0;
let filesWindow: BrowserWindow | undefined;
let mainWindow: BrowserWindow | undefined;
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
if (serviceOrigin && !transferring) installDesktopAuth({ serviceOrigin, getWindow: () => mainWindow && !mainWindow.isDestroyed() ? mainWindow : null, registerScheme: !process.argv.includes('--local-files') });

function stopWorker() {
  worker?.kill(); worker = undefined;
  for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('本地工作区已关闭，请重新选择目录')); }
  pending.clear(); previews.clear(); accepted.clear();
}
function trusted(event: IpcMainInvokeEvent) {
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !trustedRenderer(event.senderFrame.url, serviceOrigin)) throw new Error('此窗口无权访问本地文件');
}
function request(method: FileRequest['method'], argument: unknown, runtimeSnapshot?:RuntimeSnapshot): Promise<string | FileProposal | DirectoryBrowse | LocalDiscoveryResult> {
  if (!worker?.connected) return Promise.reject(new Error('请先选择授权工作目录'));
  const cancellations = [...pending.values()].filter(item => item.method === 'cancel' || item.method === 'cancelBrowse').length;
  const cancelling = method === 'cancel' || method === 'cancelBrowse';
  if (cancelling ? cancellations >= 1 : pending.size - cancellations >= 8) return Promise.reject(new Error(cancelling ? '正在取消，请等待当前取消操作完成' : '本地文件操作过多，请等待当前操作完成'));
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('本地操作超时；写入结果可能未确定，请先重新读取文件，勿重复提交')); }, method === 'generate' || method === 'discover' ? (runtimeSnapshot?.config.interactiveBudgetMs ?? 60_000)+10_000 : 15_000);
    pending.set(id, { method, resolve, reject, timer });
    worker!.send({ id, method, argument, ...(runtimeSnapshot ? {runtimeSnapshot,requestId:randomUUID()} : {}) } satisfies FileRequest, (error) => {
      if (!error) return;
      const item = pending.get(id);
      if (item) { clearTimeout(item.timer); pending.delete(id); item.reject(error); }
    });
  });
}
function startWorker(root: string) {
  stopWorker();
  const state = path.join(app.getPath('userData'), 'file-history', createHash('sha256').update(root).digest('hex'));
  const child = fork(path.join(here, 'file-worker.mjs'), [root, state], { execPath: process.execPath, env: serviceOrigin ? desktopWorkerEnvironment(process.env) : modelEnvironment(), stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  workerRoot = root;
  worker = child;
  child.on('message', (message: FileWorkerMessage) => {
    if ('kind' in message && message.kind==='diagnostic') {
      if(worker!==child) return;
      if(localRuntime) void localRuntime.recordDiagnostic(message.requestId,message.event).catch(()=>undefined);
      else console.error(JSON.stringify({requestId:message.requestId,...message.event}));
      return;
    }
    if ('kind' in message) return;
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id); clearTimeout(item.timer);
    if (message.ok) item.resolve(message.value); else item.reject(new Error(message.error));
  });
  child.on('exit', () => { if (worker === child) stopWorker(); });
  child.on('error', () => { if (worker === child) stopWorker(); });
}
function secureWindow(width: number, height: number) {
  const win = new BrowserWindow({ width, height, minWidth: 720, minHeight: 540, backgroundColor: '#f6f8fa', webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, allowRunningInsecureContent: false } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => { if (!trustedRenderer(url, serviceOrigin)) event.preventDefault(); });
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());
  return win;
}
function openFilesWindow() {
  if (filesWindow && !filesWindow.isDestroyed()) { filesWindow.focus(); return; }
  filesWindow = secureWindow(1040, 780);
  filesWindow.on('closed', () => { filesWindow = undefined; });
  void filesWindow.loadURL('app://notes/__desktop/local-files.html');
}
function installFileHandlers() {
  ipcMain.handle(channels.chooseDirectory, async (event) => {
    trusted(event);
    if (pending.size) throw new Error('请等待或取消当前本地操作后再切换目录');
    const epoch = ++authorizationEpoch;
    const result = await dialog.showOpenDialog({ title: '仅授权此笔记目录，不授权整个电脑', properties: ['openDirectory'] });
    if (epoch !== authorizationEpoch) throw new Error('目录授权已撤销，请重新选择目录');
    if (result.canceled || !result.filePaths[0]) return null;
    startWorker(result.filePaths[0]);
    return { directory: result.filePaths[0] };
  });
  let generationRequested = false;
  let generationEpoch = 0;
  ipcMain.handle(channels.revoke, async event => {
    trusted(event); authorizationEpoch++; workerRoot = undefined; stopWorker();
  });
  ipcMain.handle(channels.browse, async (event, input: unknown) => {
    trusted(event);
    const args = z.object({ query: z.string().trim().max(200).optional(), content: z.boolean().optional() }).strict().parse(input);
    if (pending.size) throw new Error('请等待或取消当前本地操作后再浏览目录');
    return request('browse', args);
  });
  ipcMain.handle(channels.cancelBrowse, async event => { trusted(event); await request('cancelBrowse', null); });
  ipcMain.handle(channels.cancel, async (event) => { trusted(event); generationEpoch++; await request('cancel', null); });
  ipcMain.handle(channels.generate, async (event, input: unknown) => {
    trusted(event);
    const args = parseAgentRequest(input);
    if (!worker?.connected) throw new Error('请先选择授权工作目录');
    if (serviceOrigin ? process.env.AI_NOTES_ENABLE_MODEL !== '1' : !modelKey) throw new Error('AI 尚未启用：请先配置私人模型凭证；本地空间可在模型设置中配置 DeepSeek API Key');
    if (generationRequested || pending.size) throw new Error('请等待当前本地操作结束');
    generationRequested = true;
    const currentWorker = worker; const epoch=authorizationEpoch; const generation=generationEpoch;
    try {
      const runtimeSnapshot=await localRuntime?.runtimeSnapshot();
      if(currentWorker!==worker||epoch!==authorizationEpoch||generation!==generationEpoch) throw new Error('本次原文件请求已取消或授权变化');
      const answer = await dialog.showMessageBox({ type: 'warning', title: '将本次文件内容发送给模型？', message: `为 ${args.path} 生成修改提案？`, detail: `Agent 循环在本机运行，但本次文件内容、相对路径和编辑指令将发送给 ${runtimeSnapshot?.config.provider==='anthropic'?'Anthropic':runtimeSnapshot?.config.provider==='deepseek'?'DeepSeek':!serviceOrigin||process.env.AI_NOTES_MODEL_PROVIDER==='deepseek'?'DeepSeek':'Anthropic'} 模型服务；可能产生费用。不会自动修改原文件。`, buttons: ['取消', '发送并生成提案'], defaultId: 0, cancelId: 0, noLink: true });
      if (answer.response !== 1) return null;
      if (currentWorker !== worker || epoch!==authorizationEpoch || generation!==generationEpoch) throw new Error('工作区已切换或请求取消，请重新生成');
      const proposal = await request('generate', args, runtimeSnapshot) as FileProposal;
      previews.set(proposal.id, proposal); return proposal;
    } finally { generationRequested = false; }
  });
  ipcMain.handle(channels.discover, async (event, input: unknown) => {
    trusted(event);
    if (event.senderFrame?.url !== 'app://notes/__desktop/local-files.html') throw new Error('请从本机原文件工作台发起目录检索');
    const args = parseDiscoveryRequest(input);
    if (!worker?.connected) throw new Error('请先选择授权工作目录');
    if (serviceOrigin ? process.env.AI_NOTES_ENABLE_MODEL !== '1' : !modelKey) throw new Error('AI 尚未启用：请先配置私人模型凭证');
    if (generationRequested || pending.size) throw new Error('请等待当前本地操作结束');
    generationRequested = true;
    const currentWorker = worker; const epoch = authorizationEpoch; const generation = generationEpoch;
    try {
      const runtimeSnapshot=await localRuntime?.runtimeSnapshot();
      if(currentWorker!==worker||epoch!==authorizationEpoch||generation!==generationEpoch) throw new Error('本次原文件请求已取消或授权变化');
      const answer = await dialog.showMessageBox({ type: 'warning', title: '允许 Agent 检索此目录并发送选中资料给模型？', message: '仅检索当前授权目录内的 Markdown、TXT、JSON 文件。', detail: `Agent 可自主查找并读取此目录中的资料。命中的相对路径、正文片段和问题将发送给 ${runtimeSnapshot?.config.provider==='anthropic'?'Anthropic':runtimeSnapshot?.config.provider==='deepseek'?'DeepSeek':!serviceOrigin||process.env.AI_NOTES_MODEL_PROVIDER==='deepseek'?'DeepSeek':'Anthropic'} 模型服务，可能产生费用。${args.allowProposals ? '允许生成一个待确认修改提案，不会自动写入。' : '只读问答，不授予写入或提案工具。'}可以随时取消或撤销目录授权。`, buttons: ['取消', '允许本次检索'], defaultId: 0, cancelId: 0, noLink: true });
      if (answer.response !== 1) return null;
      if (generation !== generationEpoch) throw new Error('本次目录检索已取消');
      if (currentWorker !== worker || epoch !== authorizationEpoch) throw new Error('工作区授权已变化，请重新检索');
      const result = await request('discover', args, runtimeSnapshot) as LocalDiscoveryResult;
      if (currentWorker !== worker || epoch !== authorizationEpoch) throw new Error('工作区授权已变化，检索结果已丢弃');
      if (result.proposal) previews.set(result.proposal.id, result.proposal);
      return result;
    } finally { generationRequested = false; }
  });
  ipcMain.handle(channels.read, async (event, input: unknown) => { trusted(event); return request('read', assertRelativeFile(input)); });
  ipcMain.handle(channels.propose, async (event, input: unknown) => {
    trusted(event);
    const proposal = await request('propose', parseFileProposal(input)) as FileProposal;
    previews.set(proposal.id, proposal);
    return proposal;
  });
  ipcMain.handle(channels.accept, async (event, input: unknown) => {
    trusted(event); const id = assertOperationId(input); const proposal = previews.get(id);
    if (!proposal) throw new Error('请先生成并检查当前文件的修改预览');
    const currentWorker = worker;
    const answer = await dialog.showMessageBox({ type: 'warning', title: '确认修改原文件', message: `写入 ${proposal.path}？`, detail: '仅此文件会被修改；应用保留备份，若文件已被其它程序修改则拒绝覆盖。', buttons: ['取消', '修改原文件'], defaultId: 0, cancelId: 0, noLink: true });
    if (answer.response !== 1) return null;
    if (currentWorker !== worker || !previews.has(id)) throw new Error('工作区授权已变化，请重新生成修改预览');
    const result = await request('accept', id) as FileProposal;
    previews.delete(id); accepted.add(id); return result;
  });
  ipcMain.handle(channels.reject, async (event, input: unknown) => { trusted(event); const id = assertOperationId(input); const result = await request('reject', id); previews.delete(id); return result; });
  ipcMain.handle(channels.restore, async (event, input: unknown) => {
    trusted(event); const id = assertOperationId(input);
    if (!accepted.has(id)) throw new Error('当前会话没有这次写入记录');
    const currentWorker = worker;
    const answer = await dialog.showMessageBox({ type: 'warning', title: '恢复修改前内容', message: '从备份恢复此文件？', detail: '若写入后文件又被修改，将拒绝直接恢复。', buttons: ['取消', '恢复'], defaultId: 0, cancelId: 0 });
    if (answer.response !== 1) return null;
    if (currentWorker !== worker || !accepted.has(id)) throw new Error('工作区授权已变化，不能恢复旧写入');
    const result = await request('restore', id); accepted.delete(id); return result;
  });
}
function credentialEntry() {
  return new AsyncEntry('app.ainotes.desktop', `deepseek:${createHash('sha256').update(app.getPath('userData')).digest('hex')}`);
}
function installModelHandlers() {
  let modelConfiguring = false;
  const status = () => ({ local: !serviceOrigin, configured: !!modelKey, provider: 'deepseek', error: credentialError });
  ipcMain.handle('ai-notes:model-status', event => { trusted(event); return status(); });
  ipcMain.handle('ai-notes:model-save', async (event, input: unknown) => {
    trusted(event);
    if (serviceOrigin) throw new Error('远程空间的模型由远程服务配置');
    if (pending.size) throw new Error('请等待当前本地文件操作完成');
    if (modelConfiguring) throw new Error('模型配置正在更新，请稍后重试');
    const key = z.string().trim().min(8).max(512).regex(/^[^\s\p{Cc}]+$/u).parse(input);
    modelConfiguring = true;
    try {
      try { await credentialEntry().setPassword(key); }
      catch { throw new Error('系统钥匙串未能保存密钥，请解锁钥匙串后重试'); }
      try { await localRuntime!.configure(key); }
      catch {
        modelKey = null; credentialError = '模型配置未能同步，本地 AI 已停用；请重新打开应用。';
        localRuntime!.stop(); stopWorker(); throw new Error(credentialError);
      }
      modelKey = key; credentialError = '';
      if (workerRoot) startWorker(workerRoot);
      return status();
    } finally { modelConfiguring = false; }
  });
  ipcMain.handle('ai-notes:model-remove', async event => {
    trusted(event);
    if (serviceOrigin) throw new Error('远程空间的模型由远程服务配置');
    if (pending.size) throw new Error('请等待当前本地文件操作完成');
    if (modelConfiguring) throw new Error('模型配置正在更新，请稍后重试');
    modelConfiguring = true;
    try {
      try { await credentialEntry().deleteCredential(); }
      catch { throw new Error('系统钥匙串未能移除密钥，请解锁后重试'); }
      try { await localRuntime!.configure(null); }
      catch {
        modelKey = null; credentialError = '模型配置未能同步，本地 AI 已停用；请重新打开应用。';
        localRuntime!.stop(); stopWorker(); throw new Error(credentialError);
      }
      modelKey = null; credentialError = '';
      if (workerRoot) startWorker(workerRoot);
      return status();
    } finally { modelConfiguring = false; }
  });
  ipcMain.handle('ai-notes:open-files', event => { trusted(event); openFilesWindow(); });
}
const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
async function installProtocol() {
  protocol.handle('app', async (request) => {
    const url = new URL(request.url);
    if (url.host !== 'notes' || url.username || url.password) return new Response('Not found', { status: 404 });
    if (!serviceOrigin && url.pathname.startsWith('/api/')) {
      try { return await localRuntime!.request(request); }
      catch { return Response.json({ error: '本地操作未完成，请重试', code: 'LOCAL_ERROR' }, { status: 503 }); }
    }
    const localFiles = ['/__desktop/local-files.html', '/__desktop/local-files.js'].includes(url.pathname);
    if (serviceOrigin && !localFiles) return new Response('Not found', { status: 404 });
    try {
      const asset = resolveBundledAsset(localFiles ? resources : path.join(resources, 'web'), localFiles ? url.pathname.slice('/__desktop'.length) : url.pathname);
      const body = await readFile(asset);
      const headers: Record<string, string> = { 'Content-Type': mime[path.extname(asset)] ?? 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; base-uri 'none'; frame-src 'none'; form-action 'none'" };
      return new Response(body, { headers });
    } catch { return new Response('桌面资源不存在，请重新构建桌面入口', { status: 404 }); }
  });
}
const ownsProfile = app.requestSingleInstanceLock();
if (!ownsProfile) { if (transferring) app.exit(1); else app.quit(); }
app.whenReady().then(async () => {
  if (!ownsProfile) return;
  if (transferring) {
    const match = transferArguments.length === 1 && /^--ai-notes-workspace-(backup|restore)=(.+)$/.exec(transferArguments[0]);
    if (!match || !path.isAbsolute(match[2])) throw new Error('Workspace transfer requires one explicit absolute backup path');
    const profile = app.getPath('userData');
    const signal = AbortSignal.timeout(300_000);
    const manifest = match[1] === 'backup' ? await backupWorkspace(profile, match[2], signal) : await restoreWorkspace(match[2], profile, signal);
    await new Promise<void>((resolve, reject) => process.stdout.write(`${JSON.stringify({ workspaceTransfer: match[1], status: 'passed', files: manifest.files.length })}\n`, error => error ? reject(error) : resolve()));
    app.exit(0); return;
  }
  if (!serviceOrigin) {
    if (!modelKey && process.env.AI_NOTES_ENABLE_MODEL !== '0') {
      try { modelKey = await credentialEntry().getPassword(); }
      catch { credentialError = '系统钥匙串未解锁，笔记仍可离线使用；解锁后重新打开应用。'; }
    }
    localRuntime = await LocalRuntimeProcess.start(process.execPath, path.join(here, 'api-worker.mjs'), path.join(app.getPath('userData'), 'workspace'), modelEnvironment(), app.runningUnderARM64Translation);
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      const url = new URL(details.url);
      callback({ cancel: !((url.protocol === 'app:' && url.host === 'notes') || ['data:', 'blob:'].includes(url.protocol)) });
    });
  }
  await installProtocol(); installFileHandlers(); installModelHandlers();
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => callback(permission === 'media' && trustedRenderer(details.requestingUrl || contents.getURL(), serviceOrigin)));
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    if (!displayMediaRequestAllowed({ securityOrigin: request.securityOrigin, frameUrl: request.frame?.url ?? null, videoRequested: request.videoRequested, audioRequested: request.audioRequested, userGesture: request.userGesture }, serviceOrigin)) {
      callback({});
      return;
    }
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      if (!sources[0]) { callback({}); return; }
      callback(displayMediaStreams(request, sources[0]) as Electron.Streams);
    } catch {
      callback({});
    }
  }, { useSystemPicker: process.platform === 'darwin' });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
    { label: '笔记', submenu: [{ label: '本地原文件工作台', accelerator: 'CmdOrCtrl+Shift+O', click: openFilesWindow }, { type: 'separator' }, { role: 'quit' }] },
    { role: 'editMenu' }, { role: 'viewMenu' },
  ]));
  if (process.argv.includes('--local-files')) { openFilesWindow(); return; }
  const main = secureWindow(1440, 940);
  mainWindow = main;
  main.on('closed', () => { mainWindow = undefined; });
  await main.loadURL(serviceOrigin ? `${serviceOrigin}/` : 'app://notes/');
}).catch((error: unknown) => {
  if (transferring) { process.stderr.write(`Workspace transfer failed: ${error instanceof Error ? error.message : 'unknown failure'}\n`); app.exit(1); return; }
  dialog.showErrorBox('桌面启动失败', error instanceof Error ? error.message : String(error)); app.quit();
});
let quitting = false;
app.on('before-quit', event => {
  stopWorker();
  if (!localRuntime || quitting) return;
  event.preventDefault(); quitting = true;
  void localRuntime.close().finally(() => app.quit());
});
app.on('window-all-closed', () => app.quit());
