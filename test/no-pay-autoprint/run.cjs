const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PDFDocument } = require('pdf-lib');
const sharp = require('sharp');
const h = require('../parallel-a/harness.cjs');
const { load, event } = require('../parallel-b/harness.cjs');
const AutoPrint = require('../../print-helper/auto-print.cjs');

const ROOT = path.resolve(__dirname, '../..');
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('1. Review-safety static audit: zero payment pages, QR codes, personal WeChat IDs, or payment/transfer UI in mini-program bundle, while showing neutral reference prices', () => {
  const appJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  assert.ok(!appJson.pages.includes('pages/order-payment/order-payment'), 'app.json must not register order-payment');
  assert.ok(!appJson.pages.includes('pages/order-confirm/order-confirm'), 'app.json must not register order-confirm');
  assert.deepEqual(appJson.tabBar.list.map(t => t.text), ['打印', '缩印', '记录', '我的']);

  const projCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'project.config.json'), 'utf8'));
  const ignored = new Set((projCfg.packOptions && projCfg.packOptions.ignore || []).map(x => x.value));
  for (const mustIgnore of ['pages/order-payment', 'pages/order-confirm', 'images/shop-contact', 'images/qrcode0.png', 'images/qrcode1.png']) {
    assert.ok(ignored.has(mustIgnore), `project.config.json must ignore ${mustIgnore}`);
  }

  const shopInfo = require('../../config/shop-info');
  assert.equal(shopInfo.wechatId, '', 'shop-info must not bundle personal wechatId');
  assert.equal(shopInfo.friendQr, '', 'shop-info must not bundle personal friendQr');

  const wxmlFiles = [
    'pages/home/home.wxml',
    'pages/suoyin/suoyin.wxml',
    'pages/orders/orders.wxml',
    'pages/order-detail/order-detail.wxml',
    'pages/mine/mine.wxml',
    'pages/print-preview/print-preview.wxml',
    'pages/admin/admin.wxml',
    'components/milo-print-flow/templates.wxml',
    'components/milo-order-flow/templates.wxml',
    'components/shop-contact/index.wxml'
  ];
  const banned = /收款|去付款|待付款|立即支付|微信支付|转账|加好友|qrcode|微信号/;
  for (const rel of wxmlFiles) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const match = content.match(banned);
    assert.equal(match, null, `${rel} must not contain banned payment/diversion term: ${match && match[0]}`);
  }
  assert.match(fs.readFileSync(path.join(ROOT, 'pages/home/home.wxml'), 'utf8'), /¥0\.30/);
  assert.match(fs.readFileSync(path.join(ROOT, 'pages/home/home.wxml'), 'utf8'), /totalPriceStr/);
  assert.match(fs.readFileSync(path.join(ROOT, 'pages/print-preview/print-preview.wxml'), 'utf8'), /priceStr/);
  assert.match(fs.readFileSync(path.join(ROOT, 'pages/orders/orders.wxml'), 'utf8'), /totalPriceStr/);
  assert.match(fs.readFileSync(path.join(ROOT, 'components/milo-order-flow/templates.wxml'), 'utf8'), /参考费用/);
  assert.match(fs.readFileSync(path.join(ROOT, 'pages/admin/admin.wxml'), 'utf8'), /totalPriceStr/);
});

test('2. Streamlined customer flow: no blocking first-open modal, optional asap time, remembered dorm prefs, single subscribe popup, avatar optional, lands on order-detail', async () => {
  const storage = {};
  const navCalls = [];
  const subscribeBatches = [];
  const wxMock = {
    getStorageSync: k => storage[k],
    setStorageSync: (k, v) => { storage[k] = v; },
    removeStorageSync: k => { delete storage[k]; },
    navigateTo: o => navCalls.push(o.url),
    redirectTo: o => navCalls.push(o.url),
    switchTab: o => navCalls.push(o.url),
    showToast: () => {},
    showModal: o => o.success && o.success({ confirm: true }),
    requestSubscribeMessage: o => { subscribeBatches.push(o.tmplIds); o.complete && o.complete(); },
    cloud: {
      callFunction: async ({ name, data }) => {
        if (name === 'getUserProfile') return { result: { code: 0, data: { nickname: data.nickname, avatarFileID: '' } } };
        if (name === 'getShopStatus') return { result: { code: 0, open: true } };
        if (name === 'createOrder') return { result: { code: 0, state: 'succeeded', orderId: 'order_fast_123456', totalPriceCents: 65, totalPrice: 0.65 } };
        return { result: { code: 0 } };
      }
    }
  };

  const { instance: home, app } = load('pages/home/home.js', wxMock);
  app.globalData.openid = 'stu_openid_1';
  home.onLoad();
  // First open must NOT pop up blocking file notice modal
  assert.equal(home.data.showFileNotice, false);
  // Default time is asap (no mandatory time picking)
  assert.equal(home.data.selectedTime, 'asap');
  assert.equal(home.data.selectedTimeLabel, '尽快打印');

  // Delivery mode: remembers address & phone, does NOT block on missing avatar/nickname when dorm+phone filled
  home.selectPickupMode(event({ mode: 'delivery' }));
  home.inputAddress({ detail: { value: '3栋405' } });
  home.inputPhone({ detail: { value: '13800138000' } });
  home.inputRemark({ detail: { value: '请订书机装订' } });
  home.setData({
    files: [home.recomputeFile({
      id: 'f1', name: '高数作业.pdf', uploadId: 'up_1', fileID: 'cloud://env.b/print-files/pending/f1.pdf',
      printPdfSha256: 'a'.repeat(64), pages: 3, copies: 1, color: false, doubleSided: true, printRange: '',
      detectStatus: 'ready', pageCountSource: 'content', pageCountVerified: true
    })]
  });
  home.recalculateTotal();
  assert.equal(home.data.totalPages, 3);
  assert.equal(home.data.totalSheets, 2);

  await home.handleOrder();
  await new Promise(r => setTimeout(r, 20));

  // Subscribe message asked in a SINGLE batch of <= 2 templates
  assert.equal(subscribeBatches.length, 1);
  assert.equal(subscribeBatches[0].length, 2);
  // Redirects straight to order-detail (NOT order-payment)
  assert.ok(navCalls.some(u => u.startsWith('/pages/order-detail/order-detail?id=order_fast_123456')), 'should land on order-detail');
  assert.ok(!navCalls.some(u => u.includes('order-payment')), 'must never navigate to order-payment');
  // Remembered dorm address & phone remain populated after submit
  assert.equal(home.data.pickupMode, 'delivery');
  assert.equal(home.data.address, '3栋405');
  assert.equal(home.data.phone, '13800138000');
  assert.equal(home.data.selectedTime, 'asap');
  assert.equal(home.data.files.length, 0);

  // Avatar is optional when saving nickname in profile modal
  home.openProfileModal();
  home.onNicknameInput({ detail: { value: '小王' } });
  home.toggleAuthAgree();
  await home.saveProfile({ currentTarget: { dataset: { requireAgree: '1' } } });
  assert.equal(home.data.profile.nickname, '小王');
  assert.equal(home.data.showProfileModal, false);
});

