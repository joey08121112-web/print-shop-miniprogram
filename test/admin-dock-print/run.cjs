const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const h = require('../parallel-a/harness.cjs');
const { load, event } = require('../parallel-b/harness.cjs');
const AutoPrint = require('../../print-helper/auto-print.cjs');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('1. Role-aware dock: customer sees 4 tabs (incl. 缩印), admin sees 5 tabs (incl. async login ready)', () => {
  const navCalls = [];
  const switchCalls = [];
  const page = { route: 'pages/home/home', data: {} };
  const wxMock = {
    navigateTo(o) { navCalls.push(o.url); },
    switchTab(o) { switchCalls.push(o.url); }
  };

  // Normal customer
  const cust = load('custom-tab-bar/index.js', wxMock, { getCurrentPages: () => [page] });
  cust.app.globalData.isAdmin = false;
  cust.instance.updateTabBar();
  assert.equal(cust.instance.data.list.length, 4);
  assert.deepEqual(Array.from(cust.instance.data.list, i => i.text), ['打印', '缩印', '记录', '我的']);
  assert.equal(cust.instance.data.list.some(i => i.isAdminTab), false);
  // Attempting to tap admin tab as non-admin is blocked
  cust.instance.switchTab({ currentTarget: { dataset: { path: '/pages/admin/admin', adminTab: '1' } } });
  assert.equal(navCalls.length, 0);

  // Admin becomes ready asynchronously after attach
  let readyCb = null;
  const adm = load('custom-tab-bar/index.js', wxMock, { getCurrentPages: () => [page] });
  adm.app.globalData.isAdmin = false;
  adm.app.onReady = cb => { readyCb = cb; };
  adm.instance.attached();
  assert.equal(adm.instance.data.list.length, 4, 'before login resolves, show 4 tabs');
  adm.app.globalData.isAdmin = true;
  readyCb(adm.app.globalData);
  assert.equal(adm.instance.data.list.length, 5, 'after admin login resolves, show 5 tabs');
  assert.deepEqual(Array.from(adm.instance.data.list, i => i.text), ['打印', '缩印', '记录', '我的', '管理']);

  adm.instance.switchTab({ currentTarget: { dataset: { path: '/pages/admin/admin', adminTab: '1' } } });
  assert.deepEqual(navCalls, ['/pages/admin/admin']);
  adm.instance.switchTab({ currentTarget: { dataset: { path: '/pages/orders/orders', adminTab: '' } } });
  assert.deepEqual(switchCalls, ['/pages/orders/orders']);

  // Admin dock component on pages/admin/admin
  const dock = load('components/milo-admin-dock/index.js', wxMock);
  dock.app.globalData.isAdmin = true;
  assert.equal(dock.instance.data.list.length, 5);
  assert.equal(dock.instance.data.selected, 4);
  dock.instance.switchTab({ currentTarget: { dataset: { path: '/pages/admin/admin', adminTab: '1' } } });
  assert.equal(switchCalls.length, 1, 'tapping current admin tab is a no-op');
  dock.instance.switchTab({ currentTarget: { dataset: { path: '/pages/home/home', adminTab: '' } } });
  assert.deepEqual(switchCalls, ['/pages/orders/orders', '/pages/home/home']);
});

