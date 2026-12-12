import { useEffect, useRef } from 'react';
import { EditorContent, Node, mergeAttributes, useEditor, type Editor, type JSONContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Image from '@tiptap/extension-image';
import { TableKit } from '@tiptap/extension-table';
import { Bold, Italic, List, ListOrdered, Heading2, Quote, Undo2, Redo2 } from 'lucide-react';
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
});

export const editorExtensions = [StarterKit.configure({ underline: false, link: { openOnClick: false, protocols: ['https', 'http'], autolink: false, linkOnPaste: false } }), SafeImage, Audio, TableKit.configure({ table: { resizable: false, renderWrapper: true } })];

const editorProps = { attributes: { class: 'note-prose', 'aria-label': '笔记正文', 'data-testid': 'note-body', spellcheck: 'false' } };

export function NoteEditor({ document, disabled, onChange, onReady }: {
  document: DocumentNode;
  disabled: boolean;
  onChange: (document: DocumentNode) => void;
  onReady: (editor: Editor | null) => void;
}) {
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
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
  return <>
    <div className="editor-tools" role="toolbar" aria-label="文字格式">
      {commands.map(({ label, icon: Icon, active, run }) => <button type="button" key={label} className={active ? 'icon-button active' : 'icon-button'} title={label} aria-label={label} aria-pressed={active} disabled={disabled} onMouseDown={(event) => event.preventDefault()} onClick={run}><Icon size={17} /></button>)}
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
