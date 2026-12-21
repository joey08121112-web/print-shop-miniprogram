const Quote = require('../../shared/quote');
const Stations = require('../../shared/stations');
const ShopInfo = require('../../config/shop-info');
const STATION_STORAGE_KEY = 'milo_selected_station_v1';
const Appointment = require('../../utils/appointment');
const Request = require('../../utils/order-actions');
const Display = require('../../utils/order-display');
const Layers = require('../../utils/layer-motion');
const Backend = require('../../utils/backend');
const PagePicker = require('../../utils/page-picker');
const OrderCache = require('../../utils/order-cache');

function formatMinePrintProgress(pick, files) {
  if (!pick || pick.status !== 'processing') {
    return { printProgressLabel: '', printProgressPct: 0, hasPrintProgress: false };
  }
  const job = pick.printJob;
  const progress = job && job.progress && typeof job.progress === 'object' ? job.progress : null;
  const fileCount = Array.isArray(files) ? files.length : 0;
  if (progress) {
    const total = (Number.isFinite(Number(progress.totalFiles)) && Number(progress.totalFiles) > 0)
      ? Number(progress.totalFiles)
      : fileCount;
    const completed = Number.isFinite(Number(progress.completedFiles))
      ? Math.max(0, Math.min(total || 999, Number(progress.completedFiles)))
      : 0;
    const cur = progress.currentFileName ? String(progress.currentFileName) : '';
    const phase = progress.phase || 'printing';
    let pct = 0;
    let label = '';
    if (phase === 'cover') {
      pct = 95;
      label = total > 0 ? `正在打印 · 正文 ${total}/${total} 已印完 · 打封面` : '正在打印 · 正在打防混封面';
    } else if (phase === 'done') {
      pct = 100;
      label = total > 0 ? `全部 ${total}/${total} 个文件已印完` : '已印完';
    } else if (phase === 'downloading') {
      pct = 5;
      label = total > 0 ? `正在打印 · 准备第 1/${total} 个文件…` : '正在打印 · 准备文件中…';
    } else if (phase === 'queued') {
      pct = 0;
      label = total > 0 ? `已加入打印队列 · 共 ${total} 个文件` : '已加入打印队列';
    } else if (phase === 'failed') {
      pct = total > 0 ? Math.round((completed / total) * 100) : 0;
      label = total > 0 && completed > 0 ? `已印 ${completed}/${total} 个文件 · 处理中` : '打印处理中';
    } else {
      pct = total > 0 ? Math.round((completed / total) * 100) : 0;
      label = total > 0
        ? `正在打印 · 已印 ${completed}/${total} 个文件${cur ? ' · 当前：' + cur : ''}`
        : (cur ? `正在打印 · 当前：${cur}` : '正在为你打印');
    }
    return { printProgressLabel: label, printProgressPct: pct, hasPrintProgress: !!label };
  }
  if (job && job.status === 'queued') {
    const label = fileCount > 0 ? `已加入打印队列 · 共 ${fileCount} 个文件` : '已加入打印队列';
    return { printProgressLabel: label, printProgressPct: 0, hasPrintProgress: true };
  }
  return { printProgressLabel: '', printProgressPct: 0, hasPrintProgress: false };
}

// 本地文件接入校验：白名单扩展名 + 非空 + 单个不超过 20MB。
// 本地先拦截，服务端仍重新检查真实字节和转换结果。
function isSupportedLocalFile(name, size) {
  return /\.(pdf|docx?|xlsx?|pptx?|jpe?g|png)$/i.test(name) && !!size && size <= 20 * 1024 * 1024;
}

// 订阅消息模板 ID（免支付过审支线：只保留 2 个核心通知，单次弹窗完成授权）：
//   order → 备忘录任务提醒(17066，提交打印成功) 字段: thing1/number3/time7
//   ready → 会议通知(9077，打印完成/可取可配送) 字段: time1/thing2/thing3
// 需与云函数环境变量一一对应；全部留空则跳过授权请求，不影响提交。
const SUBSCRIBE_TEMPLATES = {
  order: 'esqwD6QCpY6TF0H_BW0d-nWMpyYffKava45krI1-qNQ',
  ready: 'Hwfd_N2xvrUZ3XSuNnaDQ-a3eCPKNeDSmwQAAdeX3UI'
};

function buildPriceRows(p) {
  const pricing = p || Quote.getPricing();
  const mix = Math.round((pricing.colorDouble + pricing.blackDouble) / 2);
  return [
    { label: '黑白 · 单面 / 双面', value: '¥' + (pricing.blackSingle / 100).toFixed(2) + ' / 张' },
    { label: '彩色 · 单面 / 双面', value: '¥' + (pricing.colorSingle / 100).toFixed(2) + ' / 张' },
    { label: '一面彩一面黑 · 双面', value: '¥' + (mix / 100).toFixed(2) + ' / 张' },
    { label: '宿舍配送', value: '¥' + (pricing.deliveryFee / 100).toFixed(2) + '（满 ¥' + (pricing.freeDeliveryFrom / 100).toFixed(0) + ' 免）' }
  ];
}

