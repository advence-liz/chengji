function codedError(code, message) {
  return Object.assign(new Error(message || code), { code });
}

function ascii(bytes, offset, length) {
  let text = '';
  for (let index = 0; index < length; index += 1) text += String.fromCharCode(bytes[offset + index] ?? 0);
  return text;
}

function readSample(format, bits, view, offset) {
  if (format === 1) {
    if (bits === 8) return (view.getUint8(offset) - 128) / 128;
    if (bits === 16) return view.getInt16(offset, true) / 32768;
    if (bits === 24) {
      let value = view.getUint8(offset) | (view.getUint8(offset + 1) << 8) | (view.getUint8(offset + 2) << 16);
      if (value & 0x800000) value -= 0x1000000;
      return value / 8388608;
    }
    if (bits === 32) return view.getInt32(offset, true) / 2147483648;
  }
  if (format === 3) {
    if (bits === 32) return view.getFloat32(offset, true);
    if (bits === 64) return view.getFloat64(offset, true);
  }
  throw codedError('UNSUPPORTED_WAV', 'Unsupported WAV encoding');
}

function clamp(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-1, Math.min(1, value));
}

export function decodeWavToFloat32(bytes, options = {}) {
  const targetRate = options.targetRate ?? 16000;
  const maxSeconds = options.maxSeconds ?? 30 * 60;
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!Number.isInteger(targetRate) || targetRate <= 0 || !Number.isFinite(maxSeconds) || maxSeconds <= 0) throw codedError('AUDIO', 'Invalid WAV decoding options');
  if (input.length < 12 || ascii(input, 0, 4) !== 'RIFF' || ascii(input, 8, 4) !== 'WAVE') throw codedError('AUDIO', 'Not a RIFF WAVE file');
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  let formatChunk; let dataOffset = -1; let dataSize = 0;
  let offset = 12;
  while (offset + 8 <= input.length) {
    const id = ascii(input, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (size > input.length - body) throw codedError('AUDIO', 'Truncated WAV chunk');
    if (id === 'fmt ') {
      if (size < 16) throw codedError('AUDIO', 'Short WAV format chunk');
      formatChunk = { offset: body, size };
    } else if (id === 'data') {
      if (dataOffset >= 0) throw codedError('AUDIO', 'Duplicate WAV data chunk');
      dataOffset = body;
      dataSize = size;
    }
    offset = body + size + (size % 2);
  }
  if (!formatChunk || dataOffset < 0) throw codedError('AUDIO', 'Missing WAV format or data chunk');
  let format = view.getUint16(formatChunk.offset, true);
  const channels = view.getUint16(formatChunk.offset + 2, true);
  const sampleRate = view.getUint32(formatChunk.offset + 4, true);
  const bits = view.getUint16(formatChunk.offset + 14, true);
  if (format === 0xfffe) {
    if (formatChunk.size < 40) throw codedError('AUDIO', 'Incomplete extensible WAV format chunk');
    format = view.getUint16(formatChunk.offset + 24, true);
  }
  if (format !== 1 && format !== 3) throw codedError('UNSUPPORTED_WAV', 'Unsupported WAV format');
  if (channels < 1 || channels > 32 || sampleRate < 1 || sampleRate > 384000) throw codedError('AUDIO', 'Invalid WAV channel or sample rate');
  if ((format === 1 && ![8, 16, 24, 32].includes(bits)) || (format === 3 && ![32, 64].includes(bits))) throw codedError('UNSUPPORTED_WAV', 'Unsupported WAV sample format');
  const bytesPerSample = bits / 8;
  const blockAlign = channels * bytesPerSample;
  if (dataSize % blockAlign !== 0) throw codedError('AUDIO', 'Misaligned WAV data chunk');
  const frames = dataSize / blockAlign;
  const outputFrames = sampleRate === targetRate ? frames : Math.round(frames * targetRate / sampleRate);
  if (outputFrames > Math.floor(maxSeconds * targetRate)) throw codedError('TOO_LONG', 'Audio is too long');
  if (!outputFrames) return new Float32Array(0);
  const mixed = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    const base = dataOffset + frame * blockAlign;
    for (let channel = 0; channel < channels; channel += 1) sum += readSample(format, bits, view, base + channel * bytesPerSample);
    mixed[frame] = clamp(sum / channels);
  }
  if (sampleRate === targetRate) return mixed;
  const output = new Float32Array(outputFrames);
  const ratio = sampleRate / targetRate;
  for (let index = 0; index < outputFrames; index += 1) {
    const position = index * ratio;
    const before = Math.floor(position);
    const fraction = position - before;
    const a = mixed[before] ?? 0;
    const b = mixed[before + 1] ?? a;
    output[index] = a + (b - a) * fraction;
  }
  return output;
}
