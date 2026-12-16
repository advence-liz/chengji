import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channels, type FileRequest } from './contracts.ts';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  setName: vi.fn(),
  setPath: vi.fn(),
  fork: vi.fn(),
  showOpenDialog: vi.fn(),
  showMessageBox: vi.fn(),
  credentials: { setPassword: vi.fn(), deleteCredential: vi.fn(), getPassword: vi.fn() },
  runtime: { configure: vi.fn(), close: vi.fn(), stop: vi.fn(), runtimeSnapshot:vi.fn(), recordDiagnostic:vi.fn() },
  startRuntime: vi.fn(),
  ownsProfile: vi.fn(),
  profile: vi.fn(),
  exit: vi.fn(),
  translated: vi.fn(),
  setDisplayMediaRequestHandler: vi.fn(),
  getSources: vi.fn(),
}));
vi.mock('node:child_process', () => ({ fork: mocks.fork }));
vi.mock('./auth.ts', () => ({ installDesktopAuth: vi.fn() }));
vi.mock('./api-process.ts', () => ({ LocalRuntimeProcess: { start: mocks.startRuntime } }));
vi.mock('@napi-rs/keyring', () => ({ AsyncEntry: class {
  setPassword = mocks.credentials.setPassword;
  deleteCredential = mocks.credentials.deleteCredential;
  getPassword = mocks.credentials.getPassword;
} }));
vi.mock('electron', () => ({
  app: { setName: mocks.setName, setPath: mocks.setPath, requestSingleInstanceLock: mocks.ownsProfile, whenReady: () => Promise.resolve(), getPath: mocks.profile, on: vi.fn(), quit: vi.fn(), exit: mocks.exit, get runningUnderARM64Translation() { return mocks.translated(); } },
  BrowserWindow: class {
    webContents = { setWindowOpenHandler: vi.fn(), on: vi.fn() };
    on = vi.fn();
    loadURL = vi.fn(async () => undefined);
  },
  dialog: { showOpenDialog: mocks.showOpenDialog, showMessageBox: mocks.showMessageBox, showErrorBox: vi.fn() },
  ipcMain: { handle: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => mocks.handlers.set(name, handler) },
  Menu: { setApplicationMenu: vi.fn(), buildFromTemplate: vi.fn() },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  desktopCapturer: { getSources: mocks.getSources },
  session: { defaultSession: { webRequest: { onBeforeRequest: vi.fn() }, setPermissionRequestHandler: vi.fn(), setDisplayMediaRequestHandler: mocks.setDisplayMediaRequestHandler } },
}));
class Worker extends EventEmitter {
  connected = true;
  sent: FileRequest[] = [];
  send = vi.fn((message: FileRequest, callback?: (error: Error | null) => void) => { this.sent.push(message); callback?.(null); return true; });
  kill = vi.fn();
  respond(message = this.sent.at(-1)!) { this.emit('message', { id: message.id, ok: true, value: '' }); }
}
const tick = async () => { for (let index = 0; index < 20; index++) await Promise.resolve(); };
function observe(promise: Promise<unknown>) { return promise.then(value => ({ value, error: undefined }), error => ({ value: undefined, error: error as Error })); }
const frame = { url: 'app://notes/__desktop/local-files.html' };
const event = { senderFrame: frame, sender: { mainFrame: frame } };
function invoke(channel: string, argument?: unknown) { return observe(Promise.resolve(mocks.handlers.get(channel)!(event, argument))); }

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe('desktop main-process bounded IPC controls', () => {
  let worker: Worker;
  beforeEach(async () => {
    vi.resetModules(); vi.resetAllMocks(); vi.useFakeTimers(); mocks.handlers.clear();
    mocks.ownsProfile.mockReturnValue(true); mocks.profile.mockReturnValue('/synthetic-profile'); mocks.startRuntime.mockResolvedValue(mocks.runtime);
    mocks.credentials.setPassword.mockResolvedValue(undefined);
    mocks.credentials.deleteCredential.mockResolvedValue(true);
    mocks.runtime.configure.mockResolvedValue(undefined);
    vi.stubEnv('AI_NOTES_ENABLE_MODEL', '0'); vi.stubEnv('AI_NOTES_DESKTOP_SERVICE_URL', ''); vi.stubEnv('AI_NOTES_DESKTOP_DEV', '0');
    worker = new Worker(); mocks.fork.mockReturnValue(worker);
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/synthetic-notes'] });
    await import('./main.ts'); await tick();
    expect(mocks.handlers.has(channels.chooseDirectory)).toBe(true);
    expect((await invoke(channels.chooseDirectory)).error).toBeUndefined();
  });
  afterEach(async () => { worker.emit('exit', 0); await tick(); vi.useRealTimers(); vi.unstubAllEnvs(); });

  it('uses the Chengji display name while keeping the existing local userData directory', async () => {
    expect(mocks.setName).toHaveBeenCalledWith('Chengji');
    expect(mocks.setPath).toHaveBeenCalledWith('userData', join('/synthetic-profile', 'AI Notes'));
  });

  it('grants packaged display media only to trusted user-gesture renderer requests and uses the macOS system picker', async () => {
    const call = mocks.setDisplayMediaRequestHandler.mock.calls.at(-1) as [ (request: { frame: { url: string } | null; securityOrigin: string; videoRequested: boolean; audioRequested: boolean; userGesture: boolean }, callback: (streams: unknown) => void) => Promise<void>, { useSystemPicker: boolean } ];
    expect(call?.[0]).toBeTypeOf('function');
    expect(call?.[1]).toEqual({ useSystemPicker: process.platform === 'darwin' });
    const source = { id: 'screen:1', name: 'Synthetic screen' };
    mocks.getSources.mockResolvedValueOnce([source]);
    const granted = vi.fn();
    const handler = call![0];
    await handler({ frame: { url: 'app://notes/' }, securityOrigin: 'app://notes', videoRequested: true, audioRequested: true, userGesture: true }, granted);
    expect(mocks.getSources).toHaveBeenCalledExactlyOnceWith({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    expect(granted).toHaveBeenCalledExactlyOnceWith(process.platform === 'win32' ? { video: source, audio: 'loopback' } : { video: source });
    const denied = vi.fn();
    await handler({ frame: { url: 'https://untrusted.example/' }, securityOrigin: 'https://untrusted.example', videoRequested: true, audioRequested: true, userGesture: true }, denied);
    await handler({ frame: { url: 'app://notes/' }, securityOrigin: 'app://notes', videoRequested: true, audioRequested: true, userGesture: false }, denied);
    await handler({ frame: null, securityOrigin: 'app://notes', videoRequested: true, audioRequested: true, userGesture: true }, denied);
    await handler({ frame: { url: 'app://notes/' }, securityOrigin: 'app://notes', videoRequested: false, audioRequested: true, userGesture: true }, denied);
    expect(mocks.getSources).toHaveBeenCalledTimes(1);
    expect(denied.mock.calls).toEqual([[{}], [{}], [{}], [{}]]);
  });

  it('pins the same non-sensitive local runtime snapshot before file-model send confirmation',async()=>{
    const snapshot={version:7,config:{provider:'deepseek',model:'managed-model'},disabledTools:['read_local_file'],prompts:{version:7,templates:{}}};
    mocks.runtime.runtimeSnapshot.mockResolvedValue(snapshot);
    await invoke('ai-notes:model-save','synthetic-key'); mocks.showMessageBox.mockResolvedValueOnce({response:1});
    const discovering=invoke('files:discover',{instruction:'Find budget'}); await tick();
    const message=worker.sent.at(-1)!;
    expect(message).toMatchObject({method:'discover',runtimeSnapshot:snapshot});
    expect(JSON.stringify(message)).not.toContain('synthetic-key');
    worker.emit('message',{id:message.id,ok:true,value:{content:'Done',sources:[]}});await discovering;
  });

  it('forwards bounded directory browsing only through the trusted authorized worker', async () => {
    expect(mocks.handlers.has('files:browse')).toBe(true);
    const browsing = invoke('files:browse', { query: '京都', content: false });
    expect(worker.sent.at(-1)).toMatchObject({ method: 'browse', argument: { query: '京都', content: false } });
    worker.respond(); expect((await browsing).error).toBeUndefined();
    expect((await invoke('files:browse', { query: 'x'.repeat(201), content: true })).error).toBeInstanceOf(Error);
  });

  it('requires explicit model-send confirmation before authorized-directory discovery and records only staged proposals', async () => {
    expect(mocks.handlers.has('files:discover')).toBe(true);
    expect((await invoke('files:discover', { instruction: 'Find the budget' })).error?.message).toContain('AI 尚未启用');
    await invoke('ai-notes:model-save', 'synthetic-discovery-key');
    mocks.showMessageBox.mockResolvedValueOnce({ response: 0 });
    expect((await invoke('files:discover', { instruction: 'Find the budget' })).value).toBeNull();
    expect(worker.sent).toEqual([]);
    mocks.showMessageBox.mockResolvedValueOnce({ response: 1 });
    const discovering = invoke('files:discover', { instruction: 'Find the budget', allowProposals: false }); await tick();
    const message = worker.sent.at(-1)!;
    expect(message).toMatchObject({ method: 'discover', argument: { instruction: 'Find the budget', allowProposals: false } });
    worker.emit('message', { id: message.id, ok: true, value: { content: 'Budget 7319', sources: [{ path: 'budget.md', hash: 'hash' }] } });
    expect((await discovering).value).toMatchObject({ content: 'Budget 7319' });
    expect(worker.sent.some(entry => entry.method === 'accept')).toBe(false);
  });

  it('refuses discovery when authorization is revoked during model-send confirmation', async () => {
    expect(mocks.handlers.has('files:discover')).toBe(true);
    await invoke('ai-notes:model-save', 'synthetic-discovery-key');
    let confirm!: (value: unknown) => void;
    mocks.showMessageBox.mockReturnValueOnce(new Promise(resolve => { confirm = resolve; }));
    const discovering = invoke('files:discover', { instruction: 'Find the budget' }); await tick();
    await invoke('files:revoke'); confirm({ response: 1 });
    expect((await discovering).error?.message).toContain('工作区');
    expect(worker.sent).toEqual([]);
  });

  it('revokes the root and all pending work, and model reconfiguration cannot reauthorize it', async () => {
    expect(mocks.handlers.has('files:revoke')).toBe(true);
    const reading = invoke(channels.read, 'plan.md');
    const kills = worker.kill.mock.calls.length; const forks = mocks.fork.mock.calls.length;
    expect((await invoke('files:revoke')).error).toBeUndefined();
    expect(worker.kill).toHaveBeenCalledTimes(kills + 1);
    expect((await reading).error?.message).toContain('关闭');
    expect((await invoke(channels.read, 'plan.md')).error?.message).toContain('选择授权');
    expect((await invoke('ai-notes:model-save', 'synthetic-key-after-revoke')).error).toBeUndefined();
    expect(mocks.fork).toHaveBeenCalledTimes(forks);
  });

  it('does not accept a directory chooser result that arrives after revocation', async () => {
    expect(mocks.handlers.has('files:revoke')).toBe(true);
    let finish!: (value: unknown) => void;
    mocks.showOpenDialog.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const choosing = invoke(channels.chooseDirectory); await tick();
    const forks = mocks.fork.mock.calls.length;
    await invoke('files:revoke'); finish({ canceled: false, filePaths: ['/late-authorized-directory'] });
    expect((await choosing).error?.message).toContain('撤销');
    expect(mocks.fork).toHaveBeenCalledTimes(forks);
  });

  it('does not write an old preview when its confirmation arrives after revoke and reauthorization', async () => {
    expect(mocks.handlers.has('files:revoke')).toBe(true);
    const id = 'b68a181e-254b-4713-bc35-4b777e90c4af';
    const proposing = invoke(channels.propose, { path: 'plan.md', text: 'changed' });
    const message = worker.sent.at(-1)!;
    worker.emit('message', { id: message.id, ok: true, value: { id, path: 'plan.md', before: 'old', after: 'changed', status: 'pending' } });
    expect((await proposing).error).toBeUndefined();
    let confirm!: (value: unknown) => void;
    mocks.showMessageBox.mockReturnValueOnce(new Promise(resolve => { confirm = resolve; }));
    const accepting = invoke(channels.accept, id); await tick();
    await invoke('files:revoke');
    const next = new Worker(); mocks.fork.mockReturnValueOnce(next);
    await invoke(channels.chooseDirectory);
    confirm({ response: 1 });
    expect((await accepting).error?.message).toContain('工作区');
    expect(next.sent.some(entry => entry.method === 'accept')).toBe(false);
  });

  it('does not start discovery after cancellation during its model-send confirmation', async () => {
    await invoke('ai-notes:model-save', 'synthetic-discovery-key');
    let confirm!: (value: unknown) => void;
    mocks.showMessageBox.mockReturnValueOnce(new Promise(resolve => { confirm = resolve; }));
    const discovering = invoke('files:discover', { instruction: 'Find the budget' }); await tick();
    const cancelling = invoke(channels.cancel); worker.respond(); await cancelling;
    confirm({ response: 1 }); await tick();
    const discoveryMessage = worker.sent.find(entry => entry.method === 'discover');
    if (discoveryMessage) worker.respond(discoveryMessage);
    expect((await discovering).error?.message).toContain('取消');
    expect(discoveryMessage).toBeUndefined();
  });

  it('sends one cancellation despite eight pending file operations and bounds concurrent cancellations', async () => {
    const normal = Array.from({ length: 8 }, () => invoke(channels.read, 'plan.md'));
    const cancel = invoke(channels.cancel);
    expect(worker.sent.filter(message => message.method === 'cancel')).toHaveLength(1);
    expect((await invoke(channels.cancel)).error?.message).toContain('取消');
    expect((await invoke(channels.read, 'ninth.md')).error?.message).toContain('过多');
    worker.respond(worker.sent.find(message => message.method === 'cancel')!);
    expect((await cancel).error).toBeUndefined();
    const nextCancel = invoke(channels.cancel); worker.respond();
    expect((await nextCancel).error).toBeUndefined();
    for (const message of worker.sent.filter(message => message.method === 'read')) worker.respond(message);
    expect((await Promise.all(normal)).every(result => !result.error)).toBe(true);
  });

  it('does not charge the independent cancel slot to normal file capacity', async () => {
    const cancel = invoke(channels.cancel);
    const normal = Array.from({ length: 8 }, () => invoke(channels.read, 'plan.md'));
    expect(worker.sent.filter(message => message.method === 'read')).toHaveLength(8);
    expect((await invoke(channels.read, 'ninth.md')).error?.message).toContain('过多');
    for (const message of worker.sent) worker.respond(message);
    expect((await Promise.all([cancel, ...normal])).every(result => !result.error)).toBe(true);
  });

  it.each(['save', 'remove'] as const)('serializes model %s before awaiting Keychain and commits state only after worker acknowledgement', async operation => {
    if (operation === 'remove') expect((await invoke('ai-notes:model-save', 'synthetic-initial-key')).error).toBeUndefined();
    const initiallyConfigured = operation === 'remove';
    const keychain = deferred(); const acknowledgement = deferred();
    const credential = operation === 'save' ? mocks.credentials.setPassword : mocks.credentials.deleteCredential;
    credential.mockReturnValueOnce(keychain.promise);
    mocks.runtime.configure.mockReturnValueOnce(acknowledgement.promise);
    const forksBefore = mocks.fork.mock.calls.length;
    const configuring = invoke(`ai-notes:model-${operation}`, operation === 'save' ? 'synthetic-replacement-key' : undefined);
    expect((await invoke('ai-notes:model-status')).value).toMatchObject({ configured: initiallyConfigured });
    const competitor = operation === 'save' ? 'remove' : 'save';
    let competingError: Error | undefined;
    void invoke(`ai-notes:model-${competitor}`, 'synthetic-other-key').then(result => { competingError = result.error; });
    await tick(); expect(competingError?.message).toContain('配置');
    keychain.resolve(); await tick();
    expect((await invoke('ai-notes:model-status')).value).toMatchObject({ configured: initiallyConfigured });
    expect(mocks.fork).toHaveBeenCalledTimes(forksBefore);
    acknowledgement.resolve();
    expect((await configuring).value).toMatchObject({ configured: !initiallyConfigured });
    expect(mocks.fork).toHaveBeenCalledTimes(forksBefore + 1);
    expect((await invoke(`ai-notes:model-${competitor}`, 'synthetic-other-key')).error).toBeUndefined();
  });

  it.each(['save', 'remove'] as const)('fails closed when model %s cannot be acknowledged by the worker', async operation => {
    expect((await invoke('ai-notes:model-save', 'synthetic-initial-key')).error).toBeUndefined();
    const acknowledgement = deferred(); mocks.runtime.configure.mockReturnValueOnce(acknowledgement.promise);
    const killsBefore = worker.kill.mock.calls.length; const forksBefore = mocks.fork.mock.calls.length;
    const configuring = invoke(`ai-notes:model-${operation}`, operation === 'save' ? 'synthetic-replacement-key' : undefined);
    await tick(); acknowledgement.reject(new Error('synthetic worker rejection'));
    expect((await configuring).error).toBeInstanceOf(Error);
    expect((await invoke('ai-notes:model-status')).value).toMatchObject({ configured: false, error: expect.stringContaining('停用') });
    expect(mocks.runtime.stop).toHaveBeenCalledOnce();
    expect(worker.kill).toHaveBeenCalledTimes(killsBefore + 1);
    expect(mocks.fork).toHaveBeenCalledTimes(forksBefore);
  });

  it('releases configuration admission after a Keychain failure without changing the active model', async () => {
    expect((await invoke('ai-notes:model-save', 'synthetic-initial-key')).error).toBeUndefined();
    mocks.credentials.deleteCredential.mockRejectedValueOnce(new Error('synthetic locked keychain'));
    expect((await invoke('ai-notes:model-remove')).error?.message).toContain('钥匙串');
    expect((await invoke('ai-notes:model-status')).value).toMatchObject({ configured: true });
    expect(mocks.runtime.stop).not.toHaveBeenCalled();
    expect((await invoke('ai-notes:model-remove')).error).toBeUndefined();
  });

  it('releases a cancellation slot after its existing timeout', async () => {
    const cancel = invoke(channels.cancel);
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await cancel).error?.message).toContain('超时');
    const next = invoke(channels.cancel); worker.respond();
    expect((await next).error).toBeUndefined();
  });
});

