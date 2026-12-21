// 移植自 suoyin-wx v1.0.0 utils/layout.js 并修复 autoFit 行距下限保护（2026-12-19）。
'use strict';

/**
 * 缩印 · 分页引擎（微信小程序本地版）
 * ---------------------------------------------------------------------------
 * 所有长度先换算成 96dpi 下的虚拟 A4 像素（794 × 1123），
 * 这样 Canvas 预览与导出的 Word 参数来自同一份配置。
 * 字符宽度由调用方注入的 measureEm（Canvas measureText）提供；
 * 没有 Canvas 环境时退回保守的等宽估算，方便在 Node 里跑测试。
 */

const PAGE = Object.freeze({
  W: (210 / 25.4) * 96,   // 793.7008 px
  H: (297 / 25.4) * 96,   // 1122.5197 px
  PT: 96 / 72,            // 1 pt = 1.3333 px
  CM: 96 / 2.54,          // 1 cm = 37.7953 px
});

const FONTS = Object.freeze({
  'dengxian-light': {
    label: '等线 Light',
    css: '"DengXian Light", "DengXian", "PingFang SC", "Microsoft YaHei", sans-serif',
    word: '等线 Light',
  },
  'dengxian': {
    label: '等线',
    css: '"DengXian", "PingFang SC", "Microsoft YaHei", sans-serif',
    word: '等线',
  },
  'simsun': {
    label: '宋体',
    css: '"SimSun", "Songti SC", "STSong", serif',
    word: '宋体',
  },
  'yahei': {
    label: '微软雅黑',
    css: '"Microsoft YaHei", "PingFang SC", sans-serif',
    word: '微软雅黑',
  },
});

const FONT_KEYS = Object.keys(FONTS);

const DEFAULT_CFG = Object.freeze({
  fontKey: 'dengxian-light',
  fs: 5,
  lh: 5.8,
  margin: 0.5,
  cols: 6,
  gap: 0.38,
});

const LIMITS = Object.freeze({
  fs: [3, 12],
  lh: [3, 20],
  margin: [0.2, 3],
  cols: [1, 12],
  gap: [0, 4],
});

const MIN_AUTO_FS = 3;

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function round(v, d) {
  const p = 10 ** (d == null ? 2 : d);
  return Math.round(v * p) / p;
}

function snapHalf(v) {
  return round(Math.round(v * 2) / 2, 1);
}

function fmtNum(v) {
  const s = round(v, 2).toFixed(2);
  return s.replace(/\.?0+$/, '');
}

function fmtInt(n) {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function normalizeText(input) {
  return String(input == null ? '' : input)
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/\t/g, '    ');
}

function countChars(text) {
  let n = 0;
  for (const ch of text) {
    if (!/\s/.test(ch)) n += 1;
  }
  return n;
}

function normalizeCfg(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = { ...DEFAULT_CFG };
  if (src.fontKey && FONTS[src.fontKey]) out.fontKey = src.fontKey;

  const pick = (key) => {
    const v = Number(src[key]);
    return Number.isFinite(v) ? v : DEFAULT_CFG[key];
  };

  out.fs = snapHalf(clamp(pick('fs'), LIMITS.fs[0], LIMITS.fs[1]));
  out.lh = round(clamp(pick('lh'), LIMITS.lh[0], LIMITS.lh[1]), 1);
  out.margin = round(clamp(pick('margin'), LIMITS.margin[0], LIMITS.margin[1]), 2);
  out.cols = Math.round(clamp(pick('cols'), LIMITS.cols[0], LIMITS.cols[1]));
  out.gap = round(clamp(pick('gap'), LIMITS.gap[0], LIMITS.gap[1]), 2);
  return out;
}

/** 保证行距不小于字号（防止 Word 固定行距切字重叠），同时留在合法区间内 */
function minReadableLh(fs) {
  return round(clamp(Number(fs) || DEFAULT_CFG.fs, LIMITS.lh[0], LIMITS.lh[1]), 1);
}

