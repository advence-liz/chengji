/* eslint-disable @typescript-eslint/no-require-imports -- Electron's packaged worker is a CommonJS Node entry. */
const { parentPort, workerData } = require('node:worker_threads');
const { getQuickJS } = require('./quickjs-runtime.cjs');

(async () => {
  let runtime, context;
  let timedOut = false, outputLimit = false;
  try {
    const quickJS = await getQuickJS();
    runtime = quickJS.newRuntime();
    runtime.setMemoryLimit(16 * 1024 * 1024);
    runtime.setMaxStackSize(1024 * 1024);
    const deadline = Date.now() + 1000;
    runtime.setInterruptHandler(() => { timedOut = Date.now() >= deadline; return timedOut; });
    context = runtime.newContext();
    const files = [];
    let bytes = 0;
    const types = { md: 'text/markdown', txt: 'text/plain', csv: 'text/csv', json: 'application/json', html: 'text/html', svg: 'image/svg+xml' };
    const emit = context.newFunction('emitFile', (...args) => {
      if (args.length !== 3 || args.some(value => context.typeof(value) !== 'string')) { outputLimit = true; throw Error('Invalid file'); }
      const [name, mime, text] = args.map(value => context.getString(value));
      const extension = name.split('.').at(-1);
      bytes += Buffer.byteLength(JSON.stringify({ name, mime, text }), 'utf8');
      if (files.length >= 5 || !name || name.length > 180 || /[\\/\p{Cc}]/u.test(name) || !Object.hasOwn(types, extension) || types[extension] !== mime || bytes > 1024 * 1024) { outputLimit = true; throw Error('Output limit'); }
      files.push({ name, mime, text });
    });
    context.setProp(context.global, 'emitFile', emit); emit.dispose();
    const code = '(function(input){"use strict";const stringify=JSON.stringify;const result=(' + workerData.code + ');const value=typeof result==="function"?result(input):result;if(value&&typeof value.then==="function")throw Error("Async output unsupported");return stringify(value);})(JSON.parse(' + JSON.stringify(workerData.inputJson) + '))';
    const result = context.evalCode(code, 'personal-script.js');
    if (result.error) {
      result.error.dispose();
      parentPort.postMessage({ error: outputLimit ? 'SCRIPT_OUTPUT_LIMIT' : timedOut ? 'SCRIPT_TIMEOUT' : 'SCRIPT_FAILED' });
    } else {
      try {
        if (context.typeof(result.value) !== 'string') throw Error('Non JSON result');
        const valueJson = context.getString(result.value);
        if (outputLimit || bytes + Buffer.byteLength(valueJson, 'utf8') > 1024 * 1024) parentPort.postMessage({ error: 'SCRIPT_OUTPUT_LIMIT' });
        else parentPort.postMessage({ valueJson, files });
      } finally { result.value.dispose(); }
    }
  } catch {
    parentPort.postMessage({ error: outputLimit ? 'SCRIPT_OUTPUT_LIMIT' : timedOut ? 'SCRIPT_TIMEOUT' : 'SCRIPT_FAILED' });
  } finally {
    if (context) context.dispose();
    if (runtime) runtime.dispose();
    parentPort.close();
  }
})();
