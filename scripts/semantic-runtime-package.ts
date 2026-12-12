import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';
import { z } from 'zod';
import { semanticModel, semanticModelFiles } from '../apps/api/src/semantic-search.ts';
import { copyRuntimeFiles, writeRuntimeLicenses } from './package-desktop.ts';

export const semanticAsar = { unpack: '{**/*.node,**/node_modules/onnxruntime-node/bin/**,**/resources/semantic-model/**}' };
export const semanticEnvironment = "process.env.AI_NOTES_SEMANTIC_MODEL_DIR = __packageDirname(__filename).replace(/\\.asar(?=$|[/\\\\])/, '.asar.unpacked') + '/resources/semantic-model';";
export function rewriteSemanticWorker(source: string, transformers: string) {
  // Git may check out tracked JavaScript with CRLF on Windows; keep the exact
  // dependency bootstrap guard, but compare platform-independent line endings.
  source = source.replaceAll('\r\n', '\n');
  const bootstrap = "const transformersEntry = require.resolve('@huggingface/transformers');\nconst transformersDirectory = resolve(dirname(transformersEntry), '..');\nconst { AutoTokenizer } = await import(pathToFileURL(resolve(transformersDirectory, 'src/tokenizers.js')).href);\nconst { env } = await import(pathToFileURL(resolve(transformersDirectory, 'src/env.js')).href);\nconst ort = await import(pathToFileURL(createRequire(transformersEntry).resolve('onnxruntime-node')).href);";
  if (!source.includes(bootstrap)) throw new Error('Semantic worker text-only bootstrap changed; review its dependency graph');
  const imports = `import { AutoTokenizer } from ${JSON.stringify(join(transformers, 'src/tokenizers.js'))};\nimport { env } from ${JSON.stringify(join(transformers, 'src/env.js'))};\nimport * as ort from 'onnxruntime-node';`;
  return source.replace(bootstrap, imports);
}

