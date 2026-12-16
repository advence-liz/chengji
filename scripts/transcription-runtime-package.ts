import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';
import { z } from 'zod';
import { transcriptionModel, transcriptionModelFiles } from '../apps/api/src/transcription.ts';
import { copyRuntimeFiles, writeRuntimeLicenses } from './package-desktop.ts';

export const transcriptionAsar = { unpack: '{**/resources/whisper-model/**}' };
export const transcriptionEnvironment = "process.env.AI_NOTES_WHISPER_MODEL_DIR = __packageDirname(__filename).replace(/\\.asar(?=$|[/\\\\])/, '.asar.unpacked') + '/resources/whisper-model';";

const inventoryPath = 'resources/transcription-runtime.json';
const workerPath = 'transcription-worker.mjs';
const licensePath = 'resources/licenses/transcription-runtime.txt';
const modelPrefix = 'resources/whisper-model';
type Target = { platform: string; arch: string };
const host = (): Target => ({ platform: process.platform, arch: process.arch });
const fileSchema = z.object({ path: z.string().min(1).max(240), size: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const inventorySchema = z.object({ version: z.literal(1), platform: z.string(), arch: z.string(), files: z.array(fileSchema).min(1).max(200) }).strict();
async function checksum(path: string) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}
async function packageDirectory(require: NodeJS.Require, name: string) {
  let directory = dirname(await realpath(require.resolve(name)));
  for (;;) {
    try {
      const metadata = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
      if (metadata.name === name) return directory;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`Transcription dependency package not found: ${name}`);
    directory = parent;
  }
}
function allowed(path: string) {
  if ([workerPath, licensePath, `${modelPrefix}/manifest.json`].includes(path)) return true;
  return Object.keys(transcriptionModelFiles).some(file => path === `${modelPrefix}/${file}`);
}
async function verifyModel(directory: string) {
  let manifest: { format?: unknown; version?: unknown; model?: unknown; license?: unknown; files?: Record<string, string> };
  try { manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')); } catch { throw new Error('Invalid transcription model manifest'); }
  if (manifest.format !== 'ai-notes-transcription-model' || manifest.version !== 1 || manifest.model !== transcriptionModel || manifest.license !== 'MIT'
    || !manifest.files || JSON.stringify(Object.entries(manifest.files).sort()) !== JSON.stringify(Object.entries(transcriptionModelFiles).sort())) throw new Error('Invalid transcription model manifest');
  for (const [file, hash] of Object.entries(transcriptionModelFiles)) if (await checksum(join(directory, file)) !== hash) throw new Error('Transcription model checksum mismatch');
}
export async function prepareTranscriptionRuntime(options: { project: string; destination: string; modelDirectory: string; target?: Target }) {
  const target = options.target ?? host();
  const require = createRequire(join(options.project, 'package.json'));
  const transformers = await packageDirectory(require, '@huggingface/transformers');
  const transformersMetadata = JSON.parse(await readFile(join(transformers, 'package.json'), 'utf8'));
  if (transformersMetadata.version !== '3.8.1') throw new Error('Unexpected transcription transformers version');
  const opencc = await packageDirectory(require, 'opencc-js');
  const openccMetadata = JSON.parse(await readFile(join(opencc, 'package.json'), 'utf8'));
  if (openccMetadata.version !== '1.4.2') throw new Error('Unexpected OpenCC version');
  execFileSync(process.execPath, ['--import', 'tsx', join(options.project, 'scripts/prepare-transcription-model.ts'), '--directory', options.modelDirectory], { cwd: options.project, stdio: 'inherit', timeout: 330_000 });
  await verifyModel(options.modelDirectory);
  await mkdir(options.destination, { recursive: true });
  const result = await build({
    entryPoints: [join(options.project, 'apps/api/src/transcription-worker.mjs')], outfile: join(options.destination, workerPath),
    bundle: true, platform: 'node', format: 'esm', target: 'node22', metafile: true, external: ['onnxruntime-node', 'onnxruntime-common'],
    banner: { js: "import { createRequire as __transcriptionRequire } from 'node:module'; const require = __transcriptionRequire(import.meta.url);" },
    plugins: [{ name: 'stub-sharp', setup(build) {
      build.onResolve({ filter: /^sharp$/ }, () => ({ path: 'sharp', namespace: 'stub' }));
      build.onLoad({ filter: /^sharp$/, namespace: 'stub' }, () => ({ contents: "const sharp = () => { throw new Error('Image processing is unavailable in offline transcription'); };\nexport default sharp;", loader: 'js' }));
    } }],
  });
  const inputs = Object.keys(result.metafile.inputs);
  if (inputs.some(input => /(?:sharp|libvips|utils[/\\]image)/.test(input) && !input.startsWith('stub:'))) throw new Error('Offline transcription runtime unexpectedly includes image dependencies');
  const external = Object.values(result.metafile.outputs).flatMap(output => output.imports.filter(input => input.external).map(input => input.path));
  if (external.some(name => !['onnxruntime-node', 'onnxruntime-common'].includes(name) && !name.startsWith('node:') && !['fs', 'path', 'module', 'url'].includes(name))) throw new Error('Unexpected external transcription dependency');
  await writeRuntimeLicenses(inputs, join(options.destination, licensePath));
  const modelFiles = ['manifest.json', ...Object.keys(transcriptionModelFiles)];
  await copyRuntimeFiles(options.modelDirectory, join(options.destination, modelPrefix), modelFiles);
  await verifyModel(join(options.destination, modelPrefix));
  const files = [workerPath, licensePath, ...modelFiles.map(file => `${modelPrefix}/${file}`)];
  const records = [];
  for (const path of files.sort()) {
    if (!allowed(path)) throw new Error('Unexpected transcription runtime output');
    records.push({ path, size: (await lstat(join(options.destination, path))).size, sha256: await checksum(join(options.destination, path)) });
  }
  await writeFile(join(options.destination, inventoryPath), JSON.stringify({ version: 1, ...target, files: records }) + '\n');
  return { files, inputs };
}
export async function stageTranscriptionRuntime(source: string, destination: string, target: Target = host()) {
  if ((await lstat(join(source, inventoryPath))).size > 1024 * 1024) throw new Error('Transcription runtime inventory is too large');
  const inventory = inventorySchema.parse(JSON.parse(await readFile(join(source, inventoryPath), 'utf8')));
  if (inventory.platform !== target.platform || inventory.arch !== target.arch) throw new Error('Transcription runtime native target mismatch');
  const paths = new Set<string>();
  for (const file of inventory.files) {
    if (paths.has(file.path) || !allowed(file.path)) throw new Error('Unsafe or duplicate transcription runtime path');
    paths.add(file.path);
  }
  for (const required of [workerPath, licensePath, `${modelPrefix}/manifest.json`, ...Object.keys(transcriptionModelFiles).map(file => `${modelPrefix}/${file}`)]) {
    if (!paths.has(required)) throw new Error('Incomplete standalone transcription runtime');
  }
  for (const file of inventory.files) {
    await copyRuntimeFiles(source, destination, [file.path]);
    const copied = join(destination, file.path);
    if ((await lstat(copied)).size !== file.size || await checksum(copied) !== file.sha256) throw new Error('Transcription runtime integrity check failed');
  }
  await verifyModel(join(destination, modelPrefix));
  await copyRuntimeFiles(source, destination, [inventoryPath]);
}
