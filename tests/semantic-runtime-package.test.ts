import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build as bundle } from 'esbuild';
import { expect, it, vi } from 'vitest';
import { semanticModel, semanticModelFiles } from '../apps/api/src/semantic-search.ts';
import { prepareSemanticRuntime, semanticAsar, semanticEnvironment, semanticNativeFiles, stageSemanticRuntime, semanticLicenseSupplements } from '../scripts/semantic-runtime-package.ts';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

const { execFileSync: execFileSyncActual } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
const project = fileURLToPath(new URL('..', import.meta.url));

it.each([
  { platform: 'darwin', arch: 'arm64' }, { platform: 'darwin', arch: 'x64' },
  { platform: 'linux', arch: 'arm64' }, { platform: 'linux', arch: 'x64' },
  { platform: 'win32', arch: 'x64' },
])('provisions the pinned model on a clean machine before bundling for $platform/$arch, and fails closed', async target => {
  const root = await mkdtemp(join(tmpdir(), 'semantic-clean-package-'));
  const modelDirectory = join(root, 'custom model directory');
  const provision = vi.mocked(execFileSync).mockImplementationOnce(() => { throw new Error('model provisioning failed'); });
  try {
    for (const [name, version, main] of [['@huggingface/transformers', '3.8.1', 'dist/transformers.node.cjs'], ['onnxruntime-node', '1.22.0', 'dist/index.js'], ['onnxruntime-common', '1.22.0', 'dist/cjs/index.js']]) {
      const directory = join(root, 'node_modules', name!);
      await mkdir(dirname(join(directory, main!)), { recursive: true });
      await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version, main }));
      await writeFile(join(directory, main!), 'module.exports = {};');
    }
    for (const file of semanticNativeFiles(target)) {
      const path = join(root, 'node_modules/onnxruntime-node', file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, 'target binary fixture');
    }
    await expect(prepareSemanticRuntime({ project: root, destination: join(root, 'output'), modelDirectory, target })).rejects.toThrow('model provisioning failed');
    expect(provision).toHaveBeenCalledExactlyOnceWith(process.execPath, ['--import', 'tsx', join(root, 'scripts/prepare-semantic-model.ts'), '--directory', modelDirectory], { cwd: root, stdio: 'inherit', timeout: 330_000 });
    await expect(readFile(join(root, 'output/semantic-worker.mjs'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    provision.mockReset();
    provision.mockImplementation(execFileSyncActual);
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['missing manifest', 'repository', 'revision', 'license', 'licenseSource', 'files', 'checksum'])('keeps the actual provisioner fail-closed without overwriting an existing invalid %s', async kind => {
  const root = await mkdtemp(join(tmpdir(), 'semantic-invalid-prerequisite-'));
  const directory = join(root, 'model');
  try {
    await mkdir(directory);
    const manifest: Record<string, unknown> = {
      format: 'ai-notes-semantic-model', version: 1, model: semanticModel,
      repository: 'https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2',
      revision: '2c4055b12046f11709e9df2c122e59ffbdc2f900', license: 'Apache-2.0',
      licenseSource: 'https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2', files: semanticModelFiles,
    };
    if (kind !== 'missing manifest' && kind !== 'checksum') manifest[kind] = 'untrusted';
    const saved = JSON.stringify(manifest) + '\n';
    if (kind !== 'missing manifest') await writeFile(join(directory, 'manifest.json'), saved);
    await writeFile(join(directory, 'LICENSE'), 'tampered bytes');
    await expect(promisify(execFile)(process.execPath, ['--import', 'tsx', join(project, 'scripts/prepare-semantic-model.ts'), '--directory', directory], { cwd: project, timeout: 10_000 })).rejects.toMatchObject({ code: 1 });
    expect(await readFile(join(directory, 'LICENSE'), 'utf8')).toBe('tampered bytes');
    if (kind !== 'missing manifest') expect(await readFile(join(directory, 'manifest.json'), 'utf8')).toBe(saved);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('selects only the requested native architecture and rejects unsupported targets', () => {
  expect(semanticNativeFiles({ platform: 'darwin', arch: 'x64' })).toEqual(['bin/napi-v6/darwin/x64/onnxruntime_binding.node', 'bin/napi-v6/darwin/x64/libonnxruntime.1.22.0.dylib']);
  expect(semanticNativeFiles({ platform: 'win32', arch: 'x64' })).toEqual(['onnxruntime_binding.node', 'onnxruntime.dll', 'DirectML.dll', 'dxcompiler.dll', 'dxil.dll'].map(file => `bin/napi-v6/win32/x64/${file}`));
  expect(semanticNativeFiles({ platform: 'linux', arch: 'arm64' })).toEqual(['bin/napi-v6/linux/arm64/onnxruntime_binding.node', 'bin/napi-v6/linux/arm64/libonnxruntime.so.1']);
  expect(() => semanticNativeFiles({ platform: 'win32', arch: 'ia32' })).toThrow(/unsupported/i);
  expect(() => semanticNativeFiles({ platform: 'freebsd', arch: 'x64' })).toThrow(/unsupported/i);
});

it('uses the exact 1.22.0 upstream license authority and rejects changed license bytes', async () => {
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('altered license bytes'));
  try {
    await expect(semanticLicenseSupplements()).rejects.toThrow('Exact upstream ONNX license checksum mismatch');
    expect(request.mock.calls[0]?.[0]).toBe('https://raw.githubusercontent.com/microsoft/onnxruntime/v1.22.0/LICENSE');
  } finally { request.mockRestore(); }
});

it('unpacks native sidecars and the model and injects an absolute physical model directory', () => {
  expect(semanticAsar.unpack).toContain('node_modules/onnxruntime-node/bin/**');
  expect(semanticAsar.unpack).toContain('resources/semantic-model/**');
  const invoke = new Function('__packageDirname', '__filename', 'process', `${semanticEnvironment}; return process.env.AI_NOTES_SEMANTIC_MODEL_DIR;`);
  expect(invoke(dirname, '/Application/Resources/app.asar/main.mjs', { env: {} })).toBe('/Application/Resources/app.asar.unpacked/resources/semantic-model');
  expect(invoke(dirname, '/private/tmp/isolated/main.mjs', { env: {} })).toBe('/private/tmp/isolated/resources/semantic-model');
});

it('places native libraries and weights in physical app.asar.unpacked files', async () => {
  const require = createRequire(import.meta.url);
  const asar = await import(createRequire(require.resolve('@electron/packager')).resolve('@electron/asar'));
  const root = await mkdtemp(join(tmpdir(), 'semantic-asar-contract-'));
  const source = join(root, 'source');
  const files = ['resources/semantic-model/onnx/model_quantized.onnx', ...semanticNativeFiles().map(file => `node_modules/onnxruntime-node/${file}`)];
  try {
    for (const file of [...files, 'semantic-worker.mjs']) {
      await mkdir(dirname(join(source, file)), { recursive: true });
      await writeFile(join(source, file), `asar fixture ${file}`);
    }
    const archive = join(root, 'app.asar');
    await asar.createPackageWithOptions(source, archive, semanticAsar);
    for (const file of files) {
      expect(asar.statFile(archive, file).unpacked).toBe(true);
      expect(await readFile(join(`${archive}.unpacked`, file), 'utf8')).toBe(`asar fixture ${file}`);
    }
    expect(asar.statFile(archive, 'semantic-worker.mjs').unpacked).not.toBe(true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('rejects a cross-architecture runtime without the matching native binaries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'semantic-native-target-'));
  try {
    const native = join(root, 'node_modules/onnxruntime-node');
    for (const [name, version, main] of [['@huggingface/transformers', '3.8.1', 'dist/transformers.node.cjs'], ['onnxruntime-node', '1.22.0', 'dist/index.js'], ['onnxruntime-common', '1.22.0', 'dist/cjs/index.js']]) {
      const directory = join(root, 'node_modules', name!);
      await mkdir(dirname(join(directory, main!)), { recursive: true });
      await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version, main }));
      await writeFile(join(directory, main!), 'module.exports = {};');
    }
    const hostFiles = semanticNativeFiles();
    for (const file of hostFiles) {
      await mkdir(dirname(join(native, file)), { recursive: true });
      await writeFile(join(native, file), 'host binary only');
    }
    const arch = process.arch === 'arm64' ? 'x64' : 'arm64';
    await expect(prepareSemanticRuntime({ project: root, destination: join(root, 'output'), modelDirectory: join(root, 'missing-model'), target: { platform: process.platform, arch } })).rejects.toMatchObject({ code: 'ENOENT', path: join(await realpath(native), 'bin/napi-v6', process.platform, arch, 'onnxruntime_binding.node') });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.runIf(process.env.AI_NOTES_SEMANTIC_PACKAGE_ACCEPTANCE === '1')('provisions a fresh model and runs real offline vectors after staging outside the project without its node_modules', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'semantic-runtime-isolated-'));
  try {
    const build = join(root, 'build');
    const staged = join(root, 'isolated');
    const result = await prepareSemanticRuntime({ project, destination: build, modelDirectory: join(root, 'fresh-model') });
    expect(result.inputs.some(input => /sharp|libvips|utils[/\\]image/.test(input))).toBe(false);
    await stageSemanticRuntime(build, staged);
    await bundle({ entryPoints: [join(project, 'apps/api/src/semantic-search.ts')], outfile: join(staged, 'semantic-service.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node24' });
    await rm(build, { recursive: true });
    const script = (transport: 'thread' | 'service') => `
      import { Worker } from 'node:worker_threads';
      import { join, dirname as __packageDirname } from 'node:path';
      import { pathToFileURL } from 'node:url';
      const __filename = join(process.cwd(), 'api-worker.mjs');
      ${semanticEnvironment}
      let result;
      if (${JSON.stringify(transport)} === 'thread') {
        const worker = new Worker(join(process.cwd(), 'semantic-worker.mjs'), { workerData: { modelDirectory: process.env.AI_NOTES_SEMANTIC_MODEL_DIR }, env: {}, execArgv: [] });
        result = await new Promise((resolve,reject) => {
          const timeout=setTimeout(() => reject(new Error('isolated worker timeout')),60000);
          worker.once('error',reject);
          worker.once('message',value => {clearTimeout(timeout);resolve(value);});
          worker.postMessage({id:1,texts:['This month the rent and food budget is high','这个月房租和伙食预算很高','The penguin swims under Antarctic ice']});
        });
        await worker.terminate();
      } else {
        const {createRequire,syncBuiltinESMExports}=await import('node:module');
        const processes=createRequire(import.meta.url)('node:child_process');
        const originalFork=processes.fork;let children=0;
        processes.fork=(filename,args,options)=>{
          children++;
          const expected=process.versions.electron?{ELECTRON_RUN_AS_NODE:'1'}:{};
          if(JSON.stringify(options.env)!==JSON.stringify(expected) || options.execArgv.join(',')!=='--max-old-space-size=384,--max-semi-space-size=32,--stack-size=4096')throw new Error('unsafe staged child launch');
          return originalFork(filename,args,options);
        };
        syncBuiltinESMExports();
        const { createSemanticSearch } = await import(pathToFileURL(join(process.cwd(),'semantic-service.mjs')).href);
        const pool={query:async sql=>{
          if(sql.includes('SELECT s.kind,s.id,s.title,s.revision,c.text'))return {rows:[{kind:'note',id:'synthetic-note',title:'synthetic',revision:1,text:'synthetic',source_offset:0,next_offset:null,embedding:Array(384).fill(0)}],rowCount:1};
          return {rows:sql.includes('count(')?[{count:0,total:0,indexed:0,complete:0}]:[],rowCount:0};
        }};
        const service=createSemanticSearch({pool});
        try {
          const first=await service.search('synthetic-user',{q:'This month the rent and food budget is high'});
          const second=await service.search('synthetic-user',{q:'这个月房租和伙食预算很高'});
          result={mode:first.mode,nextMode:second.mode,items:first.items.length,children};
        } finally { await service.close(); }
      }
      console.log(JSON.stringify(result));
    `;
    const electron = createRequire(import.meta.url)('electron') as string;
    let reference: number[][] | undefined;
    for (const transport of ['thread', 'service'] as const) {
    for (const [name, executable, extraEnv] of [['node', process.execPath, {}], ['electron-node', electron, { ELECTRON_RUN_AS_NODE: '1' }]] as const) {
      let stdout = ''; let failure = '';
      try { stdout = (await promisify(execFile)(executable, ['--input-type=module', '-e', script(transport)], { cwd: staged, env: { PATH: process.env.PATH, ...extraEnv }, timeout: 90_000, maxBuffer: 1024 * 1024 })).stdout; }
      catch (error) { failure = String((error as { stderr?: string }).stderr ?? error); }
      expect(failure, `${name}/${transport}: staged execution must produce vectors without resolving original project dependencies`).toBe('');
      const response = JSON.parse(stdout);
      if (transport === 'service') {
        expect(response).toEqual({mode:'semantic',nextMode:'semantic',items:1,children:1});
        continue;
      }
      expect(response.id).toBe(1);
      expect(response.error).toBeUndefined();
      expect(response.vectors).toHaveLength(3);
      for (const vector of response.vectors) {
        expect(vector).toHaveLength(384);
        expect(vector.every(Number.isFinite)).toBe(true);
        expect(Math.hypot(...vector)).toBeCloseTo(1, 5);
      }
      const similarity = (left: number[], right: number[]) => left.reduce((sum, value, index) => sum + value * right[index]!, 0);
      expect(similarity(response.vectors[0], response.vectors[1])).toBeGreaterThan(similarity(response.vectors[0], response.vectors[2]) + 0.1);
      if (reference) for (let row = 0; row < reference.length; row++) for (let column = 0; column < 384; column++) expect(response.vectors[row][column]).toBeCloseTo(reference[row]![column]!, 6);
      reference = response.vectors;
    }
    }
    const notices = await readFile(join(staged, 'resources/licenses/semantic-runtime.txt'), 'utf8');
    expect(notices).toContain('@huggingface/transformers@3.8.1');
    expect(notices).toContain('onnxruntime-node@1.22.0');
    expect(notices).toContain('Apache License');
    expect(notices).toContain('ThirdPartyNotices.txt');
    expect(notices).not.toContain('sharp@');
  } finally { await rm(root, { recursive: true, force: true }); }
}, 600_000);
