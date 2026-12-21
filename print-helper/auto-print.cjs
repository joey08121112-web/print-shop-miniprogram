// Windows auto-print helper: supports both WeChat Cloud (adminApi HTTP gateway) and Aliyun web-backend.
// Polls for admin-released print jobs and prints them silently with SumatraPDF (supporting page ranges,
// B&W/color, duplex long/short edge, odd-page multi-copy splitting, sequential spooler-drained queue with
// live per-file progress reporting, an optional Plan B multi-page anti-mix cover sheet, and printer-alert
// detection: paper jam / out of paper / out of toner / offline / stalled output stop the job, report the
// alert to the cloud and wait for the printer to recover instead of silently printing the rest).
// No inbound port is opened. The token stays in local config; cloud/server only stores its SHA-256 fingerprint.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const CONFIG = process.env.MILO_PRINT_CONFIG || path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'milo-print', 'config.json');
const RANGE = /^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/;
const MAX_BYTES = 100 * 1024 * 1024;
const COVER_SETTINGS = 'fit,paper=A4,monochrome,simplex,1x';
const COVER_DUPLEX_SETTINGS = 'fit,paper=A4,monochrome,duplexlong,1x';
const fingerprint = token => crypto.createHash('sha256').update(token).digest('hex');
const sha256Buf = buf => crypto.createHash('sha256').update(buf).digest('hex');
const stamp = () => new Date().toLocaleString('zh-CN', { hour12: false });

// 流式限长下载：声明体积超限直接拒绝，未声明时累计读取超限即中断，避免超大单耗尽内存。
async function readLimited(res, max = MAX_BYTES) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) throw Error('文件超过体积上限，已拒绝下载');
  const reader = res.body.getReader();
  const chunks = []; let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) throw Error('文件超过体积上限，已拒绝下载');
      chunks.push(Buffer.from(value));
    }
  } finally { if (reader.cancel) reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks);
}

function isCloudServer(server) {
  try {
    const u = new URL(server);
    return /\.tcloudbase\.com$/i.test(u.hostname) || (u.pathname && u.pathname !== '/');
  } catch (_) {
    return false;
  }
}

function validateDownloadUrl(raw, allowLocal = false) {
  const u = new URL(raw);
  if (allowLocal && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return u;
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) {
    throw Error('文件下载链接仅支持受信任的 HTTPS 存储域名');
  }
  if (!/(?:^|\.)(?:(?:myqcloud|tcloudbase)\.com|tcb\.qcloud\.la)$/i.test(u.hostname)) {
    throw Error('文件下载域名不在受信任云存储白名单内');
  }
  return u;
}

// Lightweight zero-dependency PDF orientation check for duplexshort on landscape PPTs.
function detectLandscape(pdfBytes) {
  try {
    const text = pdfBytes.subarray(0, Math.min(pdfBytes.length, 512 * 1024)).toString('latin1');
    const boxes = [...text.matchAll(/\/MediaBox\s*\[\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\]/g)];
    if (!boxes.length) return false;
    let wide = 0;
    for (const m of boxes.slice(0, 30)) {
      const w = Math.abs(Number(m[3]) - Number(m[1]));
      const h = Math.abs(Number(m[4]) - Number(m[2]));
      const snippet = text.slice(Math.max(0, m.index - 160), Math.min(text.length, m.index + 160));
      const rotMatch = snippet.match(/\/Rotate\s+(-?\d+)/);
      const rot = rotMatch ? Math.abs(Number(rotMatch[1])) % 180 !== 0 : false;
      if (rot ? h > w : w > h) wide++;
    }
    return wide * 2 > Math.min(boxes.length, 30);
  } catch (_) {
    return false;
  }
}

function countPdfPages(pdfBytes) {
  if (!Buffer.isBuffer(pdfBytes)) return 1;
  const text = pdfBytes.toString('latin1');
  const m = text.match(/\/Type\s*\/Pages\b[\s\S]*?\/Count\s+(\d+)/);
  if (m && Number(m[1]) > 0) return Number(m[1]);
  const matches = text.match(/\/Type\s*\/Page\b(?!s)/g);
  return matches && matches.length ? matches.length : 1;
}

