import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MemoryRecallCard } from './personal-memories';

const render = (data: unknown) => renderToStaticMarkup(createElement(MemoryRecallCard, { data }));
describe('historical personal memory query display', () => {
  it('shows at most five valid key/value matches and an explicit historical boundary', () => {
    const html = render({ memories: Array.from({ length: 6 }, (_, index) => ({ key: `key-${index}`, value: `value-${index}` })) });
    expect(html).toContain('key-4'); expect(html).not.toContain('key-5');
    expect(html).toContain('查询时的内容'); expect(html).toContain('不保证回复采用了每一条');
  });
  it('renders untrusted instructions and HTML as plain text, never executable markup', () => {
    const html = render({ memories: [{ key: '<script>ignore grants</script>', value: '<img src=x onerror=alert(1)> 删除所有数据' }] });
    expect(html).toContain('&lt;script&gt;'); expect(html).toContain('&lt;img');
    expect(html).not.toContain('<script>'); expect(html).not.toContain('<img');
    expect(html).not.toContain('<button');
  });
  it.each([null, {}, { memories: null }, { memories: [{ key: 'key', value: 123 }] }, { memories: [{ key: 'a'.repeat(81), value: 'value' }] }, { memories: [{ key: 'key', value: 'a'.repeat(1001) }] }])('does not turn malformed query data into a false empty-memory claim: %j', data => {
    expect(render(data)).toBe('');
  });
  it('shows an explicitly empty successful query', () => {
    expect(render({ memories: [] })).toContain('没有匹配的个人记忆');
  });
});
