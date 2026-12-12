import { Worker } from 'node:worker_threads';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DomainError } from '../../../packages/core/src/index.ts';

let active=0;
export async function exportLibraryDocument(text:string,format:'docx'|'pdf',signal?:AbortSignal):Promise<Buffer> {
  signal?.throwIfAborted();
  if(Buffer.byteLength(text)>1024*1024) throw new DomainError('EXPORT_TOO_LARGE','导出正文不能超过 1 MB',413);
  if(active>=2) throw new DomainError('EXPORT_BUSY','导出并发已满，请稍后重试',429);
  active++;
  const fontPath=fileURLToPath(new URL(basename(fileURLToPath(import.meta.url))==='api-worker.mjs'?'./resources/export/NotoSansCJKsc-Regular.otf':'../../../packages/core/resources/NotoSansCJKsc-Regular.otf',import.meta.url));
  let worker:Worker;
  try{worker=new Worker(new URL('./library-export-worker.mjs',import.meta.url),{workerData:{text,format,fontPath},execArgv:[],env:{},resourceLimits:{maxOldGenerationSizeMb:256,maxYoungGenerationSizeMb:32,stackSizeMb:4}});}catch{active--;throw new DomainError('EXPORT_FAILED','导出器无法启动',503);}
  return new Promise((resolve,reject)=>{
    let settled=false;
    const finish=(error:unknown,bytes?:Uint8Array)=>{
      if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',cancel);
      void worker.terminate().finally(()=>{active--;if(error)reject(error);else resolve(Buffer.from(bytes!));});
    };
    const cancel=()=>finish(signal?.reason??new DOMException('导出已取消','AbortError'));
    const timer=setTimeout(()=>finish(new DomainError('EXPORT_TIMEOUT','导出超时，可重试',503)),30_000);
    signal?.addEventListener('abort',cancel,{once:true});if(signal?.aborted)cancel();
    worker.once('message',(result:{bytes?:Uint8Array;error?:string})=>result.bytes?finish(null,result.bytes):finish(new DomainError('EXPORT_FAILED',result.error??'导出未完成',503)));
    worker.once('error',()=>finish(new DomainError('EXPORT_FAILED','导出器未能完成，请重试',503)));
    worker.once('exit',()=>finish(new DomainError('EXPORT_FAILED','导出器提前退出，请重试',503)));
  });
}
