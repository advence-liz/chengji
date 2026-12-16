import { backgroundTaskRequest, conversationRequest, conversationView, recordedTurn, type PendingTurn } from './conversation-send';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUp, AudioLines, Brain, Check, ChevronRight, Clock3, FilePlus2, History, Loader2, MessageSquare, PanelRightClose, Pencil, Plus, RefreshCw, Settings2, Sparkles, Square, Trash2, X } from 'lucide-react';
import type { Conversation, ConversationDetail, ConversationMessage, ConversationPage, Note, Proposal } from '../../../packages/core/src/index';
import { ApiError, errorMessage, request } from './api';
import { documentToText } from '../../../packages/core/src/index';
import { diffLines } from './document-diff';
import { ConversationInsights, MemoryRecallCard, MemorySuggestionCard, PersonalMemories } from './personal-memories';
import { PersonalSkills, TurnResources, WorkspaceReceipts, WorkspaceResults, type ContextNote } from './personal-skills';
import { BackgroundTasks, taskStatusLabel } from './background-tasks';
import { AgentApprovals } from './agent-approvals';
import { RuntimeManagement } from './runtime-management';
import { ConversationWorkerCards } from './worker-cards';
import { emptyAgentStream, reduceAgentStream, streamConversation, subscribeAgentStream, type AgentStreamView } from './agent-stream';
import type { AgentStreamEnvelope } from '../../../packages/core/src/agent-stream';
import { AgentStreamReply } from './stream-reply';
import { SafeMarkdown } from './markdown';
import { ScheduleVerificationCard } from './schedule-verification';
import type { BackgroundTask } from '../../../packages/core/src/tasks';
import { prepareTranscriptionAudio } from './transcription-audio';