test('3. End-to-end backend: offline order keeps reference pricing for admin-web, allows direct one-click print without payment, auto-advances to ready & sends subscribe notify on print ok', async () => {
  h.reset();
  const payload = h.createPayload();
  payload.pickupMode = 'delivery';
  payload.address = '5栋208';
  payload.phone = '13900139000';
  payload.pickupAt = 'asap';
  payload.remark = '麻烦双面装订';

  const created = await h.handler('createOrder').main(payload);
  assert.equal(created.code, 0, created.message);
  assert.equal(created.paymentMode, 'offline');
  // Backend still computes authoritative reference price for PC admin-web reconciliation
  assert.ok(Number.isSafeInteger(created.totalPriceCents) && created.totalPriceCents > 0);

  const savedOrder = h.state.collections.orders[0];
  assert.equal(savedOrder.paymentMode, 'offline');
  assert.equal(savedOrder.pickupAt, 'asap');
  assert.equal(savedOrder.pickupTime, '尽快打印');
  assert.equal(savedOrder.status, 'pending');
  // Order submit subscribe message must NOT mention ¥ or payment
  assert.equal(h.state.notifications.length, 1);
  assert.ok(!/¥|付款|计价/.test(JSON.stringify(h.state.notifications[0])), 'createOrder notification must not mention price or payment');

  // Bind printer token
  const rawToken = 'z'.repeat(48);
  h.state.openid = 'boss';
  await h.handler('adminApi').main({ token: await h.adminSession(), action: 'setupPrinter', payload: { tokenHash: AutoPrint.fingerprint(rawToken) } });

  // Phone admin page: tap 点击打印 ONCE -> NO confirmation modal, immediately queued without payment
  let modalShown = false;
  const toasts = [];
  const { instance: adminPage, app: adminApp } = load('pages/admin/admin.js', {
    cloud: {
      callFunction: async q => {
        h.state.openid = 'boss';
        return { result: await h.handler(q.name).main(q.data) };
      }
    },
    showModal: () => { modalShown = true; },
    showToast: o => toasts.push(o.title)
  });
  adminApp.globalData.isAdmin = true;
  adminPage.setData({ isAdmin: true });
  await adminPage.loadOrders();
  assert.equal(adminPage.data.orders.length, 1);
  assert.equal(adminPage.data.orders[0].canQueuePrint, true);
  assert.equal(adminPage.data.orders[0].printBtnLabel, '点击打印');

  await adminPage.sendToPrinter(event({ id: savedOrder._id }));
  assert.equal(modalShown, false, 'sendToPrinter must NOT show secondary confirm modal');
  assert.ok(toasts.some(t => /打印/.test(t)));

  // Windows print PC claims job -> receives full cover sheet metadata
  const claimed = await h.handler('adminApi').main({
    httpMethod: 'POST',
    headers: { authorization: 'Bearer ' + rawToken },
    body: JSON.stringify({ action: 'printerClaim', payload: { printerName: 'HP 728', platform: 'win32' } })
  });
  assert.equal(claimed.code, 0);
  assert.ok(claimed.job);
  assert.equal(claimed.job.pickupMode, 'delivery');
  assert.equal(claimed.job.address, '5栋208');
  assert.equal(claimed.job.phone, '13900139000');
  assert.equal(claimed.job.remark, '麻烦双面装订');
  assert.equal(claimed.job.pickupTime, '尽快打印');

  // Print PC reports ok: true -> order auto-advances to ready AND sends WeChat ready subscribe notification
  const rep = await h.handler('adminApi').main({
    httpMethod: 'POST',
    headers: { authorization: 'Bearer ' + rawToken },
    body: JSON.stringify({
      action: 'printerResult',
      payload: { orderId: savedOrder._id, jobId: claimed.job.id, ok: true, message: '已发送 1 个文件（含防混纸封面页）到 HP 728', printerName: 'HP 728' }
    })
  });
  assert.equal(rep.code, 0);
  assert.equal(rep.autoAdvancedReady, true);
  assert.equal(rep.order.status, 'ready');
  assert.equal(h.state.notifications.length, 2, 'should automatically send ready notification to student');
  assert.match(JSON.stringify(h.state.notifications[1]), /打印完成/);

  // Replayed printerResult must NOT send duplicate notification
  const repReplay = await h.handler('adminApi').main({
    httpMethod: 'POST',
    headers: { authorization: 'Bearer ' + rawToken },
    body: JSON.stringify({
      action: 'printerResult',
      payload: { orderId: savedOrder._id, jobId: claimed.job.id, ok: true, message: 'retry', printerName: 'HP 728' }
    })
  });
  assert.equal(repReplay.replayed, true);
  assert.equal(h.state.notifications.length, 2, 'replayed result must not duplicate subscribe notification');
  adminPage.onHide();
});

test('4. Failed print result keeps order in processing and does NOT send ready notification', async () => {
  h.reset();
  const payload = h.createPayload();
  payload.pickupAt = 'asap';
  const created = await h.handler('createOrder').main(payload);
  assert.equal(created.code, 0);
  const orderId = created.orderId;
  const rawToken = 'y'.repeat(48);
  h.state.openid = 'boss';
  await h.handler('adminApi').main({ token: await h.adminSession(), action: 'setupPrinter', payload: { tokenHash: AutoPrint.fingerprint(rawToken) } });
  await h.handler('updateOrder').main({ action: 'queuePrint', orderId, data: { expectedRevision: 0, expectedQuoteVersion: 1 } });
  const claimed = await h.handler('adminApi').main({
    httpMethod: 'POST',
    headers: { authorization: 'Bearer ' + rawToken },
    body: JSON.stringify({ action: 'printerClaim', payload: { printerName: 'HP 728' } })
  });
  const notifBefore = h.state.notifications.length;
  const rep = await h.handler('adminApi').main({
    httpMethod: 'POST',
    headers: { authorization: 'Bearer ' + rawToken },
    body: JSON.stringify({
      action: 'printerResult',
      payload: { orderId, jobId: claimed.job.id, ok: false, message: '打印机缺纸', printerName: 'HP 728' }
    })
  });
  assert.equal(rep.code, 0);
  assert.equal(rep.autoAdvancedReady, false);
  assert.equal(rep.order.status, 'processing');
  assert.equal(rep.printJob.status, 'failed');
  assert.equal(h.state.notifications.length, notifBefore);
});

