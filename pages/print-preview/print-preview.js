const app = getApp();
const Backend = require('../../utils/backend');
const Quote = require('../../shared/quote');
const PagePicker = require('../../utils/page-picker');

const THUMB_BATCH = 12;
const THUMB_FIRST_BATCH = 6;
const THUMB_WIDTH = 260;
// 部分单面相关提示
const OUT_OF_RANGE_SIDE_ERR = '所填单面页码不在当前选印页范围内';

Page({
  // 允许转发给朋友：微信默认关闭，页面必须定义处理函数才会亮起（微信硬规则）；转发一律落到首页。
  onShareAppMessage() {
    return { title: '手机上传文件，宿舍轻松打印', path: '/pages/home/home' };
  },
  data: {
    files: [],
    activeIndex: 0,
    file: null,
    totalPages: 0,
    visibleCount: 0,
    remainingPages: 0,
    selectedPages: [],
    selectedCount: 0,
    isAllSelected: true,
    rangeMode: 'all',
    rangeFrom: '1',
    rangeTo: '1',
    customRange: '',
    rangeError: '',
    colorMode: 'black',
    colorPages: [],
    colorPagesInput: '',
    colorError: '',
    // 打印方式与「打印颜色」对称：duplex 全部双面 / single 全部单面 / partial 部分单面（singleSidedPages 列出的页单面，其余双面）
    sideMode: 'duplex',
    singleSidedPages: [],
    singleSidedPagesInput: '',
    sideError: '',
    sideLabelText: '双面',
    galleryView: 'page',
    sheetViewAvailable: false,
    sheetGroups: [],
    droppedCards: [],
    copies: 1,
    partialColorSupported: true,
    colorSuggestion: '',
    colorSuggestionMode: '',
    colorSuggestionDismissed: false,
    pageCards: [],
    thumbsLoading: false,
    thumbsFallback: false,
    thumbsHint: '',
    showDrawer: false,
    zoomPage: null,
    rangeLabel: '全部页',
    colorLabel: '黑白',
    sheetsCount: 0,
    priceStr: '—',
    canConfirm: true,
    opening: false,
    previewError: ''
  },

  onLoad() {
    const single = app && app.globalData && app.globalData.printPreviewFile ? { ...app.globalData.printPreviewFile } : null;
    const rawList = app && app.globalData && Array.isArray(app.globalData.printPreviewFiles) && app.globalData.printPreviewFiles.length
      ? app.globalData.printPreviewFiles.map(x => ({ ...x }))
      : (single ? [single] : []);
    if (!rawList.length) {
      this.setData({ file: null, previewError: '文件引用已失效，请返回重新选择预览。' });
      return;
    }
    const idx = single ? Math.max(0, rawList.findIndex(x => x.id === single.id)) : 0;
    this._thumbCache = (app && app.globalData && (app.globalData._pdfThumbCache = app.globalData._pdfThumbCache || {})) || {};
    this._inflightThumbs = {};
    this._changes = {};
    this.setData({
      files: rawList,
      activeIndex: idx,
      partialColorSupported: true
    });
    this._loadFileState(idx);
    this._loadInitialThumbnails();
  },

  onReady() {},

  _thumbKey(file) {
    return file && file.uploadId && file.printPdfSha256 ? `${file.uploadId}:${file.printPdfSha256}` : '';
  },

  _loadFileState(index) {
    const files = this.data.files || [];
    const file = files[index] || null;
    if (!file) return;
    const synced = PagePicker.syncFromFile(file);
    const visibleCount = Math.min(synced.totalPages, THUMB_BATCH);
    this.setData({
      activeIndex: index,
      file,
      totalPages: synced.totalPages,
      visibleCount,
      remainingPages: Math.max(0, synced.totalPages - visibleCount),
      selectedPages: synced.selectedPages,
      selectedCount: synced.selectedCount,
      isAllSelected: synced.isAll,
      rangeMode: synced.rangeMode,
      rangeFrom: synced.rangeFrom,
      rangeTo: synced.rangeTo,
      customRange: synced.customRange,
      rangeError: synced.rangeError,
      colorMode: synced.colorMode,
      colorPages: synced.colorPages,
      colorPagesInput: synced.colorPagesInput,
      colorError: '',
      colorSuggestion: file.colorSuggestion || '',
      colorSuggestionMode: file.colorSuggestionMode || '',
      colorSuggestionDismissed: !!file.colorSuggestionDismissed,
      sideMode: synced.sideMode,
      singleSidedPages: synced.singleSidedPages,
      singleSidedPagesInput: synced.singleSidedPagesInput,
      sideError: '',
      galleryView: 'page',
      copies: Number(file.copies) || 1,
      showDrawer: false,
      zoomPage: null,
      previewError: '',
      thumbsFallback: false,
      thumbsHint: ''
    });
    this._refreshComputed();
  },

  _refreshComputed(persist = false) {
    const d = this.data;
    const file = d.file;
    if (!file) return;
    const total = d.totalPages;
    const selectedPages = d.selectedPages || [];
    const selectedCount = selectedPages.length;
    const isAllSelected = total > 0 && selectedCount === total;
    const compressedRange = isAllSelected ? '' : PagePicker.compressPages(selectedPages);
    const activeColorPages = (d.colorPages || []).filter(p => selectedPages.includes(p));
    const colorPagesStr = d.colorMode === 'partial' ? PagePicker.compressPages(activeColorPages) : '';
    const activeSinglePages = (d.singleSidedPages || []).filter(p => selectedPages.includes(p));
    const singlePagesStr = d.sideMode === 'partial' ? PagePicker.compressPages(activeSinglePages) : '';

    const EMPTY_RANGE_ERR = '请至少选择 1 页要打印的页面';
    const EMPTY_COLOR_ERR = '请点选或填写彩色页码，或改回黑白';
    const OUT_OF_RANGE_COLOR_ERR = '所填彩色页码不在当前选印页范围内';
    let priceStr = '—', sheetsCount = 0, canConfirm = false;
    let rangeError = d.rangeError === EMPTY_RANGE_ERR ? '' : d.rangeError;
    let colorError = (d.colorError === EMPTY_COLOR_ERR || d.colorError === OUT_OF_RANGE_COLOR_ERR) ? '' : d.colorError;
    // 部分单面允许暂不填页码（等同全部双面）；填了却全部落在选印页之外才报错，口径与彩色页码一致。
    let sideError = d.sideError === OUT_OF_RANGE_SIDE_ERR ? '' : d.sideError;
    if (!rangeError && total > 0 && selectedCount === 0) rangeError = EMPTY_RANGE_ERR;
    if (!colorError && d.colorMode === 'partial' && !colorPagesStr) {
      colorError = (selectedCount > 0 && (d.colorPages || []).length > 0) ? OUT_OF_RANGE_COLOR_ERR : EMPTY_COLOR_ERR;
    }
    if (!sideError && d.sideMode === 'partial' && (d.singleSidedPages || []).length && !activeSinglePages.length) sideError = OUT_OF_RANGE_SIDE_ERR;
    const updatedFile = {
      ...file,
      printRange: rangeError ? (d.rangeMode === 'custom' ? d.customRange : compressedRange) : compressedRange,
      color: d.colorMode === 'color',
      partialColor: d.colorMode === 'partial',
      colorPages: d.colorMode === 'partial' ? (colorError ? d.colorPagesInput : colorPagesStr) : '',
      partialSingle: d.sideMode === 'partial',
      doubleSided: d.sideMode !== 'single',
      singleSidedPages: d.sideMode === 'partial' ? (sideError ? d.singleSidedPagesInput : singlePagesStr) : '',
      copies: Math.max(1, Math.min(Quote.MAX_COPIES, Number(d.copies) || 1)),
      colorSuggestion: d.colorSuggestion || '',
      colorSuggestionMode: d.colorSuggestionMode || '',
      colorSuggestionDismissed: !!d.colorSuggestionDismissed
    };
    if (!rangeError && !colorError && !sideError && total > 0 && selectedCount > 0) {
      try {
        const s = Quote.summarizeFile(updatedFile);
        if (s && s.priceCents !== null) {
          priceStr = (s.priceCents / 100).toFixed(2);
          sheetsCount = s.totalSheets || 0;
          canConfirm = true;
          updatedFile.summary = s;
          updatedFile.priceStr = priceStr;
          updatedFile.printPages = s.selectedPages;
        }
      } catch (err) {
        rangeError = err.message || '打印参数无效';
      }
    }

    const thumbMap = (this._thumbCache && this._thumbCache[this._thumbKey(file)]) || {};
    const pageCards = PagePicker.buildPageCards(total, d.visibleCount, selectedPages, d.colorMode, activeColorPages, thumbMap, d.sideMode, activeSinglePages);
    const rangeLabel = !selectedCount ? '未选页码' : (isAllSelected ? `全部 ${total} 页` : `第 ${compressedRange} 页`);
    const colorLabel = d.colorMode === 'color' ? '全部彩色' : d.colorMode === 'partial' ? (colorPagesStr ? `部分彩(第${colorPagesStr}页)` : '部分彩色') : '黑白';
    const sideLabelText = PagePicker.sideLabel(d.sideMode, activeSinglePages, selectedCount > 0 && activeSinglePages.length === selectedCount);
    // 「按纸张看」只在双面 / 部分单面且 ≥ 2 页时有意义（全部单面时每页本来就是一张纸）。
    const sheetViewAvailable = d.sideMode !== 'single' && total >= 2;
    const galleryView = sheetViewAvailable ? d.galleryView : 'page';
    const gallery = this._buildSheetView(galleryView, updatedFile, pageCards);

    const files = (d.files || []).map((item, i) => {
      if (i !== d.activeIndex) return item;
      return { ...updatedFile, _tabMeta: selectedCount ? (isAllSelected ? `全部${total}页` : `${selectedCount}/${total}页`) : '未选' };
    });

    const zoomPage = d.zoomPage ? pageCards.find(c => c.num === d.zoomPage.num) || null : null;

    this.setData({
      file: updatedFile,
      files,
      selectedCount,
      isAllSelected,
      pageCards,
      rangeLabel,
      colorLabel,
      sideLabelText,
      rangeError,
      colorError,
      sideError,
      sheetsCount,
      priceStr,
      canConfirm,
      zoomPage,
      sheetViewAvailable,
      galleryView,
      sheetGroups: gallery.sheetGroups,
      droppedCards: gallery.droppedCards
    });

    if (persist && canConfirm && updatedFile.id) {
      this._changes = this._changes || {};
      this._changes[updatedFile.id] = {
        printRange: updatedFile.printRange,
        color: updatedFile.color,
        partialColor: updatedFile.partialColor,
        colorPages: updatedFile.colorPages,
        partialSingle: updatedFile.partialSingle,
        singleSidedPages: updatedFile.singleSidedPages,
        doubleSided: updatedFile.doubleSided,
        copies: updatedFile.copies,
        ...(d.colorSuggestionDismissed ? { colorSuggestionDismissed: true } : {})
      };
      this._flushChanges();
    }
  },

  // 「按纸张看」：按服务端同一套排纸规则把已勾选的页分到每张纸上（与计价张数必然一致）；
  // 取消勾选的页不参与排纸，单独列在最后，点卡片即可勾回，不会「失踪」。
  _buildSheetView(galleryView, file, pageCards) {
    if (galleryView !== 'sheet' || !file.summary) return { sheetGroups: [], droppedCards: [] };
    const byNum = new Map(pageCards.map(c => [c.num, c]));
    const sheetGroups = [];
    try {
      (Quote.layoutSheets(file) || []).forEach((s, i) => {
        const front = byNum.get(s.pages[0]);
        // 这张纸还没落到已展开的缩略图里：等「展开后续页面」后再显示
        if (!front) return;
        const duplex = s.mode === 'duplex';
        const back = s.pages[1] ? byNum.get(s.pages[1]) || null : null;
        sheetGroups.push({
          idx: i + 1,
          single: !duplex,
          note: duplex
            ? (back && front.isColor !== back.isColor ? '双面 · 一彩一黑' : front.isColor ? '双面 · 两面彩印' : '双面 · 黑白')
            : (front.isSingle ? (front.isColor ? '单面 · 彩印' : '单面 · 背面留白') : '落单 · 背面留白'),
          centsText: '¥' + (s.cents / 100).toFixed(2),
          front,
          back,
          backPending: duplex && !back,
          backNum: s.pages[1] || 0,
          blankNote: front.isSingle ? '这一页已设为单面' : '到了末尾或被单面页隔开，这一页独自成张'
        });
      });
    } catch (_) {}
    return { sheetGroups, droppedCards: pageCards.filter(c => !c.selected) };
  },

  _flushChanges() {
    if (!app || !app.globalData) return;
    app.globalData.printPreviewChanges = { ...(app.globalData.printPreviewChanges || {}), ...(this._changes || {}) };
    if (this.data.file) app.globalData.printPreviewFile = { ...this.data.file };
  },

  _materializeThumb(key, item) {
    if (!item || typeof item.dataUrl !== 'string') return Promise.resolve(item);
    if (!wx || typeof wx.getFileSystemManager !== 'function' || !wx.env || !wx.env.USER_DATA_PATH) {
      return Promise.resolve(item);
    }
    const m = item.dataUrl.match(/^data:image\/(jpeg|png);base64,(.+)$/);
    if (!m) return Promise.resolve(item);
    const ext = m[1] === 'png' ? 'png' : 'jpg';
    const shortKey = String(key || '').replace(/[^a-zA-Z0-9]/g, '').slice(-16);
    const filePath = `${wx.env.USER_DATA_PATH}/milo_t_${shortKey}_${item.page}.${ext}`;
    return new Promise(resolve => {
      try {
        wx.getFileSystemManager().writeFile({
          filePath,
          data: m[2],
          encoding: 'base64',
          success: () => resolve({ ...item, dataUrl: filePath, fallbackDataUrl: item.dataUrl }),
          fail: () => resolve(item)
        });
      } catch (_) {
        resolve(item);
      }
    });
  },

  async _loadInitialThumbnails() {
    const total = this.data.totalPages || 0;
    if (!this.data.file || this.data.previewError || total <= 0) return;
    const target = Math.min(total, this.data.visibleCount || THUMB_BATCH);
    const firstEnd = Math.min(target, THUMB_FIRST_BATCH);
    const key = this._thumbKey(this.data.file);
    await this._fetchThumbnailsForRange(1, firstEnd);
    if (target > firstEnd && this._thumbKey(this.data.file) === key && !this.data.thumbsFallback) {
      this._fetchThumbnailsForRange(firstEnd + 1, target);
    }
  },

  retryThumbnails() {
    if (!this.data.file || this.data.thumbsLoading) return;
    this.setData({ thumbsFallback: false, thumbsHint: '' });
    this._loadInitialThumbnails();
  },

  onThumbError(e) {
    const num = Number(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.num);
    if (!Number.isInteger(num)) return;
    const key = this._thumbKey(this.data.file);
    const cached = this._thumbCache && this._thumbCache[key];
    const item = cached && cached[num];
    if (item && item.fallbackDataUrl && item.dataUrl !== item.fallbackDataUrl) {
      cached[num] = { ...item, dataUrl: item.fallbackDataUrl };
      this._refreshComputed(false);
    }
  },

  async _fetchThumbnailsForRange(startPage, endPage) {
    const file = this.data.file;
    if (!file || !file.uploadId || !file.printPdfSha256 || !startPage || endPage < startPage) return;
    if (Backend.enabled(app) || !wx || !wx.cloud || typeof wx.cloud.callFunction !== 'function') return;
    const key = this._thumbKey(file);
    const cached = this._thumbCache[key] || (this._thumbCache[key] = {});
    let missingStart = null, missingEnd = null;
    for (let p = startPage; p <= endPage; p++) {
      if (!cached[p]) {
        if (missingStart === null) missingStart = p;
        missingEnd = p;
      }
    }
    if (missingStart === null) { this._refreshComputed(false); return; }
    const inflightKey = `${key}:${missingStart}-${missingEnd}`;
    this._inflightThumbs = this._inflightThumbs || {};
    if (this._inflightThumbs[inflightKey]) return this._inflightThumbs[inflightKey];
    const job = (async () => {
      this.setData({ thumbsLoading: true, thumbsHint: '' });
      try {
        const res = await wx.cloud.callFunction({
          name: 'parsePdfPreview',
          data: {
            action: 'getPageThumbnails',
            uploadId: file.uploadId,
            printPdfSha256: file.printPdfSha256,
            startPage: missingStart,
            endPage: missingEnd,
            width: THUMB_WIDTH
          }
        });
        const r = (res && res.result) || {};
        if (r.code !== 0 || !Array.isArray(r.pages) || !r.pages.length) {
          this.setData({ thumbsFallback: true, thumbsHint: r.message || '缩略图暂不可用，可直接点页选印或点右上角全屏查看 PDF' });
          return;
        }
        const validPages = r.pages.filter(item => item && Number.isInteger(item.page) && item.dataUrl);
        const materialized = await Promise.all(validPages.map(item => this._materializeThumb(key, item)));
        materialized.forEach(item => {
          if (item && Number.isInteger(item.page) && item.dataUrl) cached[item.page] = item;
        });
        if (this._thumbKey(this.data.file) === key) {
          this.setData({ thumbsFallback: false, thumbsHint: '' });
          this._refreshComputed(false);
        }
      } catch (_) {
        this.setData({ thumbsFallback: true, thumbsHint: '缩略图暂不可用，可直接点页选印或点右上角全屏查看 PDF' });
      } finally {
        delete this._inflightThumbs[inflightKey];
        if (!Object.keys(this._inflightThumbs).length) this.setData({ thumbsLoading: false });
      }
    })();
    this._inflightThumbs[inflightKey] = job;
    return job;
  },

  loadMorePages() {
    const total = this.data.totalPages;
    const prev = this.data.visibleCount;
    if (prev >= total) return;
    const next = Math.min(total, prev + THUMB_BATCH);
    this.setData({ visibleCount: next, remainingPages: Math.max(0, total - next) });
    this._refreshComputed(false);
    this._fetchThumbnailsForRange(prev + 1, next);
  },

  switchFile(e) {
    const idx = Number(e.currentTarget.dataset.index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.data.files.length || idx === this.data.activeIndex) return;
    this._loadFileState(idx);
    this._loadInitialThumbnails();
  },

  // ===== 画廊点页 → 同步更新抽屉 =====
  _syncColorForSelection(nextPages) {
    if (this.data.colorMode !== 'partial') return {};
    const sel = new Set(nextPages || []);
    const nextColor = (this.data.colorPages || []).filter(p => sel.has(p));
    return {
      colorPages: nextColor,
      colorPagesInput: PagePicker.compressPages(nextColor),
      colorError: ''
    };
  },
  // 取消勾选的页不再参与排纸：从单面页集合里同步移除（与彩色页码同口径）
  _syncSingleForSelection(nextPages) {
    if (this.data.sideMode !== 'partial') return {};
    const sel = new Set(nextPages || []);
    const nextSingle = (this.data.singleSidedPages || []).filter(p => sel.has(p));
    return {
      singleSidedPages: nextSingle,
      singleSidedPagesInput: PagePicker.compressPages(nextSingle),
      sideError: ''
    };
  },

  togglePage(e) {
    const num = Number(e.currentTarget.dataset.num);
    if (!Number.isInteger(num) || num < 1 || num > this.data.totalPages) return;
    const set = new Set(this.data.selectedPages || []);
    if (set.has(num)) set.delete(num);
    else set.add(num);
    const nextPages = [...set].sort((a, b) => a - b);
    const inferred = PagePicker.inferRangeState(nextPages, this.data.totalPages);
    this.setData({
      selectedPages: nextPages,
      rangeMode: inferred.rangeMode,
      rangeFrom: inferred.rangeFrom,
      rangeTo: inferred.rangeTo,
      customRange: inferred.customRange,
      rangeError: '',
      ...this._syncColorForSelection(nextPages), ...this._syncSingleForSelection(nextPages)
    });
    this._refreshComputed(true);
  },

  // 卡片「彩 / 黑」常驻（不用先开「部分彩色」）：点一下切换这一页的颜色并立即重算。
  // 全彩时点一下 → 只有这一页转黑白；最后一页彩页取消后回到「黑白」，不停在「部分彩色却没彩页」的报错态
  //（此时如果「检测到彩页」的建议条还亮着，一并收起，免得「确认采用」把黑白的单又带回彩色）。
  togglePageColor(e) {
    const num = Number(e.currentTarget.dataset.num);
    if (!Number.isInteger(num) || num < 1 || num > this.data.totalPages) return;
    const d = this.data;
    const sel = new Set(d.selectedPages || []);
    sel.add(num);
    const col = new Set(d.colorMode === 'color' ? sel : d.colorMode === 'partial' ? d.colorPages || [] : []);
    if (col.has(num)) col.delete(num);
    else col.add(num);
    const nextColor = [...col].filter(p => sel.has(p)).sort((a, b) => a - b);
    const nextPages = [...sel].sort((a, b) => a - b);
    const inferred = PagePicker.inferRangeState(nextPages, d.totalPages);
    this.setData({
      selectedPages: nextPages,
      rangeMode: inferred.rangeMode,
      rangeFrom: inferred.rangeFrom,
      rangeTo: inferred.rangeTo,
      customRange: inferred.customRange,
      colorMode: nextColor.length ? 'partial' : 'black',
      colorPages: nextColor,
      colorPagesInput: PagePicker.compressPages(nextColor),
      colorError: '',
      rangeError: '',
      ...(nextColor.length || !d.colorSuggestionMode || d.colorSuggestionDismissed ? {} : { colorSuggestionDismissed: true })
    });
    this._refreshComputed(true);
  },

  // 卡片「单面 / 双面」常驻（不用先开「部分单面」）：点一下切换这一页是否单面，立即按新排纸重算张数与价格。
  // 全部单面时点一下 → 只有这一页转双面；最后一页单面取消后回到「全部双面」。
  togglePageSide(e) {
    const num = Number(e.currentTarget.dataset.num);
    if (!Number.isInteger(num) || num < 1 || num > this.data.totalPages) return;
    const sel = new Set(this.data.selectedPages || []);
    sel.add(num);
    const ss = new Set(this.data.sideMode === 'single' ? sel : this.data.sideMode === 'partial' ? this.data.singleSidedPages || [] : []);
    if (ss.has(num)) ss.delete(num);
    else ss.add(num);
    const nextSingle = [...ss].filter(p => sel.has(p)).sort((a, b) => a - b);
    const nextPages = [...sel].sort((a, b) => a - b);
    const inferred = PagePicker.inferRangeState(nextPages, this.data.totalPages);
    this.setData({
      selectedPages: nextPages,
      rangeMode: inferred.rangeMode,
      rangeFrom: inferred.rangeFrom,
      rangeTo: inferred.rangeTo,
      customRange: inferred.customRange,
      sideMode: nextSingle.length ? 'partial' : 'duplex',
      singleSidedPages: nextSingle,
      singleSidedPagesInput: PagePicker.compressPages(nextSingle),
      sideError: '',
      rangeError: ''
    });
    this._refreshComputed(true);
  },

  toggleSelectAllPages() {
    const total = this.data.totalPages;
    if (!total) return;
    if (this.data.isAllSelected) {
      this.setData({
        selectedPages: [],
        rangeMode: 'custom',
        rangeFrom: '1',
        rangeTo: String(total),
        customRange: '',
        rangeError: '',
        ...this._syncColorForSelection([]), ...this._syncSingleForSelection([])
      });
      this._refreshComputed(true);
      return;
    }
    this.selectAllPages();
  },

  selectAllPages() {
    const total = this.data.totalPages;
    if (!total) return;
    const all = Array.from({ length: total }, (_, i) => i + 1);
    const inferred = PagePicker.inferRangeState(all, total);
    this.setData({
      selectedPages: all,
      rangeMode: inferred.rangeMode,
      rangeFrom: inferred.rangeFrom,
      rangeTo: inferred.rangeTo,
      customRange: inferred.customRange,
      rangeError: '',
      ...this._syncColorForSelection(all), ...this._syncSingleForSelection(all)
    });
    this._refreshComputed(true);
  },

  invertPages() {
    const total = this.data.totalPages;
    if (!total) return;
    const cur = new Set(this.data.selectedPages || []);
    const next = [];
    for (let i = 1; i <= total; i++) if (!cur.has(i)) next.push(i);
    const inferred = PagePicker.inferRangeState(next, total);
    this.setData({
      selectedPages: next,
      rangeMode: inferred.rangeMode,
      rangeFrom: inferred.rangeFrom,
      rangeTo: inferred.rangeTo,
      customRange: inferred.customRange,
      rangeError: '',
      ...this._syncColorForSelection(next), ...this._syncSingleForSelection(next)
    });
    this._refreshComputed(true);
  },

  // ===== 抽屉交互 → 反向同步画廊缩略图 =====
  openDrawer() { this.setData({ showDrawer: true }); },
  closeDrawer() { this.setData({ showDrawer: false }); },
  preventBubble() {},

  setRangeMode(e) {
    const mode = e.currentTarget.dataset.mode;
    const total = this.data.totalPages;
    if (!total || !['all', 'continuous', 'custom'].includes(mode)) return;
    if (mode === 'all') { this.selectAllPages(); return; }
    if (mode === 'continuous') {
      const a = Math.max(1, Math.min(total, Number(this.data.rangeFrom) || 1));
      const b = Math.max(a, Math.min(total, Number(this.data.rangeTo) || total));
      const res = PagePicker.applyContinuousRange(a, b, total);
      this.setData({
        rangeMode: 'continuous',
        rangeFrom: String(a),
        rangeTo: String(b),
        selectedPages: res.pages,
        customRange: PagePicker.compressPages(res.pages),
        rangeError: '',
        ...this._syncColorForSelection(res.pages), ...this._syncSingleForSelection(res.pages)
      });
      this._refreshComputed(true);
      return;
    }
    const text = PagePicker.compressPages(this.data.selectedPages) || `1-${total}`;
    this.setData({ rangeMode: 'custom', customRange: text, rangeError: '' });
    this._refreshComputed(true);
  },

  inputRangeFrom(e) {
    const rangeFrom = e.detail.value;
    const res = PagePicker.applyContinuousRange(rangeFrom, this.data.rangeTo, this.data.totalPages);
    this.setData({
      rangeMode: 'continuous',
      rangeFrom,
      ...(res.ok ? { selectedPages: res.pages, customRange: PagePicker.compressPages(res.pages), rangeError: '', ...this._syncColorForSelection(res.pages), ...this._syncSingleForSelection(res.pages) } : { rangeError: res.error })
    });
    this._refreshComputed(res.ok);
  },

  inputRangeTo(e) {
    const rangeTo = e.detail.value;
    const res = PagePicker.applyContinuousRange(this.data.rangeFrom, rangeTo, this.data.totalPages);
    this.setData({
      rangeMode: 'continuous',
      rangeTo,
      ...(res.ok ? { selectedPages: res.pages, customRange: PagePicker.compressPages(res.pages), rangeError: '', ...this._syncColorForSelection(res.pages), ...this._syncSingleForSelection(res.pages) } : { rangeError: res.error })
    });
    this._refreshComputed(res.ok);
  },

  inputCustomRange(e) {
    const customRange = e.detail.value;
    const res = PagePicker.applyCustomRange(customRange, this.data.totalPages);
    this.setData({
      rangeMode: 'custom',
      customRange,
      ...(res.ok ? { selectedPages: res.pages, rangeError: '', ...this._syncColorForSelection(res.pages), ...this._syncSingleForSelection(res.pages) } : { rangeError: res.error })
    });
    this._refreshComputed(res.ok);
  },

  setColorMode(e) {
    const mode = e.currentTarget.dataset.mode;
    if (!['black', 'color', 'partial'].includes(mode)) return;
    if (mode === 'partial' && !this.data.partialColorSupported) return;
    let colorPages = this.data.colorPages || [];
    if (mode === 'partial' && !colorPages.length && this.data.selectedPages.length) {
      colorPages = [this.data.selectedPages[0]];
    }
    this.setData({
      colorMode: mode,
      colorPages: mode === 'partial' ? colorPages : [],
      colorPagesInput: mode === 'partial' ? PagePicker.compressPages(colorPages) : '',
      colorError: '',
      ...(mode === 'black' ? { colorSuggestionDismissed: true } : {})
    });
    this._refreshComputed(true);
  },

  revertColorSuggestion() {
    this.setData({
      colorMode: 'black',
      colorPages: [],
      colorPagesInput: '',
      colorError: '',
      colorSuggestionDismissed: true
    });
    this._refreshComputed(true);
  },

  dismissColorSuggestion() {
    this.setData({ colorSuggestionDismissed: true });
    this._refreshComputed(true);
  },

  inputColorPages(e) {
    const val = e.detail.value;
    if (!String(val || '').trim()) {
      this.setData({ colorPagesInput: val, colorPages: [], colorError: '请填写彩色页码，或改回黑白' });
      this._refreshComputed(false);
      return;
    }
    const res = PagePicker.applyCustomRange(val, this.data.totalPages);
    this.setData({
      colorPagesInput: val,
      ...(res.ok ? { colorPages: res.pages, colorError: '' } : { colorError: res.error.replace('打印范围', '彩色页码') })
    });
    this._refreshComputed(res.ok);
  },

  // 抽屉「打印方式」三段：双面 / 单面 / 部分单面（与「打印颜色」对称）
  setSideMode(e) {
    const mode = e.currentTarget.dataset.mode;
    if (!['duplex', 'single', 'partial'].includes(mode) || mode === this.data.sideMode) return;
    let single = this.data.singleSidedPages || [];
    // 切到「部分单面」时还没填页码，默认把第一页选印页设为单面
    if (mode === 'partial' && !single.length && this.data.selectedPages.length) single = [this.data.selectedPages[0]];
    this.setData({
      sideMode: mode,
      singleSidedPages: mode === 'partial' ? single : [],
      singleSidedPagesInput: mode === 'partial' ? PagePicker.compressPages(single) : '',
      sideError: '',
      ...(mode === 'single' ? { galleryView: 'page' } : {})
    });
    this._refreshComputed(true);
  },

  inputSingleSidedPages(e) {
    const val = e.detail.value;
    // 部分单面允许留空（等同全部双面），不像彩色页码那样报「请填写」
    if (!String(val || '').trim()) {
      this.setData({ singleSidedPagesInput: val, singleSidedPages: [], sideError: '' });
      this._refreshComputed(true);
      return;
    }
    const res = PagePicker.applyCustomRange(val, this.data.totalPages);
    this.setData({
      singleSidedPagesInput: val,
      ...(res.ok ? { singleSidedPages: res.pages, sideError: '' } : { sideError: res.error.replace('打印范围', '单面页码') })
    });
    this._refreshComputed(res.ok);
  },

  setGalleryView(e) {
    const view = e.currentTarget.dataset.view === 'sheet' ? 'sheet' : 'page';
    if (view === this.data.galleryView) return;
    this.setData({ galleryView: view });
    this._refreshComputed(false);
  },

  stepCopies(e) {
    const delta = Number(e.currentTarget.dataset.delta) || 0;
    const copies = Math.max(1, Math.min(Quote.MAX_COPIES, (Number(this.data.copies) || 1) + delta));
    this.setData({ copies });
    this._refreshComputed(true);
  },

  // ===== 单页放大与原生 PDF 全屏预览 =====
  openZoom(e) {
    const num = Number(e.currentTarget.dataset.num);
    const card = (this.data.pageCards || []).find(c => c.num === num);
    if (!card || !card.thumbUrl) {
      this.openPreview();
      return;
    }
    this.setData({ zoomPage: card });
  },

  closeZoom() { this.setData({ zoomPage: null }); },

  stepZoom(e) {
    const delta = Number(e.currentTarget.dataset.delta) || 0;
    if (!this.data.zoomPage) return;
    const nextNum = this.data.zoomPage.num + delta;
    const card = (this.data.pageCards || []).find(c => c.num === nextNum && c.thumbUrl);
    if (card) this.setData({ zoomPage: card });
  },

  async _fetchPrintPdfPath(f, cache, key) {
    const response = await wx.cloud.callFunction({ name: 'parsePdfPreview', data: {
      action: 'getPrintPdf', uploadId: f.uploadId, printPdfSha256: f.printPdfSha256
    } });
    const r = response.result || {};
    if (r.code !== 0 || r.printPdfSha256 !== f.printPdfSha256 || !/^https:\/\//.test(r.url || '')) throw Error(r.message || '无法获取当前打印 PDF，请重试。');
    const downloaded = await new Promise((resolve, reject) => wx.downloadFile({ url: r.url,
      success: res => res.statusCode === 200 ? resolve(res) : reject(Error('PDF 下载失败，请重试。')),
      fail: () => reject(Error('PDF 下载失败，请检查网络后重试。')) }));
    if (cache && key && downloaded.tempFilePath) cache[key] = downloaded.tempFilePath;
    return downloaded.tempFilePath;
  },

  async openPreview() {
    if (this.data.opening || !this.data.file) return;
    this.setData({ opening: true, previewError: '' });
    try {
      const f = this.data.file;
      if (!f.uploadId || !f.printPdfSha256) throw Error('打印 PDF 尚未处理完成，请返回重试处理。');
      if (Backend.enabled(app)) { await Backend.client(wx).openPdf(f); return; }
      const cache = (app && app.globalData && (app.globalData._pdfPreviewCache = app.globalData._pdfPreviewCache || {})) || null;
      const key = f.uploadId + ':' + f.printPdfSha256;
      const cachedEntry = cache && cache[key];
      let tempFilePath, fromCache = false;
      if (cachedEntry) {
        try { tempFilePath = await cachedEntry; fromCache = true; }
        catch (_) { if (cache) delete cache[key]; tempFilePath = await this._fetchPrintPdfPath(f, cache, key); }
      } else {
        tempFilePath = await this._fetchPrintPdfPath(f, cache, key);
      }
      const openDoc = p => new Promise((resolve, reject) => wx.openDocument({ filePath: p,
        fileType: 'pdf', showMenu: false, success: resolve, fail: () => reject(Error('无法打开打印 PDF，请重试。')) }));
      try {
        await openDoc(tempFilePath);
      } catch (openErr) {
        if (!fromCache) throw openErr;
        if (cache) delete cache[key];
        tempFilePath = await this._fetchPrintPdfPath(f, cache, key);
        await openDoc(tempFilePath);
      }
    } catch (err) { this.setData({ previewError: err.message || '无法预览打印 PDF，请重试。' }); }
    finally { this.setData({ opening: false }); }
  },

  addMoreFiles() {
    this._flushChanges();
    if (app && app.globalData) app.globalData.pendingAddFile = true;
    wx.navigateBack();
  },

  confirmBack() {
    if (!this.data.canConfirm) {
      wx.showToast({ title: this.data.rangeError || this.data.colorError || this.data.sideError || '请先选择至少 1 页', icon: 'none' });
      return;
    }
    this._flushChanges();
    wx.navigateBack();
  },

  back() {
    this._flushChanges();
    wx.navigateBack();
  }
});
