// P0-B：真实 handler、页面逻辑及网页脚本的业务回归。无生产读写。
// 数据库事务桩串行执行并在异常时回滚，不模拟真实云端冲突/重试或 ACL。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');
const ROOT = path.resolve(__dirname, '..');
const Life = require('../shared/orderLifecycle');
const ENV = 'cloud1-xxxxxx';
const BUCKET = ENV + '.test-bucket';
const clone = value => structuredClone(value);
let state, failed = 0, passed = 0, txTail = Promise.resolve(), webToken = null, webTokenPromise = null;
function reset() {
  state = { collections: { orders: [], users: [{ _id: 'boss', _openid: 'boss', role: 'admin' }], settings: [], fileUploads: [], orderRequests: [] },
    files: new Map(), openid: 'boss', pdfPages: 3, pdfError: false, notifications: [], seq: 0 };
  txTail = Promise.resolve();
  webToken = null;
  webTokenPromise = null;
}
function matches(row, query) {
  return Object.entries(query).every(([key, value]) => {
    const actual = row[key];
    if (value && value.op === 'in') return value.value.includes(actual);
    if (value && value.op === 'gte') return actual >= value.value;
    if (key === 'files.fileID') return (row.files || []).some(f => f.fileID === value);
    return actual === value;
  });
}
function database() {
  const db = { command: { in: v => ({ op: 'in', value: v }), gte: v => ({ op: 'gte', value: v }) }, serverDate: () => new Date(),
    collection(name) {
      const rows = () => state.collections[name];
      const query = (filter = {}) => {
        let max = Infinity, start = 0;
        const api = { where: q => query(q), limit(n) { max = n; return api; }, skip(n) { start = n; return api; }, orderBy() { return api; },
          async get() { return { data: clone(rows().filter(r => matches(r, filter)).slice(start, start + max)) }; },
          async count() { return { total: rows().filter(r => matches(r, filter)).length }; },
          async update({ data }) { let updated = 0; for (const r of rows()) if (matches(r, filter)) { Object.assign(r, clone(data)); updated++; } return { stats: { updated } }; } };
        return api;
      };
      return { ...query(), doc(id) { return {
        async get() { return { data: clone(rows().find(r => r._id === id)) }; },
        async set({ data }) { const row = rows().find(r => r._id === id); if (row) Object.assign(row, clone(data)); else rows().push({ ...clone(data), _id: id }); return { _id: id }; },
        async update({ data }) { const row = rows().find(r => r._id === id); assert(row); Object.assign(row, clone(data)); return { stats: { updated: 1 } }; }
      }; }, async add({ data }) { const _id = data._id || name + '-' + ++state.seq; rows().push({ ...clone(data), _id }); return { _id }; } };
    },
    runTransaction(callback) {
      const work = txTail.then(async () => {
        const before = clone(state.collections);
        try { return await callback(db); } catch (err) { state.collections = before; throw err; }
      });
      txTail = work.catch(() => {}); return work;
    }
  }; return db;
}
const sdk = { init() {}, DYNAMIC_CURRENT_ENV: ENV, getWXContext: () => ({ OPENID: state.openid, ENV }), database,
  async downloadFile({ fileID }) { if (!state.files.has(fileID)) throw new Error('test: missing file'); return { fileContent: state.files.get(fileID) }; },
  async uploadFile({ cloudPath, fileContent }) { const fileID = `cloud://${BUCKET}/${cloudPath}`; state.files.set(fileID, fileContent); return { fileID }; },
  async deleteFile({ fileList }) { return { fileList: fileList.map(fileID => { state.files.delete(fileID); return { fileID, status: 0 }; }) }; },
  async getTempFileURL({ fileList }) { return { fileList: fileList.map(fileID => ({ fileID, status: state.files.has(fileID) ? 0 : -1, tempFileURL: state.files.has(fileID) ? 'https://synthetic.invalid/read' : '' })) }; },
  openapi: { subscribeMessage: { async send(args) { if (state.notificationFails) throw new Error('test: notification refused'); state.notifications.push(clone(args)); } } }
};
const originalLoad = Module._load;
Module._load = function (name, parent, main) {
  if (name === 'wx-server-sdk') return sdk;
  if (name === './printPdf' && parent.filename.includes('cloudfunctions')) return {
    VERSION:1,MAX_BYTES:20*1024*1024,
    inspect:async bytes=>{if(state.pdfError||state.pdfEncrypted||state.pdfPages>10000)throw Error('PDF 处理失败，请重新上传');return {pages:state.pdfPages,sha256:require('crypto').createHash('sha256').update(bytes).digest('hex')}}
  };
  if (name === 'pdf-lib') return { PDFDocument: { async load() { if (state.pdfError) throw new Error('encrypted/malformed test PDF'); return { getPageCount: () => state.pdfPages, isEncrypted: !!state.pdfEncrypted }; } } };
  return originalLoad.call(this, name, parent, main);
};
const handlers = {}; let operationSeq = 0, requestSeq = 0;
function handler(name) {
  if (!handlers[name]) {
    const loaded = require(path.join(ROOT, 'cloudfunctions', name, 'index.js'));
    handlers[name] = name !== 'createOrder' ? loaded : { main: event => {
      // Quote tests start after conversion. Real Office/image decoding is covered separately.
      for(const f of event.files||[]){const row=state.collections.fileUploads.find(x=>x._id===f.uploadId);
        if(!row||/\.xlsx$/i.test(f.name))continue;
        const bytes=Buffer.from('%PDF-1.4\n%synthetic-final-pdf'),digest=require('crypto').createHash('sha256').update(bytes).digest('hex');
        Object.assign(row,{printPdfVersion:1,printPdfSha256:digest,printPdfPages:state.pdfPages,printPdfName:row.fileName.replace(/\.[^.]+$/,'.pdf'),printPdfPath:'print-files/prepared/quotes/'+row._id+'.pdf'});
        row.printPdfFileID=`cloud://${BUCKET}/${row.printPdfPath}`;state.files.set(row.printPdfFileID,bytes);f.printPdfSha256=digest;
      }
      return loaded.main({ requestId: 'quote_request_' + ++requestSeq, pickupAt: new Date(Date.now() + 86400000 + 8 * 3600000).toISOString().slice(0,10) + 'T10:00:00+08:00', pickupTimezone: 'Asia/Shanghai', ...event });
    } };
  } return handlers[name];
}
const testSecret = 'test-only-local-quote-key';
// 部署暗号只用于「首次设置 / 找回密码」；业务动作一律带会话 token。
async function webSession() {
  if (webToken) return webToken;
  if (webTokenPromise) return webTokenPromise;
  webTokenPromise = (async () => {
    const r = await handler('adminApi').main({ secretKey: testSecret, action: 'adminSetupPassword', payload: { newPassword: 'quote-test-pw-1' } });
    if (!r || r.code !== 0 || !r.token) throw new Error('测试会话初始化失败：' + ((r && r.message) || 'unknown'));
    webToken = r.token;
    return webToken;
  })();
  try { return await webTokenPromise; } finally { webTokenPromise = null; }
}
async function call(route, op, data = {}) {
  const order = state.collections.orders.find(o => o._id === 'order1') || {};
  data = { operationId: 'quote_operation_' + ++operationSeq, expectedRevision: order.revision || 0, expectedQuoteVersion: order.quoteVersion || 0, ...data };
  return route === 'mini'
    ? handler('updateOrder').main({ orderId: 'order1', action: op, data })
    : handler('adminApi').main({ token: await webSession(), action: 'updateOrder', payload: { orderId: 'order1', op, ...data } });
}
function file(extra = {}) { return { id: 'f1', name: 'a.docx', pages: 3, copies: 1, color: false, doubleSided: false, printRange: '', pricePending: true, ...extra }; }
function seed(extra = {}) { const order = { _id: 'order1', _openid: 'customer', status: 'pending', paymentStatus: 'unpaid', pickupMode: 'pickup', quoteStatus: 'pending', quoteVersion: 0, totalPrice: null, deliveryFee: 0, pricePending: true, files: [file()], ...extra }; state.collections.orders.push(order); return order; }
function payload(extra = {}) { return { expectedQuoteVersion: 0, reviewed: true, files: [{ id: 'f1', pages: 3, copies: 1, color: false, doubleSided: false, printRange: '' }], deliveryFeeMode: 'auto', adjustment: '0', ...extra }; }
function approved(extra = {}) { return { quoteStatus: 'approved', quoteVersion: 1, quoteApprovedAt: new Date(), quoteApprovedBy: 'boss', pricePending: false, totalPriceCents: 90, totalPrice: 0.9, ...extra }; }
// 合成真实可识别的文件字节：PDF 交给桩 pdf-lib（页数取 state.pdfPages），docx/pptx 用真 jszip 打最小包，图片用真实魔数
const ZipLib = require('jszip');
async function syntheticContent(name, pages = 3) {
  if (/\.pdf$/i.test(name)) return Buffer.from('%PDF-1.4\n%synthetic-test');
  if (/\.(docx|pptx)$/i.test(name)) {
    const kind = /\.pptx$/i.test(name) ? 'pptx' : 'docx';
    const zip = new ZipLib();
    zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types><Override PartName="/${kind === 'docx' ? 'word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml' : 'ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'}/>"/></Types>`);
    zip.file('docProps/app.xml', `<?xml version="1.0"?><Properties>${kind === 'docx' ? `<Pages>${pages}</Pages>` : `<Slides>${pages}</Slides>`}</Properties>`);
    return zip.generateAsync({ type: 'nodebuffer' });
  }
  if (/\.(png|jpe?g|bmp)$/i.test(name)) return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.alloc(32)]);
  return Buffer.from('SYNTHETIC');
}
async function run(name, fn) { reset(); try { await fn(); passed++; console.log('  ✅ ' + name); } catch (err) { failed++; console.error('  ❌ ' + name + ': ' + err.message); } }
const flush = () => new Promise(resolve => setImmediate(resolve));
function page(rel, wx = {}) {
  const local = new Map();
  wx = { getStorageSync: k => local.get(k), setStorageSync: (k,v) => local.set(k,v), removeStorageSync: k => local.delete(k), ...wx };
  wx.cloud = { ...(wx.cloud || {}), callFunction: wx.cloud && wx.cloud.callFunction || (async opts => {
    const previous = state.openid;
    if (rel.includes('/orders/')) state.openid = 'customer';
    try { return { result: await handler(opts.name).main(opts.data) }; } finally { state.openid = previous; }
  }) };
  let definition;
  const context = { console, setTimeout, clearTimeout, require: Module.createRequire(path.join(ROOT, rel)),
    getApp: () => ({ globalData: { openid: rel.includes('/admin/') ? 'boss' : 'customer', isAdmin: rel.includes('/admin/') }, onReady() {} }), wx, Page: p => { definition = p; } };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), context, { filename: rel });
  const p = { ...definition, data: clone(definition.data), setData(patch) {
    for (const [key, value] of Object.entries(patch)) { const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.'); let target = this.data; for (const part of parts.slice(0, -1)) target = target[part] || (target[part] = {}); target[parts.at(-1)] = value; }
  } };
  // These pricing tests intentionally inspect every order, independently of the default todo partition.
  if (rel.includes('/admin/')) p.setData({ isAdmin: true, filter: 'all', filterIndex: 0 });
  return p;
}
function web() {
  const elements = new Map();
  const element = id => { if (!elements.has(id)) elements.set(id, { value: '', checked: false, textContent: '', innerHTML: '', disabled: false,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } } }); return elements.get(id); };
  const context = vm.createContext({ structuredClone, crypto: require('crypto').webcrypto, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    window: {}, document: { getElementById: element, addEventListener() {}, querySelectorAll: () => [] },
    localStorage: { getItem: () => null }, sessionStorage: { getItem: () => testSecret, setItem() {}, removeItem() {} }, confirm: () => true });
  const shared = path.join(ROOT, 'admin-web/quote.js'); if (fs.existsSync(shared)) vm.runInContext(fs.readFileSync(shared, 'utf8'), context);
  const html = fs.readFileSync(path.join(ROOT, 'admin-web/index.html'), 'utf8');
  for (const [, code] of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) if (code.trim()) vm.runInContext(code, context);
  return { context, element, evaluate: code => vm.runInContext(code, context) };
}

(async () => {
const priorKey = process.env.ADMIN_SECRET_KEY; process.env.ADMIN_SECRET_KEY = testSecret;
try {
for (const route of ['mini', 'web']) {
  await run(`${route}: 批准产生明确版本/批准人/时间/整数分`, async () => {
    const o = seed(); const r = await call(route, 'recalcPrice', payload()); assert.equal(r.code, 0, r.message);
    assert.equal(o.quoteStatus, 'approved'); assert.equal(o.quoteVersion, 1); assert(o.quoteApprovedAt && o.quoteApprovedBy); assert.equal(o.totalPriceCents, 90); assert.equal(o.pricePending, false);
    assert.equal(state.notifications.length, 1);
  });
  const invalidFiles = [
    ['零页', { pages: 0 }], ['负页', { pages: -1 }], ['小数页', { pages: '1.5' }], ['超大页数', { pages: 10001 }], ['非安全整数页', { pages: Number.MAX_SAFE_INTEGER + 1 }],
    ['零份', { copies: 0 }], ['负份', { copies: -1 }], ['小数份', { copies: '2.2' }], ['超大份数', { copies: 1000 }],
    ['范围越界', { pages: 3, printRange: '1-100' }], ['有范围无总页数', { pages: '', printRange: '1-3' }],
    ['超长范围', { printRange: '1,'.repeat(60) + '1' }], ['非法彩色参数', { color: 'false' }], ['空范围项', { printRange: '1,,2' }]
  ];
  for (const [label, fields] of invalidFiles) await run(`${route}: ${label} 整单拒绝且不改账/通知`, async () => {
    const o = seed(), before = JSON.stringify(o);
    const r = await call(route, 'recalcPrice', payload({ files: [{ ...payload().files[0], ...fields }] }));
    assert.notEqual(r.code, 0, r.message); assert.equal(JSON.stringify(o), before); assert.equal(state.notifications.length, 0);
  });
  for (const [label, changes] of [['未核实材料', { reviewed: false }], ['缺版本', { expectedQuoteVersion: undefined }], ['旧版本', { expectedQuoteVersion: 2 }], ['缺文件', { files: [] }], ['多传陌生文件', { files: [payload().files[0], { id: 'unknown', pages: 2 }] }], ['非法优惠', { adjustment: 'abc' }], ['三位小数金额', { adjustment: '0.001' }], ['负运费', { deliveryFeeMode: 'manual', deliveryFee: '-1' }], ['优惠超过总额', { adjustment: '-1' }]]) {
    await run(`${route}: ${label} 拒绝`, async () => { seed(); assert.notEqual((await call(route, 'recalcPrice', payload(changes))).code, 0); });
  }
  for (const changes of [{ paymentStatus: 'confirmed' }, { status: 'processing' }, { status: 'ready' }, { status: 'delivered' }, { status: 'cancelled' }]) {
    await run(`${route}: 收款后或 ${changes.status || 'confirmed'} 不可普通改价`, async () => { const o = seed(changes), before = JSON.stringify(o); assert.notEqual((await call(route, 'recalcPrice', payload())).code, 0); assert.equal(JSON.stringify(o), before); });
  }
  for (const [pages, fee, total] of [[4, 100, 220], [39, 0, 1170], [40, 0, 1200]]) await run(`${route}: 配送 ${pages} 页自动运费与整数金额`, async () => {
    const o = seed({ pickupMode: 'delivery', deliveryFee: 0 }); const r = await call(route, 'recalcPrice', payload({ files: [{ ...payload().files[0], pages }] }));
    assert.equal(r.code, 0, r.message); assert.equal(o.deliveryFeeMode, 'auto'); assert.equal(o.deliveryFeeCents, fee); assert.equal(o.totalPriceCents, total);
  });
  await run(`${route}: 3页2份黑白双面=120分`, async () => { const o = seed(); const r = await call(route, 'recalcPrice', payload({ files: [{ ...payload().files[0], copies: 2, doubleSided: true }] })); assert.equal(r.code, 0, r.message); assert.equal(o.totalPriceCents, 120); });
  await run(`${route}: 重叠/重复范围去重，保存实际输出范围`, async () => { const o = seed(); const r = await call(route, 'recalcPrice', payload({ files: [{ ...payload().files[0], pages: 5, printRange: '3-5,1-3,2' }] })); assert.equal(r.code, 0, r.message); assert.equal(o.files[0].printPages, 5); assert.equal(o.files[0].printRange, '1-5'); assert.equal(o.totalPriceCents, 150); });
  await run(`${route}: 人工0元运费显式保存，切回自动重新算`, async () => {
    const o = seed({ pickupMode: 'delivery' }); let r = await call(route, 'recalcPrice', payload({ deliveryFeeMode: 'manual', deliveryFee: '0' })); assert.equal(r.code, 0, r.message); assert.equal(o.deliveryFeeMode, 'manual'); assert.equal(o.totalPriceCents, 90);
    r = await call(route, 'recalcPrice', payload({ expectedQuoteVersion: 1, deliveryFeeMode: 'auto' })); assert.equal(r.code, 0, r.message); assert.equal(o.totalPriceCents, 190); assert.equal(o.quoteVersion, 2); assert(o.quoteHistory.length >= 1);
  });
  await run(`${route}: 未批准/仅有旧金额的订单不能确认收款`, async () => { seed({ pricePending: false, totalPrice: 0.75, quoteStatus: undefined }); assert.notEqual((await call(route, 'confirmPayment')).code, 0); });
  await run(`${route}: 旧确认事实保留；新请求不冒充历史成功操作`, async () => { const o = seed({ paymentStatus: 'confirmed', quoteStatus: undefined, pricePending: false, totalPrice: 0.75 }); assert.notEqual((await call(route, 'confirmPayment')).code, 0); assert.equal(o.paymentStatus, 'confirmed'); assert.equal(o.quoteStatus, undefined); });
  await run(`${route}: 当前批准报价可确认收款`, async () => { const o = seed(); await call(route, 'recalcPrice', payload()); assert.equal((await call(route, 'recordReceipt', { amountCents: 90, quoteVersion: 1, receiptKey: 'synthetic_receipt', receivedAt: new Date(Date.now()-1000).toISOString(), note: '已核实实际到账' })).code, 0); assert.equal((await call(route, 'confirmPayment', { expectedQuoteVersion: 1, note: '已核清全部款项' })).code, 0); assert.equal(o.paymentStatus, 'confirmed'); });
}
await run('双后台同版本竞争：一方成功，另一方版本过期', async () => { seed(); const results = await Promise.all([call('mini', 'recalcPrice', payload()), call('web', 'recalcPrice', payload())]); assert.equal(results.filter(r => r.code === 0).length, 1); assert.equal(state.collections.orders[0].quoteVersion, 1); assert.equal(state.notifications.length, 1); });
for (const [name, pages, cents] of [['a.pdf', 3, 90], ['a.docx', 3, 90], ['a.pptx', 4, 120], ['a.png', 1, 30]]) await run(`${name}: 建单即自动定价，无待核价中间态`, async () => {
  state.openid = 'customer'; state.pdfPages = pages;
  const ledger = await handler('fileLedger').main({ action: 'reserve', fileName: name });
  const up = await sdk.uploadFile({ cloudPath: ledger.cloudPath, fileContent: await syntheticContent(name, pages) });
  await handler('fileLedger').main({ action: 'confirm', uploadId: ledger.uploadId, fileID: up.fileID });
  const r = await handler('createOrder').main({ files: [{ ...file({ name, pages: null }), uploadId: ledger.uploadId }], pickupMode: 'pickup' }); assert.equal(r.code, 0, r.message);
  const o = state.collections.orders[0];
  assert.equal(o.quoteStatus, 'approved'); assert.equal(o.quoteVersion, 1); assert.equal(o.quoteApprovedBy, 'auto');
  assert.equal(o.pricePending, false); assert.equal(o.totalPriceCents, cents); assert.equal(o.totalPrice, cents / 100);
  assert.equal(o.files[0].pages, pages); assert.equal(o.files[0].pricePending, false); assert.equal(o.files[0].priceCents, cents);
  assert.equal(state.notifications.length, 1, '建单只发「下单成功」一条通知，不得误发核价/改价通知');
});
for (const legacy of [false, true]) await run(`顾客订单页：${legacy ? '旧金额' : '未批准新单'}不能出现二维码`, async () => {
  const o = seed({ pricePending: false, totalPrice: 0.75 }); if (legacy) { delete o.quoteStatus; delete o.quoteVersion; }
  const p = page('pages/orders/orders.js', { cloud: { database }, showToast() {} }); p.loadOrders(); await flush(); assert.equal(p.data.orders[0].showPayQr, false);
});
await run('顾客订单页：免支付版不展示收款二维码（报价已批准也不展示）', async () => { seed(approved()); const p = page('pages/orders/orders.js', { cloud: { database }, showToast() {} }); await p.loadOrders(); await p.openPayment({ currentTarget: { dataset: { id: 'order1' } } }); assert.equal(p.data.orders[0].showPayQr, false); });
await run('网页初始0运费不能被当成人工覆盖', async () => { const w = web(); w.context.fixtureOrders = [Life.decorate(seed({ pickupMode: 'delivery', files: [file({ pages: 4 })] }))]; w.evaluate('orders = fixtureOrders; openPricingModal("order1")'); assert.equal(w.evaluate('pricingDraft.feeTouched'), false); assert.equal(Number(w.element('pricingFeeInput').value), 1); });

for (const route of ['mini', 'web']) {
  await run(`${route}: 缺少部分文件不能批准整单`, async () => { seed({ files: [file(), file({ id: 'f2' })] }); assert.notEqual((await call(route, 'recalcPrice', payload())).code, 0); });
  await run(`${route}: 不能把服务器识别3页的PDF改成100页`, async () => { seed({ files: [file({ name: 'a.pdf', detectedPages: 3 })] }); assert.notEqual((await call(route, 'recalcPrice', payload({ files: [{ ...payload().files[0], pages: 100 }] }))).code, 0); });
  await run(`${route}: 收款必须对应老板看到的报价版本`, async () => { const o = seed(approved()); assert.notEqual((await call(route, 'confirmPayment', { expectedQuoteVersion: 0 })).code, 0); assert.equal(o.paymentStatus, 'unpaid'); });
  await run(`${route}: 通知失败不回滚批准报价`, async () => { const o = seed(); state.notificationFails = true; assert.equal((await call(route, 'recalcPrice', payload())).code, 0); assert.equal(o.quoteStatus, 'approved'); assert.equal(o.quoteVersion, 1); });
  await run(`${route}: 零元报价可批准、免收款由老板确认`, async () => { const o = seed(); const r = await call(route, 'recalcPrice', payload({ adjustment: '-0.9' })); assert.equal(r.code, 0, r.message); assert.equal(o.totalPriceCents, 0); assert.equal((await call(route, 'confirmZeroPayment', { expectedQuoteVersion: 1 })).code, 0); });
}
await run('普通顾客不能批准报价', async () => { seed(); state.openid = 'customer'; assert.notEqual((await call('mini', 'recalcPrice', payload())).code, 0); });
await run('网页错误口令不能批准报价', async () => { seed(); assert.notEqual((await handler('adminApi').main({ secretKey: 'wrong-test-secret', action: 'updateOrder', payload: { orderId: 'order1', op: 'recalcPrice', ...payload() } })).code, 0); });
for (const [label, extra] of [['零元', { totalPriceCents: 0, totalPrice: 0 }], ['已开始打印', { status: 'processing' }], ['已完成', { status: 'delivered' }], ['金额不一致', { totalPrice: 100 }], ['缺批准人', { quoteApprovedBy: '' }]]) {
  await run(`顾客订单页：${label} 不显示二维码`, async () => { seed(approved(extra)); const p = page('pages/orders/orders.js', { cloud: { database }, showToast() {} }); p.loadOrders(); await flush(); assert.equal(p.data.orders[0].showPayQr, false); });
}
await run('旧已收款单保持已收款事实，不能伪造批准字段', async () => {
  seed({ paymentStatus: 'confirmed', pricePending: false, totalPrice: 0.75, quoteStatus: undefined, quoteVersion: undefined });
  const p = page('pages/orders/orders.js', { cloud: { database }, showToast() {} }); p.loadOrders(); await flush();
  assert.equal(p.data.orders[0].showPayQr, false); assert.equal(p.data.orders[0].paymentStatus, 'confirmed'); assert(p.data.orders[0].paymentLabel === '待打印', '免支付版待付款单标签统一为「待打印」，实际: ' + p.data.orders[0].paymentLabel); assert.equal(p.data.orders[0].quoteApproved, false);
});
await run('顾客选择PDF后，识别期间保持未知而非占位一页', async () => {
  const p = page('pages/home/home.js', { chooseMessageFile: opts => opts.success({ tempFiles: [{ name: 'new.pdf', path: '/synthetic/new.pdf', size: 100 }] }) });
  p._uploadAndDetect = () => {}; p.chooseFile(); assert.equal(p.data.files[0].pages, null); assert.equal(p.data.files[0].pricePending, true); assert.equal(p.data.files[0].price, null);
});
for (const failure of ['timeout', 'network', 'encrypted']) await run(`PDF ${failure} 后清除旧占位/旧估价`, async () => {
  const wx = { cloud: { callFunction: async () => { if (failure === 'network') throw new Error('test network'); return { result: { code: 0, pages: null, timedOut: failure === 'timeout' } }; } }, nextTick: fn => fn(), showToast() {} };
  const p = page('pages/home/home.js', wx); p.data.files = [file({ name: 'a.pdf', path: '/synthetic/a.pdf', pages: 1, price: 0.25, pricePending: false })]; p._uploadViaLedger = async () => ({ uploadId: 'u1', fileID: 'cloud://synthetic/a.pdf' });
  await p._uploadAndDetect(p.data.files[0]); assert.equal(p.data.files[0].pages, null); assert.equal(p.data.files[0].pricePending, true); assert.equal(p.data.files[0].price, null); assert.equal(p.data.files[0].uploadId, 'u1');
});
async function submitSynthetic(extra = {}, name = 'test.docx') {
  state.openid = 'customer';
  const slot = await handler('fileLedger').main({ action: 'reserve', fileName: name });
  const up = await sdk.uploadFile({ cloudPath: slot.cloudPath, fileContent: await syntheticContent(name, 3) });
  await handler('fileLedger').main({ action: 'confirm', uploadId: slot.uploadId, fileID: up.fileID });
  return handler('createOrder').main({ files: [{ ...file({ name }), uploadId: slot.uploadId, ...extra }], pickupMode: 'pickup' });
}
for (const extra of [{ copies: 0 }, { copies: -1 }, { copies: '1.5' }, { copies: 1000 }, { pages: 0 }, { pages: -1 }, { pages: '1.2' }, { pages: 10001 }, { printRange: '1,'.repeat(60) }, { printRange: '1-100' }]) {
  await run('新单输入非法即拒绝：' + JSON.stringify(extra), async () => { const r = await submitSynthetic(extra); assert.notEqual(r.code, 0); assert.equal(state.collections.orders.length, 0); });
}
for (const mode of ['pdfError', 'pdfEncrypted']) await run(`服务器 ${mode} 直接拒单并给出转存提示，不产生待核价订单`, async () => {
  state[mode] = true; const r = await submitSynthetic({ pages: 1 }, 'a.pdf'); assert.notEqual(r.code, 0); assert.equal(state.collections.orders.length, 0); assert.ok(/重新上传|处理|失败/.test(r.message));
});
await run('未完成转换的无效 xlsx 文件拒单', async () => {
  const r = await submitSynthetic({ pages: 1 }, 'a.xlsx'); assert.notEqual(r.code, 0); assert.equal(state.collections.orders.length, 0); assert.ok(/处理|无法/.test(r.message));
});
await run('服务器以固化PDF页数校验范围，不能靠空页数逃过越界检查', async () => { const r = await submitSynthetic({ pages: null, printRange: '1-100' }, 'a.pdf'); assert.notEqual(r.code, 0); assert.equal(state.collections.orders.length, 0); });
await run('手机后台核对后发布：版本、人工确认与自动配送费都传达服务端', async () => {
  const o = seed({ pickupMode: 'delivery', files: [file({ pages: 4 })] });
  const wx = { cloud: { callFunction: async opts => ({ result: await handler('updateOrder').main({ ...opts.data, data: { operationId: 'legacy_phone_' + ++operationSeq, expectedRevision: state.collections.orders[0]?.revision || 0, ...opts.data.data } }) }) }, showToast() {}, showLoading() {}, hideLoading() {} };
  const p = page('pages/admin/admin.js', wx); p.loadOrders(); await flush(); assert.equal(p.data.orders[0].quotePreviewTotal, '2.20');
  await p.recalcPrice({ currentTarget: { dataset: { id: 'order1' } } }); assert.equal(o.quoteStatus, 'pending');
  p.onReviewChange({ currentTarget: { dataset: { orderid: 'order1' } }, detail: { value: ['reviewed'] } });
  await p.recalcPrice({ currentTarget: { dataset: { id: 'order1' } } }); assert.equal(o.quoteStatus, 'approved'); assert.equal(o.totalPriceCents, 220); assert.equal(o.quoteVersion, 1);
});
await run('手机编辑页数/规格后必须重新勾选核对', async () => {
  const p = page('pages/admin/admin.js', {}); const o = seed(); p.data.orders = [{ ...o, files: [{ ...o.files[0], editPages: '3', editCopies: '1', editRange: '', editColor: false, editDoubleSided: false }], editDeliveryFeeMode: 'auto', editAdjustment: '0' }]; p.data.reviewFlags.order1 = true;
  p.onQuoteFileInput({ currentTarget: { dataset: { orderid: 'order1', fileid: 'f1', field: 'editPages' } }, detail: { value: '4' } }); assert.equal(p.data.reviewFlags.order1, false);
});
await run('管理页：自动定价单默认收起改价编辑器，展开后轮询刷新不收起', async () => {
  seed(approved({ quoteApprovedBy: 'auto', quoteHistory: [], files: [file({ pages: 3, pricePending: false, priceCents: 75, price: 0.75, detectedPages: null })] }));
  const p = page('pages/admin/admin.js', {}); await p.loadOrders(); await flush();
  assert.equal(p.data.orders[0].autoPriced, true); assert.equal(p.data.orders[0].showQuoteEditor, false);
  p.openQuoteEditor({ currentTarget: { dataset: { id: 'order1' } } });
  assert.equal(p.data.orders[0].showQuoteEditor, true);
  await p.loadOrders(); // 模拟 15 秒轮询刷新：非脏单被远端重建，展开态必须保留
  assert.equal(p.data.orders[0].showQuoteEditor, true);
});
await run('手机收款表单期间报价变化：保留旧版本，不冒认新金额', async () => {
  const Life = require('../cloudfunctions/updateOrder/orderLifecycle');
  const o = Life.decorate(seed(approved({ schemaVersion: 2, receipts: [{ id: 'receipt1', amountCents: 90 }] }))); let sent;
  const p = page('pages/admin/admin.js', { showToast() {}, cloud: { callFunction: async opts => { sent = opts.data; return { result: { code: -1, error: 'STALE_QUOTE', message: 'stale', retryable: false } }; } } });
  p.data.orders = [o]; p.data.isAdmin = true;
  p.openAction({ currentTarget: { dataset: { id: 'order1', action: 'confirmFulfillment' } } });
  p.onActionInput({ currentTarget: { dataset: { field: 'note' } }, detail: { value: '已核实款项' } });
  p.data.orders[0].quoteVersion = 2; await p.submitAction(); assert.equal(sent.data.expectedQuoteVersion, 1); assert.equal(p.data.actionDraft.stale, true);
});
await run('网页改价编辑后撤销核对，才能再次发布', async () => {
  const w = web(); w.context.fixtureOrders = [Life.decorate(seed())]; w.evaluate('orders = fixtureOrders; openPricingModal("order1"); onPricingReviewed(true); onPricingFileInput(0, "pagesByIdx", "4")');
  assert.equal(w.evaluate('pricingDraft.reviewed'), false); assert.equal(w.element('pricingSaveBtn').disabled, true);
});
await run('网页草稿打开后报价版本变化，不能覆盖新报价', async () => {
  const w = web(); w.context.fixtureOrders = [Life.decorate(seed())]; w.evaluate('orders = fixtureOrders; openPricingModal("order1"); orders[0].quoteVersion = 1; onPricingReviewed(true)');
  w.evaluate('markDraftConflict()'); assert.equal(w.element('pricingSaveBtn').disabled, true); assert(w.element('pricingHint').textContent.includes('变化'));
});
await run('老板网页打开文件读取真实SDK的 fileList 字段', async () => {
  state.files.set('cloud://synthetic/file.pdf', 'TEST'); const r = await handler('adminApi').main({ token: await webSession(), action: 'getFileUrl', payload: { fileID: 'cloud://synthetic/file.pdf' } }); assert.equal(r.code, 0); assert(r.url);
});

await run('首页输入字符串份数后点加号应为3，不是21', async () => {
  const p = page('pages/home/home.js', { showToast() {} }); p.data.files = [file({ copies: '2', pricePending: false, price: 0.75 })];
  p.updateFileCopies({ currentTarget: { dataset: { id: 'f1', action: 'plus' } } }); assert.equal(p.data.files[0].copies, 3);
});
await run('首页多文件预估也使用整数分，避免浮点尾数', async () => {
  const p = page('pages/home/home.js', {}); p.data.files = [1, 2, 3].map(id => file({ id: String(id), uploadId: 'trusted-test-'+id, printPdfSha256: 'a'.repeat(64), detectStatus: 'ready', pages: 3, copies: 2, doubleSided: true, pricePending: false, price: 1.3 }));
  p.recalculateTotal(); assert.equal(p.data.totalPrice, 3.6);
});
await run('真实识别的PDF总页数超过上限时拒单，不伪装成未知', async () => { state.pdfPages = 10001; const r = await submitSynthetic({ pages: null }, 'large.pdf'); assert.notEqual(r.code, 0); assert.equal(state.collections.orders.length, 0); });
await run('报价规则真实进入每个独立部署包及网页', async () => { const canonical = fs.readFileSync(path.join(ROOT, 'shared/quote.js'), 'utf8'); for (const name of ['cloudfunctions/createOrder/quote.js', 'cloudfunctions/updateOrder/quote.js', 'cloudfunctions/adminApi/quote.js', 'admin-web/quote.js']) assert.equal(fs.readFileSync(path.join(ROOT, name), 'utf8'), canonical, name); });

// ===== 管理后台密码登录（2026-11-07）：首次设置、登录、token 会话、旧暗号通道、改密码、登出 =====
const authDoc = () => state.collections.settings.find(d => d._id === 'adminAuth');
await run('管理状态接口免鉴权：初始未设密码且旧通道在', async () => {
  const r = await handler('adminApi').main({ action: 'adminAuthStatus' });
  assert.equal(r.code, 0); assert.equal(r.passwordSet, false); assert.equal(r.legacyKeyConfigured, true);
});
await run('首次设置必须凭旧暗号：无暗号或错暗号拒绝且不落库，正确暗号成功', async () => {
  const noKey = await handler('adminApi').main({ action: 'adminSetupPassword', payload: { newPassword: 'shop-owner-pw-1' } });
  assert.notEqual(noKey.code, 0); assert.equal(noKey.token, undefined);
  const badKey = await handler('adminApi').main({ secretKey: 'wrong-key', action: 'adminSetupPassword', payload: { newPassword: 'shop-owner-pw-1' } });
  assert.notEqual(badKey.code, 0); assert.equal(badKey.token, undefined);
  assert.equal(authDoc(), undefined, '被拒绝的设置不得写入密码');
  const ok = await handler('adminApi').main({ secretKey: testSecret, action: 'adminSetupPassword', payload: { newPassword: 'shop-owner-pw-1' } });
  assert.equal(ok.code, 0); assert.match(ok.token, /^[a-f0-9]{64}$/);
});
await run('未配置旧暗号环境变量时首次设置被拒绝', async () => {
  const prior = process.env.ADMIN_SECRET_KEY; delete process.env.ADMIN_SECRET_KEY;
  try {
    const r = await handler('adminApi').main({ action: 'adminSetupPassword', payload: { newPassword: 'shop-owner-pw-1' } });
    assert.notEqual(r.code, 0); assert.equal(authDoc(), undefined);
  } finally { process.env.ADMIN_SECRET_KEY = prior; }
});
await run('并发首次设置只有一个成功，另一个 ALREADY_SET', async () => {
  const [a, b] = await Promise.all([
    handler('adminApi').main({ secretKey: testSecret, action: 'adminSetupPassword', payload: { newPassword: 'first-pass-1' } }),
    handler('adminApi').main({ secretKey: testSecret, action: 'adminSetupPassword', payload: { newPassword: 'second-pass-2' } })
  ]);
  assert.equal([a, b].filter(r => r.code === 0).length, 1, '并发只能成功一个: ' + JSON.stringify([a, b]));
  assert.equal([a, b].filter(r => r.error === 'ALREADY_SET').length, 1);
});
await run('网页首次设置表单携带部署暗号', async () => {
  const w = web();
  let sent = null;
  w.context.fetch = async (url, opts) => { sent = JSON.parse(opts.body); throw new Error('capture-stop'); };
  w.element('loginInput').value = 'shop-owner-pw-1';
  w.element('loginInput2').value = 'shop-owner-pw-1';
  w.element('loginSetupKey').value = testSecret;
  await w.evaluate('doSetupPassword()');
  assert.equal(sent.action, 'adminSetupPassword');
  assert.equal(sent.secretKey, testSecret, '首次设置请求必须携带部署暗号');
});
await run('后台轮询凭 token 会话拉单，不再调用已删除的暗号函数', async () => {
  const w = web();
  w.context.localStorage = { getItem: k => k === 'milo_admin_token' ? 'a'.repeat(64) : null, setItem() {}, removeItem() {} };
  w.context.document.hidden = false;
  w.evaluate('loadOrders = async () => { window.__loaded = (window.__loaded || 0) + 1; }; checkHelper = async () => {};');
  await w.evaluate('pollNewOrders()');
  assert.equal(w.context.window.__loaded, 1, '有 token 时轮询应拉取订单');
});
await run('后台订单卡片彩色页码经转义，杜绝存储型 XSS', async () => {
  const w = web();
  const html = w.evaluate('renderOrderCard({_id:"order123456",status:"pending",files:[{id:"f1",name:"a.pdf",pages:3,colorPages:"<img src=x onerror=alert(1)>",copies:1}]}, 0, false)');
  assert(!html.includes('<img src=x'), 'colorPages 必须转义');
  assert(html.includes('&lt;img'), '应出现转义后的尖括号');
});
await run('首次设置管理密码成功并直接发会话，库里只存哈希', async () => {
  const r = await handler('adminApi').main({ secretKey: testSecret, action: 'adminSetupPassword', payload: { newPassword: 'shop-owner-pw-1' } });
  assert.equal(r.code, 0); assert.match(r.token, /^[a-f0-9]{64}$/);
  const doc = authDoc(); assert(doc.passwordHash && doc.salt); assert.notEqual(doc.passwordHash, 'shop-owner-pw-1');
});
await run('密码太短或已设后再走首次设置均被拒绝', async () => {
  assert.equal((await handler('adminApi').main({ secretKey: testSecret, action: 'adminSetupPassword', payload: { newPassword: 'short' } })).error, 'BAD_PASSWORD');
  await handler('adminApi').main({ secretKey: testSecret, action: 'adminSetupPassword', payload: { newPassword: 'shop-owner-pw-1' } });
  assert.equal((await handler('adminApi').main({ secretKey: testSecret, action: 'adminSetupPassword', payload: { newPassword: 'another-pass-2' } })).error, 'ALREADY_SET');
});
await run('正确密码登录发 token，错误密码拒绝', async () => {
  await handler('adminApi').main({ secretKey: testSecret, action: 'adminSetupPassword', payload: { newPassword: 'shop-owner-pw-1' } });
  const ok = await handler('adminApi').main({ action: 'adminLogin', payload: { password: 'shop-owner-pw-1' } });
  assert.equal(ok.code, 0); assert.match(ok.token, /^[a-f0-9]{64}$/);
  const bad = await handler('adminApi').main({ action: 'adminLogin', payload: { password: 'wrong-password-x' } });
  assert.equal(bad.error, 'FORBIDDEN');
});
await run('token 可执行业务动作且登出后失效', async () => {
  const s = await handler('adminApi').main({ secretKey: testSecret, action: 'adminSetupPassword', payload: { newPassword: 'shop-owner-pw-1' } });
  assert.equal((await handler('adminApi').main({ token: s.token, action: 'queryOrders', payload: { limit: 1 } })).code, 0);
  assert.equal((await handler('adminApi').main({ token: s.token, action: 'adminLogout' })).code, 0);
  const q2 = await handler('adminApi').main({ token: s.token, action: 'queryOrders', payload: { limit: 1 } });
  assert.notEqual(q2.code, 0); assert.equal(q2.authExpired, true);
});
await run('旧暗号只用于初始化与找回，业务动作必须走会话', async () => {
  const s = await handler('adminApi').main({ secretKey: testSecret, action: 'adminSetupPassword', payload: { newPassword: 'shop-owner-pw-1' } });
  const denied = await handler('adminApi').main({ secretKey: testSecret, action: 'queryOrders', payload: { limit: 1 } });
  assert.notEqual(denied.code, 0); assert.match(denied.message, /部署暗号/);
  assert.equal((await handler('adminApi').main({ token: s.token, action: 'queryOrders', payload: { limit: 1 } })).code, 0);
  assert.notEqual((await handler('adminApi').main({ secretKey: 'nope', action: 'queryOrders' })).code, 0);
});
await run('改密码：token 需验旧密码，旧暗号免验；改完旧 token 失效新密码可登', async () => {
  const s = await handler('adminApi').main({ secretKey: testSecret, action: 'adminSetupPassword', payload: { newPassword: 'shop-owner-pw-1' } });
  assert.notEqual((await handler('adminApi').main({ token: s.token, action: 'adminChangePassword', payload: { oldPassword: 'bad-old-pass', newPassword: 'brand-new-pw-2' } })).code, 0);
  const viaLegacy = await handler('adminApi').main({ secretKey: testSecret, action: 'adminChangePassword', payload: { newPassword: 'brand-new-pw-2' } });
  assert.equal(viaLegacy.code, 0); assert.match(viaLegacy.token, /^[a-f0-9]{64}$/);
  assert.notEqual((await handler('adminApi').main({ token: s.token, action: 'queryOrders' })).code, 0);
  assert.equal((await handler('adminApi').main({ action: 'adminLogin', payload: { password: 'brand-new-pw-2' } })).code, 0);
  assert.notEqual((await handler('adminApi').main({ action: 'adminLogin', payload: { password: 'shop-owner-pw-1' } })).code, 0);
});
await run('无任何凭证返回重新登录提示', async () => {
  const r = await handler('adminApi').main({ action: 'queryOrders' });
  assert.notEqual(r.code, 0); assert.equal(r.authExpired, true); assert.match(r.message, /请先登录/);
});
} finally { if (priorKey === undefined) delete process.env.ADMIN_SECRET_KEY; else process.env.ADMIN_SECRET_KEY = priorKey; Module._load = originalLoad; }
console.log(`报价业务回归：${passed} 通过，${failed} 失败`); process.exitCode = failed ? 1 : 0;
})().catch(err => { console.error(err); process.exitCode = 1; });
