import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { Pool } from 'pg';
import { createApp } from '../../apps/api/src/app.ts';
import { registerStaticWeb } from '../../apps/api/src/static-web.ts';

const baseURL = 'http://127.0.0.1:4357';
const database = `library_browser_${randomUUID().replaceAll('-', '')}`;
const url = new URL(process.env.AI_NOTES_TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55439/ainotes');
const admin = new Pool({ connectionString: url.toString() });
url.pathname = `/${database}`;
const pool = new Pool({ connectionString: url.toString() });
let app: Awaited<ReturnType<typeof createApp>> | undefined;
let directory: string | undefined;

test.beforeAll(async () => {
  await admin.query(`CREATE DATABASE ${database}`);
  directory = await mkdtemp(join(tmpdir(), 'ai-notes-library-browser-'));
  app = await createApp({ pool, dataDir: directory, baseURL, authSecret: randomUUID() + randomUUID(), allowSignUp: true, registerRoutes: async instance => {
    await registerStaticWeb(instance, resolve('apps/web/dist'));
  } });
  await app.listen({ port: 4357, host: '127.0.0.1' });
});
test.afterAll(async () => {
  try { await app?.close(); }
  finally {
    await pool.end();
    try { await admin.query(`DROP DATABASE IF EXISTS ${database}`); }
    finally { await admin.end(); if (directory) await rm(directory, { recursive: true, force: true }); }
  }
});
test.use({ baseURL });

async function open(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '第一次来？创建个人账号' }).click();
  await page.getByLabel('称呼').fill('资料验收');
  await page.getByLabel('邮箱').fill(`library-${randomUUID()}@example.test`);
  await page.getByLabel('密码', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: '创建空间' }).click();
  await expect(page.getByRole('button', { name: '新建笔记', exact: true })).toBeVisible();
  const folder = await page.request.post('/api/folders', { data: { name: '研究资料' } });
  expect(folder.status()).toBe(201);
  const result = await folder.json() as { id: string };
  await page.reload();
  await page.getByRole('button', { name: '资料库', exact: true }).click();
  return result;
}

