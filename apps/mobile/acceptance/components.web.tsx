import { registerRootComponent } from 'expo';
import { useState } from 'react';
import { Text, View } from 'react-native';
import type { ConversationDetail } from '../../../packages/core/src/index.ts';
import type { Material } from '../../../packages/core/src/materials.ts';
import type { AgentRun } from '../../../packages/core/src/runs.ts';
import type { Api } from '../src/client.ts';
import type { TurnResources } from '../src/conversation-state.ts';
import { ApiError } from '../src/conversation-state.ts';
import { ConversationScreen } from '../src/ConversationScreen.tsx';
import { MaterialsScreen } from '../src/MaterialsScreen.tsx';
import { ResourcePicker } from '../src/ResourcePicker.tsx';
import { RunControls } from '../src/RunControls.tsx';
import { TaskScreen } from '../src/TaskScreen.tsx';
import { Action, ui } from '../src/WorkspaceUI.tsx';

const id = (number: number) => `845c6450-b6c1-40f8-ad20-${String(number).padStart(12, '0')}`;
const now = new Date().toISOString();
const materials: Material[] = Array.from({ length: 12 }, (_, index) => ({ kind: index === 0 ? 'file' : index === 1 ? 'asset' : 'note', id: id(index + 1), title: index === 0 ? '合成旅行资料.txt' : index === 1 ? '合成录音.m4a' : `合成笔记${index}`, mime: index === 0 ? 'text/plain' : index === 1 ? 'audio/mp4' : 'application/json', size: 42, folderId: null, revision: 1, updatedAt: now, deletedAt: null, excerpt: '合成内容，仅用于界面验收', extraction: 'ready', locations: index === 1 ? [{ id: id(3), title: '合成笔记2', folderId: null, deletedAt: null }] : [] }));
let run: AgentRun = { id: id(30), conversationId: id(31), requestId: id(32), status: 'waiting_approval', pending: { id: id(33), value: { kind: 'approval', toolCallId: 'fixture-tool', tool: 'update_library_file', args: { name: '合成旅行资料.txt', baseRevision: 1 }, description: '把合成旅行资料改名；不会写入手机磁盘。' } }, error: null, createdAt: now, updatedAt: now };
const calls: { path: string; body: unknown }[] = [];
let conversation: ConversationDetail | null = null;
const state = { failResume: false, failBackgroundOnce: false, calls,
  seedWaiting(status: 'waiting_approval' | 'waiting_input') {
    if (status === 'waiting_input') this.setClarification(); else this.resetApproval();
    conversation = { conversation: { id: id(31), title: '合成暂停对话', noteId: null, noteTitle: null, createdAt: now, updatedAt: now }, messages: [
      { id: id(26), requestId: id(25), role: 'assistant', content: '较早的合成回答', status: 'completed', error: null, proposal: null, createdAt: now },
      { id: id(27), requestId: id(32), role: 'user', content: '合成待确认请求', status: 'completed', error: null, proposal: null, createdAt: now },
      { id: id(28), requestId: id(32), role: 'assistant', content: '', status, error: null, proposal: null, createdAt: now },
    ] };
  },
  completeRun() { run = { ...run, status: 'completed', pending: null }; if (conversation) conversation.messages = conversation.messages.map(item => item.requestId === run.requestId && item.role === 'assistant' ? { ...item, status: 'completed', content: '合成任务已完成' } : item); },
  setTaskFollowup() { task.activeRequestId = id(60); task.status = 'waiting_input'; run = { ...run, id: id(61), requestId: id(60), status: 'waiting_input', pending: { id: id(62), value: { kind: 'clarification', question: '合成追问的新问题' } } }; },
  setTaskStatus(status: string) { task.status = status; }, setClarification() { run = { ...run, status: 'waiting_input', pending: { id: id(34), value: { kind: 'clarification', question: '请补充合成目的地' } } }; }, resetApproval() { run = { ...run, status: 'waiting_approval', pending: { id: id(33), value: { kind: 'approval', toolCallId: 'fixture-tool', tool: 'update_library_file', args: { baseRevision: 1 }, description: '确认修改合成资料' } } }; } };
