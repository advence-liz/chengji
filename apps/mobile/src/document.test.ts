import { describe, expect, it } from 'vitest';
import * as media from './document.ts';
import type { Note } from './document.ts';

const image = { type: 'image', attrs: { src: '/api/assets/845c6450-b6c1-40f8-ad20-dd1b65cc9f47', alt: 'photo.png' } };
const richNote: Note = { id: 'one', title: 'rich', revision: 4, document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'bold', marks: [{ type: 'bold' }] }] }, image] } };

describe('media draft boundaries', () => {
  it('renders table cells with readable separators and preserves their structure when adding text', () => {
    const table = { type: 'table', content: ['first', 'second'].map(text => ({ type: 'tableRow', content: [text, 'value'].map(text => ({ type: 'tableCell', attrs: { colspan: 1, colwidth: [140] }, content: textToDocument(text).content })) })) };
    const document = { type: 'doc', content: [table] };
    expect(media.documentToText(document)).toBe('first\tvalue\nsecond\tvalue\n');
    expect(media.isPlainDocument(document)).toBe(false);
    expect(media.mergeDraft({ ...richNote, document }, 'MUST NOT REPLACE', 'added', []).content).toEqual([table, ...textToDocument('added').content!]);
  });
  it('merges additions and media without replacing existing marks or attachments', () => {
    const snapshot = JSON.stringify(richNote);
    const audio = { type: 'audio', attrs: { src: image.attrs.src, title: 'recording.m4a' } };
    expect(media.mergeDraft(richNote, 'MUST NOT REPLACE', 'new paragraph', [audio])).toEqual({ type: 'doc', content: [...richNote.document.content!, ...textToDocument('new paragraph').content!, audio] });
    expect(JSON.stringify(richNote)).toBe(snapshot);
  });
  it('keeps edited plain text when adding a first image', () => {
    expect(media.mergeDraft({ ...richNote, document: textToDocument('old') }, 'new unsaved', '', [image])).toEqual({ type: 'doc', content: [...textToDocument('new unsaved').content!, image] });
  });
  it('finds nested media and only accepts authenticated local asset paths', () => {
    expect(media.mediaNodes?.({ type: 'doc', content: [{ type: 'blockquote', content: [image] }] })).toEqual([image]);
    expect(media.privateMediaPath?.(image.attrs.src)).toBe(image.attrs.src);
    for (const src of ['https://outside.test/a.png', '//outside.test/a', '/api/assets/../auth', '/api/assets/x?token=secret', 'file:///private/file', null]) expect(media.privateMediaPath?.(src)).toBe(null);
  });
  it('rejects an acknowledgement for a different note or a stale revision', () => {
    expect(media.assertSaveTarget).toBeTypeOf('function');
    expect(() => media.assertSaveTarget?.(richNote, { ...richNote, id: 'two', revision: 5 }, 'one')).toThrow();
    expect(() => media.assertSaveTarget?.(richNote, { ...richNote, revision: 5 }, 'two')).toThrow();
    expect(() => media.assertSaveTarget?.(richNote, richNote, 'one')).toThrow();
    expect(() => media.assertSaveTarget?.(richNote, { ...richNote, revision: 5 }, 'one')).not.toThrow();
  });
});
import { appendText, isPlainDocument, normalizeServiceUrl, storagePrefixFor, textToDocument } from './document.ts';

describe('native client safety', () => {
  it('rejects credentials, unencrypted production servers, and non-root endpoints', () => {
    expect(normalizeServiceUrl('https://notes.example.test/')).toBe('https://notes.example.test');
    expect(normalizeServiceUrl('http://10.0.2.2:4317', true)).toBe('http://10.0.2.2:4317');
    for (const url of ['http://notes.example.test', 'https://user:secret@example.test', 'https://example.test/api', 'https://example.test/?token=x', 'file:///notes']) expect(() => normalizeServiceUrl(url)).toThrow();
    expect(() => normalizeServiceUrl('http://notes.example.test', true)).toThrow();
  });
  it('isolates native session cookie storage for each service', () => {
    expect(storagePrefixFor('https://one.test')).not.toBe(storagePrefixFor('https://two.test'));
    expect(storagePrefixFor('https://one.test')).toMatch(/^[a-z0-9-]+$/);
  });
  it('only allows full text replacement for genuinely plain documents', () => {
    expect(isPlainDocument(textToDocument('first\nsecond'))).toBe(true);
    expect(isPlainDocument({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'bold', marks: [{ type: 'bold' }] }] }] })).toBe(false);
    expect(isPlainDocument({ type: 'doc', content: [{ type: 'image', attrs: { src: '/api/assets/x' } }] })).toBe(false);
  });
  it('appends to rich documents without deleting media or formatting', () => {
    const rich = { type: 'doc', content: [{ type: 'image', attrs: { src: '/api/assets/x' } }] };
    const snapshot = JSON.stringify(rich);
    expect(appendText(rich, '新增内容').content).toEqual([...rich.content, { type: 'paragraph', content: [{ type: 'text', text: '新增内容' }] }]);
    expect(JSON.stringify(rich)).toBe(snapshot);
  });
});
