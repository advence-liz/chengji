import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const directory = resolve(fileURLToPath(new URL('../dist/docs/', import.meta.url)));
const base = process.env.DOCS_BASE ?? '/';
if (!/^\/(?:[a-zA-Z0-9._-]+\/)*$/.test(base)) throw new Error('Invalid documentation base');
await stat(resolve(directory, 'index.html'));
const mime = { '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.svg':'image/svg+xml', '.png':'image/png', '.json':'application/json', '.woff2':'font/woff2', '.woff':'font/woff' };
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
    if (!pathname.startsWith(base)) { response.writeHead(404).end(); return; }
    let local = pathname.slice(base.length);
    if (!local || local.endsWith('/')) local += 'index.html';
    const file = resolve(directory, local);
    if (!file.startsWith(directory + sep)) { response.writeHead(400).end(); return; }
    const bytes = await readFile(file);
    response.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream' }).end(bytes);
  } catch { response.writeHead(404).end(); }
});
await new Promise((accept, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', accept); });
const address = server.address();
const origin = `http://127.0.0.1:${address.port}`;
const browser = await chromium.launch({ ...(process.env.AI_NOTES_TEST_BROWSER === 'chrome' ? { channel:'chrome' } : {}) });
const context = await browser.newContext({ viewport: { width:1200, height:900 } });
const page = await context.newPage();
const errors = [];
const missing = [];
page.on('pageerror', error => errors.push(error.message));
page.on('response', response => { if (response.status() >= 400 && response.url().startsWith(origin)) missing.push(response.url().replace(origin, '')); });
const checks = [];
const navigate = async path => { await page.goto(origin + base + path); await page.locator('.VPContent').waitFor(); };
try {
  await navigate('');
  await page.getByRole('heading', { name:/把个人记录变成可用资料/ }).waitFor();
  assert.equal(await page.locator('meta[name="robots"][content*="noindex"]').count(), 0, 'Public docs must be indexable');
  assert.ok((await page.title()).includes('澄记 Chengji'), 'Site title must use the public product name');
  await page.getByRole('link', { name:'了解产品全貌', exact:true }).click();
  await page.getByRole('heading', { name:/产品全貌：从记录、整理到受控 AI 协作/ }).waitFor();
  assert.ok(await page.locator('.vp-doc').innerText().then(text => text.includes('核心能力速览') && text.includes('自动维护') && text.includes('当前阶段与验收边界')));
  await page.locator('.vp-doc img').first().waitFor();
  checks.push('product-overview');
  await navigate('');
  await page.locator('.VPNavBarMenu').getByRole('link', { name:'使用手册', exact:true }).click();
  await page.getByRole('heading', { name:/按任务阅读完整使用手册/ }).waitFor();
  await page.getByRole('link', { name:'快速开始', exact:true }).first().click();
  await page.getByRole('heading', { name:/先在自己的空间记下一篇笔记/ }).waitFor();
  for (const asset of ['Chengji-macos-arm64.zip', 'Chengji-macos-x64.zip', 'Chengji-windows-x64.zip']) {
    assert.ok(await page.locator(`.vp-doc a[href$="/releases/latest/download/${asset}"]`).count() > 0, `Quick start must offer direct download link for ${asset}`);
  }
  assert.ok(await page.locator('.vp-doc').innerText().then(text => text.includes('不需要 GitHub 账号')));
  checks.push('desktop-home-navigation-handbook');

  await page.locator('.VPNavBarSearch button').click();
  const search = page.locator('.VPLocalSearchBox input');
  await search.fill('原文件');
  await page.locator('.VPLocalSearchBox a').first().waitFor();
  assert.ok(await page.locator('.VPLocalSearchBox').innerText().then(text => text.includes('原文件')));
  await page.keyboard.press('Escape');
  checks.push('local-full-text-search');

  await navigate('en/');
  await page.getByRole('heading', { name:/Turn personal records into useful material/ }).waitFor();
  await page.getByRole('link', { name:'Quick start', exact:true }).first().click();
  await page.getByRole('heading', { name:/Create your first note in your own space/ }).waitFor();
  assert.ok(await page.locator('.vp-doc a[href$="/releases/latest/download/Chengji-macos-arm64.zip"]').count() > 0, 'English quick start must offer direct download links');
  await page.locator('.VPNavBarSearch button').click();
  await search.fill('Desktop');
  await page.locator('.VPLocalSearchBox a').first().waitFor();
  await page.keyboard.press('Escape');
  checks.push('english-home-quick-start-and-search');

  await navigate('technical/clients.html');
  await page.locator('.vp-doc svg').first().waitFor({ timeout:30000 });
  assert.ok(await page.locator('.vp-doc').innerText().then(text => text.includes('Desktop')));
  await page.locator('.vp-doc svg').nth(1).waitFor({ timeout:30000 });
  const ipcLabels = await page.evaluate(() => {
    const svg = [...document.querySelectorAll('.vp-doc svg')].find(item => item.textContent.includes('stream-operation-end'));
    return svg ? [...svg.querySelectorAll('foreignObject')].map(frame => ({ text:frame.textContent, frame:frame.getBoundingClientRect().height, content:frame.querySelector('p')?.getBoundingClientRect().height ?? 0 })) : [];
  });
  assert.ok(ipcLabels.length > 0, 'Desktop IPC lifecycle diagram must render');
  assert.deepEqual(ipcLabels.filter(label => label.content > label.frame + 1), [], 'Diagram labels must fit their allocated height');
  checks.push('rendered-architecture-diagram');

  await navigate('technical/agent-runtime.html');
  await page.locator('.vp-doc svg').first().waitFor({ timeout:30000 });
  await page.waitForFunction(() => [...document.querySelectorAll('.vp-doc svg')].some(svg => (svg.textContent ?? '').includes('Master') && (svg.textContent ?? '').includes('Worker')), undefined, { timeout:30000 });
  const delegationDiagram = await page.evaluate(() => [...document.querySelectorAll('.vp-doc svg')].map(svg => svg.textContent ?? '').find(text => text.includes('Master') && text.includes('Worker')) ?? '');
  assert.ok(delegationDiagram.includes('Master') && delegationDiagram.includes('Worker'), 'Master/Worker diagram must render actual nodes');
  assert.ok(await page.locator('.vp-doc').innerText().then(text => text.includes('最多两个 Worker 并行')));
  checks.push('rendered-master-worker-delegation');

  await page.setViewportSize({ width:390, height:844 });
  await page.emulateMedia({ colorScheme:'dark' });
  for (const path of ['', 'guide/product-overview.html', 'guide/library.html', 'technical/agent-runtime.html', 'technical/clients.html', 'technical/engineering-and-operations.html', 'development.html', 'architecture/README.html', 'en/', 'en/quick-start.html']) {
    await navigate(path);
    const geometry = await page.evaluate(() => ({ viewport:innerWidth, document:document.documentElement.scrollWidth }));
    assert.ok(geometry.document <= geometry.viewport, `Horizontal overflow at ${path}: ${JSON.stringify(geometry)}`);
  }
  checks.push('phone-layout-and-dark-theme');
  await navigate('');
  await page.locator('.VPNavBarHamburger').click();
  await page.locator('.VPNavScreen').getByRole('link', { name:'技术方案', exact:true }).click();
  await page.getByRole('heading', { name:/按系统边界阅读技术方案/ }).waitFor();
  checks.push('phone-navigation');
  assert.deepEqual(errors, [], 'Documentation runtime errors');
  assert.deepEqual(missing, [], 'Documentation assets or pages missing');
  console.log(JSON.stringify({ passed:true, base, checks, browser:'isolated Chromium', modelCalls:0, publicPublishing:true }));
} finally {
  await context.close();
  await browser.close();
  await new Promise((accept, reject) => server.close(error => error ? reject(error) : accept()));
}
