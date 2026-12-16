import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { DomainError } from '../../../packages/core/src/index.ts';

export const transcriptionModel = 'whisper-small-q8:2d67713f236afa48a18992566e7647f6ca848e13';
export const transcriptionModelRepository = 'https://huggingface.co/Xenova/whisper-small';
export const transcriptionModelRevision = '2d67713f236afa48a18992566e7647f6ca848e13';
export const transcriptionModelFiles: Readonly<Record<string, string>> = {
  LICENSE: 'b5d65a59060e68c4ff940e1eddfa6f94b2d68fdf58ed7f4dd57721c997e35e9d',
  'config.json': '5a6429d21d7a3379dd0861b74510f9f7076f32b563bffc9fcb072482d55ab3be',
  'generation_config.json': '0b7407a4e53a677f826e03c75d409e6f830663932bf43dda3b08c5efa2223279',
  'preprocessor_config.json': 'a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d',
  'tokenizer.json': '27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566',
  'tokenizer_config.json': '2a4c4281cf9f51ac6ccc406fdc711a087afe6530f671fa7b80953edc498275ce',
  'special_tokens_map.json': 'e67ae3a0aaa99abcd9f187138e12db1f65c16a14761c50ef10eef2c174a7a691',
  'added_tokens.json': 'ce949fe720c14311cb6c446e69cfe340dc669d7b006077a6feed6ae571dd7e88',
  'normalizer.json': 'bf1c507dc8724ca9cf9903640dacfb69dae2f00edee4f21ceba106a7392f26dd',
  'merges.txt': '2df2990a395e35e8dfbc7511e08c12d56018d8d04691e0133e5d63b21e154dc6',
  'vocab.json': '50d6a919f0a0601d56a04eb583c780d18553aa388254ba3158eb6a00f13e2c1a',
  'quant_config.json': '757dc2d96699ce44e209c63c79ee4d41758a4baff39de9c5bc59ad90de454e81',
  'onnx/encoder_model_quantized.onnx': '969f5ac12974340386bf7a02ea6626003e5e2dee396ffc6ab0eec282bf55ba06',
  'onnx/decoder_model_merged_quantized.onnx': 'fcfc6100dc7339e7507e10f8b274350be7c4f8d8b575f0293f94cc0e156d6d24',
};

export type AudioTranscriptionInput = { path: string; mime: string; name: string };
export type AudioTranscriber = (input: AudioTranscriptionInput, signal: AbortSignal) => Promise<string>;

function unavailable() {
  return new DomainError('TRANSCRIPTION_MODEL_UNAVAILABLE', '本地转写模型未准备好或校验失败，请先准备离线模型。录音已保留，可稍后重试。', 503);
}

function workerFailure(code?: string) {
  if (code === 'MODEL') return unavailable();
  if (code === 'AUDIO') return new DomainError('AUDIO_DECODE_FAILED', '无法解码这段录音，未生成文字。录音已保留。', 422);
  if (code === 'TOO_LONG') return new DomainError('AUDIO_TOO_LONG', '录音过长，无法自动转写。录音已保留。', 422);
  return new DomainError('TRANSCRIPTION_FAILED', '本地转写失败，录音已保留，请稍后重试。', 503);
}

export async function verifyTranscriptionModel(directory: string, signal?: AbortSignal) {
  try {
    signal?.throwIfAborted();
    const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), { encoding: 'utf8', signal })) as {
      format?: unknown; version?: unknown; model?: unknown; license?: unknown; files?: Record<string, string>;
    };
    if (manifest.format !== 'ai-notes-transcription-model' || manifest.version !== 1 || manifest.model !== transcriptionModel || manifest.license !== 'MIT'
      || !manifest.files || Object.keys(manifest.files).length !== Object.keys(transcriptionModelFiles).length
      || Object.entries(transcriptionModelFiles).some(([path, hash]) => manifest.files![path] !== hash)) throw new Error('Invalid transcription model manifest');
    for (const [path, expected] of Object.entries(transcriptionModelFiles)) {
      signal?.throwIfAborted();
      const hash = createHash('sha256');
      for await (const bytes of createReadStream(resolve(directory, path), { signal })) hash.update(bytes);
      if (hash.digest('hex') !== expected) throw new Error('Transcription model checksum mismatch');
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    throw unavailable();
  }
}

