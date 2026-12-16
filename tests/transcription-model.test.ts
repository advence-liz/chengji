import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { transcriptionModel, transcriptionModelFiles, verifyTranscriptionModel } from '../apps/api/src/transcription.ts';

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
