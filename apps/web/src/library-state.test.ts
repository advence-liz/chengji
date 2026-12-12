import { describe, expect, it } from 'vitest';
import { ApiError } from './api';
import { libraryDownloadPath, libraryFailure, libraryFileSize, libraryQuery, materialDownloadPath, materialQuery, semanticQuery, semanticFailure, semanticIndexMessage } from './library-state';

describe('personal document library boundaries', () => {
  it('keeps semantic date filters',()=>{
    const input={query:'旅行',folder:'',kind:'' as const,updatedFrom:'2026-01-01',updatedTo:'2026-01-03'};
    expect(Object.fromEntries(new URLSearchParams(semanticQuery(input)))).toMatchObject({updatedFrom:'2026-01-01T00:00:00.000Z',updatedTo:'2026-01-03T23:59:59.999Z'});
  });
  it('encodes filtering and pagination without interpreting a search as query syntax', () => {
    const query = new URLSearchParams(libraryQuery({ query: 'a&trash=0', folder: 'root', trash: true, sort: 'name', offset: 50 }));
    expect(Object.fromEntries(query)).toEqual({ q: 'a&trash=0', folderId: 'root', trash: '1', sort: 'name', offset: '50', limit: '50' });
  });
  it('encodes mixed-material filters and explicit inclusive UTC dates', () => {
    expect(Object.fromEntries(new URLSearchParams(materialQuery({ query: 'a&kind=asset', folder: '', trash: false, sort: 'updated', kind: 'file', updatedFrom: '2026-01-01', updatedTo: '2026-01-03' })))).toEqual({ q: 'a&kind=asset', trash: '0', sort: 'updated', kind: 'file', updatedFrom: '2026-01-01T00:00:00.000Z', updatedTo: '2026-01-03T23:59:59.999Z', offset: '0', limit: '50' });
  });
  it('bounds semantic queries to real note/file sources instead of silently ignoring attachments', () => {
    expect(Object.fromEntries(new URLSearchParams(semanticQuery({ query: '意思相近&kind=file', folder: 'root', kind: 'note' })))).toEqual({ q: '意思相近&kind=file', folderId: 'root', kind: 'note', limit: '20' });
    expect(() => semanticQuery({ query: '图片', folder: '', kind: 'asset' })).toThrow('语义搜索不包含附件');
  });
  it('reports unavailable models without pretending that semantic results are keyword matches', () => {
    expect(semanticFailure(new ApiError('not installed', 503))).toBe('离线语义模型尚不可用，未执行语义搜索。可切回全文搜索。');
    expect(semanticFailure(new TypeError('failed'))).toContain('连接中断');
  });
  it('separately discloses candidate truncation without changing the eligible-source denominator',()=>{
    const message=semanticIndexMessage({state:'partial',indexedSources:8,pendingSources:0,eligibleSources:8,unavailableFiles:2,limited:true,candidateTruncated:true,candidateLimit:10000,coverage:'2 份不可读原件不计入待索引。'});
    expect(message).toContain('8/8');expect(message).toContain('0 份待索引');expect(message).toContain('10000');expect(message).toContain('候选已截断');expect(message).toContain('2 份不可读');
    expect(semanticIndexMessage({state:'partial',indexedSources:8,pendingSources:3,limited:true,candidateTruncated:false,eligibleSources:11})).toContain('排名候选未截断');
  });
  it('discloses partial and bounded semantic coverage', () => {
    expect(semanticIndexMessage({ state: 'partial', indexedSources: 8, pendingSources: 3, limited: true })).toBe('当前已索引 8 份，仍有 3 份待索引；本次索引范围受限，结果可能不完整。');
    expect(semanticIndexMessage({ state: 'ready', indexedSources: 11, pendingSources: 0, limited: false })).toBe('已索引 11 份资料。');
  });
  it('keeps attachment and imported original downloads on their actual authenticated endpoints', () => {
    const id = 'a08f041f-86ed-4d60-bd0b-211e044cf4ce';
    expect(materialDownloadPath('asset', id)).toBe(`/api/assets/${id}`);
    expect(materialDownloadPath('file', id)).toBe(`/api/library/files/${id}/content`);
    expect(() => materialDownloadPath('note', id)).toThrow();
    expect(() => materialDownloadPath('asset', '../auth')).toThrow();
  });
  it('never constructs a download URL from an untrusted path', () => {
    expect(libraryDownloadPath('a08f041f-86ed-4d60-bd0b-211e044cf4ce')).toBe('/api/library/files/a08f041f-86ed-4d60-bd0b-211e044cf4ce/content');
    expect(() => libraryDownloadPath('../../auth')).toThrow('文件地址无效');
    expect(() => libraryDownloadPath('https://external.example/file')).toThrow('文件地址无效');
  });
  it('describes a file conflict without telling people their note was changed', () => {
    expect(libraryFailure(new ApiError('stale', 409, 'REVISION_CONFLICT'))).toBe('资料已有新版本，未覆盖任何内容。请重新打开资料后再操作。');
    expect(libraryFailure(new TypeError('failed'))).toContain('连接中断');
  });
  it('shows original file size without invented progress or imprecise units', () => {
    expect(libraryFileSize(0)).toBe('0 B');
    expect(libraryFileSize(1024)).toBe('1 KB');
    expect(libraryFileSize(1536)).toBe('1.5 KB');
    expect(libraryFileSize(1024 * 1024)).toBe('1 MB');
  });
});
