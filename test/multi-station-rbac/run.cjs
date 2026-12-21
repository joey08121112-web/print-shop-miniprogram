const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const h = require('../parallel-a/harness.cjs');
const { load, event } = require('../parallel-b/harness.cjs');
const { web } = require('../revamp-c/harness.cjs');
const Stations = require('../../shared/stations.js');
const AutoPrint = require('../../print-helper/auto-print.cjs');

const ROOT = path.resolve(__dirname, '../..');
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const sha256 = v => crypto.createHash('sha256').update(String(v)).digest('hex');

test('1. Cross-layer mirror sync for shared/stations.js and all shared modules', () => {
  const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const stationsSrc = read('shared/stations.js');
  for (const fn of ['adminApi', 'updateOrder', 'createOrder', 'getShopStatus', 'login', 'setAdmin']) {
    assert.equal(read(`cloudfunctions/${fn}/stations.js`), stationsSrc, `${fn}/stations.js out of sync`);
  }
  assert.equal(read('cloudfunctions/createOrder/orderRequest.js'), read('shared/orderRequest.js'));
  assert.equal(read('cloudfunctions/adminApi/orderService.js'), read('shared/orderService.js'));
  assert.equal(read('cloudfunctions/updateOrder/orderService.js'), read('shared/orderService.js'));
  assert.equal(read('cloudfunctions/adminApi/cloudPrinter.js'), read('shared/cloudPrinter.js'));
  assert.equal(read('cloudfunctions/updateOrder/cloudPrinter.js'), read('shared/cloudPrinter.js'));
});

test('2. Station param parser handles QR scene codes, URL-encoded values, and rejects invalid IDs', () => {
  assert.equal(Stations.parseStationParam({ scene: 's=1' }), 's1');
  assert.equal(Stations.parseStationParam({ scene: 's%3D2' }), 's2');
  assert.equal(Stations.parseStationParam({ station: 's1' }), 's1');
  assert.equal(Stations.parseStationParam({ stationId: '2' }), 's2');
  assert.equal(Stations.parseStationParam('st=s2&foo=bar'), 's2');
  assert.equal(Stations.parseStationParam('invalid'), '');
  assert.equal(Stations.parseStationParam({ scene: '../etc' }), '');
});

test('3. Unified entry: server assigns one printer per order by order amount (>= 800 cents to s1, below to s2), ignores legacy station params, and never splits an order', async () => {
  const getShopStatus = h.handler('getShopStatus');
  const createOrder = h.handler('createOrder');
  const adminApi = h.handler('adminApi');
  const tokenHash = sha256('printer-token');
  let n = 0;

  // 下单并核对：订单落库后只有一个 stationId、全部文件都在这一笔里（单笔不拆）。
  // mutate 可改载荷（如份数）造出不同金额；返回 { res, doc } 供断言金额与点位。
  const place = async (openid, extra = {}, mutate = null) => {
    h.state.collections.fileUploads = [];
    h.state.openid = openid;
    const p = h.createPayload();
    p.requestId = 'req_auto_' + (++n);
    Object.assign(p, extra);
    if (mutate) mutate(p);
    h.state.collections.fileUploads[0]._openid = openid;
    const res = await createOrder.main(p);
    let doc = null;
    if (res.code === 0) {
      doc = h.state.collections.orders.find(o => o._id === res.orderId);
      assert.ok(doc, 'order must be persisted');
      assert.equal(doc.files.length, p.files.length, 'one order keeps all of its files');
      assert.equal(doc.stationId, res.stationId);
      assert.ok(['s1', 's2'].includes(doc.stationId), 'every new order belongs to exactly one printer');
    }
    return { res, doc };
  };
  const expectStation = (placed, id) => {
    assert.equal(placed.res.code, 0, placed.res.message);
    assert.equal(placed.doc.stationId, id);
  };
  const bigOrder = p => { p.files[0].copies = 10; }; // 900 分（≥ ¥8.00）
  const exactOrder = p => { p.files[0].color = true; p.files[0].doubleSided = true; p.files[0].copies = 10; }; // 正好 800 分
  const setOnline = (...ids) => {
    const printers = {};
    for (const id of ids) printers[id] = { tokenHash, lastSeenAt: Date.now() };
    h.state.collections.settings = [{ _id: 'shop', open: true }, { _id: 'printer', printers }];
  };
  const addLoad = (id, sheets, count = 1) => {
    for (let i = 0; i < count; i++) {
      h.seed({ _id: `load_${id}_${i}`, stationId: id, status: 'pending', files: [{ id: 'f', name: 'x.pdf', pages: sheets, copies: 1, color: false, doubleSided: false, printRange: '' }] });
    }
  };

  // Public status still lists both stations and never leaks internal notes
  h.reset();
  const st0 = await getShopStatus.main({});
  assert.equal(st0.code, 0);
  assert.equal(st0.open, true);
  assert.equal(st0.stations.length, 2);
  assert.equal('managerNote' in st0.stations[0], false, 'public getShopStatus must not leak managerNote');

  // (a) 两台都离线、无历史：照常接单不拒单，按金额分流（≥ ¥8.00 → 1 号，< ¥8.00 → 2 号）
  h.reset();
  const rAnySmall = await place('cust_a1');
  assert.equal(rAnySmall.doc.totalPriceCents, 90);
  expectStation(rAnySmall, 's2');
  const rAnyBig = await place('cust_a2', {}, bigOrder);
  assert.equal(rAnyBig.doc.totalPriceCents, 900);
  expectStation(rAnyBig, 's1');

  // (b) 两台都营业且都在线：照旧按金额分（≥ ¥8.00 → 1 号，< ¥8.00 → 2 号，含 ¥8.00 本数）
  h.reset();
  setOnline('s1', 's2');
  const bothBig = await place('cust_b1', {}, bigOrder);
  assert.equal(bothBig.doc.totalPriceCents, 900);
  expectStation(bothBig, 's1');
  const bothExact = await place('cust_b2', {}, exactOrder);
  assert.equal(bothExact.doc.totalPriceCents, 800);
  expectStation(bothExact, 's1');
  const bothSmall = await place('cust_b3');
  assert.equal(bothSmall.doc.totalPriceCents, 90);
  expectStation(bothSmall, 's2');

  // (c) 单台离线（含心跳超时 > 90s）→ 新单自动转给另一台营业且在线的点位（1 不在线转 2，2 不在线转 1）
  h.reset();
  setOnline('s2'); // s1 未上线，s2 在线
  const s1OffBig = await place('cust_c1', {}, bigOrder);
  assert.equal(s1OffBig.doc.totalPriceCents, 900);
  expectStation(s1OffBig, 's2');

  h.reset();
  setOnline('s1'); // s2 未上线，s1 在线
  const s2OffSmall = await place('cust_c2');
  assert.equal(s2OffSmall.doc.totalPriceCents, 90);
  expectStation(s2OffSmall, 's1');

  // 心跳超时（120 秒前）等同离线：s2 心跳超时 + s1 在线 → 小额也转 s1；反之 s1 超时 + s2 在线 → 大额转 s2
  h.reset();
  h.state.collections.settings = [
    { _id: 'shop', open: true },
    { _id: 'printer', printers: {
      s1: { tokenHash, lastSeenAt: Date.now() },
      s2: { tokenHash, lastSeenAt: Date.now() - 120 * 1000 }
    } }
  ];
  expectStation(await place('cust_c3'), 's1');

  h.reset();
  h.state.collections.settings = [
    { _id: 'shop', open: true },
    { _id: 'printer', printers: {
      s1: { tokenHash, lastSeenAt: Date.now() - 120 * 1000 },
      s2: { tokenHash, lastSeenAt: Date.now() }
    } }
  ];
  expectStation(await place('cust_c4', {}, bigOrder), 's2');

  // (d) 正好 ¥8.00 在两台离线时也归 1 号（含本数）
  h.reset();
  const exact = await place('cust_d', {}, exactOrder);
  assert.equal(exact.doc.totalPriceCents, 800);
  expectStation(exact, 's1');

  // (e) 待印负荷不再影响派单：两台都在线时，1 号堆了 40 张待印，≥ ¥8.00 的单仍归 1 号
  h.reset();
  setOnline('s1', 's2');
  addLoad('s1', 40, 2);
  expectStation(await place('cust_e', {}, bigOrder), 's1');

  // (f) 旧的 1/2 号专属码参数一律忽略（金额说了算），非法值也不影响下单
  h.reset();
  setOnline('s1', 's2');
  expectStation(await place('cust_f1', { stationId: 's2' }, bigOrder), 's1');
  expectStation(await place('cust_f2', { stationId: 's1' }), 's2');
  assert.equal((await place('cust_f3', { stationId: 'nonsense' })).res.code, 0);
  assert.equal((await place('cust_f4', { stationId: 's=1' })).res.code, 0);

  // (g) 目标点位休息中 → 即使电脑在线也绝不接单，退给另一台；两台都休息 → 拒单
  h.reset();
  setOnline('s1'); // s1 电脑在线但手动设为休息，s2 营业中但离线 → 仍必须给 s2
  const closeS1 = await adminApi.main({ token: await h.adminSession(), action: 'setShopStatus', payload: { stationId: 's1', open: false } });
  assert.equal(closeS1.code, 0);
  const st1 = await getShopStatus.main({});
  assert.equal(st1.open, true, 'shop still open because s2 is open');
  assert.equal(st1.stations.find(s => s.id === 's1').open, false);
  expectStation(await place('cust_g1', {}, bigOrder), 's2');
  expectStation(await place('cust_g2'), 's2');
  const closeS2 = await adminApi.main({ token: await h.adminSession(), action: 'setShopStatus', payload: { stationId: 's2', open: false } });
  assert.equal(closeS2.code, 0);
  const rClosed = await place('cust_g3');
  assert.equal(rClosed.res.code, -1);
  assert.match(rClosed.res.message, /没有可接单的打印点/);

  // (h) 负责人自己下的单：自己那台在线（或两台都离线）时分给自己；自己那台离线而另一台在线时转给在线那台
  h.reset();
  setOnline('s1', 's2');
  h.state.collections.users = [
    { _id: 'u_s1', _openid: 'mgr_s1', nickname: '打印员A', role: 'station_admin', stationId: 's1' },
    { _id: 'u_s2', _openid: 'mgr_s2', nickname: '打印员C', role: 'station_admin', stationId: 's2' }
  ];
  expectStation(await place('mgr_s1'), 's1');
  expectStation(await place('mgr_s2', {}, bigOrder), 's2');

  // 1 号离线、2 号在线：1 号负责人自己下单也转去 2 号
  setOnline('s2');
  expectStation(await place('mgr_s1'), 's2');
  expectStation(await place('mgr_s2'), 's2');

  // 两台都离线：负责人自己下单仍归自己那台
  setOnline();
  expectStation(await place('mgr_s1'), 's1');
  expectStation(await place('mgr_s2'), 's2');

  // (i) 负责人自己那台「休息暂停中」：自己下的单也排到另一台（不管金额与在线状态）
  h.reset();
  setOnline('s1');
  h.state.collections.users = [
    { _id: 'u_s1', _openid: 'mgr_s1', nickname: '打印员A', role: 'station_admin', stationId: 's1' },
    { _id: 'u_s2', _openid: 'mgr_s2', nickname: '打印员C', role: 'station_admin', stationId: 's2' }
  ];
  const closeOwn = await adminApi.main({ token: await h.adminSession(), action: 'setShopStatus', payload: { stationId: 's1', open: false } });
  assert.equal(closeOwn.code, 0);
  expectStation(await place('mgr_s1'), 's2');
  expectStation(await place('mgr_s1', {}, bigOrder), 's2');
  expectStation(await place('mgr_s2'), 's2');
});

