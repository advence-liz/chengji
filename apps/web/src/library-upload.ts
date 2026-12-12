import type { LibraryFile } from '../../../packages/core/src/library';
import { ApiError, request } from './api';

const partSize=1024*1024;
const maxSize=128*partSize;
const sha256=async(bytes:ArrayBuffer)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),value=>value.toString(16).padStart(2,'0')).join('');
function base64(bytes:ArrayBuffer){let text='';for(const byte of new Uint8Array(bytes))text+=String.fromCharCode(byte);return btoa(text);}
export async function uploadLibraryFile(file:File,requestId:string,signal:AbortSignal,onProgress:(sent:number,total:number)=>void):Promise<LibraryFile>{
  signal.throwIfAborted();
  if(file.size>maxSize)throw new Error('原件不能超过 128 MB。');
  if(file.size<=20*partSize)return new Promise((resolve,reject)=>{
    const transfer=new XMLHttpRequest();
    transfer.open('POST',`/api/library/files?requestId=${encodeURIComponent(requestId)}`);
    transfer.timeout=120_000;
    const cancel=()=>transfer.abort();signal.addEventListener('abort',cancel,{once:true});
    const release=()=>signal.removeEventListener('abort',cancel);
    transfer.upload.onprogress=event=>{if(event.lengthComputable)onProgress(Math.min(event.loaded,event.total),event.total);};
    transfer.onload=()=>{release();let payload;try{payload=JSON.parse(transfer.responseText);}catch{reject(new Error('上传响应无效，请核查已保存结果'));return;}if(transfer.status>=200&&transfer.status<300)resolve(payload);else reject(new ApiError(payload.error??'上传失败',transfer.status,payload.code));};
    transfer.onerror=()=>{release();reject(new Error('上传连接中断，请核查结果后重试'));};
    transfer.ontimeout=()=>{release();reject(new Error('上传超时，请核查结果后重试'));};
    transfer.onabort=()=>{release();reject(signal.reason??new DOMException('上传等待已取消','AbortError'));};
    const form=new FormData();form.append('file',file);transfer.send(form);
  });
  const bytes=await file.arrayBuffer();signal.throwIfAborted();
  const session=await request<{id:string;status:string}>('/api/library/upload-sessions',{method:'POST',signal,body:JSON.stringify({requestId,name:file.name,mime:file.type||'application/octet-stream',size:file.size,sha256:await sha256(bytes)})});
  if(session.status==='completed')return request(`/api/library/upload-sessions/${session.id}/complete`,{method:'POST',signal});
  const current=await request<{parts:{part_index:number;size:number;sha256:string}[]}>(`/api/library/upload-sessions/${session.id}`,{signal});
  let sent=0;
  for(let index=0;index<Math.ceil(file.size/partSize);index++){
    signal.throwIfAborted();const chunk=bytes.slice(index*partSize,Math.min(file.size,(index+1)*partSize));const hash=await sha256(chunk);
    const previous=current.parts.find(part=>part.part_index===index&&part.sha256===hash);
    if(!previous)await request(`/api/library/upload-sessions/${session.id}/parts/${index}`,{method:'PUT',signal,body:JSON.stringify({base64:base64(chunk),sha256:hash})});
    sent+=chunk.byteLength;onProgress(sent,file.size);
  }
  return request(`/api/library/upload-sessions/${session.id}/complete`,{method:'POST',signal});
}
