import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopAsar } from '../scripts/package-desktop.ts';
import { prepareTranscriptionRuntime, stageTranscriptionRuntime, transcriptionAsar, transcriptionEnvironment } from '../scripts/transcription-runtime-package.ts';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});
vi.mock('../apps/api/src/transcription.ts', async () => {
  const { createHash } = await import('node:crypto');
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  return {
    transcriptionModel: 'fixture-transcription-model',
    transcriptionModelFiles: { LICENSE: hash('fixture license'), 'config.json': hash('fixture config') },
  };
});

const project = fileURLToPath(new URL('..', import.meta.url));
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const modelHashes = { LICENSE: hash('fixture license'), 'config.json': hash('fixture config') };
const modelManifest = JSON.stringify({ format: 'ai-notes-transcription-model', version: 1, model: 'fixture-transcription-model', license: 'MIT', files: modelHashes }) + '\n';
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function directory(prefix: string) {
  const path = await mkdtemp(join(tmpdir(), prefix));
  directories.push(path);
  return path;
}
function provisionModel(modelDirectory: string) {
  mkdirSync(modelDirectory, { recursive: true });
  writeFileSync(join(modelDirectory, 'LICENSE'), 'fixture license');
  writeFileSync(join(modelDirectory, 'config.json'), 'fixture config');
  writeFileSync(join(modelDirectory, 'manifest.json'), modelManifest);
}

