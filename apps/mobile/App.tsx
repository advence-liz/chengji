import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, AppState, BackHandler, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import * as SecureStore from 'expo-secure-store';
import { createAuthClient } from 'better-auth/react';
import { expoClient } from '@better-auth/expo/client';
import { documentToText, isPlainDocument, mediaNodes, normalizeServiceUrl, storagePrefixFor, textToDocument, type Note } from './src/document.ts';
import * as ImagePicker from 'expo-image-picker';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { fetch as expoFetch } from 'expo/fetch';
import { AudioModule, RecordingPresets, setAudioModeAsync, useAudioRecorder, useAudioRecorderState } from 'expo-audio';
import { createApi, loadProviders, saveNoteDraft, validateUpload, type Asset, type LocalMedia, type Providers } from './src/client.ts';
import { MediaPreview } from './src/MediaPreview.tsx';
import { ConversationScreen } from './src/ConversationScreen.tsx';
import { MaterialsScreen } from './src/MaterialsScreen.tsx';

const colors = { paper: '#fbfcfd', ink: '#24394a', muted: '#647887', accent: '#126c65', line: '#d7e0e6', surface: '#f0f2f8', danger: '#a83a42', white: '#ffffff' };
function Button({ label, onPress, disabled = false, secondary = false }: { label: string; onPress(): void; disabled?: boolean; secondary?: boolean }) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={[styles.button, secondary && styles.secondary, disabled && styles.disabled]}><Text style={[styles.buttonText, secondary && styles.secondaryText]}>{label}</Text></Pressable>;
}
function message(error: unknown): string { return error instanceof Error ? error.message : '操作未完成，请重试'; }