test('5. Anti-mix cover sheet: valid A4 PDFs (both JPEG-wrapped and fallback), printed AFTER customer PDFs in monochrome simplex 1x so face-up tray puts it on top, and toggleable via coverSheet: false', async () => {
  const sampleJob = {
    id: 'pj_cover_1',
    orderId: 'order_cover_01',
    code: 'B7C8D9',
    customerName: '李明',
    pickupMode: 'delivery',
    address: '2栋601',
    phone: '13700137000',
    pickupTime: '尽快打印',
    remark: '只要黑白双面',
    files: [{
      id: 'f1',
      name: '线性代数讲义.pdf',
      available: true,
      url: 'https://bucket-123.cos.ap-shanghai.myqcloud.com/print-files/order/op/f1.pdf',
      pages: 4,
      printPages: 4,
      copies: 1,
      color: false,
      doubleSided: true
    }]
  };

  // Validate fallback cover PDF with pdf-lib
  const fallbackPdf = AutoPrint.buildFallbackCoverPdf(sampleJob);
  const loadedFallback = await PDFDocument.load(fallbackPdf);
  assert.equal(loadedFallback.getPageCount(), 1);
  const { width: fw, height: fh } = loadedFallback.getPage(0).getSize();
  assert.ok(Math.abs(fw - 595.28) < 1 && Math.abs(fh - 841.89) < 1);

  // Validate jpegToA4Pdf (used by Windows System.Drawing path) with real JPEG bytes + pdf-lib
  const testJpeg = await sharp({ create: { width: 1240, height: 1754, channels: 3, background: { r: 255, g: 255, b: 255 } } }).jpeg({ quality: 85 }).toBuffer();
  const wrappedPdf = AutoPrint.jpegToA4Pdf(testJpeg);
  const loadedWrapped = await PDFDocument.load(wrappedPdf);
  assert.equal(loadedWrapped.getPageCount(), 1);
  const { width: ww, height: wh } = loadedWrapped.getPage(0).getSize();
  assert.ok(Math.abs(ww - 595.28) < 1 && Math.abs(wh - 841.89) < 1);

  // Verify createCoverSheetPdf invokes Windows JPEG path when platform === 'win32'
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-cover-unit-'));
  try {
    let winCalled = false;
    const winPdf = await AutoPrint.createCoverSheetPdf(sampleJob, tmpDir, {
      platform: 'win32',
      renderJpeg: async model => {
        winCalled = true;
        assert.equal(model.code, 'B7C8D9');
        assert.equal(model.customerName, '李明');
        assert.equal(model.address, '2栋601');
        assert.equal(model.totalSheets, 2);
        return testJpeg;
      },
      log: () => {}
    });
    assert.equal(winCalled, true);
    assert.equal((await PDFDocument.load(winPdf)).getPageCount(), 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Verify runCloudJob prints customer PDF first, then cover sheet LAST (lands on top on face-up printers like HP Smart Tank); skips cover sheet when coverSheet: false
  const docPdf = await PDFDocument.create();
  docPdf.addPage([595, 842]);
  const docBytes = Buffer.from(await docPdf.save());
  sampleJob.files[0].printPdfSha256 = crypto.createHash('sha256').update(docBytes).digest('hex');
  const fakeFetch = async () => ({
    ok: true, status: 200,
    headers: { get: () => String(docBytes.length) },
    body: {
      getReader() {
        let sent = false;
        return {
          async read() { if (sent) return { done: true }; sent = true; return { done: false, value: new Uint8Array(docBytes) }; },
          async cancel() {}
        };
      }
    }
  });

  const callsWithCover = [];
  const resWithCover = await AutoPrint.runCloudJob(sampleJob, { printer: 'HP 728', sumatra: 'SumatraPDF.exe', coverSheet: true }, {
    fetchImpl: fakeFetch,
    print: async (_cfg, file, settings) => { callsWithCover.push({ bytes: fs.readFileSync(file), settings }); },
    log: () => {}
  });
  assert.equal(resWithCover.ok, true);
  assert.equal(callsWithCover.length, 2);
  assert.equal(callsWithCover[0].settings, 'fit,paper=A4,monochrome,duplexlong,1x');
  assert.equal(callsWithCover[1].settings, 'fit,paper=A4,monochrome,simplex,1x');

  const callsNoCover = [];
  const resNoCover = await AutoPrint.runCloudJob(sampleJob, { printer: 'HP 728', sumatra: 'SumatraPDF.exe', coverSheet: false }, {
    fetchImpl: fakeFetch,
    print: async (_cfg, _file, settings) => { callsNoCover.push(settings); },
    log: () => {}
  });
  assert.equal(resNoCover.ok, true);
  assert.equal(callsNoCover.length, 1);
  assert.equal(callsNoCover[0], 'fit,paper=A4,monochrome,duplexlong,1x');
});

test('6. Final-exam peak limits relaxed consistently across frontend, backend, quote, and rate limiter', () => {
  const { LIST_CAPS } = require('../../shared/truncation');
  const Gate = require('../../cloudfunctions/createOrder/rateLimit');
  const Request = require('../../shared/orderRequest');
  assert.equal(LIST_CAPS.maxFilesPerOrder, 50);
  assert.equal(LIST_CAPS.maxPendingOrders, 20);
  assert.equal(Gate.GLOBAL_MAX, 50);
  assert.equal(Gate.USER_MAX, 10);
  const files35 = Array.from({ length: 35 }, (_, i) => ({
    uploadId: 'u_' + i, id: 'f_' + i, name: `doc_${i}.pdf`, pages: 2, copies: 1, color: false, doubleSided: true, printRange: ''
  }));
  const norm = Request.normalize({ requestId: 'finals_batch_001', files: files35, pickupMode: 'pickup', pickupAt: 'asap', pickupTimezone: 'Asia/Shanghai' });
  assert.equal(norm.body.files.length, 35);
});

test('7. Per-sheet pricing rules: B&W 0.30/sheet (simplex & duplex), Color 0.40/sheet (simplex & duplex), delivery fee unchanged', () => {
  const Quote = require('../../shared/quote');
  assert.equal(Quote.calculateFilePriceCents(10, 1, false, false), 300);
  assert.equal(Quote.calculateFilePriceCents(10, 1, false, true), 150);
  assert.equal(Quote.calculateFilePriceCents(5, 1, false, true), 90);
  assert.equal(Quote.calculateFilePriceCents(10, 1, true, false), 400);
  assert.equal(Quote.calculateFilePriceCents(10, 1, true, true), 200);
  assert.equal(Quote.calculateFilePriceCents(5, 1, true, true), 120);
  const under10 = Quote.autoApprove({ status: 'pending', paymentStatus: 'unpaid', pickupMode: 'delivery', files: [{ id: 'f1', pages: 10, copies: 1, color: false, doubleSided: true }] });
  assert.equal(under10.subtotalCents, 150);
  assert.equal(under10.deliveryFeeCents, 100);
  assert.equal(under10.totalPriceCents, 250);
  const over10 = Quote.autoApprove({ status: 'pending', paymentStatus: 'unpaid', pickupMode: 'delivery', files: [{ id: 'f1', pages: 34, copies: 1, color: false, doubleSided: false }] });
  assert.equal(over10.subtotalCents, 1020);
  assert.equal(over10.deliveryFeeCents, 0);
  assert.equal(over10.totalPriceCents, 1020);
});

test('8. Web admin (admin-web/index.html): auto-endpoint on static hosting, live printer status, prominent price, 1-click quickMarkPaid & quickCancelOrder', async () => {
  const vm = require('vm');
  h.reset();
  const created = await h.handler('createOrder').main({ ...h.createPayload(), pickupAt: 'asap' });
  assert.equal(created.code, 0);
  const orderId = created.orderId;

  // Bind & heartbeat cloud printer so getPrinterStatus reports online
  const rawToken = 'z'.repeat(48);
  await h.handler('adminApi').main({ token: await h.adminSession(), action: 'setupPrinter', payload: { tokenHash: AutoPrint.fingerprint(rawToken) } });
  await h.handler('adminApi').main({
    httpMethod: 'POST',
    headers: { authorization: 'Bearer ' + rawToken },
    body: JSON.stringify({ action: 'printerClaim', payload: { printerName: 'HP Smart Tank 710-720 series' } })
  });

  // Boot real admin-web scripts inside a synthetic VM hosted on *.tcloudbaseapp.com
  const elements = new Map();
  const mkEl = id => {
    const classes = new Set();
    const el = {
      id, value: '', textContent: '', innerHTML: '', disabled: false, checked: false, dataset: {},
      classList: { add: c => classes.add(c), remove: c => classes.delete(c), toggle: (c, f) => f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (f ? classes.add(c) : classes.delete(c)), contains: c => classes.has(c) },
      appendChild() {}, remove() {}, focus() {}, select() {}, setAttribute() {}, querySelector: () => null, querySelectorAll: () => []
    };
    return el;
  };
  const el = id => { if (!elements.has(id)) elements.set(id, mkEl(id)); return elements.get(id); };
  const ss = new Map();
  const ls = new Map();
  const ctx = vm.createContext({
    console, Date, URL, AbortController, structuredClone, crypto: require('crypto').webcrypto,
    window: { location: { hostname: 'cloud1-xxxxxx-1250000000.tcloudbaseapp.com' } },
    document: { getElementById: el, addEventListener() {}, querySelectorAll: () => [], createElement: () => mkEl('tmp'), hidden: false },
    sessionStorage: { getItem: k => ss.get(k) || null, setItem: (k, v) => ss.set(k, v), removeItem: k => ss.delete(k) },
    localStorage: { getItem: k => ls.get(k) || null, setItem: (k, v) => ls.set(k, v), removeItem: k => ls.delete(k) },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    confirm: () => true
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'admin-web/quote.js'), 'utf8'), ctx);
  for (const [, code] of fs.readFileSync(path.join(ROOT, 'admin-web/index.html'), 'utf8').matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
    if (code.trim()) vm.runInContext(code, ctx);
  }
  const ev = s => vm.runInContext(s, ctx);

  // 1) Auto-derived endpoint on *.tcloudbaseapp.com
  assert.equal(ev('CONFIG.cloudFuncUrl'), 'https://cloud1-xxxxxx.service.tcloudbase.com/admin');

  // Wire callAdminApi directly to real adminApi cloud function handler
  ctx.callAdminApi = async (action, payload = {}) => {
    const r = await h.handler('adminApi').main({ token: await h.adminSession(), action, payload });
    if (!r || r.code !== 0) throw new Error((r && r.message) || 'failed');
    return r;
  };

  // 2) Live printer status
  await ev('fetchPrinterStatus()');
  assert.match(el('cloudPrinterPillText').textContent, /打印在线 · HP Smart Tank 710-720 series/);
  assert.equal(el('cloudPrinterPill').classList.contains('is-online'), true);

  // 3) Load orders and verify prominent price + unpaid badge + 1-click actions
  await ev('loadOrders()');
  const cardBefore = el('orderGrid').innerHTML;
  assert.match(cardBefore, /本单应收金额/);
  assert.match(cardBefore, /未收款/);
  assert.match(cardBefore, /点击打印/);
  assert.match(cardBefore, /确认已收款/);
  assert.match(cardBefore, /取消订单/);
  assert.equal(ev(`isOrderUnpaid(orders.find(o => o._id === ${JSON.stringify(orderId)}))`), true);

  // 4) One-click offline receipt recording flips order to paid
  await ev(`quickMarkPaid(${JSON.stringify(orderId)})`);
  assert.equal(ev(`isOrderPaid(orders.find(o => o._id === ${JSON.stringify(orderId)}))`), true);
  assert.equal(ev(`isOrderUnpaid(orders.find(o => o._id === ${JSON.stringify(orderId)}))`), false);
  const cardAfterPaid = el('orderGrid').innerHTML;
  assert.match(cardAfterPaid, /已收款/);

  // 5) One-click cancel on a fresh unpaid offline order cancels cleanly
  h.reset();
  const created2 = await h.handler('createOrder').main({ ...h.createPayload(), requestId: 'req_cancel_web_01', pickupAt: 'asap' });
  assert.equal(created2.code, 0, created2.message);
  await ev('loadOrders()');
  await ev(`quickCancelOrder(${JSON.stringify(created2.orderId)})`);
  const cancelledDoc = h.state.collections.orders.find(o => o._id === created2.orderId);
  assert.equal(cancelledDoc.status, 'cancelled');

  // 6) One-click quickMarkPaid ALSO works without popping the 4-field modal on legacy non-offline orders
  h.reset();
  const legacyOrder = h.seed({ _id: 'order_legacy_pay', totalPriceCents: 545, totalPrice: 5.45, quoteStatus: 'approved', quoteVersion: 1, paymentStatus: 'unpaid', customer: { nickname: '打印员C', avatarUrl: 'https://example.invalid/avatar.jpg' } });
  await ev('loadOrders()');
  // 7) Reconciliation ledger ('reconcile') renders avatar, customer name, order info, amount & 1-click confirm button
  ev("statusFilter='reconcile'; reconcileRange='all'; renderAll(false);");
  const recBefore = el('reconcileView').innerHTML;
  assert.match(recBefore, /https:\/\/example\.invalid\/avatar\.jpg/);
  assert.match(recBefore, /打印员C/);
  assert.match(recBefore, /¥5\.45/);
  assert.match(recBefore, /确认已收款/);
  await ev(`quickMarkPaid(${JSON.stringify(legacyOrder._id)})`);
  const paidLegacy = h.state.collections.orders.find(o => o._id === legacyOrder._id);
  assert.equal(paidLegacy.paymentStatus, 'confirmed');
  assert.equal(ev(`isOrderPaid(orders.find(o => o._id === ${JSON.stringify(legacyOrder._id)}))`), true);
  const recAfter = el('reconcileView').innerHTML;
  assert.match(recAfter, /已确认收款（1 单）/);
  assert.match(recAfter, /待收款（0 单）/);
});

test('10. Bulk 24+ files: picker allows >9 per pick, parallel Office(3)/light(5) lanes, smart includeThumbs, submit loading modal, and parallel 24-file createOrder', async () => {
  // 1) Picker count allows up to remaining 50 (no longer capped at 9) & multi-file batch runs in parallel
  let pickedCount = 0;
  let activeOffice = 0, peakOffice = 0;
  let activeLight = 0, peakLight = 0;
  const thumbFlags = [];
  const storage = {};
  let pickerImpl = opts => {
    pickedCount = opts.count;
    opts.success && opts.success({
      tempFiles: Array.from({ length: 6 }, (_, i) => ({
        name: `doc_${i + 1}.docx`, path: `/tmp/doc_${i + 1}.docx`, size: 10240, type: 'file'
      }))
    });
    opts.complete && opts.complete();
  };
  const wxMock = {
    getStorageSync: k => storage[k],
    setStorageSync: (k, v) => { storage[k] = v; },
    removeStorageSync: k => { delete storage[k]; },
    showToast: () => {},
    showModal: () => {},
    chooseMessageFile: opts => pickerImpl(opts),
    cloud: {
      uploadFile: async ({ cloudPath }) => ({ fileID: 'cloud://env.b/' + cloudPath }),
      callFunction: async ({ name, data }) => {
        if (name === 'fileLedger' && data.action === 'reserve') {
          return { result: { code: 0, uploadId: 'u_' + data.fileName, cloudPath: 'print-files/pending/' + data.fileName } };
        }
        if (name === 'fileLedger' && data.action === 'confirm') return { result: { code: 0 } };
        if (name === 'parsePdfPreview') {
          thumbFlags.push(data.includeThumbs);
          const isOffice = /\.docx$/i.test(data.uploadId);
          if (isOffice) { activeOffice++; peakOffice = Math.max(peakOffice, activeOffice); }
          else { activeLight++; peakLight = Math.max(peakLight, activeLight); }
          await new Promise(r => setTimeout(r, 25));
          if (isOffice) activeOffice--; else activeLight--;
          return {
            result: {
              code: 0, pages: 4, kind: 'pdf', isEstimated: false,
              pageCountSource: 'content', pageCountVerified: true,
              printPdfSha256: 'b'.repeat(64), printPdfVersion: 1, printPdfName: data.uploadId + '.pdf'
            }
          };
        }
        return { result: { code: 0 } };
      }
    }
  };
  const { instance: home, app } = load('pages/home/home.js', wxMock);
  app.globalData.openid = 'stu_bulk_1';
  home.onLoad();
  home.chooseFile();
  assert.equal(pickedCount, 50, 'chooseMessageFile count should allow up to remaining 50, not 9');
  await new Promise(r => setTimeout(r, 140));
  assert.equal(peakOffice, 3, 'Office lane should run 3 files concurrently');
  assert.ok(thumbFlags.length === 6 && thumbFlags.every(v => v === false), 'Multi-file batch skips upfront initialThumbs');

  // Single file still sends includeThumbs: true for instant auto-preview
  thumbFlags.length = 0;
  pickerImpl = opts => {
    pickedCount = opts.count;
    opts.success && opts.success({ tempFiles: [{ name: 'single.pdf', path: '/tmp/single.pdf', size: 1024, type: 'file' }] });
    opts.complete && opts.complete();
  };
  home.setData({ files: [] });
  home.chooseFile();
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(thumbFlags, [true], 'Single file keeps includeThumbs: true');

  // Light lane (PDF/image) runs up to 5 concurrently
  pickerImpl = opts => {
    opts.success && opts.success({
      tempFiles: Array.from({ length: 6 }, (_, i) => ({
        name: `img_${i + 1}.pdf`, path: `/tmp/img_${i + 1}.pdf`, size: 2048, type: 'file'
      }))
    });
    opts.complete && opts.complete();
  };
  home.setData({ files: [] });
  home.chooseFile();
  await new Promise(r => setTimeout(r, 120));
  assert.equal(peakLight, 5, 'Light lane (PDF/image) should run 5 files concurrently');

  // 2) Submit loading overlay, Scheme A/3 compact batch toggles, Scheme B bottom recovery dock, pill dock radius, and subscribe permissions
  const homeWxml = fs.readFileSync(path.join(ROOT, 'pages/home/home.wxml'), 'utf8');
  const homeWxss = fs.readFileSync(path.join(ROOT, 'pages/home/home.wxss'), 'utf8');
  assert.match(homeWxml, /submit-loading-overlay/);
  assert.match(homeWxml, /正在提交打印/);
  assert.match(homeWxml, /batchSetColor/);
  assert.match(homeWxml, /batchSetDoubleSided/);
  assert.match(homeWxml, /h-batch-chips/);
  assert.match(homeWxml, />彩印</);
  assert.ok(!homeWxml.includes('is="request-recovery"'), 'home.wxml should not render bulky top request-recovery block');
  assert.match(homeWxml, /h-bar is-recovery/, 'home.wxml should render Scheme B bottom recovery bar');
  assert.match(homeWxml, /返回修改/);
  assert.match(homeWxss, /\.h-bar\s*\{[^}]*border-radius:999rpx/, 'bottom checkout bar should use unified capsule radius');
  assert.match(homeWxss, /\.milo\s+\.h-bar-btn\s*\{[^}]*border-radius:999rpx/, 'submit button should use unified capsule radius');
  assert.match(homeWxss, /\.h-group\s*\{[^}]*border-radius:36rpx/, 'home cards should use unified 36rpx card radius');
  assert.match(homeWxss, /\.home\s+\.segments\s*\{[^}]*border-radius:999rpx/, 'delivery segmented track should use unified capsule radius');
  assert.match(homeWxss, /\.home\s+\.segments\s+button\s*\{[^}]*border-radius:999rpx/, 'delivery segmented buttons should use unified capsule radius');

  // Subscribe message OpenAPI permission must be declared on all 3 notification cloud functions
  for (const fn of ['createOrder', 'updateOrder', 'adminApi']) {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'cloudfunctions', fn, 'config.json'), 'utf8'));
    assert.ok(cfg.permissions && Array.isArray(cfg.permissions.openapi) && cfg.permissions.openapi.includes('subscribeMessage.send'),
      `${fn}/config.json must declare subscribeMessage.send openapi permission`);
  }

  // Frontend must await requestSubscribeMessage complete before calling createOrder (no race)
  let releaseSub = null;
  let createCalledBeforeSubDone = false;
  let subCompleted = false;
  const subOrderStorage = {};
  const { instance: subHome, app: subApp } = load('pages/home/home.js', {
    getStorageSync: k => subOrderStorage[k],
    setStorageSync: (k, v) => { subOrderStorage[k] = v; },
    removeStorageSync: k => { delete subOrderStorage[k]; },
    navigateTo: () => {},
    showToast: () => {},
    showModal: () => {},
    requestSubscribeMessage: o => { releaseSub = () => { subCompleted = true; o.complete && o.complete(); }; },
    cloud: {
      callFunction: async ({ name }) => {
        if (name === 'createOrder') {
          if (!subCompleted) createCalledBeforeSubDone = true;
          return { result: { code: 0, state: 'succeeded', orderId: 'order_sub_sync_01', totalPriceCents: 60, totalPrice: 0.6 } };
        }
        return { result: { code: 0 } };
      }
    }
  });
  subApp.globalData.openid = 'stu_sub_sync';
  subHome.onLoad();
  subHome.setData({
    profile: { nickname: '小明', avatarFileID: '', phone: '13800138000' },
    pickupMode: 'pickup',
    files: [subHome.recomputeFile({
      id: 'sf1', name: 'a.pdf', uploadId: 'su1', fileID: 'cloud://env.b/print-files/pending/a.pdf',
      printPdfSha256: 'd'.repeat(64), pages: 2, copies: 1, color: false, doubleSided: true, printRange: '',
      detectStatus: 'ready', pageCountSource: 'content', pageCountVerified: true
    })]
  });
  subHome.recalculateTotal();
  const submitPromise = subHome.handleOrder();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(typeof releaseSub === 'function', 'requestSubscribeMessage must be invoked synchronously on submit');
  assert.equal(createCalledBeforeSubDone, false, 'createOrder must NOT fire before user responds to subscribe popup');
  assert.equal(subHome.data.isSubmitting, false, 'loading overlay must wait until subscribe popup closes');
  releaseSub();
  await submitPromise;
  await new Promise(r => setTimeout(r, 25));
  assert.equal(createCalledBeforeSubDone, false);
  assert.equal(subHome.data.files.length, 0, 'order should finish cleanly after subscribe popup closes');

  // 2a) Recovery bar: not_found uses plain Chinese copy and allows editFailedRequest() to unlock; unknown stays locked
  const recStorage = {};
  let lastModal = null;
  const { instance: recHome, app: recApp } = load('pages/home/home.js', {
    getStorageSync: k => recStorage[k],
    setStorageSync: (k, v) => { recStorage[k] = v; },
    removeStorageSync: k => { delete recStorage[k]; },
    showModal: o => { lastModal = o; },
    showToast: () => {}
  });
  recApp.globalData.openid = 'stu_rec_1';
  recHome.setData({ pendingRequest: { requestId: 'req_lost_001', state: 'unknown', body: { files: [] } } });
  // unknown state must NOT unlock via editFailedRequest
  recHome.editFailedRequest();
  assert.equal(lastModal, null, 'unknown state must not allow skipping recovery');
  // Backend reports not_found with technical string -> humanized plain Chinese copy
  recHome.applyRequestResult({ code: 0, state: 'not_found', message: '暂未找到请求，可沿用同ID同内容查询或重试' });
  assert.ok(!/同ID|同内容/.test(recHome.data.requestMessage), 'not_found message should be plain Chinese');
  assert.match(recHome.data.requestMessage, /不会重复下单/);
  // User clicks 返回修改 -> modal confirms -> unlocks pendingRequest
  recHome.editFailedRequest();
  assert.ok(lastModal && typeof lastModal.success === 'function', 'not_found should open unlock confirm modal');
  lastModal.success({ confirm: true });
  assert.equal(recHome.data.pendingRequest, null, 'confirming 返回修改 on not_found should unlock home page');

  // 2b) Scheme A batch color & duplex toggles update all 24 files, clear partialColor, recalculate totals, and update highlight states
  const toasts = [];
  const batchStorage = {};
  const { instance: batchHome, app: batchApp } = load('pages/home/home.js', {
    getStorageSync: k => batchStorage[k],
    setStorageSync: (k, v) => { batchStorage[k] = v; },
    removeStorageSync: k => { delete batchStorage[k]; },
    showToast: o => toasts.push(o.title)
  });
  batchApp.globalData.openid = 'stu_batch_color';
  batchHome.onLoad();
  batchHome.setData({
    files: Array.from({ length: 24 }, (_, i) => batchHome.recomputeFile({
      id: 'bf_' + i, name: `doc_${i + 1}.pdf`, uploadId: 'bu_' + i,
      fileID: `cloud://env.b/print-files/pending/doc_${i + 1}.pdf`,
      printPdfSha256: 'c'.repeat(64), pages: 4, copies: 1,
      color: false, partialColor: i === 0, colorPages: i === 0 ? '2' : '',
      doubleSided: true, printRange: '', detectStatus: 'ready',
      pageCountSource: 'content', pageCountVerified: true
    }))
  });
  batchHome.recalculateTotal();
  // Mixed state (file 0 is partialColor) -> neither all-black nor all-color highlighted, all-double highlighted
  assert.equal(batchHome.data.batchAllBlack, false);
  assert.equal(batchHome.data.batchAllColor, false);
  assert.equal(batchHome.data.batchAllDouble, true);
  assert.equal(batchHome.data.batchAllSingle, false);

  // One tap「全部彩印」: all 24 files -> color: true, partialColor: false, total = 24 * 2 sheets * ¥0.40 = ¥19.20
  batchHome.batchSetColor(event({ color: '1' }));
  assert.equal(batchHome.data.batchAllColor, true);
  assert.equal(batchHome.data.batchAllBlack, false);
  assert.ok(batchHome.data.files.every(f => f.color === true && f.partialColor === false && f.colorPages === '' && f.colorSuggestionDismissed === true));
  assert.equal(batchHome.data.totalSheets, 48);
  assert.equal(batchHome.data.totalPriceStr, '19.20');
  assert.match(toasts[toasts.length - 1], /24 份设为彩印/);

  // One tap「全部单面」: all 24 files -> doubleSided: false, total = 24 * 4 sheets * ¥0.40 = ¥38.40
  batchHome.batchSetDoubleSided(event({ duplex: '0' }));
  assert.equal(batchHome.data.batchAllSingle, true);
  assert.equal(batchHome.data.batchAllDouble, false);
  assert.equal(batchHome.data.totalSheets, 96);
  assert.equal(batchHome.data.totalPriceStr, '38.40');
  assert.match(toasts[toasts.length - 1], /24 份设为单面/);

  // One tap「全部黑白」: all 24 files -> color: false, total = 24 * 4 sheets * ¥0.30 = ¥28.80
  batchHome.batchSetColor(event({ color: '0' }));
  assert.equal(batchHome.data.batchAllBlack, true);
  assert.equal(batchHome.data.batchAllColor, false);
  assert.equal(batchHome.data.totalPriceStr, '28.80');
  assert.ok(batchStorage['milo_print_draft_v2_stu_batch_color'], 'batch edit should persist draft');

  // 3) Backend createOrder handles 24 files in parallel cleanly & swiftly
  h.reset();
  const samplePdf = fs.readFileSync(path.join(ROOT, 'test/print-pdf/fixtures/slides.pptx.pdf'));
  const digest = crypto.createHash('sha256').update(samplePdf).digest('hex');
  const bucket = 'synthetic-env.bucket';
  const files24 = [];
  for (let i = 0; i < 24; i++) {
    const id = 'up24_' + i;
    const cloudPath = `print-files/pending/customer/doc_${i}.pdf`;
    const fileID = `cloud://${bucket}/${cloudPath}`;
    const printPdfPath = `print-files/prepared/tok/doc_${i}.pdf`;
    const printPdfFileID = `cloud://${bucket}/${printPdfPath}`;
    h.state.files.set(fileID, samplePdf);
    h.state.files.set(printPdfFileID, samplePdf);
    h.state.collections.fileUploads.push({
      _id: id, _openid: 'customer', state: 'uploaded', cloudPath, fileID,
      fileName: `doc_${i}.pdf`, printPdfPath, printPdfFileID, printPdfSha256: digest,
      printPdfPages: 3, printPdfVersion: 1, printPdfName: `doc_${i}.pdf`, createdAt: new Date()
    });
    files24.push({
      id: 'f24_' + i, uploadId: id, name: `doc_${i}.pdf`, pages: 3, copies: 1,
      color: true, doubleSided: false, printRange: '', printPdfSha256: digest
    });
  }
  let dlActive = 0, dlPeak = 0;
  h.state.downloadHook = async () => {
    dlActive++; dlPeak = Math.max(dlPeak, dlActive);
    await new Promise(r => setTimeout(r, 15));
    dlActive--;
  };
  const t0 = Date.now();
  const created24 = await h.handler('createOrder').main({
    requestId: 'req_bulk_24_files_001',
    files: files24,
    pickupMode: 'pickup',
    pickupAt: 'asap',
    pickupTimezone: 'Asia/Shanghai'
  });
  const elapsed = Date.now() - t0;
  h.state.downloadHook = null;
  assert.equal(created24.code, 0, created24.message);
  assert.equal(created24.files.length, 24);
  assert.ok(dlPeak >= 4, `createOrder snapshot processing should run in parallel (peak=${dlPeak})`);
  assert.ok(elapsed < 1500, `24-file parallel createOrder should finish quickly (elapsed=${elapsed}ms)`);
  assert.ok(h.state.collections.fileUploads.every(r => r.state === 'bound'), 'All 24 uploads should be marked bound');
  assert.equal(h.state.collections.orders[0].files.length, 24);
  assert.ok(h.state.collections.orders[0].files.every(f => f.fileID.includes('print-files/order/')), 'All 24 order files use immutable order/ snapshots');
});