export function createLocalAudioTranscriber(options: { modelDirectory: string; ffmpegPath?: string; language?: string }) {
  const modelDirectory = resolve(options.modelDirectory);
  const ffmpegPath = options.ffmpegPath || process.env.AI_NOTES_FFMPEG_PATH || 'ffmpeg';
  const language = options.language || process.env.AI_NOTES_WHISPER_LANGUAGE || 'zh';
  let worker: ChildProcess | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let sequence = 0;
  let stopping: Promise<unknown> = Promise.resolve();
  let queue: Promise<void> = Promise.resolve();

  const stop = () => {
    if (idle) clearTimeout(idle);
    idle = undefined;
    const previous = worker;
    worker = undefined;
    stopping = stopping.then(() => new Promise<void>(done => {
      if (!previous?.pid || previous.exitCode !== null || previous.signalCode !== null) { done(); return; }
      const timer = setTimeout(() => { try { previous.kill('SIGKILL'); } catch { /* Already exited. */ } }, 1000);
      timer.unref();
      previous.once('exit', () => { clearTimeout(timer); done(); });
      try { previous.kill(); } catch { clearTimeout(timer); done(); }
    }));
    return stopping;
  };

  async function execute(input: AudioTranscriptionInput, signal: AbortSignal): Promise<string> {
    await stopping;
    signal.throwIfAborted();
    if (idle) clearTimeout(idle);
    if (worker && !worker.connected) await stop();
    await verifyTranscriptionModel(modelDirectory, signal);
    if (!worker) {
      worker = fork(new URL('./transcription-worker.mjs', import.meta.url), [modelDirectory, ffmpegPath, language], {
        env: { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
        execArgv: ['--max-old-space-size=1536', '--max-semi-space-size=32', '--stack-size=4096'],
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      worker.on('error', () => undefined);
    }
    const current = worker;
    const id = ++sequence;
    return new Promise<string>((done, reject) => {
      let settled = false;
      const finish = (error?: Error, text?: string) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', cancel);
        current.removeListener('message', message);
        current.removeListener('error', failed);
        current.removeListener('exit', exited);
        current.removeListener('disconnect', exited);
        if (error) { reject(error); void stop(); }
        else {
          idle = setTimeout(() => { void stop(); }, 60_000);
          idle.unref();
          done(text ?? '');
        }
      };
      const cancel = () => finish(signal.reason instanceof Error ? signal.reason : new DOMException('转写已取消', 'AbortError'));
      const failed = () => finish(new DomainError('TRANSCRIPTION_FAILED', '本地转写失败，录音已保留，请稍后重试。', 503));
      const exited = () => finish(new DomainError('TRANSCRIPTION_FAILED', '本地转写失败，录音已保留，请稍后重试。', 503));
      const message = (value: { id?: number; text?: string; error?: string }) => {
        if (value.id !== id) return;
        if (value.error !== undefined) finish(workerFailure(value.error));
        else if (typeof value.text !== 'string') finish(workerFailure());
        else finish(undefined, value.text);
      };
      current.on('message', message);
      current.once('error', failed);
      current.once('exit', exited);
      current.once('disconnect', exited);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      else {
        try {
          current.send({ id, path: input.path, mime: input.mime, name: input.name }, error => { if (error) failed(); });
        } catch { failed(); }
      }
    });
  }

  const transcribe: AudioTranscriber = (input, signal) => {
    const previous = queue;
    let release!: () => void;
    queue = new Promise<void>(resolve => { release = resolve; });
    return previous.catch(() => undefined).then(() => {
      signal.throwIfAborted();
      return execute(input, signal);
    }).finally(release);
  };

  return { transcribe, close: stop };
}

function audioMime(buffer: Buffer): string | undefined {
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav';
  if (buffer.toString('ascii', 0, 4) === 'OggS') return 'audio/ogg';
  if (buffer.toString('ascii', 0, 3) === 'ID3' || (buffer[0] === 255 && ((buffer[1] ?? 0) & 224) === 224)) return 'audio/mpeg';
  if (buffer.toString('ascii', 4, 8) === 'ftyp') return 'audio/mp4';
  if (buffer.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163]))) return 'audio/webm';
  return undefined;
}

