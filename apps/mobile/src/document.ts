export type DocumentNode = { type: string; text?: string; attrs?: Record<string, string | number | number[] | boolean | null>; marks?: { type: string; attrs?: Record<string, string | number | boolean | null> }[]; content?: DocumentNode[] };
export type Note = { id: string; title: string; revision: number; document: DocumentNode };

export function normalizeServiceUrl(input: string, development = false): string {
  const url = new URL(input.trim());
  const localDevelopment = development && ['127.0.0.1', 'localhost', '10.0.2.2', '[::1]'].includes(url.hostname);
  if (input.length > 300 || (url.protocol !== 'https:' && !(url.protocol === 'http:' && localDevelopment)) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('请输入 HTTPS 服务根地址；开发模式仅允许回环地址和 Android 模拟器地址使用 HTTP');
  return url.origin;
}
export function storagePrefixFor(baseURL: string): string {
  return `ainotes-${Array.from(baseURL, (char) => char.charCodeAt(0).toString(16).padStart(2, '0')).join('')}`;
}
export function textToDocument(text: string): DocumentNode {
  return { type: 'doc', content: text.split('\n').map((line) => ({ type: 'paragraph', ...(line ? { content: [{ type: 'text', text: line }] } : {}) })) };
}
export function documentToText(node: DocumentNode): string {
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  if (node.type === 'image') return '[图片]';
  if (node.type === 'audio') return '[录音]';
  if (node.type === 'tableRow') return `${(node.content ?? []).map(cell => documentToText(cell).trimEnd()).join('\t')}\n`;
  const text = (node.content ?? []).map(documentToText).join('');
  return ['paragraph', 'heading', 'listItem', 'blockquote', 'codeBlock'].includes(node.type) ? `${text}\n` : text;
}
export function isPlainDocument(doc: DocumentNode): boolean {
  return doc.type === 'doc' && !doc.attrs && !doc.marks && (doc.content ?? []).every((node) => node.type === 'paragraph' && !node.attrs && !node.marks && (node.content ?? []).every((child) => child.type === 'text' && !child.marks?.length && !child.attrs && !child.content));
}
export function mergeDraft(note: Note, text: string, addition: string, assets: DocumentNode[]): DocumentNode {
  const document = isPlainDocument(note.document) ? textToDocument(text) : appendText(note.document, addition);
  return { ...document, content: [...(document.content ?? []), ...assets] };
}
export function privateMediaPath(src: unknown): string | null {
  return typeof src === 'string' && /^\/api\/assets\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(src) ? src : null;
}
export function mediaNodes(doc: DocumentNode): DocumentNode[] {
  return [...(['image', 'audio'].includes(doc.type) ? [doc] : []), ...(doc.content ?? []).flatMap(mediaNodes)];
}
export function assertSaveTarget(original: Note, updated: Note, currentId: string): void {
  if (original.id !== currentId || updated.id !== original.id || !Number.isInteger(updated.revision) || updated.revision <= original.revision) throw new Error('保存响应与当前笔记版本不一致；草稿仍保留，请重新检查云端版本。');
}
export function appendText(document: DocumentNode, text: string): DocumentNode {
  if (!text.trim()) return document;
  return { ...document, content: [...(document.content ?? []), ...(textToDocument(text).content ?? [])] };
}
