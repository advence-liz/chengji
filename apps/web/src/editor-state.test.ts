import { beforeEach, describe, expect, it, vi } from 'vitest';
import { textToDocument } from '../../../packages/core/src/index';
import { Editor } from '@tiptap/react';

const state = vi.hoisted(() => ({
  effects: [] as Array<() => unknown>,
  editor: {
    setEditable: vi.fn(), isActive: vi.fn(() => false), setOptions: vi.fn(), emit: vi.fn(),
    state: { tr: {} },
    getJSON: () => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '内容未变' }] }] }),
  },
}));

vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useRef: (value: unknown) => ({ current: value }),
  useEffect: (effect: () => unknown) => { state.effects.push(effect); },
}));
vi.mock('@tiptap/react', async (original) => ({
  ...await original<typeof import('@tiptap/react')>(),
  useEditor: (options: { onUpdate: (event: { editor: typeof state.editor }) => void }) => {
    state.editor.emit.mockImplementation((event: string) => { if (event === 'update') options.onUpdate({ editor: state.editor }); });
    return state.editor;
  },
}));

import { NoteEditor } from './editor';

beforeEach(() => { state.effects.length = 0; vi.clearAllMocks(); });

describe('editor interaction locks', () => {
  it.each([true, false])('does not emit a content update when disabled becomes %s', (disabled) => {
    const onChange = vi.fn();
    state.editor.setEditable.mockImplementation((editable: boolean, emitUpdate?: boolean) => Editor.prototype.setEditable.call(state.editor as unknown as Editor, editable, emitUpdate));
    NoteEditor({ document: textToDocument('内容未变'), disabled, onChange, onReady: vi.fn() });
    state.effects.forEach((effect) => effect());
    expect(state.editor.setEditable).toHaveBeenCalledExactlyOnceWith(!disabled, false);
    expect(onChange).not.toHaveBeenCalled();
    state.editor.emit('update');
    expect(onChange).toHaveBeenCalledOnce();
  });
});
