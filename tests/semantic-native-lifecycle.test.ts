import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const project = fileURLToPath(new URL('..', import.meta.url));
const source = new URL('../apps/api/src/semantic-search.ts', import.meta.url).href;

it.skipIf(!process.env.AI_NOTES_SEMANTIC_MODEL_DIR).each(['disconnect', 'send-callback', 'send-throw', 'kill-fallback', 'close-queue'])('settles %s once and contains cancellation to its owned child', async scenario => {
  const script = `
    import {createRequire,syncBuiltinESMExports} from 'node:module';
    import {EventEmitter} from 'node:events';
    const require=createRequire(${JSON.stringify(`${project}/package.json`)});
    const processes=require('node:child_process');
    // The synthetic child must retain the host like a real IPC handle does.
    const keepAlive=setInterval(()=>{},500);
    const children=[];const signals=[];let first=true;let started;
    const ready=new Promise(resolve=>{started=resolve;});
    processes.fork=(filename,args,options)=>{
      if(Object.keys(options.env).length || options.execArgv.join(',')!=='--max-old-space-size=384,--max-semi-space-size=32,--stack-size=4096')throw new Error('unsafe child launch');
      const child=new EventEmitter();children.push(child);
      Object.assign(child,{pid:42,connected:true,exitCode:null,signalCode:null});
      child.kill=signal=>{
        signals.push(signal??'SIGTERM');
        if(${JSON.stringify(scenario)}==='kill-fallback' && !signal)return true;
        queueMicrotask(()=>{child.signalCode=signal??'SIGTERM';child.connected=false;child.emit('exit',null,child.signalCode);});return true;
      };
      child.send=(input,callback)=>{
        started();
        if(first){first=false;
          if(${JSON.stringify(scenario)}==='send-throw')throw new Error('closed channel');
          if(${JSON.stringify(scenario)}==='send-callback')queueMicrotask(()=>{callback(new Error('closed channel'));child.emit('error',new Error('late channel error'));child.emit('message',{id:input.id,vectors:[Array(384).fill(1)]});});
          if(${JSON.stringify(scenario)}==='disconnect')queueMicrotask(()=>{child.connected=false;child.emit('disconnect');child.emit('error',new Error('late disconnect error'));child.emit('message',{id:input.id,vectors:[Array(384).fill(1)]});});
        }else queueMicrotask(()=>{callback(null);child.emit('message',{id:input.id,vectors:[Array(384).fill(1)]});});
        return true;
      };
      return child;
    };
    syncBuiltinESMExports();
    const {createSemanticSearch}=await import(${JSON.stringify(source)});
    const pool={query:async sql=>({rows:sql.includes('count(')?[{count:0,total:0,indexed:0,complete:0}]:[],rowCount:0})};
    const service=createSemanticSearch({pool,modelDirectory:${JSON.stringify(process.env.AI_NOTES_SEMANTIC_MODEL_DIR)}});
    const controller=new AbortController();let settlements=0;
    const outcome=service.search('synthetic-user',{q:'test'},controller.signal).then(()=>{settlements++;return 'completed';},error=>{settlements++;return error.name==='AbortError'?'cancelled':error.code;});
    await ready;
    if(${JSON.stringify(scenario)}==='close-queue'){
      const pending=service.search('synthetic-user',{q:'queued'}).then(()=>false,error=>error.name==='AbortError');
      await service.close();
      console.log(JSON.stringify({outcome:await outcome,settlements,queuedCancelled:await pending,children:children.length,signals}));
    }else{
      if(${JSON.stringify(scenario)}==='kill-fallback')controller.abort(new DOMException('test cancel','AbortError'));
      const failed=await outcome;
      const recovered=await service.search('synthetic-user',{q:'recover'});
      await service.close();
      console.log(JSON.stringify({outcome:failed,settlements,recovered:recovered.mode,children:children.length,signals,detached:children.every(child=>['message','disconnect'].every(event=>child.listenerCount(event)===0))}));
    }
    clearInterval(keepAlive);
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: project, env: { PATH: process.env.PATH }, timeout: 15_000, maxBuffer: 1024 * 1024 });
  const result = JSON.parse(stdout);
  expect(result.settlements).toBe(1);
  expect(result.outcome).toBe(['kill-fallback', 'close-queue'].includes(scenario) ? 'cancelled' : 'SEMANTIC_MODEL_UNAVAILABLE');
  if (scenario === 'close-queue') {
    expect(result.queuedCancelled).toBe(true);
    expect(result.children).toBe(1);
  } else {
    expect(result.recovered).toBe('semantic');
    expect(result.children).toBe(2);
    expect(result.detached).toBe(true);
  }
  expect(result.signals[0]).toBe('SIGTERM');
  if (scenario === 'kill-fallback') expect(result.signals).toContain('SIGKILL');
}, 20_000);

it.skipIf(!process.env.AI_NOTES_SEMANTIC_MODEL_DIR).each(['close', 'abort'])('cancels actual native execution via %s without aborting its host', async method => {
  const project = fileURLToPath(new URL('..', import.meta.url));
  const source = new URL('../apps/api/src/semantic-search.ts', import.meta.url).href;
  const nativeHook = `
    const from = createRequire(${JSON.stringify(`${project}/package.json`)});
    const transformers = from.resolve('@huggingface/transformers');
    const native = createRequire(transformers).resolve('onnxruntime-node');
    const backend = createRequire(native)('./backend.js').onnxruntimeBackend;
    const create = backend.createInferenceSessionHandler.bind(backend);
    backend.createInferenceSessionHandler = async (...args) => {
      const session = await create(...args);
      const run = session.run.bind(session);
      session.run = (...input) => { notify({phase:'native-run-scheduled'}); return run(...input); };
      return session;
    };
  `;
  const threadHook = `const {parentPort,workerData}=require('node:worker_threads');const {createRequire}=require('node:module');const notify=value=>parentPort.postMessage(value);${nativeHook}import(workerData.source);`;
  const processHook = `import {createRequire} from 'node:module';const notify=value=>process.send?.(value);${nativeHook}`;
  const script = `
    import {createRequire,syncBuiltinESMExports} from 'node:module';
    const require=createRequire(${JSON.stringify(`${project}/package.json`)});
    const threads=require('node:worker_threads');const OriginalWorker=threads.Worker;
    const processes=require('node:child_process');const originalFork=processes.fork;
    let cancel=()=>{};
    const watch=worker=>worker.on('message',value=>{if(value.phase==='native-run-scheduled')cancel();});
    threads.Worker=class extends OriginalWorker {
      constructor(filename,options){super(${JSON.stringify(threadHook)},{...options,eval:true,workerData:{...options.workerData,source:String(filename)}});watch(this);}
    };
    processes.fork=(filename,args,options)=>{
      const child=originalFork(filename,args,{...options,execArgv:[...(options.execArgv??[]),'--import',${JSON.stringify(`data:text/javascript,${encodeURIComponent(processHook)}`)}]});watch(child);return child;
    };
    syncBuiltinESMExports();
    const {createSemanticSearch}=await import(${JSON.stringify(source)});
    const pool={query:async sql=>({rows:sql.includes('count(')?[{count:0,total:0,indexed:0,complete:0}]:[],rowCount:0})};
    const results=[];
    for(let round=0;round<3;round++){
      const service=createSemanticSearch({pool,modelDirectory:${JSON.stringify(process.env.AI_NOTES_SEMANTIC_MODEL_DIR)}});
      let stopping=false;let resolveStop;let rejectStop;
      const stopped=new Promise((resolve,reject)=>{resolveStop=resolve;rejectStop=reject;});
      const controller=new AbortController();
      cancel=()=>{if(stopping)return;stopping=true;setTimeout(()=>{
        if(${JSON.stringify(method)}==='close')service.close().then(resolveStop,rejectStop);
        else {controller.abort(new DOMException('native cancel','AbortError'));resolveStop();}
      },3);};
      const outcome=service.search('synthetic-user',{q:'普通旅行预算交通安排'.repeat(20).slice(0,200)},controller.signal).then(()=>({status:'completed'}),error=>({status:'cancelled',name:error.name}));
      await stopped;results.push(await outcome);
      if(${JSON.stringify(method)}==='abort'){
        const next=await service.search('synthetic-user',{q:'恢复检索'});
        if(next.mode!=='semantic')throw new Error('native service failed to recover');
        await service.close();
      }
    }
    console.log(JSON.stringify({hostSurvived:true,results}));
  `;
  let stdout = ''; let failure = '';
  try { ({ stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: project, env: { PATH: process.env.PATH }, timeout: 30_000, maxBuffer: 1024 * 1024 })); }
  catch (error) { failure = error instanceof Error && 'stderr' in error ? String(error.stderr) : String(error); }
  expect(failure, 'Terminating native inference must never crash the service host').toBe('');
  expect(JSON.parse(stdout)).toEqual({ hostSurvived: true, results: Array.from({ length: 3 }, () => ({ status: 'cancelled', name: 'AbortError' })) });
}, 35_000);