test('visually previews original images and inert HTML/SVG without network or script execution',async({page})=>{
  await open(page);const dialog=page.getByRole('dialog',{name:'资料库',exact:true});
  const outside:string[]=[];page.on('request',request=>{if(request.url().includes('preview-external.invalid'))outside.push(request.url());});
  await dialog.getByLabel('选择资料文件',{exact:true}).setInputFiles({name:'visual.png',mimeType:'image/png',buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB1cAAAAASUVORK5CYII=','base64')});
  await expect(dialog.getByRole('img',{name:'原件预览 visual.png'})).toBeVisible();
  expect(await dialog.getByRole('img',{name:'原件预览 visual.png'}).evaluate(image=>(image as HTMLImageElement).naturalWidth)).toBe(1);
  for(const [name,mime,text,selector] of [['visual.html','text/html','<h1>可视内容</h1><script>parent.libraryInjected=true</script><meta http-equiv="refresh" content="0;url=https://preview-external.invalid"><img src="https://preview-external.invalid/image"><a href="https://preview-external.invalid">链接</a>','h1'],['visual.svg','image/svg+xml','<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="red"/><script>parent.libraryInjected=true</script><image href="https://preview-external.invalid"/><foreignObject><iframe src="https://preview-external.invalid"/></foreignObject></svg>','rect']] as const){
    await dialog.getByLabel('选择资料文件',{exact:true}).setInputFiles({name,mimeType:mime,buffer:Buffer.from(text)});
    const frame=dialog.locator(`iframe[title="安全视觉预览 ${name}"]`);await expect(frame).toBeVisible();
    await expect(frame).toHaveAttribute('sandbox','');await expect(frame.contentFrame().locator(selector)).toBeVisible();
    await expect(frame.contentFrame().locator('script,meta[http-equiv="refresh"],foreignObject,iframe,a[href],image[href]')).toHaveCount(0);
    const downloaded=page.waitForEvent('download');await dialog.getByRole('link',{name:'下载原件',exact:true}).click();expect(await readFile((await (await downloaded).path())!,'utf8')).toBe(text);
  }
  expect(outside).toEqual([]);expect(await page.evaluate(()=>(window as Window & {libraryInjected?:boolean}).libraryInjected)).toBeUndefined();
  await page.screenshot({path:test.info().outputPath('safe-visual-preview.png')});
});

test('favorites persist and late keyword hits reopen exact revisions instead of latest content',async({page})=>{
  await open(page);const dialog=page.getByRole('dialog',{name:'资料库',exact:true});const text='😀前文'.repeat(1600)+'命中7319'+'后文'.repeat(50);
  await dialog.getByLabel('选择资料文件',{exact:true}).setInputFiles({name:'late-hit.txt',mimeType:'text/plain',buffer:Buffer.from(text)});
  await dialog.getByRole('button',{name:'收藏资料',exact:true}).click();await expect(dialog.getByRole('button',{name:'取消收藏资料',exact:true})).toBeVisible();
  await page.reload();await page.getByRole('button',{name:'资料库',exact:true}).click();await dialog.getByLabel('只看收藏资料').check();
  await dialog.getByRole('button',{name:'预览资料 late-hit.txt',exact:true}).click();await expect(dialog.getByRole('button',{name:'取消收藏资料',exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'关闭资料预览',exact:true}).click();await dialog.getByLabel('搜索资料',{exact:true}).fill('命中7319');
  const row=dialog.getByRole('button',{name:'预览资料 late-hit.txt',exact:true});await expect(row).toContainText('命中7319');
  const file=(await page.request.get('/api/library/files').then(response=>response.json())).items[0];
  expect((await page.request.post(`/api/library/files/${file.id}/content`,{data:{baseRevision:file.revision,text:'latest must not replace old hit'}})).status()).toBe(200);
  await row.click();await expect(dialog.getByLabel('命中版本预览',{exact:true})).toContainText('命中7319');await expect(dialog.getByLabel('命中版本预览',{exact:true})).not.toContainText('latest must not replace');
  await page.screenshot({path:test.info().outputPath('favorite-exact-keyword-hit.png')});
});

test('uploads with a durable identity, exports Chinese files and moves a mixed selection with explicit results', async({page})=>{
  const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));const folder=await open(page);
  const dialog=page.getByRole('dialog',{name:'资料库',exact:true});
  await dialog.getByLabel('选择资料文件',{exact:true}).setInputFiles({name:'处理验收.txt',mimeType:'text/plain',buffer:Buffer.from('中文成果\n旅行预算')});
  await expect(dialog.getByRole('heading',{name:'处理验收.txt',exact:true})).toBeVisible();
  const pdfEvent=page.waitForEvent('download');await dialog.getByRole('link',{name:'导出 PDF',exact:true}).click();const pdf=await pdfEvent;expect((await readFile((await pdf.path())!)).subarray(0,5).toString()).toBe('%PDF-');
  const docxEvent=page.waitForEvent('download');await dialog.getByRole('link',{name:'导出 DOCX',exact:true}).click();const docx=await docxEvent;expect((await readFile((await docx.path())!)).subarray(0,2).toString()).toBe('PK');
  await dialog.getByRole('button',{name:'重新解析已保存原件',exact:true}).click();await expect(dialog.getByText('解析：completed。',{exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'关闭资料预览',exact:true}).click();
  const note=await page.request.post('/api/notes',{data:{title:'批量笔记',document:{type:'doc',content:[]}}});expect(note.status()).toBe(201);
  await dialog.getByRole('button',{name:'刷新资料列表',exact:true}).click();
  await dialog.getByLabel('选择资料 处理验收.txt',{exact:true}).check();await dialog.getByLabel('选择资料 批量笔记',{exact:true}).check();
  await dialog.getByLabel('批量目标目录',{exact:true}).selectOption(folder.id);await dialog.getByRole('button',{name:'批量移动',exact:true}).click();await dialog.getByRole('button',{name:'确认批量操作',exact:true}).click();
  await expect(dialog.getByText(/处理验收.txt：已完成/)).toBeVisible();
  const files=await page.request.get('/api/library/files').then(response=>response.json());expect(files.items.find((item:{name:string})=>item.name==='处理验收.txt').folderId).toBe(folder.id);
  await dialog.getByText('语义索引状态与恢复',{exact:true}).click();await dialog.getByRole('button',{name:'刷新索引状态',exact:true}).click();await expect(dialog.getByText(/不可解析原件/)).toBeVisible();
  await page.screenshot({path:test.info().outputPath('library-processing.png')});expect(errors).toEqual([]);
});

test('resumes an interrupted large upload without retransmitting saved parts or duplicating originals', async ({ page }) => {
  await open(page);
  const dialog = page.getByRole('dialog', { name: '资料库', exact: true });
  const bytes = Buffer.alloc(20 * 1024 * 1024 + 17, 42);
  let interrupted = false;
  const partAttempts = new Map<number, number>();
  const sessionIds = new Set<string>();
  await page.route('**/api/library/upload-sessions/*/parts/*', async route => {
    const match = new URL(route.request().url()).pathname.match(/upload-sessions\/([^/]+)\/parts\/(\d+)$/)!;
    sessionIds.add(match[1]);
    const index = Number(match[2]);
    partAttempts.set(index, (partAttempts.get(index) ?? 0) + 1);
    if (index === 5 && !interrupted) { interrupted = true; await route.abort('failed'); }
    else await route.continue();
  });
  await dialog.getByLabel('选择资料文件', { exact: true }).setInputFiles({ name: '断点原件.bin', mimeType: 'application/octet-stream', buffer: bytes });
  await expect(dialog.getByRole('button', { name: '重试上传', exact: true })).toBeVisible();
  expect(interrupted).toBe(true);
  await dialog.getByRole('button', { name: '重试上传', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: '断点原件.bin', exact: true })).toBeVisible();
  expect(sessionIds.size).toBe(1);
  for (let index = 0; index < 5; index++) expect(partAttempts.get(index)).toBe(1);
  expect(partAttempts.get(5)).toBe(2);
  const files = await page.request.get('/api/library/files').then(response => response.json());
  const matches = files.items.filter((item: { name: string }) => item.name === '断点原件.bin');
  expect(matches).toHaveLength(1);
  const download = await page.request.get(`/api/library/files/${matches[0].id}/content`);
  expect(download.status()).toBe(200);
  expect(await download.body()).toEqual(bytes);
});

test('retains originals, safely previews text, handles revision conflicts and restores a current-material snapshot', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  const folder = await open(page);
  const dialog = page.getByRole('dialog', { name: '资料库', exact: true });
  await expect(dialog.getByRole('heading', { name: '把参考资料放在这里' })).toBeVisible();
  const original = '旅行参考\n预算 7319\n<script>window.libraryInjected=true</script>';
  await dialog.getByLabel('选择资料文件', { exact: true }).setInputFiles({ name: '旅行参考.txt', mimeType: 'text/plain', buffer: Buffer.from(original) });
  await expect(dialog.getByRole('heading', { name: '旅行参考.txt', exact: true })).toBeVisible();
  await expect(dialog.locator('.library-text')).toHaveText(original);
  expect(await page.evaluate(() => (window as Window & { libraryInjected?: boolean }).libraryInjected)).toBeUndefined();
  await dialog.getByLabel('搜索资料', { exact: true }).fill('7319');
  await expect(dialog.getByRole('button', { name: '预览资料 旅行参考.txt', exact: true })).toBeVisible();
  await dialog.getByLabel('搜索资料', { exact: true }).fill('绝不会匹配的词');
  await expect(dialog.getByRole('heading', { name: '没有找到匹配资料' })).toBeVisible();
  await dialog.getByLabel('搜索资料', { exact: true }).fill('');
  await expect(dialog.getByRole('button', { name: '预览资料 旅行参考.txt', exact: true })).toBeVisible();
  const downloadEvent = page.waitForEvent('download');
  await dialog.getByRole('link', { name: '下载原件', exact: true }).click();
  const download = await downloadEvent;
  expect(await readFile((await download.path())!, 'utf8')).toBe(original);
  await dialog.getByLabel('资料名称', { exact: true }).fill('京都参考.txt');
  await dialog.getByLabel('移动资料到文件夹').selectOption(folder.id);
  await dialog.getByRole('button', { name: '保存资料信息' }).click();
  await expect(dialog.getByRole('heading', { name: '京都参考.txt', exact: true })).toBeVisible();
  await expect(dialog.getByRole('status')).toContainText('名称和存放位置已保存');
  const files = await page.request.get('/api/library/files').then(response => response.json()) as { items: { id: string; revision: number }[] };
  const current = files.items[0];
  expect((await page.request.patch(`/api/library/files/${current.id}`, { data: { baseRevision: current.revision, name: '另一个窗口.txt' } })).status()).toBe(200);
  await dialog.getByLabel('资料名称', { exact: true }).fill('不应覆盖.txt');
  await dialog.getByRole('button', { name: '保存资料信息' }).click();
  await expect(dialog.getByRole('alert')).toContainText('资料已有新版本，未覆盖任何内容');
  await dialog.getByRole('button', { name: '刷新资料列表' }).click();
  await dialog.getByRole('button', { name: '预览资料 另一个窗口.txt', exact: true }).click();
  await expect(dialog.getByLabel('资料名称', { exact: true })).toHaveValue('另一个窗口.txt');
  await dialog.getByRole('button', { name: '移入回收站', exact: true }).click();
  await dialog.getByRole('button', { name: '资料回收站', exact: true }).click();
  await dialog.getByLabel('搜索资料', { exact: true }).fill('7319');
  await dialog.getByRole('button', { name: '预览资料 另一个窗口.txt', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '永久删除', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '恢复资料', exact: true }).click();
  await dialog.getByLabel('搜索资料', { exact: true }).fill('');
  await dialog.getByRole('button', { name: '全部资料', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '预览资料 另一个窗口.txt', exact: true })).toBeVisible();

  const backupEvent = page.waitForEvent('download');
  await expect(dialog.getByText('仅导出当前资料快照，不含版本历史或会话记忆。完整备份请使用桌面端或服务端备份。')).toBeVisible();
  await dialog.getByRole('button', { name: '导出资料快照' }).click();
  const backup = await backupEvent;
  const bytes = await readFile((await backup.path())!);
  const bundle = JSON.parse(bytes.toString()) as { format: string; files: { base64: string; sha256: string }[] };
  expect(bundle.format).toBe('ai-notes-library');
  expect(Buffer.from(bundle.files[0].base64, 'base64').toString()).toBe(original);
  await dialog.getByLabel('选择资料备份').setInputFiles({ name: 'private-backup.json', mimeType: 'application/json', buffer: bytes });
  await dialog.getByRole('button', { name: '校验并恢复备份', exact: true }).click();
  await expect(dialog.getByRole('status')).toContainText('已恢复到新的独立文件夹');
  await expect(dialog.getByRole('button', { name: '预览资料 另一个窗口.txt', exact: true })).toHaveCount(2);
  await page.screenshot({ path: test.info().outputPath('library-desktop.png') });
  expect(errors).toEqual([]);
});

