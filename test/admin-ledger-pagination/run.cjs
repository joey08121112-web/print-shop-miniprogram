const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '../..');
const Service = require(path.join(ROOT, 'cloudfunctions/adminApi/orderService.js'));

function makeMockDb(docs) {
  const cmd = {
    lt: v => ({ $lt: v }),
    lte: v => ({ $lte: v })
  };
  return {
    command: cmd,
    collection(name) {
      assert.equal(name, 'orders');
      let filter = {}, sortField = '_id', sortDir = 'asc', lim = 100;
      return {
        doc(id) {
          return { async get() { return { data: docs.find(d => d._id === id) || null }; } };
        },
        where(q) { filter = q || {}; return this; },
        orderBy(f, d) { sortField = f; sortDir = d; return this; },
        limit(n) { lim = n; return this; },
        async get() {
          let res = docs.filter(o => {
            if (filter._openid && o._openid !== filter._openid) return false;
            if (filter._id && filter._id.$lt && !(o._id < filter._id.$lt)) return false;
            if (filter._id && filter._id.$lte && !(o._id <= filter._id.$lte)) return false;
            return true;
          });
          res.sort((a, b) => {
            const av = a[sortField], bv = b[sortField];
            return sortDir === 'desc' ? (bv > av ? 1 : bv < av ? -1 : 0) : (av > bv ? 1 : av < bv ? -1 : 0);
          });
          return { data: res.slice(0, lim) };
        }
      };
    }
  };
}

function bjKey(offsetDays = 0) {
  return new Date(Date.now() + 8 * 3600000 - offsetDays * 86400000).toISOString().slice(0, 10);
}

function makeOrder(id, isoDate, hour, cents, opts = {}) {
  const createdAt = new Date(`${isoDate}T${String(hour).padStart(2, '0')}:15:00+08:00`);
  const paid = !!opts.paid;
  return {
    _id: id,
    _openid: 'stu_1',
    status: opts.status || 'pending',
    paymentMode: 'offline',
    paymentStatus: paid ? 'confirmed' : 'unpaid',
    totalPriceCents: cents,
    totalPrice: Number((cents / 100).toFixed(2)),
    quoteVersion: 1,
    quoteStatus: 'approved',
    createdAt,
    deliveredAt: opts.status === 'delivered' ? createdAt : undefined,
    customer: { nickname: opts.name || '同学' },
    files: [{ id: 'f1', name: '作业.pdf', pages: 4, copies: 1, color: false, doubleSided: true }],
    receipts: paid ? [{ id: 'rc_' + id, amountCents: cents, quoteVersion: 1, receiptKey: 'k_' + id, receivedAt: createdAt.toISOString(), recordedAt: createdAt.toISOString(), revoked: false }] : []
  };
}

function loadAdminWebVm() {
  const elements = new Map();
  function el(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        value: '', textContent: '', innerHTML: '', disabled: false, checked: false, options: [],
        classList: {
          _set: new Set(),
          add(c) { this._set.add(c); },
          remove(c) { this._set.delete(c); },
          toggle(c, f) { if (f === undefined) { if (this._set.has(c)) this._set.delete(c); else this._set.add(c); } else if (f) this._set.add(c); else this._set.delete(c); },
          contains(c) { return this._set.has(c); }
        }
      });
    }
    return elements.get(id);
  }
  const storage = new Map();
  const ctx = vm.createContext({
    console, Date, URL, AbortController, structuredClone,
    crypto: require('crypto').webcrypto,
    window: { scrollTo() {} },
    document: { getElementById: el, addEventListener() {}, querySelectorAll: () => [], createElement: () => ({ click() {} }), body: { appendChild() {}, removeChild() {} } },
    sessionStorage: { getItem: k => storage.get(k) || null, setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, confirm: () => true
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'admin-web/quote.js'), 'utf8'), ctx);
  for (const [, code] of fs.readFileSync(path.join(ROOT, 'admin-web/index.html'), 'utf8').matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
    if (code.trim()) vm.runInContext(code, ctx);
  }
  return { ev: s => vm.runInContext(s, ctx), el, ctx };
}

