import { parentPort, workerData } from 'node:worker_threads';
import { posix } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { syncBuiltinESMExports } from 'node:module';
import yauzl from 'yauzl';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

const maxEntryBytes = 8 * 1024 * 1024;
const maxExpandedBytes = 40 * 1024 * 1024;
const maxText = 1_000_000;
class ExtractionFailure extends Error {}
const unavailable = reason => ({ text: null, extraction: 'unavailable', reason });
const denyNetwork = () => { throw new ExtractionFailure('资料解析不允许访问外部资源'); };
globalThis.fetch = async () => denyNetwork();
http.request = http.get = https.request = https.get = denyNetwork;
net.connect = net.createConnection = tls.connect = denyNetwork;
syncBuiltinESMExports();

function boundedText(value) {
  if (value.length > maxText) throw new ExtractionFailure('可提取文本超过 100 万字符上限');
  return value;
}
function safeXML(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(text)) throw new ExtractionFailure('不支持含外部实体或文档类型声明的资料');
  if (XMLValidator.validate(text) !== true) throw new ExtractionFailure('资料中的 XML 内容无效');
  return text;
}
const parser = new XMLParser({ preserveOrder: true, ignoreAttributes: false, parseTagValue: false, trimValues: false, processEntities: true });
const localName = name => name.split(':').at(-1);
function elements(nodes, name) {
  const result = [];
  for (const node of nodes ?? []) for (const [key, children] of Object.entries(node)) {
    if (!Array.isArray(children)) continue;
    if (localName(key) === name) result.push({ children, attributes: node[':@'] ?? {} });
    result.push(...elements(children, name));
  }
  return result;
}

async function archiveEntries(bytes) {
  return new Promise((resolve, reject) => yauzl.fromBuffer(bytes, { lazyEntries: true, autoClose: true, validateEntrySizes: true, strictFileNames: true }, (error, archive) => {
    if (error) { reject(error); return; }
    const entries = new Map();
    const names = new Set();
    let total = 0;
    let count = 0;
    let stopped = false;
    const fail = error => { if (stopped) return; stopped = true; archive.close(); reject(error); };
    archive.on('error', fail);
    archive.on('end', () => { if (!stopped) resolve(entries); });
    if (archive.entryCount > 1000) { fail(new ExtractionFailure('压缩包条目超过 1000 项上限')); return; }
    archive.on('entry', entry => {
      if (stopped) return;
      const path = entry.fileName;
      const parts = path.replace(/\/$/, '').split('/');
      if (++count > 1000 || !path || path.includes('\\') || path.includes('\u0000') || path.startsWith('/') || /^[a-z]:/i.test(path) || parts.some(part => !part || part === '.' || part === '..') || names.has(path.toLowerCase())) { fail(new ExtractionFailure('资料压缩包包含不安全或重复路径')); return; }
      names.add(path.toLowerCase());
      if (entry.generalPurposeBitFlag & 0x2041) { fail(new ExtractionFailure('不支持加密压缩包，请先解密后重新导入')); return; }
      if (![0, 8].includes(entry.compressionMethod) || entry.uncompressedSize > maxEntryBytes || total + entry.uncompressedSize > maxExpandedBytes) { fail(new ExtractionFailure('资料解压大小超过安全上限')); return; }
      if ((entry.externalFileAttributes >>> 16 & 0xf000) === 0xa000 || path.endsWith('/') && entry.uncompressedSize !== 0) { fail(new ExtractionFailure('资料压缩包包含不支持的链接或目录内容')); return; }
      if (path.endsWith('/')) { archive.readEntry(); return; }
      archive.openReadStream(entry, (error, stream) => {
        if (error) { fail(error); return; }
        const chunks = [];
        let size = 0;
        stream.on('error', fail);
        stream.on('data', chunk => {
          size += chunk.length; total += chunk.length;
          if (size > maxEntryBytes || total > maxExpandedBytes) { stream.destroy(new ExtractionFailure('资料实际解压大小超过安全上限')); return; }
          chunks.push(chunk);
        });
        stream.on('end', () => {
          if (stopped) return;
          try {
            const content = Buffer.concat(chunks);
            if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(content.toString('latin1').replaceAll('\u0000', ''))) throw new ExtractionFailure('不支持含外部实体或文档类型声明的资料');
            if (/\.(?:xml|rels)$/i.test(path) || /^\s*</.test(content.toString('utf8', 0, 128))) safeXML(content);
            entries.set(path, content);
            archive.readEntry();
          } catch (error) { fail(error); }
        });
      });
    });
    archive.readEntry();
  }));
}