test('does not execute HTML, labels unsupported extraction honestly and supports phone preview with confirmed permanent deletion', async ({ page }) => {
  await open(page);
  const dialog = page.getByRole('dialog', { name: '资料库', exact: true });
  await dialog.getByLabel('选择资料文件', { exact: true }).setInputFiles({ name: '参考.html', mimeType: 'text/html', buffer: Buffer.from('<h1>安全正文</h1><script>window.libraryInjected=true</script>') });
  await expect(dialog.getByRole('heading', { name: '参考.html', exact: true })).toBeVisible();
  await expect(dialog.locator('.library-text')).toContainText('安全正文');
  await expect(dialog.locator('.library-text')).not.toContainText('window.libraryInjected');
  expect(await page.evaluate(() => (window as Window & { libraryInjected?: boolean }).libraryInjected)).toBeUndefined();
  await dialog.getByLabel('选择资料文件', { exact: true }).setInputFiles({ name: '原件.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\nsynthetic-document') });
  await expect(dialog.getByRole('heading', { name: '原件.pdf', exact: true })).toBeVisible();
  await expect(dialog.getByText('暂不支持解析', { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog.getByRole('link', { name: '下载原件', exact: true })).toBeVisible();
  await expect(dialog.locator('.library-header')).toHaveCount(1);
  await expect.poll(async () => (await dialog.boundingBox())?.height).toBe(844);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.screenshot({ path: test.info().outputPath('library-phone-preview.png') });
  await dialog.getByRole('button', { name: '移入回收站', exact: true }).click();
  await dialog.getByRole('button', { name: '资料回收站', exact: true }).click();
  await dialog.getByRole('button', { name: '预览资料 原件.pdf', exact: true }).click();
  await dialog.getByRole('button', { name: '永久删除', exact: true }).click();
  await expect(dialog.getByText('永久删除「原件.pdf」和原件？此操作无法撤回。')).toBeVisible();
  await dialog.getByRole('button', { name: '保留资料', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '确认永久删除', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: '永久删除', exact: true }).click();
  await dialog.getByRole('button', { name: '确认永久删除', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '预览资料 原件.pdf', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('status')).toContainText('资料和原件已永久删除');
  await dialog.getByLabel('选择资料备份').setInputFiles({ name: 'broken-backup.json', mimeType: 'application/json', buffer: Buffer.from('{not json') });
  await dialog.getByRole('button', { name: '校验并恢复备份', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('这不是有效的 JSON 备份文件');
  await dialog.getByRole('button', { name: '取消恢复', exact: true }).click();
});

test('unifies notes, original documents and attachments with safe parent-note navigation', async ({ page }) => {
  await open(page);
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl+55UAAAAASUVORK5CYII=', 'base64');
  const asset = await page.request.post('/api/assets', { multipart: { file: { name: '关联图片.png', mimeType: 'image/png', buffer: image } } });
  expect(asset.status()).toBe(201);
  const media = await asset.json() as { id: string; url: string };
  const note = await page.request.post('/api/notes', { data: { title: '综合笔记', document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '统一入口正文7319' }] }, { type: 'image', attrs: { src: media.url, alt: '属性不该成为正文' } }] } } });
  expect(note.status()).toBe(201);
  const file = await page.request.post('/api/library/files', { multipart: { file: { name: '综合资料.txt', mimeType: 'text/plain', buffer: Buffer.from('统一入口正文7319') } } });
  expect(file.status()).toBe(201);
  const dialog = page.getByRole('dialog', { name: '资料库', exact: true });
  await dialog.getByRole('button', { name: '刷新资料列表' }).click();
  await expect(dialog.getByRole('button', { name: '打开笔记 综合笔记', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '预览附件 关联图片.png', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '预览资料 综合资料.txt', exact: true })).toBeVisible();
  await dialog.getByLabel('资料类型', { exact: true }).selectOption('asset');
  await expect(dialog.getByRole('button', { name: '打开笔记 综合笔记', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: '预览附件 关联图片.png', exact: true }).click();
  await expect(dialog.getByRole('link', { name: '下载附件原件', exact: true })).toHaveAttribute('href', media.url);
  await expect(dialog.getByRole('button', { name: '打开所属笔记 综合笔记', exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('materials-phone.png') });
  await dialog.getByRole('button', { name: '打开所属笔记 综合笔记', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '资料库', exact: true })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: '笔记标题', exact: true })).toHaveValue('综合笔记');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole('button', { name: '资料库', exact: true }).click();
  await dialog.getByLabel('搜索资料', { exact: true }).fill('7319');
  await expect(dialog.getByRole('button', { name: '打开笔记 综合笔记', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '预览资料 综合资料.txt', exact: true })).toBeVisible();
  await dialog.getByLabel('搜索资料', { exact: true }).fill('属性不该成为正文');
  await expect(dialog.getByRole('heading', { name: '没有找到匹配资料' })).toBeVisible();
});

