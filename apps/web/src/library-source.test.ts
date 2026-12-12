import { beforeEach, expect, it, vi } from 'vitest';
import { isValidElement, type ReactElement, type ReactNode } from 'react';

// Exercise the actual semantic-result click and shared viewer callbacks without a DOM.
const hooks = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0, effects: [] as Array<() => unknown>, collectEffects: false }));
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.values)) hooks.values[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    return [hooks.values[index], (value: unknown) => { hooks.values[index] = typeof value === 'function' ? (value as (previous: unknown) => unknown)(hooks.values[index]) : value; }];
  },
  useRef: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.values)) hooks.values[index] = { current: initial };
    return hooks.values[index];
  },
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: () => unknown) => { if (hooks.collectEffects) hooks.effects.push(effect); },
}));
vi.mock('./api', async original => ({ ...await original<typeof import('./api')>(), request: vi.fn() }));
import { ApiError, request } from './api';
import { LibraryWorkspace } from './library';

const id = '6ba7b810-9dad-41d1-80b4-00c04fd430c8';
function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}
function text(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return text(node.props.children);
  return typeof node === 'string' || typeof node === 'number' ? String(node) : '';
}
beforeEach(() => { hooks.values = []; hooks.cursor = 0; hooks.effects = []; hooks.collectEffects = false; vi.clearAllMocks(); });

it.each(['note','file'] as const)('opens keyword %s hits at the returned source revision and centered offset',kind=>{
  const item={kind,id,title:'关键词来源',revision:3,mime:'text/plain',size:100,folderId:null,updatedAt:new Date().toISOString(),deletedAt:null,excerpt:'命中片段',hitOffset:6500,excerptOffset:6380,extraction:'ready',locations:[]};
  hooks.values[0]=[item];hooks.values[7]='命中';hooks.values[11]=false;
  const props={folders:[],onClose(){},onOpenNote:vi.fn()};const render=()=>{hooks.cursor=0;return LibraryWorkspace(props);};
  const row=elements(render()).find(node=>node.props['aria-label']===`${kind==='note'?'打开笔记':'预览资料'} 关键词来源`)!;
  (row.props.onClick as ()=>void)();const viewer=elements(render()).find(node=>typeof node.type==='function'&&node.type.name==='SourceCitation')!;
  expect(viewer.props.source).toEqual({kind,id,title:'关键词来源',revision:3,offset:6380});expect(props.onOpenNote).not.toHaveBeenCalled();expect(request).not.toHaveBeenCalled();
});

it.each(['note','file'] as const)('keeps restore controls for a deleted keyword %s hit instead of opening an unavailable source',kind=>{
  const item={kind,id,title:'回收站命中',revision:3,mime:'text/plain',size:100,folderId:null,updatedAt:new Date().toISOString(),deletedAt:new Date().toISOString(),excerpt:'命中片段',hitOffset:6500,excerptOffset:6380,extraction:'ready',locations:[]};
  hooks.values[0]=[item];hooks.values[7]='命中';hooks.values[11]=false;
  vi.mocked(request).mockResolvedValue({...item,name:item.title});
  const props={folders:[],onClose(){},onOpenNote:vi.fn()};const render=()=>{hooks.cursor=0;return LibraryWorkspace(props);};
  const row=elements(render()).find(node=>node.props['aria-label']===`${kind==='note'?'打开笔记':'预览资料'} 回收站命中`)!;
  (row.props.onClick as ()=>void)();const rendered=render();
  expect(elements(rendered).some(node=>typeof node.type==='function'&&node.type.name==='SourceCitation')).toBe(false);
  expect(text(rendered)).toContain(kind==='note'?'恢复这份笔记':'恢复资料');
  if(kind==='file')expect(text(rendered)).toContain('永久删除');
  expect(props.onOpenNote).not.toHaveBeenCalled();
  if(kind==='note')expect(request).not.toHaveBeenCalled();
  else expect(request).toHaveBeenCalledWith(`/api/library/files/${id}`,expect.objectContaining({signal:expect.any(AbortSignal)}));
});

