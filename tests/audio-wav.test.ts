import { describe, expect, it } from 'vitest';
import { decodeWavToFloat32 } from '../apps/api/src/audio-decoding.mjs';

function riff(format: number, channels: number, sampleRate: number, bits: number, data: Buffer, options: { extensible?: boolean } = {}) {
  const bytesPerSample = bits / 8;
  const blockAlign = channels * bytesPerSample;
  const fmtBody = Buffer.alloc(options.extensible ? 40 : 16);
  fmtBody.writeUInt16LE(options.extensible ? 0xfffe : format, 0);
  fmtBody.writeUInt16LE(channels, 2);
  fmtBody.writeUInt32LE(sampleRate, 4);
  fmtBody.writeUInt32LE(sampleRate * blockAlign, 8);
  fmtBody.writeUInt16LE(blockAlign, 12);
  fmtBody.writeUInt16LE(bits, 14);
  if (options.extensible) {
    fmtBody.writeUInt16LE(22, 16);
    fmtBody.writeUInt16LE(bits, 18);
    fmtBody.writeUInt32LE(channels === 2 ? 3 : 4, 20);
    fmtBody.writeUInt16LE(format, 24);
    Buffer.from('000000001000800000aa00389b71', 'hex').copy(fmtBody, 26);
  }
  const header = Buffer.alloc(12);
  header.write('RIFF', 0);
  header.writeUInt32LE(4 + (8 + fmtBody.length) + (8 + data.length), 4);
  header.write('WAVE', 8);
  const fmtHeader = Buffer.alloc(8);
  fmtHeader.write('fmt ', 0);
  fmtHeader.writeUInt32LE(fmtBody.length, 4);
  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0);
  dataHeader.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, fmtHeader, fmtBody, dataHeader, data]);
}

function pcm16(samples: number[]) {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sample * 32768))), index * 2));
  return data;
}

describe('built-in offline WAV decoding', () => {
  it('decodes 16 kHz mono PCM WAV without spawning external tools', () => {
    const audio = decodeWavToFloat32(riff(1, 1, 16000, 16, pcm16([0, 0.5, -0.5, 0.75, -0.75])));
    expect(Array.from(audio)).toEqual([0, 0.5, -0.5, 0.75, -0.75]);
  });

  it('downmixes channels and resamples to 16 kHz', () => {
    const left = [0, 0.5, -0.5, 0];
    const right = [0, 0, 0, 0];
    const stereo = Buffer.alloc(16);
    for (let index = 0; index < 4; index += 1) {
      stereo.writeInt16LE(Math.round(left[index]! * 32768), index * 4);
      stereo.writeInt16LE(Math.round(right[index]! * 32768), index * 4 + 2);
    }
    const audio = decodeWavToFloat32(riff(1, 2, 8000, 16, stereo));
    expect(audio.length).toBe(8);
    const expected = [0, 0.125, 0.25, 0, -0.25, -0.125, 0, 0];
    expected.forEach((value, index) => expect(audio[index]).toBeCloseTo(value, 5));
  });

  it('supports 24-bit PCM, 32-bit float and extensible PCM headers', () => {
    const pcm24 = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0xc0]);
    expect(Array.from(decodeWavToFloat32(riff(1, 1, 16000, 24, pcm24)))).toEqual([0, 0.5, -0.5]);
    const floats = Buffer.alloc(8);
    floats.writeFloatLE(0.25, 0);
    floats.writeFloatLE(-0.75, 4);
    expect(Array.from(decodeWavToFloat32(riff(3, 1, 16000, 32, floats)))).toEqual([0.25, -0.75]);
    const extensible = decodeWavToFloat32(riff(1, 1, 16000, 16, pcm16([0.5, -0.5]), { extensible: true }));
    expect(Array.from(extensible)).toEqual([0.5, -0.5]);
  });

  it('rejects malformed audio and recordings beyond the duration bound', () => {
    const invalid = Buffer.from('not a wave file');
    for (const input of [invalid, riff(1, 1, 16000, 16, Buffer.alloc(3)), riff(1, 1, 16000, 16, pcm16([0])).subarray(0, 20)]) {
      expect(() => decodeWavToFloat32(input)).toThrow();
      try { decodeWavToFloat32(input); } catch (error) { expect((error as { code?: string }).code).toBe('AUDIO'); }
    }
    try { decodeWavToFloat32(riff(1, 1, 16000, 16, pcm16([0, 0, 0, 0])), { maxSeconds: 0.0001 }); } catch (error) { expect((error as { code?: string }).code).toBe('TOO_LONG'); }
    expect(() => decodeWavToFloat32(riff(1, 1, 16000, 16, pcm16([0, 0, 0, 0])), { maxSeconds: 0.0001 })).toThrow();
  });
});