test('2. WeChat Cloud print queue enforces payment, admin auth, and at-most-once claim + result', async () => {
  h.reset();
  const pdfPath = path.resolve(__dirname, '../print-pdf/fixtures/slides.pptx.pdf');
  const pdfBytes = fs.readFileSync(pdfPath);
  const pdfSha = crypto.createHash('sha256').update(pdfBytes).digest('hex');

  const order = h.seed({
    _id: 'order_print_01',
    quoteApprovedBy: 'auto',
    totalPriceCents: 80,
    totalPrice: 0.8,
    files: [{
      id: 'f1',
      fileID: 'cloud://synthetic-env.bucket/print-files/order/op1/f1.pdf',
      name: '讲义.pdf',
      pages: 5,
      printPages: 4,
      printRange: '1-3,5',
      copies: 2,
      color: false,
      doubleSided: true,
      printPdfSha256: pdfSha,
      pageCountSource: 'content',
      pageCountVerified: true
    }]
  });

  // Non-admin blocked from getPrinterStatus and queuePrint
  h.state.openid = 'customer';
  let r = await h.handler('updateOrder').main({ action: 'getPrinterStatus' });
  assert.equal(r.code, -1);
  assert.equal(r.error, 'FORBIDDEN');
  r = await h.handler('updateOrder').main({ action: 'queuePrint', orderId: order._id, data: {} });
  assert.equal(r.code, -1);
  assert.equal(r.error, 'FORBIDDEN');

  // Unpaid order cannot be queued for printing even by admin
  h.state.openid = 'boss';
  r = await h.handler('updateOrder').main({
    action: 'queuePrint',
    orderId: order._id,
    data: { operationId: 'op_unpaid_001', expectedRevision: 0, expectedQuoteVersion: 1 }
  });
  assert.equal(r.code, -1);
  assert.match(r.message, /未确认收款/);

  // Confirm receipt -> now eligible for queuePrint
  r = await h.call('mini', 'confirmReceipt', {
    amountCents: 80,
    quoteVersion: 1,
    receiptKey: 'rcpt_print_01',
    receivedAt: new Date(Date.now() - 2000).toISOString(),
    note: '已核对到账'
  }, order._id);
  assert.equal(r.code, 0, r.message);

  // Setup printer fingerprint via adminApi (never stores raw token)
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = AutoPrint.fingerprint(rawToken);
  r = await h.handler('adminApi').main({
    token: await h.adminSession(),
    action: 'setupPrinter',
    payload: { tokenHash }
  });
  assert.equal(r.code, 0, r.message);
  const printerDoc = h.state.collections.settings.find(x => x._id === 'printer');
  assert.equal(printerDoc.tokenHash, tokenHash);
  assert.equal(JSON.stringify(printerDoc).includes(rawToken), false);

  // Wrong printer token rejected
  r = await h.handler('adminApi').main({
    httpMethod: 'POST',
    headers: { authorization: 'Bearer ' + 'x'.repeat(48) },
    body: JSON.stringify({ action: 'printerClaim', payload: { printerName: 'Fake' } })
  });
  assert.equal(r.code, -1);
  assert.equal(r.error, 'FORBIDDEN');

  // Valid printer heartbeat with empty queue marks printer online
  r = await h.handler('adminApi').main({
    httpMethod: 'POST',
    headers: { authorization: 'Bearer ' + rawToken },
    body: JSON.stringify({ action: 'printerClaim', payload: { printerName: 'HP Smart Tank 728', platform: 'win32' } })
  });
  assert.equal(r.code, 0);
  assert.equal(r.job, null);

  const status = await h.handler('updateOrder').main({ action: 'getPrinterStatus' });
  assert.equal(status.code, 0);
  assert.equal(status.configured, true);
  assert.equal(status.online, true);
  assert.equal(status.printerName, 'HP Smart Tank 728');

  // Admin queues paid order -> atomically becomes processing + printJob.queued
  const cur = h.state.collections.orders.find(x => x._id === order._id);
  r = await h.handler('updateOrder').main({
    action: 'queuePrint',
    orderId: order._id,
    data: { operationId: 'op_queue_001', expectedRevision: cur.revision, expectedQuoteVersion: cur.quoteVersion }
  });
  assert.equal(r.code, 0, r.message);
  assert.equal(r.order.status, 'processing');
  assert.equal(r.printJob.status, 'queued');

  // Duplicate queuePrint while queued is blocked
  const cur2 = h.state.collections.orders.find(x => x._id === order._id);
  r = await h.handler('updateOrder').main({
    action: 'queuePrint',
    orderId: order._id,
    data: { operationId: 'op_queue_dup', expectedRevision: cur2.revision, expectedQuoteVersion: cur2.quoteVersion }
  });
  assert.equal(r.code, -1);
  assert.equal(r.error, 'PRINT_IN_PROGRESS');

  // Printer claims job -> at-most-once transition queued -> sent
  const claimed = await h.handler('adminApi').main({
    httpMethod: 'POST',
    headers: { authorization: 'Bearer ' + rawToken },
    body: JSON.stringify({ action: 'printerClaim', payload: { printerName: 'HP Smart Tank 728', platform: 'win32' } })
  });
  assert.equal(claimed.code, 0);
  assert.ok(claimed.job);
  assert.equal(claimed.job.orderId, order._id);
  assert.equal(claimed.job.files[0].printRange, '1-3,5');
  assert.equal(claimed.job.files[0].copies, 2);
  assert.equal(claimed.job.files[0].doubleSided, true);

  // Second claim gets null (at-most-once)
  const claimedAgain = await h.handler('adminApi').main({
    httpMethod: 'POST',
    headers: { authorization: 'Bearer ' + rawToken },
    body: JSON.stringify({ action: 'printerClaim', payload: { printerName: 'HP Smart Tank 728', platform: 'win32' } })
  });
  assert.equal(claimedAgain.code, 0);
  assert.equal(claimedAgain.job, null);

  // Run auto-print.cjs runCloudJob against the claimed job (using trusted tcloudbase URL)
  const printedCalls = [];
  const jobForRunner = {
    ...claimed.job,
    files: claimed.job.files.map(f => ({ ...f, url: 'https://cloud1.tcloudbase.com/print-files/order/op1/f1.pdf' }))
  };
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => String(pdfBytes.length) },
    body: {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true };
            sent = true;
            return { done: false, value: new Uint8Array(pdfBytes) };
          },
          async cancel() {}
        };
      }
    }
  });
  const runRes = await AutoPrint.runCloudJob(
    jobForRunner,
    { printer: 'HP Smart Tank 728', sumatra: 'SumatraPDF.exe' },
    {
      fetchImpl: fakeFetch,
      print: async (cfg, file, settings) => {
        assert.ok(fs.existsSync(file));
        printedCalls.push({ printer: cfg.printer, settings });
      },
      log: () => {}
    }
  );
  assert.equal(runRes.ok, true, runRes.message);
  // Customer PDF prints first (landscape -> duplexshort + printRange 1-3,5 + monochrome + 2x), then cover sheet LAST (lands on top on face-up tray)
  assert.equal(printedCalls.length, 2);
  assert.equal(printedCalls[0].settings, '1-3,5,fit,paper=A4,monochrome,duplexshort,2x');
  assert.equal(printedCalls[1].settings, AutoPrint.COVER_SETTINGS);

  // Report completion back to adminApi -> automatically advances status to ready
  const rep = await h.handler('adminApi').main({
    httpMethod: 'POST',
    headers: { authorization: 'Bearer ' + rawToken },
    body: JSON.stringify({
      action: 'printerResult',
      payload: { orderId: order._id, jobId: claimed.job.id, ok: true, message: runRes.message, printerName: 'HP Smart Tank 728' }
    })
  });
  assert.equal(rep.code, 0);
  assert.equal(rep.printJob.status, 'printed');
  assert.equal(rep.autoAdvancedReady, true);
  assert.equal(rep.order.status, 'ready');
});

