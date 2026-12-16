import { build } from 'esbuild';
import { copyFile, mkdir, readdir, rm } from 'node:fs/promises';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyDesktopWeb, copyRuntimeFiles, desktopKeyringBinding, writeRuntimeLicenses } from '../../../scripts/package-desktop.ts';
import { prepareSemanticRuntime, semanticEnvironment } from '../../../scripts/semantic-runtime-package.ts';
import { prepareTranscriptionRuntime, transcriptionEnvironment } from '../../../scripts/transcription-runtime-package.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const project = path.resolve(root, '../..');
const dist = path.join(root, 'dist');
const bundled = process.argv.includes('--bundle');
const require = createRequire(import.meta.url);
const banner = { js: "import { createRequire as __packageRequire } from 'node:module'; import { fileURLToPath as __packageFileURL } from 'node:url'; import { dirname as __packageDirname } from 'node:path'; const require = __packageRequire(import.meta.url); const __filename = __packageFileURL(import.meta.url); const __dirname = __packageDirname(__filename);" };
const nodeOptions = { bundle: true, platform: 'node' as const, format: 'esm' as const, packages: bundled ? 'bundle' as const : 'external' as const, target: 'node22', external: ['electron', '@napi-rs/keyring'], banner };

// Rebuild into Vite's clean output, then copy only deployable assets, never an old workspace tree.
execFileSync(process.execPath, [path.join(path.dirname(require.resolve('vite/package.json')), 'bin/vite.js'), 'build', '--config', 'apps/web/vite.config.ts'], { cwd: project, stdio: 'inherit', timeout: 120_000 });
await mkdir(path.join(dist, 'resources'), { recursive: true });
for (const directory of ['resources/web', 'resources/postgres', 'resources/licenses/pglite', 'resources/whisper-model', 'node_modules']) await rm(path.join(dist, directory), { recursive: true, force: true });
await Promise.all([rm(path.join(dist, 'transcription-worker.mjs'), { force: true }), rm(path.join(dist, 'resources/licenses/transcription-runtime.txt'), { force: true })]);
await copyDesktopWeb(path.join(project, 'apps/web/dist'), path.join(dist, 'resources/web'));
const postgres = path.dirname(require.resolve('@electric-sql/pglite'));
await copyRuntimeFiles(postgres, path.join(dist, 'resources/postgres'), ['pglite.wasm', 'initdb.wasm', 'pglite.data']);
const postgresPackage = path.dirname(postgres);
await copyRuntimeFiles(postgresPackage, path.join(dist, 'resources/licenses/pglite'), ['LICENSE', ...((await readdir(postgresPackage)).includes('NOTICE') ? ['NOTICE'] : [])]);
const keyring = path.dirname(require.resolve('@napi-rs/keyring'));
const binding = desktopKeyringBinding();
const native = path.dirname(createRequire(path.join(keyring, 'index.js')).resolve(`@napi-rs/${binding}/package.json`));
await copyRuntimeFiles(keyring, path.join(dist, 'node_modules/@napi-rs/keyring'), ['index.js', 'package.json', 'LICENSE']);
await copyRuntimeFiles(native, path.join(dist, `node_modules/@napi-rs/${binding}`), ['package.json', `keyring.${binding.slice('keyring-'.length)}.node`, 'LICENSE.third-party.md']);
await Promise.all([
  build({ ...nodeOptions, banner: { js: `${banner.js}\n${semanticEnvironment}` }, entryPoints: [path.join(root, 'src/main.ts')], outfile: path.join(dist, 'main.mjs') }),
  build({ ...nodeOptions, entryPoints: [path.join(root, 'src/file-worker.ts')], outfile: path.join(dist, 'file-worker.mjs') }),
  build({ ...nodeOptions, packages: 'bundle', banner: { js: `${banner.js}\n${semanticEnvironment}\n${transcriptionEnvironment}` }, entryPoints: [path.join(root, 'src/api-worker.ts')], outfile: path.join(dist, 'api-worker.mjs') }),
  build({ entryPoints: [path.join(root, 'src/preload.ts')], outfile: path.join(dist, 'preload.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22' }),
  build({ entryPoints: [path.join(root, 'src/local-files.ts')], outfile: path.join(dist, 'resources/local-files.js'), bundle: true, platform: 'browser', format: 'iife', target: 'chrome140' }),
  copyFile(path.join(root, 'resources/local-files.html'), path.join(dist, 'resources/local-files.html')),
]);
await copyRuntimeFiles(path.join(project,'packages/core/resources'),path.join(dist,'resources/export'),['NotoSansCJKsc-Regular.otf','NotoSansCJK-LICENSE']);
const pdfkit = require.resolve('pdfkit');
const fontkit = createRequire(pdfkit).resolve('fontkit');
await copyRuntimeFiles(path.dirname(createRequire(fontkit).resolve('unicode-properties')),dist,['data.trie']);
await copyRuntimeFiles(path.dirname(pdfkit),dist,['data/sRGB_IEC61966_2_1.icc']);
const exportRuntime = await build({ ...nodeOptions,packages:'bundle',metafile:true,entryPoints:[path.join(project,'apps/api/src/library-export-worker.mjs')],outfile:path.join(dist,'library-export-worker.mjs') });
const [extractionRuntime,scriptRuntime] = await Promise.all([
  build({ ...nodeOptions,packages:'bundle',metafile:true,entryPoints:[path.join(project,'apps/api/src/document-extraction-worker.mjs')],outfile:path.join(dist,'document-extraction-worker.mjs') }),
  build({ bundle:true,platform:'node',format:'cjs',target:'node22',metafile:true,entryPoints:[path.join(project,'packages/agent/src/quickjs-runtime.cjs')],outfile:path.join(dist,'quickjs-runtime.cjs') }),
]);
await copyRuntimeFiles(path.join(project,'packages/agent/src'),dist,['script-sandbox-worker.cjs']);
await copyRuntimeFiles(path.dirname(require.resolve('@jitl/quickjs-wasmfile-release-sync')),dist,['emscripten-module.wasm']);
await writeRuntimeLicenses([...Object.keys(extractionRuntime.metafile.inputs),...Object.keys(scriptRuntime.metafile.inputs),...Object.keys(exportRuntime.metafile.inputs)],path.join(dist,'resources/licenses/workspace-runtime.txt'));
await prepareSemanticRuntime({ project, destination: dist, modelDirectory: path.resolve(process.env.AI_NOTES_SEMANTIC_MODEL_DIR ?? path.join(project, '.data/semantic-model')) });
await prepareTranscriptionRuntime({ project, destination: dist, modelDirectory: path.resolve(process.env.AI_NOTES_WHISPER_MODEL_DIR ?? path.join(project, '.data/whisper-model')) });
if (!process.argv.includes('--build-only')) {
  const { default: electron } = await import('electron');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron as unknown as string, [path.join(dist, 'main.mjs')], { env, stdio: 'inherit' });
  child.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', (code) => { process.exitCode = code ?? 1; });
}
