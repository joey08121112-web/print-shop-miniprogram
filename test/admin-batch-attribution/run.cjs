const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const h = require('../parallel-a/harness.cjs');

const ROOT = path.resolve(__dirname, '../..');
const adminApi = () => h.handler('adminApi');
const callAdmin = async (action, payload = {}) => adminApi().main({ token: await h.adminSession(), action, payload });

function bjKey(offsetDays = 0) {
  return new Date(Date.now() + 8 * 3600000 - offsetDays * 86400000).toISOString().slice(0, 10);
}
function bjDate(offsetDays = 0, hour = 10) {
  return new Date(`${bjKey(offsetDays)}T${String(hour).padStart(2, '0')}:00:00+08:00`);
}

function loadAdminWebVm(opts = {}) {
  const elements = new Map();
  const mkEl = id => {
    const classes = new Set();
    return {
      id, value: '', textContent: '', innerHTML: '', disabled: false, checked: false,
      dataset: {}, options: [], style: {},
      classList: {
        add: c => classes.add(c),
        remove: c => classes.delete(c),
        toggle: (c, f) => f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (f ? classes.add(c) : classes.delete(c)),
        contains: c => classes.has(c)
      },
      appendChild() {}, remove() {}, focus() {}, select() {}, setAttribute() {},
      querySelector: () => null, querySelectorAll: () => [],
      getBoundingClientRect: () => ({ left: 100, right: 200, top: 100, bottom: 130, width: 100, height: 30 })
    };
  };
  const el = id => { if (!elements.has(id)) elements.set(id, mkEl(id)); return elements.get(id); };
  const ss = new Map();
  const ls = new Map();
  const fetchCalls = [];
  const ctx = vm.createContext({
    console, Date, URL, AbortController, structuredClone,
    crypto: require('node:crypto').webcrypto,
    window: { scrollTo() {}, location: { hostname: 'cloud1-xxxxxx-1250000000.tcloudbaseapp.com' } },
    document: { getElementById: el, addEventListener() {}, querySelectorAll: () => [], createElement: () => mkEl('tmp'), hidden: false },
    sessionStorage: { getItem: k => ss.get(k) || null, setItem: (k, v) => ss.set(k, v), removeItem: k => ss.delete(k) },
    localStorage: { getItem: k => ls.get(k) || null, setItem: (k, v) => ls.set(k, v), removeItem: k => ls.delete(k) },
    fetch: async (...args) => { fetchCalls.push(args); if (opts.fetchImpl) return opts.fetchImpl(...args); throw new Error('unexpected fetch'); },
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    confirm: () => true
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'admin-web/quote.js'), 'utf8'), ctx);
  for (const [, code] of fs.readFileSync(path.join(ROOT, 'admin-web/index.html'), 'utf8').matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
    if (code.trim()) vm.runInContext(code, ctx);
  }
  return { ev: s => vm.runInContext(s, ctx), el, ctx, fetchCalls };
}

