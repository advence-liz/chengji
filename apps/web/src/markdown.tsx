import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import './markdown.css';

// Only explicit HTTP(S) destinations without embedded credentials are navigable.
// Relative/app URLs are intentionally not resolved against the authenticated app.
function safeLink(value: string): string | undefined {
  if (!/^https?:\/\//i.test(value) || /[\s\\]/.test(value) || Array.from(value).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) return undefined;
  try {
    const url = new URL(value);
    if (!url.hostname || url.username || url.password) return undefined;
    return url.href;
  } catch { return undefined; }
}

export function SafeMarkdown({ children, className }: { children: string; className?: string }) {
  return <div className={['safe-markdown', className].filter(Boolean).join(' ')}>
    <Markdown remarkPlugins={[remarkGfm]} skipHtml disallowedElements={['img']}
      urlTransform={value => safeLink(value) ?? ''}
      components={{
        a: ({ href, children }) => {
          const destination = href && safeLink(href);
          return destination ? <a href={destination} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{children}</a> : <span>{children}</span>;
        },
        table: ({ children }) => <div className="markdown-table-scroll" tabIndex={0} role="region" aria-label="Markdown 表格"><table>{children}</table></div>,
      }}>{children}</Markdown>
  </div>;
}
