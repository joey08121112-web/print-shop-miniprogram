#!/usr/bin/env node
// ============================================================================
// 自动报价（Quote.autoApprove）单元测试 —— 自动打印版核心规则
//
// 覆盖：全部页数已知才放行、页数以服务端识别为准、配送费自动规则、
//       actor='auto' 可通过 isApproved、自动报价后老板仍可人工改价（quoteHistory 保留）。
// createOrder 建单集成行为在 quoteApproval.test.js（真实 handler + 桩数据库）。
//
// 运行：node test/autoQuote.test.js
// ============================================================================
const assert = require('assert');
const Quote = require('../shared/quote');

let failures = 0;
function run(label, fn) {
  try { fn(); console.log('  ✅ ' + label); }
  catch (err) { failures++; console.error('  ❌ ' + label + ' — ' + err.message); }
}

function draftOrder(files, extra = {}) {
  return { status: 'pending', paymentStatus: 'unpaid', pickupMode: 'pickup', quoteVersion: 0, adjustmentCents: 0, files, ...extra };
}
function autoFile(extra = {}) {
  return { id: 'f1', name: 'a.pdf', copies: 1, color: false, doubleSided: false, printRange: '', pages: 3, detectedPages: 3, ...extra };
}

console.log('[1] autoApprove 基本行为');

run('3页黑白单面 → 90分，quoteApprovedBy=auto，isApproved 通过', () => {
  const o = draftOrder([autoFile()]);
  const q = Quote.autoApprove(o, new Date());
  assert.equal(q.totalPriceCents, 90);
  assert.equal(q.quoteStatus, 'approved');
  assert.equal(q.quoteVersion, 1);
  assert.equal(q.quoteApprovedBy, 'auto');
  assert.equal(q.pricePending, false);
  assert.ok(Quote.isApproved({ ...o, ...q }));
});

run('以服务端识别写入的 pages 计价（30 页 = 900 分），客户端自报不进订单', () => {
  const q = Quote.autoApprove(draftOrder([autoFile({ pages: 30, detectedPages: 30 })]), new Date());
  assert.equal(q.files[0].pages, 30);
  assert.equal(q.files[0].priceCents, 900);
});

run('双面/彩色/范围/份数沿用顾客选择：5页黑白双面2份 = (2×30+30)×2 = 180分', () => {
  const q = Quote.autoApprove(draftOrder([autoFile({ pages: 5, detectedPages: 5, doubleSided: true, copies: 2, printRange: '' })]), new Date());
  assert.equal(q.files[0].priceCents, 180);
  assert.equal(q.totalPriceCents, 180);
});

run('配送且不满10元自动加1元运费，满10元免运费', () => {
  const cheap = Quote.autoApprove(draftOrder([autoFile()], { pickupMode: 'delivery' }), new Date());
  assert.equal(cheap.deliveryFeeCents, 100); assert.equal(cheap.totalPriceCents, 190);
  const rich = Quote.autoApprove(draftOrder([autoFile({ detectedPages: 60, pages: 60 })], { pickupMode: 'delivery' }), new Date());
  assert.equal(rich.deliveryFeeCents, 0); assert.equal(rich.totalPriceCents, 1800);
});

console.log('[2] 拒绝分支');

run('任一文件页数未知 → 整单拒绝并点名文件', () => {
  assert.throws(() => Quote.autoApprove(draftOrder([autoFile(), autoFile({ id: 'f2', name: 'b.pdf', pages: null, detectedPages: null })]), new Date()), /b\.pdf.*页数/);
});

run('pages 缺失 / 非法（null、0、小数、字符串）一律拒绝', () => {
  for (const bad of [undefined, null, 0, 1.5, '3']) assert.throws(() => Quote.autoApprove(draftOrder([autoFile({ pages: bad })]), new Date()), /页数/);
});

run('打印范围超出服务端识别页数 → 拒绝', () => {
  assert.throws(() => Quote.autoApprove(draftOrder([autoFile({ printRange: '1-100' })]), new Date()), /打印范围/);
});

run('已确认收款/已开始处理的订单不能自动报价', () => {
  assert.throws(() => Quote.autoApprove(draftOrder([autoFile()], { paymentStatus: 'confirmed' }), new Date()), /核价/);
  assert.throws(() => Quote.autoApprove(draftOrder([autoFile()], { status: 'processing' }), new Date()), /核价/);
});

