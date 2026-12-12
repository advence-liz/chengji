import { parentPort, workerData } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Document, Packer, Paragraph, TextRun } from 'docx';
import PDFDocument from 'pdfkit';

try {
  const {text,format}=workerData;
  let bytes;
  if(format==='docx') {
    const document=new Document({sections:[{children:text.split(/\r?\n/).map(line=>new Paragraph({children:[new TextRun({text:line,font:'Noto Sans CJK SC'})]}))}]});
    bytes=await Packer.toBuffer(document);
  }else {
    const font=await readFile(workerData.fontPath);
    if(createHash('sha256').update(font).digest('hex')!=='2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b') throw new Error('导出字体缺失或校验失败');
    bytes=await new Promise((resolve,reject)=>{
      const document=new PDFDocument({font,size:'A4',margin:48,compress:true,info:{Producer:'AI Notes'}});
      const chunks=[];let size=0;let pages=1;
      document.on('data',chunk=>{size+=chunk.length;if(size>16*1024*1024)document.destroy(new Error('导出文件超过 16 MB'));else chunks.push(chunk);});
      document.on('pageAdded',()=>{pages++;if(pages>256)document.destroy(new Error('导出超过 256 页'));});
      document.on('error',reject);document.on('end',()=>resolve(Buffer.concat(chunks)));
      document.font(font).fontSize(11).text(text,{lineGap:4});document.end();
    });
  }
  if(bytes.length>16*1024*1024)throw new Error('导出文件超过 16 MB');
  const output=Uint8Array.from(bytes);parentPort.postMessage({bytes:output},[output.buffer]);
}catch(error){parentPort.postMessage({error:error instanceof Error && ['导出字体缺失或校验失败','导出文件超过 16 MB','导出超过 256 页'].includes(error.message)?error.message:'文档导出失败，可重试'});}
