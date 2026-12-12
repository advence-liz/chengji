import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalFileWorkspace } from './index.ts';

type BrowseResult = { items: { path: string; name: string; size: number; updatedAt: string }[]; truncated: boolean; visited: number };
type Browsable = LocalFileWorkspace & { browse?(input?: { query?: string; content?: boolean; signal?: AbortSignal }): Promise<BrowseResult> };
let base: string; let root: string; let workspace: Browsable;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'ai-notes-browse-')); root = join(base, 'notes'); await mkdir(root);
  workspace = new LocalFileWorkspace(root, join(base, 'state'));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(base, { recursive: true, force: true }); });
async function browse(input?: { query?: string; content?: boolean; signal?: AbortSignal }) {
  expect(workspace.browse, 'authorized workspace must offer bounded directory browsing').toBeTypeOf('function');
  return workspace.browse!(input);
}

describe('authorized original directory browsing', () => {
  it('lists only safe supported relative files, not hidden, linked or outside files', async () => {
    await mkdir(join(root, '旅行')); await mkdir(join(root, '.private'));
    await writeFile(join(root, '旅行', '京都.md'), '预算7319');
    await writeFile(join(root, 'data.json'), '{"safe":true}');
    await writeFile(join(root, 'code.ts'), 'not supported');
    await writeFile(join(root, '.private', 'secret.md'), 'hidden');
    await writeFile(join(root, '.hidden.txt'), 'hidden');
    await writeFile(join(base, 'outside.md'), 'outside');
    await symlink(join(base, 'outside.md'), join(root, 'alias.md'));
    await symlink(base, join(root, 'linked-directory'));
    await link(join(base, 'outside.md'), join(root, 'hardlink.md'));
    const result = await browse();
    expect(result.items.map(file => file.path).sort()).toEqual(['data.json', '旅行/京都.md']);
    expect(result.items.find(file => file.path === '旅行/京都.md')).toMatchObject({ name: '京都.md', size: Buffer.byteLength('预算7319') });
    expect(result.truncated).toBe(false);
  });
  it('searches paths by default and reads content only under explicit content permission', async () => {
    await writeFile(join(root, 'trip.md'), 'unique-budget-7319');
    const read = vi.spyOn(workspace, 'read');
    expect((await browse({ query: '7319' })).items).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect((await browse({ query: 'trip' })).items.map(file => file.path)).toEqual(['trip.md']);
    expect(read).not.toHaveBeenCalled();
    expect((await browse({ query: '7319', content: true })).items.map(file => file.path)).toEqual(['trip.md']);
    expect(read).toHaveBeenCalledWith('trip.md');
    expect(await readFile(join(root, 'trip.md'), 'utf8')).toBe('unique-budget-7319');
  });
  it('limits traversal depth, visited entries and returned results', async () => {
    const nested = join(root, 'a', 'b', 'c', 'd', 'e'); await mkdir(nested, { recursive: true });
    await writeFile(join(nested, 'too-deep.md'), 'not traversed');
    for (let index = 0; index < 120; index++) await writeFile(join(root, `item-${index}.txt`), 'match');
    const result = await browse();
    expect(result.items).toHaveLength(100); expect(result.truncated).toBe(true);
    expect(result.items.some(file => file.path.includes('too-deep'))).toBe(false);
    expect(result.visited).toBeLessThanOrEqual(1000);
  });
  it('marks depth-only omissions partial even when the item and visit limits are not reached', async () => {
    const nested = join(root, 'a', 'b', 'c', 'd', 'e'); await mkdir(nested, { recursive: true });
    await writeFile(join(nested, 'deep.txt'), 'needle');
    for (const input of [{}, { query: 'needle', content: true }]) {
      const result = await browse(input);
      expect(result.items).toEqual([]); expect(result.truncated).toBe(true); expect(result.visited).toBeLessThan(1000);
    }
    expect(await workspace.read('a/b/c/d/e/deep.txt')).toBe('needle');
  });
  it('stops at a thousand visited entries even if none match the query', async () => {
    await Promise.all(Array.from({ length: 1010 }, (_, index) => writeFile(join(root, `other-${index}.txt`), 'unchanged')));
    const result = await browse({ query: 'never-match' });
    expect(result.items).toEqual([]); expect(result.visited).toBe(1000); expect(result.truncated).toBe(true);
  });
  it('honors cancellation and a ten-second wall clock without publishing late results', async () => {
    await writeFile(join(root, 'trip.md'), 'needle');
    const controller = new AbortController(); controller.abort(new Error('explicit user cancel'));
    await expect(browse({ signal: controller.signal })).rejects.toThrow('explicit user cancel');
    vi.useFakeTimers();
    let release!: () => void;
    const entered = new Promise<void>(resolve => {
      vi.spyOn(workspace, 'read').mockImplementationOnce(async () => { resolve(); await new Promise<void>(done => { release = done; }); return 'needle'; });
    });
    const operation = browse({ query: 'needle', content: true }).then(value => ({ value, error: null }), error => ({ value: null, error }));
    try {
      await entered;
      await vi.advanceTimersByTimeAsync(10_001);
      expect((await operation).error).toMatchObject({ name: 'TimeoutError' });
    } finally { release?.(); vi.useRealTimers(); }
  });
});