console.log('[3] 与人工改价的衔接');

run('PDF 页数锚点不可人工偏离；Word 元数据页数老板可纠正', () => {
  const auto = Quote.autoApprove(draftOrder([autoFile()]), new Date());
  const o = { ...draftOrder([autoFile()]), ...auto };
  // PDF：服务端实证 3 页，人工改成 4 页必须被拒
  assert.throws(() => Quote.approve(o, { reviewed: true, expectedQuoteVersion: 1, deliveryFeeMode: 'auto', adjustment: 0,
    files: [{ id: 'f1', pages: 4, copies: 1, color: false, doubleSided: false, printRange: '' }] }, 'boss', new Date()), /识别结果不一致/);
  // docx：页数来自元数据（无 detectedPages 锚点），老板核实后可改成实际页数
  const docxAuto = Quote.autoApprove(draftOrder([autoFile({ name: 'b.docx', detectedPages: null, pages: 3 })]), new Date());
  const docxOrder = { ...draftOrder([autoFile({ name: 'b.docx', detectedPages: null, pages: 3 })]), ...docxAuto };
  const manual = Quote.approve(docxOrder, { reviewed: true, expectedQuoteVersion: 1, deliveryFeeMode: 'auto', adjustment: 0,
    files: [{ id: 'f1', pages: 4, copies: 1, color: false, doubleSided: false, printRange: '' }] }, 'boss', new Date());
  assert.equal(manual.quoteVersion, 2);
  assert.equal(manual.quoteApprovedBy, 'boss');
  assert.equal(manual.totalPriceCents, 120);
  assert.equal(manual.quoteHistory.length, 1);
  assert.equal(manual.quoteHistory[0].totalPriceCents, 90);
});

run('canPay：自动报价订单立刻可付款', () => {
  const auto = Quote.autoApprove(draftOrder([autoFile()]), new Date());
  assert.equal(Quote.canPay({ ...draftOrder([autoFile()]), ...auto }), true);
});

console.log('[4] 顾客自助取消（状态机）');
const Life = require('../shared/orderLifecycle');
function autoOrder(extra = {}) {
  const auto = Quote.autoApprove(draftOrder([autoFile()]), new Date());
  return { _id: 'order_auto', schemaVersion: 2, revision: 0, ...draftOrder([autoFile()]), ...auto,
    transferReports: [], receipts: [], refundTasks: [], cancellationHistory: [], operations: [], ...extra };
}
const cancelPayload = () => ({ operationId: 'op_cancel_' + Math.random().toString(36).slice(2), expectedRevision: 0, expectedQuoteVersion: 1, reason: '不打了' });

run('自动定价、未付款、老板未介入 → 顾客直接取消，不产生人工审核', () => {
  const r = Life.apply(autoOrder(), 'userCancelOrder', cancelPayload(), 'customer', new Date());
  assert.equal(r.order.status, 'cancelled');
  assert.equal(r.order.cancellation.status, 'approved');
});

run('老板已人工改价（v2）的订单 → 顾客取消需店家审核', () => {
  const o = autoOrder();
  const manual = Quote.approve(o, { reviewed: true, expectedQuoteVersion: 1, deliveryFeeMode: 'auto', adjustment: 0,
    files: [{ id: 'f1', pages: 3, copies: 2, color: false, doubleSided: false, printRange: '' }] }, 'boss', new Date());
  const r = Life.apply({ ...o, ...manual }, 'userCancelOrder', { ...cancelPayload(), expectedQuoteVersion: 2 }, 'customer', new Date());
  assert.equal(r.order.status, 'pending');
  assert.equal(r.order.cancellation.status, 'pending');
});

run('已报告转账（有资金事实）的自动单 → 顾客取消需店家审核', () => {
  const o = autoOrder({ transferReports: [{ id: 'r1', amountCents: 75, quoteVersion: 1, status: 'pending', reportedAt: new Date() }] });
  const r = Life.apply(o, 'userCancelOrder', cancelPayload(), 'customer', new Date());
  assert.equal(r.order.status, 'pending');
  assert.equal(r.order.cancellation.status, 'pending');
});

console.log('');
if (failures === 0) { console.log('ALL OK — 自动报价规则行为符合预期'); process.exit(0); }
console.error(`FAILED — ${failures} 项未通过`);
process.exit(1);