test('11. Album photos: choosePhoto opens wx.chooseMedia (images only, album/camera), names photos by real extension, skips non-JPG/PNG, defaults single-sided and shares the upload pipeline with chooseFile', async () => {
  // 1) The chat-record picker (chooseMessageFile type=file) excludes images by WeChat rule, so home needs a separate album entry in both states.
  const homeWxml = fs.readFileSync(path.join(ROOT, 'pages/home/home.wxml'), 'utf8');
  assert.equal((homeWxml.match(/bindtap="choosePhoto"/g) || []).length, 2, 'home.wxml wires 选照片 in the empty composer and the uploaded list header');
  assert.match(homeWxml, /class="h-composer-bar">[\s\S]{0,600}bindtap="choosePhoto"[^>]*>[^<]*选照片</, 'empty composer offers 选照片 beside 选择文件');
  assert.match(homeWxml, /class="h-label-acts"><button[^>]*bindtap="chooseFile"[^>]*>＋ 添加<\/button><button[^>]*bindtap="choosePhoto"/, 'uploaded list header keeps 添加 and adds 选照片');
  assert.ok(/bindtap="chooseFile"[^>]*>＋ 选择文件<\/button>/.test(homeWxml), 'existing chat-file entry stays unchanged');
  const templates = fs.readFileSync(path.join(ROOT, 'components/milo-print-flow/templates.wxml'), 'utf8');
  assert.ok(!/从微信聊天选择文档或图片/.test(templates), 'help text must not claim images can be picked from chat');
  assert.match(templates, /「选照片」从手机相册选照片/);

  // 2) Picker contract and the shared upload → PDF → pricing pipeline.
  let pickerOpts = null;
  const toasts = [];
  const reserved = [];
  const storage = {};
  const wxMock = {
    getStorageSync: k => storage[k],
    setStorageSync: (k, v) => { storage[k] = v; },
    removeStorageSync: k => { delete storage[k]; },
    showToast: o => toasts.push(o.title),
    showModal: () => {},
    chooseMessageFile: () => { throw new Error('choosePhoto must not fall back to the chat-record picker (it excludes images)'); },
    chooseMedia: opts => {
      pickerOpts = opts;
      opts.success({
        tempFiles: [
          { tempFilePath: 'wxfile://tmp_a1b2.jpg', size: 2048, fileType: 'image' },
          { tempFilePath: 'wxfile://tmp_c3d4.PNG', size: 4096, fileType: 'image' },
          { tempFilePath: 'wxfile://tmp_e5f6.heic', size: 1024, fileType: 'image' }
        ]
      });
      opts.complete && opts.complete();
    },
    cloud: {
      uploadFile: async ({ cloudPath }) => ({ fileID: 'cloud://env.b/' + cloudPath }),
      callFunction: async ({ name, data }) => {
        if (name === 'fileLedger' && data.action === 'reserve') {
          reserved.push(data.fileName);
          return { result: { code: 0, uploadId: 'u_' + data.fileName, cloudPath: 'print-files/pending/' + data.fileName } };
        }
        if (name === 'fileLedger' && data.action === 'confirm') return { result: { code: 0 } };
        if (name === 'parsePdfPreview') {
          return {
            result: {
              code: 0, pages: 1, kind: 'image', isEstimated: false,
              pageCountSource: 'content', pageCountVerified: true,
              printPdfSha256: 'c'.repeat(64), printPdfVersion: 1, printPdfName: data.uploadId + '.pdf'
            }
          };
        }
        return { result: { code: 0 } };
      }
    }
  };
  const { instance: home, app } = load('pages/home/home.js', wxMock);
  app.globalData.openid = 'stu_photo_1';
  home.onLoad();
  home.choosePhoto();
  assert.ok(pickerOpts, 'choosePhoto opens wx.chooseMedia');
  assert.deepEqual(pickerOpts.mediaType, ['image'], 'only images, never videos');
  assert.deepEqual(pickerOpts.sourceType, ['album', 'camera'], 'album and camera are both offered');
  assert.equal(pickerOpts.count, 9, 'first pick allows up to 9 photos (WeChat album picker limit)');
  assert.deepEqual(toasts.filter(t => /仅支持 JPG、PNG/.test(t)), ['仅支持 JPG、PNG，已跳过；iPhone 请取消勾选原图再试'], 'HEIC image is skipped with iPhone original-photo hint');
  assert.deepEqual(home.data.files.map(f => f.name), ['照片1.jpg', '照片2.png'], 'photos get a numbered name carrying the real path extension');
  assert.ok(home.data.files.every(f => f.isImage && f.type === 'image' && f.path && f.size > 0), 'photo records keep path/size for upload');
  assert.ok(home.data.files.every(f => !f.doubleSided), 'a one-page photo defaults to single-sided');
  assert.ok(home.data.files.every(f => !f.color), 'photos still follow the B/W daily preset until color detection');
  await new Promise(r => setTimeout(r, 80));
  assert.deepEqual(reserved, ['照片1.jpg', '照片2.png'], 'each photo is reserved for upload under its own name');
  assert.ok(home.data.files.every(f => f.detectStatus === 'ready' && f.pages === 1 && f.sideMode === 'single'), 'photos go through the same upload → PDF → pricing pipeline as chat files');

  pickerOpts = null;
  home.choosePhoto();
  assert.equal(pickerOpts.count, 9, 'count stays at the 9-photo picker limit while slots remain');
  assert.deepEqual(home.data.files.slice(2, 4).map(f => f.name), ['照片3.jpg', '照片4.png'], 'numbering continues from the files already in the list');
  await new Promise(r => setTimeout(r, 80));

  // 50-file cap: count = min(9, remaining slots); at 50 the entry refuses to open.
  let quotaOpts = null;
  const { instance: quotaHome } = load('pages/home/home.js', { ...wxMock, chooseMedia: opts => { quotaOpts = opts; opts.complete(); } });
  const pad = n => Array.from({ length: n }, (_, i) => ({ id: 'pad' + i, name: 'pad.pdf' }));
  quotaHome.setData({ files: pad(45) });
  quotaHome.choosePhoto();
  assert.equal(quotaOpts && quotaOpts.count, 5, 'count = min(9, remaining slots below the 50-file cap)');
  quotaOpts = null;
  quotaHome.setData({ files: pad(50) });
  quotaHome.choosePhoto();
  assert.equal(quotaOpts, null, 'no picker once 50 files are queued');
  assert.equal(toasts[toasts.length - 1], '最多50个文件');

  // 3) Guards: no picker while submitting; a clear notice on WeChat versions without chooseMedia.
  pickerOpts = null;
  home.setData({ isSubmitting: true });
  home.choosePhoto();
  assert.equal(pickerOpts, null, 'no picker while submitting');
  home.setData({ isSubmitting: false });
  const { instance: oldWechat } = load('pages/home/home.js', { ...wxMock, chooseMedia: undefined });
  oldWechat.choosePhoto();
  assert.equal(toasts[toasts.length - 1], '当前微信版本过低，请升级微信后再选照片');

  // 4) Cancelling stays silent; non-HEIC keeps generic skip text; privacy/auth/other failures show distinct toasts and release the guard.
  let opened = 0;
  let cancelOpts = null;
  const { instance: cancelHome } = load('pages/home/home.js', { ...wxMock, chooseMedia: opts => { opened++; cancelOpts = opts; } });
  const beforeCancel = toasts.length;
  cancelHome.choosePhoto();
  assert.equal(opened, 1);
  cancelHome.setData({ isParsing: true });
  cancelOpts.fail({ errMsg: 'chooseMedia:fail cancel' });
  cancelOpts.complete();
  assert.equal(toasts.length, beforeCancel, 'cancelling the album picker emits no toast');
  assert.equal(cancelHome.data.files.length, 0, 'cancelling the album picker adds no file');
  assert.equal(cancelHome.data.isParsing, false);
  for (const [errMsg, expected] of [
    ['chooseMedia:fail privacy permission is not authorized', '需同意隐私协议后才能选照片，请重试'],
    ['chooseMedia:fail auth deny', '请在微信或手机设置中允许访问相册和相机'],
    ['chooseMedia:fail system error', '打开相册失败，请稍后重试']
  ]) {
    const prevOpened = opened;
    const prevToasts = toasts.length;
    cancelHome.choosePhoto();
    assert.equal(opened, prevOpened + 1, `picker guard is released before ${errMsg}`);
    cancelHome.setData({ isParsing: true });
    cancelOpts.fail({ errMsg });
    cancelOpts.complete();
    assert.equal(toasts.length, prevToasts + 1, `${errMsg} emits one toast`);
    assert.equal(toasts[toasts.length - 1], expected, `${errMsg} toast message`);
    assert.equal(cancelHome.data.isParsing, false, `${errMsg} clears isParsing`);
    assert.equal(cancelHome._choosingFile, false, `${errMsg} releases _choosingFile`);
  }
  const beforeGif = toasts.length;
  const { instance: gifHome } = load('pages/home/home.js', {
    ...wxMock,
    chooseMedia: opts => {
      opts.success({ tempFiles: [{ tempFilePath: 'wxfile://tmp_anim.gif', size: 1024, fileType: 'image' }] });
      opts.complete();
    }
  });
  gifHome.choosePhoto();
  assert.equal(gifHome.data.files.length, 0, 'GIF image is skipped');
  assert.equal(toasts.length, beforeGif + 1);
  assert.equal(toasts[toasts.length - 1], '仅支持 JPG、PNG 照片，已跳过其他格式的图片', 'non-HEIC skipped image keeps generic toast');
});

(async () => {
  let passed = 0, failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log('PASS', name);
      passed++;
    } catch (e) {
      console.error('FAIL', name, e && e.stack ? e.stack : e);
      failed++;
    }
  }
  console.log(`${passed}/${tests.length} no-pay-autoprint tests passed`);
  if (failed) process.exit(1);
})();
