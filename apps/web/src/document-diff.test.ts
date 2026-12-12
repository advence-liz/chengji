import { describe, expect, it } from 'vitest';
import { diffLines } from './document-diff';

describe('proposal line comparison', () => {
  it('preserves common context around changed lines', () => {
    expect(diffLines('标题\n旧结论\n后续', '标题\n新结论\n后续')).toEqual([
      { kind: 'same', text: '标题' }, { kind: 'removed', text: '旧结论' }, { kind: 'added', text: '新结论' }, { kind: 'same', text: '后续' },
    ]);
  });
  it('shows insertion into an empty note without a phantom deleted line', () => {
    expect(diffLines('', '新内容')).toEqual([{ kind: 'added', text: '新内容' }]);
  });
  it('shows deleted content and identical documents faithfully', () => {
    expect(diffLines('旧内容', '')).toEqual([{ kind: 'removed', text: '旧内容' }]);
    expect(diffLines('不变', '不变')).toEqual([{ kind: 'same', text: '不变' }]);
  });
});
