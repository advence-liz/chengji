import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { createAuthClient } from 'better-auth/client';
import { electronClient } from '@better-auth/electron/client';
import { desktopServiceUrl } from './security.ts';

export function installDesktopAuth(options: { serviceOrigin: string; getWindow(): BrowserWindow | null; registerScheme?: boolean }) {
  const origin = desktopServiceUrl(options.serviceOrigin);
  // SDK encrypts its storage values with Electron safeStorage. Keep them in RAM;
  // only the platform-managed HttpOnly cookie jar persists a signed-in session.
  const storage = new Map<string, unknown>();
  const auth = createAuthClient({ baseURL: origin, plugins: [electronClient({
    clientID: 'electron', protocol: { scheme: 'ainotes' }, callbackPath: '/auth/callback', signInURL: `${origin}/`,
    storage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, value); } },
    disableCache: true, userImageProxy: { enabled: false },
  })] });
  auth.setupMain({ scheme: options.registerScheme !== false, csp: false, bridges: false, getWindow: options.getWindow });
  const trusted = (event: IpcMainInvokeEvent) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) throw new Error('此窗口无权发起登录');
    const url = new URL(event.senderFrame.url);
    if (url.origin !== origin || url.username || url.password) throw new Error('此窗口无权发起登录');
  };
  let requesting = false;
  ipcMain.handle('ai-notes:auth-request', async (event, input: unknown) => {
    trusted(event);
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1 || (input as { provider?: string }).provider !== 'github') throw new Error('仅支持 GitHub 登录');
    if (requesting) throw new Error('正在打开登录，请稍后重试');
    requesting = true;
    try { await auth.requestAuth({ provider: 'github' }); }
    finally { requesting = false; }
  });
  ipcMain.handle('ai-notes:auth-sync', async (event) => {
    trusted(event);
    const current = await auth.getSession({ query: { disableCookieCache: true } });
    if (!current.data?.user) throw new Error('登录会话未获准访问');
    trusted(event); // Renderer may have navigated while the server was checked.
    const secure = new URL(origin).protocol === 'https:';
    const expectedName = secure ? '__Secure-better-auth.session_token' : 'better-auth.session_token';
    const pair = auth.getCookie().split(';').map((part) => part.trim()).find((part) => part.startsWith(`${expectedName}=`));
    if (!pair) throw new Error('登录会话未建立');
    const value = pair.slice(expectedName.length + 1);
    if (!value || /[\r\n;]/.test(value)) throw new Error('登录会话无效');
    const expirationDate = new Date(current.data.session.expiresAt).getTime() / 1000;
    if (!Number.isFinite(expirationDate) || expirationDate <= Date.now() / 1000) throw new Error('登录会话已过期');
    await event.sender.session.cookies.set({ url: origin, name: expectedName, value, path: '/', secure, httpOnly: true, sameSite: 'lax', expirationDate });
    await event.sender.session.cookies.flushStore();
    event.sender.reload();
  });
}
