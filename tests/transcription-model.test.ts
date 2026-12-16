import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createLocalAudioTranscriber, transcriptionModel, transcriptionModelFiles, verifyTranscriptionModel } from '../apps/api/src/transcription.ts';

const directories: string[] = [];
async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'ai-notes-transcription-model-'));
  directories.push(path);
  return path;
}
afterEach(async () => {
  for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true });
});

describe('offline transcription model preparation and verification', () => {
  it('fails closed when the prepared model is missing or its manifest is incomplete', async () => {
    const missing = await directory();
    await expect(verifyTranscriptionModel(missing)).rejects.toMatchObject({ status: 503, code: 'TRANSCRIPTION_MODEL_UNAVAILABLE' });
    await writeFile(join(missing, 'manifest.json'), JSON.stringify({ format: 'ai-notes-transcription-model', version: 1, model: transcriptionModel, license: 'MIT', files: { LICENSE: transcriptionModelFiles.LICENSE } }));
    await expect(verifyTranscriptionModel(missing)).rejects.toMatchObject({ status: 503, code: 'TRANSCRIPTION_MODEL_UNAVAILABLE' });
  });

  it('does not overwrite an existing model directory whose manifest does not match the pinned model', async () => {
    const target = await directory();
    await writeFile(join(target, 'manifest.json'), JSON.stringify({ format: 'ai-notes-transcription-model', version: 1, model: 'altered', license: 'MIT', files: transcriptionModelFiles }));
    await writeFile(join(target, 'LICENSE'), 'retain existing bytes');
    const before = await readFile(join(target, 'manifest.json'), 'utf8');
    await expect(promisify(execFile)(process.execPath, ['--import', 'tsx', resolve('scripts/prepare-transcription-model.ts'), '--directory', target], { timeout: 10_000 })).rejects.toMatchObject({ code: 1 });
    expect(await readFile(join(target, 'manifest.json'), 'utf8')).toBe(before);
    expect(await readFile(join(target, 'LICENSE'), 'utf8')).toBe('retain existing bytes');
  });
});

const preparedModel = process.env.AI_NOTES_WHISPER_MODEL_DIR ?? resolve('.data/whisper-model');
it.runIf(existsSync(join(preparedModel, 'manifest.json')))('decodes WAV silence and runs non-silent native inference with the built-in decoder even when ffmpeg is unavailable', async () => {
  const folder = await directory();
  const file = join(folder, 'silence.wav');
  const buffer = Buffer.alloc(16044);
  buffer.write('RIFF'); buffer.writeUInt32LE(buffer.length - 8, 4); buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(16000, 24); buffer.writeUInt32LE(32000, 28); buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36); buffer.writeUInt32LE(16000, 40);
  await writeFile(file, buffer);
  const toneFile = join(folder, 'tone.wav');
  const frames = 16000;
  const tone = Buffer.alloc(44 + frames * 2);
  tone.write('RIFF'); tone.writeUInt32LE(tone.length - 8, 4); tone.write('WAVEfmt ', 8);
  tone.writeUInt32LE(16, 16); tone.writeUInt16LE(1, 20); tone.writeUInt16LE(1, 22);
  tone.writeUInt32LE(16000, 24); tone.writeUInt32LE(32000, 28); tone.writeUInt16LE(2, 32); tone.writeUInt16LE(16, 34);
  tone.write('data', 36); tone.writeUInt32LE(frames * 2, 40);
  for (let index = 0; index < frames; index += 1) tone.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * index / 16000) * 0.3 * 32767), 44 + index * 2);
  await writeFile(toneFile, tone);
  const transcriber = createLocalAudioTranscriber({ modelDirectory: preparedModel, ffmpegPath: join(folder, 'missing-ffmpeg') });
  try {
    await expect(transcriber.transcribe({ path: file, mime: 'audio/wav', name: 'silence.wav' }, AbortSignal.timeout(120_000))).resolves.toBe('');
    const inferred = await transcriber.transcribe({ path: toneFile, mime: 'audio/wav', name: 'tone.wav' }, AbortSignal.timeout(180_000));
    expect(inferred.length).toBeGreaterThan(0);
  } finally {
    await transcriber.close();
  }
}, 300_000);
