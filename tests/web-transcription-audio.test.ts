import { describe, expect, it } from 'vitest';
import { encodeWavPcm16, prepareTranscriptionAudio, TRANSCRIPTION_SAMPLE_RATE } from '../apps/web/src/transcription-audio.ts';

describe('browser audio preparation for local transcription', () => {
  it('encodes 16-bit mono WAV and downmixes stereo safely', () => {
    expect(TRANSCRIPTION_SAMPLE_RATE).toBe(16000);
    const wav = encodeWavPcm16([new Float32Array([0, 0.5, -0.5, 1, -1])], 16000);
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    const ascii = (offset: number, length: number) => String.fromCharCode(...wav.slice(offset, offset + length));
    expect(ascii(0, 4)).toBe('RIFF');
    expect(ascii(8, 4)).toBe('WAVE');
    expect(ascii(12, 4)).toBe('fmt ');
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(ascii(36, 4)).toBe('data');
    expect(view.getUint32(40, true)).toBe(10);
    expect(Array.from({ length: 5 }, (_, index) => view.getInt16(44 + index * 2, true))).toEqual([0, 16384, -16384, 32767, -32768]);
    const stereo = encodeWavPcm16([new Float32Array([1, 0.5]), new Float32Array([-1, 0.5])], 8000);
    expect(new DataView(stereo.buffer, stereo.byteOffset, stereo.byteLength).getInt16(44, true)).toBe(0);
    expect(new DataView(stereo.buffer, stereo.byteOffset, stereo.byteLength).getInt16(46, true)).toBe(16384);
  });

  it('reports unsupported decoding environments without pretending audio was transcribed', async () => {
    await expect(prepareTranscriptionAudio(new Blob(['not audio'], { type: 'audio/wav' }))).rejects.toThrow('当前环境不支持解码录音');
  });
});
