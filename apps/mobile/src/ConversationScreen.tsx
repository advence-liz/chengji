import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Keyboard, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type ScrollViewInstance } from 'react-native';
import { uuid } from 'expo';
import type { Conversation, ConversationArchivePage, ConversationDetail, ConversationMessage, ConversationPage, ConversationWorkingState } from '../../../packages/core/src/index.ts';
import { PersonalMemoriesScreen } from './PersonalMemoriesScreen.tsx';
import { mergeArchivedMessages, savePersonalMemory } from './memory-state.ts';
import type { Note } from './document.ts';
import { ResourcePicker } from './ResourcePicker.tsx';
import { TaskScreen } from './TaskScreen.tsx';
import { RunControls } from './RunControls.tsx';
import { backgroundTaskBody, turnResources, ApiError, mergeConversationPage, referenceLabel, retryableReply, retryContent, sendConversationTurn, type ConversationApi, type PendingTurn, type TurnResources } from './conversation-state.ts';

const colors = { paper: '#fbfcfd', ink: '#24394a', muted: '#647887', accent: '#126c65', line: '#d7e0e6', surface: '#f0f2f8', danger: '#a83a42', white: '#ffffff' };
const errorMessage = (error: unknown) => error instanceof Error ? error.message : '操作未完成，请重试';
function Action({ label, onPress, disabled = false, primary = false }: { label: string; onPress(): void; disabled?: boolean; primary?: boolean }) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={[styles.action, primary && styles.primary, disabled && styles.disabled]}><Text style={[styles.actionText, primary && styles.primaryText]}>{label}</Text></Pressable>;
}