test('semantic mode discloses partial fixture coverage, opens real sources and never disguises an unavailable model', async ({ page }) => {
  await open(page);
  const noteResponse = await page.request.post('/api/notes', { data: { title: '语义来源笔记', document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '0123456789ab远程旅行装备清单' }] }] } } });
  expect(noteResponse.status()).toBe(201);
  const note = await noteResponse.json() as { id: string; revision: number };
  const fileResponse = await page.request.post('/api/library/files', { multipart: { file: { name: '语义来源资料.txt', mimeType: 'text/plain', buffer: Buffer.from('0123456789ab登山准备事项') } } });
  expect(fileResponse.status()).toBe(201);
  const file = await fileResponse.json() as { id: string; revision: number };
  let unavailable = false;
  const semanticQueries:URLSearchParams[]=[];
  await page.route('**/api/workspace/semantic-search?*', async route => {
    semanticQueries.push(new URL(route.request().url()).searchParams);
    if (unavailable) return route.fulfill({ status: 503, json: { error: 'fixture model unavailable' } });
    await route.fulfill({ json: { mode: 'semantic', model: 'browser-contract-fixture', items: [
      { source: { kind: 'note', id: note.id, title: '语义来源笔记', revision: note.revision }, text: '远程旅行装备清单', offset: 12, nextOffset: null, score: 0.8 },
      { source: { kind: 'file', id: file.id, title: '语义来源资料.txt', revision: file.revision }, text: '登山准备事项', offset: 12, nextOffset: null, score: 0.7 },
    ], index: { state: 'partial', indexedSources: 2, pendingSources: 3, limited: true, candidateTruncated:false,candidateLimit:10000,eligibleSources:5,unavailableFiles:2,coverage:'2 份不可读原件未参与语义检索，不计入待索引数量。' } } });
  });
  const dialog = page.getByRole('dialog', { name: '资料库', exact: true });
  await dialog.getByLabel('资料更新起始日期',{exact:true}).fill('2026-01-01');await dialog.getByLabel('资料更新截止日期',{exact:true}).fill('2026-01-03');
  await dialog.getByLabel('资料类型', { exact: true }).selectOption('asset');
  await dialog.getByRole('button', { name: '语义搜索', exact: true }).click();
  await expect(dialog.getByLabel('资料类型', { exact: true })).toHaveValue('');
  await expect(dialog.getByLabel('资料类型', { exact: true }).locator('option[value="asset"]')).toBeDisabled();
  await expect(dialog.getByRole('button', { name: '资料回收站', exact: true })).toBeDisabled();
  await expect(dialog.getByText('输入你想找的意思')).toBeVisible();
  await dialog.getByLabel('搜索资料', { exact: true }).fill('出门前要带什么');
  await expect(dialog.getByText('已索引 2/5 份可索引资料；3 份待索引。排名候选未截断。2 份不可读原件未参与语义检索，不计入待索引数量。')).toBeVisible();
  await expect(dialog.getByLabel('资料更新起始日期',{exact:true})).toHaveValue('2026-01-01');expect(Object.fromEntries(semanticQueries.at(-1)!)).toMatchObject({updatedFrom:'2026-01-01T00:00:00.000Z',updatedTo:'2026-01-03T23:59:59.999Z'});
  await expect(dialog.getByText('语义搜索仅包含未删除笔记和文档的可读正文，不包含图片或音频附件；按相关性展示最多 20 个片段。')).toBeVisible();
  // The query is a synthetic semantic fixture; history reads and mutations use the real API.
  expect((await page.request.post(`/api/library/files/${file.id}/content`, { data: { baseRevision: file.revision, text: '最新文件正文999元' } })).status()).toBe(200);
  expect((await page.request.patch(`/api/notes/${note.id}`, { data: { baseRevision: note.revision, title: '语义来源笔记', document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '最新笔记正文999元' }] }] } } })).status()).toBe(200);
  const fileRead = page.waitForRequest(request => new URL(request.url()).pathname === `/api/workspace/sources/file/${file.id}`);
  await dialog.getByRole('button', { name: '打开语义来源 语义来源资料.txt', exact: true }).click();
  expect((await fileRead).url()).toContain('revision=1&offset=12&limit=4000');
  await expect(dialog.getByRole('heading', { name: '语义来源资料.txt', exact: true })).toBeVisible();
  const preview = dialog.locator('.workspace-source-preview');
  await expect(preview).toContainText('登山准备事项');
  await expect(preview).not.toContainText('0123456789ab');
  await expect(preview).not.toContainText('最新文件正文999元');
  await dialog.getByRole('button', { name: '关闭命中版本预览', exact: true }).click();
  expect((await page.request.delete(`/api/library/files/${file.id}`, { data: { baseRevision: 2 } })).status()).toBe(200);
  await dialog.getByRole('button', { name: '打开语义来源 语义来源资料.txt', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('无法取得此版本时不会替换成最新内容');
  await expect(preview).toHaveCount(0);
  await dialog.getByRole('button', { name: '关闭命中版本预览', exact: true }).click();
  const noteRead = page.waitForRequest(request => new URL(request.url()).pathname === `/api/workspace/sources/note/${note.id}`);
  await dialog.getByRole('button', { name: '打开语义来源 语义来源笔记', exact: true }).click();
  expect((await noteRead).url()).toContain('revision=1&offset=12&limit=4000');
  await expect(preview).toContainText('远程旅行装备清单');
  await expect(preview).not.toContainText('0123456789ab');
  await expect(preview).not.toContainText('最新笔记正文999元');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('semantic-phone.png') });
  await dialog.getByRole('button', { name: '另行打开当前笔记', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '笔记标题', exact: true })).toHaveValue('语义来源笔记');
  await expect(page.getByTestId('note-body')).toContainText('最新笔记正文999元');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole('button', { name: '资料库', exact: true }).click();
  unavailable = true;
  await dialog.getByRole('button', { name: '语义搜索', exact: true }).click();
  await dialog.getByLabel('搜索资料', { exact: true }).fill('语义来源');
  await expect(dialog.getByRole('alert')).toContainText('离线语义模型尚不可用，未执行语义搜索。可切回全文搜索。');
  await expect(dialog.getByRole('button', { name: '打开语义来源 语义来源笔记', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: '全文搜索', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '打开笔记 语义来源笔记', exact: true })).toBeVisible();
});

