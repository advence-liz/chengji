import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { _electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import type { PersonalMemory } from '../packages/core/src/index.ts';

const forget = process.argv.includes('--forget');
if (process.argv.slice(2).some(arg => arg !== '--forget')) throw new Error('Only --forget is supported');
const mode = forget ? 'forget' : 'correction';
const packaged = process.env.AI_NOTES_DESKTOP_PACKAGE;
if (!packaged) throw new Error('Select the current production .app with AI_NOTES_DESKTOP_PACKAGE');
await mkdir(resolve('test-results'), { recursive: true }); await mkdir(resolve('.data'), { recursive: true });
const output = await mkdtemp(resolve(`test-results/desktop-memory-${mode}-`));
const directory = await mkdtemp(resolve(`.data/desktop-memory-${mode}-`)), profile = join(directory, 'profile');
let application: ElectronApplication | undefined, failure: unknown, phase = 'initialize';
const errors: string[] = [], outside: string[] = [], checks: string[] = [];
const launch = async () => {
  application = await _electron.launch({ executablePath: join(packaged, 'Contents/MacOS/Chengji'), args: [`--user-data-dir=${profile}`], env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', AI_NOTES_ENABLE_MODEL: '0', LANGCHAIN_TRACING: '', LANGSMITH_TRACING: 'false', LANGSMITH_TRACING_V2: 'false', LANGCHAIN_TRACING_V2: 'false', LANGSMITH_OTEL_ENABLED: 'false', OTEL_ENABLED: 'false' }, timeout: 60000 });
  const page = await application.firstWindow({ timeout: 60000 }); page.on('pageerror', () => errors.push('renderer-error')); page.on('request', request => { if (/^https?:/.test(request.url())) outside.push(new URL(request.url()).origin); });
  await expect(page.getByRole('button', { name: '新对话', exact: true })).toBeVisible({ timeout: 30000 }); return page;
};
const memories = (page: Page) => page.evaluate(async () => fetch('/api/memories').then(response => response.json())) as Promise<PersonalMemory[]>;
try {
  let page = await launch(); const id = randomUUID(), requestId = randomUUID();
  const original = await page.evaluate(async ({ id, requestId, forget }) => {
    const memory = await fetch('/api/memories', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: '旅行偏好', value: '优先公园' }) }); if (!memory.ok) throw new Error('Synthetic memory setup failed');
    const conversation = await fetch('/api/conversations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, requestId, noteId: null, content: forget ? '合成测试：忘记旅行偏好' : '合成测试：更正旅行偏好' }) }); if (!conversation.ok) throw new Error('Synthetic conversation setup failed');
    return memory.json();
  }, { id, requestId, forget }) as PersonalMemory;
  await application!.close(); application = undefined;
  // Seed only this newly-created, CLOSED synthetic profile. No product test endpoint,
  // renderer injection or provider substitute is added to the production package.
  phase = 'seed-closed-synthetic-history'; const database = new PGlite(join(profile, 'workspace', 'postgres')); await database.waitReady;
  try {
    const memorySuggestion = forget
      ? { action: 'delete', key: '旅行偏好', value: '优先公园', reason: '合成用户明确要求忘记', result: { status: 'applied', operation: 'deleted', previousValue: '优先公园', message: '已自动从个人记忆删除' } }
      : { key: '旅行偏好', value: '优先安排博物馆', reason: '合成用户更正偏好', result: { status: 'applied', operation: 'updated', previousValue: '优先公园', message: '已自动更新这条个人记忆' } };
    const businessResults = forget ? [{ tool: 'search_personal_memories', query: { query: '旅行偏好' }, data: { memories: [{ key: '旅行偏好', value: '优先公园' }] } }] : [];
    const seeded = await database.query("UPDATE agent_messages SET status='completed',content=$2,error=NULL,memory_suggestion=$3,business_results=$4 WHERE conversation_id=$1 AND role='assistant' RETURNING id", [id, forget ? '已忘记。' : '已更新。', JSON.stringify(memorySuggestion), JSON.stringify(businessResults)]);
    expect(seeded.rows).toHaveLength(1);
    if (forget) await database.query('DELETE FROM personal_memories WHERE id=$1', [original.id]);
    else await database.query("UPDATE personal_memories SET value=$2,revision=2,updated_at=now() WHERE id=$1", [original.id, '优先安排博物馆']);
  } finally { await database.close(); }
  page = await launch(); await page.goto(`app://notes/#conversation=${id}`);
  const card = page.getByRole('region', { name: '个人记忆更新' });
  if (forget) {
    phase = 'automatic-forget-status';
    await expect(card).toContainText('已自动删除这条记忆'); await expect(card).toContainText('优先公园'); await expect(card).toContainText('不会删除原来的聊天和摘要');
    expect(await memories(page)).toEqual([]);
    await expect(card.getByRole('button', { name: '确认忘记这条记忆', exact: true })).toHaveCount(0);
    const recall = page.getByRole('region', { name: '本轮查询到的个人记忆' }); await expect(recall).toContainText('优先公园'); await expect(recall).toContainText('查询时的内容'); checks.push('synthetic historical query is visible with an explicit historical boundary');
    await card.scrollIntoViewIfNeeded(); await page.screenshot({ path: join(output, 'automatic-forget.png'), fullPage: true });
    await page.reload(); await expect(card).toContainText('已自动删除这条记忆'); await expect(recall).toContainText('优先公园'); checks.push('reload preserves the automatic delete result and historical query evidence without a confirmation button');
  } else {
    phase = 'automatic-update-status';
    await expect(card).toContainText('已自动更新个人记忆'); await expect(card).toContainText('优先公园'); await expect(card).toContainText('优先安排博物馆');
    expect(await memories(page)).toEqual([expect.objectContaining({ id: original.id, value: '优先安排博物馆', revision: 2 })]);
    await expect(card.getByRole('button', { name: '确认更正记忆', exact: true })).toHaveCount(0);
    await card.getByText('之前', { exact: true }).scrollIntoViewIfNeeded(); await expect(card.getByText('之前', { exact: true })).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: join(output, 'automatic-correction.png'), fullPage: true });
    await page.reload(); await expect(card).toContainText('已自动更新个人记忆'); checks.push('packaged app displays the automatically updated value and previous value without confirmation');
    phase = 'manual-memory-management';
    await card.getByRole('button', { name: '管理个人记忆', exact: true }).click();
    const manager = page.getByRole('region', { name: '个人记忆管理' });
    await expect(manager).toContainText('助手会自动维护个人记忆');
    await manager.getByRole('button', { name: '编辑旅行偏好', exact: true }).click();
    await page.getByLabel('记忆内容', { exact: true }).fill('优先城市步行');
    await page.getByRole('button', { name: '保存记忆', exact: true }).click();
    await expect(manager).toContainText('优先城市步行');
    expect(await memories(page)).toEqual([expect.objectContaining({ id: original.id, value: '优先城市步行', revision: 3 })]);
    await manager.getByRole('button', { name: '删除旅行偏好', exact: true }).click();
    await page.getByRole('button', { name: '确认删除记忆', exact: true }).click();
    await expect(manager).toContainText('还没有个人记忆');
    expect(await memories(page)).toEqual([]); checks.push('packaged app lets the user view, edit and delete the automatically maintained memory with revision checks');
  }
  expect(errors).toEqual([]); expect(outside).toEqual([]); checks.push('production app protocol and API show automatic memory status and manual management with no renderer network calls or paid model calls');
} catch (error) { failure = error; }
finally { try { await application?.close(); } catch (error) { failure ??= error; } }
await writeFile(join(output, 'report.json'), JSON.stringify({ passed: !failure, packaged, profile, mode: `packaged-synthetic-memory-${mode}`, seededAssistantFixture: true, modelCalls: 0, scope: 'Actual packaged app/API, automatic memory status and manual management; a completed update is seeded only while the newly-created synthetic profile is closed. Not a real provider or signing/release acceptance.', checks, rendererErrors: errors, rendererOutsideOrigins: outside, ...(failure ? { phase, error: failure instanceof Error ? failure.message : 'Unknown failure' } : {}) }, null, 2));
console.log(`${failure ? 'FAIL' : 'PASS'} packaged memory ${mode} ${checks.length} checks; report: ${join(output, 'report.json')}`); if (failure) throw failure;
