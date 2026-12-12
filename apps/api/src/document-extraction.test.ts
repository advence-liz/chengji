import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { extractDocument } from './document-extraction.ts';

function zip(entries: Record<string, string | Buffer>, compressed = false) {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, value] of Object.entries(entries)) {
    const filename = Buffer.from(name);
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
    const packed = compressed ? deflateRawSync(bytes) : bytes;
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(compressed ? 8 : 0, 8);
    local.writeUInt32LE((crc ^ 0xffffffff) >>> 0, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(bytes.length, 22); local.writeUInt16LE(filename.length, 26);
    locals.push(local, filename, packed);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50); header.writeUInt16LE(20, 4); local.copy(header, 6, 4, 28); header.writeUInt32LE(offset, 42);
    central.push(header, filename);
    offset += local.length + filename.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const docx = (text: string, target = 'https://example.invalid/no-read', extra: Record<string, string | Buffer> = {}) => zip({
  '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p><w:hyperlink r:id="link1"><w:r><w:t>${text}</w:t></w:r></w:hyperlink></w:p></w:body></w:document>`,
  'word/_rels/document.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="link1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${target}" TargetMode="External"/></Relationships>`,
  ...extra,
});

function pdf(text: string) {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let value = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(value)); value += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(value);
  value += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(value);
}
const xlsx = () => zip({
  '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
  '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="root" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
  'xl/workbook.xml': '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="预算" sheetId="1" r:id="rId1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
  'xl/worksheets/sheet1.xml': '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>车票</t></is></c><c r="B1"><v>328</v></c></row></sheetData></worksheet>',
});
const pptx = () => zip({
  '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
  'ppt/presentation.xml': '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>',
  'ppt/_rels/presentation.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>',
  'ppt/slides/slide1.xml': '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>第二页</a:t></a:r></a:p></p:sld>',
  'ppt/slides/slide2.xml': '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>第一页 &amp; 目标</a:t></a:r></a:p></p:sld>',
});

