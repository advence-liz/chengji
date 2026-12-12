import { ApiError, errorMessage } from './api';
import type { MaterialKind } from '../../../packages/core/src/materials';

export function libraryFailure(reason: unknown): string {
  if(reason instanceof ApiError && ['NAME_CONFLICT','UPLOAD_CONFLICT','UPLOAD_CANCELLED','UPLOAD_CHECKSUM','UPLOAD_EXPIRED'].includes(reason.code??''))return reason.message;
  if (reason instanceof ApiError && reason.status === 409 && reason.code === 'REVISION_CONFLICT') return '资料已有新版本，未覆盖任何内容。请重新打开资料后再操作。';
  return errorMessage(reason);
}

export function libraryDownloadPath(id: string): string {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) throw new Error('文件地址无效');
  return `/api/library/files/${id}/content`;
}

export function libraryFileSize(bytes: number): string {
  const unit = bytes >= 1024 * 1024 ? 'MB' : bytes >= 1024 ? 'KB' : 'B';
  const value = bytes / (unit === 'MB' ? 1024 * 1024 : unit === 'KB' ? 1024 : 1);
  return `${Number(value.toFixed(1))} ${unit}`;
}

export function materialDownloadPath(kind: MaterialKind, id: string): string {
  const filePath = libraryDownloadPath(id);
  if (kind === 'note') throw new Error('笔记不是原件下载地址');
  return kind === 'asset' ? `/api/assets/${id}` : filePath;
}

export function materialQuery(input: Parameters<typeof libraryQuery>[0] & { kind?: MaterialKind | ''; starred?: boolean; updatedFrom?: string; updatedTo?: string }): string {
  const result = new URLSearchParams(libraryQuery(input));
  if (input.starred) result.set('starred', '1');
  if (input.kind) result.set('kind', input.kind);
  if (input.updatedFrom) result.set('updatedFrom', `${input.updatedFrom}T00:00:00.000Z`);
  if (input.updatedTo) result.set('updatedTo', `${input.updatedTo}T23:59:59.999Z`);
  return result.toString();
}

export type SemanticPage = {
  mode: 'semantic';
  model: string;
  items: { source: { kind: 'note' | 'file'; id: string; title: string; revision: number }; text: string; offset: number; nextOffset: number | null; score: number }[];
  index: { state: 'ready' | 'partial'; indexedSources: number; pendingSources: number; limited: boolean; candidateTruncated?: boolean; candidateLimit?: number; eligibleSources?: number; unavailableFiles?: number; coverage?: string };
};

export function semanticQuery(input: { query: string; folder: string; kind: MaterialKind | ''; updatedFrom?: string; updatedTo?: string }): string {
  if (input.kind === 'asset') throw new Error('语义搜索不包含附件');
  return new URLSearchParams({ q: input.query.trim(), ...(input.folder ? { folderId: input.folder } : {}), ...(input.kind ? { kind: input.kind } : {}), ...(input.updatedFrom ? {updatedFrom:`${input.updatedFrom}T00:00:00.000Z`} : {}), ...(input.updatedTo ? {updatedTo:`${input.updatedTo}T23:59:59.999Z`} : {}), limit: '20' }).toString();
}

export function semanticFailure(reason: unknown): string {
  if (reason instanceof ApiError && reason.status === 503) return '离线语义模型尚不可用，未执行语义搜索。可切回全文搜索。';
  return libraryFailure(reason);
}

export function semanticIndexMessage(index: SemanticPage['index']): string {
  if (index.candidateTruncated !== undefined) return `已索引 ${index.indexedSources}/${index.eligibleSources ?? index.indexedSources} 份可索引资料；${index.pendingSources} 份待索引。${index.candidateTruncated ? `排名候选超过 ${index.candidateLimit} 个片段，本次候选已截断，结果可能不完整。` : '排名候选未截断。'}${index.coverage ?? ''}`;
  if (index.state === 'partial' || index.limited) return `当前已索引 ${index.indexedSources} 份，仍有 ${index.pendingSources} 份待索引${index.limited ? '；本次索引范围受限' : ''}，结果可能不完整。`;
  return `已索引 ${index.indexedSources} 份资料。`;
}

export function libraryQuery(input: { query: string; folder: string; trash: boolean; sort: string; offset?: number }): string {
  return new URLSearchParams({ ...(input.query ? { q: input.query } : {}), ...(input.folder ? { folderId: input.folder } : {}), trash: input.trash ? '1' : '0', sort: input.sort, offset: String(input.offset ?? 0), limit: '50' }).toString();
}