const inventoryPath = 'resources/semantic-runtime.json';
type Target = { platform: string; arch: string };
const host = (): Target => ({ platform: process.platform, arch: process.arch });
const fileSchema = z.object({ path: z.string().min(1).max(240), size: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const inventorySchema = z.object({ version: z.literal(1), platform: z.string(), arch: z.string(), files: z.array(fileSchema).min(1).max(5000) }).strict();
const nativeLibrary: Record<string, string[]> = {
  darwin: ['libonnxruntime.1.22.0.dylib'],
  linux: ['libonnxruntime.so.1'],
  win32: ['onnxruntime.dll', 'DirectML.dll', 'dxcompiler.dll', 'dxil.dll'],
};
export function semanticNativeFiles(target: Target = host()) {
  if (!nativeLibrary[target.platform] || !['arm64', 'x64'].includes(target.arch)) throw new Error('Unsupported semantic native target');
  return ['onnxruntime_binding.node', ...nativeLibrary[target.platform]!].map(file => `bin/napi-v6/${target.platform}/${target.arch}/${file}`);
}
async function checksum(path: string) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}
async function filesIn(directory: string, prefix = ''): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(join(directory, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await filesIn(directory, path));
    else if (entry.isFile()) files.push(path);
    else throw new Error('Semantic runtime inputs must be regular files or directories');
  }
  return files.sort();
}
async function packageDirectory(require: NodeJS.Require, name: string) {
  let directory = dirname(await realpath(require.resolve(name)));
  for (;;) {
    try {
      const metadata = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
      if (metadata.name === name) return directory;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`Semantic dependency package not found: ${name}`);
    directory = parent;
  }
}
function allowed(path: string, target: Target) {
  if (['semantic-worker.mjs', 'resources/licenses/semantic-runtime.txt', 'resources/semantic-model/manifest.json'].includes(path)) return true;
  if (Object.keys(semanticModelFiles).some(file => path === `resources/semantic-model/${file}`)) return true;
  if (['onnxruntime-node', 'onnxruntime-common'].some(name => path === `node_modules/${name}/package.json` || new RegExp(`^node_modules/${name}/dist/(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_.-]+\\.(?:js|json)$`).test(path))) return true;
  return semanticNativeFiles(target).some(file => path === `node_modules/onnxruntime-node/${file}`);
}
async function verifyModel(directory: string) {
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
  if (manifest.format !== 'ai-notes-semantic-model' || manifest.version !== 1 || manifest.model !== semanticModel || manifest.license !== 'Apache-2.0' || JSON.stringify(Object.entries(manifest.files ?? {}).sort()) !== JSON.stringify(Object.entries(semanticModelFiles).sort())) throw new Error('Unexpected fixed semantic model manifest');
  for (const [file, hash] of Object.entries(semanticModelFiles)) if (await checksum(join(directory, file)) !== hash) throw new Error('Fixed semantic model checksum mismatch');
}
const onnxLicenses = [
  { ref: 'v1.22.0', name: 'LICENSE', sha256: '2f07c72751aed99790b8a4869cf2311df85a860b22ded05fa22803587a48922c' },
  { ref: 'v1.22.0', name: 'ThirdPartyNotices.txt', sha256: 'e9e90971a8e75a9a8ac0c6412e29c1202d079998389915aa485f46c816c3b4cc' },
  { ref: '89f8206ba4f1c22c39e0297fb55272e8ce8cd7d0', name: 'LICENSE', sha256: '2f07c72751aed99790b8a4869cf2311df85a860b22ded05fa22803587a48922c' },
  { ref: '89f8206ba4f1c22c39e0297fb55272e8ce8cd7d0', name: 'ThirdPartyNotices.txt', sha256: 'e9e90971a8e75a9a8ac0c6412e29c1202d079998389915aa485f46c816c3b4cc' },
];
export async function semanticLicenseSupplements() {
  const texts = new Map<string, string>();
  for (const license of onnxLicenses) {
    const source = `https://raw.githubusercontent.com/microsoft/onnxruntime/${license.ref}/${license.name}`;
    const response = await fetch(source, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error('Exact upstream ONNX license could not be downloaded');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 1024 * 1024 || createHash('sha256').update(bytes).digest('hex') !== license.sha256) throw new Error('Exact upstream ONNX license checksum mismatch');
    texts.set(license.ref, `${texts.get(license.ref) ?? ''}\nSource: ${source}\nSHA-256: ${license.sha256}\n${bytes.toString('utf8')}`);
  }
  return [
    ...['onnxruntime-node', 'onnxruntime-common'].map(name => ({ name, version: '1.22.0', source: 'https://github.com/microsoft/onnxruntime/tree/v1.22.0', text: texts.get('v1.22.0')! })),
    ...['onnxruntime-web', 'onnxruntime-common'].map(name => ({ name, version: '1.22.0-dev.20250409-89f8206ba4', source: 'https://github.com/microsoft/onnxruntime/tree/89f8206ba4f1c22c39e0297fb55272e8ce8cd7d0', text: texts.get('89f8206ba4f1c22c39e0297fb55272e8ce8cd7d0')! })),
  ];
}
export async function prepareSemanticRuntime(options: { project: string; destination: string; modelDirectory: string; target?: Target }) {
  const target = options.target ?? host();
  const nativeFiles = semanticNativeFiles(target);
  const require = createRequire(join(options.project, 'package.json'));
  const transformers = await packageDirectory(require, '@huggingface/transformers');
  if (JSON.parse(await readFile(join(transformers, 'package.json'), 'utf8')).version !== '3.8.1') throw new Error('Unexpected text tokenizer version');
  const native = await packageDirectory(createRequire(join(transformers, 'package.json')), 'onnxruntime-node');
  const common = await packageDirectory(createRequire(join(native, 'package.json')), 'onnxruntime-common');
  for (const [name, directory] of [['onnxruntime-node', native], ['onnxruntime-common', common]]) {
    const metadata = JSON.parse(await readFile(join(directory!, 'package.json'), 'utf8'));
    if (metadata.name !== name || metadata.version !== '1.22.0') throw new Error('Unexpected semantic native dependency version');
  }
  for (const file of nativeFiles) if (!(await lstat(join(native, file))).isFile()) throw new Error('Matching semantic target native dependency is missing');
  // The model is not tracked or installed by pnpm. Prepare (or strictly validate)
  // the pinned public assets before bundling, including explicit model directories.
  execFileSync(process.execPath, ['--import', 'tsx', join(options.project, 'scripts/prepare-semantic-model.ts'), '--directory', options.modelDirectory], { cwd: options.project, stdio: 'inherit', timeout: 330_000 });
  await verifyModel(options.modelDirectory);
  await mkdir(options.destination, { recursive: true });
  const result = await build({
    entryPoints: [join(options.project, 'apps/api/src/semantic-worker.mjs')], outfile: join(options.destination, 'semantic-worker.mjs'),
    bundle: true, platform: 'node', format: 'esm', target: 'node22', metafile: true, external: ['onnxruntime-node'],
    banner: { js: "import { createRequire as __semanticRequire } from 'node:module'; const require = __semanticRequire(import.meta.url);" },
    plugins: [{ name: 'text-only-transformers', setup(build) {
      build.onLoad({ filter: /[/\\]semantic-worker\.mjs$/ }, async input => {
        const source = await readFile(input.path, 'utf8');
        return { contents: rewriteSemanticWorker(source, transformers), loader: 'js', resolveDir: dirname(input.path) };
      });
    } }],
  });
  const inputs = Object.keys(result.metafile.inputs);
  if (inputs.some(input => /(?:sharp|libvips|utils[/\\]image\.js)/.test(input))) throw new Error('Text-only semantic runtime unexpectedly includes image dependencies');
  const external = Object.values(result.metafile.outputs).flatMap(output => output.imports.filter(input => input.external).map(input => input.path));
  if (external.some(name => name !== 'onnxruntime-node' && !name.startsWith('node:') && !['fs', 'path', 'module', 'url'].includes(name))) throw new Error('Unexpected external semantic dependency');
  const files = ['semantic-worker.mjs', 'resources/licenses/semantic-runtime.txt'];
  for (const [name, directory] of [['onnxruntime-node', native], ['onnxruntime-common', common]]) {
    const runtime = (await filesIn(join(directory!, 'dist'))).filter(file => /\.(?:js|json)$/.test(file)).map(file => `dist/${file}`);
    const selected = ['package.json', ...runtime, ...(name === 'onnxruntime-node' ? nativeFiles : [])];
    await copyRuntimeFiles(directory!, join(options.destination, 'node_modules', name!), selected);
    files.push(...selected.map(file => `node_modules/${name}/${file}`));
    inputs.push(join(directory!, 'package.json'));
  }
  const modelFiles = ['manifest.json', ...Object.keys(semanticModelFiles)];
  await copyRuntimeFiles(options.modelDirectory, join(options.destination, 'resources/semantic-model'), modelFiles);
  await verifyModel(join(options.destination, 'resources/semantic-model'));
  files.push(...modelFiles.map(file => `resources/semantic-model/${file}`));
  await writeRuntimeLicenses(inputs, join(options.destination, 'resources/licenses/semantic-runtime.txt'), await semanticLicenseSupplements());
  const records = [];
  for (const path of files.sort()) {
    if (!allowed(path, target)) throw new Error('Unexpected semantic runtime output');
    records.push({ path, size: (await lstat(join(options.destination, path))).size, sha256: await checksum(join(options.destination, path)) });
  }
  await writeFile(join(options.destination, inventoryPath), JSON.stringify({ version: 1, ...target, files: records }) + '\n');
  return { files, inputs };
}
export async function stageSemanticRuntime(source: string, destination: string, target: Target = host()) {
  if ((await lstat(join(source, inventoryPath))).size > 1024 * 1024) throw new Error('Semantic runtime inventory is too large');
  const inventory = inventorySchema.parse(JSON.parse(await readFile(join(source, inventoryPath), 'utf8')));
  if (inventory.platform !== target.platform || inventory.arch !== target.arch) throw new Error('Semantic runtime native target mismatch');
  const paths = new Set<string>();
  for (const file of inventory.files) {
    if (paths.has(file.path) || !allowed(file.path, target)) throw new Error('Unsafe or duplicate semantic runtime path');
    paths.add(file.path);
  }
  for (const required of ['semantic-worker.mjs', 'resources/licenses/semantic-runtime.txt', 'node_modules/onnxruntime-node/package.json', 'node_modules/onnxruntime-node/dist/index.js', 'node_modules/onnxruntime-common/package.json', 'node_modules/onnxruntime-common/dist/cjs/index.js', 'resources/semantic-model/manifest.json', ...Object.keys(semanticModelFiles).map(file => `resources/semantic-model/${file}`), ...semanticNativeFiles(target).map(file => `node_modules/onnxruntime-node/${file}`)]) if (!paths.has(required)) throw new Error('Incomplete standalone semantic runtime');
  for (const file of inventory.files) {
    await copyRuntimeFiles(source, destination, [file.path]);
    if ((await lstat(join(destination, file.path))).size !== file.size || await checksum(join(destination, file.path)) !== file.sha256) throw new Error('Semantic runtime integrity check failed');
  }
  await verifyModel(join(destination, 'resources/semantic-model'));
  await copyRuntimeFiles(source, destination, [inventoryPath]);
}