export function registerAudioTranscriptionRoutes(app: FastifyInstance, deps: {
  pool: Pool;
  requireUser(request: FastifyRequest): Promise<string>;
  assetsDir: string;
  transcribe: AudioTranscriber;
}) {
  app.post('/api/transcription', async (request) => {
    await deps.requireUser(request);
    const file = await request.file();
    if (!file) throw new DomainError('MISSING_FILE', '请选择录音');
    const buffer = await file.toBuffer();
    const mime = file.mimetype === 'audio/x-wav' ? 'audio/wav' : file.mimetype;
    const actual = audioMime(buffer);
    if (!mime.startsWith('audio/') || !actual || actual !== mime) throw new DomainError('INVALID_MEDIA', '只有音频文件可以转写');
    const name = file.filename.replace(/[\\/\p{Cc}]/gu, '_').slice(0, 180) || '语音输入';
    const tempPath = join(deps.assetsDir, `.transcription-${randomUUID()}`);
    await writeFile(tempPath, buffer, { mode: 0o600, flag: 'wx' });
    const controller = new AbortController();
    const abort = () => controller.abort(new DOMException('转写已取消', 'AbortError'));
    request.raw.once('aborted', abort);
    try {
      const text = await deps.transcribe({ path: tempPath, mime, name }, controller.signal);
      return { text, model: transcriptionModel };
    } finally {
      request.raw.removeListener('aborted', abort);
      await rm(tempPath, { force: true });
    }
  });
  app.post('/api/assets/:id/transcription', async (request) => {
    const userId = await deps.requireUser(request);
    const assetId = z.string().uuid().parse((request.params as { id: string }).id);
    const result = await deps.pool.query('SELECT id,name,mime,object_key FROM assets WHERE id=$1 AND user_id=$2', [assetId, userId]);
    if (!result.rowCount) throw new DomainError('NOT_FOUND', '媒体文件不存在', 404);
    const asset = result.rows[0];
    const mime = String(asset.mime);
    if (!mime.startsWith('audio/')) throw new DomainError('INVALID_MEDIA', '只有音频附件可以转写', 400);
    let input: AudioTranscriptionInput = { path: join(deps.assetsDir, String(asset.object_key)), mime, name: String(asset.name) };
    let temporaryPath: string | undefined;
    const multipart = (request.headers['content-type'] ?? '').toLowerCase().startsWith('multipart/form-data');
    if (multipart) {
      const file = await request.file();
      if (!file) throw new DomainError('MISSING_FILE', '请选择录音');
      const buffer = await file.toBuffer();
      const preparedMime = file.mimetype === 'audio/x-wav' ? 'audio/wav' : file.mimetype;
      const actual = audioMime(buffer);
      if (!preparedMime.startsWith('audio/') || !actual || actual !== preparedMime) throw new DomainError('INVALID_MEDIA', '只有音频文件可以转写');
      const name = file.filename.replace(/[\\/\p{Cc}]/gu, '_').slice(0, 180) || '录音';
      const tempPath = join(deps.assetsDir, `.transcription-${randomUUID()}`);
      await writeFile(tempPath, buffer, { mode: 0o600, flag: 'wx' });
      temporaryPath = tempPath;
      input = { path: tempPath, mime: preparedMime, name };
    }
    const controller = new AbortController();
    const abort = () => controller.abort(new DOMException('转写已取消', 'AbortError'));
    request.raw.once('aborted', abort);
    try {
      const text = await deps.transcribe(input, controller.signal);
      return { text, model: transcriptionModel };
    } finally {
      request.raw.removeListener('aborted', abort);
      if (temporaryPath) await rm(temporaryPath, { force: true });
    }
  });
}
