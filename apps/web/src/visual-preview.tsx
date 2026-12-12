import { useEffect, useState } from 'react';
import { request } from './api';
import type { LibraryVersionDetail } from '../../../packages/core/src/library';
import { libraryFailure, materialDownloadPath } from './library-state';

const textLimit = 1024 * 1024;
const imageLimit = 5 * 1024 * 1024;
const raster = /^(?:image\/png|image\/jpeg|image\/gif|image\/webp)$/;
const markup = /^(?:text\/html|image\/svg\+xml)$/;
const csp = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

/** A template is inert even while parsing. Only its scrubbed serialization enters an opaque sandbox. */
export function visualDocument(text: string): string {
  if (new TextEncoder().encode(text).length > textLimit) throw new Error('视觉预览最多读取 1 MB；请下载完整原件。');
  const template = document.createElement('template');
  template.innerHTML = text;
  const nodes = Array.from(template.content.querySelectorAll('*'));
  if (nodes.length > 20_000) throw new Error('视觉预览结构过大；请下载完整原件。');
  for (const element of nodes) {
    if (['script','iframe','frame','frameset','object','embed','applet','foreignobject','meta','base','link','form','input','button','textarea','select','template','animate','animatetransform','animatemotion','set'].includes(element.localName.toLowerCase())) { element.remove(); continue; }
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith('on') || ['srcdoc','srcset','action','formaction','ping','target','download','autofocus'].includes(name)) element.removeAttribute(attribute.name);
      if (['src','href','xlink:href','poster','background','data'].includes(name)) {
        // Local SVG geometry references and embedded raster bytes only, never URLs or credentials.
        const local = element.namespaceURI === 'http://www.w3.org/2000/svg' && /^#[a-zA-Z][\w:.-]*$/.test(attribute.value);
        const inlineImage = ['img','image'].includes(element.localName) && /^data:image\/(?:png|jpeg|gif|webp);base64,[a-zA-Z0-9+/=\s]+$/.test(attribute.value);
        if (!local && !inlineImage) element.removeAttribute(attribute.name);
      }
    }
  }
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>html{color-scheme:light}body{margin:16px;overflow-wrap:anywhere}img,svg{max-width:100%;height:auto}</style></head><body>${template.innerHTML}</body></html>`;
}

export function VisualTextPreview({ name, mime, text }: { name: string; mime: string; text: string }) {
  const [document, setDocument] = useState('');
  const [error,setError]=useState('');
  useEffect(()=>{setDocument('');setError('');if(!markup.test(mime))return;try{setDocument(visualDocument(text));}catch(reason){setError(libraryFailure(reason));}},[text,mime]);
  if(!markup.test(mime))return null;
  return <section className="visual-preview">{error?<p role="alert">{error}</p>:document?<iframe title={`安全视觉预览 ${name}`} sandbox="" referrerPolicy="no-referrer" srcDoc={document} style={{width:'100%',height:360,border:'1px solid var(--border)',background:'#fff'}}/>:<p>正在准备安全视觉预览…</p>}<p className="muted">只显示静态内容；脚本、外部资源、链接跳转和表单已禁用。原文与下载不受影响。</p></section>;
}

async function boundedOriginal(path:string,limit:number,signal:AbortSignal) {
  const response=await fetch(path,{credentials:'same-origin',signal:AbortSignal.any([signal,AbortSignal.timeout(30_000)])});
  if(!response.ok)throw new Error('此版本原件不可用；不会改开最新原件。');
  if(Number(response.headers.get('content-length'))>limit){await response.body?.cancel();throw new Error('原件超过视觉预览大小限制；请下载完整原件。');}
  const reader=response.body?.getReader();if(!reader)throw new Error('原件内容不可读取。');
  const chunks:Uint8Array[]=[];let size=0;
  try{while(true){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>limit)throw new Error('原件超过视觉预览大小限制；请下载完整原件。');chunks.push(part.value);}const result=new Uint8Array(size);let offset=0;for(const part of chunks){result.set(part,offset);offset+=part.length;}return result;}
  finally{await reader.cancel();reader.releaseLock();}
}

type GeneratedPreviewItem = {name:string;mime:string;text:string;truncated:boolean;previewId?:string;index?:number;expiresAt?:string};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export function generatedPreviewItems(data:unknown):GeneratedPreviewItem[] {
  if(!data||typeof data!=='object'||!('saved' in data)||data.saved!==false||!('items' in data)||!Array.isArray(data.items))return [];
  return data.items.slice(0,5).flatMap((item:unknown)=>{
    if(!item||typeof item!=='object')return [];const row=item as Record<string,unknown>;
    if(typeof row.name!=='string'||row.name.length>180||typeof row.mime!=='string'||typeof row.text!=='string'||row.text.length>textLimit)return [];
    if(row.previewId!==undefined&&(typeof row.previewId!=='string'||!uuid.test(row.previewId)||typeof row.index!=='number'||!Number.isInteger(row.index)||row.index<0||row.index>4))return [];
    return [{name:row.name,mime:row.mime,text:row.text,truncated:row.truncated===true,...(typeof row.previewId==='string'?{previewId:row.previewId,index:row.index as number}:{}),...(typeof row.expiresAt==='string'?{expiresAt:row.expiresAt}:{})}];
  });
}
export function GeneratedPreview({item,disabled}:{item:GeneratedPreviewItem;disabled:boolean}) {
  const [complete,setComplete]=useState<string|null>(null);const [busy,setBusy]=useState(false);const [error,setError]=useState('');
  const path=item.previewId?`/api/library/generated-previews/${item.previewId}/${item.index}`:null;
  async function load(){if(!path||busy)return;setBusy(true);setError('');try{const full=await request<GeneratedPreviewItem>(path);if(full.previewId!==item.previewId||full.index!==item.index||full.name!==item.name||full.mime!==item.mime||full.truncated!==false||new TextEncoder().encode(full.text).length>textLimit)throw new Error('完整成果与当前预览不匹配；未替换内容。');setComplete(full.text);}catch(reason){setError(libraryFailure(reason));}finally{setBusy(false);}}
  const text=complete??item.text;const truncated=item.truncated&&complete===null;
  return <section aria-label={`未保存成果 ${item.name}`}><h4>{item.name}</h4><p>未保存到资料库。完整临时预览保留 7 天，可下载后自行保管。</p>{error&&<p role="alert">{error}</p>}{truncated&&<p>当前文字已截断，不代表完整成果。</p>}{path&&<><button className="text-button" disabled={disabled||busy} onClick={()=>void load()}>读取完整成果 {item.name}</button><a className="text-button" href={`${path}/content`} download>下载完整成果 {item.name}</a></>}{!truncated&&<VisualTextPreview name={item.name} mime={item.mime} text={text}/>}<pre>{text}</pre>{truncated&&!path&&<p>历史回执没有完整读取地址，无法补全此成果；不会改用其它版本。</p>}</section>;
}

export function SavedArtifactPreview({source,disabled}:{source:{id:string;title:string;revision:number};disabled:boolean}) {
  const [file,setFile]=useState<LibraryVersionDetail|null>(null);const [busy,setBusy]=useState(false);const [error,setError]=useState('');
  async function load(){if(busy)return;setBusy(true);setError('');try{const version=await request<LibraryVersionDetail>(`/api/library/files/${source.id}/versions/${source.revision}`);if(version.revision!==source.revision)throw new Error('成果版本不匹配；不会改开最新原件。');setFile(version);}catch(reason){setError(libraryFailure(reason));}finally{setBusy(false);}}
  return <section><button className="text-button" disabled={disabled||busy} onClick={()=>void load()}>预览成果 {source.title} · 版本 {source.revision}</button>{error&&<p role="alert">{error}</p>}{file&&<><VisualFilePreview file={{...file,id:source.id}}/><pre>{file.contentText??file.text??'此版本没有可读正文；请下载原件。'}</pre></>}</section>;
}

export function VisualFilePreview({ file, asset = false }: { file: {id:string;name:string;mime:string;size:number;revision:number}; asset?:boolean }) {
  const [loaded,setLoaded]=useState<{key:string;url?:string;text?:string}|null>(null);
  const [error,setError]=useState('');
  const key=`${file.id}:${file.revision}:${file.mime}:${asset}`;
  useEffect(()=>{
    setLoaded(null);setError('');if(!raster.test(file.mime)&&!markup.test(file.mime))return;
    const limit=raster.test(file.mime)?imageLimit:textLimit;
    if(file.size>limit){setError('原件超过视觉预览大小限制；请下载完整原件。');return;}
    const controller=new AbortController();let url:string|undefined;
    const path=asset?materialDownloadPath('asset',file.id):`${materialDownloadPath('file',file.id).replace(/\/content$/,'')}/versions/${file.revision}/content`;
    void boundedOriginal(path,limit,controller.signal).then(bytes=>{if(controller.signal.aborted)return;if(raster.test(file.mime)){url=URL.createObjectURL(new Blob([bytes],{type:file.mime}));setLoaded({key,url});}else setLoaded({key,text:new TextDecoder('utf-8',{fatal:true}).decode(bytes)});}).catch(reason=>{if(!controller.signal.aborted)setError(libraryFailure(reason));});
    return ()=>{controller.abort();if(url)URL.revokeObjectURL(url);};
  },[file.id,file.revision,file.mime,file.size,asset,key]);
  if(!raster.test(file.mime)&&!markup.test(file.mime))return null;
  if(error)return <p role="alert">{error}</p>;
  if(loaded?.key!==key)return <p>正在读取此版本的原件预览…</p>;
  return loaded.url?<img alt={`原件预览 ${file.name}`} src={loaded.url} style={{maxWidth:'100%',maxHeight:360,objectFit:'contain'}} onError={()=>setError('原件图片无法解码；请下载原件查看。')} />:<VisualTextPreview name={file.name} mime={file.mime} text={loaded.text!}/>;
}