Object.assign(globalThis, { __mobileAcceptance: state });
const task = { id: id(40), conversationId: id(31), requestId: id(32), activeRequestId: undefined as string | undefined, input: { content: '整理合成旅行资料' }, status: 'waiting_approval', attempt: 1, progress: 0, result: null, error: null, cancelRequested: false, updatedAt: now };
const api: Api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null; calls.push({ path, body });
  let value: unknown;
  if (path === '/api/folders') value = [{ id: id(20), name: '合成目录', parentId: null }];
  else if (path === '/api/skills') value = [{ id: id(21), name: '合成提纲方法' }];
  else if (path.startsWith('/api/materials?')) { const query = new URL(path, 'http://fixture.invalid').searchParams; const rows = materials.filter(item => (!query.get('kind') || item.kind === query.get('kind')) && (!query.get('q') || item.title.includes(query.get('q')!))); const offset = Number(query.get('offset') ?? 0); value = { items: rows.slice(offset, offset + 6), nextOffset: offset + 6 < rows.length ? offset + 6 : null }; }
  else if (path.startsWith('/api/library/files/')) { value = { id: id(1), name: body?.name ?? '合成旅行资料.txt', revision: 2, mime: 'text/plain', text: '<script>不会执行</script>\n合成纯文本预览', extraction: 'ready' }; }
  else if (path.startsWith('/api/runs?')) value = { items: new URL(path, 'http://fixture.invalid').searchParams.get('requestId') === run.requestId ? [run] : [] };
  else if (path.endsWith('/resume')) { if (state.failResume) throw new ApiError('合成网络失败，请重试；输入仍保留', 503); run = { ...run, status: 'queued' }; value = run; }
  else if (path.startsWith('/api/runs/')) { if (path.endsWith('/cancel')) run = { ...run, status: 'cancelled', pending: null }; value = run; }
  else if (path === '/api/tasks' && init?.method === 'POST') { if (state.failBackgroundOnce) { state.failBackgroundOnce = false; throw new Error('合成受理连接中断'); } value = task; }
  else if (path.startsWith('/api/tasks?')) value = { items: [task], nextOffset: null };
  else if (path.endsWith('/retry')) { task.status = 'queued'; task.cancelRequested = false; value = task; }
  else if (path.endsWith('/cancel')) { task.cancelRequested = true; value = task; }
  else if (path === '/api/conversations') value = { items: conversation ? [conversation.conversation] : [], nextCursor: null };
  else if (conversation && path === `/api/conversations/${conversation.conversation.id}`) value = conversation;
  else if (conversation && path === `/api/conversations/${conversation.conversation.id}/messages` && init?.method === 'POST') {
    conversation.messages.push({ id: id(50), requestId: body.requestId, role: 'user', content: body.content, status: 'completed', error: null, proposal: null, createdAt: now }, { id: id(51), requestId: body.requestId, role: 'assistant', content: '合成新回答', status: 'completed', error: null, proposal: null, createdAt: now }); value = conversation;
  }
  else throw new ApiError(`合成载体未配置此路径：${path}`, 404);
  return structuredClone(value) as T;
};
function Fixture() {
  const [screen, setScreen] = useState('对话'); const [resources, setResources] = useState<TurnResources>({}); const [notice, setNotice] = useState(''); const [generation, setGeneration] = useState(0);
  return <View style={[ui.screen, { height: '100%' }]}><View style={ui.content}><Text style={ui.heading}>Mobile 组件验收（合成 API，无登录/模型）</Text><View style={ui.row}>{['对话', '资料库', '选择器', '审批', '任务'].map(label => <Action key={label} label={`验收${label}`} onPress={() => { setScreen(label); setGeneration(value => value + 1); }} />)}</View>{!!notice && <Text>{notice}</Text>}</View>
    {screen === '对话' && <ConversationScreen api={api} visible referenceNote={null} onClose={() => setNotice('已返回笔记')} onSaved={() => {}} onOpenNote={async () => {}} />}
    {screen === '资料库' && <MaterialsScreen api={api} baseURL="http://fixture.invalid" getCookie={() => ''} onClose={() => setScreen('对话')} onOpenNote={async id => setNotice(`已定位笔记 ${id}`)} />}
    {screen === '选择器' && <ResourcePicker api={api} value={resources} onChange={setResources} onClose={() => setNotice(JSON.stringify(resources))} />}
    {screen === '审批' && <RunControls key={generation} api={api} requestId={id(32)} active />}
    {screen === '任务' && <TaskScreen api={api} onClose={() => setScreen('对话')} onOpenConversation={id => setNotice(`已定位会话 ${id}`)} />}
  </View>;
}
registerRootComponent(Fixture);
