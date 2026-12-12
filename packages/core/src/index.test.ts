import { describe, expect, it } from 'vitest';
import { documentNodeSchema, documentSchema, documentToText, textToDocument, type DocumentNode } from './index.js';

const assetUrl = '/api/assets/845c6450-b6c1-40f8-ad20-dd1b65cc9f47';
const documentWith = (node: DocumentNode): DocumentNode => ({ type: 'doc', content: [node] });

const cell = (text = '', attrs = {}): DocumentNode => ({ type: 'tableCell', attrs: { colspan: 1, rowspan: 1, colwidth: null, align: null, ...attrs }, content: textToDocument(text).content });
const row = (...cells: DocumentNode[]): DocumentNode => ({ type: 'tableRow', content: cells });
const table = (...rows: DocumentNode[]): DocumentNode => ({ type: 'table', content: rows });

describe('bounded tables', () => {
  it('persists native table defaults and bounded column widths', () => {
    const document = documentWith(table(row({ ...cell('Name', { colwidth: [160] }), type: 'tableHeader' }, cell('Value')), row(cell('A'), cell('B'))));
    expect(documentSchema.parse(document)).toEqual(document);
    expect(documentToText(document)).toBe('Name\tValue\nA\tB');
  });

  it('supports rectangular merged cells without exposing raw attributes', () => {
    expect(documentSchema.safeParse(documentWith(table(row(cell('a', { rowspan: 2 }), cell('b')), row(cell('c'))))).success).toBe(true);
    expect(documentSchema.safeParse(documentWith(table(row(cell('a', { colspan: 2, colwidth: [120, 120] })), row(cell('b'), cell('c'))))).success).toBe(true);
    expect(documentSchema.safeParse(documentWith(table(row(cell('merged row', { rowspan: 2, colspan: 2 })), row()))).success).toBe(true);
    expect(documentSchema.safeParse(documentWith({ type: 'paragraph', content: [table(row(cell()))] })).success).toBe(false);
  });

  it('rejects unsafe spans, styles and malformed geometry', () => {
    for (const attrs of [{ colspan: 0 }, { rowspan: -1 }, { colspan: 1.5 }, { colspan: 101 }, { rowspan: 101 }, { colwidth: [0] }, { colwidth: [100, 100] }, { align: 'justify' }, { style: 'background:url(javascript:alert(1))' }, { onclick: 'alert(1)' }]) {
      expect(documentSchema.safeParse(documentWith(table(row(cell('unsafe', attrs))))).success, JSON.stringify(attrs)).toBe(false);
    }
    for (const node of [table(), table(cell()), table(row()), table(row(cell(), cell()), row(cell())), table(row(cell('', { rowspan: 2 }))), table(row(cell(), cell('', { rowspan: 2 })), row(cell('', { colspan: 2 })))]) {
      expect(documentSchema.safeParse(documentWith(node)).success).toBe(false);
    }
    expect(documentSchema.safeParse(documentWith(cell())).success).toBe(false);
    expect(documentSchema.safeParse(documentWith(row(cell()))).success).toBe(false);
    expect(documentSchema.safeParse(documentWith(table(row({ ...cell(), content: [{ type: 'text', text: 'not a block' }] })))).success).toBe(false);
  });
});

describe('bounded private rich-text documents', () => {
  it('accepts editor image, audio and formatted-text attributes', () => {
    const document: DocumentNode = { type: 'doc', content: [
      { type: 'image', attrs: { src: assetUrl, alt: null, title: 'Photo', width: null, height: null } },
      { type: 'audio', attrs: { src: assetUrl, title: 'Recording' } },
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Trip', marks: [{ type: 'bold' }] }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Website', marks: [{ type: 'link', attrs: { href: 'https://example.test/path', target: '_blank', rel: 'noopener noreferrer nofollow', class: null } }] }] },
      { type: 'orderedList', attrs: { start: 1 }, content: [{ type: 'listItem', content: [{ type: 'paragraph' }] }] },
      { type: 'codeBlock', attrs: { language: null }, content: [{ type: 'text', text: 'const x = 1;' }] },
    ] };
    expect(documentSchema.parse(document)).toEqual(document);
  });

  it.each(['image', 'audio'])('restricts %s sources and DOM attributes', (type) => {
    for (const src of ['https://tracker.example/pixel', '//tracker.example/pixel', 'data:image/png;base64,AAAA', 'javascript:alert(1)', '/api/assets/not-a-uuid', `${assetUrl}?token=x`]) {
      expect(documentSchema.safeParse(documentWith({ type, attrs: { src } })).success).toBe(false);
    }
    const forbidden: Record<string, string>[] = [{ onerror: 'alert(1)' }, { srcset: 'https://tracker.example/image.png' }, { style: 'background:url(https://tracker.example)' }];
    for (const extra of forbidden) {
      expect(documentSchema.safeParse(documentWith({ type, attrs: { src: assetUrl, ...extra } })).success).toBe(false);
    }
  });

  it('rejects script links even outside the API store', () => {
    expect(documentSchema.safeParse(documentWith({ type: 'paragraph', content: [{ type: 'text', text: 'Click', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] }] })).success).toBe(false);
  });

  it('bounds nesting before invoking the recursive parser', () => {
    let nested: DocumentNode = { type: 'paragraph' };
    for (let depth = 0; depth < 2000; depth += 1) nested = { type: 'blockquote', content: [nested] };
    expect(documentSchema.safeParse(documentWith(nested)).success).toBe(false);
    expect(documentNodeSchema.safeParse(nested).success).toBe(false);
  });

  it('bounds the node count and total text size', () => {
    expect(documentSchema.safeParse({ type: 'doc', content: Array.from({ length: 10_001 }, () => ({ type: 'paragraph' })) }).success).toBe(false);
    expect(documentSchema.safeParse(textToDocument('x'.repeat(1_000_001))).success).toBe(false);
    expect(documentSchema.safeParse(textToDocument('A normal note')).success).toBe(true);
  });
});