async function pdfText(bytes) {
  const { WorkerMessageHandler } = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  globalThis.pdfjsWorker = { WorkerMessageHandler };
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loading = getDocument({ data: Uint8Array.from(bytes), isEvalSupported: false, disableFontFace: true, useSystemFonts: false, useWorkerFetch: false, isOffscreenCanvasSupported: false, isImageDecoderSupported: false, enableXfa: false, useWasm: false, verbosity: 0 });
  try {
    const document = await loading.promise;
    if (document.numPages > 500) throw new ExtractionFailure('PDF 超过 500 页解析上限');
    let text = '';
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      text = boundedText(text + content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim() + '\n\n');
      page.cleanup();
    }
    return text.trim();
  } finally { await loading.destroy(); }
}

function presentationText(entries) {
  const presentation = entries.get('ppt/presentation.xml');
  const relationships = entries.get('ppt/_rels/presentation.xml.rels');
  if (!presentation || !relationships) throw new ExtractionFailure('幻灯片缺少有效的页面顺序');
  const targets = new Map();
  for (const { attributes } of elements(parser.parse(safeXML(relationships)), 'Relationship')) {
    if (targets.has(attributes['@_Id'])) throw new ExtractionFailure('幻灯片包含重复的关系标识');
    targets.set(attributes['@_Id'], attributes);
  }
  const pages = elements(parser.parse(safeXML(presentation)), 'sldId');
  if (pages.length > 500) throw new ExtractionFailure('幻灯片超过 500 页解析上限');
  let text = '';
  for (const page of pages) {
    const reference = Object.entries(page.attributes).find(([name]) => name.startsWith('@_') && name.includes(':') && localName(name) === 'id')?.[1];
    const relationship = targets.get(reference);
    if (!relationship || relationship['@_TargetMode'] === 'External') throw new ExtractionFailure('幻灯片引用的页面不存在或位于外部');
    const target = relationship['@_Target'];
    if (typeof target !== 'string' || target.includes('\\') || /^[a-z][a-z0-9+.-]*:/i.test(target)) throw new ExtractionFailure('幻灯片包含不安全的页面引用');
    const path = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('ppt', target));
    if (!path.startsWith('ppt/slides/') || !entries.has(path)) throw new ExtractionFailure('幻灯片引用的页面不存在');
    const parsed = parser.parse(safeXML(entries.get(path)));
    const paragraphs = elements(parsed, 'p').map(paragraph => elements(paragraph.children, 't').map(part => part.children.map(node => node['#text'] ?? '').join('')).join(''));
    text = boundedText(text + paragraphs.join('\n') + '\n\n');
  }
  return text.trim();
}

async function spreadsheetText(bytes) {
  const { default: Workbook } = await import('exceljs/lib/doc/workbook.js');
  const workbook = new Workbook();
  await workbook.xlsx.load(bytes, { ignoreNodes: ['drawing', 'legacyDrawing', 'picture', 'extLst', 'webPicture', 'oleObjects'] });
  let text = '';
  for (const sheet of workbook.worksheets) {
    text = boundedText(text + sheet.name + '\n');
    sheet.eachRow({ includeEmpty: false }, row => {
      if (row.cellCount > 16384) throw new ExtractionFailure('表格列数超过安全上限');
      const values = [];
      row.eachCell({ includeEmpty: true }, cell => { values.push(cell.text); });
      text = boundedText(text + values.join('\t') + '\n');
    });
    text = boundedText(text + '\n');
  }
  return text.trim();
}

try {
  const bytes = Buffer.from(workerData.bytes);
  let text;
  if (workerData.format === 'pdf') text = await pdfText(bytes);
  else {
    const entries = await archiveEntries(bytes);
    if (workerData.format === 'docx') {
      if (!entries.has('word/document.xml')) throw new ExtractionFailure('Word 文档缺少有效正文');
      const { default: mammoth } = await import('mammoth');
      text = boundedText((await mammoth.extractRawText({ buffer: bytes })).value.trim());
    } else if (workerData.format === 'xlsx') text = await spreadsheetText(bytes);
    else if (workerData.format === 'pptx') text = presentationText(entries);
    else throw new ExtractionFailure('暂不支持此资料格式的文本提取');
  }
  parentPort.postMessage(text ? { text, extraction: 'ready' } : unavailable('此资料没有可提取的文本，扫描件需要先进行 OCR'));
} catch (error) {
  parentPort.postMessage(unavailable(error instanceof ExtractionFailure ? error.message : error?.name === 'PasswordException' ? '资料已加密，请先解密后重新导入' : '资料损坏、格式不匹配或包含不支持的内容；原件已保留'));
}
