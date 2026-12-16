// Electron's Chromium PartitionAlloc traps on the 2 GiB aligned arena extension
// that ONNX Runtime's BFCArena requests during Whisper inference on macOS arm64.
// Exact CPU allocations avoid that allocator path while keeping native inference local.
export const transcriptionModelOptions = Object.freeze({
  dtype: 'q8',
  device: 'cpu',
  local_files_only: true,
  session_options: Object.freeze({ enableCpuMemArena: false }),
});
