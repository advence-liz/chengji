import { expect,it } from 'vitest';
import { workerCardTitle } from './worker-title.ts';
it('uses a short source title instead of the technical delegation paragraph',()=>{
 const task='只读核对笔记《合成行程A》（source ID: 923c06b0-3e83-4154-b00c-dca2e93122a3，revision 1）。请用 read_note 读取全文，并逐项列出时段、预算和限制。';
 expect(workerCardTitle(task,0)).toBe('《合成行程A》');
});
it('bounds arbitrary titles by Unicode characters without cutting an emoji',()=>{
 const title=workerCardTitle('🧭'.repeat(100),1);expect(Array.from(title).length).toBeLessThanOrEqual(36);expect(title.endsWith('…')).toBe(true);expect(title).not.toMatch(/[\uD800-\uDBFF]$/);
});
it('preserves short task wording and gives empty tasks a readable fallback',()=>{
 expect(workerCardTitle('核对预算',0)).toBe('核对预算');expect(workerCardTitle('  ',1)).toBe('独立研究 2');expect(workerCardTitle(undefined,2)).toBe('独立研究 3');
});
