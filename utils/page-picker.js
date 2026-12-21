// 方案四纯业务工具：可视化缩略图选页与三段页码抽屉的双向实时同步（复用 shared/quote.js 校验规则）。
const Quote = require('../shared/quote');

function compressPages(nums) {
  const sorted = [...new Set((nums || []).map(Number).filter(n => Number.isInteger(n) && n >= 1))].sort((a, b) => a - b);
  if (!sorted.length) return '';
  const out = [];
  let start = sorted[0], end = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === end + 1) end = sorted[i];
    else {
      out.push(start === end ? String(start) : `${start}-${end}`);
      start = end = sorted[i];
    }
  }
  out.push(start === end ? String(start) : `${start}-${end}`);
  return out.join(',');
}

function expandNormalized(normalized) {
  if (!normalized) return [];
  const out = [];
  for (const part of String(normalized).split(',')) {
    const [a, b = a] = part.split('-').map(Number);
    if (!Number.isInteger(a) || !Number.isInteger(b) || a > b) continue;
    for (let i = a; i <= b; i++) out.push(i);
  }
  return out;
}

function expandRange(rangeStr, totalPages) {
  const total = Number.isInteger(totalPages) && totalPages > 0 ? totalPages : 0;
  if (!total) return { ok: false, error: '页数未知', pages: [], normalized: '', isAll: false };
  const text = String(rangeStr || '').trim();
  if (!text) {
    return { ok: true, error: '', pages: Array.from({ length: total }, (_, i) => i + 1), normalized: '', isAll: true };
  }
  const parsed = Quote.parsePrintRange(text, total);
  if (parsed.error) return { ok: false, error: parsed.error, pages: [], normalized: '', isAll: false };
  const pages = expandNormalized(parsed.normalized);
  return { ok: true, error: '', pages, normalized: parsed.normalized, isAll: pages.length === total };
}

function inferRangeState(selectedPages, totalPages) {
  const total = Number.isInteger(totalPages) && totalPages > 0 ? totalPages : 0;
  const sorted = [...new Set((selectedPages || []).map(Number).filter(n => Number.isInteger(n) && n >= 1 && (!total || n <= total)))].sort((a, b) => a - b);
  if (!total) {
    return { rangeMode: 'all', rangeFrom: '', rangeTo: '', customRange: '', printRange: '', selectedCount: 0, isAll: false };
  }
  if (sorted.length === total) {
    return { rangeMode: 'all', rangeFrom: '1', rangeTo: String(total), customRange: `1-${total}`, printRange: '', selectedCount: total, isAll: true };
  }
  const compressed = compressPages(sorted);
  if (sorted.length > 0 && sorted[sorted.length - 1] - sorted[0] + 1 === sorted.length) {
    return {
      rangeMode: 'continuous',
      rangeFrom: String(sorted[0]),
      rangeTo: String(sorted[sorted.length - 1]),
      customRange: compressed,
      printRange: compressed,
      selectedCount: sorted.length,
      isAll: false
    };
  }
  return {
    rangeMode: 'custom',
    rangeFrom: sorted.length ? String(sorted[0]) : '1',
    rangeTo: sorted.length ? String(sorted[sorted.length - 1]) : String(total),
    customRange: compressed,
    printRange: compressed,
    selectedCount: sorted.length,
    isAll: false
  };
}

function applyContinuousRange(fromVal, toVal, totalPages) {
  const total = Number.isInteger(totalPages) && totalPages > 0 ? totalPages : 0;
  if (!total) return { ok: false, error: '页数未知', pages: [], printRange: '' };
  const a = /^\d+$/.test(String(fromVal || '').trim()) ? Number(String(fromVal).trim()) : NaN;
  const b = /^\d+$/.test(String(toVal || '').trim()) ? Number(String(toVal).trim()) : NaN;
  if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b > total || a > b) {
    return { ok: false, error: `连续页须在 1–${total} 之间且起始不大于结束`, pages: [], printRange: '' };
  }
  const pages = Array.from({ length: b - a + 1 }, (_, i) => a + i);
  const printRange = pages.length === total ? '' : (a === b ? String(a) : `${a}-${b}`);
  return { ok: true, error: '', pages, printRange };
}

function applyCustomRange(text, totalPages) {
  const total = Number.isInteger(totalPages) && totalPages > 0 ? totalPages : 0;
  if (!total) return { ok: false, error: '页数未知', pages: [], printRange: '' };
  const raw = String(text || '').trim();
  if (!raw) return { ok: false, error: '请填写指定页码，如 1-3,5', pages: [], printRange: '' };
  const parsed = Quote.parsePrintRange(raw, total);
  if (parsed.error) return { ok: false, error: parsed.error, pages: [], printRange: '' };
  const pages = expandNormalized(parsed.normalized);
  const printRange = pages.length === total ? '' : parsed.normalized;
  return { ok: true, error: '', pages, printRange };
}