test('3. auto-print.cjs rejects untrusted download URLs and SHA-256 mismatches', async () => {
  assert.throws(() => AutoPrint.validateDownloadUrl('https://evil.example.com/a.pdf'), /白名单/);
  assert.throws(() => AutoPrint.validateDownloadUrl('https://evil.tcb.qcloud.la.evil.com/a.pdf'), /白名单/);
  assert.throws(() => AutoPrint.validateDownloadUrl('http://bucket.tcloudbase.com/a.pdf'), /HTTPS/);
  assert.doesNotThrow(() => AutoPrint.validateDownloadUrl('https://bucket-123.cos.ap-shanghai.myqcloud.com/a.pdf'));
  assert.doesNotThrow(() => AutoPrint.validateDownloadUrl('https://636c-cloud1-xxxxxx-1250000000.tcb.qcloud.la/print-files/order/op1/f1.pdf'));

  const fakePdf = Buffer.from('%PDF-1.4\n%%EOF\n');
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => String(fakePdf.length) },
    body: {
      getReader() {
        let done = false;
        return {
          async read() {
            if (done) return { done: true };
            done = true;
            return { done: false, value: new Uint8Array(fakePdf) };
          },
          async cancel() {}
        };
      }
    }
  });
  const res = await AutoPrint.runCloudJob(
    {
      id: 'pj_bad',
      orderId: 'o1',
      code: 'ABC123',
      files: [{
        name: 'tampered.pdf',
        available: true,
        url: 'https://bucket.tcloudbase.com/tampered.pdf',
        printPdfSha256: '0'.repeat(64),
        copies: 1,
        pages: 1,
        color: false,
        doubleSided: false
      }]
    },
    { printer: 'HP Smart Tank 728', sumatra: 'SumatraPDF.exe' },
    { fetchImpl: fakeFetch, print: async () => { throw Error('should not print'); }, log: () => {} }
  );
  assert.equal(res.ok, false);
  assert.match(res.message, /校验不一致/);
});

test('4. Admin page UI flow: quick filter tabs, printer status, and sendToPrinter action', async () => {
  h.reset();
  const order = h.seed({
    _id: 'order_ui_01',
    quoteApprovedBy: 'auto',
    totalPriceCents: 40,
    totalPrice: 0.4,
    files: [{
      id: 'f1',
      fileID: 'cloud://synthetic-env.bucket/print-files/order/op/f1.pdf',
      name: '作业.pdf',
      pages: 6,
      printPages: 2,
      printRange: '2-3',
      copies: 1,
      color: false,
      doubleSided: true,
      pageCountSource: 'content',
      pageCountVerified: true
    }]
  });
  h.state.openid = 'boss';
  await h.call('mini', 'confirmReceipt', {
    amountCents: 40,
    quoteVersion: 1,
    receiptKey: 'rcpt_ui_01',
    receivedAt: new Date(Date.now() - 2000).toISOString(),
    note: '已核实'
  }, order._id);

  const toasts = [];
  const { instance: p, app } = load('pages/admin/admin.js', {
    cloud: {
      callFunction: async q => {
        h.state.openid = 'boss';
        return { result: await h.handler(q.name).main(q.data) };
      }
    },
    showModal(o) { o.success({ confirm: true }); },
    showToast(o) { toasts.push(o.title); }
  });
  app.globalData.isAdmin = true;
  p.setData({ isAdmin: true });
  await p.loadOrders();
  assert.equal(p.data.orders.length, 1);
  assert.equal(p.data.orders[0].canQueuePrint, true);
  assert.equal(p.data.orders[0].printBtnLabel, '点击打印');
  assert.match(p.data.orders[0].files[0].briefSpec, /6 页/);

  await p.sendToPrinter(event({ id: order._id }));
  assert.ok(toasts.some(t => /打印/.test(t)));

  // Switch to processing quick tab -> order is now visible with printJob queued
  p.selectQuickFilter({ currentTarget: { dataset: { index: 5 } } });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(p.data.filter, 'processing');
  assert.equal(p.data.orders.length, 1);
  assert.equal(p.data.orders[0].printJobActive, true);
  assert.equal(p.data.orders[0].canQueuePrint, false);
  assert.match(p.data.orders[0].printJobLabel, /打印队列/);
  p.onHide();
});

test('5. Static audit: dock styles lowered cleanly and admin WXML uses milo-admin-dock', () => {
  const dockCss = fs.readFileSync(path.resolve(__dirname, '../../components/milo-ui/dock.wxss'), 'utf8');
  assert.match(dockCss, /max\(16rpx,\s*calc\(env\(safe-area-inset-bottom\)\s*-\s*34rpx\)\)/);
  assert.match(dockCss, /\.tab-dock\.is-four/);
  assert.match(dockCss, /\.tab-dock\.is-five/);
  assert.equal(/transition|animation/.test(dockCss), false, 'dock must stay 100% static');

  const adminWxml = fs.readFileSync(path.resolve(__dirname, '../../pages/admin/admin.wxml'), 'utf8');
  assert.ok(adminWxml.includes('<milo-admin-dock'));
  assert.ok(adminWxml.includes('sendToPrinter'));
  assert.ok(!adminWxml.includes('item._openid'), 'never expose openid in admin WXML');

  assert.ok(fs.existsSync(path.resolve(__dirname, '../../images/ui/tab-admin.png')));
});

