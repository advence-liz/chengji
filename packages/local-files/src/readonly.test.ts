import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LocalFileWorkspace } from './index.ts';

let base: string;
let root: string;
let workspace: LocalFileWorkspace;
beforeEach(async () => {
  const fixtures = join(process.cwd(), '.data');
  await mkdir(fixtures, { recursive: true });
  base = await mkdtemp(join(fixtures, 'readonly-regression-'));
  root = join(base, 'notes');
  await mkdir(root);
  workspace = new LocalFileWorkspace(root, join(base, 'state'));
});
afterEach(async () => { if (base) await rm(base, { recursive: true, force: true }); });

// POSIX permission-bit assertions do not certify Windows ACL behavior.
describe.skipIf(process.platform === 'win32')('authorized read-only original files', () => {
  it.each([
    ['reference.md', 'readonly-needle'],
    ['reference.txt', 'readonly-needle'],
    ['reference.json', '{"reference":"readonly-needle"}'],
  ])('reads eligible read-only %s without requiring write permission', async (path, text) => {
    await writeFile(join(root, path), text, { mode: 0o444 });
    await expect(workspace.read(path)).resolves.toBe(text);
  });

  it.each([{ query: 'reference' }, { query: 'readonly-needle', content: true }])('discovers read-only originals using %j', async (input) => {
    await writeFile(join(root, 'reference.md'), 'readonly-needle', { mode: 0o444 });
    const result = await workspace.browse(input);
    expect(result.items.map(file => file.path)).toEqual(['reference.md']);
    expect(result.truncated).toBe(false);
    expect(await readFile(join(root, 'reference.md'), 'utf8')).toBe('readonly-needle');
  });

  it('does not grant proposal write eligibility merely because the file is readable', async () => {
    await writeFile(join(root, 'reference.md'), 'readonly-needle', { mode: 0o444 });
    await expect(workspace.propose('reference.md', 'replacement')).rejects.toMatchObject({ code: 'PATH_DENIED' });
    expect(await readFile(join(root, 'reference.md'), 'utf8')).toBe('readonly-needle');
  });

  it('rejects accepting a pending proposal if the original becomes read-only', async () => {
    await writeFile(join(root, 'reference.md'), 'original', { mode: 0o600 });
    const proposal = await workspace.propose('reference.md', 'replacement');
    await chmod(join(root, 'reference.md'), 0o444);
    await expect(workspace.accept(proposal.id)).rejects.toMatchObject({ code: 'PATH_DENIED' });
    expect(await readFile(join(root, 'reference.md'), 'utf8')).toBe('original');
    expect((await workspace.get(proposal.id)).status).toBe('pending');
  });
});
