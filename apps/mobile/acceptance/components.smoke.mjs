import { chromium, expect } from '@playwright/test';
import { mkdtemp, readFile, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';

const mobile = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.AI_NOTES_COMPONENT_PORT ?? 8096);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Choose a valid isolated component port');
const free = createServer(); await new Promise((yes, no) => { free.once('error', no); free.listen(port, '127.0.0.1', yes); }); await new Promise(yes => free.close(yes));
const project = await mkdtemp(join(tmpdir(), 'ai-notes-mobile-ui-'));
const evidence = await mkdtemp(join(tmpdir(), 'ai-notes-mobile-ui-evidence-'));
const packageJson = JSON.parse(await readFile(join(mobile, 'package.json'), 'utf8'));
await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'mobile-components-fixture', private: true, main: 'index.ts', dependencies: packageJson.dependencies }));
await writeFile(join(project, 'index.ts'), `import ${JSON.stringify(join(mobile, 'acceptance/components.web.tsx'))};\n`);
await writeFile(join(project, 'metro.config.cjs'), `const {getDefaultConfig}=require(${JSON.stringify(join(mobile, 'node_modules/expo/metro-config'))});const config=getDefaultConfig(__dirname);config.watchFolders=[${JSON.stringify(resolve(mobile, '../..'))}];config.resolver.nodeModulesPaths=[${JSON.stringify(join(mobile, 'node_modules'))}];module.exports=config;\n`);
await symlink(join(mobile, 'node_modules'), join(project, 'node_modules'));
const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'USER', 'SHELL'].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
const server = spawn(process.execPath, [join(mobile, 'node_modules/expo/bin/cli'), 'start', project, '--web', '--port', String(port), '--localhost'], { cwd: mobile, env: { ...env, CI: '1', EXPO_OFFLINE: '1', EXPO_NO_TELEMETRY: '1', BROWSER: 'none' }, stdio: ['ignore', 'pipe', 'pipe'] });
let logs = ''; server.stdout.on('data', chunk => { logs += chunk; }); server.stderr.on('data', chunk => { logs += chunk; });
let browser; const results = []; const errors = [];
try {
  await new Promise((yes, no) => { const deadline = setTimeout(() => no(new Error('Expo component server startup timed out')), 45000); const check = chunk => { if (String(chunk).includes(`http://localhost:${port}`)) { clearTimeout(deadline); yes(); } }; server.stdout.on('data', check); server.once('exit', code => { clearTimeout(deadline); no(new Error(`Expo component server exited ${code}`)); }); });
  browser = await chromium.launch({ channel: process.env.AI_NOTES_TEST_BROWSER ?? 'chromium', headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.on('pageerror', error => errors.push(error.message));
  const button = name => page.getByRole('button', { name, exact: true });
  async function fresh() { await page.goto(`http://localhost:${port}`); await page.getByText('Mobile 组件验收（合成 API，无登录/模型）', { exact: true }).waitFor({ timeout: 60000 }); }
  await fresh();
  await button('验收资料库').click();
  await page.getByLabel('搜索资料', { exact: true }).fill('旅行'); await button('搜索').click();
  await button('预览 合成旅行资料.txt').click();
  await expect(page.getByText('<script>不会执行</script>\n合成纯文本预览', { exact: true })).toBeVisible();
  await page.getByLabel('文档名称', { exact: true }).fill('合成新名称.txt'); await button('保存文档名称').click();
  await expect.poll(() => page.evaluate(() => globalThis.__mobileAcceptance.calls.filter(call => call.path.startsWith('/api/library/files/') && call.body?.name))).toHaveLength(1);
  await button('导出原件 合成旅行资料.txt').click();
  await expect(page.getByText('当前平台不支持系统文件导出，请在原生应用中操作', { exact: true })).toBeVisible();
  await button('上传文档（20 MB 内）').click(); await expect(page.getByText('此移动端载体的文件上传需在原生应用中操作；浏览器请使用 Web 资料库', { exact: true })).toBeVisible();
  await page.getByLabel('搜索资料', { exact: true }).fill(''); await button('搜索').click();
  await button('打开所属笔记 合成笔记2').click(); await expect(page.getByText(/^已定位笔记/)).toBeVisible();
  await button('加载更多资料').click(); await expect(button('打开笔记 合成笔记11')).toBeVisible();
  await page.screenshot({ path: join(evidence, 'materials-390.png'), fullPage: true }); results.push('material search, text preview, rename, unsupported export, source navigation, pagination');

  await fresh(); await button('验收选择器').click();
  for (const name of ['合成旅行资料.txt（file）', '合成录音.m4a（asset）', '合成笔记2（note）', '合成笔记3（note）', '合成笔记4（note）', '合成笔记5（note）']) await button(name).click();
  await button('加载更多参考资料').click();
  for (const index of [6, 7, 8, 9]) await button(`合成笔记${index}（note）`).click();
  await button('合成目录').click(); await expect(page.getByText('每轮最多选择 10 项资料', { exact: true })).toBeVisible();
  await button('已选 · 合成旅行资料.txt（file）').click(); await button('合成目录').click();
  await button('合成提纲方法').click(); await button('允许本轮云端资料写入（默认关闭）').click();
  await page.screenshot({ path: join(evidence, 'resources-390.png'), fullPage: true }); results.push('combined resource cap, immutable deselection, folder, personal Skill, explicit grant');

  await fresh(); await button('验收审批').click();
  await page.evaluate(() => { globalThis.__mobileAcceptance.failResume = true; }); await button('批准此操作').click();
  await expect(page.getByText('合成网络失败，请重试；输入仍保留', { exact: true })).toBeVisible(); await expect(button('批准此操作')).toBeVisible();
  await page.evaluate(() => { globalThis.__mobileAcceptance.failResume = false; }); await button('批准此操作').click();
  await expect(page.getByText('执行状态：排队中', { exact: true })).toBeVisible(); await expect(button('批准此操作')).toHaveCount(0); await expect(page.getByText(/这不代表操作已成功/)).toBeVisible();
  await button('停止本次执行').click(); await expect(page.getByText('执行状态：已停止', { exact: true })).toBeVisible();
  await fresh(); await page.evaluate(() => globalThis.__mobileAcceptance.setClarification()); await button('验收审批').click();
  await page.getByLabel('补充信息', { exact: true }).fill('保留的合成目的地'); await page.evaluate(() => { globalThis.__mobileAcceptance.failResume = true; }); await button('提交补充信息').click();
  await expect(page.getByText('合成网络失败，请重试；输入仍保留', { exact: true })).toBeVisible(); await expect(page.getByLabel('补充信息', { exact: true })).toHaveValue('保留的合成目的地');
  await page.evaluate(() => { globalThis.__mobileAcceptance.failResume = false; }); await button('提交补充信息').click(); await expect(page.getByText('执行状态：排队中', { exact: true })).toBeVisible();
  await page.screenshot({ path: join(evidence, 'resume-390.png'), fullPage: true }); results.push('approval failure/retry, queued not success, cancellation, clarification failure preserves answer');

  for (const waiting of ['waiting_approval', 'waiting_input']) {
    await fresh(); await page.evaluate(status => globalThis.__mobileAcceptance.seedWaiting(status), waiting);
    await button('会话历史').click(); await button('刷新会话历史').click(); await page.getByText('合成暂停对话', { exact: true }).click();
    await page.getByLabel('给 AI 助手的消息', { exact: true }).fill('暂停期间保留的新草稿');
    await expect(button('发送消息')).toBeDisabled(); await expect(button('后台执行')).toBeDisabled();
    await expect(page.getByText(`执行状态：${waiting === 'waiting_approval' ? '等待批准' : '等待补充信息'}`, { exact: true })).toBeVisible();
    await page.clock.install(); await page.clock.fastForward(100);
    const before = await page.evaluate(() => globalThis.__mobileAcceptance.calls.filter(call => /^\/api\/conversations\/[^/]+$/.test(call.path)).length);
    await page.clock.fastForward(6500);
    const after = await page.evaluate(() => globalThis.__mobileAcceptance.calls.filter(call => /^\/api\/conversations\/[^/]+$/.test(call.path)).length); expect(after).toBe(before);
    const runs = await page.evaluate(() => globalThis.__mobileAcceptance.calls.filter(call => call.path.startsWith('/api/runs?'))); expect(runs.length).toBeGreaterThan(0); expect(runs.every(call => call.path.endsWith('845c6450-b6c1-40f8-ad20-000000000032'))).toBe(true);
    if (waiting === 'waiting_approval') await button('批准此操作').click();
    else { await page.getByLabel('补充信息', { exact: true }).fill('合成补充答案'); await button('提交补充信息').click(); }
    await expect(button('发送消息')).toBeDisabled(); await expect(button('后台执行')).toBeDisabled();
    await page.evaluate(() => globalThis.__mobileAcceptance.completeRun()); await page.clock.fastForward(2500);
    await expect(button('发送消息')).toBeEnabled(); await expect(button('后台执行')).toBeEnabled(); await expect(page.getByLabel('给 AI 助手的消息', { exact: true })).toHaveValue('暂停期间保留的新草稿');
    await button('发送消息').click(); await expect(page.getByText('合成新回答', { exact: true })).toBeVisible(); await expect(page.getByLabel('给 AI 助手的消息', { exact: true })).toHaveValue('');
    await page.clock.resume();
  }
  results.push('approval/input waits block sync and background sends without detail polling, current request only, resume preserves draft and unlocks sending');

  await fresh(); await button('选择本轮资料与 Skill').click(); await button('合成旅行资料.txt（file）').click(); await button('合成提纲方法').click(); await button('允许本轮云端资料写入（默认关闭）').click(); await button('完成选择').click();
  await page.getByLabel('给 AI 助手的消息', { exact: true }).fill('后台整理合成资料'); await page.evaluate(() => { globalThis.__mobileAcceptance.failBackgroundOnce = true; }); await button('后台执行').click();
  await expect(button('确认后台任务受理结果')).toBeVisible(); await expect(page.getByLabel('给 AI 助手的消息', { exact: true })).toHaveValue('后台整理合成资料'); await expect(page.getByText('本轮云端写入关闭', { exact: true })).toBeVisible();
  await button('确认后台任务受理结果').click(); await expect(page.getByText('后台任务', { exact: true }).first()).toBeVisible();
  const submissions = await page.evaluate(() => globalThis.__mobileAcceptance.calls.filter(call => call.path === '/api/tasks' && call.body));
  expect(submissions).toHaveLength(2); expect(submissions[0].body).toEqual(submissions[1].body); expect(submissions[0].body.contextFileIds).toHaveLength(1); expect(submissions[0].body.allowWorkspaceWrites).toBe(true);
  await button('请求停止任务').click(); await expect(page.getByText(/已请求停止，正在结束/)).toBeVisible();
  await button('打开任务对话').click(); await expect(page.getByText(/合成载体未配置此路径/)).toBeVisible();
  await button('验收任务').click(); await page.evaluate(() => globalThis.__mobileAcceptance.setTaskStatus('failed')); await button('刷新后台任务').click(); await button('按原参数重试任务').click(); await expect(page.getByText('排队中 · 尝试 1', { exact: true })).toBeVisible();
  await page.screenshot({ path: join(evidence, 'tasks-390.png'), fullPage: true });
  await page.clock.install(); await button('验收资料库').click(); const before = await page.evaluate(() => globalThis.__mobileAcceptance.calls.filter(call => call.path.startsWith('/api/tasks?')).length); await page.clock.fastForward(7000); const after = await page.evaluate(() => globalThis.__mobileAcceptance.calls.filter(call => call.path.startsWith('/api/tasks?')).length); expect(after).toBe(before);
  results.push('uncertain background request retains draft/identity/options, write grant resets, task cancel/retry, hidden polling stops');
  await fresh(); await page.evaluate(() => { globalThis.__mobileAcceptance.setClarification(); globalThis.__mobileAcceptance.setTaskStatus('waiting_input'); }); await button('验收任务').click();
  await page.getByLabel('补充信息', { exact: true }).fill('旧执行的未提交回答');
  await page.evaluate(() => globalThis.__mobileAcceptance.setTaskFollowup()); await button('刷新后台任务').click();
  await expect(page.getByText('合成追问的新问题', { exact: true })).toBeVisible();
  await expect(page.getByLabel('补充信息', { exact: true })).toHaveValue('');
  await page.getByLabel('补充信息', { exact: true }).fill('只提交给追问'); await button('提交补充信息').click();
  const followup = await page.evaluate(() => globalThis.__mobileAcceptance.calls.filter(call => call.path.endsWith('/resume')).at(-1));
  expect(followup.path).toBe('/api/runs/845c6450-b6c1-40f8-ad20-000000000061/resume');
  expect(followup.body).toEqual({ pendingId: '845c6450-b6c1-40f8-ad20-000000000062', answer: '只提交给追问' });
  results.push('task follow-up uses active request/run/pending identity; old answer state is discarded');
  expect(errors).toEqual([]);
  const report = { acceptance: 'RN Web components only', backend: 'synthetic in-memory API', nativeDevice: false, authenticatedLogin: false, paidModelCalls: 0, results, errors, evidence };
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2));
} catch (error) { await writeFile(join(evidence, 'failure.json'), JSON.stringify({ error: String(error), results, errors, logs }, null, 2)); console.error(`Component evidence: ${evidence}`); throw error; }
finally { await browser?.close(); server.kill('SIGTERM'); await new Promise(resolve => { if (server.exitCode !== null) resolve(); else server.once('exit', resolve); }); await rm(project, { recursive: true, force: true }); }
