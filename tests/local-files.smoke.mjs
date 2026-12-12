import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalFileWorkspace } from '../packages/local-files/src/index.ts';

test('original-file confirmation, conflicts, recovery, and directory boundary', async () => {
  const base = await mkdtemp(join(tmpdir(), 'ai-notes-safety-'));
  try {
    const root = join(base, 'notes'); await mkdir(root);
    const file = join(root, 'trip.md'); await writeFile(file, 'original');
    const workspace = new LocalFileWorkspace(root, join(base, 'state'));
    const proposal = await workspace.propose('trip.md', 'revised');
    assert.equal(await readFile(file, 'utf8'), 'original');
    await workspace.accept(proposal.id);
    assert.equal(await readFile(file, 'utf8'), 'revised');
    await workspace.restore(proposal.id);
    assert.equal(await readFile(file, 'utf8'), 'original');
    const conflict = await workspace.propose('trip.md', 'agent edit');
    await writeFile(file, 'external edit');
    await assert.rejects(workspace.accept(conflict.id), { code: 'FILE_CONFLICT' });
    await assert.rejects(workspace.propose('../private.md', 'x'), { code: 'PATH_DENIED' });
    await writeFile(join(base, 'private.md'), 'secret'); await symlink(join(base, 'private.md'), join(root, 'link.md'));
    await assert.rejects(workspace.propose('link.md', 'x'), { code: 'PATH_DENIED' });
  } finally { await rm(base, { recursive: true, force: true }); }
});
