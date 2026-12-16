import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Assistant } from './assistant.tsx';
import { archiveStatusLabel } from './personal-memories.tsx';

it('provides a discoverable runtime management entry in the existing assistant', () => {
  const html = renderToStaticMarkup(createElement(Assistant, { active: null, blocked: false, onClose() {}, beforeSend: async () => {}, onNoteChange: async () => {}, onOpenNote: async () => {}, onSaveReply: async () => {}, onAccept: async () => {}, historySlot: null, onShowHistory() {}, onOpenAssistant() {}, onCloseSidebar() {} }));
  expect(html).toContain('运行能力管理');
});
it('never labels approval or clarification waits completed in the original message archive', () => {
  expect(archiveStatusLabel('waiting_approval')).toBe('等待确认');
  expect(archiveStatusLabel('waiting_input')).toBe('等待补充信息');
  expect(archiveStatusLabel('completed')).toBe('已完成');
});