test('4. Web multi-account login, concurrent non-kicking sessions, immediate revoke on disable, and whole-shop access for both managers', async () => {
  h.reset();
  const adminApi = h.handler('adminApi');

  // Seed 3 orders: s1, s2, legacy
  h.seed({ _id: 'ord_s1', stationId: 's1', stationName: '1号打印点', paymentMode: 'offline', totalPriceCents: 120, totalPrice: 1.2, files: [{ id: 'f1', name: 'a.pdf', fileID: 'cloud://synthetic-env.bucket/a.pdf', pages: 4, copies: 1, color: false, doubleSided: false, printRange: '' }] });
  h.seed({ _id: 'ord_s2', stationId: 's2', stationName: '2号打印点', paymentMode: 'offline', totalPriceCents: 240, totalPrice: 2.4, files: [{ id: 'f2', name: 'b.pdf', fileID: 'cloud://synthetic-env.bucket/b.pdf', pages: 8, copies: 1, color: false, doubleSided: false, printRange: '' }] });
  h.seed({ _id: 'ord_old', paymentMode: 'offline', totalPriceCents: 300, totalPrice: 3.0, files: [{ id: 'f3', name: 'old.pdf', fileID: 'cloud://synthetic-env.bucket/old.pdf', pages: 10, copies: 1, color: false, doubleSided: false, printRange: '' }] });

  // Super admin sets password
  const setup = await adminApi.main({ secretKey: 'synthetic-test-key', action: 'adminSetupPassword', payload: { newPassword: 'SuperPassword123' } });
  assert.equal(setup.code, 0);
  const superToken = setup.token;
  assert.equal(setup.account.isSuperAdmin, true);

  // Create two station admins
  const u1 = await adminApi.main({ token: superToken, action: 'upsertAdminAccount', payload: { username: 's1mgr', displayName: '打印员A', stationId: 's1', password: 'S1Password123' } });
  assert.equal(u1.code, 0);
  const u2 = await adminApi.main({ token: superToken, action: 'upsertAdminAccount', payload: { username: 's2mgr', displayName: '打印员C', stationId: 's2', password: 'S2Password123' } });
  assert.equal(u2.code, 0);

  // All three log in concurrently — none kicks out another!
  const l1 = await adminApi.main({ action: 'adminLogin', payload: { username: 's1mgr', password: 'S1Password123' } });
  assert.equal(l1.code, 0);
  assert.equal(l1.account.role, 'station_admin');
  assert.equal(l1.account.stationId, 's1');
  const t1 = l1.token;

  const l2 = await adminApi.main({ action: 'adminLogin', payload: { username: 's2mgr', password: 'S2Password123' } });
  assert.equal(l2.code, 0);
  assert.equal(l2.account.stationId, 's2');
  const t2 = l2.token;

  // Verify all 3 sessions active simultaneously
  assert.equal((await adminApi.main({ token: superToken, action: 'adminMe' })).account.isSuperAdmin, true);
  assert.equal((await adminApi.main({ token: t1, action: 'adminMe' })).account.stationId, 's1');
  assert.equal((await adminApi.main({ token: t2, action: 'adminMe' })).account.stationId, 's2');

  // 统一入口后不分点位（店主 2026-12-19 拍板）：两位负责人看到全部订单，也能按点位筛选
  const qS1All = await adminApi.main({ token: t1, action: 'queryOrders', payload: { stationId: 'all' } });
  assert.deepEqual(qS1All.data.map(o => o._id).sort(), ['ord_old', 'ord_s1', 'ord_s2']);
  const qS1FilterS2 = await adminApi.main({ token: t1, action: 'queryOrders', payload: { stationId: 's2' } });
  assert.deepEqual(qS1FilterS2.data.map(o => o._id), ['ord_s2']);
  const qS1DirectS2 = await adminApi.main({ token: t1, action: 'queryOrders', payload: { orderId: 'ord_s2' } });
  assert.equal(qS1DirectS2.code, 0);
  assert.equal(qS1DirectS2.data[0]._id, 'ord_s2');

  const qS2 = await adminApi.main({ token: t2, action: 'queryOrders', payload: {} });
  assert.deepEqual(qS2.data.map(o => o._id).sort(), ['ord_old', 'ord_s1', 'ord_s2']);

  // Super admin sees all 3, and can filter legacy / s1 / s2 cleanly
  const qSuperAll = await adminApi.main({ token: superToken, action: 'queryOrders', payload: {} });
  assert.equal(qSuperAll.data.length, 3);
  const qSuperLegacy = await adminApi.main({ token: superToken, action: 'queryOrders', payload: { stationId: 'legacy' } });
  assert.deepEqual(qSuperLegacy.data.map(o => o._id), ['ord_old']);

  // 统计同样不分点位：两位负责人看到的都是全店总营业额与各机明细（报表不做 50/50 分账卡片）
  const stSuper = await adminApi.main({ token: superToken, action: 'queryStatistics', payload: { allowCache: true } });
  const stS1 = await adminApi.main({ token: t1, action: 'queryStatistics', payload: { allowCache: true } });
  const stS2 = await adminApi.main({ token: t2, action: 'queryStatistics', payload: { allowCache: true } });
  for (const st of [stSuper, stS1, stS2]) {
    assert.equal(st.ledger.allTime.totalCents, 660);
    assert.equal(st.stationBreakdown.periods.all.groups.find(g => g.id === 's1').totalCents, 120);
    assert.equal(st.stationBreakdown.periods.all.groups.find(g => g.id === 's2').totalCents, 240);
    assert.equal(st.stationBreakdown.periods.all.groups.find(g => g.id === 'legacy').totalCents, 300);
    assert.equal(st.revenueSplit, undefined, 'no per-person split block is exposed');
  }

  // 跨点位操作现在允许：s1 负责人可以取消 2 号的订单、给历史老单确认收款、下载任意订单文件
  const crossCancel = await adminApi.main({ token: t1, action: 'updateOrder', payload: { orderId: 'ord_s2', op: 'cancelOrder', operationId: 'op_cross_cancel_1', expectedRevision: 0, expectedQuoteVersion: 1, note: 'cross-station cancel is allowed now' } });
  assert.equal(crossCancel.code, 0);
  assert.equal(crossCancel.order.status, 'cancelled');

  const crossBatchPay = await adminApi.main({ token: t1, action: 'batchMarkPaid', payload: { orderIds: ['ord_old'] } });
  assert.equal(crossBatchPay.succeeded.length, 1, 'legacy order can be confirmed by a station manager');
  assert.equal(crossBatchPay.failed.length, 0);

  const crossFileOtherOrder = await adminApi.main({ token: t1, action: 'getFileUrl', payload: { fileID: 'cloud://synthetic-env.bucket/a.pdf', orderId: 'ord_s1' } });
  assert.equal(crossFileOtherOrder.code, 0);
  const crossFileWrongOrder = await adminApi.main({ token: t1, action: 'getFileUrl', payload: { fileID: 'cloud://synthetic-env.bucket/b.pdf', orderId: 'ord_s1' } });
  assert.equal(crossFileWrongOrder.code, -1, 'file must belong to the named order');
  const crossFileNoOrder = await adminApi.main({ token: t1, action: 'getFileUrl', payload: { fileID: 'cloud://synthetic-env.bucket/b.pdf' } });
  assert.equal(crossFileNoOrder.code, -1, 'station managers still cannot probe arbitrary fileIDs');

  // Super-admin-only actions denied for station_admin
  for (const act of ['setStationsConfig', 'listAdminAccounts', 'upsertAdminAccount', 'listWechatUsers', 'setWechatAdmin', 'setupPrinter', 'reassignStation', 'generateStationQr', 'generateShopQr']) {
    const denied = await adminApi.main({ token: t1, action: act, payload: {} });
    assert.equal(denied.code, -1, `${act} must be forbidden for station_admin`);
    assert.equal(denied.error, 'FORBIDDEN');
  }

  // Station admin toggling shop status ONLY toggles own station (not global shop or s2!)
  const s1Close = await adminApi.main({ token: t1, action: 'setShopStatus', payload: { open: false } });
  assert.equal(s1Close.code, 0);
  assert.equal(s1Close.stationId, 's1');
  const s2Shop = await adminApi.main({ token: t2, action: 'getShopStatus' });
  assert.equal(s2Shop.open, true);
  assert.equal(s2Shop.globalOpen, true);

  // Disabling s1mgr immediately revokes t1 without affecting t2 or superToken
  const dis = await adminApi.main({ token: superToken, action: 'toggleAdminAccount', payload: { username: 's1mgr', disabled: true } });
  assert.equal(dis.code, 0);
  assert.equal((await adminApi.main({ token: t1, action: 'queryOrders', payload: {} })).code, -1);
  assert.equal((await adminApi.main({ token: t2, action: 'queryOrders', payload: {} })).code, 0);
  assert.equal((await adminApi.main({ token: superToken, action: 'queryOrders', payload: {} })).code, 0);
});

