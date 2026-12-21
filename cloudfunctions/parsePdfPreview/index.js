// Prepare one private final PDF. Preview and checkout are pinned to its SHA-256.
const cloud = require('wx-server-sdk');
const crypto = require('crypto');
const PrintPdf = require('./printPdf');
const Office = require('./officeConverter');
const Processing = require('./fileProcessing');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const THUMB_BATCH_MAX = 12;
const INITIAL_THUMB_PAGES = 6;
const INITIAL_THUMB_WIDTH = 260;
const INITIAL_THUMB_MAX_PDF_BYTES = 4 * 1024 * 1024;
const INITIAL_THUMB_MAX_DATA_CHARS = 420 * 1024;
const COLOR_DETECT_MAX_PAGES = 50;
const COLOR_DETECT_MAX_PDF_BYTES = 8 * 1024 * 1024;
function formatThumbPages(rendered, startPage, endPage, width) {
  return ((rendered && rendered.pages) || [])
    .filter(p => Number.isInteger(p.page) && p.page >= startPage && p.page <= endPage && typeof p.base64 === 'string' && p.base64.length > 0)
    .map(p => ({
      page: p.page,
      width: Number(p.width) || width,
      height: Number(p.height) || Math.round(width * 1.414),
      landscape: !!p.landscape,
      dataUrl: `data:${p.mime === 'image/png' ? 'image/png' : 'image/jpeg'};base64,${p.base64}`
    }));
}
async function tryRenderInitialThumbs(pdfBytes, sha256, totalPages, fromOffice) {
  try {
    if (!Number.isSafeInteger(totalPages) || totalPages < 1) return null;
    const endPage = Math.min(totalPages, INITIAL_THUMB_PAGES);
    let rendered = null;
    const preferRemoteCache = fromOffice && !(typeof Office.isTencentCiEnabled === 'function' && Office.isTencentCiEnabled());
    if (preferRemoteCache && typeof Office.renderThumbnailsBySha256 === 'function') {
      rendered = await Office.renderThumbnailsBySha256(sha256, {
        startPage: 1, endPage, width: INITIAL_THUMB_WIDTH, timeoutMs: 4500
      });
    }
    if (!rendered && Buffer.isBuffer(pdfBytes) && pdfBytes.length <= INITIAL_THUMB_MAX_PDF_BYTES) {
      rendered = await Office.renderThumbnails(pdfBytes, {
        startPage: 1, endPage, width: INITIAL_THUMB_WIDTH, timeoutMs: 5000
      });
    }
    if (!rendered) return null;
    const all = formatThumbPages(rendered, 1, endPage, INITIAL_THUMB_WIDTH);
    const bounded = [];
    let chars = 0;
    for (const item of all) {
      if (bounded.length > 0 && chars + item.dataUrl.length > INITIAL_THUMB_MAX_DATA_CHARS) break;
      bounded.push(item);
      chars += item.dataUrl.length;
    }
    return bounded.length ? bounded : null;
  } catch (_) {
    return null;
  }
}
async function tryDetectColorPages(pdfBytes, sha256, totalPages, fromOffice) {
  try {
    if (!Number.isSafeInteger(totalPages) || totalPages < 1) return null;
    if (totalPages > COLOR_DETECT_MAX_PAGES) {
      return { pages: [], skipped: true, reason: 'too_many_pages' };
    }
    let detected = null;
    const preferRemoteCache = fromOffice && !(typeof Office.isTencentCiEnabled === 'function' && Office.isTencentCiEnabled());
    if (preferRemoteCache && typeof Office.detectColorPagesBySha256 === 'function') {
      detected = await Office.detectColorPagesBySha256(sha256, {
        totalPages, maxPages: COLOR_DETECT_MAX_PAGES, timeoutMs: 5500
      });
    }
    if (!detected && Buffer.isBuffer(pdfBytes) && pdfBytes.length <= COLOR_DETECT_MAX_PDF_BYTES && typeof Office.detectColorPages === 'function') {
      detected = await Office.detectColorPages(pdfBytes, {
        totalPages, maxPages: COLOR_DETECT_MAX_PAGES, timeoutMs: 7000
      });
    }
    if (!detected || !Array.isArray(detected.colorPages)) return null;
    const pages = [...new Set(detected.colorPages.map(Number).filter(p => Number.isInteger(p) && p >= 1 && p <= totalPages))].sort((a, b) => a - b);
    return { pages, skipped: detected.skipped === true, reason: String(detected.reason || '') };
  } catch (_) {
    return null;
  }
}
function validFile(fileID, cloudPath, env, prefix) {
  if (typeof fileID !== 'string' || fileID.length > 200 || !fileID.startsWith('cloud://')) return false;
  const parts = fileID.slice(8).split('/');
  return parts[0].startsWith(env + '.') && parts.slice(1).join('/') === cloudPath && String(cloudPath).startsWith(prefix);
}
function ready(row, env) {
  return row.printPdfVersion === PrintPdf.VERSION && /^[a-f0-9]{64}$/.test(row.printPdfSha256 || '') &&
    Number.isSafeInteger(row.printPdfPages) && row.printPdfPages > 0 && row.printPdfPages <= 10000 &&
    validFile(row.printPdfFileID, row.printPdfPath, env, 'print-files/prepared/');
}
function result(row) {
  const out = { code: 0, pages: row.printPdfPages, kind: 'pdf', isEstimated: false,
    pageCountSource: 'content', pageCountVerified: true, printPdfSha256: row.printPdfSha256,
    printPdfVersion: row.printPdfVersion, printPdfName: row.printPdfName };
  if (Array.isArray(row.detectedColorPages)) out.detectedColorPages = row.detectedColorPages;
  if (row.colorDetectSkipped === true) out.colorDetectSkipped = true;
  return out;
}
exports.main = async (event = {}) => {
  const { OPENID: owner, ENV: env } = cloud.getWXContext();
  if (!owner || !env) return { code: -1, message: '登录状态无效，请重新进入小程序' };
  const id = String(event.uploadId || '');
  if (!id || id.length > 64) return { code: -1, message: '缺少有效上传凭证，请重新选择文件' };
  let row;
  try { row = (await db.collection('fileUploads').doc(id).get()).data; } catch (_) {}
  if (!row || row._openid !== owner) return { code: -1, message: '无权访问该文件' };
  if (row.state !== 'uploaded') return { code: -1, message: row.state === 'preparing' ? 'PDF 正在处理中，请稍后重试；持续失败请移除后重新选择原文件' : '文件状态已变化，请重新选择文件' };
  if (!validFile(row.fileID, row.cloudPath, env, 'print-files/pending/')) return { code: -1, message: '文件上传记录无效，请重新上传' };
  if (event.action === 'getPrintPdf') {
    if (!ready(row, env) || event.printPdfSha256 !== row.printPdfSha256) return { code: -1, message: '打印 PDF 尚未准备好或已变化，请返回重新处理' };
    try {
      const r = await cloud.getTempFileURL({ fileList: [row.printPdfFileID] });
      const entry = (r.fileList || []).find(f => f.fileID === row.printPdfFileID && f.status === 0 && /^https:\/\//.test(f.tempFileURL || ''));
      if (!entry) throw Error();
      return { ...result(row), url: entry.tempFileURL };
    } catch (_) { return { code: -1, message: '暂时无法打开打印 PDF，请稍后重试' }; }
  }
  if (event.action === 'getPageThumbnails') {
    if (!ready(row, env) || event.printPdfSha256 !== row.printPdfSha256) return { code: -1, message: '打印 PDF 尚未准备好或已变化，请返回重新处理' };
    const totalPages = row.printPdfPages;
    const startPage = Math.max(1, Math.min(totalPages, Math.floor(Number(event.startPage) || 1)));
    const reqEnd = Math.floor(Number(event.endPage) || (startPage + THUMB_BATCH_MAX - 1));
    const endPage = Math.max(startPage, Math.min(totalPages, startPage + THUMB_BATCH_MAX - 1, reqEnd));
    const width = Math.max(160, Math.min(640, Math.floor(Number(event.width) || 260)));
    try {
      let rendered = typeof Office.renderThumbnailsBySha256 === 'function'
        ? await Office.renderThumbnailsBySha256(row.printPdfSha256, { startPage, endPage, width, timeoutMs: 12000 })
        : null;
      if (!rendered) {
        const pdfBytes = (await Processing.withTimeout(() => cloud.downloadFile({ fileID: row.printPdfFileID }), 20000)).fileContent;
        if (!Buffer.isBuffer(pdfBytes) || !pdfBytes.length || pdfBytes.length > PrintPdf.MAX_BYTES) throw Error('打印 PDF 暂不可读取');
        if (crypto.createHash('sha256').update(pdfBytes).digest('hex') !== row.printPdfSha256) throw Error('打印 PDF 已变化，请重新处理');
        rendered = await Office.renderThumbnails(pdfBytes, { startPage, endPage, width, timeoutMs: 30000 });
      }
      const pages = formatThumbPages(rendered, startPage, endPage, width);
      return { code: 0, totalPages, startPage, endPage, printPdfSha256: row.printPdfSha256, pages };
    } catch (err) {
      return { code: -1, fallback: true, message: (err && err.message) || '页面缩略图暂不可用，可先全屏查看 PDF' };
    }
  }
  if (event.action && event.action !== 'prepare') return { code: -1, message: '未知操作' };
  if (ready(row, env)) return result(row);
  const token = crypto.randomBytes(12).toString('hex');
  const printPdfPath = `print-files/prepared/${token}/${id}.pdf`;
  const printPdfFileID = `cloud://${row.fileID.slice(8).split('/')[0]}/${printPdfPath}`;
  if (printPdfFileID.length > 200) return { code: -1, message: '文件标识过长，请重新选择文件' };
  try {
    const claim = await db.collection('fileUploads').where({ _id: id, _openid: owner, state: 'uploaded' })
      .update({ data: { state: 'preparing', prepareToken: token, printPdfPath, printPdfFileID, updatedAt: db.serverDate() } });
    if (claim.stats?.updated !== 1) return { code: -1, message: '文件正在处理或状态已变化，请稍后重试' };
  } catch (_) { return { code: -1, message: '文件服务暂不可用，请稍后重试' }; }
  const deadline = Date.now() + Processing.PREVIEW_BUDGET_MS;
  const remaining = () => deadline - Date.now();
  let writeStarted = false;
  try {
    const original = (await Processing.withTimeout(() => cloud.downloadFile({ fileID: row.fileID }), remaining())).fileContent;
    if (!Buffer.isBuffer(original) || !original.length || original.length > PrintPdf.MAX_BYTES) throw Error('文件须非空且不超过 20MB');
    const ext = String(row.fileName).split('.').pop().toLowerCase();
    let prepared;
    let fromOffice = false;
    if (Office.EXTENSIONS.has(ext) && !original.subarray(0, 1024).includes(Buffer.from('%PDF-'))) {
      fromOffice = true;
      const converted = await Office.convert(original, row.fileName, Math.min(45000, remaining()));
      prepared = await PrintPdf.inspect(converted, Math.min(8000, remaining()));
    } else prepared = await PrintPdf.prepare(original, Math.min(8000, remaining()));
    if (remaining() <= 0) throw Error('文件处理超时，请重试');
    // Await storage writes to completion before rollback; never delete an in-flight upload.
    writeStarted = true;
    const thumbPromise = event.includeThumbs === true
      ? tryRenderInitialThumbs(prepared.pdf, prepared.sha256, prepared.pages, fromOffice)
      : Promise.resolve(null);
    const colorDetectPromise = tryDetectColorPages(prepared.pdf, prepared.sha256, prepared.pages, fromOffice);
    const [up, initialThumbs, colorDetect] = await Promise.all([
      cloud.uploadFile({ cloudPath: printPdfPath, fileContent: prepared.pdf }),
      thumbPromise,
      colorDetectPromise
    ]);
    if (up.fileID !== printPdfFileID || remaining() <= 0) throw Error('PDF 保存失败或超时，请重试');
    // prepared.sha256 即本函数刚生成并上传字节 的指纹（与 web-backend 同口径）；
    // 对象存储上传自带完整性校验，建单时 createOrder 仍会对存储字节复验指纹，故不再回读下载核对。
    const patch = { state: 'uploaded', prepareToken: '', printPdfPath, printPdfFileID,
      printPdfSha256: prepared.sha256, printPdfPages: prepared.pages, printPdfVersion: PrintPdf.VERSION,
      printPdfName: String(row.fileName || '打印文件').replace(/\.[^.]*$/, '').substring(0, 76) + '.pdf',
      ...(colorDetect ? { detectedColorPages: colorDetect.pages, colorDetectSkipped: colorDetect.skipped === true } : {}),
      updatedAt: db.serverDate() };
    const commit = await db.collection('fileUploads').where({ _id: id, state: 'preparing', prepareToken: token }).update({ data: patch });
    if (commit.stats?.updated !== 1) throw Error('文件状态已变化，请重新选择文件');
    const out = result(patch);
    if (initialThumbs) out.initialThumbs = initialThumbs;
    return out;
  } catch (err) {
    try {
      const current = (await db.collection('fileUploads').doc(id).get()).data;
      // An update may commit before its SDK response is lost. Never roll back a published PDF.
      if (current && current.printPdfFileID === printPdfFileID && ready(current, env)) return result(current);
      if (!current || current.state !== 'preparing' || current.prepareToken !== token) throw Error('处理权已变化');
      if (writeStarted) {
        const del = await cloud.deleteFile({ fileList: [printPdfFileID] });
        if (!(del.fileList || []).some(f => f.fileID === printPdfFileID && f.status === 0)) throw Error('删除待确认');
      }
      await db.collection('fileUploads').where({ _id: id, state: 'preparing', prepareToken: token })
        .update({ data: { state: 'uploaded', prepareToken: '', printPdfFileID: '', printPdfPath: '', updatedAt: db.serverDate() } });
    } catch (_) { /* Keep preparing token and object location for cleanup recovery. */ }
    return { code: -1, message: /^(文件|PDF|文档|转换|不支持|打印)/.test(err.message || '') ? err.message : 'PDF 处理暂不可用，请稍后重试', pageCountSource: 'unknown', pageCountVerified: false };
  }
};
