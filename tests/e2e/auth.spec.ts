import { expect, test, type Page } from '@playwright/test';
import Fastify, { type FastifyInstance } from 'fastify';
import { resolve } from 'node:path';
import { registerStaticWeb } from '../../apps/api/src/static-web.ts';

const baseURL = 'http://127.0.0.1:4345';
let app: FastifyInstance;
test.use({ baseURL });
test.beforeAll(async () => {
  app = Fastify();
  await registerStaticWeb(app, resolve('apps/web/dist'));
  await app.listen({ host: '127.0.0.1', port: 4345 });
});
test.afterAll(async () => { await app?.close(); });

test('authentication acceptance owns its isolated Web entry instead of a retained development service', async ({ baseURL }) => {
  expect(baseURL).toBe('http://127.0.0.1:4345');
});

async function authPage(page: Page, providers = { github: true, emailPassword: false }) {
  await page.route('**/api/auth/get-session', (route) => route.fulfill({ json: null }));
  await page.route('**/api/auth/providers', (route) => route.fulfill({ json: providers }));
}

test('default provider configuration preserves email login and signup UI', async ({ page }) => {
  await authPage(page, { github: false, emailPassword: true });
  await page.goto('/');
  await expect(page.getByLabel('邮箱')).toBeVisible();
  await expect(page.getByRole('button', { name: '使用 GitHub 登录' })).toHaveCount(0);
  await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
  await expect(page.getByLabel('称呼')).toBeVisible();
});

test('private GitHub entry posts same-origin callback then navigates to intercepted GitHub', async ({ page }) => {
  await authPage(page);
  let payload: unknown;
  await page.route('**/api/auth/sign-in/social', async (route) => {
    payload = route.request().postDataJSON();
    expect(route.request().method()).toBe('POST');
    await route.fulfill({ json: { url: 'https://github.com/login/oauth/authorize?client_id=synthetic&state=synthetic', redirect: true } });
  });
  await page.route('https://github.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<p>Synthetic GitHub authorization intercepted locally</p>' }));
  await page.goto('/');
  await expect(page.getByLabel('邮箱')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '第一次来？创建个人账号' })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('github-login.png'), fullPage: true });
  await page.getByRole('button', { name: '使用 GitHub 登录' }).click();
  await expect(page).toHaveURL('https://github.com/login/oauth/authorize?client_id=synthetic&state=synthetic');
  const callbackURL = new URL('/', baseURL).href;
  expect(payload).toEqual({ provider: 'github', callbackURL, errorCallbackURL: callbackURL });
});

test('provider configuration failures are visible and do not fall back to email', async ({ page }) => {
  await authPage(page);
  await page.route('**/api/auth/providers', (route) => route.fulfill({ status: 503, json: { error: '登录配置暂时不可用' } }));
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('登录配置');
  await expect(page.getByLabel('邮箱')).toHaveCount(0);
});

test('OAuth errors and unsafe authorization redirects stay visible on the login page', async ({ page }) => {
  await authPage(page);
  await page.route('**/api/auth/sign-in/social', (route) => route.fulfill({ json: { url: 'http://github.com/login/oauth/authorize' } }));
  await page.goto('/?error=GITHUB_ACCESS_DENIED');
  await expect(page.getByRole('alert')).toContainText('GitHub');
  await page.getByRole('button', { name: '使用 GitHub 登录' }).click();
  await expect(page.getByRole('alert')).toContainText('安全');
  await expect(page.getByRole('button', { name: '使用 GitHub 登录' })).toBeEnabled();
});

test('Electron container uses only its narrow GitHub system-browser bridge', async ({ page }) => {
  await authPage(page);
  await page.addInitScript(() => {
    Object.assign(window, { requestAuth: async (options: unknown) => { Object.assign(window, { testAuthOptions: options }); } });
  });
  let social = false;
  await page.route('**/api/auth/sign-in/social', (route) => { social = true; return route.abort(); });
  await page.goto('/');
  await page.getByRole('button', { name: '使用 GitHub 登录' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { testAuthOptions: unknown }).testAuthOptions)).toEqual({ provider: 'github' });
  expect(social).toBe(false);
});

test('browser sign-in preserves official Electron PKCE query and callback', async ({ page }) => {
  await authPage(page);
  let payload: unknown;
  let query = '';
  await page.route('**/api/auth/sign-in/social**', (route) => {
    payload = route.request().postDataJSON(); query = new URL(route.request().url()).search;
    return route.fulfill({ status: 400, json: { error: 'synthetic-stop' } });
  });
  const search = new URLSearchParams({ client_id: 'electron', state: 'synthetic-state-123', code_challenge: 'a'.repeat(43) }).toString();
  await page.goto(`/?${search}`);
  await page.getByRole('button', { name: '使用 GitHub 登录' }).click();
  await expect(page.getByRole('alert')).toContainText('synthetic-stop');
  expect(query).toBe(`?${search}`);
  const callbackURL = new URL(`/?${search}`, baseURL).href;
  expect(payload).toEqual({ provider: 'github', callbackURL, errorCallbackURL: callbackURL });
});

test('signed-in browser uses official transfer cookie and consumes it for the app callback', async ({ page }) => {
  await authPage(page);
  await page.route('**/api/auth/get-session', (route) => route.fulfill({ json: { user: { name: 'Synthetic', email: 'synthetic@example.test' } } }));
  let transferred = false;
  await page.route('**/api/auth/electron/transfer-user**', (route) => {
    transferred = true;
    expect(route.request().postDataJSON()).toEqual({});
    return route.fulfill({ headers: { 'set-cookie': 'better-auth.electron=synthetic-code; Path=/; SameSite=Lax' }, json: { electron_authorization_code: 'synthetic-code' } });
  });
  await page.goto(`/?client_id=electron&state=synthetic-state-123&code_challenge=${'a'.repeat(43)}`);
  await expect(page.getByText('正在返回桌面应用…')).toBeVisible();
  await expect.poll(() => transferred).toBe(true);
  await expect.poll(() => page.evaluate(() => document.cookie.includes('better-auth.electron='))).toBe(false);
});

test('non-loopback HTTP cannot begin OAuth and explains HTTPS requirement', async ({ page, request, baseURL }) => {
  // Serve the real Vite app on a synthetic insecure hostname, entirely through local interception.
  await page.route('http://insecure.example.test/**', async (route) => {
    const url = new URL(route.request().url());
    const response = await request.get(new URL(url.pathname + url.search, baseURL).href);
    await route.fulfill({ response });
  });
  await authPage(page);
  let started = false;
  await page.route('**/api/auth/sign-in/social', (route) => { started = true; return route.fulfill({ status: 500 }); });
  await page.goto('http://insecure.example.test/');
  await page.getByRole('button', { name: '使用 GitHub 登录' }).click();
  await expect(page.getByRole('alert')).toContainText('HTTPS');
  expect(started).toBe(false);
});
