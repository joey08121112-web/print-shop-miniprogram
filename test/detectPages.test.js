#!/usr/bin/env node
// ============================================================================
// 文件真实类型识别与页数提取测试（自动打印版）
//
// 1) shared/detectPages.js 行为：PDF / docx / pptx / xlsx / 图片 / 垃圾内容 / 损坏文件
// 2) 部署副本逐字一致：parsePdfPreview 与 createOrder 包内的 detectPages.js
//
// 运行：node test/detectPages.test.js
// ============================================================================
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { PDFDocument } = require('pdf-lib');
const JSZip = require('jszip');
const Detect = require('../shared/detectPages');

const ROOT = path.join(__dirname, '..');
let failures = 0;

function fail(msg) {
  failures++;
  console.error('  ❌ ' + msg);
}
function pass(msg) {
  console.log('  ✅ ' + msg);
}
async function run(label, fn) {
  try { await fn(); pass(label); } catch (err) { fail(label + ' — ' + (err && err.message)); }
}

(async () => {
  console.log('[1] 内容魔数识别与页数提取');

  const pdf3 = Buffer.from(await PDFDocument.create().then(async doc => {
    for (let i = 0; i < 3; i++) doc.addPage();
    return doc.save();
  }));
  async function ooxml(marker, appXml) {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${marker}</Types>`);
    if (appXml !== undefined) zip.file('docProps/app.xml', `<?xml version="1.0"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">${appXml}</Properties>`);
    return zip.generateAsync({ type: 'nodebuffer' });
  }
  const jpeg = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(50)]);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.alloc(50)]);
  const bmp = Buffer.concat([Buffer.from('BM'), Buffer.alloc(40)]);
  const junk = Buffer.from('this is not a printable document at all');
  const corruptPdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(64)]);
  const legacyDoc = Buffer.concat([Buffer.from([0xD0, 0xCF, 0x11, 0xE0]), Buffer.alloc(64)]); // 老格式 Office（复合文档）

  await run('PDF：pdf-lib 数出真实页数 3', async () => {
    const r = await Detect.detectPages(pdf3);
    assert.strictEqual(r.kind, 'pdf'); assert.strictEqual(r.pages, 3);
  });
  await run('docx：读 app.xml <Pages> = 7', async () => {
    const r = await Detect.detectPages(await ooxml('<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>', '<Pages>7</Pages>'));
    assert.strictEqual(r.kind, 'docx'); assert.strictEqual(r.pages, 7);
  });
  await run('pptx：读 app.xml <Slides> = 12', async () => {
    const r = await Detect.detectPages(await ooxml('<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>', '<Slides>12</Slides>'));
    assert.strictEqual(r.kind, 'pptx'); assert.strictEqual(r.pages, 12);
  });
  await run('xlsx：可打印页数不可知 → pages=null', async () => {
    const r = await Detect.detectPages(await ooxml('<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>', '<Pages>1</Pages>'));
    assert.strictEqual(r.kind, 'xlsx'); assert.strictEqual(r.pages, null);
  });
  await run('docx 缺 app.xml / Pages 为 0 → pages=null', async () => {
    const noApp = await Detect.detectPages(await ooxml('<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'));
    assert.strictEqual(noApp.kind, 'docx'); assert.strictEqual(noApp.pages, null);
    const zero = await Detect.detectPages(await ooxml('<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>', '<Pages>0</Pages>'));
    assert.strictEqual(zero.kind, 'docx'); assert.strictEqual(zero.pages, null);
  });
  await run('声解超大的 app.xml（zip bomb）→ 不解压直接放弃', async () => {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
    zip.file('docProps/app.xml', 'x'.repeat(3 * 1024 * 1024));
    const r = await Detect.detectPages(await zip.generateAsync({ type: 'nodebuffer' }));
    assert.strictEqual(r.kind, 'docx'); assert.strictEqual(r.pages, null); assert.ok(r.error);
  });
  await run('JPG / PNG / BMP → 恒为 1 页', async () => {
    for (const [name, buf] of [['jpg', jpeg], ['png', png], ['bmp', bmp]]) {
      const r = await Detect.detectPages(buf);
      assert.strictEqual(r.kind, 'image', name); assert.strictEqual(r.pages, 1, name);
    }
  });
  await run('只认内容不认名字：PDF 内容无论传成什么都按 PDF 数页', async () => {
    // 模拟改名文件：把真实 PDF 字节交给识别器，结果与文件名无关
    const r = await Detect.detectPages(pdf3);
    assert.strictEqual(r.kind, 'pdf'); assert.strictEqual(r.pages, 3);
  });
  await run('损坏 PDF → pages=null 且带 error', async () => {
    const r = await Detect.detectPages(corruptPdf);
    assert.strictEqual(r.kind, 'pdf'); assert.strictEqual(r.pages, null); assert.ok(r.error);
  });
  await run('老格式 Office（非 zip 复合文档）→ unknown / null', async () => {
    const r = await Detect.detectPages(legacyDoc);
    assert.strictEqual(r.pages, null);
  });
  await run('任意垃圾内容 / 字符串内容 → unknown / null', async () => {
    const r = await Detect.detectPages(junk);
    assert.strictEqual(r.kind, 'unknown'); assert.strictEqual(r.pages, null);
    const s = await Detect.detectPages('TEST-ONLY');
    assert.strictEqual(s.kind, 'unknown'); assert.strictEqual(s.pages, null);
  });

  console.log('[2] 部署副本逐字一致');
  await run('parsePdfPreview 与 createOrder 包内副本 = shared 规范源', async () => {
    const canonical = fs.readFileSync(path.join(ROOT, 'shared/detectPages.js'), 'utf8');
    for (const name of ['cloudfunctions/parsePdfPreview/detectPages.js', 'cloudfunctions/createOrder/detectPages.js']) {
      assert.equal(fs.readFileSync(path.join(ROOT, name), 'utf8'), canonical, name);
    }
  });

  console.log('');
  if (failures === 0) {
    console.log('ALL OK — 文件识别与页数提取行为及副本一致');
    process.exit(0);
  } else {
    console.error(`FAILED — ${failures} 项未通过`);
    process.exit(1);
  }
})().catch(err => { console.error(err); process.exit(1); });