test('6. Simplified admin confirmReceipt (single amount input, no manual receiptKey) and clear spec tags', async () => {
  h.reset();
  const order = h.seed({
    _id: 'order_easy_01',
    quoteApprovedBy: 'auto',
    totalPriceCents: 160,
    totalPrice: 1.6,
    files: [{
      id: 'f1',
      fileID: 'cloud://synthetic-env.bucket/print-files/order/op/f1.pdf',
      name: '彩页海报.pdf',
      pages: 6,
      printPages: 4,
      printRange: '1-4',
      copies: 1,
      color: true,
      doubleSided: true,
      priceCents: 160,
      pageCountSource: 'content',
      pageCountVerified: true
    }]
  });
  const storage = {};
  const { instance: p, app } = load('pages/admin/admin.js', {
    getStorageSync: k => storage[k],
    setStorageSync: (k, v) => { storage[k] = structuredClone(v); },
    removeStorageSync: k => { delete storage[k]; },
    showToast() {},
    cloud: {
      callFunction: async q => {
        h.state.openid = 'boss';
        return { result: await h.handler(q.name).main(q.data) };
      }
    }
  });
  app.globalData.openid = 'boss';
  app.globalData.isAdmin = true;
  p.setData({ isAdmin: true });
  await p.loadOrders();
  assert.equal(p.data.orders.length, 1);
  const f = p.data.orders[0].files[0];
  assert.equal(f.colorTag, '彩印');
  assert.equal(f.isColor, true);
  assert.equal(f.pagesTag, '印 4/6 页');
  assert.equal(f.sideTag, '双面');
  assert.equal(f.copiesTag, '1 份');
  assert.match(p.data.orders[0].printSummary, /4 页.*彩印/);

  // 打开核对收款弹窗：只展示 1 个金额输入框，无需手填脱敏核对标识或时间
  p.openAction(event({ id: order._id, action: 'confirmReceipt' }));
  const visibleFields = p.data.actionDraft.fields.filter(x => !x.hidden);
  assert.equal(visibleFields.length, 1);
  assert.equal(visibleFields[0].key, 'amountCents');
  assert.equal(visibleFields[0].value, '');
  assert.match(p.data.actionDraft.printSummary, /彩印/);

  // 只填金额 1.6 即可完成收款确认
  p.onActionInput({ ...event({ field: 'amountCents' }), detail: { value: '1.6' } });
  await p.submitAction();
  assert.equal(p.data.actionDraft, null);
  assert.equal(order.paymentStatus, 'confirmed');
  assert.equal(order.receipts.length, 1);
  assert.match(order.receipts[0].receiptKey, /^[A-Za-z0-9_-]{8,64}$/);
  p.onHide();
});

test('7. Admin & auto-print handle partial colorPages display, quote editing, and color printing plan', async () => {
  h.reset();
  const order = h.seed({
    _id: 'order_partial_admin_01',
    quoteApprovedBy: 'auto',
    totalPriceCents: 125,
    totalPrice: 1.25,
    files: [{
      id: 'f1',
      fileID: 'cloud://synthetic-env.bucket/print-files/order/op/f1.pdf',
      name: '带照片文档.pdf',
      pages: 5,
      printPages: 5,
      printRange: '',
      copies: 1,
      color: false,
      colorPages: '2',
      doubleSided: true,
      priceCents: 125,
      pageCountSource: 'content',
      pageCountVerified: true
    }]
  });
  const { instance: p, app } = load('pages/admin/admin.js', {
    showToast() {},
    cloud: {
      callFunction: async q => {
        h.state.openid = 'boss';
        return { result: await h.handler(q.name).main(q.data) };
      }
    }
  });
  app.globalData.openid = 'boss';
  app.globalData.isAdmin = true;
  p.setData({ isAdmin: true });
  await p.loadOrders();
  const loadedOrder = p.data.orders[0];
  const f = loadedOrder.files[0];
  assert.equal(f.colorTag, '部分彩印');
  assert.equal(f.isColor, true);
  assert.equal(f.editColorPages, '2');
  assert.match(f.specification, /彩色第 2 页/);

  // 老板在后台修改部分彩色页码为 2,3 → 试算与 payload 同步更新
  p.onQuoteFileInput({
    ...event({ orderid: loadedOrder._id, fileid: f.id, field: 'editColorPages' }),
    detail: { value: '2,3' }
  });
  const updated = p.data.orders[0];
  assert.equal(updated.quotePreviewTotal, '1.00'); // 1-2 mixed(0.35) + 3-4 mixed(0.35) + 5 bw(0.30)
  const payload = p._quotePayload(updated, true);
  assert.equal(payload.files[0].colorPages, '2,3');

  // cloudPrinter 与 auto-print.cjs 对部分彩色文件下发 color 模式
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = AutoPrint.fingerprint(rawToken);
  const setupRes = await h.handler('adminApi').main({
    token: await h.adminSession(),
    action: 'setupPrinter',
    payload: { tokenHash }
  });
  assert.equal(setupRes.code, 0, setupRes.message);
  h.state.openid = 'boss';
  await h.call('mini', 'confirmReceipt', {
    amountCents: 125,
    quoteVersion: 1,
    receiptKey: 'rcpt_partial_01',
    receivedAt: new Date(Date.now() - 2000).toISOString(),
    note: '到账'
  }, order._id);
  await h.call('mini', 'confirmFulfillment', { note: '核对' }, order._id);
  const cur = h.state.collections.orders.find(x => x._id === order._id);
  const qRes = await h.handler('updateOrder').main({
    action: 'queuePrint',
    orderId: order._id,
    data: { operationId: 'op_partial_print_01', expectedRevision: cur.revision, expectedQuoteVersion: cur.quoteVersion }
  });
  assert.equal(qRes.code, 0, qRes.message);
  const claim = await h.handler('adminApi').main({
    httpMethod: 'POST',
    headers: { authorization: 'Bearer ' + rawToken },
    body: JSON.stringify({ action: 'printerClaim', payload: { printerName: 'ColorPrinter', platform: 'win32' } })
  });
  assert.equal(claim.code, 0, claim.message);
  assert.equal(claim.job.files[0].colorPages, '2');
  assert.deepEqual(AutoPrint.plan(claim.job.files[0]), ['fit,paper=A4,color,duplexlong,1x']);
  p.onHide();
});

