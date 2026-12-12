import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { basename, dirname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const modelDirectory = parentPort ? workerData?.modelDirectory : process.argv[2];
if (typeof modelDirectory !== 'string' || !modelDirectory || !parentPort && typeof process.send !== 'function') throw new Error('Semantic execution requires a trusted worker or child-process launch');
const send = value => {
  if (parentPort) parentPort.postMessage(value);
  else if (process.connected) process.send(value, error => { if (error) process.exit(1); });
};
if (!parentPort) process.on('disconnect', () => process.exit(0));
const require = createRequire(import.meta.url);
const transformersEntry = require.resolve('@huggingface/transformers');
const transformersDirectory = resolve(dirname(transformersEntry), '..');
const { AutoTokenizer } = await import(pathToFileURL(resolve(transformersDirectory, 'src/tokenizers.js')).href);
const { env } = await import(pathToFileURL(resolve(transformersDirectory, 'src/env.js')).href);
const ort = await import(pathToFileURL(createRequire(transformersEntry).resolve('onnxruntime-node')).href);
env.localModelPath = dirname(modelDirectory) + sep;
env.allowRemoteModels = false;
env.allowLocalModels = true;
env.useBrowserCache = false;
env.useFSCache = false;
globalThis.fetch = () => { throw new Error('Network is disabled in the semantic worker'); };
const tokenizer = await AutoTokenizer.from_pretrained(basename(modelDirectory), { local_files_only: true });
const session = await ort.InferenceSession.create(resolve(modelDirectory, 'onnx/model_quantized.onnx'), { intraOpNumThreads: 1, interOpNumThreads: 1 });
let active = false;
const receive = async ({ id, texts }) => {
  if (active || !Array.isArray(texts) || texts.length < 1 || texts.length > 8 || texts.some(text => typeof text !== 'string' || text.length > 4000)) {
    send({ id, error: 'Invalid or concurrent semantic request' });
    return;
  }
  active = true;
  try {
    const encoded = tokenizer(texts, { padding: false, truncation: false, return_tensor: false });
    const windows = [];
    for (let source = 0; source < texts.length; source++) {
      const length = encoded.input_ids[source].length;
      if (length > 8192) throw new Error('Semantic input exceeds token budget');
      for (let start = 1; start < length - 1 || start === 1; start += 126) {
        const end = Math.min(start + 126, length - 1);
        windows.push({ source, inputs: Object.fromEntries(session.inputNames.map(name => {
          const values = encoded[name][source];
          return [name, [values[0], ...values.slice(start, end), values.at(-1)]];
        })) });
      }
    }
    const sums = texts.map(() => Array(384).fill(0));
    const counts = texts.map(() => 0);
    for (let start = 0; start < windows.length; start += 8) {
      const batch = windows.slice(start, start + 8);
      const length = Math.max(...batch.map(window => window.inputs.input_ids.length));
      const feeds = Object.fromEntries(session.inputNames.map(name => [name, new ort.Tensor('int64', BigInt64Array.from(batch.flatMap(window => {
        const values = window.inputs[name];
        return [...values, ...Array(length - values.length).fill(name === 'input_ids' ? tokenizer.pad_token_id : 0)].map(BigInt);
      })), [batch.length, length])]));
      const output = await session.run(feeds);
      const hidden = output.last_hidden_state;
      if (!hidden || hidden.dims[2] !== 384) throw new Error('Unexpected embedding dimensions');
      for (const [row, window] of batch.entries()) {
        for (let token = 0; token < window.inputs.input_ids.length; token++) {
          if (!window.inputs.attention_mask[token]) continue;
          counts[window.source]++;
          for (let dimension = 0; dimension < 384; dimension++) sums[window.source][dimension] += hidden.data[(row * length + token) * 384 + dimension];
        }
      }
    }
    const vectors = sums.map((sum, index) => {
      const mean = sum.map(value => value / counts[index]);
      const norm = Math.hypot(...mean);
      if (!Number.isFinite(norm) || norm < 1e-12) throw new Error('Invalid embedding norm');
      return mean.map(value => value / norm);
    });
    if (Object.keys(require.cache).some(path => /[/\\](?:sharp|@img)[/\\]/.test(path))) throw new Error('Image runtime must not load');
    send({ id, vectors });
  } catch {
    send({ id, error: 'Local embedding failed' });
  } finally { active = false; }
};
if (parentPort) parentPort.on('message', receive);
else process.on('message', receive);
