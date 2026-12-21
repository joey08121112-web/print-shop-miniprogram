// Runs untrusted decoding/parsing outside the request's JS thread; parent terminates on timeout.
const { parentPort, workerData } = require('worker_threads');
const { PDFDocument, PageSizes } = require('pdf-lib');
const crypto = require('crypto');
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_PIXELS = 24000000;
const MAX_PAGES = 10000;
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

async function inspect(pdf) {
  const doc = await PDFDocument.load(pdf, { ignoreEncryption: false, throwOnInvalidObject: true });
  const pages = doc.getPageCount();
  if (doc.isEncrypted || pages < 1 || pages > MAX_PAGES) throw Error('PDF 已加密或页数超限，请重新导出');
  return { pages, sha256: sha256(pdf) };
}
async function processFile() {
  const input = Buffer.from(workerData.content);
  if (!input.length || input.length > MAX_BYTES) throw Error('文件须非空且不超过 20MB');
  if (input.subarray(0, 1024).includes(Buffer.from('%PDF-'))) {
    return { ...await inspect(input), sourceKind: 'pdf', pdf: input };
  }
  if (workerData.inspectOnly) throw Error('打印文件不是有效 PDF，请重新处理');
  const png = input.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const jpeg = input[0] === 0xff && input[1] === 0xd8 && input[2] === 0xff;
  if (!png && !jpeg) throw Error('仅支持 PDF、JPG/JPEG 和 PNG；其他文件请先转成 PDF');
  const sharp = require('sharp');
  sharp.cache(false);
  sharp.concurrency(1);
  const image = sharp(input, { failOn: 'warning', limitInputPixels: MAX_PIXELS });
  const meta = await image.metadata();
  if (!['png', 'jpeg'].includes(meta.format) || (meta.pages || 1) !== 1) throw Error('不支持多帧图片，请先转成 PDF');
  const pipeline = image.autoOrient().flatten({ background: '#ffffff' }).toColourspace('srgb');
  const normalized = await (png ? pipeline.png() : pipeline.jpeg({ quality: 95, chromaSubsampling: '4:4:4' }))
    .toBuffer({ resolveWithObject: true });
  const doc = await PDFDocument.create();
  // pdf-lib 的 JpegEmbedder 使用 new DataView(imageData.buffer) 忽略 byteOffset，
  // 而 sharp 在云端可能返回共享内存池切片（byteOffset > 0），须先拷贝成独立零偏移字节。
  const cleanBytes = new Uint8Array(normalized.data);
  const embedded = png ? await doc.embedPng(cleanBytes) : await doc.embedJpg(cleanBytes);
  const page = doc.addPage(PageSizes.A4);
  const margin = 72 * 10 / 25.4; // 10mm on A4, contain without cropping.
  const scale = Math.min((page.getWidth() - margin * 2) / normalized.info.width,
    (page.getHeight() - margin * 2) / normalized.info.height);
  const width = normalized.info.width * scale, height = normalized.info.height * scale;
  page.drawImage(embedded, { x: (page.getWidth() - width) / 2, y: (page.getHeight() - height) / 2, width, height });
  const pdf = Buffer.from(await doc.save());
  if (pdf.length > MAX_BYTES) throw Error('转换后的 PDF 超过 20MB，请压缩图片后重试');
  return { ...await inspect(pdf), sourceKind: 'image', pdf };
}
processFile().then(result => parentPort.postMessage(result)).catch(() => {
  // Do not expose decoder internals or paths to the client.
  parentPort.postMessage({ error: '文件无法处理：仅支持未加密的有效 PDF、JPG/JPEG、PNG；文件上限 20MB，图片上限 2400 万像素。请检查文件后重试。' });
});
