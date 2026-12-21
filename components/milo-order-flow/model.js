const Layers = require('../../utils/layer-motion');
const Quote = require('../../shared/quote');
const ShopInfo = require('../../config/shop-info');
const Display = require('../../utils/order-display');
const Sync = require('../../utils/page-sync');
const Actions = require('../../utils/order-actions');
const View = require('../../utils/order-view');
const Backend = require('../../utils/backend');
const OrderCache = require('../../utils/order-cache');
const PagePicker = require('../../utils/page-picker');

const CUSTOMER_FILE_PRINT_LABELS = {
  done: '已打印',
  printing: '打印中',
  queued: '排队中',
  failed: '失败'
};

function findProgressFile(progress, file, idx) {
  if (!progress || !Array.isArray(progress.files) || !progress.files.length) return null;
  if (file && file.id) {
    const byId = progress.files.find(pf => pf && pf.id && pf.id === file.id);
    if (byId) return byId;
  }
  const byIndex = progress.files.find(pf => pf && pf.index === idx);
  return byIndex || progress.files[idx] || null;
}

function buildCustomerPrintProgress(order) {
  const job = order && order.printJob;
  const progress = job && job.progress && typeof job.progress === 'object' ? job.progress : null;
  const rawFiles = Array.isArray(order && order.files) ? order.files : [];
  const totalFiles = (progress && Number.isFinite(Number(progress.totalFiles)) && Number(progress.totalFiles) > 0)
    ? Number(progress.totalFiles)
    : rawFiles.length;
  const completedFiles = (progress && Number.isFinite(Number(progress.completedFiles)))
    ? Math.max(0, Math.min(totalFiles || 999, Number(progress.completedFiles)))
    : 0;
  const currentFileName = (progress && progress.currentFileName) ? String(progress.currentFileName) : '';
  const phase = (progress && progress.phase) || (job && job.status === 'queued' ? 'queued' : (job && job.status === 'sent' ? 'printing' : ''));
  const noCover = !!(job && job.includeCoverSheet === false);
  const coverStatus = (progress && progress.coverStatus) || (noCover ? 'skipped' : 'pending');
  const coverNote = coverStatus === 'skipped'
    ? '本次免封面直打'
    : coverStatus === 'printing'
    ? '正在打印防混纸封面页'
    : coverStatus === 'done'
    ? '已附防混纸封面页'
    : '印完正文后将附防混纸封面页';

  const active = !!(order && order.status === 'processing' && job && (job.status === 'queued' || job.status === 'sent' || progress));
  const completed = !!(order && order.status === 'ready' && job && (job.status === 'printed' || (progress && progress.phase === 'done')));
  let pct = 0;
  let label = '';
  let resolvedCompleted = completedFiles;
  if (active) {
    if (phase === 'cover') {
      pct = 95;
      label = totalFiles > 0 ? `正文 ${totalFiles}/${totalFiles} 已印完 · 正在打印防混封面` : '正文已印完 · 正在打印防混封面';
    } else if (phase === 'done') {
      pct = 100;
      label = totalFiles > 0 ? `全部 ${totalFiles}/${totalFiles} 个文件已印完，准备通知取件` : '已印完，准备通知取件';
    } else if (phase === 'downloading') {
      pct = 5;
      label = totalFiles > 0 ? `打印机已领单 · 准备第 1/${totalFiles} 个文件…` : '打印机已领单，正在准备文件…';
    } else if (phase === 'queued' || (job && job.status === 'queued')) {
      pct = 0;
      label = totalFiles > 0 ? `已加入打印队列（共 ${totalFiles} 个文件），等待出纸…` : '已加入打印队列，等待出纸…';
    } else if (phase === 'failed' || (job && job.status === 'failed')) {
      pct = totalFiles > 0 ? Math.round((completedFiles / totalFiles) * 100) : 0;
      label = completedFiles > 0 && totalFiles > 0
        ? `已打印 ${completedFiles}/${totalFiles} 个文件 · 打印暂缓，店家正在处理`
        : '打印暂缓，店家正在处理中';
    } else {
      pct = totalFiles > 0 ? Math.round((completedFiles / totalFiles) * 100) : 0;
      if (totalFiles > 0) {
        label = currentFileName
          ? `已打印 ${completedFiles}/${totalFiles} 个文件 · 正在打印：${currentFileName}`
          : `已打印 ${completedFiles}/${totalFiles} 个文件 · 正在出纸`;
      } else {
        label = currentFileName ? `正在打印：${currentFileName}` : '正在出纸…';
      }
    }
  } else if (completed) {
    pct = 100;
    resolvedCompleted = totalFiles > 0 ? totalFiles : completedFiles;
    label = resolvedCompleted > 0 ? `全部 ${resolvedCompleted}/${resolvedCompleted} 个文件已打印完成` : '全部文件已打印完成';
  }
  return {
    active,
    completed,
    phase: completed ? 'done' : phase,
    pct,
    label,
    currentFileName: completed ? '' : currentFileName,
    completedFiles: resolvedCompleted,
    totalFiles,
    coverStatus,
    coverNote
  };
}

