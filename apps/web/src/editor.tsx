import { useEffect, useRef } from 'react';
import { EditorContent, Node, mergeAttributes, useEditor, type Editor, type JSONContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Image from '@tiptap/extension-image';
import { TableKit } from '@tiptap/extension-table';
import { AudioLines, Bold, Italic, List, ListOrdered, Heading2, Quote, Square, Undo2, Redo2 } from 'lucide-react';
import type { DocumentNode } from '../../../packages/core/src/index';
import { safeAssetUrl } from './save-queue';
import './editor.css';

const SafeImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      src: {
        default: null,
        parseHTML: (element) => safeAssetUrl(element.getAttribute('src')) ? element.getAttribute('src') : null,
        renderHTML: (attributes) => safeAssetUrl(attributes.src) ? { src: attributes.src } : {},
      },
    };
  },
  renderHTML({ HTMLAttributes }) {
    if (!safeAssetUrl(HTMLAttributes.src)) return ['span', {}, '图片地址不可用'];
    return ['img', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes)];
  },
});

const Audio = Node.create({
  name: 'audio', group: 'block', atom: true, draggable: true,
  addAttributes() {
    return {
      src: { default: null },
      title: { default: '录音' },
    };
  },
  parseHTML() {
    return [{ tag: 'audio[data-note-audio]', getAttrs: (element) => {
      const src = element.getAttribute('src');
      return safeAssetUrl(src) ? { src, title: element.getAttribute('title') ?? '录音' } : false;
    } }];
  },
  renderHTML({ HTMLAttributes }) {
    if (!safeAssetUrl(HTMLAttributes.src)) return ['p', {}, '录音地址不可用'];
    return ['audio', { src: HTMLAttributes.src, title: HTMLAttributes.title, controls: 'controls', preload: 'none', 'data-note-audio': 'true' }];
  },
  addNodeView() {
    return ({ node, editor, getPos }) => {
      const src = String(node.attrs.src ?? '');
      const title = String(node.attrs.title ?? '录音');
      if (!safeAssetUrl(src)) {
        const unavailable = document.createElement('p');
        unavailable.textContent = '录音地址不可用';
        return { dom: unavailable };
      }
      const wrapper = document.createElement('div');
      wrapper.className = 'note-audio-block';
      wrapper.contentEditable = 'false';
      const audio = document.createElement('audio');
      audio.controls = true; audio.preload = 'none'; audio.src = src; audio.title = title;
      audio.setAttribute('data-note-audio', 'true');
      const actions = document.createElement('div');
      actions.className = 'audio-actions';
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'audio-transcribe-button';
      const status = document.createElement('span');
      status.className = 'audio-transcribe-status'; status.setAttribute('role', 'status');
      let busy = false;
      let statusText = '';
      const hasTranscript = () => {
        const position = getPos();
        if (typeof position !== 'number') return false;
        const doc = editor.state.doc;
        let offset = 0;
        for (let index = 0; index < doc.childCount; index++) {
          const child = doc.child(index);
          if (offset === position) {
            const next = index + 1 < doc.childCount ? doc.child(index + 1) : null;
            return next?.type.name === 'paragraph' && next.textContent.startsWith('转写：');
          }
          offset += child.nodeSize;
        }
        return false;
      };
      const render = (next?: { busy?: boolean; status?: string }) => {
        if (next?.busy !== undefined) busy = next.busy;
        if (next?.status !== undefined) statusText = next.status;
        const label = busy ? '正在转写…' : hasTranscript() ? '重新转写' : '转写录音';
        button.disabled = busy;
        button.textContent = label;
        button.setAttribute('aria-label', label);
        button.title = hasTranscript() ? '重新转写这段录音并替换原转写' : '转写这段录音';
        status.textContent = busy ? '正在转写…' : statusText;
      };
      button.addEventListener('mousedown', (event) => event.stopPropagation());
      button.addEventListener('click', (event) => {
        event.preventDefault(); event.stopPropagation();
        if (!editor.isEditable) return;
        const position = getPos();
        wrapper.dispatchEvent(new CustomEvent('ai-notes-transcribe-audio', {
          bubbles: true,
          detail: { src, position: typeof position === 'number' ? position : null, update: render },
        }));
      });
      actions.append(button, status);
      wrapper.append(audio, actions);
      const onUpdate = () => render();
      editor.on('update', onUpdate);
      render();
      return {
        dom: wrapper,
        stopEvent: (event) => event.target instanceof Element && wrapper.contains(event.target),
        ignoreMutation: () => true,
        destroy: () => editor.off('update', onUpdate),
      };
    };
  },
});

export type AudioTranscriptionUpdate = (state: { busy?: boolean; status?: string }) => void;
export type AudioTranscriptionRequest = { src: string; position: number | null; update: AudioTranscriptionUpdate };

export const editorExtensions = [StarterKit.configure({ underline: false, link: { openOnClick: false, protocols: ['https', 'http'], autolink: false, linkOnPaste: false } }), SafeImage, Audio, TableKit.configure({ table: { resizable: false, renderWrapper: true } })];

const editorProps = { attributes: { class: 'note-prose', 'aria-label': '笔记正文', 'data-testid': 'note-body', spellcheck: 'false' } };