test('real offline multilingual model finds a non-literal budget paraphrase and opens the owned note', async ({ page }) => {
  test.skip(!process.env.AI_NOTES_SEMANTIC_MODEL_DIR, 'Requires an explicitly prepared and checksum-verified offline model directory');
  test.setTimeout(60_000);
  await open(page);
  const text = '推荐经济实惠的旅程，尽量控制旅游预算。';
  const query = '这次出行我不想花太多钱';
  for (const [title, content] of [['节约出行规划', text], ['周末菜谱', '把番茄切块，煮面条后加盐，最后撒葱花。']]) {
    expect((await page.request.post('/api/notes', { data: { title, document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: content }] }] } } })).status()).toBe(201);
  }
  const dialog = page.getByRole('dialog', { name: '资料库', exact: true });
  await dialog.getByLabel('搜索资料', { exact: true }).fill(query);
  await expect(dialog.getByRole('heading', { name: '没有找到匹配资料' })).toBeVisible();
  const response = page.waitForResponse(response => response.url().includes('/api/workspace/semantic-search?'));
  await dialog.getByRole('button', { name: '语义搜索', exact: true }).click();
  const semanticResponse = await response;
  expect(semanticResponse.status(), await semanticResponse.text()).toBe(200);
  const result = await semanticResponse.json() as { mode: string; model: string; items: { source: { title: string }; score: number }[]; index: { indexedSources:number;eligibleSources:number;pendingSources:number;candidateTruncated:boolean } };
  expect(result.mode).toBe('semantic');
  expect(result.model).toMatch(/^multilingual-minilm-q8:/);
  expect(result.items[0]?.source.title).toBe('节约出行规划');
  expect(result.items[0]?.score).toBeGreaterThan(0.45);
  await expect(dialog.locator('.library-semantic-hit').first()).toContainText('节约出行规划');
  expect(result.index.pendingSources).toBe(0);
  expect(result.index.candidateTruncated).toBe(false);
  await expect(dialog.getByText(`已索引 ${result.index.indexedSources}/${result.index.eligibleSources} 份可索引资料；${result.index.pendingSources} 份待索引。`,{exact:false})).toBeVisible();
  await expect(dialog.getByText('排名候选未截断。',{exact:false})).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('semantic-real-model.png') });
  await dialog.getByRole('button', { name: '打开语义来源 节约出行规划', exact: true }).click();
  await expect(dialog.locator('.workspace-source-preview')).toContainText(text);
  await dialog.getByRole('button', { name: '另行打开当前笔记', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '笔记标题', exact: true })).toHaveValue('节约出行规划');
  await expect(page.getByTestId('note-body')).toContainText(text);
});

test('cancel stops waiting for upload without claiming that the server rolled it back', async ({ page }) => {
  await open(page);
  const dialog = page.getByRole('dialog', { name: '资料库', exact: true });
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  let intercepted: () => void = () => {};
  const started = new Promise<void>(resolve => { intercepted = resolve; });
  await page.route('**/api/library/files?requestId=*', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    intercepted();
    await held;
    await route.abort('aborted');
  });
  try {
    await dialog.getByLabel('选择资料文件', { exact: true }).setInputFiles({ name: '取消上传.txt', mimeType: 'text/plain', buffer: Buffer.from('尚未发送到服务端') });
    await started;
    await expect(dialog.getByRole('button', { name: '取消上传', exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: '取消上传', exact: true }).click();
    await expect(dialog.getByRole('status')).toContainText('服务端结果尚待核查');
    await expect(dialog.getByRole('button', { name: '上传资料', exact: true })).toBeEnabled();
  } finally { release(); }
});
