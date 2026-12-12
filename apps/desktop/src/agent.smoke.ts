import { _electron, expect } from '@playwright/test';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

if (process.argv.slice(2).join(' ') !== '--paid') throw new Error('Requires explicit --paid; this acceptance calls DeepSeek and is not part of verify');
const packagedApp = process.env.AI_NOTES_DESKTOP_PACKAGE;
if (!packagedApp || !path.isAbsolute(packagedApp) || !packagedApp.endsWith('.app')) throw new Error('Requires an absolute AI_NOTES_DESKTOP_PACKAGE macOS development bundle');
if (!process.env.DEEPSEEK_API_KEY?.trim()) throw new Error('DEEPSEEK_API_KEY is missing');
await mkdir('test-results', { recursive: true });
const output = await realpath(await mkdtemp(path.resolve('test-results/desktop-agent-')));
const root = path.join(output, 'notes');
await mkdir(root);
const file = path.join(root, 'plan.md');
const original = '# 合成旅行计划\n周六参观博物馆。\n';
const replacement = `${original}本机 Agent 验收通过。\n`;
await writeFile(file, original);
const application = await _electron.launch({
  executablePath: path.join(packagedApp, 'Contents/MacOS/AI Notes'),
  args: [`--user-data-dir=${path.join(output, 'profile')}`, '--local-files'],
  env: {
    PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '',
    AI_NOTES_ENABLE_MODEL: '1', AI_NOTES_MODEL_PROVIDER: 'deepseek', AI_NOTES_MODEL: 'deepseek-flash',
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
    LANGSMITH_TRACING: 'false', LANGSMITH_TRACING_V2: 'false', LANGCHAIN_TRACING: '', LANGCHAIN_TRACING_V2: 'false',
    OTEL_ENABLED: 'false', LANGSMITH_OTEL_ENABLED: 'false', LANGCHAIN_OTEL_ENABLED: 'false',
  },
  timeout: 30_000,
});
const page = await application.firstWindow();
const checks: string[] = [];
let generationRequests = 0;
try {
  await application.evaluate(({ dialog }, fixtureRoot) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixtureRoot] });
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
  }, root);
  await page.locator('#choose').click();
  await expect(page.locator('#directory')).toHaveText(root);
  await page.locator('#path').fill('plan.md');
  await page.locator('#read').click();
  await expect(page.locator('#before')).toHaveValue(original);
  await page.locator('#instruction').fill('请调用 propose_file_changes 工具，仅在原文件末尾追加一行“本机 Agent 验收通过。”，其余原文逐字保留，保留末尾换行。不写解释，不再调用其它工具。');
  await page.locator('#generate').click();
  await expect(page.locator('#status')).toHaveText('已取消，不会发送给模型');
  expect(await readFile(file, 'utf8')).toBe(original);
  checks.push('cancel-before-model');
  await application.evaluate(({ dialog }) => {
    dialog.showMessageBox = async (options) => {
      if (options.title === '将本次文件内容发送给模型？' && (!('detail' in options) || !options.detail?.includes('DeepSeek'))) throw new Error('Unexpected provider consent');
      return { response: 1, checkboxChecked: false };
    };
  });
  generationRequests++;
  await page.locator('#generate').click();
  await expect(page.locator('#status')).not.toHaveText('处理中…', { timeout: 80_000 });
  await expect(page.locator('#status')).toHaveText('AI 提案已生成；原文件尚未修改');
  await expect(page.locator('#after')).toHaveValue(replacement);
  expect(await readFile(file, 'utf8')).toBe(original);
  await page.screenshot({ path: path.join(output, 'proposal.png'), fullPage: true });
  checks.push('real-deepseek-local-worker', 'exact-proposal', 'original-unchanged-before-confirmation');
  await page.locator('#accept').click();
  await expect(page.locator('#status')).toHaveText('原文件已更新，备份已保留');
  expect(await readFile(file, 'utf8')).toBe(replacement);
  checks.push('confirmed-original-write');
  await page.locator('#restore').click();
  await expect(page.locator('#status')).toHaveText('已恢复修改前内容');
  expect(await readFile(file, 'utf8')).toBe(original);
  await page.screenshot({ path: path.join(output, 'restored.png'), fullPage: true });
  checks.push('backup-restore');
  await writeFile(path.join(output, 'report.json'), JSON.stringify({ passed: true, provider: 'deepseek', model: 'deepseek-flash', generationRequests, automaticRetries: 0, packagedApp, checks, dialogAcceptance: 'Native dialogs answered deterministically by acceptance harness; model and filesystem are real' }, null, 2));
  console.log(`PASS packaged local Agent; one generation, no replay. Evidence: ${output}`);
} catch {
  await page.screenshot({ path: path.join(output, 'failure.png'), fullPage: true }).catch(() => {});
  await writeFile(path.join(output, 'report.json'), JSON.stringify({ passed: false, generationRequests, automaticRetries: 0, checks }, null, 2));
  console.error(`FAIL packaged local Agent; inspect local screenshot. Evidence: ${output}`);
  process.exitCode = 1;
} finally { await application.close(); }
