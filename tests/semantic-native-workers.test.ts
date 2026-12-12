import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

it.skipIf(!process.env.AI_NOTES_SEMANTIC_MODEL_DIR)('supports simultaneous native semantic workers without crashing their host process', async () => {
  const workerURL = new URL('../apps/api/src/semantic-worker.mjs', import.meta.url).href;
  const script = `
    import { Worker } from 'node:worker_threads';
    const workers = Array.from({length: 3}, () => new Worker(new URL(${JSON.stringify(workerURL)}), {
      env: {}, execArgv: [], workerData: {modelDirectory: ${JSON.stringify(process.env.AI_NOTES_SEMANTIC_MODEL_DIR)}}
    }));
    try {
      const results = await Promise.all(workers.map((worker, index) => new Promise((resolve,reject) => {
        worker.once('error', reject);
        worker.once('exit', code => reject(new Error('Worker exited before responding: '+code)));
        worker.once('message', resolve);
        worker.postMessage({id:index+1,texts:['中文旅行预算与交通安排','Travel budget and transport']});
      })));
      console.log(JSON.stringify(results.map(result => ({id:result.id,error:result.error,dimensions:result.vectors?.map(vector=>vector.length)}))));
    } finally { await Promise.all(workers.map(worker=>worker.terminate())); }
  `;
  let failure = '';
  let stdout = '';
  try {
    ({stdout} = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {env:{PATH:process.env.PATH}, timeout:25_000, maxBuffer:1024*1024}));
  } catch (error) {
    failure = String((error as {stderr?:string}).stderr ?? error);
  }
  expect(failure, 'Native worker isolation must not abort its host process').toBe('');
  expect(JSON.parse(stdout)).toEqual([1,2,3].map(id=>({id,dimensions:[384,384]})));
}, 30_000);
