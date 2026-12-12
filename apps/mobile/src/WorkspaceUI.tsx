import { Pressable, StyleSheet, Text } from 'react-native';

export function Action({ label, onPress, disabled = false }: { label: string; onPress(): void; disabled?: boolean }) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={[ui.action, disabled && ui.disabled]}><Text style={ui.actionText}>{label}</Text></Pressable>;
}
export const message = (error: unknown) => error instanceof Error ? error.message : '操作未完成，请重试';
export const ui = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#fbfcfd' }, content: { padding: 16, gap: 12, paddingBottom: 40 }, row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
  title: { fontSize: 24, fontWeight: '700', color: '#126c65' }, heading: { fontSize: 17, fontWeight: '600', color: '#24394a' }, body: { fontSize: 15, lineHeight: 24, color: '#24394a' }, caption: { fontSize: 12, lineHeight: 19, color: '#647887' },
  input: { borderWidth: 1, borderColor: '#d7e0e6', backgroundColor: '#ffffff', borderRadius: 8, padding: 12, color: '#24394a', fontSize: 15 }, card: { borderWidth: 1, borderColor: '#d7e0e6', borderRadius: 10, padding: 12, gap: 10 },
  action: { minHeight: 44, justifyContent: 'center', padding: 12, borderRadius: 8, backgroundColor: '#f0f2f8' }, actionText: { color: '#126c65', fontWeight: '600' }, disabled: { opacity: 0.45 }, error: { color: '#a83a42', lineHeight: 23 },
});