type Props = { visible: boolean; api: ConversationApi; referenceNote: Note | null; onClose(): void; onSaved(note: Note): void; onOpenNote(id: string): Promise<void> };
export function ConversationScreen({ visible, api, referenceNote, onClose, onSaved, onOpenNote }: Props) {
  const [items, setItems] = useState<Conversation[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [history, setHistory] = useState(false);
  const [personalMemoriesOpen, setPersonalMemoriesOpen] = useState(false);
  const [resourcePickerOpen, setResourcePickerOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [resources, setResources] = useState<TurnResources>({});
  const resourceHistory = useRef(new Map<string, TurnResources>());
  const [backgroundPending, setBackgroundPending] = useState<{ id: string; turn: PendingTurn } | null>(null);
  const [confirmedSuggestions, setConfirmedSuggestions] = useState<Record<string, boolean>>({});
  const [materialsOpen, setMaterialsOpen] = useState(false);
  const [working, setWorking] = useState<ConversationWorkingState | null>(null);
  const [archive, setArchive] = useState<ConversationMessage[]>([]);
  const [archiveCursor, setArchiveCursor] = useState<string | null>(null);
  const [materialsBusy, setMaterialsBusy] = useState(false);
  const [materialsLoaded, setMaterialsLoaded] = useState(false);
  const [materialsError, setMaterialsError] = useState('');
  const [workingExpanded, setWorkingExpanded] = useState(false);
  const [expandedResults, setExpandedResults] = useState<Record<string, boolean>>({});
  const materialsEpoch = useRef(0);
  const materialRequests = useRef(0);
  const activeMaterial = useRef<{ id: string; token: number } | null>(null);
  const [historyBusy, setHistoryBusy] = useState(false);
  const historyLock = useRef(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [draftReference, setDraftReference] = useState<Note | null>(referenceNote);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [pending, setPending] = useState<PendingTurn | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const view = useRef<{ id: string | null; version: number }>({ id: null, version: 0 });
  const mounted = useRef(true);
  const previouslyVisible = useRef(false);
  const scroll = useRef<ScrollViewInstance>(null);
  const draftKey = selectedId ?? 'draft';
  const draft = drafts[draftKey] ?? '';
  const running = detail?.messages.some((item) => item.status === 'running') ?? false;
  const sendingBlocked = detail?.messages.some((item) => ['running', 'waiting_approval', 'waiting_input'].includes(item.status)) ?? false;
  const activeReply = detail?.messages.findLast(item => item.role === 'assistant');
  const runRefresh = useRef(0);
  const retry = detail ? retryableReply(detail) : undefined;

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; view.current.version++; materialsEpoch.current++; }; }, []);
  const clearMaterials = useCallback(() => {
    materialsEpoch.current++; activeMaterial.current = null;
    setMaterialsOpen(false); setWorking(null); setArchive([]); setArchiveCursor(null);
    setMaterialsBusy(false); setMaterialsLoaded(false); setMaterialsError(''); setWorkingExpanded(false); setExpandedResults({});
  }, []);
  const loadHistory = useCallback(async (next: string | null) => {
    if (historyLock.current) return;
    historyLock.current = true; setHistoryBusy(true);
    try {
      const page = await api<ConversationPage>(`/api/conversations${next ? `?cursor=${encodeURIComponent(next)}` : ''}`);
      if (mounted.current) { setItems((rows) => mergeConversationPage(rows, page.items)); setCursor(page.nextCursor); }
    } catch (error) { if (mounted.current) setError(errorMessage(error)); }
    finally { historyLock.current = false; if (mounted.current) setHistoryBusy(false); }
  }, [api]);
  const openConversation = useCallback(async (id: string) => {
    clearMaterials();
    const version = ++view.current.version;
    view.current.id = id;
    setSelectedId(id); setDetail(null); setLoading(true); setHistory(false); setError(''); setStatus('');
    try {
      const saved = await api<ConversationDetail>(`/api/conversations/${id}`);
      if (mounted.current && version === view.current.version) setDetail(saved);
    } catch (error) { if (mounted.current && version === view.current.version) setError(errorMessage(error)); }
    finally { if (mounted.current && version === view.current.version) setLoading(false); }
  }, [api, clearMaterials]);
  useEffect(() => {
    if (!visible) { clearMaterials(); return; }
    void loadHistory(null);
    if (view.current.id) void openConversation(view.current.id);
  }, [visible, loadHistory, openConversation, clearMaterials]);
  useEffect(() => {
    if (visible && !previouslyVisible.current && !selectedId && !draft && !pending) setDraftReference(referenceNote);
    previouslyVisible.current = visible;
  }, [visible, referenceNote, selectedId, draft, pending]);
  useEffect(() => {
    if (!visible || personalMemoriesOpen || resourcePickerOpen || tasksOpen || materialsOpen || !running || !selectedId || busy) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const version = view.current.version;
    const poll = async () => {
      try {
        const saved = await api<ConversationDetail>(`/api/conversations/${selectedId}`);
        if (active && version === view.current.version) { setDetail(saved); setItems((rows) => mergeConversationPage(rows, [saved.conversation])); setError(''); }
      } catch (error) { if (active && version === view.current.version) setError(errorMessage(error)); }
      if (active) timer = setTimeout(() => void poll(), 2000);
    };
    timer = setTimeout(() => void poll(), 2000);
    return () => { active = false; clearTimeout(timer); };
  }, [visible, personalMemoriesOpen, resourcePickerOpen, tasksOpen, materialsOpen, running, selectedId, busy, api]);
  useEffect(() => { if (visible && !history && !personalMemoriesOpen && !materialsOpen) scroll.current?.scrollToEnd({ animated: false }); }, [visible, history, personalMemoriesOpen, materialsOpen, detail, pending]);

  function newConversation() {
    clearMaterials();
    view.current = { id: null, version: view.current.version + 1 };
    setSelectedId(null); setDetail(null); setDraftReference(referenceNote); setResources({}); setHistory(false); setLoading(false); setError(''); setStatus('');
  }
  function accept(saved: ConversationDetail, turn: PendingTurn) {
    if (!mounted.current) return;
    setItems((rows) => mergeConversationPage(rows, [saved.conversation]));
    if (view.current.id === saved.conversation.id) { view.current.version++; setDetail(saved); setLoading(false); }
    const key = turn.creating ? 'draft' : turn.conversationId;
    setDrafts((rows) => rows[key]?.trim() === turn.content ? { ...rows, [key]: '' } : rows);
    setPending(null); setResources(current => ({ ...current, allowWorkspaceWrites: false })); setUncertain(false); setError('');
  }
  async function send(turn: PendingTurn, reconcileFirst = false) {
    if (lock.current) return;
    lock.current = true; view.current.version++;
    resourceHistory.current.set(turn.requestId, turnResources(turn));
    setResources(current => ({ ...current, allowWorkspaceWrites: false }));
    setBusy(true); setPending(turn); setUncertain(false); setError(''); setStatus('');
    if (turn.creating || reconcileFirst) {
      view.current.id = turn.conversationId; setSelectedId(turn.conversationId); setHistory(false); setDetail(null); setLoading(false);
    }
    try { accept(await sendConversationTurn(api, turn, reconcileFirst), turn); }
    catch (error) {
      if (error instanceof ApiError && [400, 401, 403, 404, 422].includes(error.status)) {
        if (mounted.current) {
          setPending(null); setUncertain(false); setError(errorMessage(error));
          if (turn.creating && view.current.id === turn.conversationId) { view.current = { id: null, version: view.current.version + 1 }; setSelectedId(null); setDetail(null); }
        }
        return;
      }
      try {
        const saved = await api<ConversationDetail>(`/api/conversations/${turn.conversationId}`);
        if (saved.messages.some((item) => item.requestId === turn.requestId)) accept(saved, turn);
        else throw error;
      } catch {
        if (mounted.current) { setUncertain(true); setError(`${errorMessage(error)}\n发送结果尚未确认，原消息已保留。请先确认结果，不要新建重复请求。`); }
      }
    } finally { lock.current = false; if (mounted.current) setBusy(false); }
  }
  async function refreshRunConversation(id: string) {
    const version = view.current.version; const epoch = ++runRefresh.current;
    try {
      const saved = await api<ConversationDetail>(`/api/conversations/${id}`);
      if (mounted.current && view.current.id === id && version === view.current.version && epoch === runRefresh.current) { setDetail(saved); setItems(rows => mergeConversationPage(rows, [saved.conversation])); }
    } catch (error) { if (mounted.current && view.current.id === id && version === view.current.version && epoch === runRefresh.current) setError(errorMessage(error)); }
  }
  function draftTurn(): PendingTurn {
    return { conversationId: selectedId ?? uuid.v4(), requestId: uuid.v4(), content: draft.trim(), noteId: detail ? detail.conversation.noteId : draftReference?.id ?? null, noteTitle: detail ? detail.conversation.noteTitle : draftReference?.title ?? null, creating: !selectedId, ...resources };
  }
  function submit() {
    if (!draft.trim() || draft.length > 8000 || pending || backgroundPending || sendingBlocked || (selectedId && !detail)) return;
    void send(draftTurn());
  }
  async function sendBackground(saved?: { id: string; turn: PendingTurn }) {
    if (lock.current || pending || sendingBlocked || (!saved && (!draft.trim() || draft.length > 8000 || backgroundPending || (selectedId && !detail)))) return;
    const task = saved ?? { id: uuid.v4(), turn: draftTurn() };
    lock.current = true; setBusy(true); setBackgroundPending(task); setError(''); setResources(current => ({ ...current, allowWorkspaceWrites: false }));
    resourceHistory.current.set(task.turn.requestId, turnResources(task.turn));
    try {
      await api('/api/tasks', { method: 'POST', body: JSON.stringify(backgroundTaskBody(task.id, task.turn)) });
      if (!mounted.current) return;
      setBackgroundPending(null); setDrafts(rows => rows[task.turn.creating ? 'draft' : task.turn.conversationId]?.trim() === task.turn.content ? { ...rows, [task.turn.creating ? 'draft' : task.turn.conversationId]: '' } : rows);
      setTasksOpen(true); setStatus('任务已受理，可在后台任务中查看结果；尚未代表执行成功。');
    } catch (error) {
      if (mounted.current) {
        const rejected = error instanceof ApiError && [400, 401, 403, 404, 422].includes(error.status);
        if (rejected) setBackgroundPending(null);
        setError(`${errorMessage(error)}\n${rejected ? '任务未受理；消息草稿仍保留，可修正后重新提交。' : '原任务编号和参数已保留；请确认结果，不要重复新建。'}`);
      }
    } finally { lock.current = false; if (mounted.current) setBusy(false); }
  }
  function retryLast() {
    if (!detail || !retry || pending || backgroundPending) return;
    const content = retryContent(detail, retry);
    if (content) void send({ conversationId: detail.conversation.id, requestId: retry.requestId, content, noteId: detail.conversation.noteId, noteTitle: detail.conversation.noteTitle, creating: false, retry: true, ...(resourceHistory.current.get(retry.requestId) ?? {}) });
  }
  async function saveAnswer(reply: ConversationMessage) {
    if (!detail || lock.current) return;
    const id = detail.conversation.id;
    lock.current = true; setBusy(true); setError(''); setStatus('');
    try {
      const saved = await api<Note>(`/api/conversations/${id}/messages/${reply.id}/note`, { method: 'POST' });
      if (!mounted.current) return;
      onSaved(saved);
      if (view.current.id === id) {
        view.current.version++;
        setDetail((current) => current?.conversation.id === id ? { ...current, messages: current.messages.map((item) => item.id === reply.id ? { ...item, savedNote: { id: saved.id, title: saved.title } } : item) } : current);
        setStatus('回答已另存为笔记，原笔记未改动。');
      }
    } catch (error) { if (mounted.current) setError(errorMessage(error)); }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  }
  async function openSaved(id: string) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError('');
    try { await onOpenNote(id); }
    catch (error) { if (mounted.current) setError(errorMessage(error)); }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  }
  async function loadMaterials(olderCursor?: string) {
    const id = view.current.id;
    if (!id || activeMaterial.current?.id === id) return;
    if (materialRequests.current >= 2) { setMaterialsError('已有资料正在读取，请稍后刷新。'); return; }
    const token = ++materialsEpoch.current;
    activeMaterial.current = { id, token }; materialRequests.current++;
    setMaterialsBusy(true); setMaterialsError('');
    const current = () => mounted.current && view.current.id === id && token === materialsEpoch.current;
    try {
      const state = olderCursor ? null : await api<ConversationWorkingState | null>(`/api/conversations/${id}/working-state`);
      if (!current()) return;
      const page = await api<ConversationArchivePage>(`/api/conversations/${id}/archive${olderCursor ? `?cursor=${encodeURIComponent(olderCursor)}` : ''}`);
      if (current()) {
        if (!olderCursor) setWorking(state);
        setArchive((rows) => olderCursor ? mergeArchivedMessages(rows, page.items) : page.items);
        setArchiveCursor(page.nextCursor); setMaterialsLoaded(true);
      }
    } catch (error) { if (current()) setMaterialsError(errorMessage(error)); }
    finally {
      materialRequests.current--;
      if (activeMaterial.current?.token === token) activeMaterial.current = null;
      if (current()) setMaterialsBusy(false);
    }
  }
  async function rememberSuggestion(item: ConversationMessage) {
    if (!item.memorySuggestion || item.memorySuggestion.action === 'delete' || lock.current || confirmedSuggestions[item.id]) return;
    const id = view.current.id;
    const token = ++view.current.version;
    lock.current = true; setBusy(true); setError(''); setStatus('');
    try {
      const saved = await savePersonalMemory(api, item.memorySuggestion, null);
      if (mounted.current) setConfirmedSuggestions((rows) => ({ ...rows, [item.id]: true }));
      if (mounted.current && view.current.id === id && token === view.current.version) setStatus(`已确认记住“${saved.key}”，可在个人记忆中查看、编辑或删除。`);
    } catch (error) { if (mounted.current && view.current.id === id && token === view.current.version) setError(errorMessage(error)); }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  }
  function suggestionCard(item: ConversationMessage) {
    if (item.role !== 'assistant' || item.status !== 'completed' || !item.memorySuggestion) return null;
    if (item.memorySuggestion.action === 'delete') return <View style={styles.proposal}><Text style={styles.sessionTitle}>建议忘记：{item.memorySuggestion.key}</Text><Text style={styles.caption}>请在个人记忆中核对当前条目后确认删除。不会删除原来的聊天和摘要。</Text><Action label="管理个人记忆" disabled={busy || !!pending} onPress={() => setPersonalMemoriesOpen(true)} /></View>;
    return <View style={styles.proposal}><Text style={styles.sessionTitle}>建议记住：{item.memorySuggestion.key}</Text><Text selectable style={styles.body}>{item.memorySuggestion.value}</Text><Text style={styles.caption}>{item.memorySuggestion.reason}</Text><Text style={styles.caption}>{confirmedSuggestions[item.id] ? '本次已确认保存。可前往个人记忆查看、编辑或删除。' : '不会自动保存。确认后才用于后续对话；已经保存的内容以个人记忆页为准。请勿保存密码或密钥。'}</Text><Action label={confirmedSuggestions[item.id] ? '本次已确认记住' : '确认记住'} disabled={busy || !!pending || !!confirmedSuggestions[item.id]} onPress={() => void rememberSuggestion(item)} /></View>;
  }
  const listed = selectedId ? items.find((item) => item.id === selectedId) : undefined;
  const context = detail ? referenceLabel(detail, null) : pending?.conversationId === selectedId ? (pending.noteId ? `参考笔记：${pending.noteTitle ?? '原笔记'}` : '未关联笔记') : selectedId ? (listed ? referenceLabel({ conversation: listed, messages: [] }, null) : '正在读取参考笔记…') : referenceLabel(null, draftReference);
  if (visible && resourcePickerOpen) return <ResourcePicker api={api} value={resources} onChange={setResources} onClose={() => setResourcePickerOpen(false)} />;
  if (visible && tasksOpen) return <TaskScreen api={api} onClose={() => setTasksOpen(false)} onOpenConversation={id => { setTasksOpen(false); void openConversation(id); }} />;
  return <View style={[styles.screen, !visible && styles.hidden]}>
    <PersonalMemoriesScreen visible={visible && personalMemoriesOpen} api={api} onClose={() => { Keyboard.dismiss(); setPersonalMemoriesOpen(false); }} />
    <View style={[styles.screen, personalMemoriesOpen && styles.hidden]}>
    <View style={styles.top}>
      <View style={styles.row}><Text style={styles.heading}>AI 助手</Text><Action label="个人记忆" onPress={() => { Keyboard.dismiss(); setPersonalMemoriesOpen(true); }} /><Action label="返回笔记" onPress={() => { Keyboard.dismiss(); onClose(); }} /></View>
      <View style={styles.row}><Action label="后台任务" disabled={busy} onPress={() => setTasksOpen(true)} /><Action label={history ? '返回对话' : '会话历史'} onPress={() => { Keyboard.dismiss(); setHistory(!history); setMaterialsOpen(false); if (!history) void loadHistory(null); }} />{selectedId && <Action label={materialsOpen ? '返回对话' : '会话资料'} disabled={!detail || loading} onPress={() => { Keyboard.dismiss(); setHistory(false); setMaterialsOpen(!materialsOpen); if (!materialsOpen && !materialsLoaded) void loadMaterials(); }} />}<Action label="新对话" onPress={newConversation} /></View>
    </View>
    {materialsOpen ? <ScrollView style={styles.messages} contentContainerStyle={styles.history} keyboardShouldPersistTaps="handled">
      <Text style={styles.section}>本次对话资料</Text><Text style={styles.caption}>这里保留本次工作的进展与完整业务档案，不会自动成为跨会话个人记忆。</Text>
      <Action label="刷新会话资料" disabled={materialsBusy} onPress={() => void loadMaterials()} />
      {materialsBusy && <ActivityIndicator accessibilityLabel="正在读取会话资料" color={colors.accent} />}
      {!!materialsError && <Text selectable accessibilityRole="alert" style={styles.error}>{materialsError}</Text>}
      {working && <View style={styles.message}><Action label={workingExpanded ? '收起本次进展' : '展开本次进展'} onPress={() => setWorkingExpanded(!workingExpanded)} />{workingExpanded && <>
        <Text style={styles.sessionTitle}>摘要</Text><Text selectable style={styles.body}>{working.summary || '暂无摘要'}</Text>
        <Text style={styles.sessionTitle}>查询条件</Text>{Object.entries(working.conditions).map(([key, value]) => <Text key={key} selectable style={styles.body}>{key}：{value}</Text>)}{!Object.keys(working.conditions).length && <Text style={styles.caption}>暂无查询条件</Text>}
        <Text style={styles.sessionTitle}>进展</Text><Text selectable style={styles.body}>{working.progress || '暂无记录的进展'}</Text>
      </>}</View>}
      {materialsLoaded && !working && <Text style={styles.caption}>本次对话暂无已整理的工作状态。</Text>}
      <Text style={styles.section}>完整业务档案</Text><Text style={styles.caption}>按时间顺序查看消息与已保存的业务查询结果；较早记录按需加载。</Text>
      {archiveCursor && <Action label="加载更早档案" disabled={materialsBusy} onPress={() => void loadMaterials(archiveCursor)} />}
      {materialsLoaded && !archive.length && <Text style={styles.caption}>本次对话还没有业务档案。</Text>}
      {archive.map((item) => <View key={item.id} style={[styles.message, item.role === 'user' && styles.userMessage]}>
        <Text style={styles.role}>{item.role === 'user' ? '你' : 'AI 助手'} {new Date(item.createdAt).toLocaleString()}</Text><Text selectable style={styles.body}>{item.content}</Text>
        {item.status === 'running' && <Text style={styles.caption}>这次回复仍在处理中。</Text>}{item.status === 'failed' && <Text selectable style={styles.error}>{item.error ?? '回复未完成'}</Text>}
        {!!item.businessResults?.length && <><Action label={expandedResults[item.id] ? '收起业务结果' : '展开业务结果'} onPress={() => setExpandedResults((rows) => ({ ...rows, [item.id]: !rows[item.id] }))} />{expandedResults[item.id] && item.businessResults.map((result, index) => <View key={index} style={styles.proposal}><Text selectable style={styles.sessionTitle}>{result.tool}</Text><Text style={styles.caption}>查询条件</Text><Text selectable style={styles.body}>{JSON.stringify(result.query, null, 2)}</Text><Text style={styles.caption}>返回数据</Text><Text selectable style={styles.body}>{JSON.stringify(result.data, null, 2)}</Text></View>)}</>}
        {suggestionCard(item)}
      </View>)}
    </ScrollView> : history ? <ScrollView contentContainerStyle={styles.history} keyboardShouldPersistTaps="handled">
      <Text style={styles.section}>会话历史</Text><Text style={styles.caption}>只有发送消息后才会保存会话。打开记录可以继续聊。</Text>
      <Action label="刷新会话历史" disabled={historyBusy} onPress={() => void loadHistory(null)} />
      {!items.length && !historyBusy && <Text style={styles.empty}>还没有会话。从新对话开始，说说你想做什么。</Text>}
      {items.map((item) => <Pressable key={item.id} accessibilityRole="button" onPress={() => void openConversation(item.id)} style={styles.historyRow}>
        <Text numberOfLines={2} style={styles.sessionTitle}>{item.title}</Text><Text style={styles.caption}>{item.noteId ? `参考：${item.noteTitle ?? '原笔记'}` : '独立对话'} {new Date(item.updatedAt).toLocaleString()}</Text>
      </Pressable>)}
      {historyBusy && <ActivityIndicator accessibilityLabel="正在读取会话历史" color={colors.accent} />}
      {cursor && <Action label="加载更早历史" disabled={historyBusy} onPress={() => void loadHistory(cursor)} />}
    </ScrollView> : <>
      <View style={styles.reference}><Text style={styles.referenceText}>{context}</Text>
        {!selectedId && draftReference && <Action label="不参考笔记" onPress={() => setDraftReference(null)} />}
        <Text style={styles.caption}>参考笔记在首次发送后固定；历史对话不会跟随当前笔记切换。</Text>
      </View>
      <ScrollView ref={scroll} style={styles.messages} contentContainerStyle={styles.messageContent} keyboardShouldPersistTaps="handled">
        {loading && <ActivityIndicator accessibilityLabel="正在读取对话" color={colors.accent} />}
        {!selectedId && <View style={styles.intro}><Text style={styles.section}>从一个想法开始</Text><Text style={styles.body}>{draftReference ? '基于这篇笔记整理行程、提炼会议要点，或继续追问。' : '聊一段旅行安排，或把零散的会议想法理清楚。不必先建笔记。'}</Text><Text style={styles.caption}>对话会保存在你的云服务中。回答另存为笔记时，不会覆盖原内容。</Text></View>}
        {detail?.messages.map((item) => <View key={item.id} style={[styles.message, item.role === 'user' && styles.userMessage]}>
          <Text style={styles.role}>{item.role === 'user' ? '你' : 'AI 助手'}</Text>
          {!!item.content && <Text selectable style={styles.body}>{item.content}</Text>}
          {item.status === 'running' && <View style={styles.row}><ActivityIndicator color={colors.accent} /><Text style={styles.caption}>正在回复，离开页面后可从历史查看结果。</Text></View>}
          {item.status === 'failed' && <Text selectable style={styles.error}>{item.error ?? '回复未完成，消息已保存。'}</Text>}
          {item.proposal && <View style={styles.proposal}><Text style={styles.sessionTitle}>{item.proposal.title}</Text><Text selectable style={styles.body}>{item.proposal.summary}</Text><Text style={styles.caption}>编辑建议：{item.proposal.status === 'accepted' ? '已应用' : item.proposal.status === 'rejected' ? '已拒绝' : item.proposal.expiresAt && Date.parse(item.proposal.expiresAt) <= Date.now() ? '已过期' : '待确认'}。请在 Web 或桌面端查看完整预览并确认；这里不会直接修改原笔记。</Text></View>}
          {item.role === 'assistant' && item.status === 'completed' && !!item.content.trim() && <Action label={item.savedNote ? '打开已存笔记' : '回答另存为笔记'} disabled={busy || !!pending} onPress={() => item.savedNote ? void openSaved(item.savedNote.id) : void saveAnswer(item)} />}
          {suggestionCard(item)}
          {item.id === activeReply?.id && <RunControls api={api} requestId={item.requestId} active={visible && !history && !materialsOpen && !personalMemoriesOpen && !tasksOpen && !resourcePickerOpen} onChanged={() => void refreshRunConversation(detail.conversation.id)} />}
          {item.id === retry?.id && <Action label="重试这次回复" disabled={busy || !!pending} onPress={retryLast} />}
        </View>)}
        {pending?.conversationId === selectedId && <View style={styles.message}><Text style={styles.role}>正在确认的消息</Text><Text selectable style={styles.body}>{pending.content}</Text><Text style={styles.caption}>{uncertain ? '消息已在当前页面保留，等待确认云端结果。' : '正在发送并等待回复…'}</Text></View>}
        {!!selectedId && !detail && !loading && !pending && <Action label="重新读取对话" onPress={() => void openConversation(selectedId)} />}
      </ScrollView>
    </>}
    {!!backgroundPending && <View style={styles.recovery}><Text style={styles.caption}>后台受理结果待确认，原消息和本轮授权参数保持不变。</Text><Action label="确认后台任务受理结果" disabled={busy} onPress={() => void sendBackground(backgroundPending)} /></View>}
    {!!pending && uncertain && <View style={styles.recovery}><Text style={styles.caption}>有一条消息的结果尚未确认。确认前不会发送新请求。</Text><Action label="确认发送结果" disabled={busy} onPress={() => void send(pending, true)} /></View>}
    {!!error && <Text selectable accessibilityRole="alert" style={[styles.error, styles.feedback]}>{error}</Text>}
    {!!status && <Text accessibilityLiveRegion="polite" style={[styles.success, styles.feedback]}>{status}</Text>}
    {!history && !materialsOpen && <View style={styles.composer}>
      <View style={styles.row}><Action label="选择本轮资料与 Skill" disabled={busy || !!pending || !!backgroundPending} onPress={() => setResourcePickerOpen(true)} /><Text style={styles.caption}>{resources.allowWorkspaceWrites ? '本轮云端写入已授权' : '本轮云端写入关闭'}</Text><Action label="后台执行" disabled={busy || !!pending || !!backgroundPending || sendingBlocked || loading || !draft.trim() || draft.length > 8000 || (!!selectedId && !detail)} onPress={() => void sendBackground()} /></View>
      <TextInput accessibilityLabel="给 AI 助手的消息" multiline textAlignVertical="top" placeholder="说说你想整理什么…" value={draft} editable={!busy && !pending && !loading && (!selectedId || !!detail)} onChangeText={(value) => setDrafts((rows) => ({ ...rows, [draftKey]: value }))} style={styles.input} />
      <View style={styles.row}><Text style={styles.caption}>{draft.length > 8000 ? '消息请缩短到 8000 字以内' : running || busy ? '正在处理，请稍候' : sendingBlocked ? '请先完成当前审批或补充信息' : '发送后自动保存会话'}</Text><Action label="发送消息" primary disabled={busy || !!pending || !!backgroundPending || sendingBlocked || loading || !draft.trim() || draft.length > 8000 || (!!selectedId && !detail)} onPress={submit} /></View>
      {!!selectedId && <Action label="刷新当前对话" disabled={busy || loading || !!pending} onPress={() => void openConversation(selectedId)} />}
    </View>}
    </View>
  </View>;
}

