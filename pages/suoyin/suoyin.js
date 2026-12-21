'use strict';

// 缩印页（底栏 Tab：先缩印，再去打印）
// 贴文字 / 从微信导入文件 → 本地实时密排进 A4 多栏 → 生成 Word 交给首页文件列表，走现有打印流程。
// 排版引擎复用 utils/suoyin/layout.js；已修复全屏遮罩背景/层级、放大编辑同步、行距防重叠、点空白关闭与临时文件清理。

const L = require('../../utils/suoyin/layout.js');
const { buildDocx } = require('../../utils/suoyin/docx.js');
const { extractFileText } = require('../../utils/suoyin/file-import.js');
const Layers = require('../../utils/layer-motion');

const STORAGE_KEY = 'milo_suoyin_draft_v1';
const MAX_CHARS = 60000;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const RENDER_DEBOUNCE = 220;
const PERSIST_DELAY = 350;
// 本页只开放 1–6 栏（引擎 LIMITS.cols 上限 12 不放出，走极端密度进阶再说）
const COL_CHOICES = [1, 2, 3, 4, 5, 6];
const STEP_SIZE = { fs: 0.5, lh: 0.1, margin: 0.1, gap: 0.1 };
const KEEP_TEMP_FILES = 2;

function countOf(text) {
  return L.countChars(L.normalizeText(text || ''));
}

