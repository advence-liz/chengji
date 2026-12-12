import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { semanticModel, semanticModelFiles } from '../apps/api/src/semantic-search.ts';

const revision = '2c4055b12046f11709e9df2c122e59ffbdc2f900';
const root = 'https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2';
const license = 'https://www.apache.org/licenses/LICENSE-2.0.txt';
const sizes: Record<string, number> = { LICENSE: 11358, 'config.json': 673, 'tokenizer_config.json': 496, 'special_tokens_map.json': 280, 'tokenizer.json': 17082913, 'onnx/model_quantized.onnx': 118308126 };
const manifest = { format: 'ai-notes-semantic-model', version: 1, model: semanticModel, repository: root, revision, license: 'Apache-2.0', licenseSource: 'https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2', files: semanticModelFiles };
async function exists(path: string) { try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } }
async function checksum(path: string, expected: string) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  if (hash.digest('hex') !== expected) throw new Error('离线模型文件校验失败；未覆盖已有模型');
}
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  process.stdout.write('Usage: pnpm exec tsx scripts/prepare-semantic-model.ts [--directory <new-model-directory>] [--from <verified-local-model-directory>]\nDownloads only pinned public model assets and their Apache-2.0 license, never sends personal documents. Existing invalid targets are never overwritten.\n');
} else {
  let temporary: string | undefined;
  try {
    const options: Record<string, string> = {};
    for (let index = 0; index < args.length; index += 2) {
      if (!['--directory', '--from'].includes(args[index]!) || !args[index + 1] || options[args[index]!] !== undefined) throw new Error('无效参数，请使用 --help');
      options[args[index]!] = args[index + 1]!;
    }
    const directory = resolve(options['--directory'] ?? '.data/semantic-model');
    if (await exists(directory)) {
      if (!(await lstat(directory)).isDirectory() || (await lstat(directory)).isSymbolicLink()) throw new Error('模型目录必须为真实目录');
      const saved = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
      if (JSON.stringify(saved) !== JSON.stringify(manifest)) throw new Error('已有模型清单不匹配，未覆盖目标');
      for (const [path, expected] of Object.entries(semanticModelFiles)) await checksum(join(directory, path), expected);
      process.stdout.write(JSON.stringify({ status: 'ready', directory, model: semanticModel, reused: true }) + '\n');
    } else {
      await mkdir(dirname(directory), { recursive: true });
      temporary = join(dirname(directory), `.semantic-model-${randomUUID()}`);
      await mkdir(join(temporary, 'onnx'), { recursive: true, mode: 0o700 });
      const signal = AbortSignal.timeout(300_000);
      for (const [path, expected] of Object.entries(semanticModelFiles)) {
        signal.throwIfAborted();
        const source = options['--from'] && resolve(options['--from'], path);
        let input: Readable;
        if (source && await exists(source)) input = createReadStream(source, { signal });
        else {
          const response = await fetch(path === 'LICENSE' ? license : `${root}/resolve/${revision}/${path}`, { signal });
          if (!response.ok || !response.body) throw new Error('公开模型资产下载失败');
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
        if (size !== sizes[path] || hash.digest('hex') !== expected) throw new Error('固定模型资产的大小或 SHA-256 校验失败');
      }
      await writeFile(join(temporary, 'manifest.json'), JSON.stringify(manifest) + '\n', { flag: 'wx', mode: 0o600, signal });
      if (await exists(directory)) throw new Error('目标目录已由另一进程建立，未覆盖目标');
      await rename(temporary, directory); temporary = undefined;
      process.stdout.write(JSON.stringify({ status: 'ready', directory, model: semanticModel, bytes: Object.values(sizes).reduce((sum, size) => sum + size, 0), reused: false }) + '\n');
    }
  } catch {
    process.stderr.write('离线语义模型准备未完成：请检查参数、公开下载可达性、磁盘与校验；已有目录未覆盖。\n');
    process.exitCode = 1;
  } finally { if (temporary) await rm(temporary, { recursive: true, force: true }); }
}
