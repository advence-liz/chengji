import type { DocumentNode } from './index.ts';

export type FileProvenance = { requestId: string; runId?: string; messageId?: string; sources: { kind:'note'|'file'; id:string; revision:number }[]; parentFileId?:string };
export type LibraryFile = {
  id: string;
  name: string;
  mime: string;
  size: number;
  folderId: string | null;
  revision: number;
  text: string | null;
  extraction: 'ready' | 'unavailable';
  extractionReason?: string | null;
  provenance?: FileProvenance;
  starred?: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};
export type LibraryPage = { items: LibraryFile[]; nextOffset: number | null };
export type LibraryFileVersion = Pick<LibraryFile, 'name' | 'mime' | 'size' | 'revision' | 'extraction' | 'createdAt'>;
export type LibraryVersionPage = { items: LibraryFileVersion[]; nextOffset: number | null };
export type LibraryVersionDetail = LibraryFileVersion & { text: string | null; contentText: string | null };
export function canEditLibraryText(file: Pick<LibraryFile, 'name' | 'mime' | 'size'>) {
  return file.size <= 1024 * 1024 && /\.(?:md|markdown|txt|csv|tsv|json|html?|svg|js|ts|tsx|jsx|py|go|rs|java|c|h|cpp|css|xml|yaml|yml|toml|sql|sh)$/i.test(file.name)
    && (file.mime.startsWith('text/') || ['application/json', 'application/javascript', 'application/xml', 'image/svg+xml', 'application/octet-stream'].includes(file.mime));
}
export type LibraryBackup = {
  format: 'ai-notes-library';
  version: 1;
  createdAt: string;
  folders: { id: string; name: string; parentId: string | null }[];
  notes: { id: string; title: string; document: DocumentNode; folderId: string | null; starred: boolean; deletedAt: string | null }[];
  assets: { id: string; name: string; mime: string; base64: string; sha256: string }[];
  files: { id: string; name: string; mime: string; folderId: string | null; deletedAt: string | null; starred?: boolean; base64: string; sha256: string }[];
};
export type LibraryRestoreResult = { folderId: string; notes: number; files: number; assets: number };
