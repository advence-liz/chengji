import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalFileWorkspace } from './index.ts';

let base: string; let root: string; let service: LocalFileWorkspace;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'ai-notes-files-'));
  root = join(base, 'notes'); await mkdir(root);
  await writeFile(join(root, 'trip.md'), '# 旅行\n原计划\n');
  service = new LocalFileWorkspace(root, join(base, 'state'));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(base, { recursive: true, force: true }); });
describe('authorized original-file changes', () => {
  it('does not change the original before confirmation, then backs up and persists the proposal', async () => {
    const proposal = await service.propose('trip.md', '# 旅行\n雨天计划\n');
    expect(await readFile(join(root, 'trip.md'), 'utf8')).toContain('原计划');
    expect(proposal.diff).toContain('-原计划');
    await new LocalFileWorkspace(root, join(base, 'state')).accept(proposal.id);
    expect(await readFile(join(root, 'trip.md'), 'utf8')).toContain('雨天计划');
    const result = await service.accept(proposal.id);
    expect(result.status).toBe('accepted');
    await service.restore(proposal.id);
    expect(await readFile(join(root, 'trip.md'), 'utf8')).toContain('原计划');
  });
  it('refuses to overwrite an external edit after proposal creation', async () => {
    const proposal = await service.propose('trip.md', 'AI suggestion');
    await writeFile(join(root, 'trip.md'), 'External edit');
    await expect(service.accept(proposal.id)).rejects.toMatchObject({ code: 'FILE_CONFLICT' });
    expect(await readFile(join(root, 'trip.md'), 'utf8')).toBe('External edit');
  });
  it('refuses a model result based on content changed during generation', async () => {
    const before = await service.read('trip.md');
    await writeFile(join(root, 'trip.md'), 'External edit during generation');
    await expect(service.propose('trip.md', 'Stale model result', before)).rejects.toMatchObject({ code: 'FILE_CONFLICT' });
    expect(await service.read('trip.md')).toBe('External edit during generation');
  });
  it('does not restore over later edits', async () => {
    const proposal = await service.propose('trip.md', 'AI suggestion'); await service.accept(proposal.id);
    await writeFile(join(root, 'trip.md'), 'Later edit');
    await expect(service.restore(proposal.id)).rejects.toMatchObject({ code: 'FILE_CONFLICT' });
  });
  it('does not bind a restore to an external edit made after its initial snapshot', async () => {
    const proposal = await service.propose('trip.md', 'AI suggestion');
    await service.accept(proposal.id);
    const propose = service.propose.bind(service);
    vi.spyOn(service, 'propose').mockImplementationOnce(async (path, after, expectedBefore) => {
      await writeFile(join(root, 'trip.md'), 'External edit during restore');
      return propose(path, after, expectedBefore);
    });
    await expect(service.restore(proposal.id)).rejects.toMatchObject({ code: 'FILE_CONFLICT' });
    expect(await service.read('trip.md')).toBe('External edit during restore');
    expect((await service.get(proposal.id)).status).toBe('accepted');
  });
  it('refuses empty path segments instead of accepting equivalent lock aliases', async () => {
    await mkdir(join(root, 'dir'));
    await writeFile(join(root, 'dir', 'trip.md'), 'Nested original');
    for (const path of ['dir//trip.md', 'dir///trip.md']) {
      await expect(service.propose(path, 'Changed')).rejects.toMatchObject({ code: 'PATH_DENIED' });
    }
  });
  it('refuses traversal, absolute paths, credentials and unsupported file types', async () => {
    for (const path of ['../outside.md', '/tmp/outside.md', '.env', '.git/config', 'audio.wav', 'dir\\file.md']) {
      await expect(service.propose(path, 'x')).rejects.toMatchObject({ code: 'PATH_DENIED' });
    }
  });
  it('refuses a symlink inside the permitted root', async () => {
    await writeFile(join(base, 'outside.md'), 'private'); await symlink(join(base, 'outside.md'), join(root, 'link.md'));
    await expect(service.propose('link.md', 'x')).rejects.toMatchObject({ code: 'PATH_DENIED' });
  });
  it('refuses a changed root symlink after authorization', async () => {
    const alias = join(base, 'alias'); await symlink(root, alias);
    const workspace = new LocalFileWorkspace(alias, join(base, 'other-state'));
    await expect(workspace.propose('trip.md', 'x')).rejects.toMatchObject({ code: 'PATH_DENIED' });
  });
  it('rejects invalid JSON and never applies a rejected proposal', async () => {
    await writeFile(join(root, 'data.json'), '{"a":1}');
    await expect(service.propose('data.json', '{broken')).rejects.toMatchObject({ code: 'INVALID_CONTENT' });
    const proposal = await service.propose('trip.md', 'draft'); await service.reject(proposal.id);
    await expect(service.accept(proposal.id)).rejects.toMatchObject({ code: 'PROPOSAL_CLOSED' });
  });
  it('shares an inode lock across case-insensitive path aliases', async (context) => {
    const canonical = await stat(join(root, 'trip.md'));
    const alias = await stat(join(root, 'TRIP.md')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!alias || alias.dev !== canonical.dev || alias.ino !== canonical.ino) context.skip('Filesystem does not expose case-insensitive aliases');
    const first = await service.propose('trip.md', 'First edit');
    const second = await service.propose('TRIP.md', 'Second edit');
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const get = service.get.bind(service);
    let firstReads = 0;
    vi.spyOn(service, 'get').mockImplementation(async (id) => {
      if (id === first.id && ++firstReads === 2) { markEntered(); await released; }
      return get(id);
    });
    const accepting = service.accept(first.id).then((value) => ({ value }), (error: unknown) => ({ error }));
    await entered;
    try {
      await expect(new LocalFileWorkspace(root, join(base, 'state')).accept(second.id)).rejects.toMatchObject({ code: 'FILE_BUSY' });
    } finally {
      release();
      await accepting;
    }
    expect(await accepting).toMatchObject({ value: { status: 'accepted' } });
    expect(await service.read('trip.md')).toBe('First edit');
  });
  it('does not allow concurrent accepts to race', async () => {
    const a = await service.propose('trip.md', 'A'); const b = await service.propose('trip.md', 'B');
    const results = await Promise.allSettled([service.accept(a.id), new LocalFileWorkspace(root, join(base, 'state')).accept(b.id)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });
});
