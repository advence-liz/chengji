import { _electron, expect } from '@playwright/test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { triageResultSchema } from '../../../packages/core/src/triage.ts';

const packaged = process.env.AI_NOTES_DESKTOP_PACKAGE;
if (!packaged || !isAbsolute(packaged)) throw new Error('Set AI_NOTES_DESKTOP_PACKAGE to the absolute path of this revision’s macOS .app');
const paid = process.argv.includes('--paid');
if (paid && !process.env.DEEPSEEK_API_KEY?.trim()) throw new Error('Paid acceptance requires an authorized DEEPSEEK_API_KEY in the process environment');
const root = resolve('test-results');
await mkdir(root, { recursive: true });
const output = await mkdtemp(join(root, 'desktop-triage-'));
const profile = join(output, 'profile');
const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', AI_NOTES_ENABLE_MODEL: paid ? '1' : '0', ...(paid ? { DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY! } : {}), LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false', OTEL_ENABLED: 'false' };
let application: Awaited<ReturnType<typeof _electron.launch>> | undefined;
let passed = false;
try {
  application = await _electron.launch({ executablePath: join(packaged, 'Contents/MacOS/AI Notes'), args: [`--user-data-dir=${profile}`], env, timeout: 30_000 });
  const page = await application.firstWindow();
  await expect(page).toHaveURL('app://notes/');
  await page.getByRole('button', { name: '请求分流', exact: true }).click();
  const panel = page.getByRole('dialog', { name: '请求分流' });
  const input = '生产环境中所有用户都无法登录，业务完全中断，需要立即恢复。';
  const text = panel.getByRole('textbox', { name: '请求内容' });
  await text.fill(input);
  const [response] = await Promise.all([
    page.waitForResponse(value => value.url() === 'app://notes/api/agents/triage' && value.request().method() === 'POST', { timeout: 100_000 }),
    panel.getByRole('button', { name: '开始分类' }).click(),
  ]);
  if (paid) {
    expect(response.status()).toBe(200);
    expect(triageResultSchema.parse(await response.json())).toMatchObject({ category: 'support', priority: 'urgent' });
    await expect(panel.getByText('技术支持', { exact: true })).toBeVisible();
    await expect(panel.getByText('紧急', { exact: true })).toBeVisible();
  } else {
    expect(response.status()).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'MODEL_DISABLED' });
    await expect(panel.getByRole('alert')).toBeVisible();
    await expect(text).toHaveValue(input);
  }
  expect(await page.evaluate(async () => (await fetch('/api/notes')).json())).toEqual([]);
  expect(await page.evaluate(async () => (await fetch('/api/conversations')).json())).toMatchObject({ items: [] });
  await page.screenshot({ path: join(output, 'triage.png') });
  passed = true;
} finally {
  try { await application?.close(); }
  finally {
    await rm(profile, { recursive: true, force: true });
    const report = join(output, 'report.json');
    await writeFile(report, JSON.stringify({ passed, mode: paid ? 'official-deepseek' : 'model-disabled', packaged }, null, 2));
    console.log(`Desktop triage report: ${report}`);
  }
}