test('8. Per-order anti-mix cover sheet skip (mini style-3 pill + PC plan-B split + cloudPrinter + auto-print)', async () => {
  const root = path.resolve(__dirname, '../..');
  const sharedCp = fs.readFileSync(path.join(root, 'shared/cloudPrinter.js'), 'utf8');
  assert.equal(fs.readFileSync(path.join(root, 'cloudfunctions/adminApi/cloudPrinter.js'), 'utf8'), sharedCp, 'adminApi cloudPrinter must match shared');
  assert.equal(fs.readFileSync(path.join(root, 'cloudfunctions/updateOrder/cloudPrinter.js'), 'utf8'), sharedCp, 'updateOrder cloudPrinter must match shared');

  h.reset();
  const pdfBytes = fs.readFileSync(path.resolve(__dirname, '../print-pdf/fixtures/slides.pptx.pdf'));
  const pdfSha = crypto.createHash('sha256').update(pdfBytes).digest('hex');
  const singleOrder = h.seed({
    _id: 'order_single_nocover',
    paymentMode: 'offline',
    quoteApprovedBy: 'auto',
    totalPriceCents: 30,
    totalPrice: 0.3,
    files: [{
      id: 'f1',
      fileID: 'cloud://synthetic-env.bucket/print-files/order/op/single.pdf',
      name: '单张公式.pdf',
      pages: 1,
      printPages: 1,
      printRange: '',
      copies: 1,
      color: false,
      doubleSided: false,
      printPdfSha256: pdfSha,
      pageCountSource: 'content',
      pageCountVerified: true
    }]
  });

  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = AutoPrint.fingerprint(rawToken);
  h.state.openid = 'boss';
  await h.handler('adminApi').main({ token: await h.adminSession(), action: 'setupPrinter', payload: { tokenHash } });

  const toasts = [];
  const { instance: p, app } = load('pages/admin/admin.js', {
    showToast: o => toasts.push(o.title),
    cloud: {
      callFunction: async q => {
        h.state.openid = 'boss';
        return { result: await h.handler(q.name).main(q.data) };
      }
    }
  });
  app.globalData.openid = 'boss';
  app.globalData.isAdmin = true;
  p.setData({ isAdmin: true });
  await p.loadOrders();
  assert.equal(p.data.orders[0].isSingleSheet, true, '1-sheet order must flag isSingleSheet');

  // Tap right-side "免封面" pill (data-cover="0")
  await p.sendToPrinter(event({ id: singleOrder._id, cover: '0' }));
  assert.ok(toasts.some(t => /免封面/.test(t)), 'toast should confirm cover skipped');

  const claimed = await h.handler('adminApi').main({
    httpMethod: 'POST',
    headers: { authorization: 'Bearer ' + rawToken },
    body: JSON.stringify({ action: 'printerClaim', payload: { printerName: 'HP 580', platform: 'win32' } })
  });
  assert.equal(claimed.code, 0);
  assert.equal(claimed.job.includeCoverSheet, false, 'claimed job must propagate includeCoverSheet: false');

  // Even with local config.coverSheet: true, job.includeCoverSheet === false must skip cover sheet
  const printedCalls = [];
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => String(pdfBytes.length) },
    body: {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true };
            sent = true;
            return { done: false, value: new Uint8Array(pdfBytes) };
          },
          async cancel() {}
        };
      }
    }
  });
  let coverGenerated = 0;
  const runRes = await AutoPrint.runCloudJob(
    { ...claimed.job, files: claimed.job.files.map(f => ({ ...f, url: 'https://cloud1.tcloudbase.com/print-files/order/op/single.pdf' })) },
    { printer: 'HP 580', sumatra: 'SumatraPDF.exe', coverSheet: true },
    {
      fetchImpl: fakeFetch,
      print: async (_cfg, _file, settings) => printedCalls.push(settings),
      createCover: async () => { coverGenerated++; return Buffer.from('%PDF-1.4\n%%EOF\n'); },
      log: () => {}
    }
  );
  assert.equal(runRes.ok, true, runRes.message);
  assert.equal(printedCalls.length, 1, 'must NOT print cover sheet when job.includeCoverSheet is false');
  assert.equal(coverGenerated, 0, 'must NOT even generate cover sheet PDF when job.includeCoverSheet is false');
  assert.match(runRes.message, /免封面/);

  // Verify PC admin-web Plan B split button & queuePrintOrder(id, false)
  const { web } = require('../revamp-c/harness.cjs');
  const w = web();
  w.ctx.singleOrder = { ...singleOrder, status: 'pending', capabilities: { canAdvance: true } };
  w.ctx.multiOrder = {
    ...singleOrder,
    _id: 'order_multi_cover',
    status: 'pending',
    capabilities: { canAdvance: true },
    files: [{ ...singleOrder.files[0], pages: 10, printPages: 10, doubleSided: true }]
  };
  assert.equal(w.ev('defaultCoverForOrder(singleOrder)'), false);
  assert.equal(w.ev('defaultCoverForOrder(multiOrder)'), true);
  assert.match(w.ev('renderSplitPrintBtn(singleOrder, false, false)'), /无封面直打/);
  assert.match(w.ev('renderSplitPrintBtn(multiOrder, false, false)'), /打印\+封面/);
  assert.match(w.ev('renderOrderCard(singleOrder, 0, false)'), /无封面直打/);
  w.ev("orders=[singleOrder];globalThis.qCalls=[];callAdminApi=async(a,p)=>{qCalls.push([a,p]);return {code:0}};loadOrders=async()=>{}");
  await w.ev("queuePrintOrder(singleOrder._id, false)");
  assert.equal(w.ev('qCalls[0][0]'), 'queuePrint');
  assert.equal(w.ev('qCalls[0][1].includeCoverSheet'), false);
  p.onHide();
});

