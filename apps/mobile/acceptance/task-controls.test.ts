import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { TaskScreen } from '../src/TaskScreen.tsx';
import { RunControls } from '../src/RunControls.tsx';
import type { Api } from '../src/client.ts';

const state = vi.hoisted(() => ({ activeRequestId: undefined as string | undefined }));
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (value: unknown) => [typeof value === 'object' && value !== null && 'items' in value ? { items: [{ id: 'task', conversationId: 'conversation', requestId: 'original', activeRequestId: state.activeRequestId, input: { content: 'Task' }, status: 'waiting_input', attempt: 1, result: null, updatedAt: '2026-12-11T00:00:00Z' }], nextOffset: null } : value, vi.fn()],
  useEffect: vi.fn(), useRef: (value: unknown) => ({ current: value }), useCallback: (value: unknown) => value,
}));
vi.mock('react-native', () => ({ ScrollView: 'scroll', Text: 'text', View: 'view', ActivityIndicator: 'indicator' }));
vi.mock('../src/WorkspaceUI.tsx', () => ({ Action: 'action', message: String, ui: {} }));
vi.mock('../src/RunControls.tsx', () => ({ RunControls: () => null }));
function controls(node: ReactNode): ReactElement<{ requestId: string }> | undefined {
  if (Array.isArray(node)) return node.map(controls).find(Boolean);
  if (!isValidElement<{ children?: ReactNode }>(node)) return;
  if (node.type === RunControls) return node as ReactElement<{ requestId: string }>;
  return controls(node.props.children);
}
describe('task follow-up control identity', () => {
  it.each([undefined, 'follow-up'])('binds current request %s and remounts controls by identity', active => {
    state.activeRequestId = active;
    const control = controls(TaskScreen({ api: vi.fn() as Api, onClose() {}, onOpenConversation() {} }))!;
    expect(control.props.requestId).toBe(active ?? 'original');
    expect(control.key).toBe(active ?? 'original');
  });
});
