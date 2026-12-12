import { useEffect, useState } from 'react';
import { Image, Pressable, Text, View, StyleSheet } from 'react-native';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { privateMediaPath, type DocumentNode } from './document.ts';
import { fetchPrivateMedia, type LocalMedia } from './client.ts';
import { File, Paths } from 'expo-file-system';
import { fetch as expoFetch } from 'expo/fetch';

type Source = { uri: string; headers?: Record<string, string> };
function AudioPreview({ source, title, active }: { source: Source; title: string; active: boolean }) {
  const player = useAudioPlayer(source);
  const status = useAudioPlayerStatus(player);
  useEffect(() => { if (!active) player.pause(); }, [active, player]);
  if (status.error) return <Text accessibilityRole="alert">音频加载失败，请检查会话或重新打开笔记。</Text>;
  return <View style={styles.card}><Text style={styles.text}>{title}</Text><Pressable accessibilityRole="button" accessibilityLabel={`${status.playing ? '暂停' : '播放'} ${title}`} disabled={!active || !status.isLoaded} onPress={() => { if (status.playing) player.pause(); else { if (status.didJustFinish) void player.seekTo(0).then(() => player.play()); else player.play(); } }} style={styles.play}><Text>{status.playing ? '暂停' : status.isLoaded ? '播放音频' : '正在加载音频…'}</Text></Pressable><Text>{Math.floor(status.currentTime)} / {Math.floor(status.duration)} 秒</Text></View>;
}
export function MediaPreview({ node, baseURL, getCookie, local, active = true }: { node?: DocumentNode; baseURL: string; getCookie(): string | Promise<string>; local?: LocalMedia; active?: boolean }) {
  const [source, setSource] = useState<Source>();
  const [error, setError] = useState('');
  const path = privateMediaPath(node?.attrs?.src);
  useEffect(() => {
    let current = true; setSource(undefined); setError('');
    const controller = new AbortController();
    let cache: File | undefined;
    if (local) setSource({ uri: local.uri });
    else if (path) {
      const kind = node?.type === 'image' ? 'image' : 'audio';
      void fetchPrivateMedia(baseURL, path, kind, getCookie, expoFetch, (extension) => {
        // AVFoundation rejects valid local audio when its container extension is lost.
        const target = new File(Paths.cache, `private-preview-${Date.now()}-${Math.random().toString(36).slice(2)}${extension}`);
        cache = target;
        target.create(); const writer = target.writableStream().getWriter();
        return { write: (bytes) => writer.write(bytes), close: () => writer.close(), abort: () => writer.abort() };
      }, controller.signal).then(() => { if (current && cache) setSource({ uri: cache.uri }); }).catch((error: unknown) => { if (cache?.exists) cache.delete(); if (current) setError(error instanceof Error ? error.message : '媒体加载失败'); });
    } else setError('媒体地址不安全，已阻止加载');
    return () => { current = false; controller.abort(); if (cache?.exists) cache.delete(); };
  }, [path, local, baseURL, getCookie, node?.type]);
  const title = local?.name ?? String(node?.attrs?.title ?? node?.attrs?.alt ?? (node?.type === 'image' ? '图片' : '音频'));
  if (error) return <Text accessibilityRole="alert">{error}</Text>;
  if (!source) return <Text>正在读取媒体…</Text>;
  return local?.mime.startsWith('image/') || node?.type === 'image' ? <View style={styles.card}><Text style={styles.text}>{title}</Text><Image accessibilityLabel={title} source={{ ...source, cache: 'reload' }} resizeMode="contain" style={styles.image} onError={(event) => { const detail = event.nativeEvent.error; const status = detail.match(/\b[45]\d{2}\b/)?.[0]; const kind = /decode|format/i.test(detail) ? '（解码失败）' : /cleartext/i.test(detail) ? '（网络安全策略）' : status ? `（HTTP ${status}）` : ''; setError(`图片加载失败${kind}，请检查会话或重新打开笔记`); }} /></View> : <AudioPreview key={source.uri} source={source} title={title} active={active} />;
}
const styles = StyleSheet.create({ card: { padding: 12, borderWidth: 1, borderColor: '#d7e0e6', borderRadius: 8, gap: 8 }, text: { color: '#24394a' }, image: { width: '100%', height: 210 }, play: { backgroundColor: '#f0f2f8', padding: 14, borderRadius: 8 } });
