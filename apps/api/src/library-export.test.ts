import { mkdtemp, copyFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { expect, it } from 'vitest';

it('exports Chinese PDF in a standalone bundle without implicit standard-font modules', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ai-notes-export-bundle-'));
  let worker: Worker | undefined;
  try {
    const target = join(directory, 'library-export-worker.mjs');
    await build({ entryPoints: [new URL('./library-export-worker.mjs', import.meta.url).pathname], outfile: target, bundle: true, packages: 'bundle', platform: 'node', format: 'esm', target: 'node22', banner: { js: "import { createRequire as __createRequire } from 'node:module'; import { fileURLToPath as __fileURLToPath } from 'node:url'; import { dirname as __dirnameOf } from 'node:path'; const require = __createRequire(import.meta.url); const __dirname = __dirnameOf(__fileURLToPath(import.meta.url));" } });
    const require = createRequire(import.meta.url);
    const pdfkit = require.resolve('pdfkit');
    const fontkit = createRequire(pdfkit).resolve('fontkit');
    await copyFile(join(dirname(createRequire(fontkit).resolve('unicode-properties')), 'data.trie'), join(directory, 'data.trie'));
    worker = new Worker(pathToFileURL(target), { env: {}, workerData: { text: '中文成果\n旅行预算', format: 'pdf', fontPath: new URL('../../../packages/core/resources/NotoSansCJKsc-Regular.otf', import.meta.url).pathname } });
    const result = await new Promise<{bytes?: Uint8Array; error?: string}>((resolve, reject) => {
      worker!.once('message', resolve); worker!.once('error', reject);
      worker!.once('exit', code => { if (code !== 0) reject(new Error(`Export worker exited ${code}`)); });
    });
    expect(result.error).toBeUndefined();
    expect(Buffer.from(result.bytes!).subarray(0, 5).toString()).toBe('%PDF-');
  } finally {
    await worker?.terminate();
    await rm(directory, { recursive: true, force: true });
  }
});
