/* Local inspection only; a server must independently inspect files for real orders. */
importScripts('vendor/pdf-lib.min.js');
self.onmessage = async ({ data }) => {
  try {
    const { PDFDocument } = PDFLib;
    let bytes = new Uint8Array(data.bytes), document;
    if (data.extension === 'pdf') {
      document = await PDFDocument.load(bytes);
    } else {
      document = await PDFDocument.create();
      const image = data.extension === 'png' ? await document.embedPng(bytes) : await document.embedJpg(bytes);
      const page = document.addPage([595.28, 841.89]);
      const ratio = Math.min((page.getWidth() - 48) / image.width, (page.getHeight() - 48) / image.height);
      const width = image.width * ratio, height = image.height * ratio;
      page.drawImage(image, { x: (page.getWidth() - width) / 2, y: (page.getHeight() - height) / 2, width, height });
      bytes = await document.save();
    }
    const pages = document.getPageCount();
    if (pages < 1 || pages > 10000) throw Error('页数须在 1–10000 页之间');
    const output = bytes.slice().buffer;
    self.postMessage({ pages, bytes: output }, [output]);
  } catch (error) {
    self.postMessage({ error: /encrypt/i.test(error.message) ? '加密 PDF 暂不支持，请解密后重新选择' : '文件无法读取，请重新导出 PDF 或检查图片后重试' });
  }
};
