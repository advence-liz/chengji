import { extname } from 'node:path';
import { Worker } from 'node:worker_threads';

export type DocumentExtraction = { text: string | null; extraction: 'ready' | 'unavailable'; reason?: string };
export type ExtractionOptions = { signal?: AbortSignal; timeoutMs?: number; workerURL?: URL };
const unavailable = (reason: string): DocumentExtraction => ({ text: null, extraction: 'unavailable', reason });
const formats: Record<string, string> = { '.pdf': 'pdf', '.docx': 'docx', '.xlsx': 'xlsx', '.pptx': 'pptx' };
const mimeFormats: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};
let active = 0;

export async function extractDocument(buffer: Buffer, filename: string, mime: string, options: ExtractionOptions = {}): Promise<DocumentExtraction> {
  if (options.signal?.aborted) return unavailable('资料解析已取消，原件未改动');
  if (buffer.length > 20 * 1024 * 1024) return unavailable('资料超过 20 MB 解析上限');
  const format = formats[extname(filename).toLowerCase()] ?? mimeFormats[mime.toLowerCase()];
  if (!format) return unavailable('暂不支持此资料格式的文本提取');
  if (active >= 2) return unavailable('资料解析并发已满，请稍后重试');
  active += 1;
  let worker: Worker;
  try {
    const bytes = Uint8Array.from(buffer);
    worker = new Worker(options.workerURL ?? new URL('./document-extraction-worker.mjs', import.meta.url), {
      workerData: { bytes, format }, transferList: [bytes.buffer], execArgv: [], env: {},
      resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    });
  } catch { active -= 1; return unavailable('资料解析器无法启动，原件未改动'); }
  return new Promise(resolve => {
    let settled = false;
    const finish = (result: DocumentExtraction) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', cancel);
      void worker.terminate().finally(() => { active -= 1; resolve(result); });
    };
    const cancel = () => finish(unavailable('资料解析已取消，原件未改动'));
    const timer = setTimeout(() => finish(unavailable('资料解析超时，原件已保留，可重试')), Math.max(1, Math.min(options.timeoutMs ?? 10_000, 10_000)));
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) { cancel(); return; }
    worker.once('message', (result: DocumentExtraction) => finish(result));
    worker.once('error', () => finish(unavailable('资料无法在解析资源限制内完成，原件已保留')));
    worker.once('exit', () => finish(unavailable('资料解析未完成，原件已保留')));
  });
}
