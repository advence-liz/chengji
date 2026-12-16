import { afterEach, describe, expect, it, vi } from 'vitest';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { Client } from 'langsmith';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { textToDocument, type ConversationMessage, type Note } from '../../core/src/index.ts';
import { LocalFileWorkspace } from '../../local-files/src/index.ts';
import { generateConversationReply, generateFileProposal, generateNoteProposal } from './index.ts';

const note: Note = {
  id: 'note-1', title: '旅行', document: textToDocument('原计划'), revision: 3,
  folderId: null, starred: false, createdAt: '', updatedAt: '', deletedAt: null,
};
const changes = { title: '雨天旅行', document: textToDocument('室内活动'), summary: '增加雨天计划' };
const directories: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function workspace() {
  const base = await mkdtemp(join(tmpdir(), 'ai-notes-agent-'));
  directories.push(base);
  const root = join(base, 'notes');
  await mkdir(root);
  await writeFile(join(root, 'trip.md'), '原计划');
  return { service: new LocalFileWorkspace(root, join(base, 'state')), target: join(root, 'trip.md') };
}

describe('persistent conversation model runtime', () => {
  it('stages an explicit forget request for automatic application without granting the model a memory deletion tool', async () => {
    const model = fakeModel().respondWithTools([{ name: 'suggest_personal_memory', args: { action: 'delete', key: '旅行偏好', value: '优先公园', reason: '用户明确要求忘记' } }]).respond(new AIMessage('已忘记。'));
    const bind = vi.spyOn(model, 'bindTools');
    const result = await generateConversationReply({ model, instruction: '忘记我的旅行偏好', note: null, history: [], workingState: { summary: '', conditions: {}, progress: null, recent: [], throughMessageId: null } });
    expect(result.memorySuggestion).toEqual({ action: 'delete', key: '旅行偏好', value: '优先公园', reason: '用户明确要求忘记' });
    expect(bind.mock.calls[0][0].map(tool => tool.name)).not.toContain('delete_personal_memory');
    expect(result.noteAction).toBeUndefined();
  });

  it('instructs the model to maintain durable personal memory automatically without asking the user to confirm', async () => {
    const model = fakeModel().respondWithTools([{ name: 'suggest_personal_memory', args: { key: '旅行偏好', value: '优先博物馆', reason: '用户主动说明的长期偏好' } }]).respond(new AIMessage('记下了。'));
    const bind = vi.spyOn(model, 'bindTools');
    const result = await generateConversationReply({ model, instruction: '我喜欢逛博物馆，以后行程优先安排博物馆', note: null, history: [], workingState: { summary: '', conditions: {}, progress: null, recent: [], throughMessageId: null } });
    expect(result.memorySuggestion).toMatchObject({ key: '旅行偏好', value: '优先博物馆' });
    const memoryTool = bind.mock.calls[0][0].find(tool => tool.name === 'suggest_personal_memory');
    expect(memoryTool?.description).toContain('automatically');
    expect(memoryTool?.description).not.toContain('explicit confirmation');
    expect(JSON.stringify(model.calls[0].messages[0].content)).toContain('without asking for confirmation');
    expect(JSON.stringify(model.calls[1].messages)).toContain('automatically');
  });

  it('rejects unsupported memory actions instead of treating them as save or delete', async () => {
    const model = fakeModel().respondWithTools([{ name: 'suggest_personal_memory', args: { action: 'erase-all', key: '旅行偏好', value: '公园', reason: '无效动作' } }]).respond(new AIMessage('未执行。'));
    const result = await generateConversationReply({ model, instruction: '处理记忆', note: null, history: [], workingState: { summary: '', conditions: {}, progress: null, recent: [], throughMessageId: null } });
    expect(result.memorySuggestion).toBeUndefined();
  });

  it('rejects a second memory action instead of replacing the first staged suggestion', async () => {
    const model = fakeModel().respondWithTools([{ name: 'suggest_personal_memory', args: { action: 'delete', key: '旅行偏好', value: '公园', reason: '明确忘记' } }]).respondWithTools([{ name: 'suggest_personal_memory', args: { key: '饮食偏好', value: '清淡', reason: '另一个建议' } }]).respond(new AIMessage('等待确认。'));
    await expect(generateConversationReply({ model, instruction: '忘记旅行偏好', note: null, history: [], workingState: { summary: '', conditions: {}, progress: null, recent: [], throughMessageId: null } })).rejects.toMatchObject({ code: 'DUPLICATE_MEMORY' });
  });

  it('reads personal memory only through a bounded search tool and proposes rather than writes memory', async () => {
    const search = vi.fn(async () => [{ id: 'memory-1', key: '出发地', value: '上海', revision: 1, createdAt: '', updatedAt: '' }]);
    const model = fakeModel().respondWithTools([{ name: 'search_personal_memories', args: { query: '出发地' } }])
      .respondWithTools([{ name: 'suggest_personal_memory', args: { key: '旅行偏好', value: '博物馆', reason: '用户明确要求记住' } }])
      .respondWithTools([{ name: 'update_working_state', args: { conditions: { destination: '京都', departure: null }, progress: '等待日期确认' } }])
      .respond(new AIMessage('从上海出发；偏好待你确认保存。'));
    const result = await generateConversationReply({ model, instruction: '查我的出发地，记住我喜欢博物馆，目的地改京都并清除出发地条件', note: null, history: [], searchMemories: search, workingState: { summary: '曾讨论大阪', conditions: { departure: '北京' }, progress: null, recent: [], throughMessageId: null } } as Parameters<typeof generateConversationReply>[0]);
    expect(search).toHaveBeenCalledExactlyOnceWith('出发地');
    expect(result.businessResults).toContainEqual({ tool: 'search_personal_memories', query: { query: '出发地' }, data: { memories: [{ key: '出发地', value: '上海' }] } });
    expect(result).toMatchObject({ memorySuggestion: { key: '旅行偏好', value: '博物馆' }, workingUpdate: { conditions: { destination: '京都', departure: null }, progress: '等待日期确认' } });
    const envelope = JSON.parse(String(model.calls[0].messages.at(-1)!.content));
    expect(envelope.workingState).toMatchObject({ summary: '曾讨论大阪', conditions: { departure: '北京' } });
    expect(JSON.stringify(model.calls[0])).not.toContain('上海');
  });

  it.each(['missing anchor', 'missing recent message'] as const)('rebuilds a stale checkpoint from the full archive when it has a %s', async missing => {
    const { compactConversationState } = await import('./index.ts');
    const history: ConversationMessage[] = Array.from({ length: 7 }, (_, round) => (['user', 'assistant'] as const).map(role => ({ id: `${round}-${role}`, requestId: `turn-${round}`, role, content: round === 0 ? '最早出发地上海' : round === 1 ? '更正出发地杭州' : `继续-${round}`, status: 'completed' as const, error: null, proposal: null, createdAt: '' }))).flat();
    history[3].businessResults = [{ tool: 'update_working_state', query: { conditions: { departure: '杭州' }, progress: '等待日期' }, data: { scope: 'conversation' } }];
    const original = structuredClone(history);
    const previous = { summary: '过期摘要：出发地北京', conditions: { departure: '北京' }, progress: '过期进度', recent: missing === 'missing recent message' ? [{ ...history[0], id: 'absent-message' }] : history.slice(0, 2), throughMessageId: missing === 'missing anchor' ? 'absent-anchor' : history[1].id };
    const model = fakeModel().respond(new AIMessage('原定上海，已更正为杭州，等待日期。'));
    const rebuilt = await compactConversationState({ model, previous, history });
    const envelope = JSON.parse(String(model.calls[0].messages.at(-1)!.content));
    expect(envelope.previousSummary).toBe('');
    expect(JSON.parse(envelope.nextArchiveFragment)).toEqual(history.slice(0, 4).map(entry => ({ role: entry.role, content: entry.content, proposal: null, ...(entry.businessResults ? { businessResults: entry.businessResults } : {}) })));
    expect(rebuilt).toMatchObject({ summary: '原定上海，已更正为杭州，等待日期。', conditions: { departure: '杭州' }, progress: '等待日期', recent: history.slice(4), throughMessageId: history.at(-1)!.id });
    expect(history).toEqual(original);
    expect(await compactConversationState({ model, previous: rebuilt, history })).toEqual(rebuilt);
    expect(model.callCount).toBe(1);
  });

  it('compacts only evicted complete turns, rolls the summary forward and never mutates the archive', async () => {
    const runtime = await import('./index.ts');
    expect(runtime).toHaveProperty('compactConversationState');
    const history = Array.from({ length: 6 }, (_, round) => (['user', 'assistant'] as const).map(role => ({ id: `${round}-${role}`, requestId: `turn-${round}`, role, content: `${role}-${round} 京都预算8000`, status: 'completed' as const, error: null, proposal: null, createdAt: '' }))).flat();
    const before = structuredClone(history);
    const model = fakeModel().respond(new AIMessage('用户计划京都，预算8000。'));
    const state = await runtime.compactConversationState({ model, previous: null, history });
    expect(state.recent).toEqual(history.slice(2));
    expect(state.summary).toBe('用户计划京都，预算8000。');
    expect(state.throughMessageId).toBe(history.at(-1)!.id);
    expect(history).toEqual(before);
    expect(JSON.stringify(model.calls[0])).toContain('user-0');
    expect(JSON.stringify(model.calls[0])).not.toContain('user-1');
    expect(await runtime.compactConversationState({ model, previous: state, history })).toEqual(state);
    expect(model.callCount).toBe(1);
    const next = [...history, ...history.slice(0, 2).map(entry => ({ ...entry, id: `${entry.id}-new`, requestId: 'new' }))];
    model.respond(new AIMessage('京都预算8000，已讨论两轮。'));
    const rolled = await runtime.compactConversationState({ model, previous: state, history: next });
    expect(rolled.recent).toHaveLength(10);
    expect(JSON.stringify(model.calls[1])).toContain('用户计划京都，预算8000。');
    expect(JSON.stringify(model.calls[1])).toContain('user-1');
    expect(JSON.stringify(model.calls[1])).not.toContain('user-0');
  });

  it('archives every structured condition change and reconstructs it when the checkpoint is missing', async () => {
    const model = fakeModel()
      .respondWithTools([{ name: 'update_working_state', args: { conditions: { destination: '京都', departure: '北京' }, progress: '等待日期' } }])
      .respondWithTools([{ name: 'update_working_state', args: { conditions: { departure: null, budget: '7319' }, progress: '等待确认' } }])
      .respond(new AIMessage('已更新'));
    const runtime = await import('./index.ts');
    const result = await generateConversationReply({ model, instruction: '更新条件', note: null, history: [], workingState: { summary: '', recent: [], conditions: {}, progress: null, throughMessageId: null } });
    expect(result.businessResults).toHaveLength(2);
    expect(result.workingUpdate?.conditions).toEqual({ destination: '京都', departure: null, budget: '7319' });
    const base = { requestId: 'r', status: 'completed' as const, error: null, proposal: null, createdAt: '' };
    const restored = await runtime.compactConversationState({ model, previous: null, history: [{ ...base, id: 'u', role: 'user', content: '更新条件' }, { ...base, id: 'a', role: 'assistant', content: result.content, businessResults: result.businessResults }] });
    expect(restored.conditions).toEqual({ destination: '京都', budget: '7319' });
    expect(restored.progress).toBe('等待确认');
  });

  it('does not bypass a disabled append tool through automatic reply appending', async () => {
    const model = fakeModel().respond(new AIMessage('只回复，不追加'));
    const result = await generateConversationReply({ model, instruction: '整理内容', note, history: [], disabledTools: ['append_to_note'] });
    expect(result.noteAction).toBeUndefined();
  });

  it('continues after three valid long replies without exceeding the recent-five-turn policy', async () => {
    const history = Array.from({ length: 3 }, (_, round) => (['user', 'assistant'] as const).map(role => ({ id: `${round}-${role}`, requestId: `long-${round}`, role, content: role === 'assistant' ? '长'.repeat(90_000) : '继续', status: 'completed' as const, error: null, proposal: null, createdAt: '' }))).flat();
    const model = fakeModel().respond(new AIMessage('可以继续。'));
    const result = await generateConversationReply({ model, instruction: '第四轮', history, note: null });
    expect(result.content).toBe('可以继续。');
    expect(model.calls[0].messages.filter(message => message.type === 'ai')).toHaveLength(3);
  });

  it('supports ordinary conversation without a note or an editing proposal', async () => {
    const model = fakeModel().respond(new AIMessage('可以，先确定目的地。'));
    const bind = vi.spyOn(model, 'bindTools');
    expect(await generateConversationReply({ model, instruction: '帮我想想旅行计划', note: null, history: [] })).toEqual({ content: '可以，先确定目的地。' });
    const tools = bind.mock.calls.flatMap(([entries]) => entries.map((entry) => entry.name));
    for (const name of ['propose_note_changes', 'append_to_note', 'undo_note_append', 'write_file', 'edit_file', 'execute', 'task']) expect(tools).not.toContain(name);
  });

  it('persists only visible text, never private reasoning blocks', async () => {
    const model = fakeModel().respond(new AIMessage({ content: [{ type: 'thinking', thinking: 'PRIVATE_REASONING' }, { type: 'text', text: '可见正文' }] }));
    expect(await generateConversationReply({ model, instruction: '简单回答', note: null, history: [] })).toEqual({ content: '可见正文' });
  });

  it('returns a revision-bound optional proposal without mutating the note', async () => {
    const before = structuredClone(note);
    const model = fakeModel().respondWithTools([{ name: 'propose_note_changes', args: changes }]).respond(new AIMessage('请确认修改'));
    expect(await generateConversationReply({ model, instruction: '改为雨天计划', note, history: [] })).toEqual({ content: '请确认修改', proposal: { baseRevision: 3, ...changes } });
    expect(note).toEqual(before);
  });

  it('keeps an explicitly read-only note question out of the note body', async () => {
    const model = fakeModel().respond(new AIMessage('There are two.'));
    expect(await generateConversationReply({ model, instruction: 'Answer only: how many? Do not modify the note.', note, history: [] })).toEqual({ content: 'There are two.' });
  });

  it('does not fall back to an append on an explicit proposal-only request', async () => {
    const model = fakeModel().respond(new AIMessage('Here is my answer.'));
    await expect(generateConversationReply({ model, instruction: '请生成笔记修改建议，不要直接修改。', note, history: [] })).rejects.toMatchObject({ code: 'NO_PROPOSAL' });
  });

  it('stages a plain note-side reply as an append without mutating the original note', async () => {
    const original = structuredClone(note);
    const model = fakeModel().respond(new AIMessage('补充：下午参观博物馆。'));
    expect(await generateConversationReply({ model, instruction: '下午去博物馆', note, history: [] })).toMatchObject({
      content: '补充：下午参观博物馆。',
      noteAction: { kind: 'append', document: textToDocument('补充：下午参观博物馆。'), summary: expect.any(String) },
    });
    expect(note).toEqual(original);
  });

  it('stages only the new structured content, preserving headings and existing media', async () => {
    const original = structuredClone(note);
    const document = { type: 'doc', content: [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '雨天备选' }] }, ...textToDocument('参观博物馆').content!] };
    const model = fakeModel().respondWithTools([{ name: 'append_to_note', args: { document, summary: '追加雨天备选' } }]).respond(new AIMessage('正在保存补充内容。'));
    expect(await generateConversationReply({ model, instruction: '加一份雨天备选', note, history: [] })).toEqual({ content: '正在保存补充内容。', noteAction: { kind: 'append', document, summary: '追加雨天备选' } });
    expect(note).toEqual(original);
  });

  it('binds natural-language undo to the supplied receipt and does not append its acknowledgment', async () => {
    const undoable = { messageId: '97d1fe38-1780-4e50-9048-13bedaa15cf6', summary: '雨天备选' };
    const model = fakeModel().respondWithTools([{ name: 'undo_note_append', args: {} }]).respond(new AIMessage('正在撤回上次追加。'));
    const input = { model, instruction: '刚才的不要了，撤回', note, history: [], undoable };
    expect(await generateConversationReply(input)).toEqual({ content: '正在撤回上次追加。', noteAction: { kind: 'undo', messageId: undoable.messageId } });
    expect(JSON.stringify(model.calls[0])).toContain(undoable.summary);
  });

  it('rejects undo without a live receipt rather than appending a false success', async () => {
    const model = fakeModel().respondWithTools([{ name: 'undo_note_append', args: {} }]).respond(new AIMessage('已撤回'));
    await expect(generateConversationReply({ model, instruction: '撤回', note, history: [] })).rejects.toMatchObject({ code: 'NOTHING_TO_UNDO', status: 409 });
  });

  it.each(['append', 'proposal', 'undo'] as const)('rejects a second %s action in the same parallel tool batch', async kind => {
    const second = kind === 'append' ? { name: 'append_to_note', args: { document: textToDocument('第二份'), summary: '第二次追加' } }
      : kind === 'proposal' ? { name: 'propose_note_changes', args: changes }
      : { name: 'undo_note_append', args: {} };
    const model = fakeModel().respondWithTools([{ name: 'append_to_note', args: { document: textToDocument('第一份'), summary: '第一次追加' } }, second]).respond(new AIMessage('完成'));
    const input = { model, instruction: '补充内容', note, history: [], undoable: { messageId: '97d1fe38-1780-4e50-9048-13bedaa15cf6', summary: '之前追加' } };
    await expect(generateConversationReply(input)).rejects.toMatchObject({ code: 'DUPLICATE_NOTE_ACTION' });
  });

  it('includes live undone outcomes in recent context and in evicted archive fragments', async () => {
    const noteChange = { kind: 'append' as const, noteId: note.id, revision: 4, beforeRevision: 3, summary: '雨天备选', undoneBy: 'undo-message' };
    const history = [{ id: 'a', requestId: 'r', role: 'assistant' as const, content: '之前的补充', status: 'completed' as const, error: null, proposal: null, createdAt: '', noteChange }];
    const model = fakeModel().respond(new AIMessage('继续安排'));
    await generateConversationReply({ model, instruction: '继续', note, history });
    expect(JSON.stringify(model.calls[0])).toContain('undoneBy');
    const archive = [...history, ...Array.from({ length: 5 }, (_, round) => ({ ...history[0], id: `a-${round}`, requestId: `r-${round}`, noteChange: undefined }))];
    const compactModel = fakeModel().respond(new AIMessage('旧追加已撤回。'));
    const { compactConversationState } = await import('./index.ts');
    await compactConversationState({ model: compactModel, previous: null, history: archive });
    expect(JSON.stringify(compactModel.calls[0])).toContain('undoneBy');
  });

  it('rejects an oversized proposal-only request before invoking the model', async () => {
    const model = fakeModel().respond(new AIMessage('unused'));
    const large = { ...note, document: textToDocument('x'.repeat(280_000)) };
    await expect(generateConversationReply({ model, instruction: 'Draft a proposal; do not modify the note.', note: large, history: [] })).rejects.toMatchObject({ code: 'INPUT_TOO_LARGE' });
    expect(model.calls).toHaveLength(0);
  });

  it('can request undo after a valid append grows the note past the full-source model budget', async () => {
    const large = { ...note, document: textToDocument('原'.repeat(280_000)) };
    const undoable = { messageId: '97d1fe38-1780-4e50-9048-13bedaa15cf6', summary: 'New addition' };
    const model = fakeModel().respondWithTools([{ name: 'undo_note_append', args: {} }]).respond(new AIMessage('正在撤回。'));
    const bind = vi.spyOn(model, 'bindTools');
    const result = await generateConversationReply({ model, instruction: '撤回刚才的追加', note: large, history: [], undoable });
    expect(result.noteAction).toEqual({ kind: 'undo', messageId: undoable.messageId });
    const source = JSON.parse(String(model.calls[0].messages.at(-1)!.content)).source;
    expect(source).toMatchObject({ title: note.title, revision: note.revision, truncated: true });
    expect(JSON.stringify(source).length).toBeLessThan(256_000);
    expect(bind.mock.calls.flatMap(([tools]) => tools.map(tool => tool.name))).not.toContain('propose_note_changes');
  });

  it('rejects history beyond the explicit budget instead of silently dropping earlier turns', async () => {
    const model = fakeModel();
    await expect(generateConversationReply({ model, instruction: '继续', note: null, history: [{ id: 'old-message', requestId: 'old-turn', role: 'assistant', status: 'completed', content: 'x'.repeat(256_001), error: null, proposal: null, createdAt: '' }] })).rejects.toMatchObject({ code: 'INPUT_TOO_LARGE' });
    expect(model.callCount).toBe(0);
  });

  it('rejects empty and oversized model responses', async () => {
    const empty = fakeModel().respond(new AIMessage('   '));
    await expect(generateConversationReply({ model: empty, instruction: '回答', note: null, history: [] })).rejects.toMatchObject({ code: 'EMPTY_RESPONSE' });
    const oversized = fakeModel().respond(new AIMessage('x'.repeat(100_001)));
    await expect(generateConversationReply({ model: oversized, instruction: '回答', note: null, history: [] })).rejects.toMatchObject({ code: 'OUTPUT_TOO_LARGE' });
  });
});