describe('bounded document text extraction', () => {
  it.each([
    { name: 'sample.pdf', mime: 'application/pdf', bytes: () => pdf('Travel budget 7319'), text: 'Travel budget 7319' },
    { name: 'sample.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes: () => docx('旅行计划7319'), text: '旅行计划7319' },
    { name: 'sample.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: xlsx, text: '车票\t328' },
    { name: 'sample.pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', bytes: pptx, text: '第一页 & 目标\n\n第二页' },
  ])('extracts actual text from $name without changing its bytes', async ({ name, mime, bytes, text }) => {
    const buffer = bytes();
    const before = Buffer.from(buffer);
    const result = await extractDocument(buffer, name, mime);
    expect(result, result.reason).toMatchObject({ extraction: 'ready', text: expect.stringContaining(text) });
    expect(buffer).toEqual(before);
  });

  it('extracts all four formats from one bundled worker outside node_modules', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ai-notes-document-bundle-'));
    const target = join(directory, 'document-extraction-worker.mjs');
    try {
      const bundled = await build({ metafile:true,entryPoints: [new URL('./document-extraction-worker.mjs', import.meta.url).pathname], outfile: target, bundle: true, packages: 'bundle', platform: 'node', format: 'esm', target: 'node22', banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" } });
      expect(Object.keys(bundled.metafile.inputs).some(file => /node_modules\/(?:unzipper|binary|buffers|chainsaw)\//.test(file))).toBe(false);
      for (const [filename, bytes, expected] of [['bundle.pdf', pdf('Bundled PDF text'), 'Bundled PDF text'], ['bundle.docx', docx('打包文档'), '打包文档'], ['bundle.xlsx', xlsx(), '车票'], ['bundle.pptx', pptx(), '第一页']] as const) {
        const result = await extractDocument(bytes, filename, 'application/octet-stream', { workerURL: pathToFileURL(target) });
        expect(result, `${filename}: ${result.reason}`).toMatchObject({ extraction: 'ready', text: expect.stringContaining(expected) });
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it('never follows an external document relationship', async () => {
    let requests = 0;
    const server = createServer((_request, response) => { requests += 1; response.end('private external data'); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address() as { port: number };
      const result = await extractDocument(docx('外链标题', `http://127.0.0.1:${address.port}/private`), 'external.docx', 'application/octet-stream');
      expect(result, result.reason).toMatchObject({ extraction: 'ready', text: expect.stringContaining('外链标题') });
      expect(requests).toBe(0);
      expect(result.text).not.toContain('private external data');
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  });

  it.each([
    ['traversal.docx', () => zip({ '../word/document.xml': '<x>unsafe</x>' })],
    ['absolute.docx', () => zip({ '/word/document.xml': '<x>unsafe</x>' })],
    ['entity.docx', () => zip({ 'word/document.xml': '<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><x>&e;</x>' })],
    ['large-entry.docx', () => zip({ 'word/document.xml': Buffer.alloc(8 * 1024 * 1024 + 1, 65) }, true)],
    ['large-total.docx', () => zip(Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`part${index}.bin`, Buffer.alloc(7 * 1024 * 1024, 65)])), true)],
    ['many-entries.docx', () => zip(Object.fromEntries(Array.from({ length: 1001 }, (_, index) => [`part${index}.xml`, '<x/>'])))],
    ['encrypted.docx', () => { const bytes = docx('encrypted'); bytes.writeUInt16LE(1, 6); const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); bytes.writeUInt16LE(1, central + 8); return bytes; }],
    ['broken.pdf', () => Buffer.from('%PDF-1.7\nnot a document')],
    ['old.doc', () => Buffer.from('legacy binary')],
  ])('rejects unsafe or unsupported input %s with a reason', async (name, bytes) => {
    const result = await extractDocument(bytes(), name, 'application/octet-stream');
    expect(result).toMatchObject({ extraction: 'unavailable', text: null, reason: expect.any(String) });
  });

  it('rejects entity declarations hidden in non-XML part extensions or UTF-16 bytes', async () => {
    const declaration = '<!DOCTYPE x [<!ENTITY e SYSTEM "file:///private/no-read">]><x>&e;</x>';
    for (const bytes of [Buffer.from(declaration), Buffer.from(declaration, 'utf16le')]) {
      const result = await extractDocument(docx('正常正文', undefined, { 'word/payload.bin': bytes }), 'hidden.docx', 'application/octet-stream');
      expect(result).toMatchObject({ extraction: 'unavailable', reason: expect.stringContaining('实体') });
    }
  });

  it('caps original bytes and concurrent parsers without an unbounded queue', async () => {
    expect(await extractDocument(Buffer.alloc(20 * 1024 * 1024 + 1), 'large.pdf', 'application/pdf')).toMatchObject({ extraction: 'unavailable', reason: expect.stringContaining('20 MB') });
    const responses = await Promise.all(Array.from({ length: 3 }, () => extractDocument(docx('有界并发'), 'bounded.docx', 'application/octet-stream')));
    expect(responses.slice(0, 2).map(result => result.extraction)).toEqual(['ready', 'ready']);
    expect(responses[2]).toMatchObject({ extraction: 'unavailable', reason: expect.stringContaining('并发') });
  });

  it('terminates extraction on cancellation and deadline instead of exposing partial text', async () => {
    const controller = new AbortController();
    const cancelled = extractDocument(docx('取消'), 'cancel.docx', 'application/octet-stream', { signal: controller.signal });
    controller.abort();
    expect(await cancelled).toMatchObject({ extraction: 'unavailable', text: null, reason: expect.stringContaining('取消') });
    const timeout = await extractDocument(docx('超时'), 'timeout.docx', 'application/octet-stream', { timeoutMs: 1 });
    expect(timeout).toMatchObject({ extraction: 'unavailable', text: null, reason: expect.stringContaining('超时') });
    expect((await extractDocument(docx('后续可继续'), 'next.docx', 'application/octet-stream')).extraction).toBe('ready');
  });
});