describe('desktop system translation detection', () => {
  beforeEach(() => {
    vi.resetModules(); vi.resetAllMocks(); mocks.handlers.clear();
    mocks.ownsProfile.mockReturnValue(true); mocks.profile.mockReturnValue('/synthetic-profile'); mocks.startRuntime.mockResolvedValue(mocks.runtime);
    vi.stubEnv('AI_NOTES_ENABLE_MODEL', '0'); vi.stubEnv('AI_NOTES_DESKTOP_SERVICE_URL', ''); vi.stubEnv('AI_NOTES_DESKTOP_DEV', '0');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([false, true])('uses the Electron system translation flag %s for runtime startup', async translated => {
    mocks.translated.mockReturnValue(translated);
    await import('./main.ts'); await tick();
    expect(mocks.startRuntime).toHaveBeenCalledWith(expect.any(String), expect.any(String), '/synthetic-profile/workspace', expect.any(Object), translated);
  });
});

describe('desktop workspace migration process mode', () => {
  const originalArguments = process.argv;
  let directory: string;
  beforeEach(async () => {
    vi.resetModules(); vi.resetAllMocks(); mocks.handlers.clear();
    directory = await realpath(await mkdtemp(join(tmpdir(), 'ai-notes-main-migration-')));
    mocks.ownsProfile.mockReturnValue(true);
    mocks.profile.mockReturnValue(join(directory, 'profile'));
    mocks.startRuntime.mockResolvedValue(mocks.runtime);
    vi.stubEnv('AI_NOTES_ENABLE_MODEL', '0'); vi.stubEnv('AI_NOTES_DESKTOP_SERVICE_URL', ''); vi.stubEnv('AI_NOTES_DESKTOP_DEV', '0');
  });
  afterEach(async () => { process.argv = originalArguments; vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); });

  it('backs up a closed workspace without starting a writable runtime or reading credentials', async () => {
    const workspace = join(directory, 'profile', 'workspace');
    await mkdir(join(workspace, 'postgres'), { recursive: true });
    await writeFile(join(workspace, 'postgres', 'fixture'), 'closed database');
    process.argv = [...originalArguments.slice(0, 2), `--ai-notes-workspace-backup=${join(directory, 'backup')}`];
    await import('./main.ts'); await tick();
    expect(mocks.startRuntime).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(mocks.exit).toHaveBeenCalledWith(0));
    const manifest = JSON.parse(await readFile(join(directory, 'backup', 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ format: 'ai-notes-desktop-workspace', version: 1 });
    expect(mocks.credentials.getPassword).not.toHaveBeenCalled();
    expect(mocks.handlers.size).toBe(0);
  });

  it('refuses migration with a nonzero exit when another application owns the profile', async () => {
    mocks.ownsProfile.mockReturnValue(false);
    process.argv = [...originalArguments.slice(0, 2), `--ai-notes-workspace-backup=${join(directory, 'backup')}`];
    await import('./main.ts'); await tick();
    expect(mocks.exit).toHaveBeenCalledWith(1);
    expect(mocks.startRuntime).not.toHaveBeenCalled();
    expect(mocks.credentials.getPassword).not.toHaveBeenCalled();
  });
});
