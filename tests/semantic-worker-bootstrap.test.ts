import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { rewriteSemanticWorker } from '../scripts/semantic-runtime-package.ts';

const worker = fileURLToPath(new URL('../apps/api/src/semantic-worker.mjs', import.meta.url));
it('bundles identical text-only imports for LF and Windows CRLF checkouts', async () => {
  const source = (await readFile(worker, 'utf8')).replaceAll('\r\n', '\n');
  const lf = rewriteSemanticWorker(source, '/fixtures/transformers');
  const crlf = rewriteSemanticWorker(source.replaceAll('\n', '\r\n'), '/fixtures/transformers');
  expect(crlf).toBe(lf);
  expect(lf).toContain("import * as ort from 'onnxruntime-node';");
  expect(lf).not.toContain("require.resolve('@huggingface/transformers')");
  expect(lf).toContain('env.allowRemoteModels = false;');
  expect(lf).toContain("process.on('disconnect', () => process.exit(0))");
});
it('still rejects changed dependency bootstrap after normalizing Windows newlines', async () => {
  const source = (await readFile(worker, 'utf8')).replaceAll('\r\n', '\n').replace('src/tokenizers.js', 'src/models.js');
  for (const value of [source, source.replaceAll('\n', '\r\n')]) {
    expect(() => rewriteSemanticWorker(value, '/fixtures/transformers')).toThrow('Semantic worker text-only bootstrap changed');
  }
});
