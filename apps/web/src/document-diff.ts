type DiffLine = { kind: 'same' | 'removed' | 'added'; text: string };

export function diffLines(before: string, after: string): DiffLine[] {
  const oldLines = before ? before.split('\n') : [];
  const newLines = after ? after.split('\n') : [];
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix && oldLines[oldLines.length - suffix - 1] === newLines[newLines.length - suffix - 1]) suffix++;
  return [
    ...oldLines.slice(0, prefix).map((text): DiffLine => ({ kind: 'same', text })),
    ...oldLines.slice(prefix, oldLines.length - suffix).map((text): DiffLine => ({ kind: 'removed', text })),
    ...newLines.slice(prefix, newLines.length - suffix).map((text): DiffLine => ({ kind: 'added', text })),
    ...oldLines.slice(oldLines.length - suffix).map((text): DiffLine => ({ kind: 'same', text })),
  ];
}