test('5. Dual Windows print PCs strictly claim only their own station jobs, reject duplicate fingerprints, and route alerts only to super + station owner', async () => {
  h.reset();
  const adminApi = h.handler('adminApi');
  const updateOrder = h.handler('updateOrder');

  // Seed WeChat users: boss (super), wx_s1 (station s1), wx_s2 (station s2)
  h.state.collections.users = [
    { _id: 'u_boss', _openid: 'boss', nickname: '店主', role: 'admin' },
    { _id: 'u_s1', _openid: 'wx_s1', nickname: '打印员A', role: 'station_admin', stationId: 's1' },
    { _id: 'u_s2', _openid: 'wx_s2', nickname: '打印员C', role: 'station_admin', stationId: 's2' }
  ];

  // Verify mini-program RBAC in updateOrder too
  h.seed({ _id: 'ord_s1', stationId: 's1', stationName: '1号打印点', paymentMode: 'offline', files: [{ id: 'f1', name: 'a.pdf', fileID: 'cloud://synthetic-env.bucket/a.pdf', pages: 2, copies: 1, color: false, doubleSided: false, printRange: '' }] });
  h.seed({ _id: 'ord_s2', stationId: 's2', stationName: '2号打印点', paymentMode: 'offline', files: [{ id: 'f2', name: 'b.pdf', fileID: 'cloud://synthetic-env.bucket/b.pdf', pages: 2, copies: 1, color: false, doubleSided: false, printRange: '' }] });

  h.state.openid = 'wx_s1';
  const miniS1List = await updateOrder.main({ action: 'queryAllOrders', data: { filter: 'all', stationId: 'all' } });
  assert.deepEqual(miniS1List.data.map(o => o._id).sort(), ['ord_s1', 'ord_s2'], 'mini-program station admin sees every order');
  // 跨点位派打印也允许，但任务仍归属订单自己的点位（只有 2 号电脑能领）
  const miniS1Cross = await updateOrder.main({ action: 'queuePrint', orderId: 'ord_s2', data: { expectedRevision: 0, expectedQuoteVersion: 1 } });
  assert.equal(miniS1Cross.code, 0);
  assert.equal(miniS1Cross.printJob.stationId, 's2');
  const miniCrossFile = await updateOrder.main({ action: 'getOrderFileUrl', orderId: 'ord_s2', data: { fileID: 'cloud://synthetic-env.bucket/b.pdf' } });
  assert.equal(miniCrossFile.code, 0, 'station admin can open another station order file');
  const miniCrossDetail = await updateOrder.main({ action: 'getOrder', orderId: 'ord_s2' });
  assert.equal(miniCrossDetail.code, 0);
  h.state.openid = 'stranger';
  const strangerRead = await updateOrder.main({ action: 'getOrder', orderId: 'ord_s2' });
  assert.equal(strangerRead.code, -1, 'non-admins still cannot read other people orders');
  assert.equal(strangerRead.error, 'NOT_FOUND');
  h.state.openid = 'boss';

  // Bind two separate print PCs
  const tok1 = 'A'.repeat(48);
  const tok2 = 'B'.repeat(48);
  assert.equal((await adminApi.main({ token: await h.adminSession(), action: 'setupPrinter', payload: { stationId: 's1', tokenHash: sha256(tok1) } })).code, 0);
  // Duplicate fingerprint on s2 must be rejected!
  const dup = await adminApi.main({ token: await h.adminSession(), action: 'setupPrinter', payload: { stationId: 's2', tokenHash: sha256(tok1) } });
  assert.equal(dup.code, -1);
  assert.equal((await adminApi.main({ token: await h.adminSession(), action: 'setupPrinter', payload: { stationId: 's2', tokenHash: sha256(tok2) } })).code, 0);

  // Queue s1 (and prioritize it); ord_s2 was already queued above by the s1 mini-program admin
  assert.equal((await adminApi.main({ token: await h.adminSession(), action: 'queuePrint', payload: { orderId: 'ord_s1', expectedRevision: 0, expectedQuoteVersion: 1 } })).code, 0);
  assert.equal((await adminApi.main({ token: await h.adminSession(), action: 'prioritizePrint', payload: { orderId: 'ord_s1', prioritize: true } })).code, 0);

  // Print PC 2 polls — MUST claim ord_s2 and NEVER touch prioritized ord_s1!
  const claim2 = await adminApi.main({ action: 'printerClaim', printerToken: tok2, payload: { printerName: 'Brother DCP-T725DW', platform: 'win32' } });
  assert.equal(claim2.code, 0);
  assert.equal(claim2.job.orderId, 'ord_s2');
  assert.equal(claim2.job.stationId, 's2');
  assert.equal(claim2.job.stationName, '2号打印点');

  // Print PC 2 polls again — queue for s2 is now empty, still MUST NOT touch ord_s1!
  const claim2Again = await adminApi.main({ action: 'printerClaim', printerToken: tok2, payload: { printerName: 'Brother DCP-T725DW', platform: 'win32' } });
  assert.equal(claim2Again.code, 0);
  assert.equal(claim2Again.job, null);

  // Print PC 1 polls — claims ord_s1!
  const claim1 = await adminApi.main({ action: 'printerClaim', printerToken: tok1, payload: { printerName: 'HP Smart Tank', platform: 'win32' } });
  assert.equal(claim1.code, 0);
  assert.equal(claim1.job.orderId, 'ord_s1');
  assert.equal(claim1.job.stationName, '1号打印点');

  // Print PC 2 cannot spoof progress for ord_s1
  const spoofProg = await adminApi.main({ action: 'printerProgress', printerToken: tok2, payload: { orderId: 'ord_s1', jobId: claim1.job.id, progress: { phase: 'printing' } } });
  assert.equal(spoofProg.code, -1);
  assert.equal(spoofProg.error, 'FORBIDDEN');

  // Print PC 1 reports paper jam — ONLY boss (super) + wx_s1 notified; wx_s2 NOT notified!
  h.state.notifications = [];
  const jam = await adminApi.main({
    action: 'printerProgress',
    printerToken: tok1,
    payload: { orderId: 'ord_s1', jobId: claim1.job.id, alert: { code: 'paperjam', label: '卡纸', message: '打印机卡纸', fileIndex: 0 } }
  });
  assert.equal(jam.code, 0);
  const recipients = h.state.notifications.map(n => n.touser).sort();
  assert.deepEqual(recipients, ['boss', 'wx_s1'], 'alert must go ONLY to super admin and s1 admin, never s2');

  // Super admin reassigns a fresh pending order from s1 to s2 -> blocked while ord_s2 is still in-flight, claimed right after ord_s2 finishes!
  h.seed({ _id: 'ord_move', stationId: 's1', stationName: '1号打印点', paymentMode: 'offline', files: [{ id: 'f9', name: 'm.pdf', fileID: 'cloud://synthetic-env.bucket/a.pdf', pages: 1, copies: 1, color: false, doubleSided: false, printRange: '' }] });
  assert.equal((await adminApi.main({ token: await h.adminSession(), action: 'queuePrint', payload: { orderId: 'ord_move', expectedRevision: 0, expectedQuoteVersion: 1 } })).code, 0);
  const moved = await adminApi.main({ token: await h.adminSession(), action: 'reassignStation', payload: { orderId: 'ord_move', targetStationId: 's2' } });
  assert.equal(moved.code, 0);
  assert.equal(moved.order.stationId, 's2');
  const blockedWhileBusy = await adminApi.main({ action: 'printerClaim', printerToken: tok2, payload: { printerName: 'Brother DCP-T725DW', platform: 'win32' } });
  assert.equal(blockedWhileBusy.code, 0);
  assert.equal(blockedWhileBusy.job, null, 's2 must NOT claim a second order while ord_s2 is still sent/in-flight');
  const finishS2 = await adminApi.main({ action: 'printerResult', printerToken: tok2, payload: { orderId: 'ord_s2', jobId: claim2.job.id, ok: true, message: 'done', printerName: 'Brother DCP-T725DW' } });
  assert.equal(finishS2.code, 0);
  const claimMoved = await adminApi.main({ action: 'printerClaim', printerToken: tok2, payload: { printerName: 'Brother DCP-T725DW', platform: 'win32' } });
  assert.equal(claimMoved.job.orderId, 'ord_move');

  // Cover sheet model carries stationName cleanly
  const model = AutoPrint.buildCoverModel(claimMoved.job);
  assert.equal(model.stationName, '2号打印点');
});

