import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { PersonalMemory } from '../../../packages/core/src/index.ts';
import type { ConversationApi } from './conversation-state.ts';
import { deletePersonalMemory, memoryDraftError, savePersonalMemory } from './memory-state.ts';

const colors = { paper: '#fbfcfd', ink: '#24394a', muted: '#647887', accent: '#126c65', line: '#d7e0e6', surface: '#f0f2f8', danger: '#a83a42', white: '#ffffff' };
function Action({ label, onPress, disabled = false, primary = false }: { label: string; onPress(): void; disabled?: boolean; primary?: boolean }) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={[styles.action, primary && styles.primary, disabled && styles.disabled]}><Text style={[styles.actionText, primary && styles.primaryText]}>{label}</Text></Pressable>;
}
const errorMessage = (error: unknown) => error instanceof Error ? error.message : '操作未完成，请重试';

type Props = { visible: boolean; api: ConversationApi; onClose(): void };
export function PersonalMemoriesScreen({ visible, api, onClose }: Props) {
  const [rows, setRows] = useState<PersonalMemory[]>([]);
  const [editing, setEditing] = useState<PersonalMemory | null>(null);
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [deleting, setDeleting] = useState<PersonalMemory | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const mounted = useRef(true);
  const currentVisible = useRef(visible);
  currentVisible.current = visible;
  const epoch = useRef(0);
  const lock = useRef(false);
  const draft = { key, value };
  const dirty = editing ? key !== editing.key || value !== editing.value : !!key || !!value;
  const latest = editing ? rows.find((item) => item.id === editing.id) : undefined;

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; epoch.current++; }; }, []);
  const load = useCallback(async () => {
    if (lock.current) return;
    lock.current = true;
    const token = ++epoch.current;
    setLoading(true); setError(''); setDeleting(null);
    try {
      const saved = await api<PersonalMemory[]>('/api/memories');
      if (mounted.current && currentVisible.current && token === epoch.current) setRows(saved);
    } catch (error) { if (mounted.current && currentVisible.current && token === epoch.current) setError(errorMessage(error)); }
    finally { lock.current = false; if (mounted.current) setLoading(false); }
  }, [api]);
  useEffect(() => {
    if (visible) void load();
    else { epoch.current++; setDeleting(null); }
  }, [visible, load]);
  function edit(item: PersonalMemory) {
    if (lock.current) return;
    if (dirty) { setError('当前草稿仍保留，请先确认保存或取消当前修改，再编辑另一条记忆。'); return; }
    setEditing(item); setKey(item.key); setValue(item.value); setDeleting(null); setError(''); setStatus('');
  }
  function reset() { setEditing(null); setKey(''); setValue(''); setError(''); }
  async function save() {
    if (lock.current || memoryDraftError(draft)) return;
    lock.current = true;
    const token = ++epoch.current;
    setBusy(true); setError(''); setStatus(''); setDeleting(null);
    try {
      const saved = await savePersonalMemory(api, draft, editing);
      if (mounted.current && currentVisible.current && token === epoch.current) {
        setRows((items) => [saved, ...items.filter((item) => item.id !== saved.id)]);
        reset(); setStatus('已保存，可用于后续对话。');
      }
    } catch (error) { if (mounted.current && currentVisible.current && token === epoch.current) setError(`${errorMessage(error)}。当前草稿仍保留，没有覆盖云端记忆。`); }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  }
  async function remove(item: PersonalMemory) {
    if (lock.current || deleting?.id !== item.id) return;
    lock.current = true;
    const token = ++epoch.current;
    setBusy(true); setError(''); setStatus('');
    try {
      await deletePersonalMemory(api, item);
      if (mounted.current && currentVisible.current && token === epoch.current) {
        setRows((items) => items.filter((row) => row.id !== item.id)); setDeleting(null);
        if (editing?.id === item.id) reset();
        setStatus('已删除这条个人记忆，后续对话不再读取它；历史消息不会被删除。');
      }
    } catch (error) { if (mounted.current && currentVisible.current && token === epoch.current) { setDeleting(null); setError(`${errorMessage(error)}。未强制删除，请刷新列表后重新确认。`); } }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  }
  if (!visible) return null;
  return <View style={styles.screen}>
    <View style={styles.header}><Text style={styles.heading}>个人记忆</Text><Action label="返回对话" disabled={busy || loading} onPress={() => { if (!lock.current) onClose(); }} /></View>
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
      <Text style={styles.notice}>助手会在回复完成后自动维护个人记忆；你可以在这里查看、编辑或删除。请勿保存密码、访问令牌或密钥。</Text>
      <Text style={styles.section}>{editing ? '编辑个人记忆' : '添加个人记忆'}</Text>
      <Text style={styles.caption}>例如“出发地：上海”或“行程偏好：每天最多安排两处景点”。</Text>
      <TextInput accessibilityLabel="个人记忆名称" placeholder="名称，例如行程偏好" value={key} onChangeText={setKey} maxLength={80} editable={!busy && !loading} style={styles.input} />
      <TextInput accessibilityLabel="个人记忆内容" placeholder="你希望以后对话参考的内容" value={value} onChangeText={setValue} maxLength={1000} multiline textAlignVertical="top" editable={!busy && !loading} style={[styles.input, styles.editor]} />
      {editing && <Text style={styles.caption}>正在编辑版本 {editing.revision}。发生冲突时会保留草稿，不会自动覆盖新版本。</Text>}
      <Action label={busy ? '处理中…' : editing ? '确认更新记忆' : '确认记住'} primary disabled={busy || loading || !!memoryDraftError(draft) || (!!editing && !dirty)} onPress={() => void save()} />
      {(editing || dirty) && <Action label={editing ? '取消编辑' : '清空未保存内容'} disabled={busy || loading} onPress={reset} />}
      {editing && latest && latest.revision !== editing.revision && <Action label="加载最新版本（放弃当前草稿）" disabled={busy || loading} onPress={() => { setEditing(latest); setKey(latest.key); setValue(latest.value); setError(''); }} />}
      {!!error && <Text selectable accessibilityRole="alert" style={styles.error}>{error}</Text>}
      {!!status && <Text accessibilityLiveRegion="polite" style={styles.success}>{status}</Text>}
      <View style={styles.header}><Text style={styles.section}>已保存的记忆（{rows.length}）</Text><Action label="刷新个人记忆" disabled={busy || loading} onPress={() => void load()} /></View>
      {loading && <ActivityIndicator accessibilityLabel="正在读取个人记忆" color={colors.accent} />}
      {!loading && !rows.length && <Text style={styles.caption}>还没有个人记忆。助手会自动记录你明确表达的长期偏好，你也可以在这里手动添加。</Text>}
      {rows.map((item) => <View key={item.id} style={styles.memory}>
        <Text selectable style={styles.memoryKey}>{item.key}</Text><Text selectable style={styles.body}>{item.value}</Text><Text style={styles.caption}>版本 {item.revision}</Text>
        <View style={styles.header}><Action label={`编辑记忆：${item.key}`} disabled={busy || loading} onPress={() => edit(item)} /><Action label={`删除记忆：${item.key}`} disabled={busy || loading} onPress={() => { if (!lock.current) { setDeleting(item); setError(''); } }} /></View>
        {deleting?.id === item.id && <View style={styles.confirmation}>
          <Text style={styles.body}>删除“{deleting.key}”？后续对话将不再使用这条记忆，既有聊天记录仍然保留。</Text>
          <View style={styles.header}><Action label="取消删除记忆" disabled={busy} onPress={() => setDeleting(null)} /><Action label="确认删除记忆" disabled={busy} onPress={() => void remove(deleting)} /></View>
        </View>}
      </View>)}
    </ScrollView>
  </View>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.paper }, header: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10, paddingHorizontal: 16, paddingVertical: 8 }, heading: { color: colors.accent, fontSize: 24, fontWeight: '700' }, section: { color: colors.ink, fontSize: 19, fontWeight: '600' }, content: { padding: 16, gap: 14, paddingBottom: 32 }, notice: { padding: 14, backgroundColor: colors.surface, color: colors.accent, lineHeight: 24 }, caption: { color: colors.muted, fontSize: 13, lineHeight: 21 },
  action: { minHeight: 44, paddingVertical: 10, paddingHorizontal: 14, justifyContent: 'center', alignItems: 'center', backgroundColor: colors.surface, borderRadius: 8 }, actionText: { color: colors.ink, fontSize: 14, fontWeight: '600' }, primary: { backgroundColor: colors.accent }, primaryText: { color: colors.white }, disabled: { opacity: 0.45 }, input: { padding: 12, color: colors.ink, backgroundColor: colors.white, borderColor: colors.line, borderWidth: 1, borderRadius: 8, fontSize: 16, lineHeight: 24 }, editor: { minHeight: 104 },
  memory: { borderTopColor: colors.line, borderTopWidth: 1, paddingVertical: 16, gap: 10 }, memoryKey: { color: colors.ink, fontSize: 17, fontWeight: '600' }, body: { color: colors.ink, fontSize: 16, lineHeight: 26 }, error: { color: colors.danger, lineHeight: 23 }, success: { color: colors.accent, lineHeight: 23 }, confirmation: { backgroundColor: colors.surface, padding: 12, gap: 12, borderRadius: 8 },
});