/** 调整字号时推荐的安全行距：若当前行距小于新字号，按默认比例自动抬高 */
function safeLhForFs(fs, currentLh) {
  const minLh = minReadableLh(fs);
  const cur = Number(currentLh);
  if (Number.isFinite(cur) && cur >= minLh) {
    return round(clamp(cur, minLh, LIMITS.lh[1]), 1);
  }
  const defaultRatio = DEFAULT_CFG.lh / DEFAULT_CFG.fs;
  return round(clamp(Math.max(minLh, fs * defaultRatio), minLh, LIMITS.lh[1]), 1);
}

/** 由配置得到一页的几何量（像素 + 估算容量） */
function geometry(cfg) {
  const marginPx = cfg.margin * PAGE.CM;
  const fsPx = cfg.fs * PAGE.PT;
  const lhPx = cfg.lh * PAGE.PT;
  const gapPx = cfg.gap * fsPx;
  const contentW = PAGE.W - marginPx * 2;
  const colH = PAGE.H - marginPx * 2;
  const rawColW = (contentW - gapPx * (cfg.cols - 1)) / cfg.cols;
  const colW = Math.max(1, rawColW);
  const maxLines = Math.max(1, Math.floor(colH / lhPx + 1e-6));
  const charsPerLine = Math.max(1, Math.floor(colW / fsPx + 1e-6));
  return {
    marginPx,
    fsPx,
    lhPx,
    gapPx,
    colW,
    colH,
    contentW,
    maxLines,
    charsPerLine,
    perPage: charsPerLine * maxLines * cfg.cols,
  };
}

/* --------------------------------------------------------------------------
   字符宽度
   -------------------------------------------------------------------------- */