test('6. Mini-program home: unified entry — old station QR scene no longer picks a printer, one open station keeps the shop open', async () => {
  const storage = {};
  const makeWx = (stations, globalOpen = true) => ({
    getStorageSync: k => storage[k],
    setStorageSync: (k, v) => { storage[k] = v; },
    removeStorageSync: k => { delete storage[k]; },
    showToast: () => {},
    showModal: () => {},
    cloud: {
      callFunction: async () => ({
        result: {
          code: 0,
          open: globalOpen && stations.some(s => s.open !== false),
          globalOpen,
          stations
        }
      })
    }
  });
  const openStations = [
    { id: 's1', code: '1', name: '1号打印点', location: '东区', open: true },
    { id: 's2', code: '2', name: '2号打印点', location: '西区', open: true }
  ];

  // Scenario A: old station-2 QR code (scene='s=2') no longer changes what is sent to the server
  const loadedA = load('pages/home/home.js', makeWx(openStations));
  loadedA.app.globalData = { backend: 'cloud', openid: 'stu1', userInfo: { nickname: '小明', phone: '13800138000' }, isAdmin: false, ready: true, launchStationId: '' };
  const pageA = loadedA.instance;
  pageA.onLoad({ scene: encodeURIComponent('s=2') });
  await pageA.checkShopStatus({ force: true });
  assert.equal(pageA.data.stations.length, 2);
  assert.equal(pageA.data.showStationSheet, false, 'customers never pick a printer by hand');
  assert.equal(pageA.data.shopClosed, false);
  const flowSrc = fs.readFileSync(path.join(ROOT, 'components/milo-print-flow/model.js'), 'utf8');
  assert.equal(/stationId:\s*this\.data\.selectedStationId/.test(flowSrc), false, 'order body must not carry a client-chosen station');

  // Scenario B: one station resting, the other open → customers can still order
  const loadedB = load('pages/home/home.js', makeWx([
    { ...openStations[0], open: false },
    openStations[1]
  ]));
  loadedB.app.globalData = { backend: 'cloud', openid: 'stu2', userInfo: { nickname: '小红', phone: '13800138001' }, isAdmin: false, ready: true, launchStationId: '' };
  const pageB = loadedB.instance;
  pageB.onLoad({});
  await pageB.checkShopStatus({ force: true });
  assert.equal(pageB.data.shopClosed, false, 'one resting printer must not close the whole shop');

  // Scenario C: every station resting → closed; whole shop closed → closed
  const loadedC = load('pages/home/home.js', makeWx(openStations.map(s => ({ ...s, open: false }))));
  loadedC.app.globalData = { backend: 'cloud', openid: 'stu3', userInfo: { nickname: '小刚', phone: '13800138002' }, isAdmin: false, ready: true, launchStationId: '' };
  const pageC = loadedC.instance;
  pageC.onLoad({});
  await pageC.checkShopStatus({ force: true });
  assert.equal(pageC.data.shopClosed, true);

  const loadedD = load('pages/home/home.js', makeWx(openStations, false));
  loadedD.app.globalData = { backend: 'cloud', openid: 'stu4', userInfo: { nickname: '小亮', phone: '13800138003' }, isAdmin: false, ready: true, launchStationId: '' };
  const pageD = loadedD.instance;
  pageD.onLoad({});
  await pageD.checkShopStatus({ force: true });
  assert.equal(pageD.data.shopClosed, true);
});