test('9. Admin page Scheme A revenue card: today summary, 7d/allDays/monthly ledger, date drilldown & legacy fallback', async () => {
  h.reset();
  const bjKey = offsetDays => new Date(Date.now() + 8 * 3600000 - offsetDays * 86400000).toISOString().slice(0, 10);
  const todayKey = bjKey(0);
  const yestKey = bjKey(1);
  const twoDaysAgoKey = bjKey(2);

  // Today: 1 paid (300 cents) + 1 unpaid pending (120 cents) = 420 cents (2 orders)
  h.seed({
    _id: 'ord_rev_t1',
    status: 'delivered',
    paymentMode: 'offline',
    paymentStatus: 'confirmed',
    totalPriceCents: 300,
    totalPrice: 3.0,
    createdAt: new Date(`${todayKey}T10:00:00+08:00`),
    deliveredAt: new Date(`${todayKey}T10:30:00+08:00`),
    receipts: [{ id: 'r1', amountCents: 300, quoteVersion: 1, receiptKey: 'rk1', receivedAt: new Date().toISOString(), revoked: false }]
  });
  h.seed({
    _id: 'ord_rev_t2',
    status: 'pending',
    paymentMode: 'offline',
    paymentStatus: 'unpaid',
    totalPriceCents: 120,
    totalPrice: 1.2,
    createdAt: new Date(`${todayKey}T13:00:00+08:00`)
  });
  // Yesterday: 1 paid delivered (250 cents)
  h.seed({
    _id: 'ord_rev_y1',
    status: 'delivered',
    paymentMode: 'offline',
    paymentStatus: 'confirmed',
    totalPriceCents: 250,
    totalPrice: 2.5,
    createdAt: new Date(`${yestKey}T15:00:00+08:00`),
    deliveredAt: new Date(`${yestKey}T16:00:00+08:00`),
    receipts: [{ id: 'r2', amountCents: 250, quoteVersion: 1, receiptKey: 'rk2', receivedAt: new Date().toISOString(), revoked: false }]
  });
  // 2 days ago: 1 cancelled order (must NOT count into revenue) + 1 paid order (500 cents)
  h.seed({
    _id: 'ord_rev_d2_ok',
    status: 'delivered',
    paymentMode: 'offline',
    paymentStatus: 'confirmed',
    totalPriceCents: 500,
    totalPrice: 5.0,
    createdAt: new Date(`${twoDaysAgoKey}T12:00:00+08:00`),
    deliveredAt: new Date(`${twoDaysAgoKey}T12:30:00+08:00`),
    receipts: [{ id: 'r3', amountCents: 500, quoteVersion: 1, receiptKey: 'rk3', receivedAt: new Date().toISOString(), revoked: false }]
  });
  h.seed({
    _id: 'ord_rev_d2_cancel',
    status: 'cancelled',
    paymentMode: 'offline',
    paymentStatus: 'unpaid',
    totalPriceCents: 999,
    totalPrice: 9.99,
    createdAt: new Date(`${twoDaysAgoKey}T11:00:00+08:00`)
  });

  const { instance: p, app } = load('pages/admin/admin.js', {
    showToast() {},
    cloud: {
      callFunction: async q => {
        h.state.openid = 'boss';
        return { result: await h.handler(q.name).main(q.data) };
      }
    }
  });
  app.globalData.openid = 'boss';
  app.globalData.isAdmin = true;
  p.setData({ isAdmin: true });
  await p.loadOrders();
  await new Promise(r => setTimeout(r, 20));

  // 1) Initial view: today's revenue card ready, collapsed by default, no date restriction yet
  assert.equal(p.data.revenueLedgerOpen, false);
  assert.equal(p.data.orderDateScope, '');
  assert.equal(p.data.revenue.ready, true);
  assert.equal(p.data.revenue.amountStr, '4.20');
  assert.equal(p.data.revenue.count, 2);
  assert.equal(p.data.revenue.paidStr, '3.00');
  assert.equal(p.data.revenue.unpaidStr, '1.20');
  assert.equal(p.data.revenue.allTimeStr, '11.70');
  assert.equal(p.data.revenue.sevenDayStr, '11.70');
  assert.match(p.data.revenue.deltaText, /\+¥1\.70/);
  assert.equal(p.data.revenue.rows.length, 7);
  assert.equal(p.data.revenue.rows[0].isToday, true);
  assert.equal(p.data.revenue.rows[0].amountStr, '4.20');
  assert.equal(p.data.revenue.rows[1].amountStr, '2.50');

  // 2) Toggle expanded daily ledger & switch tabs (allDays / monthly)
  p.toggleRevenueLedger();
  assert.equal(p.data.revenueLedgerOpen, true);
  p.selectRevenueLedgerTab(event({ tab: 'allDays' }));
  assert.equal(p.data.revenue.rows.length, 3);
  p.selectRevenueLedgerTab(event({ tab: 'monthly' }));
  assert.ok(p.data.revenue.rows.length >= 1);
  assert.equal(p.data.revenue.rows[0].kind, 'month');

  // 3) Click yesterday row -> updates summary card, filters orders to yesterday & switches pending->all
  p.selectRevenueLedgerTab(event({ tab: '7d' }));
  p.selectRevenueRow(event({ key: yestKey, kind: 'day', label: '昨天' }));
  await new Promise(r => setTimeout(r, 25));
  assert.equal(p.data.orderDateScope, 'day:' + yestKey);
  assert.equal(p.data.filter, 'all');
  assert.equal(p.data.revenue.amountStr, '2.50');
  assert.equal(p.data.orders.length, 1);
  assert.equal(p.data.orders[0]._id, 'ord_rev_y1');

  // 4) Switch top scope to 7d and then clear date scope
  p.selectRevenueScope(event({ scope: '7d' }));
  await new Promise(r => setTimeout(r, 25));
  assert.equal(p.data.orderDateScope, '7d');
  assert.equal(p.data.revenue.amountStr, '11.70');
  assert.equal(p.data.orders.length, 5); // all 5 orders within 7d (filter='all')

  p.clearOrderDateScope();
  await new Promise(r => setTimeout(r, 25));
  assert.equal(p.data.orderDateScope, '');
  assert.equal(p.data.revenueScope, 'today');
  assert.equal(p.data.revenue.amountStr, '4.20');

  // 5) Legacy cloud response without `ledger` degrades gracefully
  const { instance: pLegacy, app: appLegacy } = load('pages/admin/admin.js', {
    showToast() {},
    cloud: {
      callFunction: async q => {
        if (q.data.action === 'queryStatistics') return { result: { code: 0, revenueCents: 880, completedCount: 3 } };
        return { result: { code: 0, data: [], hasMore: false, nextCursor: null } };
      }
    }
  });
  appLegacy.globalData.isAdmin = true;
  pLegacy.setData({ isAdmin: true });
  await pLegacy.loadRevenueLedger();
  assert.equal(pLegacy.data.revenue.legacy, true);
  assert.equal(pLegacy.data.revenue.amountStr, '8.80');
  assert.equal(pLegacy.data.revenue.rows.length, 0);

  p.onHide();
  pLegacy.onHide();
});