describe('desktop offline transcription runtime packaging', () => {
  it('unpacks the Whisper model and points the packaged API worker at the physical model directory', () => {
    expect(transcriptionAsar.unpack).toContain('resources/whisper-model/**');
    expect(desktopAsar.unpack).toContain('resources/whisper-model/**');
    expect(desktopAsar.unpack).toContain('resources/semantic-model/**');
    expect(desktopAsar.unpack).toContain('node_modules/onnxruntime-node/bin/**');
    const invoke = new Function('__packageDirname', '__filename', 'process', `${transcriptionEnvironment}; return process.env.AI_NOTES_WHISPER_MODEL_DIR;`);
    expect(invoke(dirname, '/Application/Resources/app.asar/api-worker.mjs', { env: {} })).toBe('/Application/Resources/app.asar.unpacked/resources/whisper-model');
    expect(invoke(dirname, '/private/tmp/isolated/api-worker.mjs', { env: {} })).toBe('/private/tmp/isolated/resources/whisper-model');
  });

  it('provisions a clean machine model, bundles the worker without image dependencies and stages it', async () => {
    const mock = vi.mocked(execFileSync);
    const actualExec = (await vi.importActual<typeof import('node:child_process')>('node:child_process')).execFileSync;
    mock.mockImplementation(actualExec);
    const root = await directory('transcription-package-test-');
    const destination = join(root, 'build');
    const modelDirectory = join(root, 'custom model directory');
    mock.mockImplementationOnce((() => { provisionModel(modelDirectory); return Buffer.from(''); }) as unknown as typeof execFileSync);
    const result = await prepareTranscriptionRuntime({ project, destination, modelDirectory }) as { files: string[]; inputs: string[] };
    expect(mock).toHaveBeenCalledExactlyOnceWith(process.execPath, ['--import', 'tsx', join(project, 'scripts/prepare-transcription-model.ts'), '--directory', modelDirectory], { cwd: project, stdio: 'inherit', timeout: 330_000 });
    mock.mockImplementation(actualExec);
    const worker = await readFile(join(destination, 'transcription-worker.mjs'));
    expect(worker.length).toBeGreaterThan(500_000);
    expect(result.files).toContain('transcription-worker.mjs');
    expect(result.files).toContain('resources/whisper-model/config.json');
    expect(result.inputs.some(input => /(?:sharp|libvips|utils[/\\]image)/.test(input) && !input.startsWith('stub:'))).toBe(false);
    expect(await readFile(join(destination, 'resources/whisper-model/manifest.json'), 'utf8')).toBe(modelManifest);
    expect(await readFile(join(destination, 'resources/licenses/transcription-runtime.txt'), 'utf8')).toContain('@huggingface/transformers');
    const inventory = JSON.parse(await readFile(join(destination, 'resources/transcription-runtime.json'), 'utf8'));
    expect(inventory).toMatchObject({ version: 1, platform: process.platform, arch: process.arch });
    expect(inventory.files.map((file: { path: string }) => file.path)).toEqual(expect.arrayContaining([
      'transcription-worker.mjs', 'resources/licenses/transcription-runtime.txt',
      'resources/whisper-model/manifest.json', 'resources/whisper-model/LICENSE', 'resources/whisper-model/config.json',
    ]));
    const staged = join(root, 'staged');
    await stageTranscriptionRuntime(destination, staged);
    expect(await readFile(join(staged, 'resources/whisper-model/LICENSE'), 'utf8')).toBe('fixture license');
    expect(await readFile(join(staged, 'transcription-worker.mjs'))).toEqual(worker);
  });

  it('fails closed before bundling when clean-machine model provisioning fails', async () => {
    const mock = vi.mocked(execFileSync);
    const root = await directory('transcription-clean-package-');
    const destination = join(root, 'output');
    const modelDirectory = join(root, 'model');
    mock.mockImplementationOnce(() => { throw new Error('model provisioning failed'); });
    await expect(prepareTranscriptionRuntime({ project, destination, modelDirectory })).rejects.toThrow('model provisioning failed');
    await expect(lstat(join(destination, 'transcription-worker.mjs'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects missing and modified transcription runtime assets and reports integrity failures', async () => {
    const root = await fixture();
    await writeFile(join(root.source, 'transcription-worker.mjs'), 'changed bytes');
    await expect(stageTranscriptionRuntime(root.source, join(root.target, 'tampered'))).rejects.toThrow(/integrity/i);
    await rm(join(root.source, 'resources/whisper-model/config.json'));
    await expect(stageTranscriptionRuntime(root.source, join(root.target, 'missing'))).rejects.toThrow();
  });

  it.each(['wrong target', 'traversal', 'duplicate', 'omitted model', 'forged model checksum'])('fails closed for transcription inventory %s', async kind => {
    const root = await fixture();
    const inventoryPath = join(root.source, 'resources/transcription-runtime.json');
    const inventory = JSON.parse(await readFile(inventoryPath, 'utf8'));
    if (kind === 'wrong target') inventory.arch = process.arch === 'arm64' ? 'x64' : 'arm64';
    if (kind === 'traversal') inventory.files[0].path = '../private.key';
    if (kind === 'duplicate') inventory.files.push(inventory.files[0]);
    if (kind === 'omitted model') inventory.files = inventory.files.filter((file: { path: string }) => !file.path.endsWith('config.json'));
    if (kind === 'forged model checksum') {
      const file = 'resources/whisper-model/config.json';
      await writeFile(join(root.source, file), 'forged');
      const record = inventory.files.find((entry: { path: string }) => entry.path === file);
      record.size = 6; record.sha256 = hash('forged');
    }
    await writeFile(inventoryPath, JSON.stringify(inventory));
    await expect(stageTranscriptionRuntime(root.source, join(root.target, 'stage'))).rejects.toThrow(/target|unsafe|duplicate|incomplete|checksum/i);
  });
});

async function fixture() {
  const root = await directory('transcription-stage-fixture-');
  const source = join(root, 'source');
  const target = join(root, 'target');
  const files: Record<string, string> = {
    'transcription-worker.mjs': 'fixture worker',
    'resources/licenses/transcription-runtime.txt': 'fixture license text',
    'resources/whisper-model/manifest.json': modelManifest,
    'resources/whisper-model/LICENSE': 'fixture license',
    'resources/whisper-model/config.json': 'fixture config',
  };
  const inventory = [];
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(source, path)), { recursive: true });
    await writeFile(join(source, path), contents);
    inventory.push({ path, size: Buffer.byteLength(contents), sha256: hash(contents) });
  }
  await writeFile(join(source, 'resources/transcription-runtime.json'), JSON.stringify({ version: 1, platform: process.platform, arch: process.arch, files: inventory }));
  return { root, source, target };
}