module.exports = function(wx, app, route) { const avatarFailed = new Set(); return {
  data: {
    previewMode: false, backendError: '', deliveryNote: '自取免费；宿舍配送 ¥1.00，满 ¥10.00 免配送费。',
    partialColorSupported: true,
    activeFileId: '', draftError: '', totalPriceStr: '0.00', totalPages: 0, totalSheets: 0, showTimePicker: false,
    showShopContact: false, selectedPreset: 'daily', editingFileId: '', editingFileIdClosing: false, infoSheet: '', infoSheetClosing: false,
    batchAllColor: false, batchAllBlack: false, batchAllDouble: false, batchAllSingle: false,
    shopInfo: ShopInfo,
    priceRows: buildPriceRows(),
    files: [], hasFiles: false, filesProcessingCount: 0, filesReadyCount: 0, filesFailedCount: 0,
    pendingRequest: null, pendingSubmitting: false, requestMessage: '', selectedTimeLabel: '尽快打印', appointmentError: '',
    pickupMode: 'pickup', // 'delivery' | 'pickup'
    selectedTime: 'asap', // 'asap'（默认尽快打印）或北京时间绝对 ISO 预约值
    timeSlots: [{ value: 'asap', label: '尽快打印（默认）' }],        // 可选时间段列表
    address: '',          // 配送地址（配送必填）
    phone: '',            // 手机号（配送必填）
    remark: '',           // 备注
    isSubmitting: false,
    showPaymentModal: false,
    paymentModalTotal: '',
    isParsing: false,
    subtotal: 0,
    deliveryFee: 0,
    totalPrice: 0,
    pricePending: false, // 有文件页数未识别时，合计显示「页数未知」并拦截提交
    isAdmin: false,
    shopClosed: false,   // 当前打印点或全店休息中时为 true
    globalShopClosed: false,
    shopStatusKnown: false,
    stations: [],
    selectedStationId: '',
    selectedStationName: '',
    selectedStationLocation: '',
    selectedStationOpen: true,
    showStationSheet: false,
    profile: { nickname: '', avatarFileID: '', phone: '', phoneMasked: '' }, // 顾客微信身份与绑定手机号
    nicknameInput: '',
    phoneInput: '',
    phoneValid: false,
    authAgreed: false,
    authError: '',
    authSkipped: false,
    tempAvatarPath: '',
    showProfileModal: false,
    showProfileModalClosing: false,
    savingProfile: false,
    showFileNotice: false,
    showFileNoticeClosing: false,
    fileNoticeMuted: false,
    submitSuccessInfo: null,
    mineCounts: { pending: 0, printing: 0, ready: 0, done: 0 },
    mineCurrentOrder: null
  },

  onLoad(options) {
    this._disposed = false;
    this._pendingOrderAfterStation = false;
    this._initStationFromLaunch(options);
    this.syncProfile(app.globalData.userInfo);
    if (route === 'mine') this._hydrateMineCache();
    let asyncReady = false;
    app.onReady(data => {
      this.setData({ isAdmin: !!data.isAdmin });
      this.syncBackend();
      this.syncProfile(data.userInfo);
      if (route === 'home' && data.openid !== 'synthetic-user') {
        if (this.data.profile.nickname && this.data.showProfileModal) Layers.close(this, 'showProfileModal', false);
      }
      if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().updateTabBar();
      Layers.syncTabs(this);
      if (route !== 'mine') {
        this._restoreCustomerPrefs(); this.restoreDraft(); this.restoreRequest(); if (this.data.pendingRequest) this.recoverRequest();
      } else {
        this._hydrateMineCache();
        if ((this._mineActive === true || (asyncReady && this._mineActive !== false)) && !this._disposed) {
          this.checkShopStatus({ useCache: true });
          this.loadMineOrders();
        }
      }
    });
    asyncReady = true;
  },
  onHide() { if (route === 'mine') this._mineActive = false; if (route !== 'mine') this.saveDraft(); },
  onUnload() { this._disposed = true; clearTimeout(this._undoTimer); if (this._waitTicker) { clearInterval(this._waitTicker); this._waitTicker = null; } if (this._waitSince) this._waitSince.clear(); this.onHide(); Layers.dispose(this); },
  syncBackend() {
    // 微信云开发（createOrder）与阿里云后端均已支持部分彩色服务端计价。
    const patch = { partialColorSupported: true };
    if (Backend.enabled(app)) Object.assign(patch, { previewMode: app.globalData.preview !== false, backendError: app.globalData.loginError || '' });
    this.setData(patch);
  },
  async retryBackendLogin() {
    if (!Backend.enabled(app) || this._loginBusy) return;
    this._loginBusy = true;
    try {
      if (await app.retryLogin()) { this.syncProfile(app.globalData.userInfo); this.restoreDraft(); this.restoreRequest(); this.checkShopStatus(true); }
      this.syncBackend();
    } finally { this._loginBusy = false; }
  },
  _maskPhone(p) {
    const s = String(p || '').trim();
    return /^1\d{10}$/.test(s) ? s.slice(0, 3) + '****' + s.slice(7) : '';
  },
  _authStorageKey() {
    return 'milo_user_auth_v1_' + (app.globalData.openid || 'default');
  },
  // 从全局用户资料与本地注册缓存同步昵称、头像、手机号到身份卡
  syncProfile(userInfo) {
    let saved = null;
    try {
      saved = (wx.getStorageSync && app.globalData.openid && wx.getStorageSync(this._authStorageKey())) || null;
    } catch (_) {}
    const nickname = String((userInfo && userInfo.nickname) || (saved && saved.nickname) || this.data.profile.nickname || '').substring(0, 20);
    const avatarFileID = (userInfo && userInfo.avatarFileID) || (saved && saved.avatarFileID) || this.data.profile.avatarFileID || '';
    const phone = String((userInfo && userInfo.phone) || (saved && saved.phone) || this.data.profile.phone || '').trim();
    const phoneMasked = this._maskPhone(phone);
    if (nickname || avatarFileID || phone) {
      const patch = {
        profile: { nickname, avatarFileID, phone, phoneMasked }
      };
      if (phone && !this.data.phone) patch.phone = phone;
      this.setData(patch);
    }
  },

  openShopContact() { Layers.open(this, 'showShopContact', true, { showFileNotice: false, infoSheet: '' }); },
  closeShopContact() { Layers.open(this, 'showShopContact', false); },
  _isFileNoticeMuted() {
    try {
      return !!(wx && typeof wx.getStorageSync === 'function' && wx.getStorageSync('milo_file_notice_muted_v1') === true);
    } catch (_) {
      return false;
    }
  },
  openFileNotice() {
    Layers.open(this, 'showFileNotice', true, { fileNoticeMuted: this._isFileNoticeMuted() });
  },
  toggleFileNoticeMute() {
    this.setData({ fileNoticeMuted: !this.data.fileNoticeMuted });
  },
  confirmFileNotice() {
    if (app && app.globalData) app.globalData.fileNoticeDismissed = true;
    try {
      if (wx && typeof wx.setStorageSync === 'function') {
        wx.setStorageSync('milo_file_notice_muted_v1', !!this.data.fileNoticeMuted);
      }
    } catch (_) {}
    Layers.close(this, 'showFileNotice', false);
  },

  onShow() {
    this._disposed = false;
    this.syncBackend();
    this.setData({ isAdmin: !!app.globalData.isAdmin });
    this.syncProfile(app.globalData.userInfo);
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      const tb = this.getTabBar();
      tb.updateTabBar();
      const targetSel = route === 'mine' ? 3 : 0;
      if (!tb.data || tb.data.selected !== targetSel) tb.setData({ selected: targetSel });
    }
    Layers.syncTabs(this);
    if (route !== 'mine') {
      this.restoreDraft();
      if (route === 'home' && app && app.globalData && app.globalData.suoyinHandoff) {
        const handoff = app.globalData.suoyinHandoff;
        app.globalData.suoyinHandoff = null;
        if (handoff && handoff.filePath && handoff.fileName) {
          this._ingestSuoyinHandoff(handoff);
        }
      }
      this._applyPreviewChanges();
      this.generateTimeSlots();
      this.restoreRequest();
      if (this.data.pendingRequest) this.recoverRequest();
      this.checkShopStatus({ useCache: true });
      if (route === 'home' && app && app.globalData && app.globalData.pendingAddFile) {
        app.globalData.pendingAddFile = false;
        this.chooseFile();
      }
    } else {
      this._mineActive = true;
      this._hydrateMineCache();
      if (Backend.enabled(app) || (wx && wx.cloud && typeof wx.cloud.callFunction === 'function')) {
        this.checkShopStatus({ useCache: true });
        this.loadMineOrders();
      }
    }
  },
  _applyPreviewChanges() {
    const changes = app && app.globalData && app.globalData.printPreviewChanges;
    if (!changes || typeof changes !== 'object' || !Object.keys(changes).length) return;
    app.globalData.printPreviewChanges = null;
    let touched = false;
    const files = (this.data.files || []).map(f => {
      const c = changes[f.id];
      if (!c) return f;
      touched = true;
      return this.recomputeFile({
        ...f,
        printRange: c.printRange !== undefined ? c.printRange : f.printRange,
        color: c.color !== undefined ? !!c.color : f.color,
        partialColor: c.partialColor !== undefined ? !!c.partialColor : f.partialColor,
        colorPages: c.colorPages !== undefined ? c.colorPages : f.colorPages,
        singleSidedPages: c.singleSidedPages !== undefined ? c.singleSidedPages : f.singleSidedPages,
        partialSingle: c.partialSingle !== undefined ? !!c.partialSingle : f.partialSingle,
        doubleSided: c.doubleSided !== undefined ? !!c.doubleSided : f.doubleSided,
        copies: c.copies !== undefined ? c.copies : f.copies,
        colorSuggestionDismissed: c.colorSuggestionDismissed !== undefined ? !!c.colorSuggestionDismissed : f.colorSuggestionDismissed
      });
    });
    if (touched) {
      this.setData({ files });
      this.recalculateTotal();
      this.saveDraft();
    }
  },
  _initStationFromLaunch(options) {
    try {
      const fromPage = Stations.parseStationParam(options);
      const fromApp = Stations.normalizeStationId(app && app.globalData && app.globalData.launchStationId);
      const fromStorage = Stations.normalizeStationId(typeof wx !== 'undefined' && typeof wx.getStorageSync === 'function' ? wx.getStorageSync(STATION_STORAGE_KEY) : '');
      const picked = fromPage || fromApp || fromStorage;
      if (fromPage && typeof wx !== 'undefined' && typeof wx.setStorageSync === 'function') {
        wx.setStorageSync(STATION_STORAGE_KEY, fromPage);
        if (app && app.globalData) app.globalData.launchStationId = fromPage;
      }
      if (picked && picked !== this.data.selectedStationId) {
        this._applySelectedStation(picked, this.data.stations, false);
      }
    } catch (_) {}
  },
  _applySelectedStation(stationId, stationsList, persist = true) {
    const list = Array.isArray(stationsList) ? stationsList : (this.data.stations || []);
    const id = Stations.normalizeStationId(stationId);
    // 扫哪个打印点的码就是哪个打印点；未扫码直接进入时静默归属默认第一个点位，不再弹窗让用户手选。
    const match = (id ? list.find(s => s && s.id === id) : null) || (list.length ? list[0] : null);
    const validId = match ? match.id : id;
    const name = match ? match.name : (validId ? `${validId.slice(1)}号打印点` : '');
    const location = match ? (match.location || '') : '';
    const stationOpen = match ? match.open !== false : true;
    const globalClosed = this.data.globalShopClosed === true;
    // 统一入口：不再按某个点位拦单，只要还有任一打印点在营业就能提交，由服务端分配给空闲的那台。
    const anyOpen = list.length ? list.some(s => s && s.open !== false) : true;
    const effectiveClosed = globalClosed || !anyOpen;
    if (persist && validId && typeof wx !== 'undefined' && typeof wx.setStorageSync === 'function') {
      try { wx.setStorageSync(STATION_STORAGE_KEY, validId); } catch (_) {}
    }
    this.setData({
      selectedStationId: validId,
      selectedStationName: name,
      selectedStationLocation: location,
      selectedStationOpen: stationOpen,
      shopClosed: effectiveClosed
    });
  },
  openStationSheet() {
    this._pendingOrderAfterStation = false;
    this.setData({ showStationSheet: true });
    Layers.syncTabs(this);
  },
  closeStationSheet() {
    this._pendingOrderAfterStation = false;
    this.setData({ showStationSheet: false });
    Layers.syncTabs(this);
  },
  chooseStation(e) {
    const id = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id;
    const match = (this.data.stations || []).find(s => s && s.id === id);
    if (!match) return;
    if (match.open === false) {
      if (wx && wx.showToast) wx.showToast({ title: `${match.name}休息中，请选其他打印点`, icon: 'none' });
      return;
    }
    const shouldContinue = this._pendingOrderAfterStation === true;
    this._pendingOrderAfterStation = false;
    this._applySelectedStation(match.id, this.data.stations, true);
    this.setData({ showStationSheet: false });
    Layers.syncTabs(this);
    if (shouldContinue) {
      this.handleOrder();
    } else if (wx && wx.showToast) {
      wx.showToast({ title: `已切至${match.name}`, icon: 'none' });
    }
  },
  // 查询营业状态（老板在网页后台切换「休息中」时禁止下单）；查询失败不阻断，默认营业中
  checkShopStatus(opts) {
    const force = opts === true || !!(opts && opts.force);
    const allowCache = !force && (opts && opts.useCache !== undefined ? !!opts.useCache : route === 'mine');
    if (allowCache && (!Backend.enabled(app) || this._backendShopLoaded)) {
      const cached = OrderCache.getShopStatus(wx);
      if (cached && OrderCache.isFresh(cached, 30000)) {
        const nextStations = Array.isArray(cached.stations) ? cached.stations : [];
        const globalClosed = cached.globalOpen === false || (!nextStations.length && !cached.open);
        const nextKnown = !!cached.known;
        this.setData({
          globalShopClosed: globalClosed,
          stations: nextStations,
          shopStatusKnown: nextKnown
        });
        this._applySelectedStation(this.data.selectedStationId || (app && app.globalData && app.globalData.launchStationId) || '', nextStations, false);
        if (nextKnown) return Promise.resolve({ code: 0, open: cached.open, stations: nextStations, cached: true });
      }
    }
    if (!Backend.enabled(app) && !(wx && wx.cloud && typeof wx.cloud.callFunction === 'function')) {
      return Promise.resolve(null);
    }
    return Backend.callFunction(wx, app, {
      name: 'getShopStatus'
    }).then(res => {
      if (this._disposed) return;
      const result = (res && res.result) || {};
      if (Backend.enabled(app) && result.code === 0) {
        this._backendShopLoaded = true;
        Quote.configurePricing(result.pricing);
        this.setData({ previewMode: result.preview !== false, shopInfo: { ...ShopInfo, pickupLocation: result.pickupLocation, businessNote: result.contactText },
          deliveryNote: '打印满 ¥' + (result.pricing.freeDeliveryFrom / 100).toFixed(2) + ' 免配送费，否则加 ¥' + (result.pricing.deliveryFee / 100).toFixed(2) + '。',
          priceRows: buildPriceRows(result.pricing) });
        this.recalculateTotal();
      }
      const open = result.code === 0 ? result.open !== false : true;
      const globalOpen = result.code === 0 ? result.globalOpen !== false : open;
      const stations = result.code === 0 && Array.isArray(result.stations) ? result.stations : [];
      const known = result.code === 0 && typeof result.open === 'boolean';
      if (known) OrderCache.setShopStatus(wx, { open, globalOpen, stations, known: true });
      this.setData({
        globalShopClosed: !globalOpen,
        stations,
        shopStatusKnown: known
      });
      const currentPicked = this.data.selectedStationId || (app && app.globalData && app.globalData.launchStationId) || '';
      this._applySelectedStation(currentPicked, stations, false);
    }).catch(() => {
      if (this._disposed) return;
      // 云函数未部署 / 网络失败：按营业中处理
      this.setData({ shopStatusKnown: false });
    });
  },
  _hydrateMineCache() {
    if (route !== 'mine') return;
    const openid = app && app.globalData && app.globalData.openid;
    const cachedOrders = openid ? OrderCache.getOwnOrders(wx, openid) : null;
    if (cachedOrders && Array.isArray(cachedOrders.data)) {
      this._applyMineOrders(cachedOrders.data);
    }
    const cachedShop = OrderCache.getShopStatus(wx);
    if (cachedShop && typeof cachedShop.open === 'boolean') {
      const nextClosed = !cachedShop.open;
      const nextKnown = !!cachedShop.known;
      if (this.data.shopClosed !== nextClosed || this.data.shopStatusKnown !== nextKnown) {
        this.setData({ shopClosed: nextClosed, shopStatusKnown: nextKnown });
      }
    }
  },
  _applyMineOrders(rows) {
    const list = Array.isArray(rows) ? rows : [];
    const counts = { pending: 0, printing: 0, ready: 0, done: 0 };
    list.forEach(o => {
      if (!o) return;
      if (o.status === 'ready') counts.ready++;
      else if (o.status === 'processing') counts.printing++;
      else if (o.status === 'pending') counts.pending++;
      else if (o.status === 'delivered') counts.done++;
    });
    const pick = list.find(o => o && o.status === 'ready')
      || list.find(o => o && o.status === 'processing')
      || list.find(o => o && o.status === 'pending')
      || null;
    let mineCurrentOrder = null;
    if (pick) {
      const files = pick.files || [];
      const first = files[0] || {};
      const rawName = String(first.name || '打印任务');
      const dotIdx = rawName.lastIndexOf('.');
      const extLabel = dotIdx > 0 && dotIdx < rawName.length - 1 ? rawName.slice(dotIdx + 1).toUpperCase().slice(0, 5) : 'PDF';
      const isDoc = /^(DOC|DOCX|XLS|XLSX|PPT|PPTX)$/i.test(extLabel);
      const isReady = pick.status === 'ready';
      const isPrinting = pick.status === 'processing';
      const stepIdx = isReady ? 2 : isPrinting ? 1 : 0;
      const pillLabel = isReady ? (pick.pickupMode === 'delivery' ? '待配送' : '待取件')
        : isPrinting ? '打印中' : '待打印';
      const pillTone = isReady ? 'success' : isPrinting ? 'info' : 'warning';
      const pagesSum = files.reduce((s, f) => s + (Number(f.printPages || f.pages) || 0) * (Number(f.copies) || 1), 0);
      const specText = (pagesSum > 0 ? pagesSum + ' 页 · ' : '') + (pick.pickupMode === 'delivery' ? '宿舍配送' : '自取') + (files.length > 1 ? ' · 共 ' + files.length + ' 份文件' : '');
      const prog = formatMinePrintProgress(pick, files);
      mineCurrentOrder = {
        _id: pick._id,
        orderIdShort: pick._id ? String(pick._id).slice(-6).toUpperCase() : '------',
        extLabel, isDoc,
        firstFileName: rawName + (files.length > 1 ? ' 等 ' + files.length + ' 份' : ''),
        singleFileName: rawName,
        fileCount: files.length,
        specText, stepIdx, pillLabel, pillTone,
        status: pick.status,
        canPay: false,
        pickupMode: pick.pickupMode || 'pickup',
        address: pick.address || '',
        ...prog
      };
    }
    this.setData({ mineCounts: counts, mineCurrentOrder });
    return { counts, mineCurrentOrder };
  },
  async loadMineOrders(force) {
    if (route !== 'mine' || !app || !app.globalData || !app.globalData.openid) return;
    const openid = app.globalData.openid;
    if (!force) {
      const cached = OrderCache.getOwnOrders(wx, openid);
      if (cached && OrderCache.isFresh(cached, 8000)) {
        const hasProcessing = (cached.data || []).some(o => o && o.status === 'processing');
        if (!hasProcessing) {
          this._applyMineOrders(cached.data);
          return;
        }
      }
    }
    if (!Backend.enabled(app) && !(wx && wx.cloud && typeof wx.cloud.callFunction === 'function')) return;
    if (this._mineOrdersPromise) return this._mineOrdersPromise;
    this._mineOrdersPromise = (async () => {
      try {
        const res = await Backend.callFunction(wx, app, { name: 'updateOrder', data: { action: 'queryOwnOrders', data: { limit: 50, cursor: null } } });
        if (this._disposed) return;
        const result = (res && res.result) || {};
        if (result.code !== 0 || !Array.isArray(result.data)) return;
        OrderCache.setOwnOrders(wx, openid, {
          data: result.data,
          hasMore: !!result.hasMore,
          nextCursor: result.nextCursor || null
        });
        this._applyMineOrders(result.data);
      } catch (_) {}
      finally {
        this._mineOrdersPromise = null;
      }
    })();
    return this._mineOrdersPromise;
  },
  goToOrdersTab(e) {
    const filter = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.filter;
    if (app && app.globalData && (filter === 'active' || filter === 'all')) app.globalData.ordersInitialFilter = filter;
    if (wx && wx.switchTab) wx.switchTab({ url: '/pages/orders/orders' });
  },
  openMineOrder() {
    const o = this.data.mineCurrentOrder;
    if (!o || !o._id || !wx || !wx.navigateTo) return;
    wx.navigateTo({ url: `/pages/order-detail/order-detail?id=${encodeURIComponent(o._id)}` });
  },
  goHomePrint() {
    if (wx && wx.switchTab) wx.switchTab({ url: '/pages/home/home' });
  },

  calculateFilePrice(printPages, copies, color, doubleSided) {
    return Quote.calculateFilePrice(printPages, copies, color, doubleSided);
  },

  // 摘要由冻结的共享 Quote 产生；正式应付金额始终以服务端订单为准。
  recalculateTotal() {
    const files = this.data.files.map(f => this.recomputeFile(f));
    const filesProcessingCount = files.filter(f => f.detectStatus === 'queued' || f.detectStatus === 'uploading' || f.detectStatus === 'detecting').length;
    const filesReadyCount = files.filter(f => !f.detectStatus || f.detectStatus === 'ready').length;
    const hasPending = files.some(f => f.pricePending || !f.uploadId || !f.printPdfSha256 || (f.detectStatus && f.detectStatus !== 'ready'));
    const filesFailedCount = hasPending && filesProcessingCount === 0 ? files.filter(f => f.pricePending || !f.uploadId || !f.printPdfSha256 || (f.detectStatus && f.detectStatus !== 'ready')).length : 0;
    const subtotalCents = hasPending ? null : files.reduce((sum, f) => sum + f.summary.priceCents, 0);
    const totalPages = hasPending ? 0 : files.reduce((sum, f) => sum + ((f.summary && f.summary.selectedPages) || 0) * ((f.summary && f.summary.copies) || f.copies || 1), 0);
    const totalSheets = hasPending ? 0 : files.reduce((sum, f) => sum + ((f.summary && f.summary.totalSheets) || 0), 0);
    const pricing = Quote.getPricing();
    const fee = this.data.pickupMode === 'delivery' && !hasPending && subtotalCents < pricing.freeDeliveryFrom ? pricing.deliveryFee : 0;
    const total = hasPending ? null : subtotalCents + fee;
    const hasMulti = files.length >= 2;
    const batchAllColor = hasMulti && files.every(f => !!f.color);
    const batchAllBlack = hasMulti && files.every(f => !f.color && !f.partialColor && !String(f.colorPages || '').trim());
    // 「全部双面」须真正没有任何单面页；带单面页码的文件算部分单面，两个批量开关都不亮。
    const batchAllDouble = hasMulti && files.every(f => !!f.doubleSided && !String(f.singleSidedPages || '').trim());
    const batchAllSingle = hasMulti && files.every(f => !f.doubleSided);
    // 路径化回写：只有 recompute 后确有变化的文件（如 24 小时过期降级）才下发整项，其余只更新汇总字段，
    // 避免等待/勾选等高频操作每次整表 setData。
    const filePatch = {};
    files.forEach((next, i) => { if (JSON.stringify(next) !== JSON.stringify(this.data.files[i])) filePatch['files[' + i + ']'] = next; });
    this.setData({ ...filePatch, hasFiles: files.length > 0, batchAllColor, batchAllBlack, batchAllDouble, batchAllSingle, filesProcessingCount, filesReadyCount, filesFailedCount, totalPages, totalSheets, subtotal: subtotalCents === null ? null : subtotalCents / 100,
      subtotalStr: subtotalCents === null ? '待确认' : (subtotalCents / 100).toFixed(2),
      deliveryFee: fee / 100, deliveryFeeStr: (fee / 100).toFixed(2), totalPrice: total === null ? null : total / 100,
      totalPriceStr: total === null ? '—' : (total / 100).toFixed(2), pricePending: hasPending });
  },
  recomputeFile(f) {
    if (Backend.enabled(app) && f.uploadedAt && Date.parse(f.uploadedAt) + 86400000 <= Date.now()) {
      f = { ...f, uploadId: '', fileID: '', uploadedAt: '', printPdfSha256: '', pages: null, detectStatus: 'failed', detectError: '文件已超过 24 小时，请重新选择或重试上传。' };
    }
    const rawName = String(f.name || '');
    const dotIdx = rawName.lastIndexOf('.');
    const extLabel = dotIdx > 0 && dotIdx < rawName.length - 1 ? rawName.slice(dotIdx + 1).toUpperCase().slice(0, 5) : 'FILE';
    const isDoc = /^(DOC|DOCX|XLS|XLSX|PPT|PPTX)$/i.test(extLabel);
    const sizeStr = Number.isFinite(f.size) && f.size > 0
      ? (f.size < 1048576 ? Math.max(1, Math.round(f.size / 1024)) + ' KB' : (f.size / 1048576).toFixed(1) + ' MB')
      : '';
    const status = f.detectStatus || '';
    const isPdf = extLabel === 'PDF';
    const isImg = !!(f.isImage || /^(JPG|JPEG|PNG)$/i.test(extLabel));
    const waitSeconds = Number.isFinite(f.waitSeconds) && f.waitSeconds >= 0
      ? Math.floor(f.waitSeconds)
      : (f.waitStartedAt ? Math.max(0, Math.floor((Date.now() - f.waitStartedAt) / 1000)) : 0);
    const uploadPercent = Number.isFinite(f.uploadPercent) ? Math.max(0, Math.min(100, Math.round(f.uploadPercent))) : null;
    const step2Label = isPdf ? '2 核验页数' : isImg ? '2 生成 PDF' : '2 转换 PDF';
    const waitTitle = status === 'queued' ? '等待前面的文件处理'
      : status === 'uploading' ? (uploadPercent !== null ? `正在上传文件 · ${uploadPercent}%` : '正在上传文件')
      : (isPdf ? '正在核验 PDF 页数' : isImg ? '正在生成 A4 打印 PDF' : '正在转换为打印 PDF');
    const waitStage = status === 'queued' ? 'normal'
      : waitSeconds >= 45 ? 'long'
      : waitSeconds >= 20 ? 'slow'
      : waitSeconds >= 8 ? 'steady'
      : 'normal';
    const waitElapsedShort = status === 'queued' ? '排队候场' : `已等待 ${waitSeconds} 秒`;
    const waitHintText = status === 'queued'
      ? '文件正在排队处理，轮到后自动开始。'
      : '请保持页面打开，完成后会自动显示页数与用纸量。';
    const waitReassureText = (status === 'uploading' || status === 'detecting')
      ? (waitSeconds >= 45
        ? '复杂文档处理最多等待 90 秒 · 若超时未完成，稍后可直接点卡片上的「重试处理」。'
        : waitSeconds >= 20
        ? '较大文件或复杂排版转换稍慢，请勿关闭或重复上传 · 系统正在后台全力生成标准 PDF。'
        : waitSeconds >= 8
        ? '正在细致处理排版 · 页数较多或含高清图表的文档需要多一点时间，请稍候。'
        : '')
      : '';
    const waitProps = { waitSeconds, uploadPercent, step2Label, waitTitle, waitStage, waitElapsedShort, waitHintText, waitReassureText };
    try {
      const summary = Quote.summarizeFile(f);
      const evidence = summary.pageCountSource === 'metadata' ? `文件记录 ${f.pages} 页，请核对打印效果` :
        summary.pageCountSource === 'content' && summary.pageCountVerified ? `已识别 ${f.pages} 页` : '页数来源待核实';
      const colorPages = String(f.colorPages || '').trim();
      const colorLabel = f.color ? '彩色' : colorPages ? '彩色第 ' + colorPages + ' 页' : f.partialColor ? '部分彩色' : '黑白';
      const colorError = f.partialColor && !f.color && !colorPages ? '请填写彩色页码，或改回黑白' : null;
      const sideMode = PagePicker.sideModeOf(f);
      // 打印方式摘要与订单详情同一套文案（已选印的页全部是单面页时写「全部单面」）。
      const sideLabel = sideMode === 'single' ? '单面' : PagePicker.sideLabelOfFile({ ...f, doubleSided: true });
      const stateTone = status === 'failed' ? 'danger'
        : (status === 'queued' || status === 'uploading' || status === 'detecting' || colorError || summary.selectedPages === null) ? 'pending'
        : 'ready';
      const stateLabel = status === 'queued' ? '排队中'
        : (status === 'uploading' || status === 'detecting') ? '处理中'
        : status === 'failed' ? '需重试'
        : colorError ? '需修改'
        : summary.selectedPages === null ? '页数未知'
        : '已就绪';
      return { ...f, extLabel, isDoc, sizeStr, stateLabel, stateTone, ...waitProps, summary, colorLabel, colorError, sideMode, sideLabel, sideError: null, evidenceLabel: evidence, printPages: summary.selectedPages,
        price: summary.priceCents === null || colorError ? null : summary.priceCents / 100,
        priceStr: summary.priceCents === null || colorError ? '—' : (summary.priceCents / 100).toFixed(2),
        pricePending: summary.priceCents === null || !!colorError, rangeError: null };
    } catch (err) {
      const stateTone = status === 'failed' ? 'danger' : 'pending';
      const stateLabel = status === 'queued' ? '排队中'
        : (status === 'uploading' || status === 'detecting') ? '处理中'
        : status === 'failed' ? '需重试'
        : '待核对';
      return { ...f, extLabel, isDoc, sizeStr, stateLabel, stateTone, ...waitProps, summary: null, printPages: null, price: null, priceStr: '待确认', pricePending: true,
        colorLabel: f.color ? '彩色' : f.partialColor ? '部分彩色' : '黑白', colorError: /彩色页码/.test(err.message) ? err.message : null,
        sideMode: PagePicker.sideModeOf(f), sideLabel: PagePicker.sideModeOf(f) === 'single' ? '单面' : '双面', sideError: /单面页码/.test(err.message) ? err.message : null, rangeError: err.message };
    }
  },
  // 从微信聊天记录选文件（type=file 按微信规则不含图片；相册照片走下面的 choosePhoto）。
  // Word/Excel/PPT/图片统一由后台转成最终 PDF；只按该 PDF 计价。
  chooseFile() {
    if (this.data.isSubmitting || this.data.pendingRequest || this._choosingFile) return;
    if (this.data.files.length >= 50) { wx.showToast({ title: '最多50个文件', icon: 'none' }); return; }
    this._choosingFile = true;
    wx.chooseMessageFile({
      count: Math.min(50, 50 - this.data.files.length),
      type: 'file',
      extension: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'jpg', 'jpeg', 'png'],
      success: (res) => this._acceptPickedFiles(res.tempFiles),
      fail: (err) => {
        console.log('选择文件已取消或失败');
        this.setData({ isParsing: false });
      },
      complete: () => { this._choosingFile = false; }
    });
  },

  // 从手机相册选照片或直接拍照。聊天记录选择器（chooseMessageFile 的 type=file）按微信规则不含图片，
  // 照片只能走 wx.chooseMedia。相册临时文件没有 name，这里按路径上的真实后缀补「照片N.扩展名」；
  // 服务端按后缀分流且只认 JPG/JPEG/PNG，后缀对不上的图片在本地直接跳过，不上传。
  choosePhoto() {
    if (this.data.isSubmitting || this.data.pendingRequest || this._choosingFile) return;
    if (this.data.files.length >= 50) { wx.showToast({ title: '最多50个文件', icon: 'none' }); return; }
    if (typeof wx.chooseMedia !== 'function') { wx.showToast({ title: '当前微信版本过低，请升级微信后再选照片', icon: 'none' }); return; }
    this._choosingFile = true;
    wx.chooseMedia({
      count: Math.min(9, 50 - this.data.files.length), // 微信相册选择器单次最多 9 张
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['original', 'compressed'],
      success: (res) => {
        const base = this.data.files.length;
        const picked = (res.tempFiles || []).map((file, i) => {
          const ext = String(file.tempFilePath || '').match(/\.(jpe?g|png)$/i);
          return { name: `照片${base + i + 1}.${ext ? ext[1].toLowerCase() : ''}`, path: file.tempFilePath, size: file.size, type: 'image' };
        });
        const photos = picked.filter(f => /\.(jpe?g|png)$/i.test(f.name));
        if (photos.length < picked.length) {
          const hasHeic = picked.some(f => /\.heic$|\.heif$/i.test(String(f.path || '')));
          const tip = hasHeic ? '仅支持 JPG、PNG，已跳过；iPhone 请取消勾选原图再试' : '仅支持 JPG、PNG 照片，已跳过其他格式的图片';
          wx.showToast({ title: tip, icon: 'none', duration: 3000 });
        }
        this._acceptPickedFiles(photos, { singleSided: true });
      },
      fail: (err) => {
        const msg = String((err && err.errMsg) || '');
        console.log('选择照片已取消或失败:', msg);
        if (!/\bcancel\b/i.test(msg)) {
          const tip = /privacy/i.test(msg)
            ? '需同意隐私协议后才能选照片，请重试'
            : /auth|deny|denied|permission/i.test(msg)
              ? '请在微信或手机设置中允许访问相册和相机'
              : '打开相册失败，请稍后重试';
          wx.showToast({ title: tip, icon: 'none', duration: 3000 });
        }
        this.setData({ isParsing: false });
      },
      complete: () => { this._choosingFile = false; }
    });
  },

  // 缩印页「去打印」交接：默认黑白双面（避免首页上次选过「彩色作品」导致纯黑缩印被按彩印计价）。
  _ingestSuoyinHandoff(handoff) {
    if (this.data.files.length >= 50) {
      wx.showToast({ title: '文件数量已达上限（最多 50 个），请先删除部分文件', icon: 'none', duration: 2500 });
      return null;
    }
    if (!handoff || !handoff.filePath || !handoff.fileName || !/\.docx$/i.test(handoff.fileName) || !handoff.size || handoff.size > 20 * 1024 * 1024) {
      wx.showToast({ title: '缩印文件加入失败，请重新生成', icon: 'none' });
      return null;
    }
    this._acceptPickedFiles(
      [{ name: handoff.fileName, path: handoff.filePath, size: handoff.size, type: 'file' }],
      { forceBlackDuplex: true }
    );
    return this.data.files[this.data.files.length - 1] || null;
  },

  // 选文件 / 选照片 / 缩印交接共用的入库逻辑；入参统一为 [{ name, path, size, type }]。
  // opts.singleSided：照片只有一页，按单面入库（与「双面多出 1 页按单面价」同价），规格栏不再显示成「双面」。
  // opts.forceBlackDuplex：缩印纯黑文字默认黑白双面，不受首页上次彩色预设影响。
  _acceptPickedFiles(tempFiles, opts) {
    this.setData({ isParsing: true });
    const newFiles = [];
    let blockedCount = 0;

    tempFiles.slice(0, 50 - this.data.files.length).forEach(file => {
      // 计算文件扩展名与各展示属性
      const ext = file.name.split('.').pop().toLowerCase();
      const isImage = /\.(jpg|jpeg|png)$/i.test(file.name);
      let typeBadge = '';
      let badgeClass = '';
      if (ext === 'pdf') {
        typeBadge = 'PDF';
        badgeClass = 'pdf';
      } else if (ext === 'docx') {
        typeBadge = 'DOC';
        badgeClass = 'doc';
      } else if (ext === 'pptx') {
        typeBadge = 'PPT';
        badgeClass = 'ppt';
      }
      // 本地先拦截，服务端仍重新检查真实字节和转换结果。
      if (!/\.(pdf|docx?|xlsx?|pptx?|jpe?g|png)$/i.test(file.name) || !file.size || file.size > 20 * 1024 * 1024) {
        blockedCount++;
        return;
      }

      // 所有格式必须等最终 PDF 生成，不能预填页数计价。
      const pages = null;
      const isEstimated = !isImage;

      newFiles.push({
        id: Math.random().toString(36).substr(2, 9),
        name: file.name,
        path: file.path,
        size: file.size,
        type: file.type,
        isImage: isImage,
        typeBadge: typeBadge,
        badgeClass: badgeClass,
        pages: pages,
        copies: 1,
        color: opts && opts.forceBlackDuplex ? false : this.data.selectedPreset === 'color',
        partialColor: false,
        colorPages: '',
        singleSidedPages: '',
        doubleSided: opts && opts.forceBlackDuplex ? true : (opts && opts.singleSided ? false : this.data.selectedPreset !== 'color'),
        price: pages ? this.calculateFilePrice(pages, 1, false, false) : 0,
        isEstimated: isEstimated,
        printRange: '',
        printPages: pages,
        pricePending: true, detectStatus: 'queued', detectError: ''
      });
    });

    if (blockedCount > 0) {
      wx.showToast({ title: '请选择支持的非空文件，单个文件不超过20MB', icon: 'none', duration: 2500 });
    }

    // 单份上传转换完成后自动进入「可视化预览与选页」画廊；批量多份留在清单避免连环打断。
    if (newFiles.length === 1) newFiles[0]._autoOpenPreview = true;
    this.setData({
      files: [...this.data.files, ...newFiles],
      isParsing: false,
      activeFileId: newFiles.length ? newFiles[0].id : this.data.activeFileId
    });
    this.recalculateTotal();

    // Office 逐份排队转换；PDF/图片并行处理（车道调度见 _uploadAndDetect）。
    newFiles.forEach(f => this._uploadAndDetect(f));
    // 立刻落盘草稿：真机 wx.chooseMessageFile / wx.chooseMedia 返回时会紧接着触发 onShow→restoreDraft，
    // 若不先更新草稿，onHide 存下的旧空列表会把刚选的文件抹掉。
    this.saveDraft();
  },

  // 更新份数（+/- 按钮）；份数最小 1，不设上限
  updateFileCopies(e) {
    const { id, action } = e.currentTarget.dataset;
    const files = this.data.files.map(f => {
      if (f.id === id) {
        let copies;
        try { copies = Quote.integer(f.copies === '' ? 1 : f.copies, '份数', Quote.MAX_COPIES); }
        catch (err) { wx.showToast({ title: err.message, icon: 'none' }); return f; }
        if (action === 'minus') {
          if (copies <= 1) return f;
          copies = copies - 1;
        } else {
          if (copies >= Quote.MAX_COPIES) return f;
          copies = (copies || 0) + 1;
        }
        return this.recomputeFile({ ...f, copies });
      }
      return f;
    });
    this.setData({ files });
    this.recalculateTotal();
  },

  // 手动输入份数（实时）；空或非法值暂存为空，失焦时归一到 1
  inputFileCopies(e) {
    const { id } = e.currentTarget.dataset;
    const raw = e.detail.value;
    const val = raw;
    const files = this.data.files.map(f => {
      if (f.id === id) return this.recomputeFile({ ...f, copies: val });
      return f;
    });
    this.setData({ files });
    this.recalculateTotal();
  },

  // 份数失焦：空/非法值归一到 1
  blurFileCopies(e) {
    const { id } = e.currentTarget.dataset;
    const raw = e.detail.value;
    const val = raw === '' ? 1 : raw;
    const files = this.data.files.map(f => {
      if (f.id === id) {
        return this.recomputeFile({ ...f, copies: val });
      }
      return f;
    });
    this.setData({ files });
    this.recalculateTotal();
  },

  // 打印颜色：黑白 / 全部彩色 / 部分彩色（填彩色页码，其余按黑白）
  setColorMode(e) {
    const { id, mode } = e.currentTarget.dataset;
    const files = this.data.files.map(f => {
      if (f.id !== id) return f;
      const next = mode === 'color' ? { color: true, partialColor: false, colorPages: '', colorSuggestionDismissed: true } : mode === 'partial' ? { color: false, partialColor: true, colorSuggestionDismissed: true } : { color: false, partialColor: false, colorPages: '', colorSuggestionDismissed: true };
      return this.recomputeFile({ ...f, ...next });
    });
    this.setData({ files });
    this.recalculateTotal();
  },
  inputColorPages(e) {
    const { id } = e.currentTarget.dataset;
    this.setData({ files: this.data.files.map(f => f.id === id ? this.recomputeFile({ ...f, colorPages: e.detail.value }) : f) });
    this.recalculateTotal();
  },
  revertColorSuggestion(e) {
    if (this.data.pendingRequest || this.data.isSubmitting) return;
    const { id } = e.currentTarget.dataset;
    const files = this.data.files.map(f => f.id === id
      ? this.recomputeFile({ ...f, color: false, partialColor: false, colorPages: '', colorSuggestionDismissed: true })
      : f);
    this.setData({ files });
    this.recalculateTotal();
    this.saveDraft();
  },
  dismissColorSuggestion(e) {
    if (this.data.pendingRequest || this.data.isSubmitting) return;
    const { id } = e.currentTarget.dataset;
    const files = this.data.files.map(f => f.id === id
      ? this.recomputeFile({ ...f, colorSuggestionDismissed: true })
      : f);
    this.setData({ files });
    this.saveDraft();
  },

  // 打印方式：双面 / 单面 / 部分单面（填单面页码，其余页双面），与「打印颜色」三段对称
  setSideMode(e) {
    const { id, mode } = e.currentTarget.dataset;
    if (!['duplex', 'single', 'partial'].includes(mode)) return;
    const files = this.data.files.map(f => {
      if (f.id !== id) return f;
      // 切到「部分单面」时若还没填页码，默认把第 1 页设为单面，与「部分彩色」的默认一致
      if (mode === 'partial') return this.recomputeFile({ ...f, doubleSided: true, partialSingle: true, singleSidedPages: String(f.singleSidedPages || '').trim() || (f.pages > 0 ? '1' : '') });
      return this.recomputeFile({ ...f, doubleSided: mode === 'duplex', partialSingle: false, singleSidedPages: '' });
    });
    this.setData({ files });
    this.recalculateTotal();
  },
  inputSingleSidedPages(e) {
    const { id } = e.currentTarget.dataset;
    this.setData({ files: this.data.files.map(f => f.id === id ? this.recomputeFile({ ...f, doubleSided: true, partialSingle: true, singleSidedPages: e.detail.value }) : f) });
    this.recalculateTotal();
  },

  // 方案 A：批量统一颜色（全部黑白 / 全部彩印），仅对当前列表生效
  batchSetColor(e) {
    if (this.data.pendingRequest || this.data.isSubmitting) return;
    if (!this.data.files.length) return;
    const color = String(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.color) === '1';
    const files = this.data.files.map(f => this.recomputeFile({
      ...f,
      color,
      partialColor: false,
      colorPages: '',
      colorSuggestionDismissed: true
    }));
    this.setData({ files });
    this.recalculateTotal();
    this.saveDraft();
    if (wx && typeof wx.showToast === 'function') {
      wx.showToast({ title: color ? `已将全部 ${files.length} 份设为彩印` : `已将全部 ${files.length} 份设为黑白`, icon: 'none', duration: 1500 });
    }
  },

  // 方案 A：批量统一单双面（全部双面 / 全部单面），仅对当前列表生效；同时清掉单面页码，才是真正的「全部」
  batchSetDoubleSided(e) {
    if (this.data.pendingRequest || this.data.isSubmitting) return;
    if (!this.data.files.length) return;
    const doubleSided = String(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.duplex) === '1';
    const files = this.data.files.map(f => this.recomputeFile({ ...f, doubleSided, singleSidedPages: '', partialSingle: false }));
    this.setData({ files });
    this.recalculateTotal();
    this.saveDraft();
    if (wx && typeof wx.showToast === 'function') {
      wx.showToast({ title: doubleSided ? `已将全部 ${files.length} 份设为双面` : `已将全部 ${files.length} 份设为单面`, icon: 'none', duration: 1500 });
    }
  },

  // 输入打印范围（实时解析并提示实际打印页数 / 格式错误）
  inputPrintRange(e) {
    const { id } = e.currentTarget.dataset;
    const val = e.detail.value;
    const files = this.data.files.map(f => f.id === id ? this.recomputeFile({ ...f, printRange: val }) : f);
    this.setData({ files });
    this.recalculateTotal();
  },

  // 删除文件
  removeFile(e) {
    if (this.data.isSubmitting) return; // 提交上传期间锁定文件列表
    const { id } = e.currentTarget.dataset;
    const index = this.data.files.findIndex(f => f.id === id);
    if (index < 0) return;
    this._lastRemoved = { file: this.data.files[index], index };
    const files = this.data.files.filter(f => f.id !== id);
    this.setData({ files, activeFileId: files.some(f => f.id === this.data.activeFileId) ? this.data.activeFileId : (files[0] || {}).id || '', undoFileName: this._lastRemoved.file.name });
    this.recalculateTotal();
    clearTimeout(this._undoTimer);
    this._undoTimer = setTimeout(() => { this._lastRemoved = null; if (!this._disposed) this.setData({ undoFileName: '' }); }, 4000);
  },

  // 撤销刚才的移除：放回原位置，计价随之恢复
  undoRemove() {
    const last = this._lastRemoved;
    clearTimeout(this._undoTimer);
    this._lastRemoved = null;
    if (!last || this.data.isSubmitting) { this.setData({ undoFileName: '' }); return; }
    const files = this.data.files.slice();
    files.splice(Math.min(last.index, files.length), 0, last.file);
    this.setData({ files, undoFileName: '' });
    this.recalculateTotal();
    // 移除时还在排队/上传/转换的文件，其后台进度已被丢弃；放回后重新处理，不让它卡在「处理中」
    if (['queued', 'uploading', 'detecting'].includes(last.file.detectStatus)) this._uploadAndDetect(last.file);
  },

  // ==================== 可信上传（P0-A） ====================
  // 上传资格与文件归属由服务端认定（fileLedger 云函数），客户端不再直写 pendingFiles 台账：
  // reserve（服务端签发含随机 token 的 cloudPath）→ 按签发路径上传 → confirm（服务端核对
  // 路径匹配 + 文件真实存在 + 归属人，state→uploaded）。下单/解析只认台账 uploadId。
  async _reserveUploadSlot(fileName, fileSize) {
    const res = await wx.cloud.callFunction({
      name: 'fileLedger',
      data: { action: 'reserve', fileName: fileName, fileSize }
    });
    const result = (res && res.result) || {};
    if (result.code !== 0 || !result.uploadId || !result.cloudPath) {
      throw new Error(result.message || '获取上传凭证失败');
    }
    return result;
  },

  async _confirmUpload(uploadId, fileID) {
    const res = await wx.cloud.callFunction({
      name: 'fileLedger',
      data: { action: 'confirm', uploadId: uploadId, fileID: fileID }
    });
    const result = (res && res.result) || {};
    if (result.code !== 0) {
      throw new Error(result.message || '文件上传确认失败');
    }
    return result;
  },

  // 统一上传：reserve → uploadFile（带实时进度回调）→ confirm，返回 { uploadId, fileID }
  async _uploadViaLedger(f, onProgress) {
    if (Backend.enabled(app)) return Backend.client(wx).upload(f);
    const slot = await this._reserveUploadSlot(f.name, f.size);
    const uploadRes = await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
      let lastPct = -1;
      const ret = wx.cloud.uploadFile({
        cloudPath: slot.cloudPath,
        filePath: f.path,
        success: res => done(resolve, res),
        fail: err => done(reject, err)
      });
      if (ret && typeof ret.onProgressUpdate === 'function' && typeof onProgress === 'function') {
        ret.onProgressUpdate(p => {
          const pct = p && Number.isFinite(p.progress) ? Math.max(0, Math.min(99, Math.round(p.progress))) : -1;
          if (pct >= 0 && pct !== lastPct) { lastPct = pct; onProgress(pct); }
        });
      }
      if (ret && typeof ret.then === 'function') ret.then(res => done(resolve, res), err => done(reject, err));
    });
    await this._confirmUpload(slot.uploadId, uploadRes.fileID);
    return { uploadId: slot.uploadId, fileID: uploadRes.fileID };
  },

  // 排队生成最终 PDF，再获取其真实页数与内容校验值。
  // 失败 / 超时给用户轻量 toast 提示（用 wx.nextTick 推到下一 tick，避免与 setData 冲突）
  async _uploadAndDetect(f) {
    this._detectJobs = this._detectJobs || new Set();
    if (this._detectJobs.has(f.id)) return;
    this._detectJobs.add(f.id);
    // 双车道并行调度：云端已接腾讯云数据万象，Office 可 3 路并行转换；PDF/图片 5 路并行；
    // 网页后端的繁忙门闩覆盖所有上传，Backend 模式整体保持串行（serial 车道）。
    const lanes = this._detectLanes = this._detectLanes || {
      office: { limit: 3, active: 0, queue: [] },
      light: { limit: 5, active: 0, queue: [] },
      serial: { limit: 1, active: 0, queue: [] }
    };
    const lane = Backend.enabled(app) ? lanes.serial
      : /\.(docx?|xlsx?|pptx?)$/i.test(String(f.name || '')) ? lanes.office : lanes.light;
    const release = await new Promise(resolve => { lane.queue.push(resolve); this._pumpDetectLane(lane); });
    try { return await this._processPdfFile(f); }
    finally { release(); this._detectJobs.delete(f.id); }
  },
  _pumpDetectLane(lane) {
    while (lane.active < lane.limit && lane.queue.length) {
      const enter = lane.queue.shift();
      lane.active++;
      enter(() => { lane.active--; this._pumpDetectLane(lane); });
    }
  },
  async _processPdfFile(f) {
    if (!this.data.files.some(x => x.id === f.id)) return;
    const waitStartedAt = Date.now();
    const patch = fields => {
      const waitSeconds = Math.max(0, Math.floor((Date.now() - waitStartedAt) / 1000));
      const idx = this.data.files.findIndex(x => x.id === f.id);
      if (idx >= 0) this.setData({ ['files[' + idx + ']']: this.recomputeFile({ ...this.data.files[idx], waitStartedAt, waitSeconds, ...fields }) });
      this.recalculateTotal();
    };
    // 所有等待文件共用一个每秒计时器，一次 setData 批量回写等待秒数；秒数不影响计价，跳过总价重算。
    this._waitSince = this._waitSince || new Map();
    this._waitSince.set(f.id, waitStartedAt);
    this._startWaitTicker();
    try {
      patch({ detectStatus: f.uploadId ? 'detecting' : 'uploading', detectError: '', uploadPercent: f.uploadId ? null : 0 });
      const freshUpload = !(f.uploadId && f.fileID);
      const creds = freshUpload ? await this._uploadViaLedger(f, pct => patch({ detectStatus: 'uploading', uploadPercent: pct })) : f;
      patch({ fileID: creds.fileID, uploadId: creds.uploadId, ...(creds.uploadedAt ? { uploadedAt: creds.uploadedAt } : {}), detectStatus: 'detecting', uploadPercent: 100 });
      const hasInlinePdf = freshUpload && Backend.enabled(app) && Number.isInteger(creds.pages) && creds.pages >= 1 && /^[a-f0-9]{64}$/.test(creds.printPdfSha256 || '');
      // 单份上传自动进预览时附带首屏缩略图实现秒开；多份批量上传时跳过预渲染（点开预览时按需加载，不删缩略图功能，避免挤占并发）。
      const includeThumbs = !!f._autoOpenPreview;
      const r = hasInlinePdf ? { code: 0, ...creds } : ((await Backend.callFunction(wx, app, { name: 'parsePdfPreview', data: { uploadId: creds.uploadId, includeThumbs } })).result || {});
      if (r.httpStatus === 410) throw Object.assign(Error(r.message), { status: 410 });
      if (r.code !== 0 || !Number.isInteger(r.pages) || r.pages < 1 || !/^[a-f0-9]{64}$/.test(r.printPdfSha256 || '')) throw Error(r.error || r.message || 'PDF 处理未完成，请重试');
      if (Array.isArray(r.initialThumbs) && r.initialThumbs.length && app && app.globalData) {
        await this._seedInitialThumbs(creds.uploadId, r.printPdfSha256, r.initialThumbs);
      }
      const cur = this.data.files.find(x => x.id === f.id) || f;
      const detectedColorPages = Array.isArray(r.detectedColorPages)
        ? [...new Set(r.detectedColorPages.map(Number).filter(p => Number.isInteger(p) && p >= 1 && p <= r.pages))].sort((a, b) => a - b)
        : [];
      const colorDetectSkipped = r.colorDetectSkipped === true;
      const userAlreadySetColor = !!(cur.color || cur.partialColor || String(cur.colorPages || '').trim() || cur.colorSuggestionDismissed);
      let colorAutoPatch = {
        detectedColorPages,
        colorDetectSkipped,
        colorSuggestion: '',
        colorSuggestionMode: '',
        colorSuggestionDismissed: false
      };
      if (!userAlreadySetColor) {
        if (detectedColorPages.length > 0) {
          if (r.pages === 1) {
            colorAutoPatch = {
              ...colorAutoPatch,
              color: true,
              partialColor: false,
              colorPages: '',
              colorSuggestion: '1',
              colorSuggestionMode: 'color'
            };
          } else {
            const compressed = PagePicker.compressPages(detectedColorPages);
            colorAutoPatch = {
              ...colorAutoPatch,
              color: false,
              partialColor: true,
              colorPages: compressed,
              colorSuggestion: compressed,
              colorSuggestionMode: 'partial'
            };
          }
        } else if (colorDetectSkipped) {
          colorAutoPatch = {
            ...colorAutoPatch,
            colorSuggestionMode: 'skipped'
          };
        }
      } else {
        colorAutoPatch.colorSuggestionDismissed = true;
      }
      patch({ pages: r.pages, uploadedAt: r.uploadedAt, printPdfSha256: r.printPdfSha256, printPdfVersion: r.printPdfVersion, printPdfName: r.printPdfName, isEstimated: false, pageCountSource: r.pageCountSource || 'unknown',
        pageCountVerified: r.pageCountVerified === true, ...colorAutoPatch, detectStatus: 'ready', detectError: '', waitStartedAt: null, waitSeconds: 0, uploadPercent: null, _autoOpenPreview: false });
      const shouldAutoPreview = route === 'home' && f._autoOpenPreview && !this._disposed &&
        !this.data.editingFileId && !this.data.infoSheet && !this.data.showProfileModal &&
        wx && typeof wx.navigateTo === 'function';
      if (shouldAutoPreview) {
        const latest = this.data.files.find(x => x.id === f.id);
        if (latest && latest.detectStatus === 'ready' && latest.printPdfSha256) {
          this.saveDraft();
          this._openPreviewForFile(latest);
        }
      }
    } catch (err) {
      patch({ ...(err.status === 410 ? { uploadId: '', fileID: '', uploadedAt: '', printPdfSha256: '' } : {}), pages: null, detectStatus: 'failed', detectError: err.message || '处理失败，请重试', waitStartedAt: null, waitSeconds: 0, uploadPercent: null });
    } finally {
      this._waitSince.delete(f.id);
      if (!this._waitSince.size && this._waitTicker) { clearInterval(this._waitTicker); this._waitTicker = null; }
      this.saveDraft();
    }
  },
  _startWaitTicker() {
    if (this._waitTicker) return;
    this._waitTicker = setInterval(() => {
      const patch = {};
      for (const [id, startedAt] of this._waitSince) {
        const idx = this.data.files.findIndex(x => x.id === id);
        if (idx < 0) { this._waitSince.delete(id); continue; }
        const waitSeconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
        patch['files[' + idx + ']'] = this.recomputeFile({ ...this.data.files[idx], waitSeconds });
      }
      if (Object.keys(patch).length) this.setData(patch);
      if (!this._waitSince.size) { clearInterval(this._waitTicker); this._waitTicker = null; }
    }, 1000);
    if (typeof this._waitTicker.unref === 'function') this._waitTicker.unref();
  },
  retryFile(e) {
    if (this.data.pendingRequest || this.data.isSubmitting) return;
    const f = this.data.files.find(x => x.id === e.currentTarget.dataset.id);
    if (f) return this._uploadAndDetect(f);
  },
  selectFile(e) { this.setData({ activeFileId: e.currentTarget.dataset.id }); },
  applyPreset(e) {
    if (this.data.pendingRequest || this.data.isSubmitting) return;
    const selectedPreset = e.currentTarget.dataset.preset;
    if (!['daily', 'color'].includes(selectedPreset)) return;
    this.setData({ selectedPreset });
  },
  openSpecs(e) {
    if (this.data.pendingRequest || this.data.isSubmitting) return;
    const id = e.currentTarget.dataset.id;
    if (!this.data.files.some(f => f.id === id)) return;
    Layers.open(this, 'editingFileId', id, { activeFileId: id, showFileNotice: false });
  },
  closeSpecs() { this.saveDraft(); Layers.close(this, 'editingFileId', ''); },
  closeInfo() { Layers.close(this, 'infoSheet', ''); },
  showHelp() { Layers.open(this, 'infoSheet', 'help', { showFileNotice: false }); },
  showPrivacy() { Layers.open(this, 'infoSheet', 'privacy', { showFileNotice: false }); },
  showTerms() { Layers.open(this, 'infoSheet', 'terms', { showFileNotice: false }); },
  _prefetchPreviewPdf(f) {
    if (!f || !f.uploadId || !f.printPdfSha256 || Backend.enabled(app)) return;
    if (!wx.cloud || typeof wx.cloud.callFunction !== 'function' || typeof wx.downloadFile !== 'function' || !app || !app.globalData) return;
    const key = f.uploadId + ':' + f.printPdfSha256;
    const cache = app.globalData._pdfPreviewCache = app.globalData._pdfPreviewCache || {};
    if (cache[key]) return;
    const p = Promise.resolve().then(() => wx.cloud.callFunction({
      name: 'parsePdfPreview',
      data: { action: 'getPrintPdf', uploadId: f.uploadId, printPdfSha256: f.printPdfSha256 }
    })).then(response => {
      const r = (response && response.result) || {};
      if (r.code !== 0 || r.printPdfSha256 !== f.printPdfSha256 || !/^https:\/\//.test(r.url || '')) throw Error(r.message || '无法获取当前打印 PDF，请重试。');
      return new Promise((resolve, reject) => wx.downloadFile({
        url: r.url,
        success: res => res && res.statusCode === 200 && res.tempFilePath ? resolve(res.tempFilePath) : reject(Error('PDF 下载失败，请重试。')),
        fail: () => reject(Error('PDF 下载失败，请检查网络后重试。'))
      }));
    }).then(tempFilePath => {
      cache[key] = tempFilePath;
      return tempFilePath;
    }).catch(err => {
      if (cache[key] === p) delete cache[key];
      throw err;
    });
    cache[key] = p;
    p.catch(() => {});
  },
  _seedInitialThumbs(uploadId, printPdfSha256, thumbs) {
    if (!uploadId || !printPdfSha256 || !Array.isArray(thumbs) || !thumbs.length || !app || !app.globalData) {
      return Promise.resolve();
    }
    const key = `${uploadId}:${printPdfSha256}`;
    const cache = app.globalData._pdfThumbCache = app.globalData._pdfThumbCache || {};
    const entry = cache[key] || (cache[key] = {});
    const canWrite = !!(wx && typeof wx.getFileSystemManager === 'function' && wx.env && wx.env.USER_DATA_PATH);
    const shortKey = key.replace(/[^a-zA-Z0-9]/g, '').slice(-16);
    const fs = canWrite ? wx.getFileSystemManager() : null;
    return Promise.all(thumbs.map(item => {
      if (!item || !Number.isInteger(item.page) || typeof item.dataUrl !== 'string') return Promise.resolve();
      if (!fs) { entry[item.page] = item; return Promise.resolve(); }
      const m = item.dataUrl.match(/^data:image\/(jpeg|png);base64,(.+)$/);
      if (!m) { entry[item.page] = item; return Promise.resolve(); }
      const ext = m[1] === 'png' ? 'png' : 'jpg';
      const filePath = `${wx.env.USER_DATA_PATH}/milo_t_${shortKey}_${item.page}.${ext}`;
      return new Promise(resolve => {
        try {
          fs.writeFile({
            filePath, data: m[2], encoding: 'base64',
            success: () => { entry[item.page] = { ...item, dataUrl: filePath, fallbackDataUrl: item.dataUrl }; resolve(); },
            fail: () => { entry[item.page] = item; resolve(); }
          });
        } catch (_) { entry[item.page] = item; resolve(); }
      });
    }));
  },
  _openPreviewForFile(f) {
    if (!f || !f.printPdfSha256 || f.detectStatus !== 'ready') return;
    if (!this.saveDraft()) return;
    app.globalData.printPreviewFile = { ...f };
    app.globalData.printPreviewFiles = (this.data.files || [])
      .filter(x => x.printPdfSha256 && (!x.detectStatus || x.detectStatus === 'ready'))
      .map(x => ({ ...x }));
    // 进入缩略图画廊时不抢先下载整份大 PDF，把手机带宽与云函数并发优先让给首屏缩略图；
    // 用户点击右上角「全屏 PDF ↗」时再按需下载。
    wx.navigateTo({ url: '/pages/print-preview/print-preview' });
  },
  previewFile(e) {
    if (this.data.pendingRequest || this.data.isSubmitting) return;
    const f = this.data.files.find(x => x.id === e.currentTarget.dataset.id);
    if (!f) return;
    if (!f.printPdfSha256 || f.detectStatus !== 'ready') { wx.showToast({ title: '请等待打印 PDF 处理完成', icon: 'none' }); return; }
    this._openPreviewForFile(f);
  },
  _prefsKey() { return 'milo_customer_prefs_v1_' + (app.globalData.openid || 'default'); },
  _saveCustomerPrefs() {
    try {
      if (!wx || typeof wx.setStorageSync !== 'function' || !app.globalData.openid) return;
      wx.setStorageSync(this._prefsKey(), {
        pickupMode: this.data.pickupMode === 'delivery' ? 'delivery' : 'pickup',
        address: String(this.data.address || '').trim(),
        phone: String(this.data.phone || '').trim()
      });
    } catch (_) {}
  },
  _restoreCustomerPrefs() {
    try {
      if (!wx || typeof wx.getStorageSync !== 'function' || !app.globalData.openid) return;
      const p = wx.getStorageSync(this._prefsKey());
      if (!p || typeof p !== 'object') return;
      const patch = {};
      if ((p.pickupMode === 'pickup' || p.pickupMode === 'delivery') && !this.data.files.length) patch.pickupMode = p.pickupMode;
      if (p.address && !this.data.address) patch.address = String(p.address).trim();
      if (p.phone && !this.data.phone) patch.phone = String(p.phone).trim();
      if (Object.keys(patch).length) this.setData(patch);
    } catch (_) {}
  },
  _draftKey() { return 'milo_print_draft_v2_' + app.globalData.openid; },
  saveDraft() {
    if (!app.globalData.openid) return false;
    const d = this.data;
    const draft = { files: d.files, pickupMode: d.pickupMode, selectedTime: d.selectedTime || 'asap',
      selectedTimeLabel: d.selectedTimeLabel || '尽快打印', address: d.address, phone: d.phone, remark: d.remark, activeFileId: d.activeFileId };
    try { wx.setStorageSync(this._draftKey(), draft); this.setData({ draftError: '' }); return true; }
    catch (err) { this.setData({ draftError: '无法保存草稿，尚未进入下一步。请释放存储空间后重试。' }); return false; }
  },
  restoreDraft() {
    if (!app.globalData.openid) return;
    try {
      const d = wx.getStorageSync(this._draftKey());
      if (d && Array.isArray(d.files)) {
        const storedIds = new Set(d.files.map(f => f && f.id).filter(Boolean));
        const restored = d.files.map(({ bumpAnim, ...f }) => {
          const inFlight = ['queued', 'uploading', 'detecting'].includes(f.detectStatus);
          const active = this._detectJobs && this._detectJobs.has(f.id);
          // 在途任务可能已把新凭证写进内存但尚未落盘，保留内存版本，避免被旧草稿抹掉。
          if (active) { const live = this.data.files.find(x => x.id === f.id); if (live) return this.recomputeFile(live); }
          if (!f.printPdfSha256 && !inFlight) return this.recomputeFile({ ...f, pages: null, detectStatus: 'failed', detectError: '请重试处理，生成最终打印 PDF。' });
          return this.recomputeFile(inFlight && !active ? { ...f, detectStatus: 'failed', detectError: '上次识别中断，请重试；临时文件失效请重新选择。' } : f);
        });
        // 真机选文件时 onHide/onShow 可能与 chooseMessageFile 竞态：绝不丢弃内存中仍在处理的新文件。
        const liveExtra = (this.data.files || [])
          .filter(x => x && !storedIds.has(x.id) && this._detectJobs && this._detectJobs.has(x.id))
          .map(x => this.recomputeFile(x));
        const files = [...restored, ...liveExtra];
        const activeFileId = liveExtra.length ? liveExtra[0].id : d.activeFileId;
        const selectedTime = d.selectedTime || 'asap';
        const selectedTimeLabel = selectedTime === 'asap' ? '尽快打印' : (d.selectedTimeLabel || '');
        this.setData({ ...d, files, activeFileId, selectedTime, selectedTimeLabel }); this.recalculateTotal();
      }
    } catch (err) { this.setData({ draftError: '无法读取草稿，请重试。' }); }
  },
  goToConfirm() {
    this.handleOrder();
  },
  openTimePicker() { this.generateTimeSlots(); this.setData({ showTimePicker: true }); },
  closeTimePicker() { this.setData({ showTimePicker: false }); },
  changeTime(e) {
    const slot = this.data.timeSlots[Number(e.detail.value)];
    if (slot) this.selectTime({ currentTarget: { dataset: { value: slot.value } } });
  },
  openAdmin() { if (app.globalData.isAdmin === true) wx.navigateTo({ url: '/pages/admin/admin' }); },
  showPrices() { Layers.open(this, 'infoSheet', 'prices', { showFileNotice: false }); },
  showFormats() { Layers.open(this, 'infoSheet', 'formats', { showFileNotice: false }); },
  showNotice() { Layers.open(this, 'infoSheet', 'notice', { showFileNotice: false }); },
  switchInfoTab(e) {
    const tab = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.tab;
    if (['prices', 'formats', 'notice', 'help', 'privacy', 'terms'].includes(tab)) {
      this.setData({ infoSheet: tab });
    }
  },
  // 默认「尽快打印」，也可任选未来 7 天北京时间整点/半点。
  generateTimeSlots() {
    const timeSlots = [{ value: 'asap', label: '尽快打印（默认）' }, ...Appointment.slots(this._now())];
    const current = this.data.selectedTime || 'asap';
    const expired = current !== 'asap' && !Appointment.valid(current, this._now());
    this.setData({
      timeSlots,
      ...(expired ? { selectedTime: 'asap', selectedTimeLabel: '尽快打印', appointmentError: '' } : {
        selectedTime: current,
        selectedTimeLabel: current === 'asap' ? '尽快打印' : this.data.selectedTimeLabel,
        appointmentError: ''
      })
    });
  },
  _now() { return Date.now(); },

  // 选择取件方式
  selectPickupMode(e) {
    const mode = e.currentTarget.dataset.mode;
    this.setData({ pickupMode: mode });
    this._saveCustomerPrefs();
    this.generateTimeSlots();
    this.recalculateTotal();
  },

  // 选择时间段
  selectTime(e) {
    if (e.currentTarget.dataset.disabled) return;
    const value = e.currentTarget.dataset.value || 'asap';
    const slot = this.data.timeSlots.find(s => s.value === value);
    this.setData({
      selectedTime: value,
      selectedTimeLabel: value === 'asap' ? '尽快打印' : (slot ? slot.label : '尽快打印'),
      appointmentError: ''
    });
  },

  // 输入备注
  inputRemark(e) {
    this.setData({ remark: e.detail.value });
  },

  // 输入配送地址
  inputAddress(e) {
    this.setData({ address: e.detail.value });
    this._saveCustomerPrefs();
  },

  // 输入手机号
  inputPhone(e) {
    this.setData({ phone: e.detail.value });
    this._saveCustomerPrefs();
  },

  // ==================== 头像昵称与手机号注册（顾客身份） ====================
  openProfileModal() {
    const initialPhone = String(this.data.profile.phone || this.data.phone || '').trim();
    Layers.open(this, 'showProfileModal', true, {
      showFileNotice: false,
      nicknameInput: this.data.profile.nickname || '',
      phoneInput: initialPhone,
      phoneValid: /^1[3-9]\d{9}$/.test(initialPhone),
      authError: '',
      tempAvatarPath: ''
    });
  },

  closeProfileModal() {
    if (!this.data.savingProfile) {
      this.setData({ authSkipped: true, authError: '' });
      Layers.close(this, 'showProfileModal', false);
    }
  },

  // 微信「头像昵称填写能力」：点头像由微信给出用户自己的头像
  onChooseAvatar(e) {
    this.setData({ tempAvatarPath: e.detail.avatarUrl, authError: '' });
  },

  onNicknameInput(e) {
    this.setData({ nicknameInput: e.detail.value, authError: '' });
  },

  onPhoneInput(e) {
    const val = String((e && e.detail && e.detail.value) || '').replace(/\D/g, '').slice(0, 11);
    this.setData({
      phoneInput: val,
      phoneValid: /^1[3-9]\d{9}$/.test(val),
      authError: ''
    });
  },

  clearPhoneInput() {
    this.setData({ phoneInput: '', phoneValid: false, authError: '' });
  },

  toggleAuthAgree() {
    this.setData({ authAgreed: this.data.authAgreed === false, authError: '' });
  },

  async saveProfile(e) {
    if (this.data.savingProfile) return;
    const nickname = (this.data.nicknameInput || '').trim();
    if (!nickname) {
      this.setData({ authError: '请填写微信昵称或取件称呼' });
      wx.showToast({ title: '请填一个取件称呼', icon: 'none' });
      return;
    }
    const requireAgree = !!(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.requireAgree);
    const rawPhone = String(this.data.phoneInput || '').trim();
    if (requireAgree && this.data.authAgreed === false) {
      this.setData({ authError: '请先阅读并勾选同意《用户服务协议》和《隐私政策》' });
      wx.showToast({ title: '请先勾选同意协议与隐私政策', icon: 'none' });
      return;
    }
    // 手机号必填（店主 2026-12-16 定）：老板靠它联系下单人。只能校验格式，个人主体无法验真
    const finalPhone = rawPhone || this.data.profile.phone || '';
    if (!/^1[3-9]\d{9}$/.test(finalPhone)) {
      this.setData({ authError: '请输入有效的 11 位中国大陆手机号' });
      wx.showToast({ title: '请填写有效的11位手机号', icon: 'none' });
      return;
    }
    if (this.data.authAgreed === false) {
      this.setData({ authError: '请先阅读并勾选同意《用户服务协议》和《隐私政策》' });
      wx.showToast({ title: '请先勾选同意协议与隐私政策', icon: 'none' });
      return;
    }
    this.setData({ savingProfile: true, authError: '' });
    try {
      // 新选的头像是临时文件，先传云存储；没换头像则沿用旧的
      let avatarFileID = this.data.profile.avatarFileID || '';
      if (this.data.tempAvatarPath && Backend.enabled(app)) {
        const saved = await new Promise((resolve, reject) => wx.saveFile({ tempFilePath: this.data.tempAvatarPath, success: resolve, fail: () => reject(Error('头像保存失败，请重试')) }));
        avatarFileID = saved.savedFilePath;
        wx.setStorageSync('milo_aliyun_avatar_' + app.globalData.openid, avatarFileID);
      }
      if (this.data.tempAvatarPath && !Backend.enabled(app)) {
        const uploadRes = await wx.cloud.uploadFile({
          cloudPath: `avatars/${app.globalData.openid || 'user'}_${Date.now()}.png`,
          filePath: this.data.tempAvatarPath
        });
        avatarFileID = uploadRes.fileID;
      }
      const res = await Backend.callFunction(wx, app, {
        name: 'getUserProfile',
        data: { action: 'update', nickname, avatarFileID, phone: finalPhone }
      });
      if (!res.result || res.result.code !== 0) {
        throw new Error((res.result && res.result.message) || '保存失败');
      }
      const authRecord = { nickname, avatarFileID, phone: finalPhone };
      try {
        if (wx.setStorageSync && app.globalData.openid) {
          wx.setStorageSync(this._authStorageKey(), authRecord);
        }
      } catch (_) {}
      app.globalData.userInfo = { ...res.result.data, nickname, avatarFileID, phone: finalPhone };
      const phoneMasked = this._maskPhone(finalPhone);
      const nextPatch = {
        profile: { nickname, avatarFileID, phone: finalPhone, phoneMasked },
        authError: ''
      };
      if (finalPhone && !this.data.phone) nextPatch.phone = finalPhone;
      this.setData(nextPatch);
      Layers.close(this, 'showProfileModal', false);
      // 不自动代点提交：订阅消息授权必须由用户亲手点按触发，否则新顾客收不到通知
      wx.showToast({ title: '已保存，点「提交打印」继续', icon: 'none' });
    } catch (err) {
      console.error('保存头像昵称失败:', err);
      this.setData({ authError: err.message || '保存失败，请重试' });
      wx.showToast({ title: err.message || '保存失败', icon: 'none' });
    } finally {
      this.setData({ savingProfile: false });
    }
  },

  // 提交订单 — 通过云函数，服务端计算价格
  handleOrder() {
    if (this.data.isSubmitting) return;
    if (this.data.pendingRequest) { this.recoverRequest(); return; }
    if (!app.globalData.openid) {
      wx.showToast({ title: '正在获取用户信息，请稍后', icon: 'none' });
      return;
    }

    if (this.data.files.length === 0) {
      wx.showToast({ title: '请先选择文件', icon: 'none' });
      return;
    }

    // 店家休息中：先说清楚，免得顾客填完资料才被拦下
    if (this.data.shopClosed) {
      wx.showModal({ title: '店家休息中', content: '现在暂停接单，文件已为你保留，营业后可直接提交。', showCancel: false, confirmText: '知道了' });
      return;
    }

    // 头像选填；称呼 + 手机号必填（老板靠手机号联系下单人）。宿舍配送填了楼栋与手机也可直接提交
    this.syncProfile(app.globalData.userInfo);
    const hasDeliveryContact = this.data.pickupMode === 'delivery' && String(this.data.address || '').trim() && /^1\d{10}$/.test(String(this.data.phone || '').trim());
    const profileComplete = !!this.data.profile.nickname && /^1\d{10}$/.test(String(this.data.profile.phone || '').trim());
    if (!profileComplete && !hasDeliveryContact) {
      this.openProfileModal();
      return;
    }

    this._submitOrder();
  },

  async _submitOrder() {
    if (this.data.isSubmitting || this._submittingLock) return;
    if (this.data.pendingRequest) { await this.recoverRequest(); return; }
    const selectedTime = this.data.selectedTime || 'asap';
    if (!Appointment.valid(selectedTime, this._now())) {
      this.generateTimeSlots();
      wx.showToast({ title: '预约时间已过，已自动切回尽快打印', icon: 'none' });
      return;
    }
    if (!this.data.files.length) { wx.showToast({ title: '请先选择文件', icon: 'none' }); return; }
    const invalid = this.data.files.find(f => f.rangeError || f.colorError);
    if (invalid) { wx.showToast({ title: invalid.colorError || invalid.rangeError, icon: 'none' }); return; }
    // 自动计价闸门：任一文件页数未识别就不能下单（服务端也会拒单，这里提前拦截并给出可操作提示）
    const unknown = this.data.files.find(f => !f.printPdfSha256 || f.pricePending || f.pages === undefined || f.pages === null || f.pages === '' || (f.detectStatus && f.detectStatus !== 'ready'));
    if (unknown) {
      wx.showToast({ title: `「${unknown.name}」PDF 未处理完成，请等待或重试`, icon: 'none', duration: 2500 });
      return;
    }
    if (!this.data.pickupMode) {
      wx.showToast({ title: '请选择取件方式', icon: 'none' });
      return;
    }

    if (this.data.pickupMode === 'delivery') {
      if (!this.data.address.trim()) {
        wx.showToast({ title: route === 'home' ? '请填写配送地址' : '请点「修改」填写楼栋房间', icon: 'none' });
        return;
      }
      if (!/^1\d{10}$/.test(this.data.phone.trim())) {
        wx.showToast({ title: '请填写有效的11位手机号', icon: 'none' });
        return;
      }
    }

    // 订阅消息授权：必须在点击手势内同步唤起，并等顾客点完「允许/取消」再真正发单，
    // 防止下单太快或页面跳转打断微信授权弹窗导致「提交成功」「打印完成」通知未获得授权。
    this._submittingLock = true;
    const tmplIds = Backend.enabled(app) ? [] : Object.values(SUBSCRIBE_TEMPLATES).filter(Boolean);
    if (tmplIds.length && wx && typeof wx.requestSubscribeMessage === 'function') {
      await new Promise(resolve => {
        let settled = false;
        const finish = () => { if (!settled) { settled = true; resolve(); } };
        const requestBatch = (ids, onDone) => {
          if (!ids.length) { onDone(); return; }
          try {
            wx.requestSubscribeMessage({
              tmplIds: ids,
              complete: () => onDone(),
              fail: (err) => console.warn('订阅授权失败（不影响下单）:', err && err.errMsg)
            });
          } catch (_) { onDone(); }
        };
        requestBatch(tmplIds.slice(0, 3), () => requestBatch(tmplIds.slice(3), finish));
      });
    }

    this.setData({ isSubmitting: true });

    try {
      // 第一步：补齐尚未上传的文件（正常流程在预览前已传完，直接复用 fileID/uploadId）
      const uploadedFiles = [];
      let patchedCreds = false;
      const nextFiles = this.data.files.slice();
      for (let i = 0; i < nextFiles.length; i++) {
        const f = nextFiles[i];
        let fileID = f.fileID;
        let uploadId = f.uploadId;
        if (!fileID || !uploadId) {
          // 与预览上传一致：经台账传到 pending/ 目录（服务端签发路径 + 确认归属）。
          // 这样下单被服务端拒绝（休息中/防灌单/超数量）或中途失败时，
          // 残留文件能被 cleanupStorage 定时清掉，不会变成永久孤儿。
          try {
            const creds = await this._uploadViaLedger(f);
            fileID = creds.fileID;
            uploadId = creds.uploadId;
            nextFiles[i] = { ...f, fileID, uploadId };
            patchedCreds = true;
          } catch (upErr) {
            throw new Error(`文件「${f.name}」${(upErr && upErr.message) || '上传失败，请重试'}`);
          }
        }
        uploadedFiles.push({
          id: f.id,
          name: f.name,
          fileID: fileID,
          uploadId: uploadId || '',
          pages: f.pages,
          copies: f.copies || 1,
          color: f.color,
          colorPages: f.color ? '' : String(f.colorPages || '').trim(),
          singleSidedPages: f.doubleSided ? String(f.singleSidedPages || '').trim() : '',
          doubleSided: f.doubleSided,
          isEstimated: f.isEstimated,
          printRange: f.printRange || '', printPdfSha256: f.printPdfSha256 || ''
        });
      }
      if (patchedCreds) this.setData({ files: nextFiles });

      this._saveCustomerPrefs();
      const body = {
        files: uploadedFiles,
        delivery: this.data.pickupMode === 'delivery', pickupMode: this.data.pickupMode,
        pickupAt: selectedTime, pickupTimezone: 'Asia/Shanghai',
        address: this.data.address.trim(), phone: this.data.phone.trim(), remark: this.data.remark.trim()
      };
      if (Backend.enabled(app)) {
        body.customerName = this.data.profile.nickname || '微信顾客';
        const quote = await Backend.client(wx).request('/api/quotes', body);
        body.quoteId = quote.quoteId;
        if (quote.totalPriceCents !== Math.round(this.data.totalPrice * 100)) {
          Quote.configurePricing(quote.pricing); this.recalculateTotal();
          const confirmed = await new Promise(resolve => wx.showModal({ title: '价格有更新', content: '按文件实际页数计算为 ¥' + (quote.totalPriceCents / 100).toFixed(2) + '，是否按这个金额提交？', confirmText: '按新价提交', cancelText: '再看看', success: r => resolve(r.confirm), fail: () => resolve(false) }));
          if (!confirmed) return;
        }
      }
      const pending = { requestId: Request.id('order'), body, state: 'unknown' };
      // 保存成功后才能发起建单。仅保留当前待确认请求，不记录整单历史或本地文件路径。
      wx.setStorageSync(this._requestKey(), pending);
      this.setData({ pendingRequest: pending });
      await this.sendPendingRequest();
    } catch (err) {
      wx.showModal({ title: this.data.pendingRequest ? '下单结果待确认' : '尚未提交订单',
        content: this.data.pendingRequest ? '网络不稳，还不确定是否提交成功。正在为你查询，请勿重新下单。' : (err.message || '上传失败，请保留文件重试'), showCancel: false });
      this.setData({ requestMessage: this.data.pendingRequest ? '上一单还没确认是否提交成功，正在查询…' : err.message });
    } finally { this._submittingLock = false; this.setData({ isSubmitting: false }); }
  },

  _requestKey() { return 'milo_pending_order_v1_' + app.globalData.openid; },
  restoreRequest() {
    if (!app.globalData.openid) return;
    const pending = wx.getStorageSync(this._requestKey());
    if (pending) {
      const body=pending.body;
      const form=body && !this.data.files.length ? {files:body.files.map(f=>this.recomputeFile(f)),pickupMode:body.pickupMode,selectedTime:body.pickupAt || 'asap',
        selectedTimeLabel:(!body.pickupAt || body.pickupAt === 'asap') ? '尽快打印' : Display.beijingTime(body.pickupAt)+' 北京时间',address:body.address || '',phone:body.phone || '',remark:body.remark || ''}:{};
      this.setData({ ...form, pendingRequest: pending, requestMessage: '上一单还没确认是否提交成功，正在查询…' });
      if(body)this.recalculateTotal();
    }
  },
  async sendPendingRequest() {
    const pending = this.data.pendingRequest;
    if (!pending) return;
    // 请求在途：先不显示恢复条，否则「还没返回」会被误报成网络中断；底部提交条保持可见并显示「正在提交…」。
    this.setData({ pendingSubmitting: true });
    try {
      const res = await Backend.callFunction(wx, app, { name: 'createOrder', data: { ...pending.body, requestId: pending.requestId } });
      this.applyRequestResult(res.result || {});
    } finally {
      this.setData({ pendingSubmitting: false });
    }
  },
  applyRequestResult(result) {
    if (result.code === 0 && result.state === 'succeeded' && result.orderId) {
      wx.removeStorageSync(this._requestKey());
      OrderCache.invalidateOwnOrders(wx, app && app.globalData && app.globalData.openid);
      const keepPickupMode = this.data.pickupMode || 'pickup';
      const keepAddress = this.data.address || '';
      const keepPhone = this.data.phone || '';
      this._saveCustomerPrefs();
      this.setData({ pendingRequest: null, requestMessage: '', showPaymentModal: false, createdOrderId: result.orderId,
        paymentModalTotal: '',
        files: [], hasFiles: false, totalPages: 0, totalSheets: 0,
        pickupMode: keepPickupMode, selectedTime: 'asap', selectedTimeLabel: '尽快打印',
        address: keepAddress, phone: keepPhone, remark: '', subtotal: 0, deliveryFee: 0, totalPrice: 0 });
      this.saveDraft();
      // 两位负责人都列出，并标出本单实际打印的那位（服务端按 stationId 返回）。
      const printerId = Stations.normalizeStationId(result.stationId);
      const rawList = Array.isArray(result.stationContacts) && result.stationContacts.length
        ? result.stationContacts
        : (() => {
            const list = Array.isArray(this.data.stations) ? this.data.stations : [];
            const fromStations = list.map(s => Stations.stationContactOf(s)).filter(Boolean);
            if (fromStations.length) return fromStations;
            return result.stationContact && typeof result.stationContact === 'object' ? [result.stationContact] : [];
          })();
      const contacts = [];
      const seenStation = new Set();
      for (const c of rawList) {
        const sid = String((c && c.stationId) || '');
        if (!sid || seenStation.has(sid)) continue;
        seenStation.add(sid);
        const managerName = String(c.managerName || '').trim();
        const location = String(c.location || '').trim();
        const hours = String(c.hours || '').trim();
        const managerAvatar = String(c.managerAvatar || '').trim();
        contacts.push({
          stationId: sid,
          tone: sid === 's2' ? 'is-s2' : 'is-s1',
          managerName: managerName || '取件负责人',
          initial: (managerName || '负').slice(0, 1),
          managerAvatar,
          avatarFailed: avatarFailed.has(managerAvatar),
          managerWechat: String(c.managerWechat || '').trim(),
          location,
          hours,
          meta: [location, hours].filter(Boolean).join(' · '),
          isPrinter: sid === printerId
        });
      }
      // 两位打印员都展示，本单出纸的那位排在前面（1号点打印员A在前，2号点打印员C在前）。
      contacts.sort((a, b) => (a.isPrinter === b.isPrinter ? 0 : (a.isPrinter ? -1 : 1)));
      if (contacts.length) {
        const printer = contacts.find(c => c.isPrinter) || null;
        this.setData({
          submitSuccessInfo: {
            orderId: result.orderId,
            orderIdShort: String(result.orderId).slice(-6).toUpperCase(),
            printerName: printer ? printer.managerName : '',
            contacts
          }
        });
        return;
      }
      const detailUrl = '/pages/order-detail/order-detail?id=' + encodeURIComponent(result.orderId);
      if (wx.navigateTo) wx.navigateTo({ url: detailUrl });
      wx.showToast({ title: '已提交打印', icon: 'success' });return;
    }
    const state = result.state || 'unknown';
    const pending = { ...this.data.pendingRequest, state };
    wx.setStorageSync(this._requestKey(), pending);
    const rawMsg = typeof result.message === 'string' ? result.message : '';
    const humanMsg = {
      processing: '上一单还在处理中，请稍后再查一次',
      not_found: '后台未收到记录，不会重复下单 · 文件已保留',
      failed: (rawMsg && !/同ID|同内容|请求身份/.test(rawMsg)) ? rawMsg : '上一单未提交成功，当前文件和规格已为你保留',
      unknown: '先点下方查一下，确认没下成再重提，避免重复打印'
    }[state] || '结果待确认，请先查一下状态';
    this.setData({ pendingRequest: pending, requestMessage: humanMsg });
  },
  recoverRequest() {
    if (this._recoverPromise) return this._recoverPromise;
    if (!this.data.pendingRequest || this.data.isSubmitting) return Promise.resolve(false);
    this.setData({ isSubmitting: true });
    this._recoverPromise = (async () => {
      try {
        const res = await Backend.callFunction(wx, app, { name: 'createOrder', data: { action: 'getRequestResult', requestId: this.data.pendingRequest.requestId } });
        this.applyRequestResult(res.result || {});
        return true;
      } catch (err) { this.setData({ requestMessage: '查询失败，结果仍待确认；请稍后重试或联系店家。' }); return false; }
      finally { this.setData({ isSubmitting: false }); this._recoverPromise = null; }
    })();
    return this._recoverPromise;
  },
  async retryRequest() {
    if (!this.data.pendingRequest || this.data.isSubmitting) return;
    // 重试前总是找回；not_found 也只允许原身份、原内容。
    if (!await this.recoverRequest()) return;
    if (!this.data.pendingRequest || !['not_found', 'failed'].includes(this.data.pendingRequest.state)) return;
    this.setData({ isSubmitting: true });
    try { await this.sendPendingRequest(); }
    catch (err) { this.setData({ requestMessage: '查询没有成功，请再查一次。' }); }
    finally { this.setData({ isSubmitting: false }); }
  },
  editFailedRequest() {
    if (!this.data.pendingRequest || !['failed', 'not_found'].includes(this.data.pendingRequest.state) || this.data.isSubmitting) return;
    const isNotFound = this.data.pendingRequest.state === 'not_found';
    wx.showModal({
      title: '返回修改文件',
      content: isNotFound ? '后台未收到上一单，不会重复下单。返回后可继续修改文件或规格再重新提交。' : '上一单提交失败。修改后会作为新订单提交，文件和填写内容都保留。',
      success: res => {
        // 弹窗期间找回可能已启动或改变状态，确认时再校验，避免迟到响应存下缺 requestId 的坏 pending。
        if (res.confirm && !this.data.isSubmitting && this.data.pendingRequest && ['failed', 'not_found'].includes(this.data.pendingRequest.state)) {
          wx.removeStorageSync(this._requestKey());
          this.setData({ pendingRequest: null, requestMessage: '' });
        }
      }
    });
  },

  // 关闭支付弹窗
  closePaymentModal() {
    this.setData({ showPaymentModal: false });
  },

  // 跳转到订单页
  // 确认页「修改」取件方式：回到首页对应位置，不在确认页重复选择
  closeSubmitSuccess() { this.setData({ submitSuccessInfo: null }); },
  viewSubmittedOrder() {
    const info = this.data.submitSuccessInfo;
    this.setData({ submitSuccessInfo: null });
    if (info && info.orderId && wx.navigateTo) {
      wx.navigateTo({ url: '/pages/order-detail/order-detail?id=' + encodeURIComponent(info.orderId) });
    }
  },
  // 两位负责人卡片：复制联系号、复制取件码、头像加载失败时退回显示首字。
  copyManagerWechat(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const wxId = String(ds.wechat || '').trim();
    if (!wxId) return;
    wx.setClipboardData({
      data: wxId,
      success: () => wx.showToast({ title: '已复制联系号', icon: 'success' }),
      fail: () => wx.showToast({ title: '复制失败，请长按手动复制', icon: 'none' })
    });
  },
  copySubmitCode(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const code = String(ds.code || '').trim();
    if (!code) return;
    wx.setClipboardData({
      data: code,
      success: () => wx.showToast({ title: '已复制取件码', icon: 'success' }),
      fail: () => wx.showToast({ title: '复制失败，请长按手动复制', icon: 'none' })
    });
  },
  onManagerAvatarError(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const url = String(ds.src || '').trim();
    if (!url || avatarFailed.has(url)) return;
    avatarFailed.add(url);
    const info = this.data.submitSuccessInfo;
    if (!info || !Array.isArray(info.contacts)) return;
    this.setData({ 'submitSuccessInfo.contacts': info.contacts.map(c => (c.managerAvatar === url ? { ...c, avatarFailed: true } : c)) });
  },
  back() { wx.navigateBack({ fail: () => wx.switchTab({ url: '/pages/home/home' }) }); },
  goToOrders() {
    this.setData({ showPaymentModal: false });
    wx.switchTab({ url: '/pages/orders/orders' });
  },

  // 阻止事件冒泡
  preventBubble() {
    // 空函数，仅用于阻止事件冒泡
  }
}; };
