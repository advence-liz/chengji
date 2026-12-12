/* eslint-disable @typescript-eslint/no-require-imports -- CJS preserves the Node loader's relative WASM path. */
const { newQuickJSWASMModuleFromVariant } = require('quickjs-emscripten-core');
const { QuickJSFFI } = require('@jitl/quickjs-wasmfile-release-sync/ffi');
const moduleLoader = require('@jitl/quickjs-wasmfile-release-sync/emscripten-module');

let modulePromise;
exports.getQuickJS = () => modulePromise ??= newQuickJSWASMModuleFromVariant({
  type: 'sync',
  importFFI: async () => QuickJSFFI,
  importModuleLoader: async () => moduleLoader,
});