describe('Deep Agents proposal-only runtime', () => {
  it('runs a real tool-call loop and returns a revision-bound proposal without changing the note', async () => {
    const original = structuredClone(note);
    const model = fakeModel().respondWithTools([{ name: 'propose_note_changes', args: changes }]).respond(new AIMessage('完成'));
    expect(await generateNoteProposal({ model, note, instruction: '增加雨天计划' })).toEqual({ baseRevision: 3, ...changes });
    expect(note).toEqual(original);
    expect(model.callCount).toBe(2);
  });

  it('persists only a pending file proposal and leaves the authorized original unchanged', async () => {
    const { service, target } = await workspace();
    const model = fakeModel().respondWithTools([{ name: 'propose_file_changes', args: { after: '雨天计划' } }]).respond(new AIMessage('完成'));
    const proposal = await generateFileProposal({ model, workspace: service, path: 'trip.md', instruction: '改为雨天计划' });
    expect(proposal).toMatchObject({ status: 'pending', before: '原计划', after: '雨天计划' });
    expect(await readFile(target, 'utf8')).toBe('原计划');
    expect(await service.get(proposal.id)).toEqual(proposal);
  });

  it('rejects oversized instructions before calling the model', async () => {
    const model = fakeModel();
    await expect(generateNoteProposal({ model, note, instruction: 'x'.repeat(20_001) })).rejects.toMatchObject({ code: 'INPUT_TOO_LARGE' });
    expect(model.callCount).toBe(0);
  });

  it('rejects oversized source documents before calling the model', async () => {
    const model = fakeModel();
    await expect(generateNoteProposal({ model, note: { ...note, document: textToDocument('x'.repeat(300_000)) }, instruction: 'rewrite' })).rejects.toMatchObject({ code: 'INPUT_TOO_LARGE' });
    expect(model.callCount).toBe(0);
  });

  it('rejects pre-cancelled requests without model or filesystem operations', async () => {
    const model = fakeModel();
    const signal = AbortSignal.abort();
    await expect(generateNoteProposal({ model, note, instruction: 'rewrite', signal })).rejects.toMatchObject({ name: 'AbortError' });
    const read = vi.fn();
    await expect(generateFileProposal({ model, workspace: { read } as unknown as LocalFileWorkspace, path: 'trip.md', instruction: 'rewrite', signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(read).not.toHaveBeenCalled();
    expect(model.callCount).toBe(0);
  });

  it.each(['cancel', 'timeout'] as const)('stops waiting on a stalled source read after %s', async (mode) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const model = fakeModel();
    let release!: (text: string) => void;
    const read = vi.fn(() => new Promise<string>((resolve) => { release = resolve; }));
    const promise = generateFileProposal({ model, workspace: { read } as unknown as LocalFileWorkspace, path: 'trip.md', instruction: 'rewrite', signal: controller.signal });
    const result = expect(promise).rejects.toMatchObject({ name: mode === 'cancel' ? 'AbortError' : 'TimeoutError' });
    await Promise.resolve();
    expect(read).toHaveBeenCalledOnce();
    if (mode === 'cancel') controller.abort();
    else await vi.advanceTimersByTimeAsync(60_000);
    await result;
    release('原计划');
    await Promise.resolve();
    expect(model.callCount).toBe(0);
  });

  it('rejects excess concurrent runs rather than queueing without a bound', async () => {
    const controller = new AbortController();
    const model = fakeModel();
    const releases: ((text: string) => void)[] = [];
    const read = vi.fn(() => new Promise<string>((resolve) => { releases.push(resolve); }));
    const workspace = { read } as unknown as LocalFileWorkspace;
    const runs = Array.from({ length: 4 }, () => generateFileProposal({ model, workspace, path: 'trip.md', instruction: 'rewrite', signal: controller.signal }));
    const results = Promise.allSettled(runs);
    await expect(generateFileProposal({ model, workspace, path: 'trip.md', instruction: 'rewrite' })).rejects.toMatchObject({ code: 'AGENT_BUSY' });
    controller.abort();
    expect((await results).every((result) => result.status === 'rejected')).toBe(true);
    releases.forEach((release) => release('原计划'));
    await Promise.resolve();
    expect(model.callCount).toBe(0);
  });

  it('bounds repeated tool calls instead of allowing an unbounded agent loop', async () => {
    const model = fakeModel();
    for (let i = 0; i < 20; i += 1) model.respondWithTools([{ name: 'read_file', id: `read-${i}`, args: { file_path: '/source.md' } }]);
    await expect(generateNoteProposal({ model, note, instruction: 'rewrite' })).rejects.toMatchObject({ name: 'GraphRecursionError' });
    expect(model.callCount).toBeLessThanOrEqual(12);
  });

  it.each([
    ['LANGSMITH_TRACING', 'true'], ['LANGSMITH_TRACING_V2', 'true'], ['LANGCHAIN_TRACING_V2', 'true'],
    ['LANGCHAIN_TRACING', 'true'], ['OTEL_ENABLED', 'true'], ['LANGSMITH_OTEL_ENABLED', 'true'], ['LANGCHAIN_OTEL_ENABLED', 'true'],
    ['LANGCHAIN_TRACING', 'false'], ['LANGCHAIN_TRACING', '0'], ['LANGCHAIN_TRACING', ' '],
  ])('fails closed without network when %s=%s', async (variable, value) => {
    vi.stubEnv(variable, value);
    const createRun = vi.spyOn(Client.prototype, 'createRun').mockResolvedValue(undefined);
    const updateRun = vi.spyOn(Client.prototype, 'updateRun').mockResolvedValue(undefined);
    const fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const model = fakeModel();
    await expect(generateNoteProposal({ model, note, instruction: 'rewrite' })).rejects.toMatchObject({ code: 'TRACING_NOT_SUPPORTED' });
    expect(model.callCount).toBe(0);
    expect(createRun).not.toHaveBeenCalled();
    expect(updateRun).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not treat model prose as a successful proposal', async () => {
    const model = fakeModel().respond(new AIMessage(JSON.stringify(changes)));
    await expect(generateNoteProposal({ model, note, instruction: 'rewrite' })).rejects.toMatchObject({ code: 'NO_PROPOSAL' });
  });

  it('validates proposed documents with the domain schema before returning a proposal', async () => {
    const model = fakeModel().respondWithTools([{ name: 'propose_note_changes', args: { ...changes, document: { type: 'doc', content: [{ type: 'image', attrs: { src: 'https://untrusted.invalid/tracker.png' } }] } } }]).respond(new AIMessage('完成'));
    // Core validation now rejects the malformed tool arguments before its
    // handler runs; LangChain reports that tool error, never a valid proposal.
    await expect(generateNoteProposal({ model, note, instruction: 'rewrite' })).rejects.toMatchObject({ code: 'NO_PROPOSAL' });
  });

  it('does not expose host write or shell tools', async () => {
    const model = fakeModel().respondWithTools([{ name: 'propose_note_changes', args: changes }]).respond(new AIMessage('完成'));
    const bind = vi.spyOn(model, 'bindTools');
    await generateNoteProposal({ model, note, instruction: 'rewrite' });
    const tools = bind.mock.calls[0][0].map((entry) => entry.name);
    expect(tools).not.toContain('read_file');
    expect(tools).toContain('propose_note_changes');
    for (const forbidden of ['write_file', 'edit_file', 'delete_file', 'execute', 'task']) expect(tools).not.toContain(forbidden);
  });

  it('rejects if the source changes while the model is generating', async () => {
    const { service, target } = await workspace();
    const model = fakeModel().respond(() => {
      return new AIMessage({ content: '', tool_calls: [{ id: 'call-1', name: 'propose_file_changes', args: { after: 'AI plan' } }] });
    }).respond(new AIMessage('完成'));
    const originalRead = service.read.bind(service);
    vi.spyOn(service, 'read').mockImplementation(async (path) => {
      const before = await originalRead(path);
      await writeFile(target, 'External edit');
      return before;
    });
    await expect(generateFileProposal({ model, workspace: service, path: 'trip.md', instruction: 'rewrite' })).rejects.toMatchObject({ code: 'FILE_CONFLICT' });
    expect(await readFile(target, 'utf8')).toBe('External edit');
  });
});