function isWideCodePoint(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function fallbackWidthEm(ch) {
  const cp = ch.codePointAt(0);
  if (isWideCodePoint(cp)) return 1;
  if (cp === 32) return 0.25;
  if (cp === 0x2014 || cp === 0x2026 || cp === 0x00b7) return 1;
  if (cp >= 0x0391 && cp <= 0x03c9) return 0.62;       // 希腊字母
  if (cp >= 0x2190 && cp <= 0x22ff) return 0.72;       // 箭头 / 数学符号
  if ('ilI.,:;\'|!'.indexOf(ch) >= 0) return 0.28;
  if ('mwMW'.indexOf(ch) >= 0) return 0.82;
  if (ch >= 'A' && ch <= 'Z') return 0.62;
  if (ch >= 'a' && ch <= 'z') return 0.52;
  if (ch >= '0' && ch <= '9') return 0.56;
  return 0.56;
}

/**
 * @param {(ch:string)=>number} [measureEm] 返回字符宽度（单位 em）
 */
function createResolver(measureEm) {
  const cache = new Map();
  return function resolve(ch) {
    const cp = ch.codePointAt(0);
    if (isWideCodePoint(cp)) return 1;

    const cached = cache.get(ch);
    if (cached !== undefined) return cached;

    let w = NaN;
    if (typeof measureEm === 'function') {
      try {
        w = Number(measureEm(ch));
      } catch (err) {
        w = NaN;
      }
    }
    if (!Number.isFinite(w) || w <= 0) w = fallbackWidthEm(ch);
    if (w > 2) w = 2;
    cache.set(ch, w);
    return w;
  };
}

/* --------------------------------------------------------------------------
   分行、分栏、分页
   -------------------------------------------------------------------------- */

function wrapLines(text, geo, resolver) {
  const lines = [];
  let line = '';
  let width = 0;
  const tol = 0.015;

  for (const ch of text) {
    if (ch === '\n') {
      lines.push(line);
      line = '';
      width = 0;
      continue;
    }
    const w = resolver(ch) * geo.fsPx;
    if (line.length > 0 && width + w > geo.colW + tol) {
      lines.push(line);
      line = ch;
      width = w;
    } else {
      line += ch;
      width += w;
    }
  }
  lines.push(line);
  return lines;
}

function packColumns(lines, maxLines) {
  const columns = [];
  let col = [];
  let i = 0;

  while (i < lines.length) {
    if (col.length >= maxLines) {
      columns.push(col);
      col = [];
      continue;
    }
    // 列顶不留空行（在 Word 里也是把空段落留在上一列底部）
    if (col.length === 0 && lines[i].trim() === '') {
      i += 1;
      continue;
    }
    col.push(lines[i]);
    i += 1;
  }
  if (col.length > 0) columns.push(col);
  return columns;
}

/**
 * 把已 normalizeText 的文本按配置排成页。
 * 每页：{ cols: string[][] }，外层每列，内层每行。
 * maxPages 用来做「压到一页」的早停判断。
 */
function layout(text, cfg, resolver, maxPages) {
  const geo = geometry(cfg);
  const limitPages = Number.isFinite(maxPages) ? Math.max(0, maxPages) : Infinity;

  if (!text || !text.trim()) {
    return { pages: [], complete: true, empty: true, geometry: geo, lineCount: 0, columnCount: 0 };
  }

  const lines = wrapLines(text, geo, resolver);
  const columns = packColumns(lines, geo.maxLines);

  const pages = [];
  for (let i = 0; i < columns.length; i += cfg.cols) {
    if (pages.length >= limitPages) break;
    const pageCols = [];
    for (let c = 0; c < cfg.cols; c += 1) {
      pageCols.push(columns[i + c] || []);
    }
    pages.push({ cols: pageCols });
  }

  const complete = columns.length <= (Number.isFinite(maxPages) ? maxPages * cfg.cols : Infinity);
  return {
    pages,
    complete,
    empty: false,
    geometry: geo,
    lineCount: lines.length,
    columnCount: columns.length,
  };
}

/**
 * 压到一页：0.5 pt 步进（与 Word 半磅字号一致），找能装进 maxPages 的最大字号。
 * 行距保持 base.lh / base.fs 的原比例，且下限不低于当前字号与 LIMITS.lh[0]（防止切字重叠）。
 */
function autoFit(text, base, resolver, maxPages) {
  const pagesAllowed = Number.isFinite(maxPages) ? maxPages : 1;
  const maxHalf = Math.round(base.fs * 2);
  const minHalf = Math.min(MIN_AUTO_FS * 2, maxHalf);
  const ratio = Math.max(1, base.lh / base.fs);
  const cfgForHalf = (h) => {
    const fs = h / 2;
    const minLh = Math.max(LIMITS.lh[0], fs);
    return {
      ...base,
      fs,
      lh: clamp(round(ratio * fs, 1), minLh, LIMITS.lh[1]),
    };
  };

  for (let h = maxHalf; h >= minHalf; h -= 1) {
    const cfg = cfgForHalf(h);
    const result = layout(text, cfg, resolver, pagesAllowed);
    if (result.complete) {
      return {
        cfg,
        pages: result.pages,
        geometry: result.geometry,
        fitted: true,
        shrunk: h < maxHalf,
        minLimited: false,
      };
    }
  }

  const minCfg = cfgForHalf(minHalf);
  const full = layout(text, minCfg, resolver, Infinity);
  return {
    cfg: minCfg,
    pages: full.pages,
    geometry: full.geometry,
    fitted: false,
    shrunk: minCfg.fs < base.fs - 1e-9,
    minLimited: true,
  };
}

module.exports = {
  PAGE,
  FONTS,
  FONT_KEYS,
  DEFAULT_CFG,
  LIMITS,
  MIN_AUTO_FS,
  clamp,
  round,
  snapHalf,
  fmtNum,
  fmtInt,
  normalizeText,
  countChars,
  normalizeCfg,
  minReadableLh,
  safeLhForFs,
  geometry,
  isWideCodePoint,
  fallbackWidthEm,
  createResolver,
  wrapLines,
  packColumns,
  layout,
  autoFit,
};
