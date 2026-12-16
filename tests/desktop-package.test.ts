import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { stageDesktop } from '../scripts/package-desktop.ts';
import { semanticNativeFiles } from '../scripts/semantic-runtime-package.ts';

vi.mock('../apps/api/src/semantic-search.ts', async () => {
  const { createHash } = await import('node:crypto');
  return { semanticModel: 'fixture-text-model', semanticModelFiles: Object.fromEntries(['LICENSE', 'config.json', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json', 'onnx/model_quantized.onnx'].map(path => [path, createHash('sha256').update(`semantic fixture ${path}`).digest('hex')])) };
});

vi.mock('../apps/api/src/transcription.ts', async () => {
  const { createHash } = await import('node:crypto');
  return { transcriptionModel: 'fixture-transcription-model', transcriptionModelFiles: Object.fromEntries(['LICENSE', 'config.json'].map(path => [path, createHash('sha256').update(`transcription fixture ${path}`).digest('hex')])) };
});

const modelFiles = ['LICENSE', 'config.json', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json', 'onnx/model_quantized.onnx'];
const transcriptionModelFiles = ['LICENSE', 'config.json'];
const transcriptionFiles = ['transcription-worker.mjs', 'resources/licenses/transcription-runtime.txt', 'resources/transcription-runtime.json', 'resources/whisper-model/manifest.json', ...transcriptionModelFiles.map(path => `resources/whisper-model/${path}`)];
const semanticFiles = ['semantic-worker.mjs', 'resources/licenses/semantic-runtime.txt', 'resources/semantic-runtime.json', 'resources/semantic-model/manifest.json', ...modelFiles.map(path => `resources/semantic-model/${path}`), 'node_modules/onnxruntime-node/package.json', 'node_modules/onnxruntime-node/dist/index.js', 'node_modules/onnxruntime-common/package.json', 'node_modules/onnxruntime-common/dist/cjs/index.js', ...semanticNativeFiles().map(path => `node_modules/onnxruntime-node/${path}`)];

it('selects the MSVC keyring binary for Windows x64 only', async () => {
  const { desktopKeyringBinding } = await import('../scripts/package-desktop.ts');
  expect(desktopKeyringBinding('win32', 'x64')).toBe('keyring-win32-x64-msvc');
  expect(() => desktopKeyringBinding('win32', 'arm64')).toThrow();
});

const binding = `keyring-${process.platform}-${process.arch}${process.platform === 'linux' ? ((process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime ? '-gnu' : '-musl') : ''}`;
const required = [
  'main.mjs', 'file-worker.mjs', 'api-worker.mjs', 'preload.cjs', 'resources/local-files.html', 'resources/local-files.js',
  'library-export-worker.mjs', 'data.trie', 'data/sRGB_IEC61966_2_1.icc', 'resources/export/NotoSansCJKsc-Regular.otf', 'resources/export/NotoSansCJK-LICENSE',
  'document-extraction-worker.mjs', 'script-sandbox-worker.cjs', 'quickjs-runtime.cjs', 'emscripten-module.wasm', 'resources/licenses/workspace-runtime.txt',
  'resources/web/index.html', 'resources/web/assets/index-AbCd1234.js', 'resources/web/assets/index-AbCd1234.css',
  'resources/postgres/pglite.wasm', 'resources/postgres/initdb.wasm', 'resources/postgres/pglite.data',
  'resources/licenses/pglite/LICENSE', 'resources/licenses/pglite/NOTICE',
  'node_modules/@napi-rs/keyring/index.js', 'node_modules/@napi-rs/keyring/package.json', 'node_modules/@napi-rs/keyring/LICENSE',
  `node_modules/@napi-rs/${binding}/package.json`, `node_modules/@napi-rs/${binding}/keyring.${binding.slice('keyring-'.length)}.node`, `node_modules/@napi-rs/${binding}/LICENSE.third-party.md`,
];
async function fixture(source: string) {
  for (const name of required) {
    await mkdir(join(source, name, '..'), { recursive: true });
    await writeFile(join(source, name), `fixture ${name}`);
  }
  await writeFile(join(source, 'node_modules/@napi-rs/keyring/package.json'), JSON.stringify({ name: '@napi-rs/keyring', version: '2.1.2', main: 'index.js' }));
  await writeFile(join(source, `node_modules/@napi-rs/${binding}/package.json`), JSON.stringify({ name: `@napi-rs/${binding}`, version: '2.1.2', main: `keyring.${binding.slice('keyring-'.length)}.node` }));
  for (const path of semanticFiles) {
    await mkdir(join(source, path, '..'), { recursive: true });
    await writeFile(join(source, path), `semantic fixture ${path.replace('resources/semantic-model/', '')}`);
  }
  const files = Object.fromEntries(modelFiles.map(path => [path, createHash('sha256').update(`semantic fixture ${path}`).digest('hex')]));
  await writeFile(join(source, 'resources/semantic-model/manifest.json'), JSON.stringify({ format: 'ai-notes-semantic-model', version: 1, model: 'fixture-text-model', license: 'Apache-2.0', files }));
  const inventory = [];
  for (const path of semanticFiles.filter(path => path !== 'resources/semantic-runtime.json')) {
    const bytes = await readFile(join(source, path));
    inventory.push({ path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  await writeFile(join(source, 'resources/semantic-runtime.json'), JSON.stringify({ version: 1, platform: process.platform, arch: process.arch, files: inventory }));
  for (const path of transcriptionFiles) {
    await mkdir(join(source, path, '..'), { recursive: true });
    await writeFile(join(source, path), path.endsWith('manifest.json') ? JSON.stringify({ format: 'ai-notes-transcription-model', version: 1, model: 'fixture-transcription-model', license: 'MIT', files: Object.fromEntries(transcriptionModelFiles.map(file => [file, createHash('sha256').update(`transcription fixture ${file}`).digest('hex')])) }) : `transcription fixture ${path.replace('resources/whisper-model/', '')}`);
  }
  const transcriptionInventory = [];
  for (const path of transcriptionFiles.filter(path => path !== 'resources/transcription-runtime.json')) {
    const bytes = await readFile(join(source, path));
    transcriptionInventory.push({ path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  await writeFile(join(source, 'resources/transcription-runtime.json'), JSON.stringify({ version: 1, platform: process.platform, arch: process.arch, files: transcriptionInventory }));
}
async function tree(directory: string, prefix = ''): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await tree(join(directory, entry.name), name));
    else files.push(name);
  }
  return files.sort();
}

it('stages the complete standalone runtime but never old project data, keys or unrelated dependencies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-package-test-'));
  const source = join(root, 'build'); const target = join(root, 'stage');
  await fixture(source);
  const privateFiles = ['.env', 'acceptance.sqlite', 'desktop-entry-smoke.png', 'private.key',
    'resources/web/.env', 'resources/web/assets/.credentials', 'resources/web/assets/private.json', 'resources/web/assets/acceptance.sqlite',
    'resources/postgres/secret.key', 'resources/postgres/data.sqlite', 'node_modules/@napi-rs/keyring/private.key',
    `node_modules/@napi-rs/${binding}/acceptance.sqlite`, 'node_modules/unrelated/index.js'];
  for (const name of privateFiles) {
    await mkdir(join(source, name, '..'), { recursive: true });
    await writeFile(join(source, name), 'must-not-ship');
  }
  try {
    await stageDesktop(source, target);
    expect(await tree(target)).toEqual([...required, ...semanticFiles, ...transcriptionFiles, 'package.json'].sort());
    expect(JSON.parse(await readFile(join(target, 'package.json'), 'utf8'))).toMatchObject({ name: 'chengji-desktop', main: 'main.mjs', type: 'module', version: '0.1.0' });
    for (const name of required.filter(name => !name.endsWith('package.json'))) expect(await readFile(join(target, name), 'utf8')).toBe(`fixture ${name}`);
    await expect(stageDesktop(source, target)).rejects.toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('includes the offline semantic worker, independent dependencies, model and notices rather than silently dropping them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-semantic-package-test-'));
  const source = join(root, 'build'); const target = join(root, 'stage');
  try {
    await fixture(source);
    await stageDesktop(source, target);
    const staged = await tree(target);
    for (const name of semanticFiles) expect(staged, 'offline semantic runtime must not be dropped during staging').toContain(name);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(['semantic-worker.mjs', 'resources/licenses/semantic-runtime.txt', 'resources/semantic-model/onnx/model_quantized.onnx', `node_modules/onnxruntime-node/${semanticNativeFiles()[1]}`, 'transcription-worker.mjs', 'resources/licenses/transcription-runtime.txt', 'resources/whisper-model/config.json'])('refuses missing or modified offline runtime asset %s', async name => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-semantic-integrity-'));
  const source = join(root, 'build');
  try {
    await fixture(source);
    await writeFile(join(source, name), 'changed semantic bytes');
    await expect(stageDesktop(source, join(root, 'tampered'))).rejects.toThrow(/integrity/i);
    await rm(join(source, name));
    await expect(stageDesktop(source, join(root, 'missing'))).rejects.toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(['wrong target', 'traversal', 'duplicate', 'omitted native', 'forged model checksum'])('fails closed for semantic inventory %s', async kind => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-semantic-manifest-'));
  const source = join(root, 'build');
  try {
    await fixture(source);
    const path = join(source, 'resources/semantic-runtime.json');
    const inventory = JSON.parse(await readFile(path, 'utf8'));
    if (kind === 'wrong target') inventory.arch = process.arch === 'arm64' ? 'x64' : 'arm64';
    if (kind === 'traversal') inventory.files[0].path = '../private.key';
    if (kind === 'duplicate') inventory.files.push(inventory.files[0]);
    if (kind === 'omitted native') inventory.files = inventory.files.filter((file: { path: string }) => !file.path.endsWith('.node'));
    if (kind === 'forged model checksum') {
      const model = 'resources/semantic-model/onnx/model_quantized.onnx';
      await writeFile(join(source, model), 'forged');
      const record = inventory.files.find((file: { path: string }) => file.path === model);
      record.size = 6; record.sha256 = createHash('sha256').update('forged').digest('hex');
    }
    await writeFile(path, JSON.stringify(inventory));
    await expect(stageDesktop(source, join(root, 'stage'))).rejects.toThrow(/target|unsafe|duplicate|incomplete|checksum/i);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(['main.mjs', 'resources/web/assets/index-AbCd1234.js', 'resources/postgres/pglite.wasm', `node_modules/@napi-rs/${binding}/keyring.${binding.slice('keyring-'.length)}.node`, 'semantic-worker.mjs', 'resources/semantic-model/onnx/model_quantized.onnx', 'transcription-worker.mjs', 'resources/whisper-model/config.json'])('rejects dangerous symlinks at %s', async name => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-package-symlink-'));
  const source = join(root, 'build');
  try {
    await fixture(source);
    await writeFile(join(root, 'private.key'), 'must-not-ship');
    await rm(join(source, name));
    await symlink(join(root, 'private.key'), join(source, name));
    await expect(stageDesktop(source, join(root, 'stage'))).rejects.toThrow('regular');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(['resources/web/assets', 'resources/postgres', 'node_modules/@napi-rs'])('rejects symlinked runtime ancestor %s', async name => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-package-ancestor-'));
  const source = join(root, 'build');
  try {
    await fixture(source);
    const directory = join(source, name);
    const external = join(root, 'external');
    await mkdir(external);
    await rm(directory, { recursive: true });
    await symlink(external, directory);
    await expect(stageDesktop(source, join(root, 'stage'))).rejects.toThrow('regular');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(['document-extraction-worker.mjs','quickjs-runtime.cjs','emscripten-module.wasm','resources/licenses/workspace-runtime.txt','api-worker.mjs', 'resources/web/index.html', 'resources/postgres/initdb.wasm', 'resources/licenses/pglite/LICENSE', `node_modules/@napi-rs/${binding}/LICENSE.third-party.md`])('refuses an incomplete standalone runtime missing %s', async name => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-package-incomplete-'));
  const source = join(root, 'build');
  try {
    await fixture(source);
    await rm(join(source, name));
    await expect(stageDesktop(source, join(root, 'stage'))).rejects.toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
});
