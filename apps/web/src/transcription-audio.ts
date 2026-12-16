export const TRANSCRIPTION_SAMPLE_RATE = 16000;

function writeAscii(view: DataView, offset: number, text: string) {
  for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index));
}

export function encodeWavPcm16(channels: Float32Array[], sampleRate: number): Uint8Array {
  if (!channels.length || !Number.isInteger(sampleRate) || sampleRate <= 0) throw new Error('录音解码结果为空。');
  const frames = Math.min(...channels.map(channel => channel.length));
  const bytes = 44 + frames * 2;
  const buffer = new ArrayBuffer(bytes);
  const view = new DataView(buffer);
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, bytes - 8, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, frames * 2, true);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (const channel of channels) sum += channel[frame] ?? 0;
    const sample = Math.max(-1, Math.min(1, sum / channels.length));
    view.setInt16(44 + frame * 2, sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767), true);
  }
  return new Uint8Array(buffer);
}

export async function prepareTranscriptionAudio(input: Blob): Promise<File> {
  const scope = globalThis as typeof globalThis & { OfflineAudioContext?: typeof OfflineAudioContext; webkitOfflineAudioContext?: typeof OfflineAudioContext };
  const Context = scope.OfflineAudioContext ?? scope.webkitOfflineAudioContext;
  if (typeof Context !== 'function') throw new Error('当前环境不支持解码录音，仍可上传原始录音。');
  let decoded: AudioBuffer;
  try {
    const context = new Context(1, 1, TRANSCRIPTION_SAMPLE_RATE);
    const bytes = await input.arrayBuffer();
    decoded = await context.decodeAudioData(bytes);
  } catch {
    throw new Error('无法解码这段录音，仍可保存并播放原文件。');
  }
  const channels = Array.from({ length: decoded.numberOfChannels }, (_, index) => decoded.getChannelData(index));
  const wav = encodeWavPcm16(channels, decoded.sampleRate);
  return new File([wav.buffer as ArrayBuffer], 'transcription.wav', { type: 'audio/wav' });
}