const STATUS_CONFIG = {
  pending: { label: '待打印', color: '#f59e0b', bgColor: 'rgba(245,158,11,0.08)', desc: '已提交，等待发送到打印机' },
  processing: { label: '打印中', color: '#3b82f6', bgColor: 'rgba(59,130,246,0.08)', desc: '正在出纸，印好后会通知你' },
  ready: { label: '待取件', color: 'var(--milo-primary)', bgColor: 'var(--milo-selected)', desc: '已印好，报取件码领取' },
  delivered: { label: '已完成', color: '#22c55e', bgColor: 'rgba(34,197,94,0.08)', desc: '打印已完成' },
  cancelled: { label: '已取消', color: '#9ca3af', bgColor: 'rgba(156,163,175,0.08)', desc: '打印任务已取消' }
};

const STATUS_STEPS = ['待打印', '打印中', '待取件', '已完成'].map((label, i) => ({ status: String(i), label }));


function buildManagerContact(c, order) {
  if (!c || typeof c !== 'object') return null;
  const stationId = String(c.stationId || (order && order.stationId) || '');
  const managerName = String(c.managerName || '').trim();
  const managerAvatar = String(c.managerAvatar || '').trim();
  const managerWechat = String(c.managerWechat || '').trim();
  const location = String(c.location || '').trim();
  const hours = String(c.hours || '').trim();
  if (!managerName && !managerAvatar && !managerWechat && !location && !hours) return null;
  return {
    stationId,
    tone: stationId === 's2' ? 'is-s2' : 'is-s1',
    managerName: managerName || '取件负责人',
    initial: (managerName || '负').slice(0, 1),
    managerAvatar,
    managerWechat,
    location,
    hours
  };
}

// 两位打印员都展示，无红蓝样式强弱之分；本单出纸的那位排在前面（1号点打印员A在前，2号点打印员C在前），老单保持默认顺序。
// failedAvatars 记录加载失败的头像，失败后退回显示名字首字。
function buildManagerContacts(order, failedAvatars) {
  const printerId = String((order && order.stationId) || '').trim();
  const raw = Array.isArray(order && order.stationContacts) && order.stationContacts.length
    ? order.stationContacts
    : (order && order.stationContact ? [order.stationContact] : []);
  const out = [];
  const seen = new Set();
  for (const c of raw) {
    const m = buildManagerContact(c, order);
    if (!m || seen.has(m.stationId)) continue;
    seen.add(m.stationId);
    out.push({
      ...m,
      meta: [m.location, m.hours].filter(Boolean).join(' · '),
      avatarFailed: !!(failedAvatars && failedAvatars.has(m.managerAvatar)),
      isPrinter: !!printerId && m.stationId === printerId
    });
  }
  return out.sort((a, b) => (a.isPrinter === b.isPrinter ? 0 : (a.isPrinter ? -1 : 1)));
}

