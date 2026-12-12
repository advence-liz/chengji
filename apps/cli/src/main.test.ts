import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('./main.ts', import.meta.url));
it('creates a pending diff and modifies the original only through explicit accept', async () => {
  const base = await mkdtemp(join(tmpdir(), 'ai-notes-cli-'));
  try {
    const root = join(base, 'notes'); await mkdir(root);
    await writeFile(join(root, 'trip.md'), 'original');
    const replacement = join(base, 'replacement.txt'); await writeFile(replacement, 'revised');
    const flags = ['--root', root, '--state', join(base, 'state')];
    const result = await exec(process.execPath, [ '--import', 'tsx', cli, 'file', 'propose', ...flags, '--file', 'trip.md', '--replacement', replacement]);
    expect(await readFile(join(root, 'trip.md'), 'utf8')).toBe('original');
    const id = /提案：([\da-f-]{36})/.exec(result.stdout)?.[1]; expect(id).toBeTruthy();
    await exec(process.execPath, [ '--import', 'tsx', cli, 'file', 'accept', ...flags, '--id', id!]);
    expect(await readFile(join(root, 'trip.md'), 'utf8')).toBe('revised');
    await exec(process.execPath, [ '--import', 'tsx', cli, 'file', 'restore', ...flags, '--id', id!]);
    expect(await readFile(join(root, 'trip.md'), 'utf8')).toBe('original');
  } finally { await rm(base, { recursive: true, force: true }); }
});
it('requires explicit file-upload consent before loading a local AI model', async () => {
  const result = await exec(process.execPath, [ '--import', 'tsx', cli, 'file', 'agent', '--root', '/tmp', '--file', 'notes.md', '--instruction', '整理'], { env: { ...process.env, AI_NOTES_ENABLE_MODEL: '0', AI_NOTES_ANTHROPIC_API_KEY: '' } }).catch(error => error as { stderr: string });
  expect(result.stderr).toContain('--allow-model-upload');
});
it('reports invalid options without a runtime stack trace', async () => {
  const result = await exec(process.execPath, [ '--import', 'tsx', cli, '--unknown-option']).catch(error => error as { stderr: string; code: number });
  expect(result.stderr).not.toContain('node:internal');
  expect(result.stderr).not.toMatch(/^\s+at /m);
});