function syncFromFile(file) {
  const total = Number.isInteger(file && file.pages) && file.pages > 0 ? file.pages : 0;
  const expanded = expandRange(file && file.printRange, total);
  const selectedPages = expanded.ok ? expanded.pages : (total ? Array.from({ length: total }, (_, i) => i + 1) : []);
  const rangeState = inferRangeState(selectedPages, total);
  const colorMode = file && file.color ? 'color' : (file && (file.partialColor || String(file.colorPages || '').trim()) ? 'partial' : 'black');
  const cpExpanded = colorMode === 'partial' && String(file && file.colorPages || '').trim()
    ? expandRange(file.colorPages, total)
    : { ok: true, pages: [] };
  const colorPages = cpExpanded.ok ? cpExpanded.pages : [];
  // 打印方式与彩色对称：全部单面 / 全部双面 / 部分单面（singleSidedPages 列出的页单面，其余双面）。
  const sideMode = sideModeOf(file);
  const ssExpanded = sideMode === 'partial' ? expandRange(file.singleSidedPages, total) : { ok: true, pages: [] };
  const singleSidedPages = ssExpanded.ok ? ssExpanded.pages : [];
  return {
    totalPages: total,
    selectedPages,
    colorPages,
    colorMode,
    colorPagesInput: compressPages(colorPages),
    sideMode,
    singleSidedPages,
    singleSidedPagesInput: compressPages(singleSidedPages),
    rangeError: expanded.ok ? '' : expanded.error,
    ...rangeState
  };
}

// 文件的打印方式：doubleSided 为假即全部单面；否则选了「部分单面」或带单面页码为部分单面，其余为全部双面。
// partialSingle 是客户端的勾选状态（与 partialColor 对称），只用于输入框为空时仍保持「部分单面」选中。
function sideModeOf(file) {
  if (!(file && file.doubleSided)) return 'single';
  return (file.partialSingle || String(file.singleSidedPages || '').trim()) ? 'partial' : 'duplex';
}

// 打印方式摘要：全部单面 / 全部双面 / 部分单面（列出单面页码）；选印页全部被标成单面时直接显示「全部单面」。
function sideLabel(sideMode, singleSidedPages, allSingle) {
  if (sideMode === 'single') return '单面';
  const text = Array.isArray(singleSidedPages) ? compressPages(singleSidedPages) : String(singleSidedPages || '').trim();
  if (sideMode !== 'partial' || !text) return '双面';
  return allSingle ? '全部单面' : `第 ${text} 页单面，其余双面`;
}

// 已存订单文件的打印方式摘要：只看落库的 doubleSided / singleSidedPages，不依赖客户端勾选状态；
// 选印的页全部是单面页时显示「全部单面」；规格不合规的旧记录退回基本文案，不影响下单与打印。
function sideLabelOfFile(file) {
  if (!(file && file.doubleSided)) return '单面';
  const text = String(file.singleSidedPages || '').trim();
  if (!text) return '双面';
  let allSingle = false;
  try {
    const summary = Quote.summarizeFile(file);
    const picked = expandRange(file.printRange || '', summary.totalPages).pages;
    const single = new Set(expandNormalized(text));
    allSingle = picked.length > 0 && picked.every(p => single.has(p));
  } catch (err) { /* 规格待核的旧记录：照实列出单面页码。 */ }
  return sideLabel('partial', text, allSingle);
}

function buildPageCards(totalPages, visibleCount, selectedPages, colorMode, colorPages, thumbMap, sideMode = 'duplex', singleSidedPages = []) {
  const total = Number.isInteger(totalPages) && totalPages > 0 ? totalPages : 0;
  const count = Math.min(total, Math.max(0, Number(visibleCount) || 0));
  const selSet = new Set(selectedPages || []);
  const colSet = new Set(colorPages || []);
  const ssSet = new Set(singleSidedPages || []);
  const thumbs = thumbMap || {};
  const list = [];
  for (let num = 1; num <= count; num++) {
    const selected = selSet.has(num);
    const isColor = colorMode === 'color' || (colorMode === 'partial' && colSet.has(num));
    const isSingle = sideMode === 'single' || (sideMode === 'partial' && ssSet.has(num));
    const t = thumbs[num] || null;
    list.push({
      num,
      selected,
      isColor,
      isSingle,
      thumbUrl: t ? t.dataUrl : '',
      landscape: !!(t && t.landscape)
    });
  }
  return list;
}

module.exports = {
  compressPages,
  expandRange,
  inferRangeState,
  applyContinuousRange,
  applyCustomRange,
  syncFromFile,
  sideModeOf,
  sideLabel,
  sideLabelOfFile,
  buildPageCards
};