test('7. Mini-program admin RBAC & admin-web role chrome + admin.example.com auto-endpoint', async () => {
  // Mini-program admin: station_admin sees only their station toggle & cannot switch station filter
  const adminCalls = [];
  const wxStation = {
    getStorageSync: () => null,
    setStorageSync: () => {},
    removeStorageSync: () => {},
    showToast: () => {},
    showModal: () => {},
    showActionSheet: () => {},
    getSetting: () => {},
    cloud: {
      callFunction: async ({ name, data }) => {
        adminCalls.push({ name, data });
        if (name === 'updateOrder' && data.action === 'getAdminContext') {
          return {
            result: {
              code: 0,
              role: 'station_admin',
              isSuperAdmin: false,
              stationId: 's1',
              globalOpen: true,
              stations: [
                { id: 's1', code: '1', name: '1号打印点', open: true },
                { id: 's2', code: '2', name: '2号打印点', open: true }
              ]
            }
          };
        }
        if (name === 'updateOrder' && data.action === 'setStationStatus') {
          return { result: { code: 0, open: data.data.open, message: '已切换' } };
        }
        return { result: { code: 0, orders: [], counts: {}, totalCount: 0 } };
      }
    }
  };
  const loadedAdmin = load('pages/admin/admin.js', wxStation);
  loadedAdmin.app.globalData = { openid: 'wx_adm_1', isAdmin: true, isSuperAdmin: false, adminRole: 'station_admin', stationId: 's1' };
  const admPage = loadedAdmin.instance;
  await admPage.loadAdminContext();
  assert.equal(admPage.data.isSuperAdmin, false);
  assert.equal(admPage.data.adminStationId, 's1');
  assert.match(admPage.data.adminRoleLabel, /1号打印点/);
  admPage.selectAdminStationFilter(event({ id: 's2' }));
  assert.equal(admPage.data.adminStationFilter, 'all', 'station admin must not change station filter');
  admPage.toggleAdminStationOpen();
  await new Promise(r => setTimeout(r, 10));
  const toggleCall = adminCalls.find(c => c.data && c.data.action === 'setStationStatus');
  assert.ok(toggleCall, 'toggleAdminStationOpen should call setStationStatus');
  assert.equal(toggleCall.data.data.target, 's1', 'station admin toggle must scope to own station s1');

  // admin-web VM check: defaultCloudEndpoint + doLogout clears cross-account state
  const w = web();
  w.ctx.window.location = { hostname: 'admin.example.com', protocol: 'https:' };
  w.ctx.location = w.ctx.window.location;
  const detected = w.ev('defaultCloudEndpoint()');
  assert.equal(detected, 'https://cloud1-xxxxxx.service.tcloudbase.com/admin');

  w.ctx.localStorage.removeItem = () => {};
  w.el('loginMode').dataset = {};
  w.ev(`statusFilter = 'stations'; selectedOrderId = 'ord_s2'; orders = [{ _id: 'ord_s2' }];`);
  w.el('orderGrid').innerHTML = '<div>secret s2 order</div>';
  w.el('mgmtView').innerHTML = '<div>stations admin view</div>';
  w.el('drawerTitle').textContent = '#ORD_S2 · 李同学';
  w.ev('doLogout()');
  assert.equal(w.ev('statusFilter'), 'all', 'doLogout must reset statusFilter to all');
  assert.equal(w.ev('selectedOrderId'), null, 'doLogout must clear selectedOrderId');
  assert.equal(w.el('orderGrid').innerHTML, '', 'doLogout must clear order drawer DOM');
  assert.equal(w.el('mgmtView').innerHTML, '', 'doLogout must clear management view DOM');
  assert.equal(w.el('drawerTitle').textContent, '订单详情', 'doLogout must reset drawer title');

  const adminHtml = fs.readFileSync(path.join(ROOT, 'admin-web/index.html'), 'utf8');
  assert.match(adminHtml, /admin\.example\.com/);

  // Regression: saveStationsSettings must read stOpen_* BEFORE any DOM re-render, and stationFormDirty blocks polling wipe
  w.ev(`
    currentAccount = { username: 'admin', displayName: '超级管理员', role: 'super_admin', isSuperAdmin: true, stationId: null };
    statusFilter = 'stations';
    stationsConfig = [
      { id: 's1', code: '1', name: '1号打印点', location: '', managerNote: '', managerName: '', managerWechat: '', hours: '', open: false, enabled: true },
      { id: 's2', code: '2', name: '2号打印点', location: '', managerNote: '', managerName: '', managerWechat: '', hours: '', open: true, enabled: true }
    ];
    stationFormDirty = true;
  `);
  assert.equal(w.ev('isPollingBlockedByEdit()'), true, 'unsaved station form changes must block background polling re-render');
  w.el('stOpen_s1').checked = true;
  w.el('stOpen_s2').checked = true;
  w.el('stName_s1').value = '1号打印点';
  w.el('stName_s2').value = '2号打印点';
  let capturedStations = null;
  w.ctx.callAdminApi = async (action, payload) => {
    if (action === 'setStationsConfig') {
      capturedStations = payload.stations;
      return { code: 0, stations: payload.stations, message: '打印点设置已保存' };
    }
    return { code: 0 };
  };
  await w.ev('saveStationsSettings()');
  assert.ok(Array.isArray(capturedStations), 'setStationsConfig should have been called');
  assert.equal(capturedStations.find(s => s.id === 's1').open, true, 's1.open=true must be preserved and saved, not wiped by re-render');
  assert.equal(w.ev('stationFormDirty'), false, 'stationFormDirty resets after successful save');
  assert.match(adminHtml, /id="loginUsername"/);
  assert.match(adminHtml, /id="nav-stations"/);
  assert.match(adminHtml, /id="stationFilterBar"/);
});

