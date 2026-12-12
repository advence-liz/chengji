import { appendFileSync } from 'node:fs';
import { relative, sep } from 'node:path';
let input = '';
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  const event = JSON.parse(input);
  const file = relative(process.argv[3], event.file_path);
  if (file.startsWith(`..${sep}`) || file === '..') return;
  appendFileSync(process.argv[2], JSON.stringify({ file: file.split(sep).join('/'), reason: event.load_reason,
    ...(event.trigger_file_path ? { trigger: relative(process.argv[3], event.trigger_file_path).split(sep).join('/') } : {}) }) + '\n');
});
