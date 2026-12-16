import { spawn } from 'node:child_process';
import { basename, dirname, sep } from 'node:path';
import { pipeline, env } from '@huggingface/transformers';
import * as OpenCC from 'opencc-js';

const [modelDirectory, ffmpegPath = 'ffmpeg', language = 'zh'] = process.argv.slice(2);
if (typeof modelDirectory !== 'string' || !modelDirectory || typeof process.send !== 'function') throw new Error('Transcription execution requires a trusted child-process launch');
const send = value => {
  if (process.connected) process.send(value, error => { if (error) process.exit(1); });
};
process.on('disconnect', () => process.exit(0));

env.localModelPath = dirname(modelDirectory) + sep;
env.allowRemoteModels = false;
env.allowLocalModels = true;
env.useBrowserCache = false;
env.useFSCache = false;
globalThis.fetch = () => { throw new Error('Network is disabled in the transcription worker'); };

const SAMPLE_RATE = 16000;
const MAX_SECONDS = 30 * 60;
const MAX_BYTES = SAMPLE_RATE * 2 * MAX_SECONDS;
const converter = OpenCC.Converter({ from: 't', to: 'cn' });

const codedError = code => Object.assign(new Error(code), { code });

function decode(filePath) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, ['-v', 'error', '-nostdin', '-i', filePath, '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let total = 0;
    let finished = false;
    const finish = (error, buffer) => {
      if (finished) return;
      finished = true;
      if (error) {
        try { child.kill('SIGKILL'); } catch { /* The decoder may already have exited. */ }
        reject(error);
      } else resolve(buffer);
    };
    child.stdout.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BYTES) { finish(codedError('TOO_LONG')); return; }
      chunks.push(chunk);
    });
    child.stderr.resume();
    child.once('error', () => finish(codedError('AUDIO')));
    child.once('close', code => {
      if (code !== 0) return finish(codedError('AUDIO'));
      const buffer = Buffer.concat(chunks);
      if (buffer.length % 2) return finish(codedError('AUDIO'));
      finish(undefined, buffer);
    });
  });
}

function toAudio(buffer) {
  const audio = new Float32Array(buffer.length / 2);
  let sum = 0;
  for (let index = 0; index < audio.length; index += 1) {
    const value = buffer.readInt16LE(index * 2) / 32768;
    audio[index] = value;
    sum += value * value;
  }
  return { audio, rms: audio.length ? Math.sqrt(sum / audio.length) : 0 };
}

let transcriber;
async function loadTranscriber() {
  if (!transcriber) {
    transcriber = await pipeline('automatic-speech-recognition', basename(modelDirectory), { dtype: 'q8', device: 'cpu', local_files_only: true });
  }
  return transcriber;
}

async function receive({ id, path: filePath }) {
  if (typeof id !== 'number' || typeof filePath !== 'string' || !filePath) {
    send({ id, error: 'FAILED' });
    return;
  }
  let model;
  try {
    model = await loadTranscriber();
  } catch {
    send({ id, error: 'MODEL' });
    return;
  }
  try {
    const pcm = await decode(filePath);
    if (!pcm.length) { send({ id, text: '' }); return; }
    const { audio, rms } = toAudio(pcm);
    if (audio.length < SAMPLE_RATE * 0.2 || rms < 0.002) { send({ id, text: '' }); return; }
    const output = await model(audio, { language, task: 'transcribe', chunk_length_s: 30, stride_length_s: 5 });
    const raw = typeof output?.text === 'string' ? output.text.trim() : '';
    send({ id, text: raw ? converter(raw).trim() : '' });
  } catch (error) {
    send({ id, error: error?.code === 'AUDIO' ? 'AUDIO' : error?.code === 'TOO_LONG' ? 'TOO_LONG' : 'FAILED' });
  }
}

process.on('message', value => {
  if (value && typeof value === 'object') void receive(value).catch(() => send({ id: value.id, error: 'FAILED' }));
});