test('8. Manager contact enrichment (temporary avatar links), order attachment, two equal manager cards with printer first, and no print-point jargon on customer pages', async () => {
  h.reset();
  h.state.collections.settings = [
    { _id: 'shop', open: true },
    { _id: 'printer', printers: { s1: { tokenHash: sha256('s1-printer'), lastSeenAt: Date.now() } } },
    {
      _id: 'stations',
      items: [
        { id: 's1', code: '1', name: '1号打印点', location: '3号楼412室', managerNote: '内部备注秘密', managerName: '', managerAvatar: '', managerWechat: 'staffa_wx', hours: '08:30–22:30', open: true, enabled: true },
        { id: 's2', code: '2', name: '2号打印点', location: '7号楼208室', managerNote: '内部备注2', managerName: '打印员C', managerAvatar: 'https://example.com/staffc.png', managerWechat: 'staffc_wx', hours: '09:00–22:00', open: true, enabled: true }
      ]
    }
  ];
  h.state.collections.users = [
    { _id: 'u_s1', _openid: 'wx_s1_secret', nickname: '打印员A', avatarFileID: 'cloud://env.bucket/staffa.png', phone: '13900001111', role: 'station_admin', stationId: 's1' }
  ];

  const getShopStatus = h.handler('getShopStatus');
  const createOrder = h.handler('createOrder');
  const updateOrder = h.handler('updateOrder');

  const gs = await getShopStatus.main({});
  assert.equal(gs.code, 0);
  const s1Pub = gs.stations.find(s => s.id === 's1');
  const s2Pub = gs.stations.find(s => s.id === 's2');
  assert.equal(s1Pub.managerName, '打印员A', 'managerName should auto-fill from bound station_admin nickname');
  assert.equal(s1Pub.managerAvatar, 'cloud://env.bucket/staffa.png', 'managerAvatar should auto-fill from bound station_admin avatarFileID');
  assert.equal(s1Pub.managerWechat, 'staffa_wx');
  assert.equal(s1Pub.location, '3号楼412室');
  assert.equal(s1Pub.hours, '08:30–22:30');
  assert.equal('managerNote' in s1Pub, false, 'managerNote must never leak publicly');
  assert.equal('phone' in s1Pub, false);
  assert.equal(s2Pub.managerName, '打印员C');

  h.state.openid = 'cust_mgr_1';
  const p1 = h.createPayload();
  p1.requestId = 'req_mgr_contact_01';
  p1.files[0].copies = 10; // 900 分（≥ ¥8.00）→ 按金额归 1 号，下面「1 号负责人」的断言才成立
  p1.stationId = 's2'; // 旧码参数：已忽略；金额说了算，仍分给 s1
  h.state.collections.fileUploads[0]._openid = 'cust_mgr_1';
  const r1 = await createOrder.main(p1);
  assert.equal(r1.code, 0);
  assert.equal(r1.stationId, 's1');
  assert.equal(r1.stationContact.managerName, '打印员A');
  assert.match(r1.stationContact.managerAvatar, /^https:\/\/bucket\.synthetic\.invalid\/.*staffa\.png$/, 'cloud:// avatar must be swapped for a temporary https link');
  assert.equal(r1.stationContact.managerWechat, 'staffa_wx');
  assert.equal(r1.stationContact.location, '3号楼412室');
  assert.deepEqual(r1.stationContacts.map(c => c.stationId), ['s1', 's2'], 'both managers are returned');
  assert.equal(r1.stationContacts[1].managerAvatar, 'https://example.com/staffc.png', 'an avatar that is already https stays as is');

  const own = await updateOrder.main({ action: 'queryOwnOrders', data: { limit: 10 } });
  assert.equal(own.code, 0);
  assert.equal(own.data[0].stationContact.managerName, '打印员A');
  assert.deepEqual(own.data[0].stationContacts.map(c => c.managerName), ['打印员A', '打印员C']);
  const detail = await updateOrder.main({ action: 'getOrder', orderId: r1.orderId });
  assert.equal(detail.code, 0);
  assert.equal(detail.order.stationContact.managerWechat, 'staffa_wx');
  assert.equal(detail.order.stationContacts.length, 2);

  // Verify customer home applyRequestResult shows submitSuccessInfo modal listing both managers, printer marked
  const navCalls = [];
  const loadedHome = load('pages/home/home.js', {
    navigateTo: (o) => navCalls.push(o.url),
    showToast: () => {},
  });
  loadedHome.instance.saveDraft = () => {};
  loadedHome.instance._saveCustomerPrefs = () => {};
  loadedHome.instance._requestKey = () => 'req_key';
  loadedHome.instance.applyRequestResult({
    code: 0, state: 'succeeded', orderId: 'order_mgr_999',
    stationId: 's1', stationContact: r1.stationContact, stationContacts: r1.stationContacts
  });
  assert.equal(navCalls.length, 0, 'should show submit-success modal first instead of jumping away');
  const popup = loadedHome.instance.data.submitSuccessInfo;
  assert.equal(popup.contacts.length, 2);
  assert.equal(popup.printerName, '打印员A');
  assert.equal(popup.contacts[0].managerName, '打印员A', 'fixed equal order keeps s1 first');
  assert.equal(popup.contacts[0].tone, 'is-s1');
  assert.equal(popup.contacts[0].isPrinter, true);
  assert.equal(popup.contacts[0].meta, '3号楼412室 · 08:30–22:30');
  assert.equal(popup.contacts[0].avatarFailed, false);
  assert.equal(popup.contacts[1].managerName, '打印员C');
  assert.equal(popup.contacts[1].isPrinter, false);
  // 头像加载失败（临时链接过期等）后，这一位退回显示名字首字
  loadedHome.instance.onManagerAvatarError({ currentTarget: { dataset: { src: popup.contacts[0].managerAvatar } } });
  assert.equal(loadedHome.instance.data.submitSuccessInfo.contacts[0].avatarFailed, true);
  assert.equal(loadedHome.instance.data.submitSuccessInfo.contacts[1].avatarFailed, false);
  loadedHome.instance.viewSubmittedOrder();
  assert.deepEqual(navCalls, ['/pages/order-detail/order-detail?id=order_mgr_999']);
  assert.equal(loadedHome.instance.data.submitSuccessInfo, null);

  // s2 打印时两人都显示，且打印员C排在打印员A前面
  loadedHome.instance.applyRequestResult({
    code: 0, state: 'succeeded', orderId: 'order_mgr_998',
    stationId: 's2', stationContact: r1.stationContacts[1], stationContacts: r1.stationContacts
  });
  const popupS2 = loadedHome.instance.data.submitSuccessInfo;
  assert.equal(popupS2.printerName, '打印员C');
  assert.deepEqual(popupS2.contacts.map(c => c.managerName), ['打印员C', '打印员A'], 's2 printer comes first while showing both');
  assert.deepEqual(popupS2.contacts.map(c => c.isPrinter), [true, false]);
  loadedHome.instance.closeSubmitSuccess();

  // Verify orders & order-detail Scheme 3: shared top banner + bottom contact sheet + pickup code copy
  const copied = [];
  const loadedOrders = load('pages/orders/orders.js', {
    setClipboardData: ({ data, success }) => { copied.push(data); if (success) success(); },
    showToast: () => {}
  });
  const fmtS1 = loadedOrders.instance.formatOrder({
    _id: 'ord_s1_111111', status: 'ready', pickupMode: 'pickup',
    stationId: 's1', stationContacts: r1.stationContacts,
    files: [{ id: 'f1', name: 'demo.pdf', pages: 4, printPages: 4, copies: 1, doubleSided: true }]
  });
  assert.deepEqual(fmtS1.managerContacts.map(c => c.managerName), ['打印员A', '打印员C'], 's1 puts 打印员A first');
  assert.equal(fmtS1.staffNames, '打印员A、打印员C');
  assert.equal(fmtS1.staffSlashNames, '打印员A / 打印员C');
  const fmtS2 = loadedOrders.instance.formatOrder({
    _id: 'ord_s2_2F31EB', status: 'ready', pickupMode: 'pickup',
    stationId: 's2', stationContacts: r1.stationContacts,
    files: [{ id: 'f1', name: 'demo.pdf', pages: 4, printPages: 4, copies: 1, doubleSided: true }]
  });
  assert.deepEqual(fmtS2.managerContacts.map(c => c.managerName), ['打印员C', '打印员A'], 's2 puts 打印员C first');
  assert.equal(fmtS2.managerContact.managerName, '打印员C');
  assert.equal(fmtS2.staffNames, '打印员C、打印员A');
  assert.equal(fmtS2.staffSlashNames, '打印员C / 打印员A');
  loadedOrders.instance.openStaffSheet();
  assert.equal(loadedOrders.instance.data.showStaffSheet, true);
  loadedOrders.instance.closeStaffSheet();
  assert.equal(loadedOrders.instance.data.showStaffSheet, false);
  loadedOrders.instance.copyPickupCode({ currentTarget: { dataset: { code: '2F31EB' } } });
  assert.deepEqual(copied, ['2F31EB']);

  // Verify customer WXML (Scheme 3): shared list banner + detail drawer trigger, zero priority labels, no stationName jargon
  const detailWxml = fs.readFileSync(path.join(ROOT, 'pages/order-detail/order-detail.wxml'), 'utf8');
  const ordersWxml = fs.readFileSync(path.join(ROOT, 'pages/orders/orders.wxml'), 'utf8');
  const homeWxml = fs.readFileSync(path.join(ROOT, 'pages/home/home.wxml'), 'utf8');
  const tplWxml = fs.readFileSync(path.join(ROOT, 'components/milo-order-flow/templates.wxml'), 'utf8');
  assert.ok(detailWxml.includes('取件请联系') && detailWxml.includes('order.staffSlashNames') && detailWxml.includes('staff-contact-sheet') && detailWxml.includes('order.managerContacts') && detailWxml.includes('openStaffSheet'));
  assert.equal(detailWxml.includes('order.stationName'), false, 'customer order-detail must not display stationName jargon');
  assert.ok(ordersWxml.includes('shopStaffContacts') && ordersWxml.includes('staff-contact-sheet') && ordersWxml.includes('openStaffSheet'));
  assert.equal(ordersWxml.includes('也可以找'), false, 'orders list must not render awkward 也可以找 strip');
  assert.equal(ordersWxml.includes('item.stationName'), false);
  assert.ok(homeWxml.includes('submitSuccessInfo.contacts') && homeWxml.includes('mgr-mini-list'));
  assert.ok(tplWxml.includes('本单出纸') && tplWxml.includes('staff-contact-sheet') && tplWxml.includes('onManagerAvatarError'));
  assert.equal(tplWxml.includes('也可联系'), false, 'equal contact rows must not label anyone 也可联系');
  assert.equal(tplWxml.includes('微信号'), false, 'customer copy must say 联系号, never 微信号');

  // 换临时链接失败时保留原值，客户端再退回显示首字
  const dbStub = { command: { in: v => ({ op: 'in', v }) }, collection: () => ({ where: () => ({ limit: () => ({ async get() { return { data: [{ _openid: 'x', role: 'station_admin', stationId: 's1', nickname: '打印员A', avatarFileID: 'cloud://env.bucket/staffa.png' }] }; } }) }) }) };
  const kept = await Stations.enrichStationsWithManagers(dbStub, null, { async getTempFileURL() { throw new Error('boom'); } });
  assert.equal(kept.find(s => s.id === 's1').managerAvatar, 'cloud://env.bucket/staffa.png');
});