function loadConfig(file = CONFIG) {
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  const server = String(c.server || '').replace(/\/+$/, '');
  const validHttps = /^https:\/\/[^/\s]+(?:\/[^\s?#]*)?$/.test(server);
  const validLocal = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(?:\/[^\s?#]*)?$/.test(server);
  if (!validHttps && !validLocal) throw Error('server 须为 https://域名（微信云开发含路径如 /admin，阿里云后端不带路径）');
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(c.token || '')) throw Error('token 无效，请重新运行 --init');
  if (!c.printer) throw Error('请在配置里填写 printer（运行 --list-printers 查看名称）');
  const mode = c.mode === 'cloud' || c.mode === 'aliyun' ? c.mode : (isCloudServer(server) ? 'cloud' : 'aliyun');
  if (mode === 'aliyun' && !/^https:\/\/[^/]+$/.test(server) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(server)) {
    throw Error('阿里云模式 server 须为 https://域名（不带路径）');
  }
  // 打印机异常：多久没出新纸算「卡住」（秒，默认 180 秒 = 3 分钟）、发现异常后最多等打印机恢复多少分钟；不填用默认值。
  const waitMinutes = Number(c.alertWaitMinutes), stallSeconds = Number(c.stallSeconds);
  return {
    mode,
    pollSeconds: mode === 'cloud' ? 6 : 8,
    sumatra: path.join(process.env.LOCALAPPDATA || '', 'SumatraPDF', 'SumatraPDF.exe'),
    ...c,
    coverSheet: c.coverSheet !== false,
    coverDuplex: c.coverDuplex !== false,
    alertWaitMinutes: Number.isFinite(waitMinutes) && waitMinutes >= 1 && waitMinutes <= 120 ? waitMinutes : 30,
    stallSeconds: Number.isFinite(stallSeconds) && stallSeconds >= 10 && stallSeconds <= 1200 ? stallSeconds : 180,
    server
  };
}

// Parse JPEG dimensions & color components from SOF0/SOF1/SOF2 marker.
function parseJpegInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xFF || buf[1] !== 0xD8) {
    throw Error('无效 JPEG 图像数据');
  }
  let i = 2;
  while (i + 3 < buf.length) {
    if (buf[i] !== 0xFF) { i++; continue; }
    while (i < buf.length && buf[i] === 0xFF) i++;
    if (i >= buf.length) break;
    const marker = buf[i++];
    if (marker === 0xD9 || marker === 0xDA) break;
    if (marker >= 0xD0 && marker <= 0xD7) continue;
    if (i + 1 >= buf.length) break;
    const len = buf.readUInt16BE(i);
    if (len < 2 || i + len > buf.length) break;
    if ((marker === 0xC0 || marker === 0xC1 || marker === 0xC2) && len >= 8) {
      const height = buf.readUInt16BE(i + 3);
      const width = buf.readUInt16BE(i + 5);
      const components = buf[i + 7];
      if (width > 0 && height > 0) return { width, height, components };
    }
    i += len;
  }
  throw Error('无法解析 JPEG 尺寸');
}

// Wrap 1..N JPEG images into a valid multi-page A4 PDF (595.28 x 841.89 pt) with zero external deps.
function jpegsToA4Pdf(jpegBuffers) {
  if (!Array.isArray(jpegBuffers) || !jpegBuffers.length) {
    throw Error('至少需要 1 张封面页图像');
  }
  const parsed = jpegBuffers.map(buf => ({ buf, info: parseJpegInfo(buf) }));
  const header = Buffer.from('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n', 'latin1');
  const parts = [header];
  let byteLen = header.length;
  const offsets = [0];
  const pushObj = bodyBuffers => {
    offsets.push(byteLen);
    for (const b of bodyBuffers) {
      parts.push(b);
      byteLen += b.length;
    }
  };
  const pageRefs = parsed.map((_, idx) => `${3 + idx * 3} 0 R`).join(' ');
  pushObj([Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1')]);
  pushObj([Buffer.from(`2 0 obj\n<< /Type /Pages /Kids [${pageRefs}] /Count ${parsed.length} >>\nendobj\n`, 'latin1')]);
  const contentStream = Buffer.from('q\n595.28 0 0 841.89 0 0 cm\n/Im0 Do\nQ\n', 'latin1');
  for (let idx = 0; idx < parsed.length; idx++) {
    const { buf, info } = parsed[idx];
    const pageObj = 3 + idx * 3;
    const imgObj = 4 + idx * 3;
    const contentObj = 5 + idx * 3;
    const colorSpace = info.components === 1 ? '/DeviceGray' : '/DeviceRGB';
    pushObj([Buffer.from(
      `${pageObj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /XObject << /Im0 ${imgObj} 0 R >> >> /Contents ${contentObj} 0 R >>\nendobj\n`,
      'latin1'
    )]);
    pushObj([
      Buffer.from(`${imgObj} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${info.width} /Height ${info.height} /ColorSpace ${colorSpace} /BitsPerComponent 8 /Filter /DCTDecode /Length ${buf.length} >>\nstream\n`, 'latin1'),
      buf,
      Buffer.from('\nendstream\nendobj\n', 'latin1')
    ]);
    pushObj([
      Buffer.from(`${contentObj} 0 obj\n<< /Length ${contentStream.length} >>\nstream\n`, 'latin1'),
      contentStream,
      Buffer.from('endstream\nendobj\n', 'latin1')
    ]);
  }
  const xrefOffset = byteLen;
  const xrefLines = [`xref\n0 ${offsets.length}\n0000000000 65535 f \n`];
  for (let idx = 1; idx < offsets.length; idx++) {
    xrefLines.push(String(offsets[idx]).padStart(10, '0') + ' 00000 n \n');
  }
  xrefLines.push(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  parts.push(Buffer.from(xrefLines.join(''), 'latin1'));
  return Buffer.concat(parts);
}

// Thin backward-compatible wrapper for single-page JPEG -> A4 PDF.
function jpegToA4Pdf(jpegBuf) {
  return jpegsToA4Pdf([jpegBuf]);
}

// 部分单面排纸（与 shared/quote.js 同规则）：实际待印页按顺序排到物理纸张上——单面页独占一张，其余页两两成张，
// 末尾或被单面页隔开的页落单成张。nums 为实际待印页码（升序），singleNums 为其中真正设为单面的页（落在选印范围内才算）。
function sheetLayout(f) {
  const total = Math.max(0, Math.floor(Number(f && f.pages) || 0));
  const count = Math.max(0, Math.floor(Number(f && f.printPages) || 0)) || total;
  const rawRange = String((f && f.printRange) || '').trim();
  let nums = rawRange ? expandPageRange(rawRange, total) : [];
  if (!nums.length) nums = Array.from({ length: count }, (_, i) => i + 1);
  const rawSingle = f && f.doubleSided ? String(f.singleSidedPages || '').trim() : '';
  const singleSet = new Set(rawSingle ? expandPageRange(rawSingle, total || count) : []);
  const sheets = [];
  for (let i = 0; i < nums.length; i++) {
    if (f && f.doubleSided && !singleSet.has(nums[i]) && i + 1 < nums.length && !singleSet.has(nums[i + 1])) {
      sheets.push({ pages: [nums[i], nums[i + 1]], single: false });
      i++;
    } else sheets.push({ pages: [nums[i]], single: true });
  }
  return { nums, singleNums: nums.filter(p => singleSet.has(p)), sheets };
}

function estimateSheets(f) {
  const sheets = sheetLayout(f).sheets;
  return sheets.length ? sheets.length * Math.max(1, Number(f && f.copies) || 1) : 0;
}

// 封面页顶行的打印方式：部分单面时带上真正生效的单面页码，提醒老板核对。
function sideLabel(doubleSided, singleText) {
  return !doubleSided ? '单面' : singleText ? `双面 · 第 ${singleText} 页单面` : '双面';
}

// Page range expansion & compression matching shared/quote.js and Plan B design.
function expandPageRange(str, total) {
  const limit = Math.max(0, Math.floor(Number(total) || 0));
  if (!limit) return [];
  if (!str || !String(str).trim()) return Array.from({ length: limit }, (_, i) => i + 1);
  const set = new Set();
  String(str).split(/[,，]/).forEach(tok => {
    const m = tok.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) return;
    const a = Number(m[1]), b = Number(m[2] || m[1]);
    if (a > b) return;
    for (let p = Math.max(1, a); p <= Math.min(limit, b); p++) set.add(p);
  });
  return [...set].sort((a, b) => a - b);
}

function compressPageList(nums, sep = ', ') {
  if (!Array.isArray(nums) || !nums.length) return '';
  const out = [];
  let start = nums[0], prev = nums[0];
  for (let i = 1; i <= nums.length; i++) {
    if (i < nums.length && nums[i] === prev + 1) { prev = nums[i]; continue; }
    out.push(start === prev ? String(start) : `${start}-${prev}`);
    if (i < nums.length) start = prev = nums[i];
  }
  return out.join(sep);
}

function analyzeCoverFile(f, idx = 1) {
  const name = String((f && f.name) || '打印文件.pdf').trim().slice(0, 80);
  const copies = Math.max(1, Math.floor(Number(f && f.copies) || 1));
  const doubleSided = !!(f && f.doubleSided);
  const rawPages = Math.max(0, Math.floor(Number(f && f.pages) || 0));
  const rawPrintPages = Math.max(0, Math.floor(Number(f && f.printPages) || 0));
  const totalDocPages = rawPages || rawPrintPages;
  const rawRange = String((f && f.printRange) || '').trim();
  const rawColorPages = String((f && f.colorPages) || '').trim();
  const rawSinglePages = doubleSided ? String((f && f.singleSidedPages) || '').trim() : '';
  const unit = n => (copies > 1 ? `每份 ${n} 页` : `${n} 页`);

  if (!totalDocPages) {
    const kind = f && f.color ? 'color' : (rawColorPages ? 'partial' : 'bw');
    const colorBadge = f && f.color ? '全彩（待核页）' : (rawColorPages ? `彩页：第 ${rawColorPages} 页` : '');
    const bwBadge = f && f.color ? '' : (rawColorPages ? '其余黑白' : '黑白（待核页）');
    const rangeBadge = rawRange ? `选印范围：第 ${rawRange} 页` : '';
    const detailText = [
      colorBadge ? `● ${colorBadge}` : '',
      bwBadge ? `○ ${bwBadge}` : '',
      rangeBadge
    ].filter(Boolean).join('   ');
    return {
      idx,
      indexLabel: String(idx).padStart(2, '0'),
      id: String((f && f.id) || ''),
      name,
      title: `${idx}. ${name}`,
      pages: 0,
      printPages: 0,
      totalPrintPages: 0,
      copies,
      doubleSided,
      sheets: 0,
      printRange: rawRange,
      color: !!(f && f.color),
      colorPages: rawColorPages,
      kind,
      colorCount: 0,
      bwCount: 0,
      colorPerCopy: 0,
      bwPerCopy: 0,
      colorText: '',
      bwText: '',
      spec: `${sideLabel(doubleSided, rawSinglePages)} · ${copies} 份 · 待核页`,
      colorBadge,
      bwBadge,
      rangeBadge,
      detailText
    };
  }

  let sel = expandPageRange(rawRange, totalDocPages);
  if (!sel.length) sel = Array.from({ length: rawPrintPages || totalDocPages }, (_, i) => i + 1);
  const printPages = sel.length;
  const totalPrintPages = printPages * copies;
  // 物理张数按真实排纸计算：单面页独占一张，被单面页隔开的落单页也各占一张。
  const layout = sheetLayout(f);
  const sheets = layout.sheets.length * copies;
  const singleText = compressPageList(layout.singleNums);

  let colorList = [];
  let bwList = [];
  if (f && f.color) {
    colorList = sel;
  } else if (rawColorPages) {
    const colSet = new Set(expandPageRange(rawColorPages, totalDocPages));
    for (const p of sel) (colSet.has(p) ? colorList : bwList).push(p);
  } else {
    bwList = sel;
  }

  const colorPerCopy = colorList.length;
  const bwPerCopy = bwList.length;
  const colorCount = colorPerCopy * copies;
  const bwCount = bwPerCopy * copies;
  const colorText = compressPageList(colorList);
  const bwText = compressPageList(bwList);
  const normalizedRange = rawRange ? compressPageList(sel) : '';
  const kind = colorList.length && bwList.length ? 'partial' : (colorList.length ? 'color' : 'bw');

  let colorBadge = '';
  let bwBadge = '';
  if (kind === 'color') {
    colorBadge = `全彩：第 ${colorText} 页（${unit(colorPerCopy)}）`;
  } else if (kind === 'bw') {
    bwBadge = `黑白：第 ${bwText} 页（${unit(bwPerCopy)}）`;
  } else {
    colorBadge = `彩页：第 ${colorText} 页（${unit(colorPerCopy)}）`;
    bwBadge = `黑白：第 ${bwText} 页（${unit(bwPerCopy)}）`;
  }
  const rangeBadge = rawRange ? `选印范围：第 ${normalizedRange} 页（原 ${totalDocPages} 页）` : '';
  const spec = `${sideLabel(doubleSided, singleText)} · ${copies} 份 · ${totalPrintPages} 页（${sheets} 张）`;
  const detailParts = [];
  if (colorBadge) detailParts.push(`● ${colorBadge}`);
  if (bwBadge) detailParts.push(`○ ${bwBadge}`);
  const detailText = detailParts.join('   ') + (rangeBadge ? ` | ${rangeBadge}` : '');

  return {
    idx,
    indexLabel: String(idx).padStart(2, '0'),
    id: String((f && f.id) || ''),
    name,
    title: `${idx}. ${name}`,
    pages: totalDocPages,
    printPages,
    totalPrintPages,
    copies,
    doubleSided,
    sheets,
    printRange: normalizedRange,
    color: !!(f && f.color),
    colorPages: rawColorPages,
    singleSidedPages: singleText,
    kind,
    colorCount,
    bwCount,
    colorPerCopy,
    bwPerCopy,
    colorText,
    bwText,
    spec,
    colorBadge,
    bwBadge,
    rangeBadge,
    detailText
  };
}

function paginateCoverItems(items, remarkOrFlag) {
  if (!items.length) return [[]];
  const firstMaxItems = 11;
  const nextMaxItems = 16;
  const remarkLen = typeof remarkOrFlag === 'string' ? remarkOrFlag.length : (remarkOrFlag ? 1 : 0);
  const remarkExtra = remarkLen > 96 ? 65 : (remarkLen > 48 ? 35 : 0);
  const firstBudget = (remarkLen > 0 ? 1110 : 1140) - remarkExtra;
  const nextBudget = 1385;
  const estimateRowHeight = item => {
    const subLen = (item.detailText || '').length;
    const extraLines = subLen > 124 ? 2 : (subLen > 62 ? 1 : 0);
    return 84 + extraLines * 26;
  };
  const chunks = [];
  let cur = [];
  let used = 0;
  for (const item of items) {
    const isFirst = chunks.length === 0;
    const maxItems = isFirst ? firstMaxItems : nextMaxItems;
    const budget = isFirst ? firstBudget : nextBudget;
    const h = estimateRowHeight(item);
    if (cur.length > 0 && (cur.length >= maxItems || used + h > budget)) {
      chunks.push(cur);
      cur = [item];
      used = h;
    } else {
      cur.push(item);
      used += h;
    }
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

function buildCoverModel(job, { coverDuplex = true } = {}) {
  const rawFiles = Array.isArray(job && job.files) ? job.files : [];
  const code = String((job && job.code) || '------').trim().toUpperCase().slice(0, 12);
  const stationName = String((job && job.stationName) || '').trim().slice(0, 24);
  const isDelivery = !!(job && job.pickupMode === 'delivery');
  const customerName = String((job && job.customerName) || (isDelivery && job.address ? job.address : '同学')).trim().slice(0, 40);
  const address = isDelivery ? String((job && job.address) || '').trim().slice(0, 80) : '';
  // 防混纸封面页不打印手机号等敏感信息，仅保留取件码、称呼、取件方式/楼栋与顾客备注。
  const pickupTime = String((job && job.pickupTime) || '尽快打印').trim().slice(0, 40);
  const remark = String((job && job.remark) || '').trim().slice(0, 200);
  const duplexMode = coverDuplex !== false;

  const fileLines = rawFiles.map((f, idx) => analyzeCoverFile(f, idx + 1));
  const totalFiles = fileLines.length;
  const totalPages = fileLines.reduce((s, f) => s + f.totalPrintPages, 0);
  const totalColorPages = fileLines.reduce((s, f) => s + f.colorCount, 0);
  const totalBwPages = fileLines.reduce((s, f) => s + f.bwCount, 0);
  const totalSheets = fileLines.reduce((s, f) => s + f.sheets, 0);

  const chunks = paginateCoverItems(fileLines, remark);
  const pageCount = chunks.length;
  let shownSoFar = 0;
  const pages = chunks.map((chunk, pIdx) => {
    const pageNo = pIdx + 1;
    const isFirst = pageNo === 1;
    const isLast = pageNo === pageCount;
    shownSoFar += chunk.length;
    const remaining = Math.max(0, totalFiles - shownSoFar);
    const startIdx = chunk.length ? chunk[0].idx : 0;
    const endIdx = chunk.length ? chunk[chunk.length - 1].idx : 0;
    const nextOnBack = duplexMode && (pageNo % 2 === 1);
    const footerLeft = !isLast
      ? `清单未完（剩余 ${remaining} 个文件）：${nextOnBack ? '请翻至本页背面继续查看完整清单' : '请翻看下一张清单续页'}`
      : `以上为本单全部 ${totalFiles} 个文件、${totalPages} 页（彩页 ${totalColorPages} 页 / 黑白 ${totalBwPages} 页），下方紧接您的正式打印文件`;
    const footerRight = isLast ? `第 ${pageNo} / ${pageCount} 页（完）` : `第 ${pageNo} / ${pageCount} 页`;
    return {
      pageNo,
      pageCount,
      isFirst,
      isLast,
      startIdx,
      endIdx,
      remaining,
      nextOnBack,
      items: chunk,
      footerLeft,
      footerRight
    };
  });

  return {
    code,
    stationName,
    customerName,
    pickupMode: isDelivery ? 'delivery' : 'pickup',
    pickupLabel: isDelivery ? '宿舍配送' : '到店自取',
    address,
    pickupTime,
    remark,
    coverDuplex: duplexMode,
    fileCount: totalFiles,
    totalFiles,
    extraFiles: 0,
    totalPages,
    totalColorPages,
    totalBwPages,
    totalSheets,
    pageCount,
    printedAt: stamp(),
    fileLines,
    pages
  };
}

// Build valid multi-page (or single-page slice) pure-JS ASCII A4 PDF matching Plan B pagination.
function buildFallbackCoverPagesPdf(model, selectedPages) {
  const pages = Array.isArray(selectedPages) && selectedPages.length ? selectedPages : model.pages;
  const esc = s => String(s || '').replace(/[^\x20-\x7E]/g, '?').replace(/[()\\]/g, '\\$&');
  const formatAsciiColorDetail = f => {
    const unit = n => (f.copies > 1 ? `${n}p/copy` : `${n}p`);
    const parts = [];
    if (f.kind === 'color') parts.push(`(*) COLOR: p.${f.colorText || '?'} (${unit(f.colorPerCopy)})`);
    else if (f.kind === 'bw') parts.push(`(o) BW: p.${f.bwText || '?'} (${unit(f.bwPerCopy)})`);
    else {
      if (f.colorText) parts.push(`(*) COLOR: p.${f.colorText} (${unit(f.colorPerCopy)})`);
      if (f.bwText) parts.push(`(o) BW: p.${f.bwText} (${unit(f.bwPerCopy)})`);
    }
    if (f.printRange) parts.push(`Range: p.${f.printRange} (of ${f.pages}p)`);
    if (f.singleSidedPages) parts.push(`Simplex: p.${f.singleSidedPages}`);
    return parts.join('  |  ');
  };

  const pageStreams = pages.map(p => {
    const cmds = [];
    const text = (font, size, x, y, value) => {
      cmds.push(`BT /${font} ${size} Tf ${x.toFixed(1)} ${y.toFixed(1)} Td (${esc(value)}) Tj ET`);
    };
    const line = (x1, y1, x2, y2, w = 0.6, gray = 0) => {
      cmds.push(`${gray} G ${w} w ${x1.toFixed(1)} ${y1.toFixed(1)} m ${x2.toFixed(1)} ${y2.toFixed(1)} l S 0 G`);
    };
    const rect = (x, y, w, h, lw = 0.6, gray = 0.5) => {
      cmds.push(`${gray} G ${lw} w ${x.toFixed(1)} ${y.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re S 0 G`);
    };

    const M = 42;
    const R = 595.28 - M;
    // Header
    text('F2', 11, M, 800, 'RMW PRINT / PICKUP CHECKLIST (PLAN B)');
    text('F1', 9.5, 360, 800, `${model.printedAt} | Page ${p.pageNo}/${p.pageCount}`);
    line(M, 792, R, 792, 1.4, 0);

    let y = 774;
    if (p.isFirst) {
      // Left: Pickup code & customer
      text('F2', 8.5, M, y, 'PICKUP CODE');
      text('F2', 42, M, y - 40, '#' + model.code);
      text('F2', 12, M, y - 62, `${model.customerName}  [${model.pickupMode === 'delivery' ? 'DELIVERY' : 'PICKUP'}]`);
      if (model.pickupMode === 'delivery') {
        text('F1', 10, M, y - 79, `To: ${model.address || '-'}`);
        text('F1', 9.5, M, y - 93, `Expected: ${model.pickupTime}`);
      } else {
        text('F1', 10, M, y - 80, `Pickup Time: ${model.pickupTime}`);
      }
      // Right: 4-box KPI summary
      const kx = 325, kw = 110, kh = 44, kg = 8;
      rect(kx, y - 42, kw, kh, 0.7, 0.5);
      text('F1', 8, kx + 7, y - 12, 'TOTAL FILES');
      text('F2', 15, kx + 7, y - 32, `${model.totalFiles} files`);

      rect(kx + kw + kg, y - 42, kw, kh, 0.7, 0.5);
      text('F1', 8, kx + kw + kg + 7, y - 12, 'TOTAL PAGES');
      text('F2', 15, kx + kw + kg + 7, y - 32, `${model.totalPages} pages`);

      rect(kx, y - 42 - kh - kg, kw, kh, 0.7, 0.5);
      text('F1', 8, kx + 7, y - 12 - kh - kg, 'COLOR / BW');
      text('F2', 10.5, kx + 7, y - 32 - kh - kg, `C:${model.totalColorPages}p  BW:${model.totalBwPages}p`);

      rect(kx + kw + kg, y - 42 - kh - kg, kw, kh, 0.7, 0.5);
      text('F1', 8, kx + kw + kg + 7, y - 12 - kh - kg, 'EST. PAPER');
      text('F2', 15, kx + kw + kg + 7, y - 32 - kh - kg, `${model.totalSheets} A4`);

      y = y - 106;
      line(M, y, R, y, 0.8, 0.15);
      const noteText = model.remark || 'None';
      y -= 16;
      text('F2', 9.5, M, y, `Note: ${noteText.slice(0, 86)}`);
      if (noteText.length > 86) {
        y -= 12;
        text('F1', 9.5, M + 28, y, noteText.slice(86, 178));
      }
      y -= 8;
      cmds.push('[3 3] 0 d');
      line(M, y, R, y, 0.6, 0.4);
      cmds.push('[] 0 d');
    } else {
      // Compact anti-mix continuation bar
      text('F2', 20, M, y - 14, `#${model.code}`);
      text('F2', 10.5, M + 96, y - 10, (`${model.customerName} | ${model.pickupMode === 'delivery' ? model.address : 'PICKUP'}`).slice(0, 34));
      text('F1', 8.5, 315, y - 10, `CONT. | ${model.totalFiles} files / ${model.totalPages}p (C:${model.totalColorPages} BW:${model.totalBwPages})`);
      y -= 24;
      line(M, y, R, y, 1.0, 0);
    }

    // List header
    y -= 18;
    const listTitle = p.items.length
      ? `${p.isFirst ? 'FILE LIST' : 'FILE LIST (CONT.)'} #${p.startIdx}-${p.endIdx} / ${model.totalFiles}`
      : 'FILE LIST (0 ITEMS)';
    text('F2', 10, M, y, listTitle);
    text('F1', 8.5, 435, y, '(*) Color   (o) B&W');
    y -= 7;
    line(M, y, R, y, 1.0, 0);
    y -= 16;

    // Items
    for (const f of p.items) {
      if (y < 76) break;
      rect(M, y - 1, 8, 8, 0.8, 0.15);
      const specAscii = `${f.doubleSided ? 'Duplex' : 'Simplex'} | ${f.copies}x | ${f.totalPrintPages}p (${f.sheets}s)`;
      text('F2', 9.5, M + 13, y, `${f.indexLabel} ${f.name}`.slice(0, 56));
      text('F1', 8.5, 388, y, specAscii.slice(0, 32));
      y -= 13;
      const detailAscii = formatAsciiColorDetail(f);
      text('F1', 8.2, M + 26, y, detailAscii.slice(0, 88));
      if (detailAscii.length > 88) {
        y -= 11;
        text('F1', 8.2, M + 26, y, detailAscii.slice(88, 176));
      }
      y -= 8;
      line(M, y, R, y, 0.4, 0.82);
      y -= 14;
    }

    // Footer
    line(M, 56, R, 56, 1.1, 0);
    const footLeft = !p.isLast
      ? `CONTINUED (${p.remaining} files left): ${p.nextOnBack ? 'Flip to back of sheet for full list' : 'See next checklist sheet'}`
      : `ALL ${model.totalFiles} FILES, ${model.totalPages}p (Color ${model.totalColorPages}p / BW ${model.totalBwPages}p) - PRINTS FOLLOW BELOW`;
    const footRight = p.isLast ? `Page ${p.pageNo}/${p.pageCount} (END)` : `Page ${p.pageNo}/${p.pageCount}`;
    text('F1', 8.5, M, 40, footLeft.slice(0, 82));
    text('F2', 9, 476, 40, footRight);

    return Buffer.from(cmds.join('\n') + '\n', 'latin1');
  });

  const header = Buffer.from('%PDF-1.4\n', 'latin1');
  const parts = [header];
  let byteLen = header.length;
  const offsets = [0];
  const pushBufs = bufs => {
    offsets.push(byteLen);
    for (const b of bufs) {
      parts.push(b);
      byteLen += b.length;
    }
  };
  const pageRefs = pageStreams.map((_, idx) => `${5 + idx * 2} 0 R`).join(' ');
  pushBufs([Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1')]);
  pushBufs([Buffer.from(`2 0 obj\n<< /Type /Pages /Kids [${pageRefs}] /Count ${pageStreams.length} >>\nendobj\n`, 'latin1')]);
  pushBufs([Buffer.from('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1')]);
  pushBufs([Buffer.from('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n', 'latin1')]);
  for (let idx = 0; idx < pageStreams.length; idx++) {
    const pageObj = 5 + idx * 2;
    const contentObj = 6 + idx * 2;
    const stream = pageStreams[idx];
    pushBufs([Buffer.from(
      `${pageObj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObj} 0 R >>\nendobj\n`,
      'latin1'
    )]);
    pushBufs([
      Buffer.from(`${contentObj} 0 obj\n<< /Length ${stream.length} >>\nstream\n`, 'latin1'),
      stream,
      Buffer.from('endstream\nendobj\n', 'latin1')
    ]);
  }
  const xrefOffset = byteLen;
  const xref = [`xref\n0 ${offsets.length}\n0000000000 65535 f \n`];
  for (let idx = 1; idx < offsets.length; idx++) {
    xref.push(String(offsets[idx]).padStart(10, '0') + ' 00000 n \n');
  }
  xref.push(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  parts.push(Buffer.from(xref.join(''), 'latin1'));
  return Buffer.concat(parts);
}

// Pure-JS ASCII A4 fallback PDF if PowerShell/GDI+ is unavailable (e.g. non-Windows tests).
function buildFallbackCoverPdf(job, opts = {}) {
  const model = job && Array.isArray(job.pages) && Array.isArray(job.fileLines)
    ? job
    : buildCoverModel(job, opts);
  return buildFallbackCoverPagesPdf(model, model.pages);
}

// Render crisp Plan B multi-page Chinese A4 cover sheet JPEGs via built-in Windows .NET System.Drawing (zero npm deps).
function renderWindowsCoverJpegs(model, dir, run = execFile) {
  const dataPath = path.join(dir, 'cover-data.json');
  const scriptPath = path.join(dir, 'render-cover.ps1');
  fs.writeFileSync(dataPath, JSON.stringify(model), 'utf8');
  const ps = [
    'param([string]$DataFile, [string]$OutDir)',
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Drawing',
    '$raw = [System.IO.File]::ReadAllText($DataFile, [System.Text.Encoding]::UTF8)',
    '$d = $raw | ConvertFrom-Json',
    '$W = 1240; $H = 1754; $M = 88; $CW = $W - 2 * $M',
    '$px = [System.Drawing.GraphicsUnit]::Pixel',
    '$bBlack = [System.Drawing.Brushes]::Black',
    '$bWhite = [System.Drawing.Brushes]::White',
    '$bDark = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(34,34,34))',
    '$bMid = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(68,68,68))',
    '$bMuted = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(85,85,85))',
    '$penHead = New-Object System.Drawing.Pen([System.Drawing.Color]::Black, 3)',
    '$penMed = New-Object System.Drawing.Pen([System.Drawing.Color]::Black, 2)',
    '$penSub = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(34,34,34), 1.5)',
    '$penCard = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(136,136,136), 1.5)',
    '$penRow = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(213,213,213), 1.2)',
    '$penSep = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(187,187,187), 1.5)',
    '$penDash = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(102,102,102), 1.5)',
    '$penDash.DashStyle = [System.Drawing.Drawing2D.DashStyle]::Dash',
    '$penChk = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(34,34,34), 2)',
    '$penDot = New-Object System.Drawing.Pen([System.Drawing.Color]::Black, 2.2)',
    '$fBrand = New-Object System.Drawing.Font("Microsoft YaHei", 19, [System.Drawing.FontStyle]::Bold, $px)',
    '$fMeta = New-Object System.Drawing.Font("Microsoft YaHei", 18, [System.Drawing.FontStyle]::Regular, $px)',
    '$fLabel = New-Object System.Drawing.Font("Microsoft YaHei", 17, [System.Drawing.FontStyle]::Bold, $px)',
    '$fCode = New-Object System.Drawing.Font("Georgia", 82, [System.Drawing.FontStyle]::Bold, $px)',
    '$fContCode = New-Object System.Drawing.Font("Georgia", 44, [System.Drawing.FontStyle]::Bold, $px)',
    '$fName = New-Object System.Drawing.Font("Microsoft YaHei", 27, [System.Drawing.FontStyle]::Bold, $px)',
    '$fContWho = New-Object System.Drawing.Font("Microsoft YaHei", 21, [System.Drawing.FontStyle]::Bold, $px)',
    '$fPill = New-Object System.Drawing.Font("Microsoft YaHei", 18, [System.Drawing.FontStyle]::Bold, $px)',
    '$fInfo = New-Object System.Drawing.Font("Microsoft YaHei", 19, [System.Drawing.FontStyle]::Regular, $px)',
    '$fInfoBold = New-Object System.Drawing.Font("Microsoft YaHei", 22, [System.Drawing.FontStyle]::Bold, $px)',
    '$fKpiK = New-Object System.Drawing.Font("Microsoft YaHei", 16, [System.Drawing.FontStyle]::Bold, $px)',
    '$fKpiV = New-Object System.Drawing.Font("Microsoft YaHei", 32, [System.Drawing.FontStyle]::Bold, $px)',
    '$fKpiUnit = New-Object System.Drawing.Font("Microsoft YaHei", 18, [System.Drawing.FontStyle]::Bold, $px)',
    '$fKpiSplit = New-Object System.Drawing.Font("Microsoft YaHei", 20, [System.Drawing.FontStyle]::Bold, $px)',
    '$fRemark = New-Object System.Drawing.Font("Microsoft YaHei", 18, [System.Drawing.FontStyle]::Regular, $px)',
    '$fRemarkB = New-Object System.Drawing.Font("Microsoft YaHei", 18, [System.Drawing.FontStyle]::Bold, $px)',
    '$fListHead = New-Object System.Drawing.Font("Microsoft YaHei", 19, [System.Drawing.FontStyle]::Bold, $px)',
    '$fLegend = New-Object System.Drawing.Font("Microsoft YaHei", 17, [System.Drawing.FontStyle]::Bold, $px)',
    '$fNum = New-Object System.Drawing.Font("Microsoft YaHei", 18, [System.Drawing.FontStyle]::Regular, $px)',
    '$fItem = New-Object System.Drawing.Font("Microsoft YaHei", 19, [System.Drawing.FontStyle]::Bold, $px)',
    '$fSpec = New-Object System.Drawing.Font("Microsoft YaHei", 18, [System.Drawing.FontStyle]::Bold, $px)',
    '$fDetailB = New-Object System.Drawing.Font("Microsoft YaHei", 17, [System.Drawing.FontStyle]::Bold, $px)',
    '$fDetail = New-Object System.Drawing.Font("Microsoft YaHei", 17, [System.Drawing.FontStyle]::Regular, $px)',
    '$fFoot = New-Object System.Drawing.Font("Microsoft YaHei", 17, [System.Drawing.FontStyle]::Regular, $px)',
    '$fFootB = New-Object System.Drawing.Font("Microsoft YaHei", 18, [System.Drawing.FontStyle]::Bold, $px)',
    '$sfRight = New-Object System.Drawing.StringFormat',
    '$sfRight.Alignment = [System.Drawing.StringAlignment]::Far',
    '$sfEllip = New-Object System.Drawing.StringFormat',
    '$sfEllip.Trimming = [System.Drawing.StringTrimming]::EllipsisCharacter',
    '$sfEllip.FormatFlags = [System.Drawing.StringFormatFlags]::NoWrap',
    '$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" } | Select-Object -First 1',
    '$ep = New-Object System.Drawing.Imaging.EncoderParameters(1)',
    '$ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]90)',
    'function Draw-RoundRect($g, $pen, [float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {',
    '  $path = New-Object System.Drawing.Drawing2D.GraphicsPath',
    '  $diam = [float]($r * 2)',
    '  $path.AddArc([float]$x, [float]$y, $diam, $diam, [float]180, [float]90)',
    '  $path.AddArc([float]($x + $w - $diam), [float]$y, $diam, $diam, [float]270, [float]90)',
    '  $path.AddArc([float]($x + $w - $diam), [float]($y + $h - $diam), $diam, $diam, [float]0, [float]90)',
    '  $path.AddArc([float]$x, [float]($y + $h - $diam), $diam, $diam, [float]90, [float]90)',
    '  $path.CloseFigure()',
    '  $g.DrawPath($pen, $path)',
    '  $path.Dispose()',
    '}',
    '$pages = @($d.pages)',
    'foreach ($p in $pages) {',
    '  $bmp = New-Object System.Drawing.Bitmap($W, $H)',
    '  $g = [System.Drawing.Graphics]::FromImage($bmp)',
    '  $g.Clear([System.Drawing.Color]::White)',
    '  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias',
    '  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit',
    '  # Top Header',
    '  $hdrTitle = if ($d.stationName) { "RMW的纸间 · " + [string]$d.stationName + " · 打印取件清单" } else { "RMW的纸间 · 打印取件清单" }',
    '  $g.DrawString($hdrTitle, $fBrand, $bBlack, [float]$M, [float]78)',
    '  $metaStr = [string]$d.printedAt + " · 第 " + [string]$p.pageNo + " / " + [string]$p.pageCount + " 页"',
    '  $g.DrawString($metaStr, $fMeta, $bMid, [float]($W - $M), [float]79, $sfRight)',
    '  $g.DrawLine($penHead, [float]$M, [float]118, [float]($W - $M), [float]118)',
    '  $y = 136',
    '  if ($p.isFirst) {',
    '    # Left side: Pickup code & customer details',
    '    $g.DrawString("取件码 / PICKUP CODE", $fLabel, $bMuted, [float]$M, [float]138)',
    '    $g.DrawString("#" + [string]$d.code, $fCode, $bBlack, [float]($M - 4), [float]160)',
    '    $whoName = [string]$d.customerName',
    '    $nameSize = $g.MeasureString($whoName, $fName)',
    '    $maxNameW = 410',
    '    $nameRect = New-Object System.Drawing.RectangleF([float]$M, [float]258, [float]$maxNameW, [float]38)',
    '    $g.DrawString($whoName, $fName, $bBlack, $nameRect, $sfEllip)',
    '    $pillText = [string]$d.pickupLabel',
    '    $pillSz = $g.MeasureString($pillText, $fPill)',
    '    $pillX = [float]($M + [Math]::Min([double]$nameSize.Width, [double]$maxNameW) + 14)',
    '    $pillW = [float]($pillSz.Width + 24)',
    '    Draw-RoundRect $g $penMed $pillX 259 $pillW 34 17',
    '    $g.DrawString($pillText, $fPill, $bBlack, [float]($pillX + 12), [float]264)',
    '    if ($d.pickupMode -eq "delivery") {',
    '      $g.DrawString("送至：", $fInfo, $bDark, [float]$M, [float]304)',
    '      $addrRect = New-Object System.Drawing.RectangleF([float]($M + 60), [float]302, [float]495, [float]34)',
    '      $g.DrawString([string]$d.address, $fInfoBold, $bBlack, $addrRect, $sfEllip)',
    '      $g.DrawString("期望送达：" + [string]$d.pickupTime, $fInfo, $bDark, [float]$M, [float]338)',
    '    } else {',
    '      $g.DrawString("期望自取时间：" + [string]$d.pickupTime, $fInfo, $bDark, [float]$M, [float]308)',
    '    }',
    '    # Right side: 4-box KPI summary',
    '    $kx = 668; $kw = 235; $kh = 104; $kg = 14',
    '    Draw-RoundRect $g $penCard $kx 140 $kw $kh 9',
    '    $g.DrawString("文件总数", $fKpiK, $bMuted, [float]($kx + 16), [float]154)',
    '    $v1 = [string]$d.totalFiles',
    '    $v1Sz = $g.MeasureString($v1, $fKpiV)',
    '    $g.DrawString($v1, $fKpiV, $bBlack, [float]($kx + 16), [float]184)',
    '    $g.DrawString("个文件", $fKpiUnit, $bMid, [float]($kx + 18 + $v1Sz.Width), [float]198)',
    '    $kx2 = $kx + $kw + $kg',
    '    Draw-RoundRect $g $penCard $kx2 140 $kw $kh 9',
    '    $g.DrawString("打印总页数", $fKpiK, $bMuted, [float]($kx2 + 16), [float]154)',
    '    $v2 = [string]$d.totalPages',
    '    $v2Sz = $g.MeasureString($v2, $fKpiV)',
    '    $g.DrawString($v2, $fKpiV, $bBlack, [float]($kx2 + 16), [float]184)',
    '    $g.DrawString("页", $fKpiUnit, $bMid, [float]($kx2 + 18 + $v2Sz.Width), [float]198)',
    '    $ky2 = 140 + $kh + $kg',
    '    Draw-RoundRect $g $penCard $kx $ky2 $kw $kh 9',
    '    $g.DrawString("色彩页数拆分", $fKpiK, $bMuted, [float]($kx + 16), [float]($ky2 + 14))',
    '    $splitStr = "彩 " + [string]$d.totalColorPages + " 页 · 黑白 " + [string]$d.totalBwPages + " 页"',
    '    $splitRect = New-Object System.Drawing.RectangleF([float]($kx + 14), [float]($ky2 + 48), [float]($kw - 24), [float]48)',
    '    $g.DrawString($splitStr, $fKpiSplit, $bBlack, $splitRect)',
    '    Draw-RoundRect $g $penCard $kx2 $ky2 $kw $kh 9',
    '    $g.DrawString("正文预计用纸", $fKpiK, $bMuted, [float]($kx2 + 16), [float]($ky2 + 14))',
    '    $v4 = [string]$d.totalSheets',
    '    $v4Sz = $g.MeasureString($v4, $fKpiV)',
    '    $g.DrawString($v4, $fKpiV, $bBlack, [float]($kx2 + 16), [float]($ky2 + 44))',
    '    $g.DrawString("张 A4", $fKpiUnit, $bMid, [float]($kx2 + 18 + $v4Sz.Width), [float]($ky2 + 58))',
    '    $y = 382',
    '    $g.DrawLine($penSub, [float]$M, [float]$y, [float]($W - $M), [float]$y)',
    '    if ($d.remark) {',
    '      $remText = [string]$d.remark',
    '      $remLabelW = 114',
    '      $remTextW = [int]($CW - $remLabelW - 28)',
    '      $remSz = $g.MeasureString($remText, $fRemarkB, $remTextW)',
    '      $remTextH = [Math]::Max([int]30, [Math]::Min([int]96, [int][Math]::Ceiling([double]$remSz.Height)))',
    '      $boxY = $y + 12',
    '      $boxH = $remTextH + 22',
    '      Draw-RoundRect $g $penMed $M $boxY $CW $boxH 9',
    '      $g.DrawString("顾客备注：", $fRemarkB, $bBlack, [float]($M + 14), [float]($boxY + 11))',
    '      $remRect = New-Object System.Drawing.RectangleF([float]($M + 14 + $remLabelW), [float]($boxY + 11), [float]$remTextW, [float]$remTextH)',
    '      $g.DrawString($remText, $fRemarkB, $bBlack, $remRect)',
    '      $y = $boxY + $boxH + 8',
    '    } else {',
    '      $g.DrawString("顾客备注：", $fRemarkB, $bMuted, [float]$M, [float]($y + 10))',
    '      $g.DrawString("无", $fRemark, $bMuted, [float]($M + 102), [float]($y + 10))',
    '      $y = $y + 42',
    '      $g.DrawLine($penDash, [float]$M, [float]$y, [float]($W - $M), [float]$y)',
    '    }',
    '  } else {',
    '    # Compact anti-mix continuation bar',
    '    $cCode = "#" + [string]$d.code',
    '    $cSz = $g.MeasureString($cCode, $fContCode)',
    '    $g.DrawString($cCode, $fContCode, $bBlack, [float]$M, [float]134)',
    '    $whoLine = [string]$d.customerName + " · " + $(if ($d.pickupMode -eq "delivery" -and $d.address) { [string]$d.address } else { [string]$d.pickupLabel })',
    '    $whoRect = New-Object System.Drawing.RectangleF([float]($M + $cSz.Width + 12), [float]152, [float]340, [float]34)',
    '    $g.DrawString($whoLine, $fContWho, $bBlack, $whoRect, $sfEllip)',
    '    $contSum = "清单续页 · 整单共 " + [string]$d.totalFiles + " 个文件 / " + [string]$d.totalPages + " 页（彩 " + [string]$d.totalColorPages + " · 黑白 " + [string]$d.totalBwPages + "）"',
    '    $g.DrawString($contSum, $fLegend, $bDark, [float]($W - $M), [float]156, $sfRight)',
    '    $y = 198',
    '    $g.DrawLine($penMed, [float]$M, [float]$y, [float]($W - $M), [float]$y)',
    '  }',
    '  # List Header',
    '  $y += 16',
    '  $listPrefix = if ($p.isFirst) { "打印文件明细" } else { "打印文件明细（续）" }',
    '  $listHeadText = if ($p.startIdx -gt 0) { $listPrefix + " · 第 " + [string]$p.startIdx + "–" + [string]$p.endIdx + " 项 / 共 " + [string]$d.totalFiles + " 项" } else { $listPrefix }',
    '  $g.DrawString($listHeadText, $fListHead, $bBlack, [float]$M, [float]$y)',
    '  $legY = [float]($y + 6)',
    '  $g.FillEllipse($bBlack, [float]($W - $M - 166), $legY, [float]12, [float]12)',
    '  $g.DrawString("彩页", $fLegend, $bMid, [float]($W - $M - 148), [float]($y + 1))',
    '  $g.FillEllipse($bWhite, [float]($W - $M - 82), $legY, [float]12, [float]12)',
    '  $g.DrawEllipse($penDot, [float]($W - $M - 82), $legY, [float]12, [float]12)',
    '  $g.DrawString("黑白页", $fLegend, $bMid, [float]($W - $M - 64), [float]($y + 1))',
    '  $y += 36',
    '  $g.DrawLine($penMed, [float]$M, [float]$y, [float]($W - $M), [float]$y)',
    '  $y += 10',
    '  # Items',
    '  $items = @($p.items)',
    '  foreach ($f in $items) {',
    '    if ($y -gt ($H - 158)) { break }',
    '    # Top row: checkbox + 2-digit index + filename + right-aligned spec',
    '    $g.DrawRectangle($penChk, [float]($M + 2), [float]($y + 7), [float]17, [float]17)',
    '    $g.DrawString([string]$f.indexLabel, $fNum, $bMuted, [float]($M + 28), [float]($y + 3))',
    '    $specStr = [string]$f.spec',
    '    $specSz = $g.MeasureString($specStr, $fSpec)',
    '    $g.DrawString($specStr, $fSpec, $bDark, [float]($W - $M), [float]($y + 3), $sfRight)',
    '    $nameW = [float][Math]::Max([double]180, [double]($CW - 64 - $specSz.Width - 20))',
    '    $itemRect = New-Object System.Drawing.RectangleF([float]($M + 64), [float]($y + 2), $nameW, [float]30)',
    '    $g.DrawString([string]$f.name, $fItem, $bBlack, $itemRect, $sfEllip)',
    '    # Second row: exact color / B&W page ranges + optional printRange',
    '    $subY = [double]($y + 34)',
    '    $curX = [double]($M + 64)',
    '    $maxRight = [double]($W - $M)',
    '    $lineStep = 26',
    '    if ($f.colorBadge) {',
    '      $cb = [string]$f.colorBadge',
    '      $cbSz = $g.MeasureString($cb, $fDetailB)',
    '      $g.FillEllipse($bBlack, [float]$curX, [float]($subY + 6), [float]11, [float]11)',
    '      $avail = $maxRight - ($curX + 18)',
    '      if ($cbSz.Width -le $avail) {',
    '        $g.DrawString($cb, $fDetailB, $bBlack, [float]($curX + 18), [float]$subY)',
    '        $curX = $curX + 18 + $cbSz.Width + 22',
    '      } else {',
    '        $wrapSz = $g.MeasureString($cb, $fDetailB, [int]$avail)',
    '        $rC = New-Object System.Drawing.RectangleF([float]($curX + 18), [float]$subY, [float]$avail, [float]([Math]::Ceiling([double]$wrapSz.Height) + 2))',
    '        $g.DrawString($cb, $fDetailB, $bBlack, $rC)',
    '        $subY += [Math]::Max([int]$lineStep, [int][Math]::Ceiling([double]$wrapSz.Height))',
    '        $curX = [double]($M + 64)',
    '      }',
    '    }',
    '    if ($f.bwBadge) {',
    '      $bb = [string]$f.bwBadge',
    '      $bbSz = $g.MeasureString($bb, $fDetail)',
    '      if (($curX -gt ($M + 70)) -and (($curX + 18 + $bbSz.Width) -gt $maxRight)) {',
    '        $subY += $lineStep',
    '        $curX = [double]($M + 64)',
    '      }',
    '      $g.FillEllipse($bWhite, [float]$curX, [float]($subY + 6), [float]11, [float]11)',
    '      $g.DrawEllipse($penDot, [float]$curX, [float]($subY + 6), [float]11, [float]11)',
    '      $availB = $maxRight - ($curX + 18)',
    '      if ($bbSz.Width -le $availB) {',
    '        $g.DrawString($bb, $fDetail, $bMid, [float]($curX + 18), [float]$subY)',
    '        $curX = $curX + 18 + $bbSz.Width + 18',
    '      } else {',
    '        $wrapB = $g.MeasureString($bb, $fDetail, [int]$availB)',
    '        $rB = New-Object System.Drawing.RectangleF([float]($curX + 18), [float]$subY, [float]$availB, [float]([Math]::Ceiling([double]$wrapB.Height) + 2))',
    '        $g.DrawString($bb, $fDetail, $bMid, $rB)',
    '        $subY += [Math]::Max([int]$lineStep, [int][Math]::Ceiling([double]$wrapB.Height))',
    '        $curX = [double]($M + 64)',
    '      }',
    '    }',
    '    if ($f.rangeBadge) {',
    '      $rb = [string]$f.rangeBadge',
    '      $rbSz = $g.MeasureString($rb, $fDetail)',
    '      if (($curX -gt ($M + 70)) -and (($curX + 16 + $rbSz.Width) -gt $maxRight)) {',
    '        $subY += $lineStep',
    '        $curX = [double]($M + 64)',
    '      } elseif ($curX -gt ($M + 70)) {',
    '        $g.DrawLine($penSep, [float]$curX, [float]($subY + 4), [float]$curX, [float]($subY + 21))',
    '        $curX += 14',
    '      }',
    '      $g.DrawString($rb, $fDetail, $bMuted, [float]$curX, [float]$subY)',
    '    }',
    '    $y = [int]($subY + 34)',
    '    $g.DrawLine($penRow, [float]$M, [float]($y - 7), [float]($W - $M), [float]($y - 7))',
    '    $y += 5',
    '  }',
    '  # Footer',
    '  $footY = $H - 122',
    '  $g.DrawLine($penMed, [float]$M, [float]$footY, [float]($W - $M), [float]$footY)',
    '  $footRightStr = [string]$p.footerRight',
    '  $frSz = $g.MeasureString($footRightStr, $fFootB)',
    '  $g.DrawString($footRightStr, $fFootB, $bBlack, [float]($W - $M), [float]($footY + 18), $sfRight)',
    '  $flRect = New-Object System.Drawing.RectangleF([float]$M, [float]($footY + 18), [float]($CW - $frSz.Width - 24), [float]56)',
    '  $g.DrawString([string]$p.footerLeft, $fFoot, $bDark, $flRect)',
    '  $outFile = [System.IO.Path]::Combine($OutDir, "cover-" + [string]$p.pageNo + ".jpg")',
    '  $bmp.Save($outFile, $codec, $ep)',
    '  $g.Dispose(); $bmp.Dispose()',
    '}'
  ].join('\r\n');
  fs.writeFileSync(scriptPath, '\uFEFF' + ps, 'utf8');
  return new Promise((resolve, reject) => {
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, dataPath, dir],
      { timeout: 45000, windowsHide: true },
      err => {
        if (err) return reject(Error('生成中文封面页失败：' + (err.message || err)));
        try {
          const pages = Array.isArray(model.pages) && model.pages.length ? model.pages : [{ pageNo: 1 }];
          const buffers = pages.map(p => fs.readFileSync(path.join(dir, `cover-${p.pageNo}.jpg`)));
          resolve(buffers);
        } catch (e) {
          reject(e);
        }
      });
  });
}

// Backward-compatible single-page wrapper.
async function renderWindowsCoverJpeg(model, dir, run = execFile) {
  const jpegs = await renderWindowsCoverJpegs(model, dir, run);
  return jpegs[0];
}

// Generate Plan B anti-mix cover sheet returning { bytes, pageCount, pages, pageBuffers, model }.
async function createCoverSheet(
  job,
  dir,
  {
    platform = process.platform,
    coverDuplex = true,
    renderJpegs = renderWindowsCoverJpegs,
    renderJpeg = null,
    log = console.log
  } = {}
) {
  const model = buildCoverModel(job, { coverDuplex });
  if (platform === 'win32') {
    try {
      let jpegs;
      if (typeof renderJpeg === 'function') {
        const res = await renderJpeg(model, dir);
        jpegs = Array.isArray(res) ? res : [res];
      } else {
        jpegs = await renderJpegs(model, dir);
      }
      if (Array.isArray(jpegs) && jpegs.length) {
        const bytes = jpegsToA4Pdf(jpegs);
        const pageBuffers = jpegs.map(buf => jpegsToA4Pdf([buf]));
        return { bytes, pageCount: jpegs.length, pages: model.pages, pageBuffers, model };
      }
    } catch (e) {
      log(`[${stamp()}] #${model.code} 中文封面页渲染降级：${e.message}`);
    }
  }
  const bytes = buildFallbackCoverPagesPdf(model, model.pages);
  const pageBuffers = model.pages.map(p => buildFallbackCoverPagesPdf(model, [p]));
  return { bytes, pageCount: model.pages.length, pages: model.pages, pageBuffers, model };
}

// Backward-compatible Buffer-returning wrapper.
async function createCoverSheetPdf(job, dir, opts = {}) {
  const result = await createCoverSheet(job, dir, opts);
  return result.bytes;
}

// 单面页码严格校验（与下单时 Quote.parsePrintRange 同口径）：只认「a」或「a-b」且 a ≤ b、逗号分隔、都在文件总页数内；
// 不合规返回 null，由 plan 拒印该文件——宁可拒印也不能按错误的正反面打出来。
function strictSinglePages(text, total) {
  const parts = String(text || '').split(',');
  const pages = new Set();
  for (const part of parts) {
    const m = part.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) return null;
    const a = Number(m[1]), b = Number(m[2] || m[1]);
    if (a < 1 || a > b || b > total) return null;
    for (let p = a; p <= b; p++) pages.add(p);
  }
  return pages.size ? pages : null;
}

// One SumatraPDF run per entry. Odd-page duplex copies are split into separate runs so copy 2 never
// starts on the back of copy 1's last sheet.
// 部分单面（singleSidedPages）：把实际待印的连续同模式页合并成多段——单面段 simplex，双面段沿用翻转方式；
// 段内只要有彩色页就走 color 通道。多段且多份时按份交替（先打完第 1 份的每一段，再打第 2 份），避免各份封面堆在一起。
function plan(f) {
  const copies = f.copies;
  if (!Number.isSafeInteger(copies) || copies < 1 || copies > 999) throw Error('份数无效');
  if (f.printRange && !RANGE.test(f.printRange)) throw Error('页码范围无效');
  const rawSingle = f.doubleSided ? String(f.singleSidedPages || '').trim() : '';
  if (rawSingle && !strictSinglePages(rawSingle, Math.max(0, Math.floor(Number(f.pages) || 0)))) throw Error('单面页码无效');
  const duplex = f.landscape ? 'duplexshort' : 'duplexlong';
  const base = [f.printRange, 'fit', 'paper=A4', f.color || f.colorPages ? 'color' : 'monochrome', f.doubleSided ? duplex : 'simplex'].filter(Boolean);
  const split = f.doubleSided && (f.printPages || f.pages) % 2 === 1 && copies > 1;
  if (!rawSingle) return split ? Array.from({ length: copies }, () => [...base, '1x'].join(',')) : [[...base, copies + 'x'].join(',')];

  const layout = sheetLayout(f);
  const total = Math.max(0, Math.floor(Number(f.pages) || 0));
  const colorSet = new Set(String(f.colorPages || '').trim() ? expandPageRange(String(f.colorPages).trim(), total || layout.nums.length) : []);
  const singleSet = new Set(layout.singleNums);
  const runs = [];
  for (const p of layout.nums) {
    const last = runs[runs.length - 1];
    if (last && last.single === singleSet.has(p)) {
      last.nums.push(p);
      last.color = last.color || f.color || colorSet.has(p);
    } else runs.push({ nums: [p], single: singleSet.has(p), color: !!(f.color || colorSet.has(p)) });
  }
  const settings = (run, count) => [compressPageList(run.nums, ','), 'fit', 'paper=A4', run.color ? 'color' : 'monochrome', run.single ? 'simplex' : duplex, count].join(',');
  // 只有一段时沿用原规则：奇数页的双面段多份要逐份拆开，免得第 2 份拼到第 1 份最后一张的背面。
  const copyByCopy = runs.length > 1 || (!runs[0].single && runs[0].nums.length % 2 === 1);
  if (!copyByCopy) return [settings(runs[0], copies + 'x')];
  return Array.from({ length: copies }, () => runs.map(run => settings(run, '1x'))).flat();
}

function sumatra(config, file, settings, run = execFile) {
  return new Promise((resolve, reject) => run(config.sumatra, ['-print-to', config.printer, '-print-settings', settings, '-silent', file],
    { timeout: 180000, windowsHide: true }, error => error ? reject(Error('SumatraPDF 打印失败：' + (error.killed ? '超时' : error.message).slice(0, 120))) : resolve()));
}

// ===== 打印机异常检测 =====
// Windows 自带接口能报出的错误 → 统一代码与中文说法；驱动什么都不报时，由「长时间没出纸」兜底。
const ALERT_CODES = ['paperjam', 'paperout', 'notoner', 'dooropen', 'offline', 'userintervention', 'service', 'binfull', 'paused', 'error', 'stalled'];
const ALERT_LABELS = {
  paperjam: '卡纸',
  paperout: '缺纸',
  notoner: '缺墨 / 墨尽',
  dooropen: '盖子没关好',
  offline: '脱机（没开机或没连上）',
  userintervention: '需要人工处理',
  service: '需要维修',
  binfull: '出纸盒满了',
  paused: '被暂停了',
  error: '报错',
  stalled: '长时间没出纸（可能卡纸 / 缺纸 / 缺墨）'
};
// 多个信号同时出现时取最具体的一个，泛泛的「报错」排最后。
const ALERT_PRIORITY = ['paperjam', 'paperout', 'notoner', 'dooropen', 'offline', 'userintervention', 'service', 'binfull', 'paused', 'error'];
// 驱动唤醒、预热或队列交接时常短暂闪过的笼统状态：持续更久且期间没出纸才报警，避免误报。
const SOFT_ALERT_CODES = new Set(['error', 'offline', 'paused', 'userintervention']);
const WARNING_LABELS = { lowpaper: '纸快用完了', lowtoner: '墨量不足' };
// Win32_Printer.DetectedErrorState：3 纸少 / 4 缺纸 / 5 墨少 / 6 墨尽 / 7 盖开 / 8 卡纸 / 9 脱机 / 10 需维修 / 11 出纸盒满
const DETECTED_ERROR_CODES = { 3: ['warn', 'lowpaper'], 4: ['alert', 'paperout'], 5: ['warn', 'lowtoner'], 6: ['alert', 'notoner'], 7: ['alert', 'dooropen'], 8: ['alert', 'paperjam'], 9: ['alert', 'offline'], 10: ['alert', 'service'], 11: ['alert', 'binfull'] };
// Win32_Printer.PrinterState 位标志（PRINTER_STATUS_*）
const PRINTER_STATE_BITS = [
  [0x1, 'alert', 'paused'], [0x2, 'alert', 'error'], [0x8, 'alert', 'paperjam'], [0x10, 'alert', 'paperout'],
  [0x40, 'alert', 'paperout'], [0x80, 'alert', 'offline'], [0x800, 'alert', 'binfull'], [0x1000, 'alert', 'offline'],
  [0x20000, 'warn', 'lowtoner'], [0x40000, 'alert', 'notoner'], [0x100000, 'alert', 'userintervention'], [0x400000, 'alert', 'dooropen']
];
// Get-PrintJob 的 JobStatus 文本（去掉空格、逗号后按子串匹配）
const JOB_STATUS_TOKENS = [
  ['jam', 'paperjam'], ['paperout', 'paperout'], ['outofpaper', 'paperout'], ['paperproblem', 'paperout'],
  ['notoner', 'notoner'], ['tonerout', 'notoner'], ['tonerempty', 'notoner'], ['inkout', 'notoner'], ['noink', 'notoner'],
  ['offline', 'offline'], ['dooropen', 'dooropen'], ['userintervention', 'userintervention'], ['blocked', 'userintervention'],
  ['outputbinfull', 'binfull'], ['binfull', 'binfull'], ['paused', 'paused'], ['error', 'error']
];
const JOB_STATUS_WARNINGS = [['lowpaper', 'lowpaper'], ['tonerlow', 'lowtoner'], ['lowtoner', 'lowtoner']];

// 一次 PowerShell 同时取「队列里的任务（含已打页数）」与「打印机错误状态」。
// 打印机名只经环境变量 $env:MILO_PRINTER 传入，绝不拼进命令，杜绝命令注入；输出单行 JSON。
const PRINTER_STATE_PS = [
  '$ErrorActionPreference = "Stop"',
  '$name = $env:MILO_PRINTER',
  '$jobs = @(Get-PrintJob -PrinterName $name)',
  '$printer = $null; $jobList = @()',
  'try { $printer = Get-CimInstance Win32_Printer | Where-Object { $_.Name -eq $name } } catch {}',
  'try { $jobList = @($jobs | ForEach-Object { @{ id = [int]$_.Id; status = [string]$_.JobStatus; printed = [int]$_.PagesPrinted; total = [int]$_.TotalPages } }) } catch {}',
  '$state = 0; $detected = 0; $offline = $false',
  'try { if ($printer) { $state = [int]$printer.PrinterState; $detected = [int]$printer.DetectedErrorState; $offline = [bool]$printer.WorkOffline } } catch {}',
  '[pscustomobject]@{ count = $jobs.Count; printerState = $state; detectedError = $detected; workOffline = $offline; jobs = $jobList } | ConvertTo-Json -Compress'
].join('; ');

// 解析探针输出。只回一个数字的老输出按「队列任务数」解析（没有逐任务信息）。
function parsePrinterState(stdout) {
  const text = String(stdout || '').trim();
  if (/^\d+$/.test(text)) return { count: Number(text), printerState: null, detectedError: null, workOffline: false, jobs: [] };
  let raw;
  try { raw = JSON.parse(text); } catch (_) { return null; }
  if (!raw || typeof raw !== 'object') return null;
  const list = Array.isArray(raw.jobs) ? raw.jobs : (raw.jobs && typeof raw.jobs === 'object' ? [raw.jobs] : []);
  const jobs = list.map(j => ({
    id: Number(j && j.id) || 0,
    status: String((j && j.status) || ''),
    printed: Math.max(0, Number(j && j.printed) || 0),
    total: Math.max(0, Number(j && j.total) || 0)
  }));
  const count = Number(raw.count);
  return {
    count: Number.isFinite(count) ? Math.max(0, Math.floor(count)) : jobs.length,
    printerState: Number.isFinite(Number(raw.printerState)) ? Number(raw.printerState) : null,
    detectedError: Number.isFinite(Number(raw.detectedError)) ? Number(raw.detectedError) : null,
    workOffline: raw.workOffline === true,
    jobs
  };
}

// 把打印机状态归成「异常代码 + 耗材预警」；没有异常时 alert 为 null。
function classifyPrinterState(st) {
  const found = new Set(), warns = new Set();
  const detected = DETECTED_ERROR_CODES[st && st.detectedError];
  if (detected) (detected[0] === 'alert' ? found : warns).add(detected[1]);
  const state = Number(st && st.printerState);
  if (Number.isFinite(state)) {
    for (const [bit, kind, code] of PRINTER_STATE_BITS) {
      if (state & bit) (kind === 'alert' ? found : warns).add(code);
    }
  }
  if (st && st.workOffline === true) found.add('offline');
  for (const job of (st && st.jobs) || []) {
    const s = String(job.status || '').toLowerCase().replace(/[^a-z]/g, '');
    for (const [token, code] of JOB_STATUS_TOKENS) if (s.includes(token)) found.add(code);
    for (const [token, code] of JOB_STATUS_WARNINGS) if (s.includes(token)) warns.add(code);
  }
  return { alert: ALERT_PRIORITY.find(code => found.has(code)) || null, warnings: [...warns] };
}

function buildAlert(code, fileMeta = {}, at = new Date()) {
  const safe = ALERT_CODES.includes(code) ? code : 'stalled';
  const fileName = String((fileMeta && fileMeta.name) || '').trim().slice(0, 120);
  return {
    code: safe,
    label: ALERT_LABELS[safe],
    message: `打印机${ALERT_LABELS[safe]}，已暂停在「${fileName || '当前文件'}」，处理后自动继续`.slice(0, 120),
    fileIndex: Number.isSafeInteger(fileMeta && fileMeta.index) ? fileMeta.index : -1,
    fileName,
    at: at.toISOString()
  };
}

// 等不到打印机恢复时抛出：调用方据此把本次打印记为失败，不再发后面的文件和封面页。
function alertError(alert, fileName) {
  const name = String(fileName || (alert && alert.fileName) || '当前文件').trim().slice(0, 120);
  const err = Error(`打印机${(alert && alert.label) || '异常'}，「${name}」没打完，已暂停，请处理后重新打印`);
  if (alert) err.alert = alert;
  return err;
}

// 记住每台打印机的出纸习性：见过一次 PagesPrinted > 0 才信它能报「已打页数」；
// maxGapMs 是观察到「正常出一页」最长用了多久（只学 3 分钟以内的，卡纸排除在外），卡住判定随之放宽。
const PRINTER_TELEMETRY = new WeakMap();
const MAX_LEARNED_GAP_MS = 3 * 60 * 1000;

// Wait until Windows Print Spooler finishes draining active jobs for this printer so files print sequentially.
// 期间盯着打印机状态：发现缺纸 / 卡纸 / 缺墨 / 脱机，或长时间没出纸，立刻通过 opts.onAlert 把异常报出去
//（调用方据此停手，不再发后面的文件和封面页），然后继续等打印机自己恢复；超过等待上限仍未恢复才返回
// timedOut + alert。查询本身连续失败时降级继续（与旧行为一致）。不抛错也不会永远等下去；
// 非 win32 直接返回，除非通过 opts 覆盖平台。
async function waitPrinterIdle(config, fileMeta = {}, log = console.log, run = execFile, opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') return { waitedMs: 0, skipped: true };
  const printerName = String((config && config.printer) || '').trim();
  if (!printerName) return { waitedMs: 0, skipped: true };

  const sheets = Math.max(1, Number(fileMeta && fileMeta.sheets) || estimateSheets(fileMeta || {}) || 1);
  const maxWaitMs = Number.isFinite(opts.maxWaitMs)
    ? opts.maxWaitMs
    : Math.min(15 * 60 * 1000, Math.max(120000, sheets * 20000));
  const settleMs = Number.isFinite(opts.settleMs) ? opts.settleMs : 800;
  const pollMs = Number.isFinite(opts.pollMs) ? opts.pollMs : 3000;
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : (ms => new Promise(r => setTimeout(r, ms)));
  const stallMs = Number.isFinite(opts.stallMs)
    ? opts.stallMs
    : Math.max(10, Number(config && config.stallSeconds) || 180) * 1000;
  // 异常确认防抖：明确故障（卡纸/缺纸/缺墨/盖开等）持续 15 秒才报；笼统状态（报错/脱机/暂停等）持续 30 秒且没出纸才报。
  const alertConfirmMs = Number.isFinite(opts.alertConfirmMs) ? Math.max(0, opts.alertConfirmMs) : 15000;
  const softAlertConfirmMs = Number.isFinite(opts.softAlertConfirmMs)
    ? Math.max(0, opts.softAlertConfirmMs)
    : (Number.isFinite(opts.alertConfirmMs) ? alertConfirmMs : 30000);
  const alertWaitMs = Number.isFinite(opts.alertWaitMs)
    ? opts.alertWaitMs
    : Math.min(120, Math.max(1, Number(config && config.alertWaitMinutes) || 30)) * 60 * 1000;
  const onAlert = typeof opts.onAlert === 'function' ? opts.onAlert : null;
  // 等出纸期间每分钟调一次 opts.onHeartbeat(当前异常或 null)：调用方据此给云端报平安，
  // 管理页才分得清「打印机暂停中」和「打印电脑已断开」。
  const onHeartbeat = typeof opts.onHeartbeat === 'function' ? opts.onHeartbeat : null;
  const heartbeatMs = Number.isFinite(opts.heartbeatMs) ? opts.heartbeatMs : 60000;
  const say = line => { try { log(line); } catch (_) {} };
  const who = fileMeta && fileMeta.name ? `「${fileMeta.name}」` : '';
  const alertMeta = { name: (fileMeta && fileMeta.name) || '', index: Number.isSafeInteger(fileMeta && fileMeta.index) ? fileMeta.index : -1 };
  if (config && typeof config === 'object' && !PRINTER_TELEMETRY.has(config)) PRINTER_TELEMETRY.set(config, { printedWorks: false, maxGapMs: 0 });
  const tele = (config && PRINTER_TELEMETRY.get(config)) || { printedWorks: false, maxGapMs: 0 };

  const now = typeof opts.now === 'function' ? opts.now : () => Date.now(); // 测试可注入时钟
  const start = now();
  if (settleMs > 0) await sleep(settleMs);

  const queryState = () => new Promise((resolve, reject) => {
    run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PRINTER_STATE_PS],
      { timeout: 15000, windowsHide: true, env: { ...process.env, MILO_PRINTER: printerName } },
      (err, stdout) => {
        if (err) return reject(err);
        const st = parsePrinterState(stdout);
        if (!st) return reject(Error('无法解析打印队列状态'));
        resolve(st);
      }
    );
  });

  let consecutiveErrors = 0;
  let lastPages = null;        // 上一轮已打页数合计；null = 还没取到过
  let progressAt = start;      // 上一次已打页数变化的时刻
  let stallBase = start;       // 读不到已打页数时，「卡住」判定的起算点（恢复后重置）
  let clearStreak = 0;         // 异常状态已连续消失几轮
  let pendingAnyAt = null;     // 任意异常信号连续出现的起始时刻
  let pendingAnyCount = 0;
  let pendingHardAt = null;    // 明确故障（非笼统状态）连续出现的起始时刻
  let pendingHardCount = 0;
  let warned = '';
  let alert = null;            // 当前这次异常（已报出）；恢复后清空
  let alertAt = 0;
  let alertPages = null;
  let nextNoteAt = 0;
  let nextBeatAt = start + heartbeatMs;
  const raise = async code => {
    alert = buildAlert(code, alertMeta);
    alertAt = now();
    alertPages = lastPages;
    nextNoteAt = alertAt + 120000;
    say(`[${stamp()}] ⚠ 打印机异常：${alert.label} — 已暂停${who}，处理好后会自动继续（最多等 ${Math.round(alertWaitMs / 60000)} 分钟）`);
    if (onAlert) { try { await onAlert(alert); } catch (_) {} }
  };
  const recover = async () => {
    say(`[${stamp()}] ✓ 打印机状态已恢复，${who}继续出纸`);
    alert = null;
    alertAt = 0;
    clearStreak = 0;
    stallBase = now();
    if (onAlert) { try { await onAlert(null); } catch (_) {} }
  };
  for (;;) {
    let st = null;
    try {
      st = await queryState();
      consecutiveErrors = 0;
    } catch (e) {
      consecutiveErrors++;
      if (consecutiveErrors >= 2) {
        if (alert) {
          say(`[${stamp()}] 打印机异常（${alert.label}）期间连续查询队列失败，停止继续打印：${(e && e.message) || e}`);
          return { waitedMs: now() - start, degraded: true, alert };
        }
        say(`[${stamp()}] 查询打印队列状态失败（已降级继续）：${(e && e.message) || e}`);
        return { waitedMs: now() - start, degraded: true };
      }
    }
    if (st) {
      if (st.count <= 0 && !st.jobs.length) {
        const recovered = alert ? alert.code : '';
        if (alert) {
          say(`[${stamp()}] ✓ 打印机已恢复出纸，${who}已完成，继续后续任务`);
          alert = null;
          if (onAlert) { try { await onAlert(null); } catch (_) {} }
        }
        return { waitedMs: now() - start, timedOut: false, ...(recovered ? { recovered } : {}) };
      }
      const pages = st.jobs.reduce((sum, j) => sum + j.printed, 0);
      if (st.jobs.some(j => j.printed > 0)) tele.printedWorks = true;
      const tracked = tele.printedWorks; // 这台打印机能不能报出已打页数
      const pagesAdvanced = tracked && lastPages !== null && pages > lastPages;
      if (tracked && (lastPages === null || pages !== lastPages)) {
        const gap = now() - progressAt;
        if (lastPages !== null && gap <= MAX_LEARNED_GAP_MS && gap > tele.maxGapMs) tele.maxGapMs = gap;
        progressAt = now();
      }
      const cls = classifyPrinterState(st);
      const warnKey = cls.warnings.join(',');
      if (warnKey && warnKey !== warned) {
        warned = warnKey;
        say(`[${stamp()}] 提示：${cls.warnings.map(w => WARNING_LABELS[w] || w).join('、')}，请提前准备`);
      }
      if (alert) {
        pendingAnyAt = null;
        pendingAnyCount = 0;
        pendingHardAt = null;
        pendingHardCount = 0;
        // 异常期间只判断「是否恢复」「具体原因是否变了」，不叠加新的卡住判定，免得刚恢复就误报。
        const pagesMoved = tracked && alertPages !== null && pages !== alertPages;
        if (pagesMoved && SOFT_ALERT_CODES.has(alert.code)) {
          await recover();
        } else if (cls.alert && alert.code !== cls.alert) {
          if (!SOFT_ALERT_CODES.has(cls.alert) || alert.code === 'stalled') await raise(cls.alert);
          else clearStreak = 0;
        } else if (!cls.alert) {
          clearStreak++;
          if (pagesMoved || (alert.code !== 'stalled' && clearStreak >= 3)) await recover();
        } else {
          clearStreak = 0;
        }
      } else {
        let code = null;
        if (cls.alert) {
          const isSoft = SOFT_ALERT_CODES.has(cls.alert);
          if (pagesAdvanced) {
            // 正在正常出纸：笼统的「报错 / 脱机 / 暂停」直接忽略；明确故障从本轮重新开始计时。
            pendingAnyAt = isSoft ? null : now();
            pendingAnyCount = isSoft ? 0 : 1;
            pendingHardAt = isSoft ? null : now();
            pendingHardCount = isSoft ? 0 : 1;
          } else {
            if (pendingAnyAt === null) { pendingAnyAt = now(); pendingAnyCount = 1; } else { pendingAnyCount++; }
            if (isSoft) {
              pendingHardAt = null;
              pendingHardCount = 0;
            } else if (pendingHardAt === null) {
              pendingHardAt = now();
              pendingHardCount = 1;
            } else {
              pendingHardCount++;
            }
          }
          const hardMin = alertConfirmMs > 0 ? 2 : 1;
          const softMin = softAlertConfirmMs > 0 ? 2 : 1;
          const hardReady = !isSoft && pendingHardAt !== null && pendingHardCount >= hardMin && now() - pendingHardAt >= alertConfirmMs;
          const anyReady = pendingAnyAt !== null && pendingAnyCount >= softMin && now() - pendingAnyAt >= softAlertConfirmMs;
          if (hardReady || anyReady) code = cls.alert;
        } else {
          pendingAnyAt = null;
          pendingAnyCount = 0;
          pendingHardAt = null;
          pendingHardCount = 0;
        }
        if (!code) {
          // 兜底：能读到已打页数时看「多久没出新页」（默认 3 分钟，且比这台打印机平时最慢的一页再宽一倍）；
          // 读不到时只能按预计出纸时间判断。
          const stallThreshold = Math.min(10 * 60 * 1000, Math.max(stallMs, tele.maxGapMs * 2 + 15000));
          const stalled = tracked ? now() - progressAt >= stallThreshold : now() - stallBase >= maxWaitMs + stallMs;
          if (stalled) code = 'stalled';
        }
        if (code) {
          pendingAnyAt = null;
          pendingAnyCount = 0;
          pendingHardAt = null;
          pendingHardCount = 0;
          await raise(code);
        }
      }
      lastPages = tracked ? pages : lastPages;
    }
    if (alert) {
      const waited = now() - alertAt;
      if (waited >= alertWaitMs) {
        say(`[${stamp()}] 等待打印机恢复超时（${Math.round(alertWaitMs / 60000)} 分钟），停止本次打印，请在处理好后重新打印`);
        tele.maxGapMs = 0; // 这次是真卡住了：忘掉「慢页」的宽容，下次恢复默认判定
        return { waitedMs: now() - start, timedOut: true, alert };
      }
      if (now() >= nextNoteAt) {
        say(`[${stamp()}] 仍在等待打印机恢复（${alert.label} · 已等 ${Math.round(waited / 60000)} 分钟）`);
        nextNoteAt = now() + 120000;
      }
    }
    if (onHeartbeat && now() >= nextBeatAt) {
      nextBeatAt = now() + heartbeatMs;
      try { await onHeartbeat(alert); } catch (_) {}
    }
    if (pollMs > 0) await sleep(pollMs);
  }
}

function createInitialProgress(job, shouldPrintCover) {
  const rawFiles = Array.isArray(job && job.files) ? job.files : [];
  return {
    phase: 'downloading',
    totalFiles: rawFiles.length,
    completedFiles: 0,
    currentIndex: -1,
    currentFileId: '',
    currentFileName: '',
      coverStatus: shouldPrintCover ? 'pending' : 'skipped',
      // 打印机异常（缺纸 / 卡纸 / 缺墨 / 脱机 / 长时间没出纸）；恢复后清空。
      alert: null,
      files: rawFiles.map((f, index) => ({
        index,
        id: String((f && (f.id || f.uploadId)) || `f_${index + 1}`),
        name: String((f && f.name) || '打印文件.pdf').slice(0, 120),
        status: 'queued'
      })),
      updatedAt: new Date().toISOString()
    };
  }

function snapshotProgress(progress) {
  return {
    phase: progress.phase,
    totalFiles: progress.totalFiles,
    completedFiles: progress.completedFiles,
    currentIndex: progress.currentIndex,
    currentFileId: progress.currentFileId,
    currentFileName: progress.currentFileName,
    coverStatus: progress.coverStatus,
    ...(progress.alert ? { alert: progress.alert } : {}),
    files: progress.files.map(f => (f.finishedAt ? { ...f } : { index: f.index, id: f.id, name: f.name, status: f.status })),
    updatedAt: new Date().toISOString()
  };
}

async function printCoverSheet(job, config, dir, { createCover, print, waitIdle, log, coverDuplex, onAlert = null, onHeartbeat = null }) {
  const coverRes = await createCover(job, dir, { log, coverDuplex });
  const coverBytes = Buffer.isBuffer(coverRes) ? coverRes : coverRes.bytes;
  const coverPageCount = Buffer.isBuffer(coverRes)
    ? countPdfPages(coverBytes)
    : (Number(coverRes.pageCount) || (Array.isArray(coverRes.pageBuffers) ? coverRes.pageBuffers.length : countPdfPages(coverBytes)));
  const coverPageBuffers = !Buffer.isBuffer(coverRes) && Array.isArray(coverRes.pageBuffers) ? coverRes.pageBuffers : null;
  // 封面页出纸期间同样盯着打印机：等不到恢复就抛出，封面不会记成「已打印」。
  const waitCover = async (label, sheets) => {
    const waited = await waitIdle(config, { name: '防混纸封面页', index: -1, sheets }, log, undefined, { onAlert, onHeartbeat });
    if (waited && waited.alert) throw alertError(waited.alert, label);
  };

  if (coverPageCount <= 1) {
    const coverFile = path.join(dir, 'cover-' + crypto.randomUUID() + '.pdf');
    fs.writeFileSync(coverFile, coverBytes);
    log(`[${stamp()}] #${job.code} 打印防混纸封面页（1 页单面 · ${job.customerName || '同学'}${job.address ? ' · ' + job.address : ''}）`);
    await print(config, coverFile, COVER_SETTINGS);
    await waitCover('防混纸封面页', 1);
  } else if (coverDuplex) {
    const coverFile = path.join(dir, 'cover-' + crypto.randomUUID() + '.pdf');
    fs.writeFileSync(coverFile, coverBytes);
    log(`[${stamp()}] #${job.code} 打印防混纸封面页（共 ${coverPageCount} 页 · 双面省纸 · ${job.customerName || '同学'}${job.address ? ' · ' + job.address : ''}）`);
    await print(config, coverFile, COVER_DUPLEX_SETTINGS);
    await waitCover('防混纸封面页', Math.ceil(coverPageCount / 2));
  } else if (coverPageBuffers && coverPageBuffers.length === coverPageCount) {
    for (let idx = coverPageCount - 1; idx >= 0; idx--) {
      const pageNo = idx + 1;
      const pageFile = path.join(dir, `cover-p${pageNo}-${crypto.randomUUID()}.pdf`);
      fs.writeFileSync(pageFile, coverPageBuffers[idx]);
      log(`[${stamp()}] #${job.code} 打印防混纸封面页第 ${pageNo}/${coverPageCount} 页（单面逆序，首页最后出纸盖最上）`);
      await print(config, pageFile, COVER_SETTINGS);
      await waitCover(`防混纸封面页第 ${pageNo} 页`, 1);
    }
  } else {
    const coverFile = path.join(dir, 'cover-' + crypto.randomUUID() + '.pdf');
    fs.writeFileSync(coverFile, coverBytes);
    for (let pageNo = coverPageCount; pageNo >= 1; pageNo--) {
      log(`[${stamp()}] #${job.code} 打印防混纸封面页第 ${pageNo}/${coverPageCount} 页（单面逆序）`);
      await print(config, coverFile, `${pageNo},${COVER_SETTINGS}`);
      await waitCover(`防混纸封面页第 ${pageNo} 页`, 1);
    }
  }
  return coverPageCount;
}

function client(config, fetchImpl = fetch) {
  return async (url, body) => {
    const res = await fetchImpl(config.server + url, { method: body ? 'POST' : (url.includes('/files/') ? 'GET' : 'POST'),
      headers: { Authorization: 'Bearer ' + config.token, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60000) });
    if (!res.ok) { let m = 'HTTP ' + res.status; try { m = (await res.json()).message || m; } catch (_) {} throw Object.assign(Error(m), { status: res.status }); }
    return url.includes('/files/') ? readLimited(res) : res.json();
  };
}

function cloudClient(config, fetchImpl = fetch) {
  return async (action, payload = {}) => {
    const res = await fetchImpl(config.server, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.token },
      body: JSON.stringify({ action, printerToken: config.token, payload }),
      signal: AbortSignal.timeout(60000)
    });
    if (!res.ok) { let m = 'HTTP ' + res.status; try { m = (await res.json()).message || m; } catch (_) {} throw Object.assign(Error(m), { status: res.status }); }
    const data = await res.json();
    if (!data || data.code !== 0) {
      const status = data && data.error === 'FORBIDDEN' ? 401 : 400;
      throw Object.assign(Error((data && data.message) || '云函数调用失败'), { status });
    }
    return data;
  };
}

async function downloadFile(url, fetchImpl = fetch, allowLocal = false) {
  validateDownloadUrl(url, allowLocal);
  const res = await fetchImpl(url, { method: 'GET', signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw Error('文件下载失败 HTTP ' + res.status);
  return readLimited(res);
}

async function runJob(
  job,
  config,
  {
    api,
    print = sumatra,
    log = console.log,
    createCover = createCoverSheet,
    waitIdle = waitPrinterIdle,
    onProgress = null
  } = {}
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-print-'));
  const shouldPrintCover = typeof job.includeCoverSheet === 'boolean' ? job.includeCoverSheet : config.coverSheet !== false;
  const coverDuplex = config.coverDuplex !== false;
  const rawFiles = Array.isArray(job && job.files) ? job.files : [];
  const totalFiles = rawFiles.length;
  const progress = createInitialProgress(job, shouldPrintCover);
  let lastMsg = '';
  const emit = async msg => {
    if (msg) lastMsg = msg;
    const snap = snapshotProgress(progress);
    if (typeof onProgress === 'function') {
      try { await onProgress(snap, msg); } catch (_) {}
    }
    return snap;
  };
  // 打印机异常上报：收到 null 表示已恢复。
  const onAlert = alert => {
    progress.alert = alert || null;
    return emit(alert ? alert.message : '打印机已恢复，继续打印');
  };
  // 等出纸期间每分钟报一次平安：云端订单的「最后更新时间」不中断，分得清「暂停中」和「打印电脑已断开」。
  const onHeartbeat = alert => emit(alert ? `仍在等待打印机恢复（${alert.label}）` : lastMsg);
  let done = 0;
  let activeIdx = -1;
  try {
    await emit(totalFiles ? `打印电脑已领取，正在准备第 1/${totalFiles} 个文件` : '正在准备打印任务');
    // 先下载并校验全部客户 PDF，确认全部有效后再逐份输出正文，最后按需打印防混纸封面页。
    const prepared = [];
    for (let i = 0; i < rawFiles.length; i++) {
      activeIdx = i;
      const f = rawFiles[i];
      if (!f.available) throw Error(`「${f.name}」文件已过期清理`);
      const runs = plan(f);
      const bytes = await api(`/api/printer/jobs/${job.id}/files/${f.uploadId}`);
      if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw Error(`「${f.name}」不是有效 PDF`);
      const file = path.join(dir, crypto.randomUUID() + '.pdf');
      fs.writeFileSync(file, bytes);
      prepared.push({ f, file, runs, sheets: estimateSheets(f) });
    }
    for (let i = 0; i < prepared.length; i++) {
      activeIdx = i;
      const { f, file, runs, sheets } = prepared[i];
      progress.phase = 'printing';
      progress.currentIndex = i;
      progress.currentFileId = progress.files[i].id;
      progress.currentFileName = progress.files[i].name;
      progress.completedFiles = i;
      progress.files[i].status = 'printing';
      await emit(`正在打印第 ${i + 1}/${totalFiles} 个文件：${f.name}`);

      for (const settings of runs) {
        log(`[${stamp()}] #${job.code} 打印第 ${i + 1}/${totalFiles} 个文件「${f.name}」${settings}`);
        await print(config, file, settings);
        // 等不出纸时 waitIdle 会带着 alert 返回：立刻停手，不再发后面的文件，也不发封面页。
        const waited = await waitIdle(config, { ...f, sheets, index: i }, log, undefined, { onAlert, onHeartbeat });
        if (waited && waited.alert) throw alertError(waited.alert);
      }
      done++;
      progress.files[i].status = 'done';
      progress.files[i].finishedAt = new Date().toISOString();
      progress.completedFiles = i + 1;
      log(`[${stamp()}] #${job.code} ✓ 已打印 ${i + 1}/${totalFiles} 个文件「${f.name}」`);
      await emit(`已打印 ${i + 1}/${totalFiles} 个文件：${f.name}`);
    }
    activeIdx = -1;
    let coverPageCount = 0;
    if (shouldPrintCover && (prepared.length || job.reprint || job.includeCoverSheet === true)) {
      progress.phase = 'cover';
      progress.currentIndex = -1;
      progress.currentFileId = '';
      progress.currentFileName = '';
      progress.coverStatus = 'printing';
      await emit(prepared.length ? '正文已全部印完，正在打印防混纸封面页' : '正在打印防混纸封面页');
      coverPageCount = await printCoverSheet(job, config, dir, { createCover, print, waitIdle, log, coverDuplex, onAlert, onHeartbeat });
      progress.coverStatus = 'done';
    } else if (prepared.length) {
      progress.coverStatus = 'skipped';
      log(`[${stamp()}] #${job.code} 本单免封面直打，已跳过防混纸封面页`);
    } else {
      progress.coverStatus = 'skipped';
    }
    progress.phase = 'done';
    progress.currentIndex = -1;
    progress.currentFileId = '';
    progress.currentFileName = '';
    const coverText = coverPageCount > 0
      ? (coverPageCount > 1 ? `（含 ${coverPageCount} 页防混纸封面页）` : '（含防混纸封面页）')
      : (shouldPrintCover ? '（未打印封面页）' : '（免封面直打）');
    const doneMessage = done === 0 && coverPageCount > 0
      ? `已打印${coverPageCount > 1 ? ` ${coverPageCount} 页` : ''}防混纸封面页到打印机`
      : `已打印 ${done} 个文件${coverText}到打印机`;
    const finalProgress = await emit(doneMessage);
    return { ok: true, message: doneMessage, progress: finalProgress };
  } catch (e) {
    if (activeIdx >= 0 && progress.files[activeIdx]) {
      progress.files[activeIdx].status = 'failed';
      progress.currentIndex = activeIdx;
      progress.currentFileId = progress.files[activeIdx].id;
      progress.currentFileName = progress.files[activeIdx].name;
    }
    progress.phase = 'failed';
    // 打印机异常导致的失败：把异常一并带回云端（订单上挂红色异常条、通知店主）。
    const alert = (e && e.alert) || progress.alert || null;
    if (alert) progress.alert = alert;
    const failMessage = (done ? `前 ${done} 个文件已打印；` : '') + e.message;
    const failProgress = await emit(failMessage);
    return { ok: false, message: failMessage, progress: failProgress, ...(alert ? { alert } : {}) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function runCloudJob(
  job,
  config,
  {
    fetchImpl = fetch,
    print = sumatra,
    log = console.log,
    allowLocal = false,
    createCover = createCoverSheet,
    waitIdle = waitPrinterIdle,
    onProgress = null
  } = {}
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-print-'));
  const shouldPrintCover = typeof job.includeCoverSheet === 'boolean' ? job.includeCoverSheet : config.coverSheet !== false;
  const coverDuplex = config.coverDuplex !== false;
  const rawFiles = Array.isArray(job && job.files) ? job.files : [];
  const totalFiles = rawFiles.length;
  const progress = createInitialProgress(job, shouldPrintCover);
  let lastMsg = '';
  const emit = async msg => {
    if (msg) lastMsg = msg;
    const snap = snapshotProgress(progress);
    if (typeof onProgress === 'function') {
      try { await onProgress(snap, msg); } catch (_) {}
    }
    return snap;
  };
  let done = 0;
  let activeIdx = -1;
  // 打印机异常上报：收到 null 表示已恢复（进度快照里的 alert 字段随之增减）。
  const onAlert = alert => {
    progress.alert = alert || null;
    return emit(alert ? alert.message : '打印机已恢复，继续打印');
  };
  // 等出纸期间每分钟报一次平安：云端订单的「最后更新时间」不中断，分得清「暂停中」和「打印电脑已断开」。
  const onHeartbeat = alert => emit(alert ? `仍在等待打印机恢复（${alert.label}）` : lastMsg);
  try {
    await emit(totalFiles ? `打印电脑已领取，正在准备第 1/${totalFiles} 个文件` : '正在准备打印任务');
    // 先完成全部下载与 SHA-256 校验，通过后逐份顺序打印正式文件，最后按需输出防混纸封面页（朝上出纸的打印机正好盖在整叠纸最上面）。
    const prepared = [];
    for (let i = 0; i < rawFiles.length; i++) {
      activeIdx = i;
      const f = rawFiles[i];
      if (!f.available || !f.url) throw Error(`「${f.name}」文件已过期或链接不可用`);
      const bytes = await downloadFile(f.url, fetchImpl, allowLocal);
      if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw Error(`「${f.name}」不是有效 PDF`);
      if (f.printPdfSha256 && /^[a-f0-9]{64}$/.test(f.printPdfSha256) && sha256Buf(bytes) !== f.printPdfSha256) {
        throw Error(`「${f.name}」PDF 校验不一致，已停止打印`);
      }
      const landscape = typeof f.landscape === 'boolean' ? f.landscape : detectLandscape(bytes);
      const runs = plan({ ...f, landscape });
      const file = path.join(dir, crypto.randomUUID() + '.pdf');
      fs.writeFileSync(file, bytes);
      prepared.push({ f, file, runs, sheets: estimateSheets(f) });
    }
    for (let i = 0; i < prepared.length; i++) {
      activeIdx = i;
      const { f, file, runs, sheets } = prepared[i];
      progress.phase = 'printing';
      progress.currentIndex = i;
      progress.currentFileId = progress.files[i].id;
      progress.currentFileName = progress.files[i].name;
      progress.completedFiles = i;
      progress.files[i].status = 'printing';
      await emit(`正在打印第 ${i + 1}/${totalFiles} 个文件：${f.name}`);

      for (const settings of runs) {
        log(`[${stamp()}] #${job.code} 打印第 ${i + 1}/${totalFiles} 个文件「${f.name}」${settings}`);
        await print(config, file, settings);
        // 等不出纸时 waitIdle 会带着 alert 返回：立刻停手，不再发后面的文件，也不发封面页。
        const waited = await waitIdle(config, { ...f, sheets, index: i }, log, undefined, { onAlert, onHeartbeat });
        if (waited && waited.alert) throw alertError(waited.alert);
      }
      done++;
      progress.files[i].status = 'done';
      progress.files[i].finishedAt = new Date().toISOString();
      progress.completedFiles = i + 1;
      log(`[${stamp()}] #${job.code} ✓ 已打印 ${i + 1}/${totalFiles} 个文件「${f.name}」`);
      await emit(`已打印 ${i + 1}/${totalFiles} 个文件：${f.name}`);
    }
    activeIdx = -1;
    let coverPageCount = 0;
    if (shouldPrintCover && (prepared.length || job.reprint || job.includeCoverSheet === true)) {
      progress.phase = 'cover';
      progress.currentIndex = -1;
      progress.currentFileId = '';
      progress.currentFileName = '';
      progress.coverStatus = 'printing';
      await emit(prepared.length ? '正文已全部印完，正在打印防混纸封面页' : '正在打印防混纸封面页');
      coverPageCount = await printCoverSheet(job, config, dir, { createCover, print, waitIdle, log, coverDuplex, onAlert, onHeartbeat });
      progress.coverStatus = 'done';
    } else if (prepared.length) {
      progress.coverStatus = 'skipped';
      log(`[${stamp()}] #${job.code} 本单免封面直打，已跳过防混纸封面页`);
    } else {
      progress.coverStatus = 'skipped';
    }
    progress.phase = 'done';
    progress.currentIndex = -1;
    progress.currentFileId = '';
    progress.currentFileName = '';
    const coverText = coverPageCount > 0
      ? (coverPageCount > 1 ? `（含 ${coverPageCount} 页防混纸封面页）` : '（含防混纸封面页）')
      : (shouldPrintCover ? '（未打印封面页）' : '（免封面直打）');
    const doneMessage = done === 0 && coverPageCount > 0
      ? `已打印${coverPageCount > 1 ? ` ${coverPageCount} 页` : ''}防混纸封面页到 ${config.printer}`
      : `已打印 ${done} 个文件${coverText}到 ${config.printer}`;
    const finalProgress = await emit(doneMessage);
    return { ok: true, message: doneMessage, progress: finalProgress };
  } catch (e) {
    if (activeIdx >= 0 && progress.files[activeIdx]) {
      progress.files[activeIdx].status = 'failed';
      progress.currentIndex = activeIdx;
      progress.currentFileId = progress.files[activeIdx].id;
      progress.currentFileName = progress.files[activeIdx].name;
    }
    progress.phase = 'failed';
    // 打印机异常导致的失败：把异常一并带回云端（订单上挂红色异常条、通知店主）。
    const alert = (e && e.alert) || progress.alert || null;
    if (alert) progress.alert = alert;
    const failMessage = (done ? `前 ${done} 个文件已打印；` : '') + e.message;
    const failProgress = await emit(failMessage);
    return { ok: false, message: failMessage, progress: failProgress, ...(alert ? { alert } : {}) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function report(api, job, result, log) {
  for (let i = 0; i < 5; i++) {
    try { await api(`/api/printer/jobs/${job.id}/result`, result); return; }
    catch (e) { if (e.status === 409) return; log(`[${stamp()}] 回报结果失败，稍后重试：${e.message}`); await new Promise(r => setTimeout(r, 5000 * (i + 1))); }
  }
}

async function reportProgressCloud(api, job, progress, config, log = console.log, message = '') {
  try {
    await api('printerProgress', {
      orderId: job.orderId,
      jobId: job.id,
      progress,
      // 打印机异常单独带一份：云端据此挂红色异常条并通知店主；恢复后不带，云端标记已恢复。
      ...(progress && progress.alert ? { alert: progress.alert } : {}),
      printerName: config && config.printer ? config.printer : '',
      message: message || ''
    });
  } catch (e) {
    try {
      log(`[${stamp()}] #${(job && job.code) || '------'} 上报打印进度失败（不影响继续打印）：${(e && e.message) || e}`);
    } catch (_) {}
  }
}

async function reportCloud(api, job, result, config, log) {
  for (let i = 0; i < 5; i++) {
    try {
      await api('printerResult', {
        orderId: job.orderId,
        jobId: job.id,
        ok: result.ok,
        message: result.message,
        printerName: config.printer,
        ...(result.progress ? { progress: result.progress } : {}),
        ...(result.alert ? { alert: result.alert } : {})
      });
      return;
    } catch (e) {
      log(`[${stamp()}] 回报结果失败，稍后重试：${e.message}`);
      await new Promise(r => setTimeout(r, 5000 * (i + 1)));
    }
  }
}

// 本机单实例进程锁：防止同一台打印电脑误开两个 auto-print.cjs 窗口同时向云端领单导致两单串纸。
// 结合「独占创建锁文件 + 保持文件句柄打开 + PID 存活与开机时间校验」：
// - 正常双开：第二个实例立刻发现锁被活进程占用，拒绝领单并退出（退出码 2）；
// - 异常断电 / 强杀窗口 / 重启：Windows 自动释放句柄，且 PID 失效或早于本次开机时间，新启动时自动清理残留锁。
function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

function acquireInstanceLock(
  lockPath = CONFIG + '.lock',
  {
    pid = process.pid,
    now = () => Date.now(),
    uptimeSec = () => os.uptime(),
    processUptimeSec = () => process.uptime(),
    pidAlive = isPidAlive
  } = {}
) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const nowMs = now();
  const bootMs = nowMs - Math.max(0, Number(uptimeSec()) || 0) * 1000;
  const procStartMs = nowMs - Math.max(0, Number(processUptimeSec()) || 0) * 1000;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      const startedAt = now();
      const payload = JSON.stringify({ pid, startedAt }) + '\n';
      try {
        fs.writeSync(fd, payload, 0, 'utf8');
      } catch (e) {
        try { fs.closeSync(fd); } catch (_) {}
        try { fs.unlinkSync(lockPath); } catch (_) {}
        throw e;
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try { fs.closeSync(fd); } catch (_) {}
        try {
          const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          if (cur && cur.pid === pid && cur.startedAt === startedAt) fs.unlinkSync(lockPath);
        } catch (_) {}
      };
      return { ok: true, fd, lockPath, pid, startedAt, release };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      let existing = null;
      let statMtime = 0;
      try {
        const text = fs.readFileSync(lockPath, 'utf8').trim();
        if (text) existing = JSON.parse(text);
        statMtime = fs.statSync(lockPath).mtimeMs || 0;
      } catch (readErr) {
        if (readErr && readErr.code === 'ENOENT') continue;
        try { statMtime = fs.statSync(lockPath).mtimeMs || 0; } catch (_) {}
        if (statMtime && now() - statMtime < 2000) {
          return { ok: false, lockPath, pid: null, startedAt: statMtime };
        }
      }
      const holderPid = existing && Number.isSafeInteger(Number(existing.pid)) ? Number(existing.pid) : 0;
      const holderStarted = existing && Number.isFinite(Number(existing.startedAt)) ? Number(existing.startedAt) : statMtime;
      const preBoot = holderStarted > 0 && holderStarted < bootMs - 5000;
      const reusedSamePid = holderPid > 0 && holderPid === pid && holderStarted > 0 && holderStarted < procStartMs - 1000;
      const alive = !preBoot && !reusedSamePid && holderPid > 0 && !!pidAlive(holderPid);
      if (alive) {
        return { ok: false, lockPath, pid: holderPid, startedAt: holderStarted };
      }
      // 残留旧锁：尝试清理。Windows 上若真实持有进程仍握着 fd，unlinkSync 会报 EBUSY/EPERM，此时判定为仍被占用。
      try {
        fs.unlinkSync(lockPath);
      } catch (uErr) {
        if (uErr && (uErr.code === 'EBUSY' || uErr.code === 'EPERM')) {
          return { ok: false, lockPath, pid: holderPid || null, startedAt: holderStarted };
        }
        if (!uErr || uErr.code !== 'ENOENT') throw uErr;
      }
    }
  }
  return { ok: false, lockPath, pid: null, startedAt: 0 };
}

async function loop(config, log) {
  const isCloud = config.mode === 'cloud';
  const api = isCloud ? cloudClient(config) : client(config);
  let wait = config.pollSeconds, lastError = '';
  log(`[${stamp()}] 自动打印助手已启动（${isCloud ? '微信云开发模式' : '阿里云模式'}），打印机：${config.printer}`);
  for (;;) {
    try {
      if (isCloud) {
        const { job } = await api('printerClaim', { printerName: config.printer, platform: process.platform });
        if (lastError) { log(`[${stamp()}] 已恢复连接`); lastError = ''; }
        wait = config.pollSeconds;
        if (job) {
          log(`[${stamp()}] 收到订单${job.stationName ? ' [' + job.stationName + ']' : ''} #${job.code}（${job.customerName}），共 ${job.files.length} 个文件`);
          const onProgress = (progress, message) => reportProgressCloud(api, job, progress, config, log, message);
          const result = await runCloudJob(job, config, { log, onProgress });
          log(`[${stamp()}] #${job.code} ${result.ok ? '完成' : '失败'}：${result.message}`);
          await reportCloud(api, job, result, config, log);
          continue;
        }
      } else {
        const { job, autoPrint } = await api('/api/printer/claim');
        if (lastError) { log(`[${stamp()}] 已恢复连接`); lastError = ''; }
        wait = config.pollSeconds;
        if (job) {
          log(`[${stamp()}] 收到订单${job.stationName ? ' [' + job.stationName + ']' : ''} #${job.code}（${job.customerName}），共 ${job.files.length} 个文件`);
          const result = await runJob(job, config, { api, log });
          log(`[${stamp()}] #${job.code} ${result.ok ? '完成' : '失败'}：${result.message}`);
          await report(api, job, result, log);
          continue;
        }
        if (!autoPrint) wait = Math.max(wait, 15);
      }
    } catch (e) {
      if (e.message !== lastError) log(`[${stamp()}] 连接服务器失败：${e.message}`);
      lastError = e.message; wait = Math.min(wait * 2, 60);
      if (e.status === 401) wait = 300;
    }
    await new Promise(r => setTimeout(r, wait * 1000));
  }
}

const SAMPLE_NORMAL_FILES = [
  { id: 'f1', name: '微观经济学第6章复习提纲.pdf', pages: 12, printRange: '', copies: 1, color: false, colorPages: '2,5-6', doubleSided: true },
  { id: 'f2', name: '实验报告封面与数据图.docx', pages: 4, printRange: '', copies: 2, color: true, colorPages: '', doubleSided: false },
  { id: 'f3', name: '高数上册历年真题汇编(2019-2025).pdf', pages: 24, printRange: '1-18', copies: 1, color: false, colorPages: '', doubleSided: true },
  { id: 'f4', name: '英语六级作文范文与模板.pdf', pages: 8, printRange: '', copies: 1, color: false, colorPages: '1', doubleSided: true }
];

const SAMPLE_MANY_FILES = [
  { id: 'f01', name: '01-高等数学期末重点题型精讲.pdf', pages: 16, printRange: '', copies: 1, color: false, colorPages: '1,8-9', doubleSided: true },
  { id: 'f02', name: '02-线性代数特征值与二次型笔记.pdf', pages: 10, printRange: '', copies: 1, color: false, colorPages: '', doubleSided: true },
  { id: 'f03', name: '03-概率论分布表与公式速查卡.pdf', pages: 2, printRange: '', copies: 2, color: true, colorPages: '', doubleSided: false },
  { id: 'f04', name: '04-大学物理电磁学章节测验卷.docx', pages: 8, printRange: '', copies: 1, color: false, colorPages: '4', doubleSided: true },
  { id: 'f05', name: '05-C语言程序设计实验报告模板.docx', pages: 6, printRange: '', copies: 1, color: false, colorPages: '', doubleSided: true },
  { id: 'f06', name: '06-离散数学图论课件PPT讲义.pptx', pages: 18, printRange: '1-12', copies: 1, color: false, colorPages: '3,7,11-12', doubleSided: true },
  { id: 'f07', name: '07-马克思主义基本原理简答题库.pdf', pages: 14, printRange: '', copies: 1, color: false, colorPages: '', doubleSided: true },
  { id: 'f08', name: '08-电路分析基础彩色电路图册.pdf', pages: 5, printRange: '', copies: 1, color: true, colorPages: '', doubleSided: false },
  { id: 'f09', name: '09-工程制图三视图练习题集.pdf', pages: 9, printRange: '', copies: 1, color: false, colorPages: '2,6', doubleSided: true },
  { id: 'f10', name: '10-英语四级听力高频词汇表.pdf', pages: 6, printRange: '', copies: 1, color: false, colorPages: '', doubleSided: true },
  { id: 'f11', name: '11-近代史纲要时间轴彩色版.jpg', pages: 1, printRange: '', copies: 1, color: true, colorPages: '', doubleSided: false },
  { id: 'f12', name: '12-数据结构二叉树与排序算法总结.pdf', pages: 11, printRange: '', copies: 1, color: false, colorPages: '5-7', doubleSided: true },
  { id: 'f13', name: '13-计算机组成原理总线与存储讲义.pptx', pages: 12, printRange: '', copies: 1, color: false, colorPages: '', doubleSided: true },
  { id: 'f14', name: '14-大学体育理论考试复习提纲.docx', pages: 4, printRange: '', copies: 1, color: false, colorPages: '', doubleSided: true },
  { id: 'f15', name: '15-心理学选修课结课论文初稿.docx', pages: 7, printRange: '', copies: 1, color: false, colorPages: '1', doubleSided: false },
  { id: 'f16', name: '16-社团招新海报A4宣传单.png', pages: 1, printRange: '', copies: 3, color: true, colorPages: '', doubleSided: false },
  { id: 'f17', name: '17-创新创业大赛商业计划书摘要.pdf', pages: 6, printRange: '', copies: 1, color: false, colorPages: '1-2,6', doubleSided: true },
  { id: 'f18', name: '18-期末考场座位与时间安排表.pdf', pages: 2, printRange: '', copies: 1, color: false, colorPages: '', doubleSided: false }
];

function main(argv) {
  const arg = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv.includes('--init')) {
    const server = String(arg('--init') || '').replace(/\/+$/, '');
    const mode = isCloudServer(server) ? 'cloud' : 'aliyun';
    fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
    const token = crypto.randomBytes(32).toString('base64url');
    fs.writeFileSync(CONFIG, JSON.stringify({ mode, server, token, printer: '', coverSheet: true, coverDuplex: true, pollSeconds: mode === 'cloud' ? 6 : 8 }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(`配置已创建（${mode === 'cloud' ? '微信云开发模式' : '阿里云模式'}）：` + CONFIG + '\n请填写 printer。把下面这行指纹配置到云端（指纹可以公开，token 不要外传）：\n' + fingerprint(token));
    return;
  }
  if (argv.includes('--fingerprint')) return console.log(fingerprint(JSON.parse(fs.readFileSync(CONFIG, 'utf8')).token));
  if (argv.includes('--list-printers')) return execFile('powershell.exe', ['-NoProfile', '-Command', 'Get-Printer | Select-Object -ExpandProperty Name'], { windowsHide: true }, (e, out) => console.log(e ? '读取失败：' + e.message : out));
  // 诊断：看这台打印机到底能报出哪些状态（队列任务、已打页数、错误状态）。建议趁正在打印时运行。
  if (argv.includes('--printer-status')) {
    const probePrinter = String((JSON.parse(fs.readFileSync(CONFIG, 'utf8')).printer) || '').trim();
    if (!probePrinter) return console.log('请先在配置里填写 printer（运行 --list-printers 查看名称）');
    if (process.platform !== 'win32') return console.log('该诊断命令只能在打印电脑（Windows）上运行');
    return new Promise(resolve => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PRINTER_STATE_PS],
      { timeout: 20000, windowsHide: true, env: { ...process.env, MILO_PRINTER: probePrinter } }, (err, stdout) => {
        if (err) { console.log('读取失败：' + (err.message || err)); return resolve(); }
        const st = parsePrinterState(stdout);
        console.log('原始输出：' + String(stdout || '').trim());
        if (!st) { console.log('无法解析状态输出'); return resolve(); }
        const cls = classifyPrinterState(st);
        const tracked = st.jobs.some(j => j.printed > 0);
        console.log(`打印机：${probePrinter}`);
        console.log(`队列任务数：${st.count}`);
        st.jobs.forEach(j => console.log(`  任务 ${j.id}：状态 ${j.status || '-'} · 已打 ${j.printed} / ${j.total} 页`));
        console.log(`打印机状态字：PrinterState=${st.printerState === null ? '未知' : st.printerState} · DetectedErrorState=${st.detectedError === null ? '未知' : st.detectedError} · WorkOffline=${st.workOffline}`);
        console.log(cls.alert ? `当前异常：${ALERT_LABELS[cls.alert]}` : '当前未检测到异常');
        console.log(cls.warnings.length ? `耗材预警：${cls.warnings.map(w => WARNING_LABELS[w] || w).join('、')}` : '耗材预警：无');
        console.log(tracked
          ? '这台打印机能报出「已打页数」：卡住时约 1 分钟内就会发现'
          : '当前看不到「已打页数」（队列里没有正在打的任务，或这台打印机不报页数；不报时按预计出纸时间判断卡住）');
        resolve();
      }));
  }
  if (argv.includes('--test-cover')) {
    const many = argv.includes('--many');
    const coverDuplex = !argv.includes('--simplex-cover');
    const isDelivery = argv.includes('--delivery') || (many && !argv.includes('--pickup'));
    const sampleJob = {
      code: arg('--code') || (many ? 'A8F3C2' : 'A1B2C3'),
      customerName: arg('--name') || (many ? '陈雨桐同学' : '测试同学'),
      pickupMode: isDelivery ? 'delivery' : 'pickup',
      address: arg('--address') || (many ? '竹园 3 栋 405 室' : '3栋405'),
      phone: arg('--phone') || '13800138000',
      pickupTime: arg('--time') || '今天 18:30 前',
      remark: arg('--remark') || '部分彩页请保持原顺序，装订夹一下，谢谢老板！',
      files: many ? SAMPLE_MANY_FILES : SAMPLE_NORMAL_FILES
    };
    const dryOnly = argv.includes('--dry-run') || !!arg('--out');
    const config = dryOnly ? { printer: 'DRY-RUN', coverDuplex } : loadConfig();
    const effectiveDuplex = argv.includes('--simplex-cover') ? false : config.coverDuplex !== false;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-cover-test-'));
    return createCoverSheet(sampleJob, dir, { coverDuplex: effectiveDuplex }).then(async cover => {
      const outPath = arg('--out') ? path.resolve(arg('--out')) : path.join(dir, 'cover-test.pdf');
      fs.writeFileSync(outPath, cover.bytes);
      if (dryOnly) {
        console.log(`已生成防混纸封面页 PDF（共 ${cover.pageCount} 页，${effectiveDuplex ? '双面省纸' : '单面逆序'}）：${outPath}`);
        fs.rmSync(dir, { recursive: true, force: true });
        return;
      }
      if (cover.pageCount <= 1) {
        await sumatra(config, outPath, COVER_SETTINGS);
      } else if (effectiveDuplex) {
        await sumatra(config, outPath, COVER_DUPLEX_SETTINGS);
      } else {
        for (let idx = cover.pageCount - 1; idx >= 0; idx--) {
          const pageNo = idx + 1;
          const pagePath = path.join(dir, `cover-test-p${pageNo}.pdf`);
          fs.writeFileSync(pagePath, cover.pageBuffers[idx]);
          await sumatra(config, pagePath, COVER_SETTINGS);
        }
      }
      console.log(`已发送防混纸封面页测试打印（共 ${cover.pageCount} 页，${cover.pageCount > 1 ? (effectiveDuplex ? '双面省纸' : '单面逆序') : '单面'}）`);
      fs.rmSync(dir, { recursive: true, force: true });
    }).catch(e => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
      console.error(e.message);
      process.exitCode = 1;
    });
  }
  const config = loadConfig();
  if (argv.includes('--test')) {
    const f = { name: 'test', copies: Number(arg('--copies') || 1), printRange: arg('--range') || '', color: argv.includes('--color'), doubleSided: argv.includes('--duplex'), landscape: argv.includes('--landscape'), pages: Number(arg('--pages') || 2) };
    const runs = plan(f);
    if (argv.includes('--dry-run')) return runs.forEach(s => console.log([config.sumatra, '-print-to', config.printer, '-print-settings', s, '-silent', arg('--test')].join(' ')));
    return runs.reduce((p, s) => p.then(() => sumatra(config, path.resolve(arg('--test')), s)), Promise.resolve()).then(() => console.log('已发送测试打印'), e => { console.error(e.message); process.exitCode = 1; });
  }
  const logFile = path.join(path.dirname(CONFIG), 'auto-print.log');
  const writeLog = line => { console.log(line); fs.appendFile(logFile, line + '\n', () => {}); };
  const lock = acquireInstanceLock(CONFIG + '.lock');
  if (!lock.ok) {
    writeLog(`[${stamp()}] ⚠ 检测到本机已有自动打印助手正在运行（PID ${lock.pid || '未知'}），为避免两单串打，当前窗口已阻止启动，请直接关闭本窗口！`);
    process.exitCode = 2;
    return;
  }
  const cleanupLock = () => lock.release();
  process.once('exit', cleanupLock);
  process.once('SIGINT', () => { cleanupLock(); process.exit(0); });
  process.once('SIGTERM', () => { cleanupLock(); process.exit(0); });
  loop(config, writeLog);
}
if (require.main === module) main(process.argv.slice(2));
module.exports = {
  plan,
  runJob,
  runCloudJob,
  client,
  cloudClient,
  detectLandscape,
  countPdfPages,
  validateDownloadUrl,
  fingerprint,
  loadConfig,
  readLimited,
  MAX_BYTES,
  parseJpegInfo,
  jpegToA4Pdf,
  jpegsToA4Pdf,
  expandPageRange,
  compressPageList,
  sheetLayout,
  estimateSheets,
  analyzeCoverFile,
  buildCoverModel,
  buildFallbackCoverPdf,
  renderWindowsCoverJpeg,
  renderWindowsCoverJpegs,
  createCoverSheet,
  createCoverSheetPdf,
  waitPrinterIdle,
  reportProgressCloud,
  createInitialProgress,
  isPidAlive,
  acquireInstanceLock,
  PRINTER_STATE_PS,
  parsePrinterState,
  classifyPrinterState,
  buildAlert,
  alertError,
  ALERT_CODES,
  ALERT_LABELS,
  COVER_SETTINGS,
  COVER_DUPLEX_SETTINGS,
  SAMPLE_NORMAL_FILES,
  SAMPLE_MANY_FILES
};
