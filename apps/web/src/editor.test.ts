import { describe, expect, it } from 'vitest';
import { getSchema } from '@tiptap/react';
import { documentSchema } from '../../../packages/core/src/index';
import { editorExtensions } from './editor';

const schema = getSchema(editorExtensions);

describe('editor and API document compatibility', () => {
  it('does not enable marks the persistence schema rejects', () => {
    expect(Object.keys(schema.marks).sort()).toEqual(['bold', 'code', 'italic', 'link', 'strike']);
  });
  it('provides native table nodes and round-trips their defaults', () => {
    expect(schema.nodes.table).toBeDefined();
    const doc = schema.nodeFromJSON({ type: 'doc', content: [{ type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableHeader', content: [{ type: 'paragraph' }] }, { type: 'tableCell', content: [{ type: 'paragraph' }] }] }] }] });
    expect(documentSchema.safeParse(doc.toJSON()).success).toBe(true);
    expect(schema.nodeFromJSON(documentSchema.parse(doc.toJSON())).toJSON()).toEqual(doc.toJSON());
  });
  it('round-trips image and audio defaults through the API schema', () => {
    const doc = schema.nodeFromJSON({ type: 'doc', content: [
      { type: 'image', attrs: { src: '/api/assets/845c6450-b6c1-40f8-ad20-dd1b65cc9f47' } },
      { type: 'audio', attrs: { src: '/api/assets/845c6450-b6c1-40f8-ad20-dd1b65cc9f47', title: '录音' } },
      { type: 'paragraph' },
    ] });
    expect(documentSchema.safeParse(doc.toJSON()).success).toBe(true);
  });
});