test('9. Load balancer unit rules: online window matches cloudPrinter, scoring order, random tie-break, resting/disabled excluded', async () => {
  const CloudPrinter = require('../../shared/cloudPrinter.js');
  const Service = require('../../cloudfunctions/adminApi/orderService.js');
  assert.equal(Stations.PRINTER_ONLINE_WINDOW_MS, CloudPrinter.ONLINE_WINDOW_MS, 'online window must stay in sync with the print helper');

  const files = [{ printPages: 5, copies: 2, doubleSided: true }, { pages: 3, copies: 1, doubleSided: false }, { pages: 0, copies: 1 }];
  assert.equal(Stations.sheetsOfFiles(files), 9);
  assert.equal(Stations.sheetsOfFiles(files), Service.sheetsOfOrder({ files }), 'sheet counting must match the admin report');
  assert.equal(Stations.sheetsOfFiles([null, undefined]), 0);

  const pick = (online, load, rng, stations) => {
    const r = Stations.chooseStationForOrder(stations || null, online, load, rng);
    return r ? r.station.id : null;
  };
  const load = (s1, s2) => ({
    s1: { openSheets: 0, openOrders: 0, totalOrders: 0, ...s1 },
    s2: { openSheets: 0, openOrders: 0, totalOrders: 0, ...s2 }
  });
  const seq = (...vals) => { let i = 0; return () => vals[i++]; };

  assert.equal(pick({ s2: { online: true } }, load({ openSheets: 0 }, { openSheets: 99 }), () => 0), 's2', 'online printer wins over an idle offline one');
  assert.equal(pick({}, load({ openSheets: 30, openOrders: 1 }, { openSheets: 10, openOrders: 1 }), () => 0), 's2', 'fewer pending sheets first');
  assert.equal(pick({}, load({ openSheets: 10, openOrders: 1 }, { openSheets: 10, openOrders: 3 }), () => 0), 's1', 'fewer pending orders next');
  assert.equal(pick({}, load({ totalOrders: 9 }, { totalOrders: 4 }), () => 0), 's2', 'fewer cumulative orders next');
  assert.equal(pick({}, load({}, {}), seq(0.9, 0.1)), 's2', 'exact tie is broken randomly');
  assert.equal(pick({}, load({}, {}), seq(0.1, 0.9)), 's1', 'exact tie is broken randomly');
  assert.equal(pick({}, load({}, {}), () => 0, [{ id: 's1', open: false }, { id: 's2', open: true }]), 's2', 'resting station takes no orders');
  assert.equal(pick({}, load({}, {}), () => 0, [{ id: 's1', enabled: false }, { id: 's2', enabled: true }]), 's2', 'disabled station takes no orders');
  assert.equal(pick({}, load({}, {}), () => 0, [{ id: 's1', open: false }, { id: 's2', open: false }]), null, 'all resting → no station');

  // Printer heartbeat: only a configured station seen inside the window counts as online
  const now = Date.now();
  const printerDb = {
    collection: () => ({
      doc: () => ({
        async get() {
          return { data: { printers: {
            s1: { tokenHash: sha256('a'), lastSeenAt: now },
            s2: { tokenHash: sha256('b'), lastSeenAt: now - 120000 },
            s3: { tokenHash: 'not-a-hash', lastSeenAt: now }
          } } };
        }
      })
    })
  };
  const online = await Stations.readPrinterOnlineMap(printerDb, now);
  assert.equal(online.s1.online, true);
  assert.equal(online.s2.online, false, 'heartbeat older than the window = offline');
  assert.equal('s3' in online, false, 'unconfigured printer is ignored');

  // Load: only pending/processing orders occupy a printer; ready (waiting pickup) and unassigned orders do not
  const orders = [
    { _id: '1', stationId: 's1', status: 'pending', files: [{ pages: 4, copies: 1 }] },
    { _id: '2', stationId: 's1', status: 'processing', files: [{ pages: 6, copies: 1 }] },
    { _id: '3', stationId: 's2', status: 'ready', files: [{ pages: 100, copies: 1 }] },
    { _id: '4', status: 'pending', files: [{ pages: 9, copies: 1 }] }
  ];
  const loadDb = {
    command: { in: v => ({ op: 'in', v }) },
    collection: () => ({
      where(q) {
        const rows = orders.filter(o => Object.entries(q).every(([k, v]) => (v && v.op === 'in' ? v.v.includes(o[k]) : o[k] === v)));
        const api = { limit() { return api; }, async get() { return { data: rows }; }, async count() { return { total: rows.length }; } };
        return api;
      }
    })
  };
  const l = await Stations.readStationLoad(loadDb, ['s1', 's2']);
  assert.deepEqual(l.s1, { openOrders: 2, openSheets: 10, totalOrders: 2 });
  assert.deepEqual(l.s2, { openOrders: 0, openSheets: 0, totalOrders: 1 });
});

test('10. Amount split unit rules: >= 800 cents to s1, below to s2, offline/resting target falls back, both offline still splits, no station rejects', () => {
  assert.equal(Stations.AMOUNT_SPLIT_CENTS, 800);
  const pick = (cents, stations, onlineMap) => {
    const s = Stations.chooseStationByAmount(stations || null, cents, onlineMap);
    return s ? s.id : null;
  };
  assert.equal(pick(800), 's1', 'exactly 8.00 goes to station 1');
  assert.equal(pick(801), 's1');
  assert.equal(pick(100000), 's1');
  assert.equal(pick(799), 's2');
  assert.equal(pick(0), 's2', 'zero-yuan orders go to station 2');
  assert.equal(pick(900, [{ id: 's1', open: false }, { id: 's2', open: true }]), 's2', 'resting target falls back to the other station');
  assert.equal(pick(100, [{ id: 's1', open: true }, { id: 's2', enabled: false }]), 's1', 'disabled target falls back to the other station');
  assert.equal(pick(900, [{ id: 's1', open: false }, { id: 's2', open: false }]), null, 'all resting → no station');
  assert.equal(pick(900, [{ id: 's1', open: false }, { id: 's2', open: false }, { id: 's3', open: true }]), null, 'only s1/s2 take amount-routed orders');

  // Online-aware fallback rules (2026-12-21):
  const bothOn = { s1: { online: true }, s2: { online: true } };
  const s1Only = { s1: { online: true }, s2: { online: false } };
  const s2Only = { s1: { online: false }, s2: { online: true } };
  const bothOff = { s1: { online: false }, s2: { online: false } };
  assert.equal(pick(800, null, bothOn), 's1', 'both online: >= 8.00 → s1');
  assert.equal(pick(799, null, bothOn), 's2', 'both online: < 8.00 → s2');
  assert.equal(pick(240, null, s1Only), 's1', 's2 offline + s1 online: < 8.00 falls back to s1');
  assert.equal(pick(960, null, s1Only), 's1', 's2 offline + s1 online: >= 8.00 stays on s1');
  assert.equal(pick(960, null, s2Only), 's2', 's1 offline + s2 online: >= 8.00 falls back to s2');
  assert.equal(pick(240, null, s2Only), 's2', 's1 offline + s2 online: < 8.00 stays on s2');
  assert.equal(pick(800, null, bothOff), 's1', 'both offline: still splits >= 8.00 → s1 without rejecting');
  assert.equal(pick(799, null, bothOff), 's2', 'both offline: still splits < 8.00 → s2 without rejecting');
  assert.equal(pick(100, null, { s1: { online: true } }), 's1', 's2 unconfigured/missing + s1 online → s1');
  assert.equal(pick(900, [{ id: 's1', open: false }, { id: 's2', open: true }], s1Only), 's2', 'resting s1 never takes orders even when PC is online');
  assert.equal(pick(900, [{ id: 's1', open: false }, { id: 's2', open: false }, { id: 's3', open: true }], { s3: { online: true } }), null, 'online s3 still excluded from amount split');

  // 下单必须在正式报价之后、写订单之前定好点位（否则打印任务没有归属点位，哪台打印电脑都领不到）
  const src = fs.readFileSync(path.join(ROOT, 'cloudfunctions/createOrder/index.js'), 'utf8');
  const at = needle => {
    const i = src.indexOf(needle);
    assert.ok(i > 0, `${needle} must exist in createOrder`);
    return i;
  };
  assert.ok(at('Quote.autoApprove') < at('chooseStationByAmount'), 'station must be chosen after the authoritative quote');
  assert.ok(at('chooseStationByAmount') < at('orderWriteStarted = true'), 'station must be chosen before the order is written');
  assert.equal(src.includes('pickStationForOrder'), false, 'createOrder must not fall back to the load balancer');
});