function normalizeOne(key, value, baseFs) {
  const v = Number(value);
  if (!Number.isFinite(v)) return null;
  if (key === 'fs') return L.snapHalf(L.clamp(v, L.LIMITS.fs[0], L.LIMITS.fs[1]));
  if (key === 'lh') {
    const floor = L.minReadableLh(baseFs != null ? baseFs : L.LIMITS.lh[0]);
    return L.round(L.clamp(v, floor, L.LIMITS.lh[1]), 1);
  }
  if (key === 'margin') return L.round(L.clamp(v, L.LIMITS.margin[0], L.LIMITS.margin[1]), 2);
  if (key === 'gap') return L.round(L.clamp(v, L.LIMITS.gap[0], L.LIMITS.gap[1]), 2);
  return null;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatStamp(date) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}`;
}

function cleanupOldTempDocx() {
  try {
    const dir = wx && wx.env && wx.env.USER_DATA_PATH;
    const fsm = wx && typeof wx.getFileSystemManager === 'function' ? wx.getFileSystemManager() : null;
    if (!dir || !fsm || typeof fsm.readdirSync !== 'function') return;
    const names = fsm.readdirSync(dir)
      .filter((name) => /^suoyin-\d+\.docx$/.test(name))
      .sort();
    if (names.length <= KEEP_TEMP_FILES) return;
    const toRemove = names.slice(0, names.length - KEEP_TEMP_FILES);
    for (const name of toRemove) {
      try {
        fsm.unlinkSync(`${dir}/${name}`);
      } catch (_) {}
    }
  } catch (_) {}
}

Page({
  // 允许转发给朋友：微信默认关闭，页面必须定义处理函数才会亮起（微信硬规则）；转发一律落到首页。
  onShareAppMessage() {
    return { title: '手机上传文件，宿舍轻松打印', path: '/pages/home/home' };
  },
  data: {
    /* 输入区 */
    text: '',
    hasRawText: false,
    maxCharsText: '60,000',
    charCount: '0',
    overLimit: false,
    alert: '',
    importing: false,
    editorOpen: false,

    /* 参数区 */
    autoFit: false,
    colsChoices: COL_CHOICES,
    baseCols: L.DEFAULT_CFG.cols,
    fsLabel: L.fmtNum(L.DEFAULT_CFG.fs),
    lhLabel: L.fmtNum(L.DEFAULT_CFG.lh),
    lhAtMin: false,
    marginLabel: L.fmtNum(L.DEFAULT_CFG.margin),
    gapLabel: L.fmtNum(L.DEFAULT_CFG.gap),

    /* 预览 */
    hasText: false,
    pageCount: 0,
    currentPage: 1,
    pageIndicator: '第 1 / 1 页',
    pageSummary: '',
    resultNote: '',
    rendering: false,
    error: '',

    /* 画布与缩放 */
    pageW: Math.round(L.PAGE.W),
    pageH: Math.round(L.PAGE.H),
    zoom: 1,
    zoomPercent: '100%',
    stageW: Math.round(L.PAGE.W),
    stageH: Math.round(L.PAGE.H),
    innerW: Math.round(L.PAGE.W),
    scrollerH: Math.round(L.PAGE.H + 24),
    canZoomIn: true,
    canZoomOut: true,

    /* 放大查看整页（全屏遮罩） */
    fullOpen: false,
    fullZoom: 1,
    fullPercent: '100%',
    fullStageW: 794,
    fullStageH: 1123,
    fullCanIn: true,
    fullCanOut: true,

    /* 去打印 / 导出文件 */
    printing: false,
    exporting: false,
  },

  /* ------------------------------------------------------------------------
     生命周期
     ------------------------------------------------------------------------ */

  onLoad() {
    this.windowWidth = 375;
    this.windowHeight = 667;
    this.previewWidth = 300;
    this.zoomMode = 'fit';
    this.zoom = 1;
    this.fullZoomMode = 'fit';
    this.fullZoom = 1;
    this.resolvers = {};
    this.measureCanvas = null;
    this.measureCtx = null;
    this.pages = [];
    this.layoutInfo = null;
    this.pageIndex = 0;
    this.normalizedText = '';
    this.dirty = false;
    this.renderTimer = null;
    this.saveTimer = null;

    try {
      const info = typeof wx.getWindowInfo === 'function' ? wx.getWindowInfo() : wx.getSystemInfoSync();
      this.windowWidth = info.windowWidth || 375;
      this.windowHeight = info.windowHeight || 667;
    } catch (err) {
      this.windowWidth = 375;
      this.windowHeight = 667;
    }
    // 页面左右 48rpx + 预览卡内衬 32rpx×2
    const rpx = this.windowWidth / 750;
    this.previewWidth = this.windowWidth - (48 + 32) * 2 * rpx;

    let restored = null;
    try {
      const saved = wx.getStorageSync(STORAGE_KEY);
      if (saved && typeof saved.text === 'string') {
        const base = L.normalizeCfg(saved.base);
        base.lh = L.safeLhForFs(base.fs, base.lh);
        restored = {
          text: saved.text,
          base,
          autoFit: Boolean(saved.autoFit),
        };
      }
    } catch (err) {
      restored = null;
    }
    if (!restored) {
      restored = { text: '', base: L.normalizeCfg(L.DEFAULT_CFG), autoFit: false };
    }

    this.rawText = restored.text;
    this.base = restored.base;
    this.autoFit = restored.autoFit;

    const count = countOf(this.rawText);
    this.setData({
      text: this.rawText,
      hasRawText: Boolean(this.rawText.length),
      charCount: L.fmtInt(count),
      overLimit: count > MAX_CHARS,
      autoFit: this.autoFit,
      baseCols: this.base.cols,
      fsLabel: L.fmtNum(this.base.fs),
      lhLabel: L.fmtNum(this.base.lh),
      lhAtMin: this.base.lh <= L.minReadableLh(this.base.fs) + 1e-9,
      marginLabel: L.fmtNum(this.base.margin),
      gapLabel: L.fmtNum(this.base.gap),
      pageW: Math.round(L.PAGE.W),
      pageH: Math.round(L.PAGE.H),
    });
    this.updateZoomView(true);
  },

  onReady() {
    this.beginRender();
    this.measurePreviewWidth();
  },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().updateTabBar();
    }
    Layers.syncTabs(this);
  },

  onHide() {
    this.persistNow();
  },

  onUnload() {
    clearTimeout(this.renderTimer);
    clearTimeout(this.saveTimer);
    Layers.dispose(this);
    this.persistNow();
  },

  onResize(res) {
    const size = res && res.size;
    if (!size || !size.windowWidth) return;
    this.windowWidth = size.windowWidth;
    if (size.windowHeight) this.windowHeight = size.windowHeight;
    const rpx = this.windowWidth / 750;
    this.previewWidth = this.windowWidth - (48 + 32) * 2 * rpx;
    this.measurePreviewWidth();
  },

  /* ------------------------------------------------------------------------
     输入区
     ------------------------------------------------------------------------ */

  onInput(e) {
    const value = e.detail.value || '';
    this.rawText = value;
    this.dirty = true;
    const count = countOf(value);
    this.setData({
      hasRawText: Boolean(value.length),
      charCount: L.fmtInt(count),
      overLimit: count > MAX_CHARS,
      alert: '',
    });
    this.persistSoon();
    this.scheduleRender(RENDER_DEBOUNCE);
  },

  onClearText() {
    if (!this.rawText) return;
    const doClear = () => {
      this.rawText = '';
      this.dirty = true;
      this.pageIndex = 0;
      this.setData({
        text: '',
        hasRawText: false,
        charCount: '0',
        overLimit: false,
        alert: '',
      });
      this.persistNow();
      this.beginRender();
    };
    if (countOf(this.rawText) > 50) {
      wx.showModal({
        title: '清空文字',
        content: '确定清空当前全部文字吗？',
        confirmText: '清空',
        confirmColor: '#B5372B',
        success: (res) => {
          if (res && res.confirm) doClear();
        },
      });
      return;
    }
    doClear();
  },

  onChooseFile() {
    if (this.data.importing) return;
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      extension: ['docx', 'txt', 'md'],
      success: (res) => {
        const file = res.tempFiles && res.tempFiles[0];
        if (!file) return;
        if (file.size > MAX_FILE_BYTES) {
          this.setData({ alert: '文件超过 10 MB，请拆分后再导入。' });
          return;
        }
        this.setData({ importing: true });
        const fileName = file.name || '未命名文件';
        wx.getFileSystemManager().readFile({
          filePath: file.path,
          success: (r) => {
            let result;
            try {
              result = extractFileText(fileName, new Uint8Array(r.data));
            } catch (err) {
              this.setData({
                importing: false,
                alert: err && err.message ? err.message : '文件内容没有读取出来，请重试。',
              });
              return;
            }
            this.applyImportedText(L.normalizeText(result.text || ''), result.format);
          },
          fail: () => {
            this.setData({ importing: false, alert: '文件读取失败，请重试。' });
          },
        });
      },
      fail: (err) => {
        const msg = (err && err.errMsg) || '';
        if (msg.indexOf('cancel') >= 0) return;
        this.setData({ alert: '没有选到文件，请重试。' });
      },
    });
  },

  applyImportedText(text, format) {
    this.rawText = text;
    this.dirty = true;
    this.pageIndex = 0;
    const count = countOf(text);
    this.setData({
      importing: false,
      text,
      hasRawText: Boolean(text.length),
      charCount: L.fmtInt(count),
      overLimit: count > MAX_CHARS,
      alert: '',
    });
    this.persistSoon();
    this.beginRender();
    wx.showToast({
      title: format === 'docx' ? '已导入 Word 文档' : '已导入文本文件',
      icon: 'none',
      duration: 1600,
    });
  },

  onDismissAlert() {
    this.setData({ alert: '' });
  },

  /* ------------------------------------------------------------------------
     参数区
     ------------------------------------------------------------------------ */

  onAutoFitToggle() {
    this.autoFit = !this.autoFit;
    this.dirty = true;
    const patch = { autoFit: this.autoFit, alert: '' };
    // 关掉压到一页：立刻恢复显示手动基准值
    if (!this.autoFit) {
      patch.fsLabel = L.fmtNum(this.base.fs);
      patch.lhLabel = L.fmtNum(this.base.lh);
      patch.lhAtMin = this.base.lh <= L.minReadableLh(this.base.fs) + 1e-9;
    }
    this.setData(patch);
    this.scheduleRender(60);
  },

  onTapCols(e) {
    const n = Math.round(Number(e.currentTarget.dataset.n));
    if (!Number.isFinite(n) || n === this.base.cols) return;
    if (n < L.LIMITS.cols[0] || n > COL_CHOICES[COL_CHOICES.length - 1]) return;
    this.base.cols = n;
    this.dirty = true;
    this.setData({ baseCols: n, alert: '' });
    this.scheduleRender(RENDER_DEBOUNCE);
  },

  onStepTap(e) {
    const key = e.currentTarget.dataset.key;
    const dir = e.currentTarget.dataset.dir === 'plus' ? 1 : -1;
    if (!STEP_SIZE[key]) return;
    // 压到一页开着时，字号/行距由引擎决定，手动值忽略（与源小程序语义一致）
    if ((key === 'fs' || key === 'lh') && this.autoFit) return;
    const next = normalizeOne(key, Number(this.base[key]) + dir * STEP_SIZE[key], this.base.fs);
    if (next === null || next === this.base[key]) return;
    this.base[key] = next;
    this.dirty = true;
    const patch = { alert: '' };
    if (key === 'fs') {
      patch.fsLabel = L.fmtNum(next);
      // 调大字号时若行距小于新字号，自动按比例抬高行距，防止字行切头重叠
      const nextLh = L.safeLhForFs(next, this.base.lh);
      if (nextLh !== this.base.lh) {
        this.base.lh = nextLh;
        patch.lhLabel = L.fmtNum(nextLh);
      }
      patch.lhAtMin = this.base.lh <= L.minReadableLh(this.base.fs) + 1e-9;
    }
    if (key === 'lh') {
      patch.lhLabel = L.fmtNum(next);
      patch.lhAtMin = this.base.lh <= L.minReadableLh(this.base.fs) + 1e-9;
    }
    if (key === 'margin') patch.marginLabel = L.fmtNum(next);
    if (key === 'gap') patch.gapLabel = L.fmtNum(next);
    this.setData(patch);
    this.scheduleRender(RENDER_DEBOUNCE);
  },

  /* ------------------------------------------------------------------------
     排版
     ------------------------------------------------------------------------ */

  getResolver(fontKey) {
    if (!this.resolvers) this.resolvers = {};
    if (this.resolvers[fontKey]) return this.resolvers[fontKey];

    let measureEm = null;
    try {
      if (typeof wx.createOffscreenCanvas === 'function') {
        if (!this.measureCtx) {
          this.measureCanvas = wx.createOffscreenCanvas({ type: '2d', width: 64, height: 64 });
          this.measureCtx = this.measureCanvas.getContext('2d');
        }
        const ctx = this.measureCtx;
        const fontCss = L.FONTS[fontKey].css;
        measureEm = (ch) => {
          ctx.font = `400 100px ${fontCss}`;
          return ctx.measureText(ch).width / 100;
        };
      }
    } catch (err) {
      measureEm = null;
    }

    // 没有 Canvas 时 layout.js 内部退回保守的字符宽度估算
    const resolver = L.createResolver(measureEm);
    this.resolvers[fontKey] = resolver;
    return resolver;
  },

  scheduleRender(delay) {
    clearTimeout(this.renderTimer);
    this.renderTimer = setTimeout(() => this.beginRender(), delay == null ? RENDER_DEBOUNCE : delay);
  },

  beginRender() {
    clearTimeout(this.renderTimer);
    this.setData({ rendering: true, error: '' });
    this.renderTimer = setTimeout(() => this.doRender(), 20);
  },

  doRender() {
    clearTimeout(this.renderTimer);
    this.persistSoon();
    const text = L.normalizeText(this.rawText || '');
    this.normalizedText = text;
    const overLimit = countOf(text) > MAX_CHARS;

    // 空 / 超上限：不排版（超限是安全兜底，不是故障）
    if (!text.trim() || overLimit) {
      this.pages = [];
      this.layoutInfo = null;
      this.pageIndex = 0;
      this.dirty = false;
      this.setData({
        hasText: Boolean(text.trim()),
        pageCount: 0,
        currentPage: 1,
        pageIndicator: '第 1 / 1 页',
        pageSummary: '',
        resultNote: '',
        rendering: false,
        error: '',
        overLimit,
      });
      return;
    }

    try {
      const base = L.normalizeCfg(this.base);
      base.lh = L.safeLhForFs(base.fs, base.lh);
      this.base = base;
      const resolver = this.getResolver(base.fontKey);

      let info;
      if (this.autoFit) {
        info = L.autoFit(text, base, resolver, 1);
      } else {
        const res = L.layout(text, base, resolver, Infinity);
        info = {
          cfg: base,
          pages: res.pages,
          geometry: res.geometry,
          fitted: false,
          shrunk: false,
          minLimited: false,
        };
      }

      const cfg = info.cfg;
      const pageCount = info.pages.length;
      if (!pageCount) {
        this.pages = [];
        this.layoutInfo = null;
        this.pageIndex = 0;
        this.dirty = false;
        this.setData({
          hasText: false,
          pageCount: 0,
          currentPage: 1,
          pageIndicator: '第 1 / 1 页',
          pageSummary: '',
          resultNote: '',
          rendering: false,
          error: '',
          overLimit: false,
        });
        return;
      }

      this.pages = info.pages;
      this.layoutInfo = { cfg, geo: info.geometry, minLimited: Boolean(info.minLimited) };
      this.pageIndex = Math.max(0, Math.min(this.pageIndex || 0, pageCount - 1));
      const currentPage = this.pageIndex + 1;
      this.dirty = false;

      let resultNote = '';
      if (this.autoFit) {
        if (info.fitted) {
          resultNote = info.shrunk
            ? `字号从 ${L.fmtNum(base.fs)} pt 缩到 ${L.fmtNum(cfg.fs)} pt，压进一页。`
            : '当前字号正好装进一页。';
        } else {
          resultNote = `已到最小字号，共 ${pageCount} 页。删一点文字或加一栏，还能更少。`;
        }
      } else if (pageCount === 1) {
        resultNote = '当前参数正好一页。';
      } else {
        resultNote = `按当前参数排成 ${pageCount} 页；打开「压到一页」可自动缩字号。`;
      }

      this.setData({
        hasText: true,
        pageCount,
        currentPage,
        pageIndicator: `第 ${currentPage} / ${pageCount} 页`,
        pageSummary: `${pageCount} 页 · ${L.fmtNum(cfg.fs)} pt · ${cfg.cols} 栏`,
        resultNote,
        rendering: false,
        error: '',
        overLimit: false,
        baseCols: cfg.cols,
        fsLabel: this.autoFit ? L.fmtNum(cfg.fs) : L.fmtNum(base.fs),
        lhLabel: this.autoFit ? L.fmtNum(cfg.lh) : L.fmtNum(base.lh),
        lhAtMin: base.lh <= L.minReadableLh(base.fs) + 1e-9,
        marginLabel: L.fmtNum(base.margin),
        gapLabel: L.fmtNum(base.gap),
      }, () => {
        wx.nextTick(() => this.drawPage());
        this.measurePreviewWidth();
      });
    } catch (err) {
      this.pages = [];
      this.layoutInfo = null;
      this.pageIndex = 0;
      this.dirty = false;
      this.setData({
        hasText: false,
        pageCount: 0,
        currentPage: 1,
        pageIndicator: '第 1 / 1 页',
        pageSummary: '',
        resultNote: '',
        rendering: false,
        overLimit: false,
        error: err && err.message ? err.message : '排版没有完成，请重试。',
      });
    }
  },

  onRetry() {
    this.beginRender();
  },

  flushIfDirty() {
    if (this.dirty) {
      clearTimeout(this.renderTimer);
      this.doRender();
    }
  },

  /* ------------------------------------------------------------------------
     Canvas 预览（只绘当前页）
     ------------------------------------------------------------------------ */

  drawPage(attempt) {
    const tries = attempt || 0;
    if (!this.pages || !this.pages.length || !this.layoutInfo) return;
    const page = this.pages[this.pageIndex];
    if (!page) return;

    wx.nextTick(() => {
      const query = wx.createSelectorQuery().in(this);
      query.select('#previewCanvas').fields({ node: true });
      const runQuery = query.exec.bind(query);
      runQuery((res) => {
        const item = res && res[0];
        const node = item && item.node;
        if (!node) {
          if (tries < 3) setTimeout(() => this.drawPage(tries + 1), 50);
          return;
        }
        this.paintPage(node, page);
      });
    });
  },

  paintPage(canvas, page) {
    const info = this.layoutInfo;
    if (!info || !canvas) return;
    const cfg = info.cfg;
    const geo = info.geo;
    const S = 2;
    const W = L.PAGE.W;
    const H = L.PAGE.H;

    canvas.width = Math.round(W * S);
    canvas.height = Math.round(H * S);
    const ctx = canvas.getContext('2d');
    ctx.scale(S, S);

    // 纸张内容：白纸黑字，深浅色模式下都按纸面原样显示
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, W, H);

    ctx.fillStyle = '#000000';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.font = `400 ${geo.fsPx}px ${L.FONTS[cfg.fontKey].css}`;

    for (let c = 0; c < page.cols.length; c += 1) {
      const lines = page.cols[c];
      if (!lines || !lines.length) continue;
      const x = geo.marginPx + c * (geo.colW + geo.gapPx);
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, geo.marginPx - 1, geo.colW + 0.5, geo.colH + 2);
      ctx.clip();
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (!line) continue;
        const y = geo.marginPx + (i + 0.5) * geo.lhPx;
        ctx.fillText(line, x, y);
      }
      ctx.restore();
    }
  },

  onPrevPage() {
    if (this.data.currentPage <= 1) return;
    this.goPage(this.data.currentPage - 1);
  },

  onNextPage() {
    if (this.data.currentPage >= this.data.pageCount) return;
    this.goPage(this.data.currentPage + 1);
  },

  goPage(page) {
    this.pageIndex = page - 1;
    this.setData({
      currentPage: page,
      pageIndicator: `第 ${page} / ${this.data.pageCount} 页`,
    }, () => {
      wx.nextTick(() => {
        this.drawPage();
        if (this.data.fullOpen) this.drawFullPage();
      });
    });
  },

  /* ------------------------------------------------------------------------
     缩放（transform scale + 适应宽度）
     ------------------------------------------------------------------------ */

  updateZoomView(fit, nextZoom) {
    let zRaw;
    if (fit) {
      zRaw = Number.isFinite(this.previewWidth) && this.previewWidth > 40
        ? (this.previewWidth - 24) / L.PAGE.W
        : (this.windowWidth * 0.78) / L.PAGE.W;
      this.zoomMode = 'fit';
    } else {
      zRaw = Number.isFinite(nextZoom) ? nextZoom : this.zoom;
      this.zoomMode = 'manual';
    }
    const z = Math.round(L.clamp(zRaw, 0.2, 3) * 1000) / 1000;
    this.zoom = z;

    const stageW = L.round(L.PAGE.W * z, 2);
    const stageH = L.round(L.PAGE.H * z, 2);
    this.setData({
      zoom: z,
      zoomPercent: `${Math.round(z * 100)}%`,
      stageW,
      stageH,
      innerW: Math.max(stageW + 24, Math.round(this.previewWidth)),
      scrollerH: Math.round(stageH + 24),
      canZoomIn: z < 2.999,
      canZoomOut: z > 0.21,
    });
  },

  onZoomIn() {
    this.updateZoomView(false, this.zoom + 0.25);
  },

  onZoomOut() {
    this.updateZoomView(false, this.zoom - 0.25);
  },

  onZoomFit() {
    this.updateZoomView(true);
  },

  /* ------------------------------------------------------------------------
     放大查看整页 / 放大编辑（全屏遮罩）
     ------------------------------------------------------------------------ */

  measurePreviewWidth() {
    const query = wx.createSelectorQuery().in(this);
    query.select('.sy-stage-wrap').boundingClientRect((rect) => {
      if (rect && rect.width > 40) {
        this.previewWidth = rect.width;
        if (this.zoomMode === 'fit') this.updateZoomView(true);
      }
    });
    const runQuery = query.exec.bind(query);
    runQuery(() => {});
  },

  onOpenFull() {
    if (!this.data.hasText || !this.data.pageCount) return;
    this.setData({ fullOpen: true });
    Layers.syncTabs(this);
    wx.nextTick(() => { this.fitFull(); this.drawFullPage(); });
  },

  onCloseFull() {
    this.setData({ fullOpen: false });
    Layers.syncTabs(this);
  },

  onOpenEditor() {
    // 同步最新 rawText 到 data.text，防止打开放大编辑框时丢掉刚输入的内容
    this.setData({
      text: this.rawText || '',
      editorOpen: true,
    });
    Layers.syncTabs(this);
  },

  onCloseEditor() {
    // 关闭时把最新 rawText 写回 data.text，让主输入框与放大框始终一致
    this.setData({
      text: this.rawText || '',
      hasRawText: Boolean((this.rawText || '').length),
      editorOpen: false,
    });
    Layers.syncTabs(this);
    this.persistNow();
    if (this.dirty) this.beginRender();
  },

  noopTap() {},

  fitFull() {
    const maxW = Math.max(240, this.windowWidth - 24);
    const maxH = Math.max(320, (this.windowHeight || 667) - 90);
    this.fullZoom = Math.round(L.clamp(Math.min(maxW / L.PAGE.W, maxH / L.PAGE.H), 0.2, 3) * 1000) / 1000;
    this.syncFullView();
  },

  syncFullView() {
    const z = this.fullZoom;
    this.setData({
      fullZoom: z,
      fullPercent: `${Math.round(z * 100)}%`,
      fullStageW: L.round(L.PAGE.W * z, 2),
      fullStageH: L.round(L.PAGE.H * z, 2),
      fullCanIn: z < 2.999,
      fullCanOut: z > 0.21,
    });
  },

  onFullZoomIn() {
    this.fullZoom = Math.round(L.clamp((Number.isFinite(this.fullZoom) ? this.fullZoom : 1) + 0.25, 0.2, 3) * 1000) / 1000;
    this.syncFullView();
  },

  onFullZoomOut() {
    this.fullZoom = Math.round(L.clamp((Number.isFinite(this.fullZoom) ? this.fullZoom : 1) - 0.25, 0.2, 3) * 1000) / 1000;
    this.syncFullView();
  },

  onFullFit() {
    this.fitFull();
  },

  onFullPrev() {
    if (this.data.currentPage > 1) this.goPage(this.data.currentPage - 1);
  },

  onFullNext() {
    if (this.data.currentPage < this.data.pageCount) this.goPage(this.data.currentPage + 1);
  },

  drawFullPage(attempt) {
    const tries = attempt || 0;
    if (!this.pages || !this.pages.length || !this.layoutInfo) return;
    const page = this.pages[this.pageIndex];
    if (!page) return;
    wx.nextTick(() => {
      const query = wx.createSelectorQuery().in(this);
      query.select('#fullCanvas').fields({ node: true });
      const runQuery = query.exec.bind(query);
      runQuery((res) => {
        const node = res && res[0] && res[0].node;
        if (!node) {
          if (tries < 3) setTimeout(() => this.drawFullPage(tries + 1), 60);
          return;
        }
        this.paintPage(node, page);
      });
    });
  },

  /* ------------------------------------------------------------------------
     生成本地 Word（导出与去打印共用）
     ------------------------------------------------------------------------ */

  generateDocxFile(busyKey, onDone) {
    if (this.data.printing || this.data.exporting || this.data.overLimit) return;
    this.flushIfDirty();
    if (!this.layoutInfo || !this.pages || !this.pages.length) {
      wx.showToast({ title: '先放入文字', icon: 'none' });
      return;
    }

    this.setData({ [busyKey]: true });
    const resetBusy = () => this.setData({ [busyKey]: false });
    setTimeout(() => {
      try {
        cleanupOldTempDocx();
        const bytes = buildDocx(this.normalizedText, this.layoutInfo.cfg);
        const fileName = `缩印_${formatStamp(new Date())}.docx`;
        const filePath = `${wx.env.USER_DATA_PATH}/suoyin-${Date.now()}.docx`;
        const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

        wx.getFileSystemManager().writeFile({
          filePath,
          data: buffer,
          success: () => {
            let size = bytes.length;
            try {
              size = wx.getFileSystemManager().statSync(filePath).size;
            } catch (err) {
              // 个别机型 stat 失败时退回生成字节的真实长度
            }
            onDone({ filePath, fileName, size }, resetBusy);
          },
          fail: () => {
            resetBusy();
            wx.showToast({ title: '写入文件失败，请重试', icon: 'none' });
          },
        });
      } catch (err) {
        resetBusy();
        wx.showToast({ title: '生成 Word 失败，请重试', icon: 'none' });
      }
    }, 30);
  },

  /* ------------------------------------------------------------------------
     导出文件：生成本地 Word → 调微信转发/文件传输助手；不支持或失败时回退到预览菜单
     ------------------------------------------------------------------------ */

  onExportTap() {
    this.generateDocxFile('exporting', ({ filePath, fileName }, resetBusy) => {
      const openFallback = () => {
        if (typeof wx.openDocument !== 'function') {
          resetBusy();
          wx.showToast({ title: '当前微信版本暂不支持导出，请更新后重试', icon: 'none' });
          return;
        }
        wx.openDocument({
          filePath,
          fileType: 'docx',
          showMenu: true,
          success: () => { resetBusy(); },
          fail: () => {
            resetBusy();
            wx.showToast({ title: '打开文件失败，请重试', icon: 'none' });
          },
        });
      };

      if (typeof wx.shareFileMessage !== 'function') {
        openFallback();
        return;
      }
      wx.shareFileMessage({
        filePath,
        fileName,
        success: () => { resetBusy(); },
        fail: (err) => {
          const msg = String((err && err.errMsg) || '').toLowerCase();
          if (msg.includes('cancel')) {
            resetBusy();
            return;
          }
          openFallback();
        },
      });
    });
  },

  /* ------------------------------------------------------------------------
     去打印：生成 Word → 交给首页（globalData.suoyinHandoff）→ 切回打印 Tab
     ------------------------------------------------------------------------ */

  onPrintTap() {
    this.generateDocxFile('printing', ({ filePath, fileName, size }, resetBusy) => {
      const app = getApp();
      if (app && app.globalData) {
        app.globalData.suoyinHandoff = { filePath, fileName, size };
      }
      resetBusy();
      wx.switchTab({
        url: '/pages/home/home',
        fail: () => {
          wx.navigateBack({ fail: () => {} });
        },
      });
    });
  },

  /* ------------------------------------------------------------------------
     本地草稿
     ------------------------------------------------------------------------ */

  persistSoon() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.persistNow(), PERSIST_DELAY);
  },

  persistNow() {
    try {
      wx.setStorageSync(STORAGE_KEY, {
        text: this.rawText || '',
        base: this.base,
        autoFit: this.autoFit,
      });
    } catch (err) {
      // 存储配额不足 / 隐私模式：排版和打印照常
    }
  },
});
