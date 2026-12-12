import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { runSandboxScript } from './script-sandbox.ts';

it('evaluates an expression or input function as JSON without a host runtime', async () => {
  expect(await runSandboxScript({ code: 'input.values.reduce((sum,n)=>sum+n,0)', input: { values: [2, 5] } })).toEqual({ value: 7, files: [] });
  expect(await runSandboxScript({ code: '(input) => ({doubled:input.value*2})', input: { value: 4 } })).toEqual({ value: { doubled: 8 }, files: [] });
});

it('collects bounded text artifacts but never executes or renders their content', async () => {
  const result = await runSandboxScript({ code: '(input) => { emitFile("report.md","text/markdown",`# ${input.title}`); emitFile("data.csv","text/csv","a,b\\n1,2"); return {count:2}; }', input: { title: '结果' } });
  expect(result).toEqual({ value: { count: 2 }, files: [{ name: 'report.md', mime: 'text/markdown', text: '# 结果' }, { name: 'data.csv', mime: 'text/csv', text: 'a,b\n1,2' }] });
});

it('does not expose shell, filesystem, network or worker host objects', async () => {
  const result = await runSandboxScript({ code: '[typeof process,typeof require,typeof fetch,typeof WebSocket,typeof Bun,typeof Deno,typeof std,typeof os]', input: null });
  expect(result.value).toEqual(Array(8).fill('undefined'));
  await expect(runSandboxScript({ code: 'Function("return process")()', input: null })).rejects.toMatchObject({ code: 'SCRIPT_FAILED' });
});

it('interrupts loops and regex backtracking within the deadline and remains usable afterward', async () => {
  for (const code of ['() => { while(true) {} }', '() => /^(a+)+$/.test("a".repeat(40)+"!")']) {
    const start = Date.now();
    await expect(runSandboxScript({ code, input: null })).rejects.toMatchObject({ code: 'SCRIPT_TIMEOUT' });
    expect(Date.now() - start).toBeLessThan(4000);
  }
  expect((await runSandboxScript({ code: '42', input: null })).value).toBe(42);
});

it('limits guest heap and stack without crashing the host process', async () => {
  await expect(runSandboxScript({ code: '() => new ArrayBuffer(32 * 1024 * 1024)', input: null })).rejects.toMatchObject({ code: 'SCRIPT_FAILED' });
  await expect(runSandboxScript({ code: '() => { function recur(){return 1+recur()} return recur(); }', input: null })).rejects.toMatchObject({ code: 'SCRIPT_FAILED' });
  expect((await runSandboxScript({ code: '1+1', input: null })).value).toBe(2);
});

it('bounds artifact count, output bytes and filenames', async () => {
  for (const code of [
    '() => { for(let i=0;i<6;i++) emitFile(String(i)+".txt","text/plain","x"); return null; }',
    '() => { emitFile("huge.txt","text/plain","x".repeat(1024*1024+1)); return null; }',
    '() => { emitFile("../escape.txt","text/plain","x"); return null; }',
    '() => { emitFile("code.js","application/javascript","alert(1)"); return null; }',
    '"x".repeat(1024*1024+1)',
  ]) await expect(runSandboxScript({ code, input: null })).rejects.toMatchObject({ code: 'SCRIPT_OUTPUT_LIMIT' });
});

it('rejects cancellation before execution and terminates a running worker', async () => {
  const before = new AbortController(); before.abort();
  await expect(runSandboxScript({ code: '42', input: null, signal: before.signal })).rejects.toMatchObject({ name: 'AbortError' });
  const during = new AbortController();
  const result = runSandboxScript({ code: '() => { while(true) {} }', input: null, signal: during.signal });
  const timer = setTimeout(() => during.abort(), 50);
  try { await expect(result).rejects.toMatchObject({ name: 'AbortError' }); }
  finally { clearTimeout(timer); }
});

it('runs the bundled worker and release-only runtime without node_modules', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ai-notes-quickjs-bundle-'));
  try {
    const source = (name: string) => fileURLToPath(new URL(name, import.meta.url));
    await build({ entryPoints: [source('./script-sandbox.ts')], outfile: join(directory, 'sandbox.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node24', legalComments: 'none' });
    await build({ entryPoints: [source('./script-sandbox-worker.cjs')], outfile: join(directory, 'script-sandbox-worker.cjs'), bundle: true, platform: 'node', format: 'cjs', target: 'node24', external: ['./quickjs-runtime.cjs'], legalComments: 'none' });
    await build({ entryPoints: [source('./quickjs-runtime.cjs')], outfile: join(directory, 'quickjs-runtime.cjs'), bundle: true, platform: 'node', format: 'cjs', target: 'node24', legalComments: 'none' });
    await copyFile(createRequire(import.meta.url).resolve('@jitl/quickjs-wasmfile-release-sync/wasm'), join(directory, 'emscripten-module.wasm'));
    expect((await readdir(directory)).sort()).toEqual(['emscripten-module.wasm', 'quickjs-runtime.cjs', 'sandbox.mjs', 'script-sandbox-worker.cjs']);
    const program = `import {runSandboxScript} from './sandbox.mjs'; const result=await runSandboxScript({code:'input => { emitFile("proof.csv","text/csv","value\\\\n7"); return input.values.reduce((sum,n)=>sum+n,0); }',input:{values:[2,5]}});process.stdout.write(JSON.stringify(result));`;
    const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', program], { cwd: directory, env: { ...process.env, NODE_PATH: '' }, timeout: 5000 });
    expect(JSON.parse(result.stdout)).toEqual({ value: 7, files: [{ name: 'proof.csv', mime: 'text/csv', text: 'value\n7' }] });
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 20_000);

it('rejects malformed scripts and non-JSON output without host effects', async () => {
  for (const code of ['{bad syntax', '1n', 'undefined', '() => { const a={};a.self=a;return a; }']) await expect(runSandboxScript({ code, input: null })).rejects.toMatchObject({ code: 'SCRIPT_FAILED' });
});