type Context = { id: string; title: string } | null;
type Props = {
  active: Note | null;
  blocked: boolean;
  onClose(): void;
  beforeSend(noteId: string | null): Promise<void>;
  onNoteChange(noteId: string): Promise<void>;
  onOpenNote(id: string): Promise<void>;
  onSaveReply(conversationId: string, messageId: string): Promise<void>;
  onAccept(proposal: Proposal): Promise<void>;
  historySlot: HTMLElement | null;
  onShowHistory(): void;
  onOpenAssistant(): void;
  onCloseSidebar(): void;
};
const time = (value: string) => new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
function selectedConversation() {
  const match = /^#conversation=([a-f0-9-]{36})$/i.exec(window.location.hash);
  return match?.[1] ?? null;
}
function remember(id: string | null) {
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${id ? `#conversation=${id}` : ''}`);
}

export function Assistant({ active, blocked, onClose, beforeSend, onNoteChange, onOpenNote, onSaveReply, onAccept, historySlot, onShowHistory, onOpenAssistant, onCloseSidebar }: Props) {
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [management, setManagement] = useState<{ conversation: Conversation; mode: 'rename' | 'delete'; title: string } | null>(null);
  const managing = useRef(false);
  const [extraView, setExtraView] = useState<'memory' | 'state' | 'archive' | 'skills' | 'tasks' | 'runtime' | null>(null);
  const [backgroundMode, setBackgroundMode] = useState(false);
  const [streamMode, setStreamMode] = useState(true);
  const [streamViews, setStreamViews] = useState<Record<string, AgentStreamView>>({});
  const streams = useRef(new Map<string, AgentStreamView>());
  const streamReaders = useRef(new Map<string, AbortController>());
  const receiveStream = useCallback((id:string,version:number,event:AgentStreamEnvelope) => {
    if(current.current!==id || selection.current!==version)return;
    const view=reduceAgentStream(streams.current.get(event.requestId)??emptyAgentStream(event.requestId),event);
    streams.current.set(event.requestId,view);
    while(streams.current.size>8)streams.current.delete(streams.current.keys().next().value!);
    setStreamViews(Object.fromEntries(streams.current));
  },[]);
  const streamNotice = useCallback((id:string,version:number,requestId:string) => {
    if(current.current!==id || selection.current!==version)return;
    streams.current.set(requestId,{...(streams.current.get(requestId)??emptyAgentStream(requestId)),notice:'STREAM_UNAVAILABLE'});
    while(streams.current.size>8)streams.current.delete(streams.current.keys().next().value!);
    setStreamViews(Object.fromEntries(streams.current));
  },[]);
  const stopReaders = useCallback(() => {
    for(const reader of streamReaders.current.values())reader.abort();
    streamReaders.current.clear();
  },[]);
  const [backgroundNotice, setBackgroundNotice] = useState('');
  const pendingBackground = useRef<{ id: string; conversationId: string; turn: PendingTurn } | null>(null);
  const [contextNotes, setContextNotes] = useState<ContextNote[]>([]);
  const [skillId, setSkillId] = useState<string | null>(null);
  const [skillPackageId, setSkillPackageId] = useState<string | null>(null);
  const [autoSkill, setAutoSkill] = useState(false);
  const [materialScope, setMaterialScope] = useState<'library' | 'selected'>('library');
  const [allowWorkspaceWrites, setAllowWorkspaceWrites] = useState(false);
  const [skillRefresh, setSkillRefresh] = useState(0);
  const sentTurns = useRef(new Map<string, PendingTurn>());
  const [loading, setLoading] = useState(true);
  const [actionBusy, setActionBusy] = useState(false);
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState('');
  const [input, setInput] = useState('');
  const [voiceRecording, setVoiceRecording] = useState(false);
  const [voiceTranscribing, setVoiceTranscribing] = useState(false);
  const [voiceSeconds, setVoiceSeconds] = useState(0);
  const voiceRecorder = useRef<MediaRecorder | null>(null);
  const voiceStream = useRef<MediaStream | null>(null);
  const voiceTextarea = useRef<HTMLTextAreaElement>(null);
  const voiceTarget = useRef<{ id: string | null; version: number; value: string; start: number; end: number } | null>(null);
  const voiceDisposed = useRef(false);
  const [newContext, setNewContext] = useState<Context | undefined>();
  const current = useRef<string | null>(null);
  const drafts = useRef(new Map<string, string>());
  const pending = useRef(new Map<string, PendingTurn>());
  const selection = useRef(0);
  const submitting = useRef(false);
  const notifiedChanges = useRef(new Set<string>());
  const notifyNoteChange = useRef(onNoteChange);
  notifyNoteChange.current = onNoteChange;
  const end = useRef<HTMLDivElement>(null);
  const fullTranscript = useRef(false);
  const wantsFullTranscript = useRef(false);
  const latestRead = useRef(0);
  const activeSends = useRef(new Map<string, symbol>());
  const messageLog = useRef<HTMLDivElement>(null);
  const revealEarlier = useRef(false);
  const unavailable = Boolean(current.current && !detail);
  const context = detail ? (detail.conversation.noteId ? { id: detail.conversation.noteId, title: detail.conversation.noteTitle ?? '参考笔记' } : null) : unavailable ? null : newContext === undefined ? active : newContext;
  const running = detail?.messages.some((message) => message.status === 'running') ?? false;
  const waiting = detail?.messages.some(message => message.status === 'waiting_approval' || message.status === 'waiting_input') ?? false;
  const approvalMessage = detail?.messages.findLast(message => message.role === 'assistant' && ['running', 'waiting_approval', 'waiting_input'].includes(message.status)) ?? detail?.messages.findLast(message => message.role === 'assistant');
  const last = detail?.messages.at(-1);

  const loadHistory = useCallback(async (next?: string) => {
    const page = await request<ConversationPage>(`/api/conversations${next ? `?cursor=${encodeURIComponent(next)}` : ''}`);
    setConversations((previous) => next ? [...previous, ...page.items.filter((item) => !previous.some((other) => other.id === item.id))] : page.items);
    setCursor(page.nextCursor);
    return page;
  }, []);
  const refresh = useCallback(async (id: string, full = wantsFullTranscript.current) => {
    if (current.current === id) wantsFullTranscript.current = full;
    const version = selection.current;
    const read = ++latestRead.current;
    const value = await request<ConversationDetail>(conversationView(`/api/conversations/${id}`, full));
    if (current.current === id && version === selection.current && read === latestRead.current) {
      if (full && !fullTranscript.current) revealEarlier.current = true;
      fullTranscript.current = full;
      setDetail(value);
    }
    return value;
  }, []);
  const onRunChanged = useCallback(() => {
    const id = current.current;
    if (!id) return;
    void refresh(id).then(() => loadHistory()).catch(reason => { if (current.current === id) setError(reason instanceof ApiError ? reason.message : errorMessage(reason)); });
  }, [refresh, loadHistory]);
  const open = useCallback(async (id: string, preservePanel = false) => {
    stopReaders();
    const version = ++selection.current;
    fullTranscript.current = false;
    wantsFullTranscript.current = false;
    current.current = id; remember(id); if (!preservePanel) setExtraView(null); setLoading(true); setPosting(false); setError('');
    setContextNotes([]); setSkillId(null); setSkillPackageId(null); setAutoSkill(false); setMaterialScope('library'); setAllowWorkspaceWrites(false); setBackgroundMode(false); setBackgroundNotice(''); setManagement(null);
    setInput(drafts.current.get(id) ?? ''); setDetail(null);
    try {
      await refresh(id, false);
    } catch (reason) {
      if (version === selection.current) {
        setError(errorMessage(reason));
      }
    } finally { if (version === selection.current) setLoading(false); }
  }, [refresh,stopReaders]);
  useEffect(() => {
    let mounted = true;
    const restoredId = selectedConversation();
    if (restoredId) void open(restoredId, true);
    void loadHistory().then((page) => {
      if (!mounted || restoredId || current.current) return;
      if (page.items[0]) return open(page.items[0].id, true);
      setLoading(false);
    }).catch((reason: unknown) => { if (mounted) { setError(errorMessage(reason)); if (!restoredId) setLoading(false); } });
    return () => { mounted = false; stopReaders(); ++selection.current; current.current = null; };
  }, [loadHistory, open,stopReaders]);
  useEffect(() => {
    const id = detail?.conversation.id;
    if (!id || !running) return;
    let disposed = false;
    let fetching = false;
    const poll = async () => {
      if (disposed || fetching) return;
      fetching = true;
      try {
        const full = fullTranscript.current;
        const value = await request<ConversationDetail>(conversationView(`/api/conversations/${id}`, full));
        if (!disposed && current.current === id && full === fullTranscript.current) {
          setDetail(value);
          if (!value.messages.some((message) => message.status === 'running')) void loadHistory().catch(() => undefined);
        }
      } catch { /* Keep the recorded turn visible while the connection recovers. */ }
      finally { fetching = false; }
    };
    const timer = setInterval(() => void poll(), 1500);
    return () => { disposed = true; clearInterval(timer); };
  }, [detail?.conversation.id, running, loadHistory]);
  const streamRequest=detail?.messages.findLast(message=>message.role==='assistant')?.requestId;
  const streamStatus=detail?.messages.findLast(message=>message.role==='assistant')?.status;
  useEffect(() => {
    const id=detail?.conversation.id;
    if(!streamMode || !id || !streamRequest || posting || activeSends.current.has(id) || !['running','waiting_approval','waiting_input'].includes(streamStatus??''))return;
    const version=selection.current,reader=new AbortController();
    streamReaders.current.set(id,reader);
    void subscribeAgentStream(`/api/conversations/${id}/requests/${streamRequest}/stream`,{
      requestId:streamRequest,signal:reader.signal,after:streams.current.get(streamRequest)?.cursor??0,
      onEvent:event=>receiveStream(id,version,event),onNotice:()=>streamNotice(id,version,streamRequest),
    }).then(()=>{if(!reader.signal.aborted && current.current===id && selection.current===version)void refresh(id).catch(()=>undefined);}).catch(()=>{ /* Disconnecting a reader does not cancel the turn. Polling remains available. */ });
    return ()=>{reader.abort();if(streamReaders.current.get(id)===reader)streamReaders.current.delete(id);};
  },[detail?.conversation.id,streamRequest,streamStatus,streamMode,posting,receiveStream,streamNotice,refresh]);
  useEffect(() => { if(!streamMode)stopReaders(); },[streamMode,stopReaders]);
  useEffect(() => {
    if (revealEarlier.current) { revealEarlier.current = false; messageLog.current?.scrollTo(0, 0); }
    else end.current?.scrollIntoView({ block: 'nearest' });
  }, [detail?.conversation.id, detail?.messages.length]);
  const notifyChanges = useCallback((value: ConversationDetail) => {
    const changes = new Map<string, string[]>();
    for (const message of value.messages) {
      const change = message.noteChange;
      if (message.status !== 'completed' || !change) continue;
      const key = `${message.id}:${change.revision}:${change.undoneBy ?? ''}`;
      if (notifiedChanges.current.has(key)) continue;
      notifiedChanges.current.add(key);
      changes.set(change.noteId, [...(changes.get(change.noteId) ?? []), key]);
    }
    for (const [id, keys] of changes) void notifyNoteChange.current(id).catch((reason: unknown) => {
      for (const key of keys) notifiedChanges.current.delete(key);
      if (current.current === value.conversation.id) setError(`笔记结果已保存，但编辑器尚未同步。${errorMessage(reason)}`);
    });
  }, []);
  useEffect(() => { if (detail) notifyChanges(detail); }, [detail, notifyChanges]);

  useEffect(() => {
    if (!voiceRecording) return;
    const timer = setInterval(() => setVoiceSeconds((seconds) => seconds + 1), 1000);
    const limit = setTimeout(() => {
      if (voiceRecorder.current?.state === 'recording') {
        setError('语音输入已达到 30 分钟上限，已结束并尝试转写。');
        voiceRecorder.current.stop();
      }
    }, 30 * 60 * 1000);
    return () => { clearInterval(timer); clearTimeout(limit); };
  }, [voiceRecording]);
  useEffect(() => () => {
    voiceDisposed.current = true;
    const recorder = voiceRecorder.current;
    if (recorder) {
      recorder.onstop = null;
      recorder.onerror = null;
      if (recorder.state === 'recording') recorder.stop();
    }
    voiceStream.current?.getTracks().forEach((track) => track.stop());
    voiceStream.current = null;
    voiceRecorder.current = null;
  }, []);
  async function transcribeChatVoice(file: File) {
    const target = voiceTarget.current;
    setVoiceTranscribing(true);
    try {
      const prepared = await prepareTranscriptionAudio(file);
      const form = new FormData(); form.append('file', prepared);
      const transcription = await request<{ text: string; model: string }>('/api/transcription', { method: 'POST', body: form });
      const text = transcription.text.trim();
      if (!text) { setError('未识别到语音内容，未写入输入框。'); return; }
      if (voiceDisposed.current) return;
      const id = current.current;
      if (!target || selection.current !== target.version || id !== target.id) {
        setError('对话已切换，语音输入结果未写入输入框。');
        return;
      }
      const currentValue = drafts.current.get(id ?? 'new') ?? '';
      let start = currentValue.length; let end = currentValue.length;
      if (target.value === currentValue) {
        start = Math.min(target.start, currentValue.length);
        end = Math.min(target.end, currentValue.length);
      }
      changeInput(`${currentValue.slice(0, start)}${text}${currentValue.slice(end)}`);
      requestAnimationFrame(() => {
        const textarea = voiceTextarea.current;
        if (!textarea) return;
        textarea.focus();
        const position = start + text.length;
        textarea.setSelectionRange(position, position);
      });
    } catch (reason) {
      setError(`语音输入失败：${errorMessage(reason)}`);
    } finally {
      setVoiceTranscribing(false);
    }
  }
  async function toggleVoiceInput() {
    if (voiceTranscribing) return;
    if (voiceRecording) { voiceRecorder.current?.stop(); return; }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError('当前环境不支持麦克风录制，仍可输入文字。');
      return;
    }
    const id = current.current;
    const version = selection.current;
    const value = drafts.current.get(id ?? 'new') ?? '';
    const textarea = voiceTextarea.current;
    const start = textarea ? textarea.selectionStart : value.length;
    const end = textarea ? textarea.selectionEnd : value.length;
    try {
      setError('');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (voiceDisposed.current) { stream.getTracks().forEach((track) => track.stop()); return; }
      voiceStream.current = stream;
      const mime = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find((candidate) => MediaRecorder.isTypeSupported(candidate));
      const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      const chunks: BlobPart[] = [];
      recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
      recorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        voiceStream.current = null; voiceRecorder.current = null;
        setVoiceRecording(false);
        if (voiceDisposed.current) return;
        const type = recorder.mimeType.split(';')[0] || 'audio/webm';
        const extension = type === 'audio/mp4' ? 'm4a' : type === 'audio/ogg' ? 'ogg' : 'webm';
        if (!chunks.length) { setError('没有采集到语音内容，未写入输入框。'); return; }
        void transcribeChatVoice(new File(chunks, `语音输入-${new Date().toISOString().replaceAll(':', '-')}.${extension}`, { type }));
      };
      recorder.onerror = () => {
        setError('语音输入被中断，未写入输入框。');
        if (recorder.state !== 'inactive') recorder.stop();
      };
      voiceTarget.current = { id, version, value, start, end };
      voiceRecorder.current = recorder;
      setVoiceSeconds(0); setVoiceRecording(true); recorder.start(1000);
    } catch (reason) {
      voiceStream.current?.getTracks().forEach((track) => track.stop());
      voiceStream.current = null;
      setError(reason instanceof DOMException && reason.name === 'NotAllowedError' ? '未取得麦克风权限，仍可输入文字。' : `无法开始语音输入：${errorMessage(reason)}`);
    }
  }
  function changeInput(value: string) {
    if (!detail && newContext === undefined && !blocked && !loading) setNewContext(active);
    drafts.current.set(current.current ?? 'new', value); setInput(value);
  }
  function newConversation(withoutNote = false) {
    stopReaders();
    ++selection.current; current.current = null; fullTranscript.current = false; wantsFullTranscript.current = false; remember(null);
    setDetail(null); setNewContext(withoutNote ? null : active); setInput(drafts.current.get('new') ?? ''); setExtraView(null); setError(''); setLoading(false); setPosting(false);
    setContextNotes([]); setSkillId(null); setSkillPackageId(null); setAutoSkill(false); setMaterialScope('library'); setAllowWorkspaceWrites(false); setBackgroundMode(false); setBackgroundNotice(''); setManagement(null);
  }
  async function transmit(id: string, payload: PendingTurn, retry = false) {
    const full = fullTranscript.current;
    const version = selection.current;
    const send = Symbol();
    const reader=new AbortController();
    // A submitted POST owns acceptance and final reconciliation, not the visible selection.
    // Navigation stops GET subscriptions, but must not abort an as-yet unaccepted send.
    streamReaders.current.get(id)?.abort();
    if(retry){
      const old=streams.current.get(payload.requestId);
      streams.current.set(payload.requestId,{...emptyAgentStream(payload.requestId),cursor:old?.cursor??0,generation:(old?.generation??0)+1});
      setStreamViews(Object.fromEntries(streams.current));
    }
    activeSends.current.set(id, send);
    if (current.current === id) { setPosting(true); setError(''); }
    try {
      const [path,init]=conversationRequest(id,payload,retry,full);
      const streamed=streamMode?await streamConversation(path,init,{
        requestId:payload.requestId,signal:reader.signal,after:streams.current.get(payload.requestId)?.cursor??0,reconnectPath:`/api/conversations/${id}/requests/${payload.requestId}/stream`,
        onEvent:event=>receiveStream(id,version,event),onNotice:()=>streamNotice(id,version,payload.requestId),
      }):await request<ConversationDetail>(path,init);
      const value=streamed??await refresh(id,full);
      if(streamed===null&&!recordedTurn(value,payload))throw new Error('请求受理尚未确认');
      if (current.current === id && selection.current === version) setAllowWorkspaceWrites(false);
      if (pending.current.get(id) === payload) pending.current.delete(id);
      notifyChanges(value);
      if (current.current === id && activeSends.current.get(id) === send) {
        if (selection.current === version && full === wantsFullTranscript.current) { ++latestRead.current; setDetail(value); }
        else void refresh(id).catch(() => undefined);
      }
      void loadHistory().catch(() => undefined);
    } catch (reason) {
      if (current.current !== id || selection.current !== version) return;
      try {
        const recorded = await refresh(id);
        if ((retry || pending.current.get(id) === payload) && recordedTurn(recorded, payload, retry)) {
          if (!retry) pending.current.delete(id);
          if (current.current === id) { setError(''); setAllowWorkspaceWrites(false); }
          void loadHistory().catch(() => undefined);
          return;
        }
      } catch { /* An unacknowledged first send keeps its idempotency key for retry. */ }
      if (current.current === id) setError(`${reason instanceof ApiError ? reason.message : errorMessage(reason)} 对话结果以服务端记录为准，可刷新检查或重试发送。`);
    } finally {
      reader.abort();
      if (activeSends.current.get(id) === send) {
        activeSends.current.delete(id);
        if (current.current === id && selection.current === version) setPosting(false);
      }
    }
  }
  async function queueBackground(job: { id: string; conversationId: string; turn: PendingTurn }) {
    const selectedId = current.current;
    const version = selection.current;
    setPosting(true); setError(''); pendingBackground.current = job;
    try {
      const task = await request<BackgroundTask>(...backgroundTaskRequest(job.id, job.conversationId, job.turn));
      if (pendingBackground.current === job) pendingBackground.current = null;
      if (current.current === selectedId && selection.current === version) {
        setInput(''); drafts.current.delete(job.turn.create ? 'new' : job.conversationId);
        setAllowWorkspaceWrites(false); setBackgroundNotice(`后台任务已受理：${taskStatusLabel(task)}。`); setExtraView('tasks');
      }
    } catch (reason) {
      if (current.current === selectedId && selection.current === version) setError(`${reason instanceof ApiError ? reason.message : errorMessage(reason)} 后台任务受理结果尚未确认，可查看后台任务，或使用同一请求重试受理。`);
    } finally { if (current.current === selectedId && selection.current === version) setPosting(false); }
  }
  async function send(event: FormEvent) {
    event.preventDefault();
    if (!input.trim() || (materialScope === 'selected' && contextNotes.length === 0) || waiting || posting || (running && !backgroundMode) || loading || blocked || actionBusy || submitting.current || unavailable) return;
    submitting.current = true;
    setActionBusy(true); setError('');
    try {
      const noteId = context?.id ?? null;
      await beforeSend(noteId);
      const id = detail?.conversation.id ?? crypto.randomUUID();
      const content = input.trim();
      const payload: PendingTurn = { requestId: crypto.randomUUID(), content, noteId, create: !detail, contextNoteIds: contextNotes.filter(source => !source.kind || source.kind === 'note').map(source => source.id), contextFileIds: contextNotes.filter(source => source.kind === 'file').map(source => source.id), contextFolderIds: contextNotes.filter(source => source.kind === 'folder').map(source => source.id), contextAssetIds: contextNotes.filter(source => source.kind === 'asset').map(source => source.id), skillId, skillPackageId, autoSkill, materialScope, allowWorkspaceWrites };
      sentTurns.current.set(payload.requestId, payload);
      if (backgroundMode) { await queueBackground({ id: crypto.randomUUID(), conversationId: id, turn: payload }); return; }
      pending.current.set(id, payload);
      const now = new Date().toISOString();
      const optimistic: ConversationMessage[] = [
        { id: crypto.randomUUID(), requestId: payload.requestId, role: 'user', content, status: 'completed', error: null, proposal: null, createdAt: now },
        { id: crypto.randomUUID(), requestId: payload.requestId, role: 'assistant', content: '', status: 'running', error: null, proposal: null, createdAt: now },
      ];
      const value: ConversationDetail = detail ? { ...detail, messages: [...detail.messages, ...optimistic] } : { conversation: { id, title: content.slice(0, 60), noteId, noteTitle: context?.title ?? null, createdAt: now, updatedAt: now }, messages: optimistic };
      current.current = id; remember(id); setDetail(value); setInput(''); drafts.current.delete(payload.create ? 'new' : id);
      void transmit(id, payload);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { submitting.current = false; setActionBusy(false); }
  }
  async function retry(message: ConversationMessage) {
    if (!detail || waiting || actionBusy || posting || running) return;
    const content = detail.messages.find((item) => item.requestId === message.requestId && item.role === 'user')?.content;
    if (!content) return;
    const id = detail.conversation.id;
    setDetail({ ...detail, messages: detail.messages.map((item) => item.id === message.id ? { ...item, status: 'running', error: null, workers: [] } : item) });
    await transmit(id, { ...sentTurns.current.get(message.requestId), requestId: message.requestId, content, noteId: detail.conversation.noteId, create: false }, true);
  }
  async function action(work: () => Promise<void>, full = wantsFullTranscript.current) {
    const id = current.current;
    if (!id || actionBusy) return;
    setActionBusy(true); setError('');
    try { await work(); await refresh(id, full); }
    catch (reason) { if (current.current === id) setError(errorMessage(reason)); }
    finally { if (current.current === id) setActionBusy(false); }
  }
  async function manageConversation(event: FormEvent) {
    event.preventDefault();
    if (!management || actionBusy || managing.current) return;
    managing.current = true; setActionBusy(true); setError('');
    const { conversation, mode, title } = management;
    try {
      const updated = await request<Conversation | undefined>(`/api/conversations/${conversation.id}`, { method: mode === 'rename' ? 'PATCH' : 'DELETE', body: JSON.stringify({ baseUpdatedAt: conversation.updatedAt, ...(mode === 'rename' ? { title: title.trim() } : {}) }) });
      setManagement(null);
      if (mode === 'delete') {
        setConversations(previous => previous.filter(item => item.id !== conversation.id));
        if (current.current === conversation.id) newConversation(true);
        onCloseSidebar();
      } else if (updated) {
        setConversations(previous => previous.map(item => item.id === updated.id ? { ...updated, noteTitle: item.noteTitle } : item));
        setDetail(previous => previous?.conversation.id === updated.id ? { ...previous, conversation: { ...updated, noteTitle: previous.conversation.noteTitle } } : previous);
      }
      void loadHistory().catch(reason => setError(`变更已保存，历史列表刷新失败。${errorMessage(reason)}`));
    } catch (reason) { setError(reason instanceof ApiError && reason.status === 409 ? reason.message : errorMessage(reason)); }
    finally { managing.current = false; setActionBusy(false); }
  }
  const busy = actionBusy || blocked;
  const voiceTime = `${Math.floor(voiceSeconds / 60)}:${String(voiceSeconds % 60).padStart(2, '0')}`;
  const voiceLabel = voiceTranscribing ? '正在转写语音' : voiceRecording ? `结束语音输入 ${voiceTime}` : '语音输入';
  const historyPanel = historySlot ? createPortal(<section className="conversation-history" aria-label="历史会话列表">
    <header><h2>历史对话</h2><span className="conversation-history-count">{conversations.length} 个会话</span></header>
    <p>对话会自动保存，随时回来继续。</p>
    <div className="conversation-history-tools">
      <button className="secondary-button" type="button" disabled={actionBusy} onClick={() => { onOpenAssistant(); newConversation(); onCloseSidebar(); }}><Plus size={14} />新建对话</button>
      <button className="text-button" type="button" disabled={actionBusy} onClick={() => { setError(''); void loadHistory().catch(reason => setError(errorMessage(reason))); }}>刷新历史对话</button>
    </div>
    <div className="conversation-list">{conversations.map(item => <div className="conversation-history-row" key={item.id}><button className={`conversation-item ${detail?.conversation.id === item.id ? 'selected' : ''}`} disabled={actionBusy} onClick={() => { onOpenAssistant(); onCloseSidebar(); setManagement(null); void open(item.id); }}><MessageSquare size={16} /><span><strong>{item.title}</strong><small>{item.noteTitle ? `参考：${item.noteTitle}` : '独立对话'} · {time(item.updatedAt)}</small></span><ChevronRight size={15} /></button><div className="conversation-row-actions"><button className="icon-button" disabled={actionBusy} aria-label={`重命名对话 ${item.title}`} title="重命名对话" onClick={() => { setManagement({ conversation: item, mode: 'rename', title: item.title }); setError(''); }}><Pencil size={14} /></button><button className="icon-button" disabled={actionBusy} aria-label={`删除对话 ${item.title}`} title="删除对话" onClick={() => { setManagement({ conversation: item, mode: 'delete', title: item.title }); setError(''); }}><Trash2 size={14} /></button></div>{management?.conversation.id === item.id && <form className="conversation-management" aria-label="管理对话" onSubmit={event => void manageConversation(event)}>{management.mode === 'rename' ? <label>对话名称<input aria-label="对话名称" value={management.title} maxLength={160} required disabled={actionBusy} onChange={event => setManagement({ ...management, title: event.target.value })} /></label> : <><strong>删除「{item.title}」？</strong><p>只从历史隐藏，笔记、个人记忆和原始消息档案仍保留。</p></>}<div><button type="submit" className="text-button" disabled={actionBusy || (management.mode === 'rename' && !management.title.trim())}>{management.mode === 'rename' ? '保存对话名称' : '确认删除对话'}</button><button type="button" className="text-button" aria-label="取消管理对话" disabled={actionBusy} onClick={() => { setManagement(null); setError(''); }}>取消</button></div></form>}</div>)}</div>
    {!conversations.length && <p className="conversation-empty">还没有历史对话。发送第一条消息后，会自动保存在这里。</p>}
    {cursor && <button className="text-button" type="button" disabled={actionBusy} onClick={() => void loadHistory(cursor).catch((reason: unknown) => setError(errorMessage(reason)))}>加载更早对话</button>}
  </section>, historySlot) : null;
  return <><aside className="assistant-panel" aria-label="AI 助手">
    <header className="assistant-header"><div><span className="assistant-emblem"><Sparkles size={17} /></span><strong>AI 助手</strong></div><div className="assistant-header-actions">
      <button className={`icon-button ${extraView === 'runtime' ? 'selected' : ''}`} aria-label="运行能力管理" title="运行能力管理" disabled={actionBusy} onClick={() => { setExtraView(extraView === 'runtime' ? null : 'runtime'); }}><Settings2 size={17} /></button>
      <button className={`icon-button ${extraView === 'memory' ? 'selected' : ''}`} aria-label="个人记忆" title="个人记忆" disabled={actionBusy} onClick={() => { setExtraView(extraView === 'memory' ? null : 'memory'); }}><Brain size={17} /></button>
      <button className={`icon-button ${extraView === 'tasks' ? 'selected' : ''}`} aria-label="后台任务" title="后台任务" disabled={actionBusy} onClick={() => { setExtraView(extraView === 'tasks' ? null : 'tasks'); }}><Clock3 size={17} /></button>
      <button className="icon-button" aria-label="历史对话" title="在侧栏管理对话" disabled={actionBusy} onClick={() => { setExtraView(null); setManagement(null); onShowHistory(); void loadHistory().catch((reason: unknown) => setError(errorMessage(reason))); }}><History size={17} /></button>
      <button className="icon-button" aria-label="新对话" title="新对话" disabled={actionBusy} onClick={() => newConversation()}><Plus size={17} /></button>
      <button className="icon-button" aria-label="收起 AI 助手" title="收起 AI 助手" onClick={onClose}><PanelRightClose size={17} /></button>
    </div></header>
    {backgroundNotice && <div className="background-task-notice" role="status">{backgroundNotice}<button className="text-button" onClick={() => setExtraView('tasks')}>查看后台任务</button></div>}
    {extraView === 'runtime' ? <RuntimeManagement onClose={() => setExtraView(null)} /> : extraView === 'tasks' ? <BackgroundTasks onClose={() => setExtraView(null)} onOpenConversation={open} /> : extraView === 'skills' ? <PersonalSkills onClose={() => { setExtraView(null); setSkillRefresh(value => value + 1); }} /> : extraView === 'memory' ? <PersonalMemories onClose={() => setExtraView(null)} /> : extraView && detail ? <ConversationInsights key={`${detail.conversation.id}-${extraView}`} id={detail.conversation.id} mode={extraView} onClose={() => setExtraView(null)} /> : <>
      <div className="conversation-heading"><strong>{detail?.conversation.title ?? '新对话'}</strong><div className="conversation-context">{context ? <><span>参考笔记：{context.title}</span>{detail ? <button className="text-button" disabled={busy} onClick={() => void action(() => onOpenNote(context.id))}>打开参考笔记</button> : <button className="icon-button" aria-label="移除参考笔记" title="移除参考笔记" onClick={() => setNewContext(null)}><X size={13} /></button>}</> : <span>{unavailable ? '参考信息尚未恢复' : '未关联笔记'}</span>}</div>{detail?.conversation.noteId && active?.id !== detail.conversation.noteId && <p>当前查看的笔记不同，内容仍追加到上方关联的原笔记。{active && <button className="text-button" disabled={busy || posting} onClick={() => newConversation()}>为当前笔记新建对话</button>}</p>}{detail && !detail.conversation.noteId && active && <p>这是独立对话，不会写入当前笔记。<button className="text-button" disabled={busy || posting} onClick={() => newConversation()}>为当前笔记新建对话</button></p>}{detail && <div className="conversation-insight-links"><button className="text-button" onClick={() => setExtraView('state')}>本次对话状态</button><button className="text-button" onClick={() => setExtraView('archive')}>查看完整档案</button></div>}</div>
      <div ref={messageLog} className="assistant-content conversation-messages" role="log" aria-label="对话消息" aria-live="polite" aria-busy={loading}>
        {loading ? <p className="conversation-empty"><Loader2 size={16} className="spin" />正在读取对话…</p> : unavailable ? <div className="conversation-welcome"><h2>暂时无法打开这段对话</h2><p>请刷新对话重试，或新建对话。恢复前不会另建会话或更换参考笔记。</p></div> : !detail ? <div className="conversation-welcome"><span className="welcome-icon"><Sparkles size={24} /></span><h2>从一个想法开始</h2><p>{context ? '直接用对话说明要怎么改这篇笔记：普通补充会自动追加，整篇重写会先给出差异，点击“确认应用”后直接更新原笔记，不需要另存为新笔记；追加可以撤回。' : '聊旅行、梳理会议，或一起完善想法。对话会自动保存，不会自动写入笔记。'}</p><div className="assistant-suggestions">{(context ? ['把这篇笔记整理成要点', '有哪些需要继续确认的问题？'] : ['一起规划一次京都旅行', '怎样整理会议记录更清晰？']).map((suggestion) => <button key={suggestion} onClick={() => changeInput(suggestion)}>{suggestion}<ChevronRight size={14} /></button>)}</div>{context && <button className="text-button" onClick={() => newConversation(true)}>不参考笔记，直接聊聊</button>}</div> : <>{detail.hasEarlierMessages && <button className="text-button" disabled={busy || posting || running} onClick={() => void action(async () => {}, true)}>载入较早消息及操作</button>}{detail.messages.map((message) => <article key={message.id} className={`conversation-message ${message.role}`} aria-label={message.role === 'user' ? '你的消息' : '助手回复'}>
          <div className="message-meta"><strong>{message.role === 'user' ? '你' : 'AI 助手'}</strong><time dateTime={message.createdAt}>{time(message.createdAt)}</time></div>
          {message.content && <div className="message-text">{message.role === 'assistant' ? <SafeMarkdown>{message.content}</SafeMarkdown> : message.content}</div>}
          {message.status === 'running' && <div className="conversation-running" role="status"><Loader2 size={15} className="spin" /><span>正在回复，可以切换对话后再回来。</span></div>}
          {(message.status === 'waiting_approval' || message.status === 'waiting_input') && <div className="conversation-running" role="status"><Clock3 size={15} /><span>{message.status === 'waiting_approval' ? '等待你确认操作，请在审批卡中选择；尚未执行待确认操作。' : '等待你补充信息，请在澄清卡中回答后继续。'}</span></div>}
          {message.status === 'failed' && <div className="message-failure"><p>{message.error || '回复未完成，你的消息仍保留。'}</p>{last?.id === message.id && <button className="text-button" disabled={waiting || busy || posting} onClick={() => void retry(message)}><RefreshCw size={13} />重试回复</button>}<WorkspaceReceipts requestId={message.requestId} onOpenNote={id => action(() => onOpenNote(id))} disabled={busy} /></div>}
          {message.id === approvalMessage?.id && <AgentApprovals key={message.requestId} requestId={message.requestId} onChanged={onRunChanged} />}
          {message.role === 'assistant' && <><AgentStreamReply view={streamViews[message.requestId]} parentStatus={message.status}/><ConversationWorkerCards key={`${message.id}:${streamViews[message.requestId]?.generation??0}`} workers={message.workers ?? []} parentStatus={message.status} stream={streamViews[message.requestId]}/></>}
          {message.role === 'assistant' && <ScheduleVerificationCard verification={message.verification}/>}
          {message.role === 'assistant' && message.businessResults?.filter(result=>!['verify_schedule','schedule_verification'].includes(result.tool)).map((result, index) => result.tool === 'search_personal_memories' ? <MemoryRecallCard key={`${message.id}:${index}`} data={result.data} /> : <WorkspaceResults key={`${message.id}:${index}`} data={result.data} disabled={busy} onOpenNote={id => action(() => onOpenNote(id))} />)}
          {message.role === 'assistant' && message.status === 'completed' && message.memorySuggestion && <MemorySuggestionCard suggestion={message.memorySuggestion} onManage={() => setExtraView('memory')} />}
          {message.noteChange && <section className="proposal conversation-proposal" aria-label="笔记追加记录"><span className="tag">{message.noteChange.kind === 'undo' ? '撤回已保存' : message.noteChange.undoneBy ? '已撤回' : '已追加到笔记'}</span><p>{message.noteChange.summary}</p>{message.noteChange.kind === 'append' && !message.noteChange.undoneBy && <><p>可撤回这次追加，保留其后补充的内容。原文或追加段已编辑时会停止撤回，不覆盖你的修改。</p><button className="text-button" disabled={busy || posting || running} onClick={() => void action(async () => { await beforeSend(message.noteChange!.noteId); await request(conversationView(`/api/conversations/${detail.conversation.id}/messages/${message.id}/undo`, fullTranscript.current), { method: 'POST' }); })}><RefreshCw size={13} />撤回本次追加</button></>}</section>}
          {message.proposal && <ProposalCard proposal={message.proposal} active={active} contextId={context?.id ?? null} busy={busy} onAccept={() => action(() => onAccept(message.proposal!))} onReject={() => action(async () => { await request(`/api/proposals/${message.proposal!.id}/reject`, { method: 'POST' }); })} />}
          {message.role === 'assistant' && message.status === 'completed' && message.content && !detail.conversation.noteId && <div className="message-actions">{message.savedNote ? <button className="text-button" disabled={busy} onClick={() => void action(() => onOpenNote(message.savedNote!.id))}><Check size={13} />打开已存笔记</button> : <button className="text-button" disabled={busy} onClick={() => void action(() => onSaveReply(detail.conversation.id, message.id))}><FilePlus2 size={13} />保存为新笔记</button>}</div>}
        </article>)}</>}<div ref={end} />
      </div>
    </>}
    {error && <div className="conversation-error" role="alert"><span>{error}</span><div>{current.current && <button className="text-button" onClick={() => { const id = current.current!; void refresh(id).then(() => setError('')).catch((reason: unknown) => setError(errorMessage(reason))); }}>刷新对话</button>}{pendingBackground.current && <button className="text-button" disabled={posting} onClick={() => void queueBackground(pendingBackground.current!)}>重试后台受理</button>}{current.current && pending.current.has(current.current) && <button className="text-button" disabled={posting} onClick={() => { const id = current.current!; void transmit(id, pending.current.get(id)!); }}>重试发送</button>}</div></div>}
    {!extraView && <TurnResources selected={contextNotes} onSelected={setContextNotes} skillId={skillId} onSkill={setSkillId} packageId={skillPackageId} onPackage={setSkillPackageId} autoSkill={autoSkill} onAutoSkill={setAutoSkill} materialScope={materialScope} onMaterialScope={setMaterialScope} allowWrites={allowWorkspaceWrites} onAllowWrites={setAllowWorkspaceWrites} disabled={waiting || busy || posting || (running && !backgroundMode) || loading || unavailable} onManage={() => setExtraView('skills')} refreshKey={skillRefresh} />}
    {!extraView && <form className="assistant-compose" onSubmit={(event) => void send(event)}>
      <div className="composer-options">
        <label className="task-compose-mode"><input type="checkbox" checked={streamMode} onChange={event => setStreamMode(event.target.checked)} /><span>流式回显</span></label>
        <label className="task-compose-mode"><input type="checkbox" checked={backgroundMode} disabled={waiting || busy || posting || loading || unavailable} onChange={event => setBackgroundMode(event.target.checked)} /><span>后台执行{backgroundMode && running ? ' · 追加要求将独立排队，不插入当前回合' : ' · 受理后可离开页面'}</span></label>
      </div>
      <div className="composer-card">
        <label className="sr-only" htmlFor="assistant-message">发送给 AI 助手</label>
        <textarea ref={voiceTextarea} id="assistant-message" rows={3} maxLength={8000} placeholder={waiting ? '请先处理上方确认或补充信息，可先写下下一条想法…' : running ? '可以先写下下一条想法…' : '说说你的想法，或希望怎样调整笔记…'} value={input} onChange={(event) => changeInput(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !window.matchMedia('(pointer: coarse)').matches) { event.preventDefault(); void send(event); } }} />
        <div className="composer-toolbar">
          <button type="button" className={`chat-voice-button${voiceRecording ? ' recording' : ''}`} title={voiceTranscribing ? '正在转写语音…' : voiceLabel} aria-label={voiceLabel} disabled={unavailable || loading || posting || voiceTranscribing} onClick={() => void toggleVoiceInput()}>{voiceTranscribing ? <Loader2 size={14} className="spin" /> : voiceRecording ? <Square size={13} fill="currentColor" /> : <AudioLines size={15} />}<span>{voiceTranscribing ? '正在转写…' : voiceRecording ? `结束语音输入 ${voiceTime}` : '语音输入'}</span></button>
          <span className="composer-hint">{context ? '改写需确认 · 追加可撤回 · 自动保存' : '默认不修改笔记 · 自动保存'}</span>
          <button className="send-button" type="submit" aria-label="发送消息" disabled={voiceRecording || voiceTranscribing || !input.trim() || (materialScope === 'selected' && contextNotes.length === 0) || waiting || (running && !backgroundMode) || posting || busy || loading || unavailable}>{posting ? <Loader2 size={16} className="spin" /> : <ArrowUp size={18} />}</button>
        </div>
      </div>
    </form>}
  </aside>{historyPanel}</>;
}

function ProposalCard({ proposal, active, contextId, busy, onAccept, onReject }: { proposal: Proposal; active: Note | null; contextId: string | null; busy: boolean; onAccept(): Promise<void>; onReject(): Promise<void> }) {
  const stale = active?.id === proposal.noteId && active.revision !== proposal.baseRevision;
  const expired = Boolean(proposal.expiresAt && Date.parse(proposal.expiresAt) <= Date.now());
  const pending = proposal.status === 'pending';
  const canApply = pending && !stale && !expired && active?.id === proposal.noteId && contextId === proposal.noteId && !active.deletedAt;
  return <section className="proposal conversation-proposal" aria-label="笔记修改建议"><span className="tag">{proposal.status === 'accepted' ? '已应用' : proposal.status === 'rejected' ? '已拒绝' : expired ? '已过期' : '待你确认'}</span><h3>{proposal.title}</h3><p>{proposal.summary}</p>
    <details open={pending}><summary>查看建议与修改内容</summary>{active?.id === proposal.noteId && <div className="text-diff" aria-label="正文文字差异">{diffLines(documentToText(active.document), documentToText(proposal.document)).map((line, index) => <div className={`diff-line ${line.kind}`} key={index}><span aria-hidden="true">{line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' '}</span><pre>{line.text || ' '}</pre></div>)}</div>}<div className="diff-section proposed"><h4>{proposal.title}</h4><pre>{documentToText(proposal.document) || '空白笔记'}</pre><details><summary>完整结构 · 格式与附件</summary><pre>{JSON.stringify(proposal.document, null, 2)}</pre></details></div></details>
    {pending && <><p className="proposal-warning">{stale ? '笔记已有新版本，此建议不能直接应用。' : expired ? '建议已过期，可以在此对话中重新提出修改请求。' : active?.id !== proposal.noteId ? '请先打开参考笔记，再检查并应用建议。' : `基于笔记版本 ${proposal.baseRevision}，确认应用后直接更新当前关联笔记，不需要另存为新笔记。`}</p><div className="proposal-actions"><button className="primary-button" disabled={busy || !canApply} onClick={() => void onAccept()}>确认应用</button><button className="secondary-button" disabled={busy} onClick={() => void onReject()}>拒绝</button></div></>}
  </section>;
}
