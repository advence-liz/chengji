import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SafeMarkdown } from './markdown';
const render = (children: string) => renderToStaticMarkup(createElement(SafeMarkdown, { children }));

it('renders mature GFM semantics, code and internally scrollable tables', () => {
  const html = render('# 标题\n\n**重点**与*强调*及~~删除~~\n\n- 条目\n\n1. 顺序\n\n| 项目 | 结果 |\n| --- | --- |\n| A | B |\n\n```js\nconst value = "<iframe>";\n```');
  for (const expected of ['<h1>标题</h1>', '<strong>重点</strong>', '<em>强调</em>', '<del>删除</del>', '<ul>', '<ol>', '<table>', '<th>项目</th>', '<pre>', 'class="language-js"', '&lt;iframe&gt;', 'class="markdown-table-scroll"']) expect(html).toContain(expected);
});
it('leaves ordinary exact text intact', () => {
  expect(render('主助手最终首段：已汇总，资料未被修改。')).toContain('<p>主助手最终首段：已汇总，资料未被修改。</p>');
});
it('never mounts raw HTML or remotely loaded images', () => {
  const html = render('<script>alert(1)</script>\n\n<iframe src="https://tracker.example.test"></iframe>\n\n<img src="https://tracker.example.test/pixel">\n\n![追踪](https://tracker.example.test/pixel)\n\n<b onclick="alert(1)">文字</b>');
  for (const prohibited of ['<script', '<iframe', '<img', 'onclick=', 'src=', 'tracker.example.test']) expect(html).not.toContain(prohibited);
});
it('opens HTTP(S) links without referrer or opener access', () => {
  const html = render('[文档](https://example.test/path?q=1) [HTTP](http://example.test/)');
  expect(html).toContain('href="https://example.test/path?q=1"');expect(html).toContain('href="http://example.test/"');
  expect(html).toContain('target="_blank"');expect(html).toContain('rel="noopener noreferrer"');expect(html).toContain('referrerPolicy="no-referrer"');
});
describe('non-navigable links preserve labels but cannot target app credentials', () => {
  it.each(['javascript:alert%281%29', 'data:text/html,attack', 'file:///etc/passwd', 'app://notes', 'custom://host', 'mailto:person@example.test', '//example.test/', '/api/notes', '#private', 'https://user:secret@example.test/', 'https://user@example.test/', 'https://example.test\\@evil.test/'])('rejects %s', value => {
    const html = render(`[链接](${value})`);
    expect(html).not.toContain('<a ');
    expect(html).toContain('链接');
  });
});
it('handles incomplete streaming Markdown without HTML injection', () => {
  expect(render('## 处理中\n\n**尚未闭合\n\n```js\n<script>')).toContain('<h2>处理中</h2>');
  expect(render('## 处理中\n\n**尚未闭合\n\n```js\n<script>')).not.toContain('<script>');
});
