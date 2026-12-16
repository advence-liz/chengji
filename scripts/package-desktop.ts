import { execFileSync } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';
import { stageSemanticRuntime } from './semantic-runtime-package.ts';
import { stageTranscriptionRuntime } from './transcription-runtime-package.ts';

export const desktopAsar = { unpack: '{**/*.node,**/node_modules/onnxruntime-node/bin/**,**/resources/semantic-model/**,**/resources/whisper-model/**}' };

const project = fileURLToPath(new URL('..', import.meta.url));
async function regularDirectory(directory: string) {
  if (!(await lstat(directory)).isDirectory()) throw new Error('Desktop runtime directories must be regular directories');
}
export async function copyRuntimeFiles(source: string, target: string, files: string[]) {
  await regularDirectory(source);
  for (const name of files) {
    const segments = name.split('/');
    if (segments.some(segment => !segment || segment === '.' || segment === '..')) throw new Error('Invalid desktop runtime path');
    let directory = source;
    for (const segment of segments.slice(0, -1)) {
      directory = join(directory, segment);
      await regularDirectory(directory);
    }
    const file = join(source, name);
    if (!(await lstat(file)).isFile()) throw new Error('Desktop runtime inputs must be regular files');
    await mkdir(dirname(join(target, name)), { recursive: true });
    await copyFile(file, join(target, name));
  }
}