test('11. Anti-interleave double lock: cloud single-order-in-flight lock (incl. concurrent claim race & stale recovery) + local single-instance process lock', async () => {
  h.reset();
  const adminApi = h.handler('adminApi');
  const superToken = await h.adminSession();
  const tok1 = 'S1LockToken_' + 'a'.repeat(40);
  const tok2 = 'S2LockToken_' + 'b'.repeat(40);
  assert.equal((await adminApi.main({ token: superToken, action: 'setupPrinter', payload: { stationId: 's1', tokenHash: sha256(tok1) } })).code, 0);
  assert.equal((await adminApi.main({ token: superToken, action: 'setupPrinter', payload: { stationId: 's2', tokenHash: sha256(tok2) } })).code, 0);

  const mkOrder = (id, stationId, updatedAt) => h.seed({
    _id: id,
    stationId,
    stationName: stationId === 's1' ? '1号打印点' : '2号打印点',
    paymentMode: 'offline',
    updatedAt,
    files: [{ id: 'f1', name: id + '.pdf', fileID: `cloud://synthetic-env.bucket/${id}.pdf`, pages: 2, copies: 1, color: false, doubleSided: true, printRange: '' }]
  });
  const t0 = Date.now() - 60000;
  mkOrder('ord_s2_a', 's2', new Date(t0));
  mkOrder('ord_s2_b', 's2', new Date(t0 + 1000));
  mkOrder('ord_s2_c', 's2', new Date(t0 + 2000));
  mkOrder('ord_s1_a', 's1', new Date(t0 + 3000));

  for (const id of ['ord_s2_a', 'ord_s2_b', 'ord_s2_c', 'ord_s1_a']) {
    const q = await adminApi.main({ token: superToken, action: 'queuePrint', payload: { orderId: id, expectedRevision: 0, expectedQuoteVersion: 1 } });
    assert.equal(q.code, 0, q.message);
  }

  // Two simultaneous printerClaim calls on s2 must NEVER both get a job!
  const [r1, r2] = await Promise.all([
    adminApi.main({ action: 'printerClaim', printerToken: tok2, payload: { printerName: 'HP Smart Tank 710-720 series', platform: 'win32' } }),
    adminApi.main({ action: 'printerClaim', printerToken: tok2, payload: { printerName: 'HP Smart Tank 710-720 series', platform: 'win32' } })
  ]);
  const claimedJobs = [r1, r2].filter(r => r && r.code === 0 && r.job).map(r => r.job);
  assert.equal(claimedJobs.length, 1, 'at most ONE concurrent claim on s2 may succeed');
  const firstJob = claimedJobs[0];

  // Meanwhile s1 is completely independent and claims its own order without being blocked by s2!
  const s1Claim = await adminApi.main({ action: 'printerClaim', printerToken: tok1, payload: { printerName: 'HP Smart Tank 710-720 series', platform: 'win32' } });
  assert.equal(s1Claim.code, 0);
  assert.equal(s1Claim.job && s1Claim.job.orderId, 'ord_s1_a');

  // Subsequent poll on s2 while firstJob is still sent stays blocked
  const s2StillBusy = await adminApi.main({ action: 'printerClaim', printerToken: tok2, payload: { printerName: 'HP Smart Tank 710-720 series', platform: 'win32' } });
  assert.equal(s2StillBusy.job, null);

  // Finishing firstJob (ok: false or ok: true) immediately unlocks s2 for the second order
  const done1 = await adminApi.main({ action: 'printerResult', printerToken: tok2, payload: { orderId: firstJob.orderId, jobId: firstJob.id, ok: true, message: 'done', printerName: 'HP Smart Tank 710-720 series' } });
  assert.equal(done1.code, 0);
  const secondClaim = await adminApi.main({ action: 'printerClaim', printerToken: tok2, payload: { printerName: 'HP Smart Tank 710-720 series', platform: 'win32' } });
  assert.ok(secondClaim.job && secondClaim.job.orderId !== firstJob.orderId, 'second s2 order claimed after first finishes');

  // If secondClaim becomes stale (>10 min silent, e.g. PC crashed), s2 must NOT deadlock and can claim third order
  const secondDoc = h.state.collections.orders.find(o => o._id === secondClaim.job.orderId);
  const staleIso = new Date(Date.now() - 11 * 60 * 1000).toISOString();
  secondDoc.printJob.sentAt = staleIso;
  secondDoc.printJob.progress.updatedAt = staleIso;
  const thirdClaim = await adminApi.main({ action: 'printerClaim', printerToken: tok2, payload: { printerName: 'HP Smart Tank 710-720 series', platform: 'win32' } });
  assert.ok(thirdClaim.job && thirdClaim.job.orderId !== secondClaim.job.orderId && thirdClaim.job.orderId !== firstJob.orderId, 'stale sent job (>10m) must not permanently deadlock station');

  // Cancelling thirdClaim immediately unlocks s2 as well
  h.state.openid = 'boss';
  const thirdDoc = h.state.collections.orders.find(o => o._id === thirdClaim.job.orderId);
  const cancelRes = await h.handler('updateOrder').main({ action: 'cancelOrder', orderId: thirdClaim.job.orderId, data: { operationId: 'op_cancel_lock_test', expectedRevision: thirdDoc.revision, expectedQuoteVersion: 1 } });
  assert.equal(cancelRes.code, 0, cancelRes.message);
  mkOrder('ord_s2_d', 's2', new Date(t0 + 4000));
  assert.equal((await adminApi.main({ token: superToken, action: 'queuePrint', payload: { orderId: 'ord_s2_d', expectedRevision: 0, expectedQuoteVersion: 1 } })).code, 0);
  const fourthClaim = await adminApi.main({ action: 'printerClaim', printerToken: tok2, payload: { printerName: 'HP Smart Tank 710-720 series', platform: 'win32' } });
  assert.equal(fourthClaim.job && fourthClaim.job.orderId, 'ord_s2_d', 'cancelled in-flight job must immediately release station lock');

  // Local single-instance lock in print-helper/auto-print.cjs
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-lock-test-'));
  try {
    const lockFile = path.join(tmpDir, 'config.json.lock');
    const l1 = AutoPrint.acquireInstanceLock(lockFile);
    assert.equal(l1.ok, true);
    const l2 = AutoPrint.acquireInstanceLock(lockFile);
    assert.equal(l2.ok, false, 'second acquisition while first is alive must fail');
    assert.equal(l2.pid, process.pid);

    // Real child process launch against locked config must exit with code 2 and never start polling
    const cfgFile = path.join(tmpDir, 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({
      mode: 'cloud',
      server: 'https://cloud1-xxxxxx.service.tcloudbase.com/admin',
      token: 'A'.repeat(48),
      printer: 'HP Smart Tank 710-720 series'
    }), 'utf8');
    const child = spawnSync(process.execPath, [path.join(ROOT, 'print-helper/auto-print.cjs')], {
      env: { ...process.env, MILO_PRINT_CONFIG: cfgFile },
      encoding: 'utf8',
      timeout: 5000
    });
    assert.equal(child.status, 2, `duplicate child must exit with code 2, got ${child.status}: ${child.stdout} ${child.stderr}`);
    assert.match(child.stdout, /已有自动打印助手正在运行/);

    l1.release();
    const l3 = AutoPrint.acquireInstanceLock(lockFile);
    assert.equal(l3.ok, true, 'after release, lock can be acquired cleanly');
    l3.release();

    // Dead PID stale lock auto-recovers
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 99999999, startedAt: Date.now() }) + '\n', 'utf8');
    const lDead = AutoPrint.acquireInstanceLock(lockFile, { pidAlive: () => false });
    assert.equal(lDead.ok, true, 'stale lock with dead PID must auto-recover');
    lDead.release();

    // Pre-boot stale lock auto-recovers even if PID happens to be alive after reboot
    const fakeNow = 2_000_000_000_000;
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 4321, startedAt: fakeNow - 3600_000 }) + '\n', 'utf8');
    const lBoot = AutoPrint.acquireInstanceLock(lockFile, {
      now: () => fakeNow,
      uptimeSec: () => 60, // booted 1 min ago, lock is 1 hour old
      pidAlive: () => true
    });
    assert.equal(lBoot.ok, true, 'stale lock older than system boot time must auto-recover');
    lBoot.release();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

(async () => {
  let passed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log('PASS', name);
      passed++;
    } catch (err) {
      console.error('FAIL', name, err);
      process.exitCode = 1;
    }
  }
  console.log(`${passed}/${tests.length} multi-station RBAC tests passed`);
})();