export default function App() {
  const [address, setAddress] = useState('');
  const [baseURL, setBaseURL] = useState<string>();
  const [error, setError] = useState('');
  const [connecting, setConnecting] = useState(false);
  useEffect(() => { void SecureStore.getItemAsync('ainotes-service-address').then((saved) => { if (saved) setAddress(saved); }).catch(() => setError('无法读取上次地址，请重新填写')); }, []);
  async function connect() {
    setConnecting(true); setError('');
    try { const url = normalizeServiceUrl(address, __DEV__); await SecureStore.setItemAsync('ainotes-service-address', url); setBaseURL(url); }
    catch (error) { setError(message(error)); } finally { setConnecting(false); }
  }
  return <SafeAreaProvider><SafeAreaView style={styles.screen}><StatusBar style="dark" /><KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    {baseURL ? <Workspace key={baseURL} baseURL={baseURL} disconnect={() => setBaseURL(undefined)} /> : <ScrollView contentContainerStyle={styles.setup} keyboardShouldPersistTaps="handled">
      <Text style={styles.brand}>AI Notes</Text><Text style={styles.title}>把随手记下的，留在自己的笔记里。</Text>
      <Text style={styles.body}>连接你自己的云服务。账号和笔记不会发送到项目之外的默认服务。</Text>
      <Text style={styles.label}>服务地址</Text><TextInput accessibilityLabel="服务地址" style={styles.input} value={address} onChangeText={setAddress} autoCapitalize="none" autoCorrect={false} keyboardType="url" placeholder="https://你的笔记服务域名" />
      <Button label={connecting ? '连接中…' : '连接我的服务'} disabled={connecting} onPress={() => void connect()} />
      <Text style={styles.caption}>真机请填写可访问的 HTTPS 根地址。开发时 iOS 模拟器可用 http://127.0.0.1:4317，Android 模拟器可用 http://10.0.2.2:4317；真机的 127.0.0.1 指向手机自身。</Text>
      {!!error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
    </ScrollView>}
  </KeyboardAvoidingView></SafeAreaView></SafeAreaProvider>;
}

function Workspace({ baseURL, disconnect }: { baseURL: string; disconnect(): void }) {
  const auth = useMemo(() => createAuthClient({ baseURL, plugins: [expoClient({ scheme: 'ainotes', storagePrefix: storagePrefixFor(baseURL), storage: SecureStore })] }), [baseURL]);
  const [user, setUser] = useState<{ name: string; email: string }>();
  const [email, setEmail] = useState(''); const [password, setPassword] = useState(''); const [name, setName] = useState(''); const [register, setRegister] = useState(false);
  const [busy, setBusy] = useState(false); const [status, setStatus] = useState(''); const [error, setError] = useState('');
  const [notes, setNotes] = useState<Note[]>([]); const [note, setNote] = useState<Note>();
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [materialsOpen, setMaterialsOpen] = useState(false);
  const [title, setTitle] = useState(''); const [text, setText] = useState(''); const [addition, setAddition] = useState('');
  const [pending, setPending] = useState<{ file: LocalMedia; asset?: Asset }[]>([]);
  const pendingRef = useRef(pending); pendingRef.current = pending;
  const lock = useRef(false);
  const noteId = useRef(note?.id); noteId.current = note?.id;
  const [recording, setRecording] = useState(false);
  const recorder = useAudioRecorder({ ...RecordingPresets.HIGH_QUALITY, directory: 'document' });
  const recorderState = useAudioRecorderState(recorder);
  const [providers, setProviders] = useState<Providers>();
  const [providerError, setProviderError] = useState('');
  const [providerAttempt, setProviderAttempt] = useState(0);
  const plain = note ? isPlainDocument(note.document) : true;
  const dirty = !!note && (pending.length > 0 || title !== note.title || (plain ? text !== documentToText(note.document).replace(/\n$/, '') : !!addition));
  async function run(action: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(''); setStatus('');
    try { await action(); } catch (error) { setError(message(error)); } finally { lock.current = false; setBusy(false); }
  }
  const getCookie = useCallback(() => auth.getCookie(), [auth]);
  const api = useMemo(() => createApi(baseURL, getCookie, expoFetch as typeof fetch), [baseURL, getCookie]);
  useEffect(() => {
    let current = true; setProviders(undefined); setProviderError('');
    void loadProviders(api).then((value) => { if (current) setProviders(value); }).catch((error: unknown) => { if (current) setProviderError(`登录方式加载失败：${message(error)}`); });
    return () => { current = false; };
  }, [api, providerAttempt]);
  useEffect(() => {
    let current = true;
    setBusy(true);
    void auth.getSession().then((session) => { if (!current) return; if (session.error) setError(session.error.message ?? '无法恢复会话'); else if (session.data) setUser(session.data.user); }).catch((error: unknown) => { if (current) setError(message(error)); }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [auth]);
  useEffect(() => {
    if (!user) return;
    let current = true;
    void api<Note[]>('/api/notes').then((rows) => { if (current) setNotes(rows); }).catch((error: unknown) => { if (current) setError(message(error)); });
    return () => { current = false; };
  }, [user, api]);
  async function authenticate() {
    if (password.length < 10) throw new Error('密码至少 10 位');
    const result = register ? await auth.signUp.email({ name: name.trim() || '我的笔记', email: email.trim(), password }) : await auth.signIn.email({ email: email.trim(), password });
    if (result.error) throw new Error(result.error.message ?? '登录失败，请检查账号信息');
    const session = await auth.getSession();
    if (!session.data) throw new Error('未建立会话，请检查服务端 Expo 插件与受信任来源配置');
    setPassword(''); setUser(session.data.user);
  }
  function addLocal(uri: string, name: string, mime?: string | null, expectedSize?: number) {
    const extension = name.split('.').pop()?.toLowerCase();
    const types: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', webm: 'audio/webm' };
    const size = new File(uri).size;
    const file = validateUpload({ uri, name, mime: mime ?? types[extension ?? ''] ?? '', size: size || expectedSize || 0 });
    setPending((rows) => [...rows, { file }]);
  }
  async function pick(kind: 'image' | 'audio') {
    if (recording) throw new Error('请先停止录音');
    if (pending.length >= 10) throw new Error('请先保存当前附件，再继续添加');
    if (kind === 'image') {
      const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsEditing: false, quality: 1 });
      if (!result.canceled) { const file = result.assets[0]; addLocal(file.uri, file.fileName ?? 'photo.jpg', file.mimeType, file.fileSize); }
    } else {
      // Android's picker cache is outside Expo Go's experience sandbox; keep the granted content URI.
      const result = await DocumentPicker.getDocumentAsync({ type: 'audio/*', copyToCacheDirectory: Platform.OS !== 'android', multiple: false });
      if (!result.canceled) { const file = result.assets[0]; addLocal(file.uri, file.name, file.mimeType, file.size); }
    }
  }
  async function startRecording() {
    if (pending.length >= 10) throw new Error('请先保存当前附件，再继续录音');
    const permission = await AudioModule.requestRecordingPermissionsAsync();
    if (!permission.granted) throw new Error('需要麦克风权限才能录音；也可以添加已有音频文件');
    await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
    await recorder.prepareToRecordAsync(); recorder.record(); setRecording(true);
  }
  const stopping = useRef(false);
  const stopRecording = useCallback(async () => {
    if (stopping.current) return;
    stopping.current = true;
    try {
      if (recorder.isRecording) await recorder.stop();
      // Never clear the recording state or navigate away until its URI is retained.
      if (!recorder.uri) throw new Error('未取得录音文件，请重试停止录音');
      const uri = recorder.uri;
      setPending((rows) => rows.some((row) => row.file.uri === uri) ? rows : [...rows, { file: { uri, name: `录音-${Date.now()}.m4a`, mime: 'audio/mp4', size: new File(uri).size } }]);
      try { await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true }); }
      finally { setRecording(false); }
    } finally { stopping.current = false; }
  }, [recorder]);
  useEffect(() => {
    if (!recording) return;
    const stop = () => { void stopRecording().catch((error: unknown) => setError(message(error))); };
    const timer = setTimeout(stop, 10 * 60 * 1000);
    const subscription = AppState.addEventListener('change', (state) => { if (state !== 'active') stop(); });
    return () => { clearTimeout(timer); subscription.remove(); };
  }, [recording, stopRecording]);
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (recording || busy || dirty) { Alert.alert(recording ? '请先停止录音' : '请先保存草稿', '当前内容仍保留，请使用界面的返回按钮。'); return true; }
      return false;
    });
    return () => subscription.remove();
  }, [recording, busy, dirty]);
  function chooseNote(value: Note) {
    if (lock.current && noteId.current) return;
    if (recording) { setError('请先停止录音，录音不会被自动丢弃'); return; }
    const open = () => { noteId.current = value.id; setNote(value); setTitle(value.title); setText(documentToText(value.document).replace(/\n$/, '')); setAddition(''); setPending([]); setStatus(''); setError(''); };
    if (dirty) Alert.alert('离开未保存的草稿？', '附件和文字尚未保存。', [{ text: '继续编辑', style: 'cancel' }, { text: '保存并打开', onPress: () => void run(async () => { await save(); open(); }) }, { text: '放弃草稿', style: 'destructive', onPress: open }]); else open();
  }
  async function save() {
    if (!note) return;
    if (recording) throw new Error('请先停止录音再保存');
    const updated = await saveNoteDraft({ note, title, text, addition, pending: pendingRef.current }, api, () => noteId.current, (index, asset) => {
      pendingRef.current = pendingRef.current.map((item, i) => i === index ? { ...item, asset } : item);
      setPending(pendingRef.current);
    }, (file) => new File(file.uri));
    setNote(updated); setTitle(updated.title); setText(documentToText(updated.document).replace(/\n$/, '')); setAddition(''); setPending([]);
    setNotes((rows) => [updated, ...rows.filter((row) => row.id !== updated.id)]); setStatus('已保存到你的云服务');
  }
  function leave(action: () => void | Promise<void>) {
    if (recording) { setError('请先停止录音，录音不会被自动丢弃'); return; }
    if (lock.current) return;
    const depart = () => void run(async () => { await action(); });
    if (dirty) Alert.alert('离开未保存的草稿？', '请先保存或复制内容。', [{ text: '继续编辑', style: 'cancel' }, { text: '保存并离开', onPress: () => void run(async () => { await save(); await action(); }) }, { text: '放弃草稿并离开', style: 'destructive', onPress: depart }]); else depart();
  }
  function openAssistant() {
    if (recording) { setError('请先停止录音'); return; }
    if (dirty) Alert.alert('先保存笔记再对话？', 'AI 只会参考云端已保存的内容。你的草稿仍保留在这里。', [{ text: '继续编辑', style: 'cancel' }, { text: '保存并打开助手', onPress: () => void run(async () => { await save(); setAssistantOpen(true); }) }]);
    else setAssistantOpen(true);
  }
  async function authenticateGithub() {
    const result = await auth.signIn.social({ provider: 'github', callbackURL: 'ainotes://auth/callback' });
    if (result.error) throw new Error(result.error.message ?? 'GitHub 登录失败');
    const session = await auth.getSession();
    if (!session.data) throw new Error('GitHub 登录未完成或已取消，请重试。原生回调需要安装支持 ainotes 协议的开发版应用。');
    setUser(session.data.user);
  }
  if (!user) return <ScrollView contentContainerStyle={styles.setup} keyboardShouldPersistTaps="handled">
    <Text style={styles.brand}>AI Notes</Text><Text style={styles.title}>{register && providers?.emailPassword ? '创建自己的笔记账号' : '回到你的笔记'}</Text><Text style={styles.caption}>{baseURL}</Text>
    {!providers && !providerError && <><ActivityIndicator /><Text>正在加载登录方式…</Text></>}
    {!!providerError && <><Text accessibilityRole="alert" style={styles.error}>{providerError}</Text><Button label="重试加载登录方式" secondary disabled={busy} onPress={() => setProviderAttempt((value) => value + 1)} /></>}
    {providers?.github && <><Button label="使用 GitHub 登录" disabled={busy} onPress={() => void run(authenticateGithub)} /><Text style={styles.caption}>使用系统浏览器登录 GitHub，不在应用内嵌网页。回调需安装开发版应用。</Text></>}
    {providers?.emailPassword && <>
      {register && <TextInput accessibilityLabel="名字" style={styles.input} placeholder="名字" value={name} onChangeText={setName} editable={!busy} />}
      <TextInput accessibilityLabel="邮箱" style={styles.input} placeholder="邮箱" autoCapitalize="none" keyboardType="email-address" autoComplete="email" value={email} onChangeText={setEmail} editable={!busy} />
      <TextInput accessibilityLabel="密码（至少10位）" style={styles.input} placeholder="密码（至少 10 位）" secureTextEntry autoCapitalize="none" value={password} onChangeText={setPassword} editable={!busy} />
      <Button label={busy ? '处理中…' : register ? '注册并登录' : '登录'} disabled={busy || !email || !password} onPress={() => void run(authenticate)} />
      <Button label={register ? '已有账号，去登录' : '第一次使用，创建账号'} secondary disabled={busy} onPress={() => setRegister(!register)} />
    </>}
    <Button label="更换服务地址" secondary disabled={busy} onPress={disconnect} />{!!error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
  </ScrollView>;
  return <View style={styles.screen}>{materialsOpen && <MaterialsScreen api={api} baseURL={baseURL} getCookie={getCookie} onClose={() => setMaterialsOpen(false)} onOpenNote={async id => { const saved = await api<Note>(`/api/notes/${id}`); chooseNote(saved); setMaterialsOpen(false); }} />}<ScrollView style={assistantOpen || materialsOpen ? styles.hidden : undefined} contentContainerStyle={styles.workspace} keyboardShouldPersistTaps="handled">
    <View style={styles.header}><Text style={styles.brand}>我的笔记</Text>{busy && <ActivityIndicator color={colors.accent} />}</View><Text style={styles.caption}>{user.email}</Text>
    <Button label="AI 助手" secondary disabled={busy || recording} onPress={openAssistant} />
    <Button label="我的资料库" secondary disabled={busy || recording} onPress={() => setMaterialsOpen(true)} />
    {!note ? <>
      <Button label="新建笔记" disabled={busy} onPress={() => void run(async () => { const created = await api<Note>('/api/notes', { method: 'POST', body: JSON.stringify({ title: '未命名笔记', document: textToDocument('') }) }); setNotes((rows) => [created, ...rows]); chooseNote(created); })} />
      <Button label="刷新列表" secondary disabled={busy} onPress={() => void run(async () => setNotes(await api<Note[]>('/api/notes')))} />
      {!notes.length && <Text style={styles.empty}>还没有笔记。新建一篇，记下旅行想法或会议要点。</Text>}
      {notes.map((value) => <Pressable accessibilityRole="button" key={value.id} disabled={busy} onPress={() => chooseNote(value)} style={styles.noteRow}><Text style={styles.noteTitle}>{value.title}</Text><Text numberOfLines={2} style={styles.preview}>{documentToText(value.document) || '空白笔记'}</Text></Pressable>)}
    </> : <>
      <Button label="返回笔记列表" secondary disabled={busy} onPress={() => leave(() => setNote(undefined))} />
      <Text style={styles.label}>标题</Text><TextInput accessibilityLabel="笔记标题" style={styles.input} maxLength={160} value={title} editable={!busy} onChangeText={setTitle} />
      {plain ? <><Text style={styles.label}>正文</Text><TextInput accessibilityLabel="笔记正文" multiline textAlignVertical="top" style={[styles.input, styles.editor]} editable={!busy} value={text} onChangeText={setText} /></> : <>
        <Text style={styles.notice}>这篇笔记含富文本或附件。可追加文字和媒体，不会覆盖原内容、附件或格式。</Text>
        <Text selectable style={styles.richPreview}>{documentToText(note.document)}</Text><Text style={styles.label}>追加内容</Text><TextInput accessibilityLabel="追加内容" multiline textAlignVertical="top" style={[styles.input, styles.editor]} editable={!busy} value={addition} onChangeText={setAddition} />
      </>}
      {mediaNodes(note.document).map((node, index) => <MediaPreview key={`${note.id}-${note.revision}-${index}`} node={node} baseURL={baseURL} getCookie={getCookie} active={!assistantOpen && !materialsOpen && !recording} />)}
      {pending.map((row, index) => <View key={row.file.uri} style={{ gap: 8 }}><Text style={styles.caption}>待保存附件 {index + 1}{row.asset ? ' · 已上传，等待保存笔记' : ''}</Text><MediaPreview local={row.file} baseURL={baseURL} getCookie={getCookie} active={!assistantOpen && !materialsOpen && !recording} /><Button label={`移除待保存附件 ${index + 1}`} secondary disabled={busy || recording} onPress={() => Alert.alert('移除待保存附件？', '此附件将不再添加到笔记。', [{ text: '保留', style: 'cancel' }, { text: '移除', style: 'destructive', onPress: () => setPending((rows) => rows.filter((_, i) => i !== index)) }])} /></View>)}
      <Button label="添加图片" secondary disabled={busy || recording} onPress={() => void run(() => pick('image'))} />
      <Button label="添加音频文件" secondary disabled={busy || recording} onPress={() => void run(() => pick('audio'))} />
      <Button label={recording ? `停止录音（${Math.floor(recorderState.durationMillis / 1000)} 秒）` : '开始录音'} secondary disabled={busy} onPress={() => void run(recording ? stopRecording : startRecording)} />
      {recording && <Text accessibilityLiveRegion="polite" style={styles.notice}>正在录音，请先停止再保存或离开。最长 10 分钟，切到后台会停止并保留文件。</Text>}
      <Button label={busy ? '保存中…' : '保存到云笔记'} disabled={busy || recording || !dirty || !title.trim()} onPress={() => void run(save)} />
      <Text style={styles.caption}>版本 {note.revision}。此开发入口不支持离线同步；离开前请保存。</Text>
    </>}
    {!!status && <Text accessibilityLiveRegion="polite" style={styles.success}>{status}</Text>}{!!error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
    <Button label="退出账号" secondary disabled={busy} onPress={() => leave(async () => { const result = await auth.signOut(); if (result.error) throw new Error(result.error.message); setAssistantOpen(false); setUser(undefined); setNote(undefined); setNotes([]); setPending([]); })} />
  </ScrollView><ConversationScreen visible={assistantOpen} api={api} referenceNote={note ?? null} onClose={() => setAssistantOpen(false)} onSaved={(saved) => setNotes((rows) => [saved, ...rows.filter((row) => row.id !== saved.id)])} onOpenNote={async (id) => { const saved = await api<Note>(`/api/notes/${id}`); chooseNote(saved); setAssistantOpen(false); }} /></View>;
}
const styles = StyleSheet.create({
  hidden: { display: 'none' }, screen: { flex: 1, backgroundColor: colors.paper }, setup: { padding: 24, paddingTop: 64, gap: 16 }, workspace: { padding: 20, paddingBottom: 48, gap: 14 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }, brand: { fontSize: 22, fontWeight: '700', color: colors.accent }, title: { fontSize: 30, lineHeight: 42, fontWeight: '600', color: colors.ink, marginVertical: 18 },
  body: { color: colors.muted, fontSize: 16, lineHeight: 26 }, caption: { color: colors.muted, fontSize: 13, lineHeight: 22 }, label: { fontSize: 14, color: colors.ink, fontWeight: '600' },
  input: { backgroundColor: colors.white, color: colors.ink, borderColor: colors.line, borderWidth: 1, borderRadius: 8, padding: 13, fontSize: 16 }, editor: { minHeight: 280, lineHeight: 26 },
  button: { backgroundColor: colors.accent, paddingVertical: 14, paddingHorizontal: 18, borderRadius: 8, alignItems: 'center' }, buttonText: { color: colors.white, fontSize: 15, fontWeight: '600' }, secondary: { backgroundColor: colors.surface }, secondaryText: { color: colors.ink }, disabled: { opacity: 0.45 },
  error: { color: colors.danger, fontSize: 14, lineHeight: 23 }, success: { color: colors.accent, lineHeight: 23 }, empty: { marginVertical: 30, color: colors.muted, lineHeight: 26 },
  noteRow: { paddingVertical: 18, borderBottomWidth: 1, borderBottomColor: colors.line }, noteTitle: { fontSize: 18, color: colors.ink, fontWeight: '600', marginBottom: 8 }, preview: { color: colors.muted, lineHeight: 22 }, notice: { padding: 14, color: colors.accent, backgroundColor: colors.surface, lineHeight: 24 }, richPreview: { color: colors.ink, fontSize: 16, lineHeight: 27 },
});
