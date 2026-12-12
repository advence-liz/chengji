import { afterEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LocalFileWorkspace, type FileProposal } from './index.ts';
let base: string | undefined;
afterEach(async () => { vi.restoreAllMocks(); if (base) await rm(base, { recursive: true, force: true }); });

it('does not overwrite an external edit made while persisting applying state', async () => {
  const fixtures = join(process.cwd(), '.data');
  await mkdir(fixtures, { recursive: true });
  base = await mkdtemp(join(fixtures, 'precommit-race-'));
  const root = join(base, 'notes');
  await mkdir(root);
  await writeFile(join(root, 'original.md'), 'original', { mode: 0o600 });
  const workspace = new LocalFileWorkspace(root, join(base, 'state'));
  const proposal = await workspace.propose('original.md', 'AI replacement');
  const internal = workspace as unknown as { store(value: FileProposal): Promise<void> };
  const store = internal.store.bind(workspace);
  vi.spyOn(internal, 'store').mockImplementation(async value => {
    await store(value);
    if (value.status === 'applying') await writeFile(join(root, 'original.md'), 'external edit during state persistence');
  });
  await expect(workspace.accept(proposal.id)).rejects.toMatchObject({ code: 'FILE_CONFLICT' });
  expect(await readFile(join(root, 'original.md'), 'utf8')).toBe('external edit during state persistence');
  expect((await workspace.get(proposal.id)).status).toBe('pending');
});