const styles = StyleSheet.create({
  hidden: { display: 'none' },
  screen: { flex: 1, backgroundColor: colors.paper }, top: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 10, gap: 8, borderBottomColor: colors.line, borderBottomWidth: 1 }, row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }, heading: { fontSize: 24, color: colors.accent, fontWeight: '700' }, section: { fontSize: 22, lineHeight: 30, color: colors.ink, fontWeight: '600' },
  action: { minHeight: 44, justifyContent: 'center', alignItems: 'center', borderRadius: 8, paddingVertical: 10, paddingHorizontal: 14, backgroundColor: colors.surface }, actionText: { fontSize: 14, fontWeight: '600', color: colors.ink }, primary: { backgroundColor: colors.accent }, primaryText: { color: colors.white }, disabled: { opacity: 0.45 },
  reference: { paddingHorizontal: 16, paddingVertical: 10, borderBottomColor: colors.line, borderBottomWidth: 1, gap: 6 }, referenceText: { color: colors.accent, fontSize: 14, fontWeight: '600' }, caption: { color: colors.muted, fontSize: 12, lineHeight: 19, flexShrink: 1 },
  messages: { flex: 1 }, messageContent: { padding: 16, gap: 18, paddingBottom: 28 }, intro: { paddingVertical: 24, gap: 16 }, body: { fontSize: 16, lineHeight: 26, color: colors.ink }, message: { gap: 10, paddingVertical: 10 }, userMessage: { backgroundColor: colors.surface, padding: 14, borderRadius: 12, marginLeft: 20 }, role: { fontSize: 13, color: colors.muted, fontWeight: '600' }, proposal: { gap: 8, paddingLeft: 12, borderLeftWidth: 3, borderLeftColor: colors.accent },
  history: { padding: 16, gap: 14, paddingBottom: 40 }, historyRow: { paddingVertical: 16, borderBottomColor: colors.line, borderBottomWidth: 1, gap: 8 }, sessionTitle: { fontSize: 16, fontWeight: '600', lineHeight: 24, color: colors.ink }, empty: { paddingVertical: 30, color: colors.muted, lineHeight: 26 },
  composer: { padding: 12, gap: 8, borderTopColor: colors.line, borderTopWidth: 1, backgroundColor: colors.white }, input: { minHeight: 56, maxHeight: 120, padding: 12, fontSize: 16, lineHeight: 24, color: colors.ink, backgroundColor: colors.paper, borderColor: colors.line, borderWidth: 1, borderRadius: 8 }, feedback: { paddingHorizontal: 16, paddingVertical: 8, fontSize: 13, lineHeight: 20 }, error: { color: colors.danger, lineHeight: 23 }, success: { color: colors.accent }, recovery: { padding: 12, gap: 8, backgroundColor: colors.surface },
});
