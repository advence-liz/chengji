export type MaterialKind = 'note' | 'file' | 'asset';

export type MaterialLocation = { id: string; title: string; folderId: string | null; deletedAt: string | null };
export type Material = {
  kind: MaterialKind;
  id: string;
  title: string;
  mime: string;
  size: number | null;
  folderId: string | null;
  revision: number | null;
  updatedAt: string;
  deletedAt: string | null;
  excerpt: string | null;
  /** UTF-16 offsets into the exact revision's canonical source text. */
  hitOffset?: number | null;
  excerptOffset?: number;
  starred?: boolean;
  extraction: 'ready' | 'unavailable' | null;
  locations: MaterialLocation[];
};
export type MaterialPage = { items: Material[]; nextOffset: number | null };
