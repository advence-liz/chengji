import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, Text, TextInput, View } from 'react-native';
import type { MaterialPage } from '../../../packages/core/src/materials.ts';
import type { Api } from './client.ts';
import { toggleTurnResource, type ResourceKey, type TurnResources } from './conversation-state.ts';
import { Action, message, ui } from './WorkspaceUI.tsx';

export function ResourcePicker({ api, value, onChange, onClose }: { api: Api; value: TurnResources; onChange(value: TurnResources): void; onClose(): void }) {
  const [page, setPage] = useState<MaterialPage>({ items: [], nextOffset: null }); const [folders, setFolders] = useState<{ id: string; name: string }[]>([]); const [skills, setSkills] = useState<{ id: string; name: string }[]>([]);
  const [q, setQ] = useState(''); const [query, setQuery] = useState(''); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const lock = useRef(false); const epoch = useRef(0);
  useEffect(() => { const controller = new AbortController(); void Promise.all([api<{ id: string; name: string }[]>('/api/folders', { signal: controller.signal }), api<{ id: string; name: string }[]>('/api/skills', { signal: controller.signal })]).then(([folders, skills]) => { if (!controller.signal.aborted) { setFolders(folders); setSkills(skills); } }).catch(error => { if (!controller.signal.aborted) setError(message(error)); }); return () => controller.abort(); }, [api]);
  useEffect(() => {
    const controller = new AbortController(); const version = ++epoch.current; setBusy(true); setError('');
    void api<MaterialPage>(`/api/materials?limit=30&q=${encodeURIComponent(query)}`, { signal: controller.signal }).then(page => { if (version === epoch.current) setPage(page); }).catch(error => { if (!controller.signal.aborted && version === epoch.current) setError(message(error)); }).finally(() => { if (version === epoch.current) setBusy(false); });
    return () => { epoch.current++; controller.abort(); };
  }, [api, query]);
  function toggle(key: ResourceKey, id: string) { try { onChange(toggleTurnResource(value, key, id)); setError(''); } catch (error) { setError(message(error)); } }
  const count = (['contextNoteIds', 'contextFileIds', 'contextFolderIds', 'contextAssetIds'] as const).reduce((sum, key) => sum + (value[key]?.length ?? 0), 0);
  return <ScrollView style={ui.screen} contentContainerStyle={ui.content} keyboardShouldPersistTaps="handled"><View style={ui.row}><Text style={ui.title}>本轮资料与方法</Text><Action label="完成选择" onPress={onClose} /></View><Text style={ui.caption}>已选 {count}/10 项。文件仅引用提取文本，文件夹仅引用摘要；媒体不等于已识别内容。选择资料不会把回答自动追加到它们。</Text>
    <TextInput accessibilityLabel="搜索参考资料" maxLength={200} value={q} onChangeText={setQ} placeholder="搜索资料" style={ui.input} /><Action label="查找参考资料" disabled={busy} onPress={() => setQuery(q.trim())} />
    <Action label="清空本轮资料与授权" onPress={() => onChange({})} />
    {(['contextNoteIds', 'contextFileIds', 'contextFolderIds', 'contextAssetIds'] as const).map(key => (value[key] ?? []).map(id => <Action key={`${key}:${id}`} label={`移除已选 ${page.items.find(item => item.id === id)?.title ?? folders.find(folder => folder.id === id)?.name ?? id}`} onPress={() => toggle(key, id)} />))}
    {busy && <ActivityIndicator />}{!!error && <Text accessibilityRole="alert" style={ui.error}>{error}</Text>}
    {page.items.map(item => { const key: ResourceKey = item.kind === 'note' ? 'contextNoteIds' : item.kind === 'file' ? 'contextFileIds' : 'contextAssetIds'; return <Action key={`${item.kind}:${item.id}`} label={`${value[key]?.includes(item.id) ? '已选 · ' : ''}${item.title}（${item.kind}）`} onPress={() => toggle(key, item.id)} />; })}
    {page.nextOffset !== null && <Action label="加载更多参考资料" disabled={busy} onPress={() => { if (lock.current) return; const version = epoch.current; lock.current = true; setBusy(true); void api<MaterialPage>(`/api/materials?limit=30&q=${encodeURIComponent(query)}&offset=${page.nextOffset}`).then(next => { if (version === epoch.current) setPage(current => ({ items: [...current.items, ...next.items.filter(item => !current.items.some(row => row.id === item.id && row.kind === item.kind))], nextOffset: next.nextOffset })); }).catch(error => { if (version === epoch.current) setError(message(error)); }).finally(() => { lock.current = false; if (version === epoch.current) setBusy(false); }); }} />}
    <Text style={ui.heading}>参考文件夹</Text>{folders.map(folder => <Action key={folder.id} label={`${value.contextFolderIds?.includes(folder.id) ? '已选 · ' : ''}${folder.name}`} onPress={() => toggle('contextFolderIds', folder.id)} />)}
    <Text style={ui.heading}>个人 Skill</Text><Action label={!value.skillId ? '已选 · 不使用 Skill' : '不使用 Skill'} onPress={() => onChange({ ...value, skillId: null })} />{skills.map(skill => <Action key={skill.id} label={`${value.skillId === skill.id ? '已选 · ' : ''}${skill.name}`} onPress={() => onChange({ ...value, skillId: skill.id })} />)}
    <Action label={value.allowWorkspaceWrites ? '已开启 · 允许本轮云端资料写入（点击关闭）' : '允许本轮云端资料写入（默认关闭）'} onPress={() => onChange({ ...value, allowWorkspaceWrites: !value.allowWorkspaceWrites })} /><Text style={ui.caption}>授权仅绑定本次请求，发送后关闭；失败重试沿用原授权。原件磁盘授权仍需 Desktop 单独确认。</Text>
  </ScrollView>;
}
