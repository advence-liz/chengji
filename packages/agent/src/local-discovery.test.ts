import { mkdtemp, mkdir, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { expect, it } from 'vitest';
import { LocalFileWorkspace } from '../../local-files/src/index.ts';
import { discoverLocalFiles } from './local-discovery.ts';

async function fixture(action: (workspace: LocalFileWorkspace, root: string, temporary: string) => Promise<void>) {
  const temporary = await mkdtemp(join(tmpdir(), 'ai-notes-local-discovery-'));
  const root = join(temporary, 'notes'); await mkdir(root);
  await writeFile(join(root, 'budget.md'), 'Budget 7319');
  try { await action(new LocalFileWorkspace(root, join(temporary, 'history')), root, temporary); }
  finally { await rm(temporary, { recursive: true, force: true }); }
}
it('autonomously browses then reads an authorized file and returns actual source evidence without writing', async () => {
  await fixture(async (workspace, root) => {
    const model = fakeModel().respondWithTools([{ name: 'browse_local_files', args: { query: 'budget' } }]).respondWithTools([{ name: 'read_local_file', args: { path: 'budget.md' } }]).respond(new AIMessage('Budget 7319 from budget.md'));
    const result = await discoverLocalFiles({ model, workspace, instruction: 'Find my budget' });
    expect(result.content).toContain('7319');
    expect(result.sources).toMatchObject([{ path: 'budget.md', excerpt: 'Budget 7319', offset: 0, truncated: false }]);
    expect(result.sources[0].hash).toMatch(/^[a-f0-9]{64}$/);
    expect(await readFile(join(root, 'budget.md'), 'utf8')).toBe('Budget 7319');
    expect(result.proposal).toBeUndefined();
  });
});
it('rejects outside paths and symlink files without returning their content', async () => {
  await fixture(async (workspace, root, temporary) => {
    await writeFile(join(temporary, 'secret.md'), 'PRIVATE OUTSIDE');
    await symlink(join(temporary, 'secret.md'), join(root, 'link.md'));
    for (const path of ['../secret.md', 'link.md']) {
      const model = fakeModel().respondWithTools([{ name: 'read_local_file', args: { path } }]).respond(new AIMessage('No allowed source'));
      const result = await discoverLocalFiles({ model, workspace, instruction: 'Read requested material' });
      expect(result.sources).toEqual([]);
      expect(JSON.stringify(result)).not.toContain('PRIVATE OUTSIDE');
    }
  });
});
it('stages only one explicitly allowed proposal after reading, leaving the original unchanged', async () => {
  await fixture(async (workspace, root) => {
    const model = fakeModel().respondWithTools([{ name: 'read_local_file', args: { path: 'budget.md' } }]).respondWithTools([{ name: 'propose_local_file', args: { path: 'budget.md', text: 'Budget 8000' } }]).respond(new AIMessage('Proposal ready, not applied'));
    const result = await discoverLocalFiles({ model, workspace, instruction: 'Propose an updated budget', allowProposals: true });
    expect(result.proposal).toMatchObject({ path: 'budget.md', before: 'Budget 7319', after: 'Budget 8000', status: 'pending' });
    expect(await readFile(join(root, 'budget.md'), 'utf8')).toBe('Budget 7319');
  });
});
it('does not expose write tools by default and requires reading before proposing', async () => {
  await fixture(async (workspace, root) => {
    const model = fakeModel().respondWithTools([{ name: 'propose_local_file', args: { path: 'budget.md', text: 'Unauthorized' } }]).respond(new AIMessage('Not changed'));
    const result = await discoverLocalFiles({ model, workspace, instruction: 'Read only' });
    expect(result.proposal).toBeUndefined();
    const unread = fakeModel().respondWithTools([{ name: 'propose_local_file', args: { path: 'budget.md', text: 'Unread' } }]).respond(new AIMessage('Not changed'));
    expect((await discoverLocalFiles({ model: unread, workspace, instruction: 'Suggest update', allowProposals: true })).proposal).toBeUndefined();
    expect(await readFile(join(root, 'budget.md'), 'utf8')).toBe('Budget 7319');
  });
});
it('cancellation stops discovery before any file is read', async () => {
  await fixture(async workspace => {
    const controller = new AbortController(); controller.abort(new Error('revoked'));
    await expect(discoverLocalFiles({ model: fakeModel().respond(new AIMessage('no')), workspace, instruction: 'find', signal: controller.signal })).rejects.toThrow('revoked');
  });
});
