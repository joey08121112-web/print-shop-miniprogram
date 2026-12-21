// 自动打印版：按文件真实内容识别类型并提取打印页数。shared/ 为规范源，
// parsePdfPreview 与 createOrder 部署包内的同名副本随部署打包，测试校验逐字一致。
// 规则：
//   只认内容（魔数），不信任扩展名——改名文件按真实内容数页，防止页数伪造。
//   PDF → pdf-lib 数总页数；docx → docProps/app.xml <Pages>；pptx → <Slides>；JPG/PNG/BMP → 1 页。
//   xlsx 与老格式 .doc/.ppt/.xls 的可打印页数不可知 → pages=null（前端引导转 PDF，下单时拒单）。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('pdf-lib'), require('jszip'));
  else root.PrintDetectPages = factory(root.PDFLib, root.JSZip);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (PDFLib, JSZip) {
  const MAX_PAGES = 10000;

  // 魔数嗅探：返回 'pdf' | 'ooxml' | 'image' | 'unknown'（ooxml 的子类型需解包后才能分辨）
  // 字符串内容（仅出现在测试桩里）与过短内容一律 unknown，云端下载的 Buffer 不受影响。
  function sniffHead(content) {
    if (!content || typeof content === 'string' || content.length < 4) return 'unknown';
    if (content.subarray(0, Math.min(content.length, 1024)).toString('latin1').indexOf('%PDF-') !== -1) return 'pdf';
    if (content[0] === 0x50 && content[1] === 0x4B && (content[2] === 0x03 || content[2] === 0x05 || content[2] === 0x07)) return 'ooxml';
    if (content[0] === 0xFF && content[1] === 0xD8 && content[2] === 0xFF) return 'image';
    if (content[0] === 0x89 && content[1] === 0x50 && content[2] === 0x4E && content[3] === 0x47) return 'image';
    if (content[0] === 0x42 && content[1] === 0x4D && content.length >= 26) return 'image';
    return 'unknown';
  }

  // 正常 Office 的 [Content_Types].xml / app.xml 都只有几十 KB；声解超过上限视为异常文件直接放弃，
  // 防 zip bomb 在 jszip 解压完成后才暴露（此时内存放大已经发生）。
  const MAX_XML_BYTES = 2 * 1024 * 1024;
  function oversized(entry) {
    const n = entry && entry._data && entry._data.uncompressedSize;
    return Number.isSafeInteger(n) && n > MAX_XML_BYTES;
  }

  async function pdfPages(content) {
    const doc = await PDFLib.PDFDocument.load(content, { ignoreEncryption: false });
    if (doc.isEncrypted) return null;
    const count = doc.getPageCount();
    return Number.isSafeInteger(count) && count >= 1 && count <= MAX_PAGES ? count : null;
  }

  async function ooxmlPages(content) {
    const zip = await JSZip.loadAsync(content);
    const types = zip.file('[Content_Types].xml');
    if (types && oversized(types)) return { kind: 'ooxml', pages: null, error: '文件内部信息异常，请重新保存或转成 PDF 后上传' };
    const typesXml = types ? await types.async('string') : '';
    let kind = 'zip';
    if (typesXml.indexOf('wordprocessingml') !== -1) kind = 'docx';
    else if (typesXml.indexOf('presentationml') !== -1) kind = 'pptx';
    else if (typesXml.indexOf('spreadsheetml') !== -1) kind = 'xlsx';
    if (kind !== 'docx' && kind !== 'pptx') return { kind, pages: null };
    const app = zip.file('docProps/app.xml');
    if (!app) return { kind, pages: null };
    if (oversized(app)) return { kind, pages: null, error: '文件内部信息异常，请重新保存或转成 PDF 后上传' };
    const xml = await app.async('string');
    const tag = kind === 'pptx' ? 'Slides' : 'Pages';
    const match = xml.match(new RegExp('<(?:[\\w.-]+:)?' + tag + '>\\s*(\\d+)\\s*</(?:[\\w.-]+:)?' + tag + '>'));
    const n = match ? Number(match[1]) : NaN;
    return { kind, pages: Number.isSafeInteger(n) && n >= 1 && n <= MAX_PAGES ? n : null };
  }

  // 返回 { kind: 'pdf'|'docx'|'pptx'|'xlsx'|'image'|'zip'|'unknown', pages: 页数或 null, error?: 失败原因, timedOut?: true }
  async function detectPages(content, timeoutMs) {
    const head = sniffHead(content);
    const work = (async () => {
      if (head === 'pdf') {
        try { return { kind: 'pdf', pages: await pdfPages(content) }; }
        catch (err) { return { kind: 'pdf', pages: null, error: err && err.message }; }
      }
      if (head === 'ooxml') {
        try { return await ooxmlPages(content); }
        catch (err) { return { kind: 'ooxml', pages: null, error: err && err.message }; }
      }
      if (head === 'image') return { kind: 'image', pages: 1 };
      return { kind: 'unknown', pages: null };
    })();
    const withEvidence = result => {
      const source = result.pages ? (['pdf', 'image'].includes(result.kind) ? 'content'
        : ['docx', 'pptx'].includes(result.kind) ? 'metadata' : 'unknown') : 'unknown';
      return { ...result, pageCountSource: source, pageCountVerified: source === 'content' };
    };
    if (!(timeoutMs > 0)) return work.then(withEvidence);
    let timer = null;
    return Promise.race([
      work,
      new Promise(resolve => { timer = setTimeout(() => resolve({ kind: 'unknown', pages: null, timedOut: true }), timeoutMs); })
    ]).then(withEvidence).finally(() => { if (timer) clearTimeout(timer); });
  }

  return { MAX_PAGES, sniffHead, detectPages };
});