function seedSampleWorld() {
  h.reset();
  // 今天：打印员A 2 单（1未收300 + 1已收200），staffb 1 单（未收400），staffbalt 1 单（已收500），打印员C 1 单（未收350），其他人员（小明）1 单（未收150）
  // 另有异常单：取消待审 1 单（打印员A 600）、已取消 1 单（打印员C 999）、零元 1 单（小明 0）、资金异常待核对报告 1 单（小明 220）
  h.seed({ _id: 'ord_yl_u1', _openid: 'op_yl', paymentMode: 'offline', paymentStatus: 'unpaid', totalPriceCents: 300, totalPrice: 3, createdAt: bjDate(0, 9), customer: { nickname: '打印员A' }, files: [{ id: 'f1', name: '高数.pdf', pages: 10, copies: 1, doubleSided: true }] });
  h.seed({ _id: 'ord_yl_p1', _openid: 'op_yl', paymentMode: 'offline', paymentStatus: 'confirmed', totalPriceCents: 200, totalPrice: 2, status: 'delivered', createdAt: bjDate(0, 10), deliveredAt: bjDate(0, 11), customer: { nickname: '打印员A' }, receipts: [{ id: 'rc_yl_p1', amountCents: 200, quoteVersion: 1, receiptKey: 'rk_yl_p1', receivedAt: bjDate(0, 10).toISOString(), revoked: false }] });
  h.seed({ _id: 'ord_staffb_1', _openid: 'op_staffb', paymentMode: 'offline', paymentStatus: 'unpaid', totalPriceCents: 400, totalPrice: 4, createdAt: bjDate(0, 11), customer: { nickname: 'StaffB' }, files: [{ id: 'f1', name: '英语.pdf', pages: 8, copies: 1, doubleSided: false }] });
  h.seed({ _id: 'ord_staffbalt_1', _openid: 'op_milo', paymentMode: 'offline', paymentStatus: 'confirmed', totalPriceCents: 500, totalPrice: 5, createdAt: bjDate(0, 12), customer: { nickname: 'StaffBAlt' }, receipts: [{ id: 'rc_milo_1', amountCents: 500, quoteVersion: 1, receiptKey: 'rk_milo_1', receivedAt: bjDate(0, 12).toISOString(), revoked: false }] });
  h.seed({ _id: 'ord_pj_1', _openid: 'op_pj', paymentMode: 'offline', paymentStatus: 'unpaid', totalPriceCents: 350, totalPrice: 3.5, createdAt: bjDate(0, 13), customer: { nickname: '打印员C' } });
  h.seed({ _id: 'ord_stu_1', _openid: 'op_stu', paymentStatus: 'unpaid', totalPriceCents: 150, totalPrice: 1.5, createdAt: bjDate(0, 14), customer: { nickname: '小明' } });

  // 异常单 & 取消单（不计入可一键收款）
  h.seed({ _id: 'ord_yl_canc', _openid: 'op_yl', paymentMode: 'offline', paymentStatus: 'unpaid', totalPriceCents: 600, totalPrice: 6, createdAt: bjDate(0, 15), customer: { nickname: '打印员A' }, cancellation: { id: 'c1', status: 'pending', reason: '重复提交', requestedAt: bjDate(0, 15) }, cancellationNeedsAttention: true });
  h.seed({ _id: 'ord_pj_dead', _openid: 'op_pj', status: 'cancelled', paymentStatus: 'unpaid', totalPriceCents: 999, totalPrice: 9.99, createdAt: bjDate(0, 15), customer: { nickname: '打印员C' } });
  h.seed({ _id: 'ord_stu_rep', _openid: 'op_stu', paymentStatus: 'unpaid', totalPriceCents: 220, totalPrice: 2.2, createdAt: bjDate(0, 16), customer: { nickname: '小明' }, transferReports: [{ id: 'tr1', amountCents: 220, quoteVersion: 1, status: 'pending', reportedAt: bjDate(0, 16) }] });

  // 3 天前（近 7 天内，不含在今天）：打印员B 1 单已收 1000
  h.seed({ _id: 'ord_w_ai', _openid: 'op_staffb2', paymentMode: 'offline', paymentStatus: 'confirmed', totalPriceCents: 1000, totalPrice: 10, createdAt: bjDate(3, 10), customer: { nickname: '打印员B' }, receipts: [{ id: 'rc_w_ai', amountCents: 1000, quoteVersion: 1, receiptKey: 'rk_w_ai', receivedAt: bjDate(3, 10).toISOString(), revoked: false }] });
  // 15 天前（近 30 天内，不含在近 7 天）：打印员C 1 单已收 2000，外加一个叫「爱喝打印员C的同学」不能误归打印员C！
  h.seed({ _id: 'ord_m_pj', _openid: 'op_pj', paymentMode: 'offline', paymentStatus: 'confirmed', totalPriceCents: 2000, totalPrice: 20, createdAt: bjDate(15, 10), customer: { nickname: '打印员C' }, receipts: [{ id: 'rc_m_pj', amountCents: 2000, quoteVersion: 1, receiptKey: 'rk_m_pj', receivedAt: bjDate(15, 10).toISOString(), revoked: false }] });
  h.seed({ _id: 'ord_m_other', _openid: 'op_stu2', paymentMode: 'offline', paymentStatus: 'confirmed', totalPriceCents: 800, totalPrice: 8, createdAt: bjDate(15, 11), customer: { nickname: '爱喝打印员C的同学' }, receipts: [{ id: 'rc_m_o', amountCents: 800, quoteVersion: 1, receiptKey: 'rk_m_o', receivedAt: bjDate(15, 11).toISOString(), revoked: false }] });
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('1. orderService.js mirrors match shared source byte-for-byte & CSS hygiene', () => {
  const src = fs.readFileSync(path.join(ROOT, 'shared/orderService.js'), 'utf8');
  assert.equal(fs.readFileSync(path.join(ROOT, 'cloudfunctions/adminApi/orderService.js'), 'utf8'), src);
  assert.equal(fs.readFileSync(path.join(ROOT, 'cloudfunctions/updateOrder/orderService.js'), 'utf8'), src);
  const css = fs.readFileSync(path.join(ROOT, 'admin-web/workbench.css'), 'utf8');
  assert.equal(/backdrop-filter/.test(css), false, 'workbench.css must not use backdrop-filter');
  assert.equal(/transition:\s*all\b/.test(css), false, 'workbench.css must not use transition: all');
});

test('2. 4-bucket attribution statistics across day/week/month with staffb+staffbalt merge & strict nickname match', async () => {
  seedSampleWorld();
  const res = await callAdmin('queryStatistics');
  assert.equal(res.code, 0);
  const attr = res.attribution;
  assert.ok(attr && attr.periods);

  const byKey = (p) => Object.fromEntries(attr.periods[p].groups.map(g => [g.key, g]));
  const day = byKey('day');
  // 今天打印员A：300 + 200 + 600(取消待审仍未取消) = 1100，已收 200，未收 900
  assert.equal(day.staffa.totalCents, 1100);
  assert.equal(day.staffa.paidCents, 200);
  assert.equal(day.staffa.unpaidCents, 900);
  // 今天 staffb · staffbalt：StaffB(400) + StaffBAlt(500) = 900，已收 500，未收 400
  assert.equal(day.staffb.totalCents, 900);
  assert.equal(day.staffb.paidCents, 500);
  assert.equal(day.staffb.unpaidCents, 400);
  assert.equal(day.staffb.sub.staffb.totalCents, 400);
  assert.equal(day.staffb.sub.staffbalt.totalCents, 500);
  // 今天打印员C：350（取消单 999 不计入）
  assert.equal(day.staffc.totalCents, 350);
  // 今天其他人员：小明 150 + 220 = 370
  assert.equal(day.other.totalCents, 370);
  // 今天全店总打印金额 = 1100 + 900 + 350 + 370 = 2720
  assert.equal(attr.periods.day.total.totalCents, 2720);

  // 近 7 天：staffb 增加 3 天前「打印员B」1000 -> 1900（全在 staffb 子桶 1400，staffbalt 500）
  const week = byKey('week');
  assert.equal(week.staffb.totalCents, 1900);
  assert.equal(week.staffb.sub.staffb.totalCents, 1400);
  assert.equal(week.staffb.sub.staffbalt.totalCents, 500);

  // 近 30 天：打印员C 350 + 2000 = 2350，「爱喝打印员C的同学」800 必须归入其他人员（370 + 800 = 1170）
  const month = byKey('month');
  assert.equal(month.staffc.totalCents, 2350);
  assert.equal(month.other.totalCents, 1170);

  // knownNicknames 不暴露任何 _openid
  assert.equal(JSON.stringify(attr.knownNicknames).includes('op_yl'), false);
});

test('3. queryOrders filters by personGroup accurately & rejects invalid group', async () => {
  seedSampleWorld();
  const r = await callAdmin('queryOrders', { personGroup: 'staffb', page: 1, limit: 50 });
  assert.equal(r.code, 0);
  assert.equal(r.total, 3); // StaffB, StaffBAlt, 打印员B
  assert.equal(r.summary.totalCents, 1900);

  const bad = await callAdmin('queryOrders', { personGroup: 'hacker' });
  assert.equal(bad.code, -1);
  assert.equal(bad.error, 'INVALID_ARGUMENT');
});

test('4. setAttributionConfig saves custom aliases/openids, invalidates stats cache & re-buckets orders', async () => {
  seedSampleWorld();
  // 先缓存旧统计
  const cached1 = await callAdmin('queryStatistics', { allowCache: true });
  assert.equal(cached1.attribution.periods.month.groups.find(g => g.key === 'other').totalCents, 1170);

  // 把 op_stu2（爱喝打印员C的同学）改绑到 打印员C 组（模拟管理员小号）
  const save = await callAdmin('setAttributionConfig', {
    groups: [
      { key: 'staffa', aliases: ['打印员A'], openids: [] },
      { key: 'staffb', aliases: ['打印员B', 'StaffB', 'StaffBAlt'], openids: [] },
      { key: 'staffc', aliases: ['打印员C'], openids: ['op_stu2'] }
    ]
  });
  assert.equal(save.code, 0);

  // 即使带 allowCache: true 也必须立刻拿到最新结果
  const cached2 = await callAdmin('queryStatistics', { allowCache: true });
  assert.equal(cached2.attribution.periods.month.groups.find(g => g.key === 'staffc').totalCents, 3150);
  assert.equal(cached2.attribution.periods.month.groups.find(g => g.key === 'other').totalCents, 370);

  const cfg = await callAdmin('getAttributionConfig');
  assert.deepEqual(cfg.groups.find(g => g.key === 'staffc').openids, ['op_stu2']);
});

test('5. queryBatchEligible, batchMarkPaid (skips anomalies + idempotent) & batchRevokePaid', async () => {
  seedSampleWorld();
  const today = bjKey(0);
  const elig = await callAdmin('queryBatchEligible', { date: today });
  assert.equal(elig.code, 0);
  // 正常未收 4 单：ord_yl_u1(300), ord_staffb_1(400), ord_pj_1(350), ord_stu_1(150)
  assert.deepEqual(elig.eligible.map(x => x.orderId).sort(), ['ord_pj_1', 'ord_staffb_1', 'ord_stu_1', 'ord_yl_u1']);
  assert.equal(elig.totalEligibleCents, 1200);
  // 异常跳过 2 单：ord_yl_canc(取消待审), ord_stu_rep(待核对转账报告)
  assert.deepEqual(elig.skipped.map(x => x.orderId).sort(), ['ord_stu_rep', 'ord_yl_canc']);

  // 即使客户端强行把异常单、已收单、取消单都传给 batchMarkPaid，服务端也必须安全跳过
  const batchId = 'bat_test_001';
  const payRes = await callAdmin('batchMarkPaid', {
    batchId,
    orderIds: ['ord_yl_u1', 'ord_staffb_1', 'ord_stu_1', 'ord_yl_canc', 'ord_stu_rep', 'ord_yl_p1', 'ord_pj_dead']
  });
  assert.equal(payRes.code, 0);
  assert.equal(payRes.succeeded.length, 3);
  assert.equal(payRes.totalCents, 850);
  assert.equal(payRes.skipped.length, 4);
  assert.equal(payRes.failed.length, 0);

  // 同 batchId 重复提交不能重复记账
  const replay = await callAdmin('batchMarkPaid', { batchId, orderIds: ['ord_yl_u1', 'ord_staffb_1'] });
  assert.equal(replay.code, 0);
  assert.equal(replay.succeeded.length, 0);
  assert.equal(replay.skipped.length, 2);

  // 8 秒整批撤回
  const revokeRes = await callAdmin('batchRevokePaid', {
    items: payRes.succeeded.map(x => ({ orderId: x.orderId, receiptId: x.receiptId }))
  });
  assert.equal(revokeRes.code, 0);
  assert.equal(revokeRes.revoked.length, 3);
  assert.equal(revokeRes.failed.length, 0);

  // 撤回后 3 单全部恢复为未收款
  const eligAfter = await callAdmin('queryBatchEligible', { date: today });
  assert.equal(eligAfter.eligible.length, 4);
});

test('6. admin-web VM: 4-bucket render, period switch, person filter, optimistic quickMarkPaid + rollback, Plan A batch modal + undo, and no helper ping without token', async () => {
  seedSampleWorld();
  const w = loadAdminWebVm();
  let failNextId = null;
  let holdResolvers = {};
  w.ctx.callAdminApi = async (action, payload = {}) => {
    if (action === 'updateOrder' && payload.orderId && holdResolvers[payload.orderId]) {
      await holdResolvers[payload.orderId].promise;
    }
    if (action === 'updateOrder' && payload.orderId === failNextId) {
      failNextId = null;
      throw new Error('模拟网络中断');
    }
    const r = await callAdmin(action, payload);
    if (!r || r.code !== 0) throw new Error((r && r.message) || 'failed');
    return r;
  };

  // 无 helperToken 时 checkHelper 不发起 fetch
  await w.ev('checkHelper()');
  assert.equal(w.fetchCalls.length, 0, 'checkHelper must skip fetch when helperToken is empty');

  // 首次加载，检查顶部总打印金额与 4 个板块
  await w.ev('loadOrders()');
  const stripDay = w.el('ordersKpiStrip').innerHTML;
  assert.match(stripDay, /全店总打印金额（今天）/);
  assert.match(stripDay, /¥27\.20/);
  assert.match(stripDay, /打印员A/);
  assert.match(stripDay, /打印员B · 小号B/);
  assert.match(stripDay, /打印员B ¥4\.00 \+ 小号B ¥5\.00/);
  assert.match(stripDay, /打印员C/);
  assert.match(stripDay, /其他人员/);

  // 0ms 切近 30 天
  w.ev("setAttrPeriod('month')");
  const stripMonth = w.el('ordersKpiStrip').innerHTML;
  assert.match(stripMonth, /全店总打印金额（近 30 天）/);
  assert.match(stripMonth, /¥23\.50/); // 打印员C近 30 天
  assert.match(stripMonth, /¥11\.70/); // 其他人员近 30 天

  // 乐观更新 + 不锁其他行 + 失败回滚
  w.ev("setAttrPeriod('day')");
  let r1, r2;
  holdResolvers.ord_yl_u1 = { promise: new Promise(r => { r1 = r; }) };
  holdResolvers.ord_pj_1 = { promise: new Promise(r => { r2 = r; }) };
  failNextId = 'ord_pj_1';
  const p1 = w.ev("quickMarkPaid('ord_yl_u1')");
  const p2 = w.ev("quickMarkPaid('ord_pj_1')");
  // 网络未返回前，两单都已经立即乐观变为已收款！
  assert.equal(w.ev("isOrderPaid(findOrderById('ord_yl_u1'))"), true);
  assert.equal(w.ev("isOrderPaid(findOrderById('ord_pj_1'))"), true);
  delete holdResolvers.ord_yl_u1;
  delete holdResolvers.ord_pj_1;
  r1(); r2();
  await Promise.all([p1, p2]);
  // ord_yl_u1 保持已收款，ord_pj_1 失败自动回滚未收款！
  assert.equal(w.ev("isOrderPaid(findOrderById('ord_yl_u1'))"), true);
  assert.equal(w.ev("isOrderUnpaid(findOrderById('ord_pj_1'))"), true);

  // 点击打印员A筛选，再打开方案 A 晚上对账弹窗（切回全部板块）
  await w.ev("togglePersonGroup('staffb')");
  assert.equal(w.ev('selectedPersonGroup'), 'staffb');
  assert.match(w.el('activePersonChip').innerHTML, /打印员B · 小号B/);
  assert.match(w.el('workbenchBatchBanner').innerHTML, /一键全部收款/);
  await w.ev("togglePersonGroup('staffb')"); // 再点恢复全部
  assert.equal(w.ev('selectedPersonGroup'), 'all');

  // 打开晚上对账弹窗：此时今天可收 3 单（ord_staffb_1, ord_pj_1, ord_stu_1）+ 跳过 2 单
  w.ev("statusFilter='reconcile'; reconcileRange='today';");
  await w.ev("openBatchPayModal('reconcile')");
  assert.equal(w.el('batchPayModal').classList.contains('hidden'), false);
  assert.equal(w.el('batchPayCount').textContent, '3');
  assert.match(w.el('batchPayBody').innerHTML, /已自动跳过 2 笔/);
  // 反选剔除 ord_pj_1
  w.ev("toggleBatchPayItem('ord_pj_1')");
  assert.equal(w.el('batchPayCount').textContent, '2');
  // 确认批量收款
  await w.ev('confirmBatchPay()');
  assert.equal(w.el('batchPayModal').classList.contains('hidden'), true);
  assert.equal(w.ev("isOrderPaid(findOrderById('ord_staffb_1'))"), true);
  assert.equal(w.ev("isOrderPaid(findOrderById('ord_stu_1'))"), true);
  assert.equal(w.ev("isOrderUnpaid(findOrderById('ord_pj_1'))"), true);
  // 8 秒整批撤回条已出现并可一键撤回
  assert.equal(w.el('undoBar').classList.contains('show'), true);
  await w.ev('runLastUndo()');
  assert.equal(w.ev("isOrderUnpaid(findOrderById('ord_staffb_1'))"), true);
  assert.equal(w.ev("isOrderUnpaid(findOrderById('ord_stu_1'))"), true);
});

(async () => {
  let passed = 0, failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log('PASS', name);
      passed++;
    } catch (e) {
      failed++;
      console.error('FAIL', name, e && e.stack ? e.stack : e);
    }
  }
  console.log(`\n${passed}/${tests.length} admin-batch-attribution tests passed`);
  if (failed) process.exit(1);
})();