export function desktopKeyringBinding(platform = process.platform, arch = process.arch) {
  if (platform === 'win32' && arch === 'x64') return 'keyring-win32-x64-msvc';
  if ((platform !== 'darwin' && platform !== 'linux') || (arch !== 'arm64' && arch !== 'x64')) throw new Error('No desktop keyring binding configured for this platform');
  const libc = platform === 'linux' ? ((process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime ? '-gnu' : '-musl') : '';
  return `keyring-${platform}-${arch}${libc}`;
}

export async function copyDesktopWeb(source: string, target: string) {
  await copyRuntimeFiles(source, target, ['index.html']);
  const privateName = /(?:^|[._-])(?:private|secret|credentials|acceptance|smoke|test|data)(?:[._-]|$)/i;
  const asset = /^[a-zA-Z0-9][a-zA-Z0-9._-]*-[a-zA-Z0-9_-]{8,}\.(?:js|css|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|otf)$/;
  async function walk(relative: string) {
    await regularDirectory(join(source, relative));
    for (const entry of await readdir(join(source, relative), { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (!entry.isFile() && !entry.isDirectory()) throw new Error('Desktop web inputs must be regular files or directories');
      if (entry.name.startsWith('.') || privateName.test(entry.name)) continue;
      if (entry.isDirectory()) {
        if (relative || entry.name === 'assets') await walk(name);
      } else if (relative && asset.test(entry.name)) await copyRuntimeFiles(source, target, [name]);
    }
  }
  await walk('');
}

export async function writeRuntimeLicenses(inputs: string[], target: string, externalSupplements: { name: string; version: string; source: string; text: string }[] = []) {
  const packages = new Map<string, { name:string;version:string;license?:unknown }>();
  for (const input of inputs) {
    if (!/(?:^|[/\\])node_modules[/\\]/.test(input)) continue;
    let directory = dirname(resolve(project,input));
    while (directory !== dirname(directory)) {
      if (packages.has(directory)) break;
      try {
        const metadata = JSON.parse(await readFile(join(directory,'package.json'),'utf8'));
        if (typeof metadata.name === 'string' && typeof metadata.version === 'string') { packages.set(directory,metadata); break; }
      } catch (reason) { if ((reason as NodeJS.ErrnoException).code !== 'ENOENT') throw reason; }
      directory = dirname(directory);
    }
  }
  const sections: string[] = [];
  const supplements = [...JSON.parse(await readFile(join(project,'apps/desktop/resources/workspace-license-supplements.json'),'utf8')) as { name:string;version:string;source:string;text:string }[], ...externalSupplements];
  for (const [directory,metadata] of [...packages].sort((a,b) => a[1].name.localeCompare(b[1].name))) {
    const files = (await readdir(directory)).filter(name => /^(?:licen[cs]e|copying|notice)(?:[._-].*)?$/i.test(name));
    const texts: string[] = [];
    if (!files.length) {
      const supplement = supplements.find(item => item.name===metadata.name && item.version===metadata.version);
      if (supplement) texts.push(`Source: ${supplement.source}\n${supplement.text}`);
      else {
        const readme = (await readdir(directory)).find(name => /^readme\.(?:md|markdown)$/i.test(name));
        const text = readme ? await readFile(join(directory,readme),'utf8') : '';
        if (!text.includes('Permission is hereby granted') || !text.includes('THE SOFTWARE IS PROVIDED')) throw new Error(`Bundled dependency has no license text: ${metadata.name}`);
        texts.push(`${readme}\n${text}`);
      }
    }
    for (const name of files.sort()) if ((await lstat(join(directory,name))).isFile()) texts.push(`${name}\n${await readFile(join(directory,name),'utf8')}`);
    if (!texts.length) throw new Error(`Bundled dependency has no regular license file: ${metadata.name}`);
    sections.push(`${metadata.name}@${metadata.version}\nLicense: ${JSON.stringify(metadata.license ?? 'See license text')}\n${texts.join('\n\n')}`);
  }
  if (!sections.length) throw new Error('No bundled dependency licenses found');
  await mkdir(dirname(target),{ recursive:true });
  await writeFile(target,sections.join('\n\n========================================\n\n'));
}

export async function stageDesktop(source: string, target: string) {
  await regularDirectory(source);
  await mkdir(target);
  await copyRuntimeFiles(source, target, [
    'main.mjs', 'file-worker.mjs', 'api-worker.mjs', 'preload.cjs', 'resources/local-files.html', 'resources/local-files.js',
    'library-export-worker.mjs', 'data.trie', 'data/sRGB_IEC61966_2_1.icc', 'resources/export/NotoSansCJKsc-Regular.otf', 'resources/export/NotoSansCJK-LICENSE',
    'document-extraction-worker.mjs', 'script-sandbox-worker.cjs', 'quickjs-runtime.cjs', 'emscripten-module.wasm', 'resources/licenses/workspace-runtime.txt',
    'resources/postgres/pglite.wasm', 'resources/postgres/initdb.wasm', 'resources/postgres/pglite.data', 'resources/licenses/pglite/LICENSE',
  ]);
  const notice = 'resources/licenses/pglite/NOTICE';
  try { await lstat(join(source, notice)); await copyRuntimeFiles(source, target, [notice]); }
  catch (reason) { if ((reason as NodeJS.ErrnoException).code !== 'ENOENT') throw reason; }
  await regularDirectory(join(source, 'resources'));
  await copyDesktopWeb(join(source, 'resources/web'), join(target, 'resources/web'));
  const keyring = 'node_modules/@napi-rs/keyring';
  const binding = desktopKeyringBinding();
  const native = `node_modules/@napi-rs/${binding}`;
  await copyRuntimeFiles(source, target, [
    `${keyring}/index.js`, `${keyring}/package.json`, `${keyring}/LICENSE`,
    `${native}/package.json`, `${native}/keyring.${binding.slice('keyring-'.length)}.node`, `${native}/LICENSE.third-party.md`,
  ]);
  const keyringMetadata = JSON.parse(await readFile(join(target, keyring, 'package.json'), 'utf8'));
  const nativeMetadata = JSON.parse(await readFile(join(target, native, 'package.json'), 'utf8'));
  if (keyringMetadata.name !== '@napi-rs/keyring' || keyringMetadata.version !== '2.1.2' || keyringMetadata.main !== 'index.js' || nativeMetadata.name !== `@napi-rs/${binding}` || nativeMetadata.version !== keyringMetadata.version || nativeMetadata.main !== `keyring.${binding.slice('keyring-'.length)}.node`) throw new Error('Unexpected desktop keyring runtime package');
  await stageSemanticRuntime(source, target);
  await stageTranscriptionRuntime(source, target);
  const { version } = JSON.parse(await readFile(join(project, 'package.json'), 'utf8'));
  await writeFile(join(target, 'package.json'), JSON.stringify({ name: 'chengji-desktop', version, type: 'module', main: 'main.mjs' }));
}

async function main() {
  desktopKeyringBinding();
  // Allow the bounded first-machine model download as well as the desktop build.
  execFileSync(process.execPath, ['--import', 'tsx', 'apps/desktop/src/launch.ts', '--build-only', '--bundle'], { cwd: project, stdio: 'inherit', timeout: 600_000 });
  const temporary = await mkdtemp(join(tmpdir(), 'ai-notes-package-'));
  try {
    const stage = join(temporary, 'app');
    await stageDesktop(join(project, 'apps/desktop/dist'), stage);
    const { version: electronVersion } = JSON.parse(await readFile(join(project, 'node_modules/electron/package.json'), 'utf8'));
    const output = join(project, 'dist', `desktop-${Date.now()}`);
    const paths = await packager({ dir: stage, out: output, name: 'Chengji', executableName: 'Chengji', platform: process.platform as 'darwin' | 'linux' | 'win32', arch: process.arch as 'arm64' | 'x64', electronVersion, ...(process.env.AI_NOTES_ELECTRON_ZIP_DIR ? { electronZipDir: process.env.AI_NOTES_ELECTRON_ZIP_DIR } : {}), asar: desktopAsar, prune: false, overwrite: false, appBundleId: 'app.ainotes.desktop', protocols: [{ name: 'Chengji authentication', schemes: ['ainotes'] }] });
    console.log(JSON.stringify({ signed: false, notarized: false, purpose: 'local-development', paths }, null, 2));
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); } catch { console.error('Desktop packaging failed; no signing or publishing was performed'); process.exitCode = 1; }
}
