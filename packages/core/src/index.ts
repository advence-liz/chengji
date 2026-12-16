import { z } from 'zod';
import type { WorkerExecution } from './tasks.ts';
import type { ScheduleVerificationResult } from './schedule-verification.ts';
export * from './schedule-verification.ts';

export type DocumentNode = { type: string; text?: string; attrs?: Record<string, string | number | number[] | boolean | null>; marks?: { type: string; attrs?: Record<string, string | number | boolean | null> }[]; content?: DocumentNode[] };
export const documentNodeTypes = ['doc', 'paragraph', 'heading', 'text', 'bulletList', 'orderedList', 'listItem', 'blockquote', 'codeBlock', 'horizontalRule', 'hardBreak', 'image', 'audio', 'table', 'tableRow', 'tableCell', 'tableHeader'] as const;
const attrs = z.record(z.string(), z.union([z.string().max(10_000), z.number(), z.boolean(), z.null()]));
const nodeAttrs = z.record(z.string(), z.union([z.string().max(10_000), z.number(), z.array(z.number().int().min(0).max(100_000)).max(100), z.boolean(), z.null()]));
const cellAttrs = z.object({
  colspan: z.number().int().min(1).max(100).optional(),
  rowspan: z.number().int().min(1).max(100).optional(),
  colwidth: z.array(z.number().int().min(0).max(100_000)).min(1).max(100).nullable().optional(),
  align: z.enum(['left', 'center', 'right']).nullable().optional(),
}).strict().refine(value => !value.colwidth || (value.colwidth.length === (value.colspan ?? 1) && value.colwidth.some(width => width > 0)));
const blockTypes = new Set(['paragraph', 'heading', 'bulletList', 'orderedList', 'blockquote', 'codeBlock', 'horizontalRule', 'image', 'audio', 'table']);
function validTableGeometry(table: DocumentNode): boolean {
  const rows = table.content ?? [];
  if (!rows.length || rows.length > 100) return false;
  const occupied: boolean[][] = rows.map(() => []);
  for (const [y, row] of rows.entries()) {
    let x = 0;
    for (const cell of row.content ?? []) {
      while (occupied[y][x]) x += 1;
      const colspan = cell.attrs?.colspan ?? 1;
      const rowspan = cell.attrs?.rowspan ?? 1;
      if (typeof colspan !== 'number' || typeof rowspan !== 'number' || !Number.isInteger(colspan) || !Number.isInteger(rowspan) || colspan < 1 || rowspan < 1 || x + colspan > 100 || y + rowspan > rows.length) return false;
      for (let dy = 0; dy < rowspan; dy += 1) for (let dx = 0; dx < colspan; dx += 1) {
        if (occupied[y + dy][x + dx]) return false;
        occupied[y + dy][x + dx] = true;
      }
      x += colspan;
    }
  }
  const width = occupied[0].length;
  return width > 0 && occupied.every(row => row.length === width && Array.from({ length: width }, (_, x) => row[x]).every(Boolean));
}
const assetSource = z.string().refine((value) => value.startsWith('/api/assets/') && z.string().uuid().safeParse(value.slice('/api/assets/'.length)).success, 'Media must reference a private asset');
const mediaLabel = z.string().max(1000).nullable().optional();
const imageAttrs = z.object({ src: assetSource, alt: mediaLabel, title: mediaLabel, width: z.number().int().positive().max(100_000).nullable().optional(), height: z.number().int().positive().max(100_000).nullable().optional() }).strict();
const audioAttrs = z.object({ src: assetSource, title: mediaLabel }).strict();
const linkAttrs = z.object({
  href: z.string().max(4096).refine((value) => { try { return ['http:', 'https:'].includes(new URL(value).protocol) && /^https?:\/\//i.test(value); } catch { return false; } }, 'Links must use http or https'),
  target: z.enum(['_blank', '_self', '_parent', '_top']).nullable().optional(),
  rel: z.string().max(200).nullable().optional(),
  class: z.null().optional(),
}).strict();
const nodeSchema: z.ZodType<DocumentNode> = z.lazy(() => z.object({
  type: z.enum(documentNodeTypes),
  text: z.string().max(1_000_000).optional(), attrs: nodeAttrs.optional(),
  marks: z.array(z.object({ type: z.enum(['bold', 'italic', 'strike', 'code', 'link']), attrs: attrs.optional() }).strict().superRefine((mark, context) => {
    if (mark.type === 'link' && !linkAttrs.safeParse(mark.attrs).success) context.addIssue({ code: 'custom', path: ['attrs'], message: 'Invalid link attributes' });
  })).max(16).optional(),
  content: z.array(nodeSchema).max(10_000).optional(),
}).strict().superRefine((node, context) => {
  if (node.type === 'image' && !imageAttrs.safeParse(node.attrs).success) context.addIssue({ code: 'custom', path: ['attrs'], message: 'Invalid image attributes' });
  if (node.type === 'audio' && !audioAttrs.safeParse(node.attrs).success) context.addIssue({ code: 'custom', path: ['attrs'], message: 'Invalid audio attributes' });
  const children = node.content ?? [];
  if (node.type === 'table' || node.type === 'tableRow') {
    if ((node.attrs && Object.keys(node.attrs).length) || node.text !== undefined || node.marks?.length || (node.type === 'table' && !children.length) || !children.every(child => node.type === 'table' ? child.type === 'tableRow' : ['tableCell', 'tableHeader'].includes(child.type))) context.addIssue({ code: 'custom', message: 'Invalid table structure' });
    if (node.type === 'table' && !validTableGeometry(node)) context.addIssue({ code: 'custom', message: 'Table cells must form a bounded rectangle' });
  }
  if (node.type === 'tableCell' || node.type === 'tableHeader') {
    if (!cellAttrs.safeParse(node.attrs ?? {}).success || node.text !== undefined || node.marks?.length || !children.length || !children.every(child => blockTypes.has(child.type))) context.addIssue({ code: 'custom', message: 'Invalid table cell' });
  } else if (Object.values(node.attrs ?? {}).some(Array.isArray)) context.addIssue({ code: 'custom', message: 'Array attributes are limited to table cell widths' });
  if (children.some(child => child.type === 'table' && !['doc', 'blockquote', 'listItem', 'tableCell', 'tableHeader'].includes(node.type))) context.addIssue({ code: 'custom', message: 'Tables require a block container' });
  if (children.some(child => child.type === 'tableRow' ? node.type !== 'table' : ['tableCell', 'tableHeader'].includes(child.type) && node.type !== 'tableRow')) context.addIssue({ code: 'custom', message: 'Table nodes require their table parent' });
}));
export const documentNodeSchema: z.ZodType<DocumentNode> = z.preprocess((value, context) => {
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  let count = 0;
  let characters = 0;
  while (stack.length) {
    const entry = stack.pop()!;
    if (entry.depth > 64 || ++count > 10_000) {
      context.addIssue({ code: 'custom', message: 'Document exceeds the depth or node limit' });
      return z.NEVER;
    }
    if (!entry.value || typeof entry.value !== 'object') continue;
    const node = entry.value as Record<string, unknown>;
    if (typeof node.text === 'string') characters += node.text.length;
    if (Array.isArray(node.marks) && node.marks.length > 16) {
      context.addIssue({ code: 'custom', message: 'Too many marks' });
      return z.NEVER;
    }
    const attributeBags = [node.attrs, ...(Array.isArray(node.marks) ? node.marks.map((mark: unknown) => mark && typeof mark === 'object' ? (mark as Record<string, unknown>).attrs : undefined) : [])];
    for (const bag of attributeBags) {
      if (!bag || typeof bag !== 'object') continue;
      const entries = Object.entries(bag);
      if (entries.length > 16) {
        context.addIssue({ code: 'custom', message: 'Too many attributes' });
        return z.NEVER;
      }
      for (const [key, attribute] of entries) characters += key.length + (typeof attribute === 'string' ? attribute.length : 0);
    }
    if (characters > 1_000_000) {
      context.addIssue({ code: 'custom', message: 'Document exceeds the text limit' });
      return z.NEVER;
    }
    if (Array.isArray(node.content)) {
      if (node.content.length > 10_000) {
        context.addIssue({ code: 'custom', message: 'Document exceeds the node limit' });
        return z.NEVER;
      }
      for (const child of node.content) stack.push({ value: child, depth: entry.depth + 1 });
    }
  }
  return value;
}, nodeSchema);
export const documentSchema = documentNodeSchema.refine((value) => value.type === 'doc', 'Document must have a doc root');
export const createNoteSchema = z.object({ title: z.string().trim().min(1).max(160), document: documentSchema, folderId: z.string().uuid().nullable().optional() }).strict();
export const updateNoteSchema = z.object({ baseRevision: z.number().int().positive(), title: z.string().trim().min(1).max(160).optional(), document: documentSchema.optional(), folderId: z.string().uuid().nullable().optional(), starred: z.boolean().optional() }).strict();
export type Note = { id: string; title: string; document: DocumentNode; folderId: string | null; starred: boolean; revision: number; createdAt: string; updatedAt: string; deletedAt: string | null };
export type Folder = { id: string; name: string; parentId: string | null };
export type Proposal = { id: string; noteId: string; baseRevision: number; title: string; document: DocumentNode; summary: string; status: 'pending' | 'accepted' | 'rejected'; createdAt: string; expiresAt?: string };
export const noteActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('append'), document: documentSchema.refine(document => Boolean(document.content?.length), 'Append must contain content'), summary: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ kind: z.literal('undo'), messageId: z.string().uuid() }).strict(),
]);
export type NoteAction = z.infer<typeof noteActionSchema>;
export type NoteChange = { kind: 'append' | 'undo'; noteId: string; revision: number; beforeRevision: number; summary: string; undoOf?: string; undoneBy?: string };
export type Conversation = { id: string; title: string; noteId: string | null; noteTitle: string | null; createdAt: string; updatedAt: string };
export type BusinessResult = { tool: string; query: Record<string, unknown>; data: unknown };
export type MemoryUpdateResult = { status: 'applied' | 'unchanged' | 'skipped'; operation: 'created' | 'updated' | 'deleted' | 'unchanged' | 'skipped'; previousValue?: string; message: string; code?: string };
export type MemorySuggestion = { action?: 'save' | 'delete'; key: string; value: string; reason: string; result?: MemoryUpdateResult };
export type PersonalMemory = { id: string; key: string; value: string; revision: number; createdAt: string; updatedAt: string };
export type ConversationWorkingState = { summary: string; conditions: Record<string, string>; progress: string | null; recent: ConversationMessage[]; throughMessageId: string | null };
export type ConversationArchivePage = { items: ConversationMessage[]; nextCursor: string | null };
export type ConversationMessage = { id: string; requestId: string; role: 'user' | 'assistant'; content: string; status: 'running' | 'waiting_approval' | 'waiting_input' | 'completed' | 'failed'; error: string | null; proposal: Proposal | null; noteChange?: NoteChange | null; savedNote?: { id: string; title: string } | null; verification?: ScheduleVerificationResult; businessResults?: BusinessResult[]; memorySuggestion?: MemorySuggestion | null; workers?: WorkerExecution[]; createdAt: string };
export type NoteLookupResult = Pick<Note, 'id' | 'title' | 'updatedAt'>;
export type ConversationDetail = { conversation: Conversation; messages: ConversationMessage[]; hasEarlierMessages?: boolean };
export type ConversationPage = { items: Conversation[]; nextCursor: string | null };
export type NoteVersion = { revision: number; title: string; document: DocumentNode; createdAt: string };
export type Asset = { id: string; name: string; mime: string; size: number; url: string };
export function textToDocument(text: string): DocumentNode {
  return { type: 'doc', content: text.split('\n').map((line) => ({ type: 'paragraph', ...(line ? { content: [{ type: 'text', text: line }] } : {}) })) };
}
export function documentToText(document: DocumentNode): string {
  function walk(node: DocumentNode): string {
    if (node.type === 'text') return node.text ?? '';
    if (node.type === 'hardBreak') return '\n';
    if (node.type === 'tableRow') return `${(node.content ?? []).map(child => walk(child).trimEnd()).join('\t')}\n`;
    const content = (node.content ?? []).map(walk).join('');
    return ['paragraph', 'heading', 'listItem', 'blockquote', 'codeBlock'].includes(node.type) ? `${content}\n` : content;
  }
  return walk(document).trimEnd();
}
export class DomainError extends Error {
  constructor(public code: string, message: string, public status = 400) { super(message); this.name = 'DomainError'; }
}