export type VoiceInputControl = {
  active: boolean;
  disabled: boolean;
  seconds: number;
  onToggle(): void;
};

export function NoteEditor({ document, disabled, onChange, onReady, voiceInput, onTranscribeAudio }: {
  document: DocumentNode;
  disabled: boolean;
  onChange: (document: DocumentNode) => void;
  onReady: (editor: Editor | null) => void;
  voiceInput?: VoiceInputControl;
  onTranscribeAudio?: (request: AudioTranscriptionRequest) => void;
}) {
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  const transcribeRef = useRef(onTranscribeAudio);
  transcribeRef.current = onTranscribeAudio;
  const editor = useEditor({
    extensions: editorExtensions,
    content: document as JSONContent,
    editable: !disabled,
    editorProps,
    onUpdate: ({ editor: instance }) => changeRef.current(instance.getJSON() as DocumentNode),
    immediatelyRender: true,
    shouldRerenderOnTransaction: true,
  });
  useEffect(() => { onReady(editor); return () => onReady(null); }, [editor, onReady]);
  useEffect(() => { editor?.setEditable(!disabled, false); }, [editor, disabled]);
  useEffect(() => {
    const dom = editor?.view?.dom;
    if (!dom) return;
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<{ src?: unknown; position?: unknown; update?: unknown }>).detail;
      if (typeof detail?.src !== 'string' || typeof detail.update !== 'function') return;
      transcribeRef.current?.({ src: detail.src, position: typeof detail.position === 'number' ? detail.position : null, update: detail.update as AudioTranscriptionUpdate });
    };
    dom.addEventListener('ai-notes-transcribe-audio', listener);
    return () => dom.removeEventListener('ai-notes-transcribe-audio', listener);
  }, [editor]);
  if (!editor) return <div className="editor-loading">正在打开编辑器…</div>;
  const commands = [
    { label: '加粗', icon: Bold, active: editor.isActive('bold'), run: () => editor.chain().focus().toggleBold().run() },
    { label: '斜体', icon: Italic, active: editor.isActive('italic'), run: () => editor.chain().focus().toggleItalic().run() },
    { label: '二级标题', icon: Heading2, active: editor.isActive('heading', { level: 2 }), run: () => editor.chain().focus().toggleHeading({ level: 2 }).run() },
    { label: '无序列表', icon: List, active: editor.isActive('bulletList'), run: () => editor.chain().focus().toggleBulletList().run() },
    { label: '有序列表', icon: ListOrdered, active: editor.isActive('orderedList'), run: () => editor.chain().focus().toggleOrderedList().run() },
    { label: '引用', icon: Quote, active: editor.isActive('blockquote'), run: () => editor.chain().focus().toggleBlockquote().run() },
    { label: '撤销', icon: Undo2, active: false, run: () => editor.chain().focus().undo().run() },
    { label: '重做', icon: Redo2, active: false, run: () => editor.chain().focus().redo().run() },
  ];
  const voiceLabel = voiceInput?.active ? `结束语音输入 ${Math.floor(voiceInput.seconds / 60)}:${String(voiceInput.seconds % 60).padStart(2, '0')}` : '语音输入';
  return <>
    <div className="editor-tools" role="toolbar" aria-label="文字格式">
      {commands.map(({ label, icon: Icon, active, run }) => <button type="button" key={label} className={`icon-button${active ? ' active' : ''}${label === '撤销' ? ' history-start' : ''}`} title={label} aria-label={label} aria-pressed={active} disabled={disabled} onMouseDown={(event) => event.preventDefault()} onClick={run}><Icon size={17} /></button>)}
      {voiceInput && <button type="button" className={`voice-input-button${voiceInput.active ? ' recording' : ''}`} title={voiceLabel} aria-label={voiceLabel} disabled={voiceInput.disabled} onMouseDown={(event) => event.preventDefault()} onClick={voiceInput.onToggle}>{voiceInput.active ? <Square size={14} fill="currentColor" /> : <AudioLines size={16} />}<span>{voiceLabel}</span></button>}
    </div>
    {!disabled && <div className="table-tools" role="toolbar" aria-label="表格编辑">
      <button type="button" className="text-button" onMouseDown={event => event.preventDefault()} onClick={() => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}>插入表格</button>
      {editor.isActive('table') && <>
        <button type="button" className="text-button" onMouseDown={event => event.preventDefault()} onClick={() => editor.chain().focus().addRowAfter().run()}>添加行</button>
        <button type="button" className="text-button" onMouseDown={event => event.preventDefault()} onClick={() => editor.chain().focus().addColumnAfter().run()}>添加列</button>
        <button type="button" className="text-button" onMouseDown={event => event.preventDefault()} onClick={() => editor.chain().focus().deleteRow().run()}>删除行</button>
        <button type="button" className="text-button" onMouseDown={event => event.preventDefault()} onClick={() => editor.chain().focus().deleteColumn().run()}>删除列</button>
        <button type="button" className="text-button" onMouseDown={event => event.preventDefault()} onClick={() => editor.chain().focus().deleteTable().run()}>删除表格</button>
      </>}
    </div>}
    <EditorContent editor={editor} />
  </>;
}
