import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { transcriptionModel, transcriptionModelFiles, transcriptionModelRepository, transcriptionModelRevision } from '../apps/api/src/transcription.ts';

const license = 'https://raw.githubusercontent.com/openai/whisper/main/LICENSE';
const sizes: Record<string, number> = {
  LICENSE: 1063,
  'config.json': 2232,
  'generation_config.json': 3837,
  'preprocessor_config.json': 339,
  'tokenizer.json': 2480466,
  'tokenizer_config.json': 282683,
  'special_tokens_map.json': 2194,
  'added_tokens.json': 2082,
  'normalizer.json': 52666,
  'merges.txt': 493869,
  'vocab.json': 1036584,
  'quant_config.json': 2840,
  'onnx/encoder_model_quantized.onnx': 92324809,
  'onnx/decoder_model_merged_quantized.onnx': 156780950,
};
const manifest = { format: 'ai-notes-transcription-model', version: 1, model: transcriptionModel, repository: transcriptionModelRepository, revision: transcriptionModelRevision, license: 'MIT', licenseSource: 'https://github.com/openai/whisper', files: transcriptionModelFiles };
async function exists(path: string) { try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } }
async function checksum(path: string, expected: string) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  if (hash.digest('hex') !== expected) throw new Error('离线转写模型文件校验失败；未覆盖已有模型');
}
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  process.stdout.write('Usage: pnpm exec tsx scripts/prepare-transcription-model.ts [--directory <new-model-directory>] [--from <verified-local-model-directory>] [--replace]\nDownloads only pinned public Whisper model assets and their MIT license, never sends personal audio. Existing directories are verified and reused; mismatched targets require --replace and are replaced only after the new copy verifies.\n');
} else {
  let temporary: string | undefined;
  try {
    const options: Record<string, string> = {};
    let replace = false;
    for (let index = 0; index < args.length;) {
      if (args[index] === '--replace') { replace = true; index += 1; continue; }
      if (!['--directory', '--from'].includes(args[index]!) || !args[index + 1] || options[args[index]!] !== undefined) throw new Error('无效参数，请使用 --help');
      options[args[index]!] = args[index + 1]!;
      index += 2;
    }
    const directory = resolve(options['--directory'] ?? '.data/whisper-model');
    let replaceable = false;
    if (await exists(directory)) {
      if (!(await lstat(directory)).isDirectory() || (await lstat(directory)).isSymbolicLink()) throw new Error('模型目录必须为真实目录');
      let matches = false;
      try {
        const saved = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
        if (JSON.stringify(saved) === JSON.stringify(manifest)) {
          for (const [path, expected] of Object.entries(transcriptionModelFiles)) await checksum(join(directory, path), expected);
          matches = true;
        }
      } catch { /* Mismatched or incomplete targets are replaced only with --replace. */ }
      if (matches) {
        process.stdout.write(JSON.stringify({ status: 'ready', directory, model: transcriptionModel, reused: true }) + '\n');
      } else if (!replace) {
        throw new Error('已有模型清单不匹配，未覆盖目标；如确认升级请使用 --replace');
      } else replaceable = true;
    }
    if (!(await exists(directory)) || replaceable) {
      await mkdir(dirname(directory), { recursive: true });
      temporary = join(dirname(directory), `.whisper-model-${randomUUID()}`);
      await mkdir(join(temporary, 'onnx'), { recursive: true, mode: 0o700 });
      const signal = AbortSignal.timeout(300_000);
      for (const [path, expected] of Object.entries(transcriptionModelFiles)) {
        signal.throwIfAborted();
        const source = options['--from'] && resolve(options['--from'], path);
        let input: Readable;
        if (source && await exists(source)) input = createReadStream(source, { signal });
        else {
          const url = path === 'LICENSE' ? license : `${transcriptionModelRepository}/resolve/${transcriptionModelRevision}/${path}`;
          const response = await fetch(url, { signal });
          if (!response.ok || !response.body) throw new Error('公开转写模型资产下载失败');
          input = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
        }
        let size = 0;
        const hash = createHash('sha256');
        const inspect = new Transform({ transform(chunk: Buffer, _encoding, callback) {
          size += chunk.length;
          if (size > sizes[path]!) { callback(new Error('模型资产超过固定大小')); return; }
          hash.update(chunk); callback(null, chunk);
        } });
        await pipeline(input, inspect, createWriteStream(join(temporary, path), { flags: 'wx', mode: 0o600 }), { signal });
        if (size !== sizes[path] || hash.digest('hex') !== expected) throw new Error('固定转写模型资产的大小或 SHA-256 校验失败');
      }
      await writeFile(join(temporary, 'manifest.json'), JSON.stringify(manifest) + '\n', { flag: 'wx', mode: 0o600, signal });
      if (await exists(directory)) {
        if (!replace) throw new Error('目标目录已由另一进程建立，未覆盖目标');
        const backup = join(dirname(directory), `.whisper-model-old-${randomUUID()}`);
        await rename(directory, backup);
        try {
          await rename(temporary, directory); temporary = undefined;
          await rm(backup, { recursive: true, force: true });
        } catch (error) {
          if (!(await exists(directory))) await rename(backup, directory).catch(() => undefined);
          throw error;
        }
      } else {
        await rename(temporary, directory); temporary = undefined;
      }
      process.stdout.write(JSON.stringify({ status: 'ready', directory, model: transcriptionModel, bytes: Object.values(sizes).reduce((sum, size) => sum + size, 0), reused: false }) + '\n');
    }
  } catch {
    process.stderr.write('离线转写模型准备未完成：请检查参数、公开下载可达性、磁盘与校验；已有目录未覆盖。\n');
    process.exitCode = 1;
  } finally { if (temporary) await rm(temporary, { recursive: true, force: true }); }
}
