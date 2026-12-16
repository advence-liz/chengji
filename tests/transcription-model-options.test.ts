import { describe, expect, it } from 'vitest';
import { transcriptionModelOptions } from '../apps/api/src/transcription-model-options.mjs';

describe('offline transcription model options', () => {
  it('disables the CPU memory arena to avoid Electron allocator traps during Whisper inference', () => {
    expect(transcriptionModelOptions).toMatchObject({ dtype: 'q8', device: 'cpu', local_files_only: true });
    expect(transcriptionModelOptions.session_options).toEqual({ enableCpuMemArena: false });
    expect(Object.isFrozen(transcriptionModelOptions)).toBe(true);
    expect(Object.isFrozen(transcriptionModelOptions.session_options)).toBe(true);
  });
});
