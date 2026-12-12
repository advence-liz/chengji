import { expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { download, PersonalSkills, WorkspaceResults, workspaceOutcome, workspaceSources } from './personal-skills';

it('keeps the named Skill download attached and its blob alive for delayed browser consumption', () => {
  vi.useFakeTimers();
  let attached = false;
  const anchor = { href: '', download: '', hidden: false, click: vi.fn(), remove: vi.fn(() => { attached = false; }) };
  anchor.click.mockImplementation(() => {
    expect(attached).toBe(true);
    expect(anchor.download).toBe('安全比较方法.skill.json');
  });
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:synthetic-skill');
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.stubGlobal('document', { createElement: () => anchor, body: { append: () => { attached = true; } } });
  try {
    download({ format: 'ai-notes-skill', name: '安全比较方法' }, '安全比较方法.skill.json');
    expect(anchor.click).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(10_000);
    expect(revoke).not.toHaveBeenCalled();
    expect(attached).toBe(true);
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledWith('blob:synthetic-skill');
    expect(anchor.remove).toHaveBeenCalledOnce();
    expect(create.mock.calls[0][0]).toBeInstanceOf(Blob);
  } finally {
    vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  }
});

const id = '6ba7b810-9dad-41d1-80b4-00c04fd430c8';
it('offers a separate content package manager without removing existing text methods', () => {
  const html = renderToStaticMarkup(createElement(PersonalSkills, { onClose() {} }));
  expect(html).toContain('Skill 内容包');
  expect(html).toContain('选择 Skill 内容包文件');
  expect(html).toContain('保存一个方法');
  expect(html).toContain('导入不执行代码');
});
it('renders only bounded valid note or file source identities, never caller-controlled URLs', () => {
  const note = { kind: 'note', id, title: '<script>不执行</script>', revision: 2 };
  const file = { kind: 'file', id, title: '资料.txt', revision: 1 };
  expect(workspaceSources({ items: [{ source: note }, { source: note }, { source: file }] })).toEqual([note, file]);
  expect(workspaceSources({ items: [
    { source: { ...note, id: '../../etc/passwd' } },
    { source: { ...note, kind: 'url', url: 'javascript:alert(1)' } },
    { source: { ...note, revision: -1 } },
    { source: { ...note, revision: Infinity } },
  ] })).toEqual([]);
  expect(workspaceSources({ items: Array.from({ length: 500 }, (_, index) => ({ source: { ...note, revision: index + 1 } })) })).toHaveLength(20);
});

it('keeps citation offsets and downloads exactly the referenced file revision', () => {
  const data = { source: { kind: 'file', id, title: '旧原件', revision: 3 }, offset: 12, nextOffset: 48 };
  expect(workspaceSources(data)).toEqual([{ kind: 'file', id, title: '旧原件', revision: 3, offset: 12, nextOffset: 48 }]);
  const html = renderToStaticMarkup(createElement(WorkspaceResults, { data, onOpenNote: async () => {}, disabled: false }));
  expect(html).toContain(`/api/library/files/${id}/versions/3/content`);
  expect(html).toContain('查看引用片段');
  expect(html).not.toContain(`href="/api/library/files/${id}/content"`);
});
it('offers complete private unsaved artifact reads instead of presenting truncated previews as full output',()=>{
  const data={outcome:'succeeded',saved:false,items:[{name:'preview.html',mime:'text/html',text:'first1000',truncated:true,previewId:id,index:0}]};
  const html=renderToStaticMarkup(createElement(WorkspaceResults,{data,onOpenNote:async()=>{},disabled:false}));
  expect(html).toContain('未保存到资料库');expect(html).toContain('读取完整成果 preview.html');
  expect(html).toContain(`/api/library/generated-previews/${id}/0/content`);
  const invalid=renderToStaticMarkup(createElement(WorkspaceResults,{data:{...data,items:[{...data.items[0],previewId:'../../auth'}]},onOpenNote:async()=>{},disabled:false}));expect(invalid).not.toContain('../../auth');
});

it('never calls approval, an arbitrary response or missing receipts a successful execution', () => {
  expect(workspaceOutcome({ outcome: 'succeeded' })).toBe('操作已完成');
  expect(workspaceOutcome({ outcome: 'failed', code: 'WORKSPACE_READ_ONLY', error: '本轮未授权保存生成文件' })).toBe('操作失败');
  expect(workspaceOutcome({ outcome: 'unknown' })).toBe('执行结果未知');
  expect(workspaceOutcome({ approved: true })).toBeNull();
  expect(workspaceOutcome({ outcome: 'approved' })).toBeNull();
  expect(workspaceOutcome(null)).toBeNull();
});