// 订单列表顶部共享联络入口：汇总店里全部打印员，不绑定具体某一单。
function buildShopStaffContacts(orders) {
  const list = Array.isArray(orders) ? orders : [];
  const out = [];
  const seen = new Set();
  for (const o of list) {
    const contacts = Array.isArray(o && o.managerContacts) ? o.managerContacts : [];
    for (const c of contacts) {
      if (!c || !c.stationId || seen.has(c.stationId)) continue;
      seen.add(c.stationId);
      out.push({ ...c, isPrinter: false });
    }
  }
  return out;
}

module.exports = function(wx, app, route, timers, MAX_ORDERS = 50) {
 const boundActions = Actions.bind(wx, app);
 const baseSubmitAction = boundActions.submitAction;
 const avatarFailed = new Set();
 return {
  ...boundActions,
  async submitAction(...args) {
    const hadDraft = !!this.data.actionDraft;
    const saveSeq = this._lastOwnOrdersSaveSeq || 0;
    const res = await baseSubmitAction.apply(this, args);
    const openid = app && app.globalData && app.globalData.openid;
    if (hadDraft && !this.data.actionDraft && openid && (this._lastOwnOrdersSaveSeq || 0) === saveSeq) {
      OrderCache.invalidateOwnOrders(wx, openid);
    }
    return res;
  },
  data: {
    previewMode: false, backendError: '',
    order: null, paymentFresh: false, payQrFailed: false, friendQrFailed: false, useTransferQr: false, isAdmin: false, filter: 'active',
    showShopContact: false,
    showStaffSheet: false,
    shopStaffContacts: [],
    shopStaffNames: '',
    shopInfo: ShopInfo,
    orders: [], visibleOrders: [], displayOrders: [], activeCount: 0,
    recordsExpanded: false, hasCollapsedOrders: false,
    actionDraft: null, actionBusy: false, pendingActionNotice: false,
    loading: true,
    syncBusy: false, syncError: '', lastSyncedAt: '', quoteNotice: '',
    statusConfig: STATUS_CONFIG,
    statusSteps: STATUS_STEPS
  },

  openShopContact() { Layers.open(this, 'showShopContact', true); },
  closeShopContact() { Layers.open(this, 'showShopContact', false); },
  openStaffSheet() { Layers.open(this, 'showStaffSheet', true); },
  closeStaffSheet() { Layers.close(this, 'showStaffSheet', false); },
  preventBubble() {},

  _pollInterval() {
    if (route === 'orders') {
      const list = (this.data && (this.data.visibleOrders || this.data.orders)) || [];
      return list.some(o => o && o.status === 'processing') ? 5000 : 15000;
    }
    return (this.data && this.data.order && this.data.order.status === 'processing') ? 5000 : 15000;
  },

  _activeOrders(orders) {
    return (orders || []).filter(o => !['delivered','cancelled'].includes(o.status) || (o.financialSummary || {}).pendingRefunds || (o.financialSummary || {}).pendingReports || o.financialNeedsAttention || (o.cancellation || {}).status === 'pending');
  },

  _windowedOrders(visible, expanded) {
    const list = Array.isArray(visible) ? visible : [];
    const limit = 5;
    if (expanded || list.length <= limit) {
      return { displayOrders: list, hasCollapsedOrders: false };
    }
    return { displayOrders: list.slice(0, limit), hasCollapsedOrders: true };
  },

  toggleRecordsExpanded() {
    const next = !this.data.recordsExpanded;
    const win = this._windowedOrders(this.data.visibleOrders, next);
    this.setData({ recordsExpanded: next, ...win });
  },

  _hydrateFromCache() {
    if (route !== 'orders') return false;
    const openid = app && app.globalData && app.globalData.openid;
    if (!openid || (this.data.orders && this.data.orders.length > 0)) return false;
    const cached = OrderCache.getOwnOrders(wx, openid);
    if (!cached || !Array.isArray(cached.data)) return false;
    const orders = cached.data.map(order => this.formatOrder(order));
    const active = this._activeOrders(orders);
    const f = this.data.filter;
    const visibleOrders = f === 'all' ? orders : active;
    const win = this._windowedOrders(visibleOrders, this.data.recordsExpanded);
    const shopStaffContacts = buildShopStaffContacts(orders);
    this.setData({
      orders,
      activeCount: active.length,
      visibleOrders,
      ...win,
      shopStaffContacts,
      shopStaffNames: shopStaffContacts.map(c => c.managerName).join(' / '),
      loading: false,
      hasMore: !!cached.hasMore,
      nextCursor: cached.nextCursor || null
    });
    return true;
  },

  onLoad(options = {}) {
    this._orderId = options.id || '';
    this._hydrateFromCache();
    app.onReady(() => {
      this.syncBackend();
      this._hydrateFromCache();
      if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().updateTabBar();
      if (this._syncActive) { this.restoreAction(); this.loadOrders(); }
    });
  },

  syncBackend() {
    if (Backend.enabled(app)) this.setData({ previewMode: app.globalData.preview !== false, backendError: app.globalData.loginError || '' });
  },
  async retryBackendLogin() {
    if (!Backend.enabled(app) || this._loginBusy) return;
    this._loginBusy = true;
    try { if (await app.retryLogin()) await this.loadOrders(); this.syncBackend(); }
    finally { this._loginBusy = false; }
  },

  onShow() {
    if (route === 'orders' && app && app.globalData && app.globalData.ordersInitialFilter) {
      const initFilter = app.globalData.ordersInitialFilter;
      app.globalData.ordersInitialFilter = '';
      if (initFilter === 'active' || initFilter === 'all') {
        if (this.data.orders && this.data.orders.length > 0) this.updateVisible(initFilter);
        else if (initFilter !== this.data.filter) this.setData({ filter: initFilter });
      }
    }
    this._hydrateFromCache();
    this.syncBackend();
    this.restoreAction();
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      const tb = this.getTabBar();
      tb.updateTabBar();
      if (!tb.data || tb.data.selected !== 2) tb.setData({ selected: 2 });
    }
    Layers.syncTabs(this);
    Sync.start(this, () => this.loadOrders(), timers, () => this._pollInterval());
  },

  onHide() { Sync.stop(this); this.onSyncFailure(false); },
  onUnload() { this.onHide(); Layers.dispose(this); },
  onSyncFailure(requireReview = true) { if (requireReview) this._paymentNeedsReview = true; this.setData({ paymentFresh: false, orders: this.data.orders.map(o => ({ ...o, showPayQr: false })) }); },

  loadOrders() {
    if (route !== 'orders') return this.loadSingle();
    return Sync.run(this, async () => {
      if (!app.globalData.openid) throw new Error('身份尚未就绪，请重试');
      const rows = []; let cursor = null, result;
      // 重刷已加载的页数，避免第2页旧单在轮询时消失；仍由服务端游标分页。
      for (let page = 0; page < (this._pageDepth || 1); page++) {
        const res = await Backend.callFunction(wx, app, { name: 'updateOrder', data: { action: 'queryOwnOrders', data: { limit: MAX_ORDERS, cursor } } });
        result = res.result;
        if (!result || result.code !== 0) throw Error((result || {}).message || '同步失败');
        rows.push(...result.data); cursor = result.nextCursor || null;
        if (!result.hasMore) break;
      }
      return { ...result, data: rows };
    }, res => {
      const openid = app && app.globalData && app.globalData.openid;
      if (openid && Array.isArray(res.data)) {
        const firstPage = (this._pageDepth || 1) === 1;
        OrderCache.setOwnOrders(wx, openid, {
          data: firstPage ? res.data : res.data.slice(0, MAX_ORDERS),
          hasMore: firstPage ? !!res.hasMore : (res.data.length > MAX_ORDERS || !!res.hasMore),
          nextCursor: firstPage ? (res.nextCursor || null) : null
        });
        this._lastOwnOrdersSaveSeq = (this._lastOwnOrdersSaveSeq || 0) + 1;
      }
      const orders = res.data.map(order => this.formatOrder(order));
      const changed = orders.some(o => { const old = this.data.orders.find(x => x._id === o._id); return old && (old.quoteVersion !== o.quoteVersion || old.status !== o.status || old.revision !== o.revision); });
      const active = this._activeOrders(orders);
      const f = this.data.filter;
      const visibleOrders = f === 'all' ? orders : active;
      const win = this._windowedOrders(visibleOrders, this.data.recordsExpanded);
      const shopStaffContacts = buildShopStaffContacts(orders);
      this.setData({
        orders,
        activeCount: active.length,
        visibleOrders,
        ...win,
        shopStaffContacts,
        shopStaffNames: shopStaffContacts.map(c => c.managerName).join(' / '),
        loading: false,
        hasMore: !!res.hasMore,
        nextCursor: res.nextCursor || null,
        quoteNotice: changed ? '打印状态已更新，请查看最新进度。' : this.data.quoteNotice
      });
      this.invalidateAction();
    });
  },
  loadSingle() {
    return Sync.run(this, async () => {
      if (!app.globalData.openid || !this._orderId) throw Error('无法读取订单，请从我的订单重新进入');
      const res = await Backend.callFunction(wx, app, { name: 'updateOrder', data: { action: 'getOrder', orderId: this._orderId } });
      if (!res.result || res.result.code !== 0 || !res.result.order) throw Error((res.result || {}).message || '无法核对当前订单');
      return res.result.order;
    }, raw => {
      const order = this.formatOrder(raw), old = this.data.order;
      const changed = old && (old.quoteVersion !== order.quoteVersion || old.revision !== order.revision || old.status !== order.status);
      if (changed) this._paymentNeedsReview = true;
      this.setData({ order, orders: [order], loading: false,
        paymentFresh: false,
        quoteNotice: changed ? '打印状态已更新，请查看最新进度。' : this.data.quoteNotice });
      this.invalidateAction();
    });
  },
  invalidateAction() {
    const d = this.data.actionDraft;
    if (!d || d.pending) return;
    const latest = this.data.orders.find(o => o._id === d.orderId);
    if (latest && (latest.revision !== d.expectedRevision || latest.quoteVersion !== d.expectedQuoteVersion))
      this.setData({ actionDraft: { ...d, stale: true, error: '订单已变化。输入保留，请刷新版本后重新核对。' } });
  },
  updateVisible(filter) {
    const f = typeof filter === 'string' ? filter : this.data.filter;
    const active = this._activeOrders(this.data.orders);
    const visibleOrders = f === 'all' ? this.data.orders : active;
    const expanded = f !== this.data.filter ? false : !!this.data.recordsExpanded;
    const win = this._windowedOrders(visibleOrders, expanded);
    this.setData({ ...(f !== this.data.filter ? { filter: f } : {}), recordsExpanded: expanded, activeCount: active.length, visibleOrders, ...win });
  },
  selectFilter(e) { this.updateVisible(e.currentTarget.dataset.filter); },
  openDetail(e) { wx.navigateTo({ url: '/pages/order-detail/order-detail?id=' + encodeURIComponent(e.currentTarget.dataset.id) }); },
  goToOrderPayment(e) { this.openDetail(e); },
  goToPayment() { if (this.data.order) wx.navigateTo({ url: '/pages/order-detail/order-detail?id=' + encodeURIComponent(this.data.order._id) }); },
  goHome() { if (wx && wx.switchTab) wx.switchTab({ url: '/pages/home/home' }); },
  goOrders() { if (wx && wx.switchTab) wx.switchTab({ url: '/pages/orders/orders' }); },
  setTransferQrMode(e) { this.setData({ useTransferQr: e.currentTarget.dataset.qr === '1' }); },
  async verifyPayment() {
    Sync.cancel(this); this.onSyncFailure();
    const ok = await this.loadSingle();
    if (ok) { this._paymentNeedsReview = false; this.setData({ paymentFresh: !!(this.data.order && this.data.order.canPay) }); }
  },
  onPayQrError() { this.setData({ payQrFailed: true }); },
  retryPayQr() { this.setData({ payQrFailed: false }); this.verifyPayment(); },
  onFriendQrError() { this.setData({ friendQrFailed: true }); },
  toggleTransferQr() { this.setData({ useTransferQr: !this.data.useTransferQr }); },
  previewPayQr() {
    if (!this.data.paymentFresh || !this.data.order || !this.data.order.canPay || this.data.payQrFailed) return;
    wx.previewImage({ urls: [this.data.order.payQrUrl], fail: () => this.onPayQrError() });
  },
  formatOrder(order) {
    const quoteApproved = Quote.isApproved(order);
    let config = STATUS_CONFIG[order.status] || STATUS_CONFIG.pending;
    if (order.status === 'ready' && order.pickupMode === 'delivery') config = { ...config, label: '待配送', desc: '已印好，将送至' + (order.address ? ' ' + order.address : '宿舍') };
    if (order.status === 'pending') config = { ...config, label: '待打印', desc: '已提交，等待发送到打印机' };
    const currentStepIndex = ({ pending: 0, processing: 1, ready: 2, delivered: 3 }[order.status] || 0);
    const isCancelled = order.status === 'cancelled';
    const stageLabel = order.cancellation && order.cancellation.status === 'pending' ? '取消待确认' : '待打印';

    const createdAtStr = Display.beijingTime(order.createdAt);
    const hideJob = isCancelled || (order.printJob && order.printJob.status === 'cancelled');
    const jobProgress = !hideJob && order.printJob && order.printJob.progress && typeof order.printJob.progress === 'object' ? order.printJob.progress : null;
    // 仅补打部分文件时，进度清单只含所选 fileIds，未选中的不按序号猜状态（与 pages/admin/admin.js 一致）。
    const jobSubset = !hideJob && order.printJob && Array.isArray(order.printJob.fileIds) ? order.printJob.fileIds : null;
    const printProgress = buildCustomerPrintProgress(hideJob ? { ...order, printJob: null } : order);
    let sumPages = 0, sumSheets = 0;
    const files = (order.files || []).map((f, fIdx) => {
      let summary = null; try { summary = Quote.summarizeFile(f); } catch (err) { /* 旧记录有不合法规格时如实显示未知。 */ }
      if (summary && summary.selectedPages !== null) sumPages += summary.selectedPages * (summary.copies || f.copies || 1);
      if (summary && summary.totalSheets !== null) sumSheets += summary.totalSheets;
      const rawName = String(f.name || '');
      const dotIdx = rawName.lastIndexOf('.');
      const extLabel = dotIdx > 0 && dotIdx < rawName.length - 1 ? rawName.slice(dotIdx + 1).toUpperCase().slice(0, 5) : 'PDF';
      const isDoc = /^(DOC|DOCX|XLS|XLSX|PPT|PPTX)$/i.test(extLabel);
      const filePriceCents = Number.isSafeInteger(f.priceCents) ? f.priceCents : (summary && Number.isSafeInteger(summary.priceCents) ? summary.priceCents : null);
      const pf = jobSubset && !(f && f.id != null && String(f.id) !== '' && jobSubset.some(id => String(id) === String(f.id))) ? null : findProgressFile(jobProgress, f, fIdx);
      const printStatus = pf && CUSTOMER_FILE_PRINT_LABELS[pf.status] ? pf.status : '';
      const printStatusLabel = printStatus ? CUSTOMER_FILE_PRINT_LABELS[printStatus] : '';
      return { ...f, summary, extLabel, isDoc, printStatus, printStatusLabel,
        evidenceLabel: f.pageCountSource === 'content' && f.pageCountVerified === true ? '' : f.pageCountSource === 'metadata' ? `文件记录 ${f.pages} 页，请核对打印效果` : '',
        priceStr: filePriceCents !== null ? (filePriceCents / 100).toFixed(2) : '',
        sideLabel: PagePicker.sideLabelOfFile(f),
        printPagesStr: summary && summary.selectedPages !== null ? String(summary.selectedPages) : '?' };
    });
    const totalPagesStr = sumPages > 0 ? (sumSheets > 0 ? `${sumPages} 页 · ${sumSheets} 张纸` : `共 ${sumPages} 页`) : `${files.length} 份文件`;
    const pillTone = order.status === 'ready' ? 'success'
      : order.status === 'processing' ? 'info'
      : ['delivered', 'cancelled'].includes(order.status) ? 'muted' : 'warning';
    const fourStepIdx = order.status === 'delivered' ? 3
      : order.status === 'ready' ? 2
      : order.status === 'processing' ? 1 : 0;
    const managerContacts = buildManagerContacts(order, avatarFailed);

    return {
      ...View.decorate(order),
      managerContact: managerContacts.find(c => c.isPrinter) || null,
      managerContacts,
      staffNames: managerContacts.map(c => c.managerName).join('、'),
      staffSlashNames: managerContacts.map(c => c.managerName).join(' / '),
      managerLine: managerContacts.map(c => c.managerName + (c.isPrinter ? '（本单出纸）' : '')).join(' · '),
      canReportTransfer: false,
      config: { ...config, label: ({ '待取件 / 配送': config.label, '已收款待打印': '待打印', '待打印': '待打印', '待付款': '待打印', '暂停处理 / 取消协商待审': '已申请取消', '取消待审核': '已申请取消' })[order.displayStatus] || config.label }, quoteApproved,
      pickupTimeStr: Display.pickupTime(order),
      pricePending: false,
      quoteTime: order.quoteApprovedAt ? Display.beijingTime(order.quoteApprovedAt) : '',
      deliveryFeeStr: Number.isSafeInteger(order.deliveryFeeCents) ? (order.deliveryFeeCents / 100).toFixed(2) : '0.00',
      hasDeliveryFee: Number.isSafeInteger(order.deliveryFeeCents) && order.deliveryFeeCents > 0,
      adjustmentStr: Number.isSafeInteger(order.adjustmentCents) && order.adjustmentCents !== 0 ? ((order.adjustmentCents > 0 ? '+' : '-') + '¥' + (Math.abs(order.adjustmentCents) / 100).toFixed(2)) : '',
      pillTone, fourStepIdx,
      currentStepIndex,
      statusSteps: STATUS_STEPS.map((step, index) => index === currentStepIndex && order.status === 'pending' ? { ...step, label: stageLabel } : step),
      isCancelled,
      createdAtStr,
      files,
      firstFileName: (files[0] && files[0].name) || '打印文件',
      fileCount: files.length,
      printProgress,
      totalPagesStr,
      totalPriceStr: Number.isSafeInteger(order.totalPriceCents) ? '¥' + (order.totalPriceCents / 100).toFixed(2) : '',
      orderIdShort: order._id ? order._id.slice(-6).toUpperCase() : '------',
      paymentLabel: config.label,
      paymentColor: config.color,
      canPay: false,
      showPayQr: false,
      payQrUrl: ''
    };

  },

  async openPayment(e) {
    const id = e.currentTarget.dataset.id;
    this.onSyncFailure();
    Sync.cancel(this);
    const synced = await Sync.run(this, async () => {
      const res=await Backend.callFunction(wx, app, {name:'updateOrder',data:{action:'getOrder',orderId:id}});
      if(!res.result || res.result.code!==0 || !res.result.order)throw Error((res.result || {}).message || '无法核对当前报价');
      return res.result.order;
    }, latest => {
      const formatted=this.formatOrder(latest);
      const orders=this.data.orders.some(o=>o._id===id)?this.data.orders.map(o=>o._id===id?formatted:{...o,showPayQr:false}):[formatted,...this.data.orders];
      this.setData({orders,loading:false});
    });
    if (!synced || this._syncActive === false) return;
    const order = this.data.orders.find(o => o._id === id);
    if (!order || !order.canPay) { wx.showToast({ title: '状态已变化，请核对订单', icon: 'none' }); return; }
    this.setData({ orders: this.data.orders.map(o => ({ ...o, showPayQr: o._id === id })) });
  },

  cancelOrder(e) { this.openAction({ currentTarget: { dataset: { ...e.currentTarget.dataset, action: 'requestCancellation' } } }); },
  copyManagerWechat(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const wxId = String(ds.wechat || (this.data.order && this.data.order.managerContact && this.data.order.managerContact.managerWechat) || '').trim();
    if (!wxId) return;
    wx.setClipboardData({
      data: wxId,
      success: () => wx.showToast({ title: '已复制联系号', icon: 'success' }),
      fail: () => wx.showToast({ title: '复制失败，请长按手动复制', icon: 'none' })
    });
  },
  copyPickupCode(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const code = String(ds.code || (this.data.order && this.data.order.orderIdShort) || '').trim();
    if (!code || code === '------') return;
    wx.setClipboardData({
      data: code,
      success: () => wx.showToast({ title: '已复制取件码', icon: 'success' }),
      fail: () => wx.showToast({ title: '复制失败，请长按手动复制', icon: 'none' })
    });
  },
  // 头像加载失败（临时链接过期等）：记下来，重排一次，之后这位负责人显示名字首字。
  onManagerAvatarError(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const url = String(ds.src || '').trim();
    if (!url || avatarFailed.has(url)) return;
    avatarFailed.add(url);
    if (route === 'orders') {
      const orders = (this.data.orders || []).map(o => this.formatOrder(o));
      const active = this._activeOrders(orders);
      const visibleOrders = this.data.filter === 'all' ? orders : active;
      const shopStaffContacts = buildShopStaffContacts(orders);
      this.setData({ orders, activeCount: active.length, visibleOrders, shopStaffContacts, shopStaffNames: shopStaffContacts.map(c => c.managerName).join(' / '), ...this._windowedOrders(visibleOrders, this.data.recordsExpanded) });
    } else if (this.data.order) {
      this.setData({ order: this.formatOrder(this.data.order) });
    }
  },
  copyTransferReference() {
    const reference=this.data.order && this.data.order.orderIdShort;
    if(!reference || reference==='------')return;
    wx.setClipboardData({data:reference,
      success:()=>wx.showToast({title:'已复制转账备注',icon:'none'}),
      fail:()=>wx.showToast({title:'复制失败，请手动填写备注 '+reference,icon:'none'})});
  },

  async loadMore() {
    if (!this.data.hasMore || this._syncRequest) return;
    return Sync.run(this, async () => {
      const res=await Backend.callFunction(wx, app, {name:'updateOrder',data:{action:'queryOwnOrders',data:{limit:MAX_ORDERS,cursor:this.data.nextCursor}}});
      if(!res.result || res.result.code!==0)throw Error((res.result || {}).message || '加载失败');
      return res.result;
    }, result => {
      const existing=new Set(this.data.orders.map(o=>o._id));
      // 翻页也关闭付款码；完整派生展示在下次刷新统一重建。
      const extra=result.data.filter(o=>!existing.has(o._id)).map(o=>this.formatOrder(o));
      this._pageDepth = (this._pageDepth || 1) + 1;
      const orders=this.data.orders.map(o=>({...o,showPayQr:false})).concat(extra);
      const active=this._activeOrders(orders);
      const f=this.data.filter;
      const visibleOrders=f==='all'?orders:active;
      const win=this._windowedOrders(visibleOrders, true);
      const shopStaffContacts = buildShopStaffContacts(orders);
      this.setData({orders,activeCount:active.length,visibleOrders,recordsExpanded:true,shopStaffContacts,shopStaffNames:shopStaffContacts.map(c => c.managerName).join(' / '),...win,hasMore:!!result.hasMore,nextCursor:result.nextCursor || null});
    });
  },

  async onPullDownRefresh() {
    try { await this.loadOrders(); }
    finally { wx.stopPullDownRefresh(); }
  }
}; };