(async () => {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed++;
    console.log('PASS', name);
  }

  const today = bjKey(0);
  const yesterday = bjKey(1);
  const dayBefore = bjKey(2);
  const prevMonthDate = '2026-11-20';
  const prevMonth = '2026-11';

  const docs = [];
  let n = 0;
  // 今天 60 单（超过单页 50 单！）：前 55 未收，后 5 已收且已完成
  for (let i = 0; i < 60; i++) {
    n++;
    docs.push(makeOrder('ord_t_' + String(i).padStart(3, '0'), today, 8 + (i % 15), 300, { paid: i >= 55, status: i >= 55 ? 'delivered' : 'pending' }));
  }
  // 昨天 35 单：33 已收，2 未收
  for (let i = 0; i < 35; i++) {
    n++;
    docs.push(makeOrder('ord_y_' + String(i).padStart(3, '0'), yesterday, 9 + (i % 12), 250, { paid: i < 33, status: 'delivered' }));
  }
  // 前天 20 单：全已收
  for (let i = 0; i < 20; i++) {
    n++;
    docs.push(makeOrder('ord_d2_' + String(i).padStart(3, '0'), dayBefore, 10 + (i % 10), 400, { paid: true, status: 'delivered' }));
  }
  // 上个月 15 单：全已收
  for (let i = 0; i < 15; i++) {
    n++;
    docs.push(makeOrder('ord_pm_' + String(i).padStart(3, '0'), prevMonthDate, 11 + (i % 8), 500, { paid: true, status: 'delivered' }));
  }
  // 取消 5 单（不应计入有效应收）
  for (let i = 0; i < 5; i++) {
    docs.push(makeOrder('ord_c_' + String(i).padStart(3, '0'), today, 22, 999, { status: 'cancelled' }));
  }
  const db = makeMockDb(docs);

  await test('1. Service.statistics returns full cloud ledger across all days & months regardless of 50-order page cap', async () => {
    const res = await Service.statistics(db, { date: today });
    assert.equal(res.code, 0);
    // 兼容旧字段：今日完成 5 单 × 300 分 = 1500 分
    assert.equal(res.completedCount, 5);
    assert.equal(res.revenueCents, 1500);
    // 全量记账：今天 60*300=18000，昨天 35*250=8750，前天 20*400=8000，上月 15*500=7500 => 总计 42250 分，130 有效单，5 取消单
    assert.equal(res.ledger.allTime.count, 130);
    assert.equal(res.ledger.allTime.cancelledCount, 5);
    assert.equal(res.ledger.allTime.totalCents, 42250);
    assert.equal(res.ledger.today.count, 60);
    assert.equal(res.ledger.today.totalCents, 18000);
    assert.equal(res.ledger.today.unpaidCount, 55);
    assert.equal(res.ledger.yesterday.count, 35);
    assert.equal(res.ledger.yesterday.totalCents, 8750);
    assert.equal(res.ledger.yesterday.paidCount, 33);
    assert.equal(res.ledger.yesterday.unpaidCount, 2);
    assert.equal(res.ledger.yesterday.unpaidCents, 500);
    // 按月汇总应含本月与 2026-11
    const pm = res.ledger.monthly.find(m => m.month === prevMonth);
    assert(pm, 'previous month must exist in monthly ledger');
    assert.equal(pm.count, 15);
    assert.equal(pm.totalCents, 7500);
  });

  await test('2. Service.list supports 1-based page pagination ordered newest-first with exact total & totalPages', async () => {
    const p1 = await Service.list(db, { filter: 'all', limit: 50, page: 1 });
    const p2 = await Service.list(db, { filter: 'all', limit: 50, page: 2 });
    const p3 = await Service.list(db, { filter: 'all', limit: 50, page: 3 });
    assert.equal(p1.total, 135);
    assert.equal(p1.totalPages, 3);
    assert.equal(p1.page, 1);
    assert.equal(p1.data.length, 50);
    assert.equal(p1.hasMore, true);
    assert.equal(p2.data.length, 50);
    assert.equal(p2.hasMore, true);
    assert.equal(p3.data.length, 35);
    assert.equal(p3.hasMore, false);
    // 合并三页无重复无遗漏，且严格时间倒序
    const combined = [...p1.data, ...p2.data, ...p3.data];
    assert.equal(new Set(combined.map(x => x._id)).size, 135);
    for (let i = 1; i < combined.length; i++) {
      assert(new Date(combined[i - 1].createdAt).getTime() >= new Date(combined[i].createdAt).getTime());
    }
  });

  await test('3. Service.list supports date, month, excludeCancelled, unpaidFirst & payFilter accurately', async () => {
    const yest = await Service.list(db, { filter: 'all', date: yesterday, excludeCancelled: true, unpaidFirst: true, page: 1, limit: 50 });
    assert.equal(yest.total, 35);
    assert.equal(yest.summary.totalCents, 8750);
    assert.equal(yest.summary.unpaidCount, 2);
    // 未收款排最前
    assert.equal(yest.data[0].paymentStatus, 'unpaid');
    assert.equal(yest.data[1].paymentStatus, 'unpaid');
    assert.equal(yest.data[2].paymentStatus, 'confirmed');

    const prevM = await Service.list(db, { filter: 'all', month: prevMonth, page: 1, limit: 50 });
    assert.equal(prevM.total, 15);
    assert.equal(prevM.summary.totalCents, 7500);

    const unpaidOnly = await Service.list(db, { filter: 'all', date: yesterday, excludeCancelled: true, payFilter: 'unpaid', page: 1, limit: 50 });
    assert.equal(unpaidOnly.total, 2);
    assert.equal(unpaidOnly.summary.count, 35);

    await assert.rejects(() => Service.list(db, { page: 0 }), /页码无效/);
    await assert.rejects(() => Service.list(db, { date: '2026-02-31' }), /查询日期无效/);
    await assert.rejects(() => Service.list(db, { month: '2026-13' }), /查询月份无效/);
  });

  await test('4. admin-web renders full cloud ledger in Plan B reports even when only page 1 (today 50 orders) is loaded, and paginates via right-side page numbers', async () => {
    const w = loadAdminWebVm();
    const apiLog = [];
    w.ctx.__mockApi = async (action, payload) => {
      apiLog.push([action, payload || {}]);
      if (action === 'queryOrders') return await Service.list(db, payload || {});
      if (action === 'queryStatistics') return await Service.statistics(db, payload || {});
      return { code: 0 };
    };
    w.ev(`callAdminApi = async (action, payload) => { return await globalThis.__mockApi(action, payload); }`);

    await w.ev('loadOrders()');
    // 首页只加载 50 条（全今天），但分页栏已有 1/2/3 页码和下一页
    assert.equal(w.ev('orders.length'), 50);
    assert.equal(w.ev('totalPagesCount'), 3);
    const pagerHtml = w.el('ordersBottomPager').innerHTML;
    assert(pagerHtml.includes('pager-right'), 'bottom pager must have right-side controls');
    assert(pagerHtml.includes('goToOrdersPage(2)'), 'page 2 button must exist');
    assert(pagerHtml.includes('goToOrdersPage(3)'), 'page 3 button must exist');
    assert(pagerHtml.includes('下一页'), 'next page button must exist');

    // 点击第 2 页
    await w.ev('goToOrdersPage(2)');
    assert.equal(w.ev('currentPage'), 2);
    assert.equal(w.ev('orders.length'), 50);
    assert(w.el('ordersTopPager').innerHTML.includes('回到第 1 页'), 'page 2 should offer jump back to page 1');

    // 切到报表页：即使前端当前页只含 50 条，昨日 87.50 与开店累计 422.50 必须立刻正确显示
    w.ev("statusFilter='reports'; ensureReportDefaults(); renderMgmtView();");
    const mgmtHtml = w.el('mgmtView').innerHTML;
    assert(mgmtHtml.includes('¥87.50'), 'yesterday revenue ¥87.50 must appear without clicking load more');
    assert(mgmtHtml.includes('¥80.00'), 'day-before-yesterday revenue ¥80.00 must appear without clicking load more');
    assert(mgmtHtml.includes('¥422.50'), 'all-time revenue ¥422.50 must appear');

    // 切到月度汇总：上月 ¥75.00 必须显示
    w.ev("setReportRange('monthly')");
    assert(w.el('mgmtView').innerHTML.includes('2026-11'));
    assert(w.el('mgmtView').innerHTML.includes('¥75.00'));

    // 切到晚上收款对账 -> 昨天：直接向云端查昨天的 35 单和 ¥87.50
    w.ev("statusFilter='reconcile'");
    await w.ev("setReconcileRange('yesterday');");
    // 等待异步 loadOrders 完成
    await new Promise(r => setTimeout(r, 30));
    assert(apiLog.some(([a, p]) => a === 'queryOrders' && p.date === yesterday && p.page === 1));
    assert(w.el('reconcileView').innerHTML.includes('¥87.50'));
    assert(w.el('reconcileView').innerHTML.includes('35'));
  });

  console.log(`\n${passed}/${passed} admin-ledger-pagination tests passed`);
})().catch(err => {
  console.error(err);
  process.exit(1);
});