test('10. Partial single-sided pages: admin tags & quote editing, cloudPrinter passthrough, and auto-print run-by-run plan', async () => {
  h.reset();
  const order = h.seed({
    _id: 'order_partial_side_01',
    quoteApprovedBy: 'auto',
    totalPriceCents: 190,
    totalPrice: 1.9,
    files: [{
      id: 'f1',
      fileID: 'cloud://synthetic-env.bucket/print-files/order/op/f1.pdf',
      name: '封面单面的讲义.pdf',
      pages: 10,
      printPages: 10,
      printRange: '',
      copies: 1,
      color: false,
      colorPages: '1',
      doubleSided: true,
      singleSidedPages: '1',
      priceCents: 190,
      pageCountSource: 'content',
      pageCountVerified: true
    }]
  });
  const { instance: p, app } = load('pages/admin/admin.js', {
    showToast() {},
    cloud: {
      callFunction: async q => {
        h.state.openid = 'boss';
        return { result: await h.handler(q.name).main(q.data) };
      }
    }
  });
  app.globalData.openid = 'boss';
  app.globalData.isAdmin = true;
  p.setData({ isAdmin: true });
  await p.loadOrders();
  const loadedOrder = p.data.orders[0];
  const f = loadedOrder.files[0];
  assert.equal(f.sideTag, '部分单面');
  assert.equal(f.sheetsTag, '6 张纸');
  assert.equal(f.editSingleSidedPages, '1');
  assert.match(f.specification, /第 1 页单面，其余双面/);
  assert.equal(f.briefSpec, '10 页 · 部分彩印 · 第 1 页单面，其余双面 · 1 份 · 6 张');
  assert.match(fs.readFileSync(path.join(__dirname, '../../pages/admin/admin.wxml'), 'utf8'), /单面第 \{\{file\.singleSidedPages\}\} 页（其余双面）/);

  // 老板改成第 3 页单面：第 1 页回到双面（1-2 一彩一黑 0.35），第 3 页单面 0.30，4-5 / 6-7 / 8-9 各 0.30，第 10 页落单 0.30
  p.onQuoteFileInput({ ...event({ orderid: loadedOrder._id, fileid: f.id, field: 'editSingleSidedPages' }), detail: { value: '3' } });
  const updated = p.data.orders[0];
  assert.equal(updated.quotePreviewTotal, '1.85');
  assert.equal(p._quotePayload(updated, true).files[0].singleSidedPages, '3');
  p.onQuoteFileInput({ ...event({ orderid: loadedOrder._id, fileid: f.id, field: 'editSingleSidedPages' }), detail: { value: '11' } });
  assert.match(p.data.orders[0].quoteError, /单面页码/);
  p.onHide();

  // cloudPrinter 把单面页码原样下发给打印电脑；打印助手拆成「第 1 页单面彩印」+「第 2-10 页黑白双面」两段
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = AutoPrint.fingerprint(rawToken);
  const setupRes = await h.handler('adminApi').main({ token: await h.adminSession(), action: 'setupPrinter', payload: { tokenHash } });
  assert.equal(setupRes.code, 0, setupRes.message);
  h.state.openid = 'boss';
  await h.call('mini', 'confirmReceipt', {
    amountCents: 190,
    quoteVersion: 1,
    receiptKey: 'rcpt_partial_side_01',
    receivedAt: new Date(Date.now() - 2000).toISOString(),
    note: '到账'
  }, order._id);
  await h.call('mini', 'confirmFulfillment', { note: '核对' }, order._id);
  const cur = h.state.collections.orders.find(x => x._id === order._id);
  const qRes = await h.handler('updateOrder').main({
    action: 'queuePrint',
    orderId: order._id,
    data: { operationId: 'op_partial_side_print_01', expectedRevision: cur.revision, expectedQuoteVersion: cur.quoteVersion }
  });
  assert.equal(qRes.code, 0, qRes.message);
  const claim = await h.handler('adminApi').main({
    httpMethod: 'POST',
    headers: { authorization: 'Bearer ' + rawToken },
    body: JSON.stringify({ action: 'printerClaim', payload: { printerName: 'ColorPrinter', platform: 'win32' } })
  });
  assert.equal(claim.code, 0, claim.message);
  const jobFile = claim.job.files[0];
  assert.equal(jobFile.singleSidedPages, '1');
  assert.deepEqual(AutoPrint.plan(jobFile), ['1,fit,paper=A4,color,simplex,1x', '2-10,fit,paper=A4,monochrome,duplexlong,1x']);
  // 2 份：按份交替各打 1 份，避免同一段连打两份时纸张正反面错位
  assert.deepEqual(AutoPrint.plan({ ...jobFile, copies: 2 }), [
    '1,fit,paper=A4,color,simplex,1x', '2-10,fit,paper=A4,monochrome,duplexlong,1x',
    '1,fit,paper=A4,color,simplex,1x', '2-10,fit,paper=A4,monochrome,duplexlong,1x'
  ]);
  assert.equal(AutoPrint.estimateSheets(jobFile), 6);
  assert.equal(AutoPrint.estimateSheets({ ...jobFile, copies: 2 }), 12);
  const cover = AutoPrint.analyzeCoverFile({ ...jobFile, copies: 2 });
  assert.equal(cover.sheets, 12);
  assert.equal(cover.spec, '双面 · 第 1 页单面 · 2 份 · 20 页（12 张）');
  assert.equal(cover.singleSidedPages, '1');
  // 防混纸封面上印出同一行规格，方便对着纸堆核对
  const coverModel = AutoPrint.buildCoverModel({ orderId: 'order_partial_side_01', customerName: '小林', files: [{ ...jobFile, copies: 2 }] }, [cover]);
  assert.equal(coverModel.totalSheets, 12);
  assert.equal(coverModel.fileLines[0].spec, '双面 · 第 1 页单面 · 2 份 · 20 页（12 张）');
  // 顾客的订单详情 / 订单列表用同一套文案
  const detail = load('pages/order-detail/order-detail.js', {});
  const shown = detail.instance.formatOrder({ ...order, displayStatus: '待打印' });
  assert.equal(shown.files[0].sideLabel, '第 1 页单面，其余双面');
  assert.equal(shown.files[0].summary.totalSheets, 6);
  assert.equal(detail.instance.formatOrder({ ...order, displayStatus: '待打印', files: [{ ...order.files[0], doubleSided: false }] }).files[0].sideLabel, '单面');
  assert.equal(detail.instance.formatOrder({ ...order, displayStatus: '待打印', files: [{ ...order.files[0], singleSidedPages: '' }] }).files[0].sideLabel, '双面');
  assert(fs.readFileSync(path.join(__dirname, '../../components/milo-order-flow/templates.wxml'), 'utf8').includes("{{item.sideLabel || (item.doubleSided ? '双面' : '单面')}}"));
  // 不带单面页码的旧单：指令与张数和原来一模一样（偶数页多份仍是一条 Nx 指令）
  const legacy = { ...jobFile, singleSidedPages: '' };
  assert.deepEqual(AutoPrint.plan(legacy), ['fit,paper=A4,color,duplexlong,1x']);
  assert.equal(AutoPrint.estimateSheets(legacy), 5);
  assert.deepEqual(AutoPrint.plan({ ...legacy, copies: 2 }), ['fit,paper=A4,color,duplexlong,2x']);
  assert.equal(AutoPrint.estimateSheets({ ...legacy, copies: 2 }), 10);
  assert.equal(AutoPrint.analyzeCoverFile(legacy).spec, '双面 · 1 份 · 10 页（5 张）');
  // 奇数页多份：旧单的「逐份打印防串背」保留
  assert.deepEqual(AutoPrint.plan({ ...legacy, pages: 9, printPages: 9, colorPages: '', copies: 2 }), ['fit,paper=A4,monochrome,duplexlong,1x', 'fit,paper=A4,monochrome,duplexlong,1x']);
  // 全部单面时忽略单面页码；非法写法拒印该文件
  assert.deepEqual(AutoPrint.plan({ ...jobFile, doubleSided: false }), ['fit,paper=A4,color,simplex,1x']);
  for (const bad of ['3-2', '99', '0', '1,,2', 'abc']) assert.throws(() => AutoPrint.plan({ ...jobFile, singleSidedPages: bad }), /单面页码无效/, bad);
  assert.deepEqual(AutoPrint.plan({ ...jobFile, singleSidedPages: '1,6', colorPages: '' }), [
    '1,fit,paper=A4,monochrome,simplex,1x', '2-5,fit,paper=A4,monochrome,duplexlong,1x',
    '6,fit,paper=A4,monochrome,simplex,1x', '7-10,fit,paper=A4,monochrome,duplexlong,1x'
  ]);
  // 10 页、第 1 和第 6 页单面：1 | 2-3 | 4-5 | 6 | 7-8 | 9-10 共 6 张
  assert.equal(AutoPrint.estimateSheets({ ...jobFile, singleSidedPages: '1,6', colorPages: '' }), 6);
  assert.deepEqual(AutoPrint.sheetLayout({ ...jobFile, singleSidedPages: '1,6', colorPages: '' }).sheets.map(s => s.pages), [[1], [2, 3], [4, 5], [6], [7, 8], [9, 10]]);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log('PASS', name);
    } catch (e) {
      failed++;
      console.error('FAIL', name, e.stack);
    }
  }
  console.log(`${tests.length - failed}/${tests.length} admin-dock-print tests passed`);
  if (failed) process.exitCode = 1;
})();
