import { fork } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import type { DirectoryBrowse, LocalDiscoveryResult, FileProposal, FileRequest, FileResponse } from './contracts.ts';
import { LocalFileWorkspace } from '../../../packages/local-files/src/index.ts';

it('runs file review, apply, conflict checks and restore in an isolated Node process without a model', async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'ai-notes-desktop-'));
  const root = path.join(temporary, 'notes'); const state = path.join(temporary, 'history');
  await mkdir(root); await writeFile(path.join(root, 'plan.md'), 'original\n');
  const child = fork(fileURLToPath(new URL('./file-worker.ts', import.meta.url)), [root, state], { execArgv: ['--import', 'tsx'], env: { LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false' }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let nextId = 0;
  async function request(method: FileRequest['method'], argument: unknown): Promise<string | FileProposal | DirectoryBrowse | LocalDiscoveryResult> {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error('File worker timeout')); }, 10_000);
      const receive = (response: FileResponse) => { if (response.id !== id) return; cleanup(); if (response.ok) resolve(response.value); else reject(new Error(response.error)); };
      const exit = () => { cleanup(); reject(new Error('File worker exited')); };
      const cleanup = () => { clearTimeout(timer); child.off('message', receive); child.off('exit', exit); };
      child.on('message', receive); child.on('exit', exit); child.send({ id, method, argument });
    });
  }
  try {
    expect(await request('read', 'plan.md')).toBe('original\n');
    expect((await request('browse', { query: 'plan' }) as DirectoryBrowse).items.map(item => item.path)).toEqual(['plan.md']);
    expect((await request('browse', { query: 'original', content: false }) as DirectoryBrowse).items).toEqual([]);
    expect((await request('browse', { query: 'original', content: true }) as DirectoryBrowse).items.map(item => item.path)).toEqual(['plan.md']);
    await request('cancelBrowse', null);
    const proposal = await request('propose', { path: 'plan.md', text: 'changed\n' }) as FileProposal;
    expect(await readFile(path.join(root, 'plan.md'), 'utf8')).toBe('original\n');
    expect((await request('accept', proposal.id) as FileProposal).status).toBe('accepted');
    expect(await readFile(path.join(root, 'plan.md'), 'utf8')).toBe('changed\n');
    const inverse = await request('restore', proposal.id) as FileProposal;
    expect(inverse.status).toBe('accepted');
    expect(inverse.id).not.toBe(proposal.id);
    expect(inverse.before).toBe('changed\n'); expect(inverse.after).toBe('original\n');
    expect((await new LocalFileWorkspace(root, state).get(proposal.id)).status).toBe('restored');
    expect(await readFile(path.join(root, 'plan.md'), 'utf8')).toBe('original\n');
    const stale = await request('propose', { path: 'plan.md', text: 'stale' }) as FileProposal;
    await writeFile(path.join(root, 'plan.md'), 'external edit');
    await expect(request('accept', stale.id)).rejects.toThrow();
    expect(await readFile(path.join(root, 'plan.md'), 'utf8')).toBe('external edit');
    await expect(request('read', '../secret.md')).rejects.toThrow();
    await expect(request('discover', { instruction: 'Find my plan' })).rejects.toThrow('AI 尚未启用');
    await expect(request('discover', { instruction: 'Find my plan', root: '/another-root' })).rejects.toThrow('检索问题');
    await expect(request('generate', { path: 'plan.md', instruction: 'edit this' })).rejects.toThrow('AI 尚未启用');
  } finally { child.kill(); await new Promise((resolve) => child.once('exit', resolve)); await rm(temporary, { recursive: true, force: true }); }
});
