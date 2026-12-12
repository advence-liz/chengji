import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installDesktopAuth } from './auth.ts';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  setupMain: vi.fn(), requestAuth: vi.fn(), getCookie: vi.fn(), getSession: vi.fn(),
  cookies: { set: vi.fn(), flushStore: vi.fn() }, reload: vi.fn(), electronClient: vi.fn((options: unknown) => options),
}));
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => mocks.handlers.set(name, handler) } }));
vi.mock('better-auth/client', () => ({ createAuthClient: () => ({ setupMain: mocks.setupMain, requestAuth: mocks.requestAuth, getCookie: mocks.getCookie, getSession: mocks.getSession }) }));
vi.mock('@better-auth/electron/client', () => ({ electronClient: mocks.electronClient }));
const origin = 'https://notes.example.test';
function event(url = `${origin}/`, subframe = false) {
  const frame = { url }; return { senderFrame: frame, sender: { mainFrame: subframe ? {} : frame, session: { cookies: mocks.cookies }, reload: mocks.reload } };
}
function setup() { installDesktopAuth({ serviceOrigin: origin, getWindow: () => null, registerScheme: false }); }

describe('narrow official Electron authentication adapter', () => {
  beforeEach(() => { mocks.handlers.clear(); vi.clearAllMocks(); mocks.getSession.mockResolvedValue({ data: { user: { id: 'synthetic' }, session: { expiresAt: new Date('2099-01-01T00:00:00Z') } } }); });
  it('disables general SDK IPC bridges and image proxy; delegates PKCE and browser launch to official SDK', async () => {
    setup();
    expect(mocks.setupMain).toHaveBeenCalledWith(expect.objectContaining({ csp: false, bridges: false, scheme: false }));
    expect(mocks.electronClient).toHaveBeenCalledWith(expect.objectContaining({ clientID: 'electron', protocol: { scheme: 'ainotes' }, disableCache: true, userImageProxy: { enabled: false } }));
    expect([...mocks.handlers.keys()].sort()).toEqual(['ai-notes:auth-request', 'ai-notes:auth-sync']);
    await mocks.handlers.get('ai-notes:auth-request')!(event(), { provider: 'github' });
    expect(mocks.requestAuth).toHaveBeenCalledExactlyOnceWith({ provider: 'github' });
  });
  it('rejects non-service renderers, child frames and arbitrary URL/provider/scope arguments', async () => {
    setup(); const handler = mocks.handlers.get('ai-notes:auth-request'); expect(handler).toBeTypeOf('function');
    for (const invalid of [event('https://evil.example/'), event('app://notes/local-files.html'), event(`${origin}/`, true)]) await expect(handler!(invalid, { provider: 'github' })).rejects.toThrow();
    for (const input of [{ provider: 'google' }, { provider: 'github', callbackURL: 'https://evil.example/' }, { provider: 'github', scopes: ['repo'] }, null]) await expect(handler!(event(), input)).rejects.toThrow();
    expect(mocks.requestAuth).not.toHaveBeenCalled();
  });
  it('copies only signed session cookies into the exact service origin as HttpOnly and never returns tokens', async () => {
    setup(); mocks.getCookie.mockReturnValue('unrelated=secret; __Secure-better-auth.session_token=synthetic.signed; better-auth.session_data=not-copyable');
    const handler = mocks.handlers.get('ai-notes:auth-sync'); expect(handler).toBeTypeOf('function');
    expect(await handler!(event())).toBeUndefined();
    expect(mocks.cookies.set).toHaveBeenCalledExactlyOnceWith({ url: origin, name: '__Secure-better-auth.session_token', value: 'synthetic.signed', path: '/', secure: true, httpOnly: true, sameSite: 'lax', expirationDate: new Date('2099-01-01T00:00:00Z').getTime() / 1000 });
    expect(mocks.cookies.flushStore).toHaveBeenCalledOnce(); expect(mocks.reload).toHaveBeenCalledOnce();
  });
  it('rejects revoked server sessions and untrusted sync callers before copying any cookie', async () => {
    setup(); const handler = mocks.handlers.get('ai-notes:auth-sync'); expect(handler).toBeTypeOf('function');
    await expect(handler!(event('https://evil.example/'))).rejects.toThrow();
    mocks.getSession.mockResolvedValue({ data: null });
    await expect(handler!(event())).rejects.toThrow();
    expect(mocks.cookies.set).not.toHaveBeenCalled();
  });
});