it.each(['note', 'file'] as const)('opens a stale %s semantic hit at its exact revision and offset, not the current source', async kind => {
  const source = { kind, id, title: '旧来源', revision: 1 };
  // Seed the existing library's search state; source has since changed to v2 on the server.
  hooks.values[1] = 'semantic'; hooks.values[2] = { items: [{ source, text: '旧片段', offset: 12, nextOffset: 48, score: 0.8 }], index: { state: 'ready', indexedSources: 1, pendingSources: 0 }, model: 'synthetic' };
  hooks.values[7] = '预算'; hooks.values[11] = false;
  const onOpenNote = vi.fn();
  vi.mocked(request).mockImplementation(async path => path.includes('/api/workspace/sources/') ? { source, text: '旧片段预算7319元', offset: 12, nextOffset: null } : { id, revision: 2, text: '最新预算999元' });
  const props = { folders: [], onClose() {}, onOpenNote };
  const renderLibrary = () => { hooks.cursor = 0; return LibraryWorkspace(props); };
  const row = elements(renderLibrary()).find(node => node.props['aria-label'] === '打开语义来源 旧来源')!;
  (row.props.onClick as () => void)();
  expect(onOpenNote).not.toHaveBeenCalled();
  const viewer = elements(renderLibrary()).find(node => typeof node.type === 'function' && node.type.name === 'SourceCitation');
  expect(viewer, 'semantic click must mount the exact-version source viewer, not fetch the latest source').toBeDefined();
  hooks.values = []; hooks.cursor = 0; hooks.collectEffects = true;
  const component = viewer!.type as (props: Record<string, unknown>) => ReactNode;
  component(viewer!.props); hooks.effects.forEach(effect => effect());
  await vi.waitFor(() => expect(request).toHaveBeenCalledWith(`/api/workspace/sources/${kind}/${id}?revision=1&offset=12&limit=4000`, expect.objectContaining({ signal: expect.any(AbortSignal) })));
  hooks.cursor = 0; hooks.collectEffects = false;
  const rendered = component(viewer!.props);
  const preview = text(rendered);
  expect(preview).toContain('旧片段预算7319元'); expect(preview).not.toContain('最新预算999元');
  expect(vi.mocked(request).mock.calls.every(([path]) => path.includes('/api/workspace/sources/'))).toBe(true);
  if (kind === 'note') {
    const current = elements(rendered).find(node => text(node.props.children as ReactNode) === '另行打开当前笔记' && node.type === 'button')!;
    await (current.props.onClick as () => Promise<void>)();
    expect(onOpenNote).toHaveBeenCalledExactlyOnceWith(id);
  }
});

it.each(['missing', 'mismatched'] as const)('explicitly reports %s semantic source history without fetching the latest source', async failure => {
  const source = { kind: 'file', id, title: '缺失来源', revision: 1 };
  hooks.values[1] = 'semantic'; hooks.values[2] = { items: [{ source, text: '旧片段', offset: 9, nextOffset: null }], index: { state: 'ready', indexedSources: 1, pendingSources: 0 }, model: 'synthetic' };
  hooks.values[7] = '预算'; hooks.values[11] = false;
  if (failure === 'missing') vi.mocked(request).mockRejectedValue(new ApiError('引用版本不可用', 404));
  else vi.mocked(request).mockResolvedValue({ source: { ...source, revision: 2 }, text: '最新版本不应显示', offset: 9, nextOffset: null });
  const renderLibrary = () => { hooks.cursor = 0; return LibraryWorkspace({ folders: [], onClose() {} }); };
  const row = elements(renderLibrary()).find(node => node.props['aria-label'] === '打开语义来源 缺失来源')!;
  (row.props.onClick as () => void)();
  const viewer = elements(renderLibrary()).find(node => typeof node.type === 'function' && node.type.name === 'SourceCitation');
  expect(viewer, 'unavailable history must use the source viewer instead of a latest-file preview').toBeDefined();
  hooks.values = []; hooks.cursor = 0; hooks.collectEffects = true;
  const component = viewer!.type as (props: Record<string, unknown>) => ReactNode;
  component(viewer!.props); hooks.effects.forEach(effect => effect());
  await vi.waitFor(() => { hooks.cursor = 0; hooks.collectEffects = false; expect(text(component(viewer!.props))).toContain('无法取得此版本时不会替换成最新内容'); });
  expect(vi.mocked(request).mock.calls.every(([path]) => path.includes('/api/workspace/sources/'))).toBe(true);
});
