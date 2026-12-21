#!/usr/bin/env node
// ============================================================================
// 计价一致性测试
//
// 背景：「怎么算钱」的公式在 5 个入口里各有一份（复制粘贴关系）：
//   cloudfunctions/createOrder/index.js   下单时服务端算价
//   cloudfunctions/updateOrder/index.js   小程序管理页核款时重算
//   cloudfunctions/adminApi/index.js      网页后台核款时重算
//   pages/home/home.js                    学生端实时预览
// 本测试执行五个入口实际打包的模块；quoteApproval.test.js 另测真实 handler 和页面——改价后运行：
//
//     node test/pricing.test.js
//
// 全部一致输出 OK；任何一份漏改/改错即失败并指出是哪个文件（退出码 1）。
// 另用 README 里的手工算例做锚点，防止「五份一起改错」也查不出来。
// P0-B 将规则收敛到 shared/quote.js，云函数和网页的副本由打包一致性测试约束。
// 无第三方依赖，Node 直接运行。
// ============================================================================
const path = require('path');

const ROOT = path.join(__dirname, '..');

const PRICE_SOURCES = {
  'createOrder': path.join(ROOT, 'cloudfunctions/createOrder/quote.js'),
  'updateOrder': path.join(ROOT, 'cloudfunctions/updateOrder/quote.js'),
  'adminApi': path.join(ROOT, 'cloudfunctions/adminApi/quote.js'),
  'home(学生端)': path.join(ROOT, 'shared/quote.js'),
  'web(老板端)': path.join(ROOT, 'admin-web/quote.js')
};
const RANGE_SERVER_SOURCES = {
  'createOrder': PRICE_SOURCES['createOrder'],
  'updateOrder': PRICE_SOURCES['updateOrder'],
  'adminApi': PRICE_SOURCES['adminApi']
};

let failures = 0;

function fail(msg) {
  failures++;
  console.error('  ❌ ' + msg);
}

function pass(msg) {
  console.log('  ✅ ' + msg);
}

// 执行各入口真正打包的规则模块，不为源码正则而保留业务死函数。
function loadFn(file, name) {
  const fn = require(file)[name];
  if (typeof fn !== 'function') throw new Error(`${file} 缺少 ${name}`);
  return fn;
}

// ---- 1. README 算例锚点：以 createOrder 的实现为基准，核对文档承诺的价格 ----
console.log('[1] README 手工算例锚点');
const refPrice = loadFn(PRICE_SOURCES['createOrder'], 'calculateFilePrice');
const anchors = [
  { desc: '黑白双面 3页×2份', args: [3, 2, false, true], expect: 1.2 },
  { desc: '黑白单面 3页×1份', args: [3, 1, false, false], expect: 0.9 },
  { desc: '黑白单面 3页×2份', args: [3, 2, false, false], expect: 1.8 },
  { desc: '彩色双面 26页×1份', args: [26, 1, true, true], expect: 5.2 },
  { desc: '黑白单面 26页×3份', args: [26, 3, false, false], expect: 23.4 },
  { desc: '黑白双面 5页×1份（余数单页）', args: [5, 1, false, true], expect: 3 * 0.3 },
  { desc: '彩色双面 7页×2份', args: [7, 2, true, true], expect: 4 * 0.4 * 2 }
];
for (const a of anchors) {
  const got = refPrice(...a.args);
  if (Math.abs(got - a.expect) < 1e-9) pass(`${a.desc} = ¥${a.expect.toFixed(2)}`);
  else fail(`${a.desc}：期望 ¥${a.expect.toFixed(2)}，实际 ¥${got.toFixed(2)} —— 价目表与 README 是否已同步？`);
}

// ---- 2. 五份 calculateFilePrice 全矩阵比对 ----
console.log('[2] calculateFilePrice 五处实现一致性');
const priceImpls = {};
for (const [label, file] of Object.entries(PRICE_SOURCES)) {
  priceImpls[label] = loadFn(file, 'calculateFilePrice');
}
let priceCases = 0;
let priceDrift = [];
for (let pages = 1; pages <= 40; pages++) {
  for (const copies of [1, 2, 3, 5]) {
    for (const color of [false, true]) {
      for (const doubleSided of [false, true]) {
        const expect = refPrice(pages, copies, color, doubleSided);
        priceCases++;
        for (const [label, fn] of Object.entries(priceImpls)) {
          if (label === 'createOrder') continue;
          const got = fn(pages, copies, color, doubleSided);
          if (Math.abs(got - expect) > 1e-9) {
            priceDrift.push(`${label}: ${pages}页×${copies}份 color=${color} double=${doubleSided} 得 ${got}，基准 ${expect}`);
          }
        }
      }
    }
  }
}
if (priceDrift.length === 0) pass(`${priceCases} 组参数 × 5 处实现全部一致`);
else priceDrift.slice(0, 10).forEach(d => fail(d));

// ---- 3. 三份服务端 parsePrintRange 一致性 ----
console.log('[3] parsePrintRange 服务端三处一致性');
const rangeImpls = {};
for (const [label, file] of Object.entries(RANGE_SERVER_SOURCES)) {
  rangeImpls[label] = loadFn(file, 'parsePrintRange');
}
const RANGE_CASES = ['', ' ', '3', '2-10', '1,3,5-7', '1，3', '0', '5-2', '-1', 'abc', '2-', '-2', '1--3', '1-,3', '99999-100000'];
let rangeDrift = [];
for (const c of RANGE_CASES) {
  const baseline = JSON.stringify(rangeImpls['createOrder'](c));
  for (const [label, fn] of Object.entries(rangeImpls)) {
    if (label === 'createOrder') continue;
    if (JSON.stringify(fn(c)) !== baseline) {
      rangeDrift.push(`范围 "${c}"：${label} 与 createOrder 结果不同`);
    }
  }
}
if (rangeDrift.length === 0) pass(`${RANGE_CASES.length} 种范围写法 × 3 处服务端实现全部一致`);
else rangeDrift.forEach(d => fail(d));

// ---- 4. 学生端预览与服务端在「合法范围」上口径一致（服务端更严属预期，如拒绝 0 页）----
console.log('[4] 学生端范围解析口径（合法场景）');
const homeRange = loadFn(PRICE_SOURCES['home(学生端)'], 'parsePrintRange');
const VALID_CASES = ['3', '2-10', '1,3,5-7', '1，3', '20-25'];
let homeDrift = [];
for (const c of VALID_CASES) {
  const server = rangeImpls['createOrder'](c);
  const client = homeRange(c);
  if (!(!client.error && client.printPages === server.printPages)) {
    homeDrift.push(`范围 "${c}"：服务端 ${server.printPages} 页，客户端 valid=${!client.error}/${client.printPages} 页`);
  }
}
if (homeDrift.length === 0) pass(`${VALID_CASES.length} 种合法范围，学生端显示的实际打印页数与服务端一致`);
else homeDrift.forEach(d => fail(d));

// ---- 部分彩色：彩色页按彩色价，其余按黑白；双面一彩一黑取两档平均 ----
{
  const PARTIAL_CASES = [
    // [描述, 文件规格, 期望分]（按张：黑白单双面 30分/张，彩色单双面 40分/张，双面一彩一黑 35分/张）
    ['5 页单面，第 3 页彩色', { pages: 5, copies: 1, doubleSided: false, colorPages: '3' }, 4 * 30 + 40],
    ['5 页双面，第 3 页彩色（第 2 张一彩一黑）', { pages: 5, copies: 1, doubleSided: true, colorPages: '3' }, 30 + 35 + 30],
    ['5 页双面，第 3-4 页彩色（整张彩色）', { pages: 5, copies: 1, doubleSided: true, colorPages: '3-4' }, 30 + 40 + 30],
    ['范围 2-5、第 3 页彩色、双面 2 份', { pages: 5, copies: 2, doubleSided: true, printRange: '2-5', colorPages: '3' }, (35 + 30) * 2],
    ['彩色页不在打印范围内按黑白', { pages: 5, copies: 1, doubleSided: false, printRange: '1-2', colorPages: '5' }, 60],
    ['全部彩色优先，忽略彩色页码', { pages: 4, copies: 1, doubleSided: true, color: true, colorPages: '1' }, 80],
    ['不填彩色页与原公式一致', { pages: 7, copies: 3, doubleSided: true }, 4 * 30 * 3]
  ];
  for (const [name, file] of Object.entries(PRICE_SOURCES)) {
    const Q = require(file);
    const drift = PARTIAL_CASES.filter(([, spec, want]) => Q.estimateFile(spec).priceCents !== want).map(([d]) => d);
    if (drift.length) fail(`${name}：部分彩色计价不符 → ${drift.join('；')}`);
    else pass(`${name}：部分彩色 ${PARTIAL_CASES.length} 个算例一致`);
    let rejected = false;
    try { Q.estimateFile({ pages: 5, copies: 1, colorPages: '6' }); } catch (e) { rejected = /彩色页码/.test(e.message); }
    if (!rejected) fail(`${name}：越界彩色页码未被拒绝`);
  }
}

// ---- 部分单面：同一份文件里指定的页各占一张单面打印，其余页照常拼双面；不传时与原公式逐分一致 ----
{
  // [描述, 文件规格, 期望张数/份, 期望分]（黑白单双面 30分/张，彩色单双面 40分/张，双面一彩一黑 35分/张）
  const SIDE_CASES = [
    ['10 页黑白双面', { pages: 10, copies: 1, doubleSided: true }, 5, 150],
    ['10 页黑白双面，第 1 页单面', { pages: 10, copies: 1, doubleSided: true, singleSidedPages: '1' }, 6, 180],
    ['9 页黑白双面', { pages: 9, copies: 1, doubleSided: true }, 5, 150],
    ['9 页黑白双面，第 1 页单面', { pages: 9, copies: 1, doubleSided: true, singleSidedPages: '1' }, 5, 150],
    ['10 页双面，第 1、5 页彩色', { pages: 10, copies: 1, doubleSided: true, colorPages: '1,5' }, 5, 160],
    ['10 页双面，第 1、5 页彩色且第 1 页单面', { pages: 10, copies: 1, doubleSided: true, colorPages: '1,5', singleSidedPages: '1' }, 6, 195],
    ['9 页双面，第 1 页彩色', { pages: 9, copies: 1, doubleSided: true, colorPages: '1' }, 5, 155],
    ['9 页双面，第 1 页彩色且单面', { pages: 9, copies: 1, doubleSided: true, colorPages: '1', singleSidedPages: '1' }, 5, 160],
    ['6 页双面，第 1、6 页单面', { pages: 6, copies: 1, doubleSided: true, singleSidedPages: '1,6' }, 4, 120],
    ['6 页双面，第 1、6 页单面且第 1 页彩色', { pages: 6, copies: 1, doubleSided: true, singleSidedPages: '1,6', colorPages: '1' }, 4, 130],
    ['5 页双面，第 2、4 页单面（夹在中间的页落单）', { pages: 5, copies: 1, doubleSided: true, singleSidedPages: '2,4' }, 5, 150],
    ['范围 2-6、第 1、2 页单面（第 1 页不在范围内）', { pages: 10, copies: 1, doubleSided: true, printRange: '2-6', singleSidedPages: '1,2' }, 3, 90],
    ['范围 2-6、第 1、2 页单面 × 3 份', { pages: 10, copies: 3, doubleSided: true, printRange: '2-6', singleSidedPages: '1,2' }, 3, 270]
  ];
  const INVALID_SIDE = ['0', '99', '3-2', '1,,2', 7, { a: 1 }];
  const mentionsSidePages = message => String(message).includes('单面页码');
  const quoteApi = file => ({ estimateFile: loadFn(file, 'estimateFile'), summarizeFile: loadFn(file, 'summarizeFile'), layoutSheets: loadFn(file, 'layoutSheets'),
    approve: loadFn(file, 'approve'), autoApprove: loadFn(file, 'autoApprove') });
  for (const [name, file] of Object.entries(PRICE_SOURCES)) {
    const Q = quoteApi(file);
    const drift = SIDE_CASES.filter(([, spec, sheets, cents]) => {
      const e = Q.estimateFile(spec);
      return e.priceCents !== cents || e.sheetsPerCopy !== sheets || Q.summarizeFile(spec).totalSheets !== sheets * (spec.copies || 1);
    }).map(([d]) => d);
    if (drift.length) fail(`${name}：部分单面计价不符 → ${drift.join('；')}`);
    else pass(`${name}：部分单面 ${SIDE_CASES.length} 个算例的张数与金额一致`);

    const accepted = INVALID_SIDE.filter(v => { try { Q.estimateFile({ pages: 10, copies: 1, doubleSided: true, singleSidedPages: v }); return true; } catch (e) { return !mentionsSidePages(e.message); } });
    if (accepted.length) fail(`${name}：非法单面页码未被拒绝或报错未写明「单面页码」→ ${JSON.stringify(accepted)}`);
    const normalized = Q.estimateFile({ pages: 5, copies: 1, doubleSided: false, singleSidedPages: '1,2' });
    if (normalized.singleSidedPages !== '' || normalized.priceCents !== 150 || normalized.sheetsPerCopy !== 5) fail(`${name}：全部单面时单面页码应归一为空且按原公式计价`);
    if (Q.estimateFile({ pages: 6, copies: 1, doubleSided: true, singleSidedPages: '1，6' }).singleSidedPages !== '1,6') fail(`${name}：单面页码应归一成「1,6」`);

    // 排纸明细：单面页各占一张，其余页按顺序两两拼成一张。
    const layout = Q.layoutSheets({ pages: 6, copies: 1, doubleSided: true, singleSidedPages: '1,6' });
    const layoutOk = JSON.stringify(layout) === JSON.stringify([
      { pages: [1], mode: 'single', cents: 30 }, { pages: [2, 3], mode: 'duplex', cents: 30 },
      { pages: [4, 5], mode: 'duplex', cents: 30 }, { pages: [6], mode: 'single', cents: 30 }]);
    if (!layoutOk) fail(`${name}：排纸明细不符 → ${JSON.stringify(layout)}`);

    // 旧单（不带 singleSidedPages）：金额与原公式逐分一致，字段回空。
    let legacyDrift = 0;
    for (let pages = 1; pages <= 40; pages++) for (const copies of [1, 2, 3, 5]) for (const color of [false, true]) for (const doubleSided of [false, true]) {
      const e = Q.estimateFile({ pages, copies, color, doubleSided });
      if (e.priceCents !== Math.round(refPrice(pages, copies, color, doubleSided) * 100) || e.singleSidedPages !== '') legacyDrift++;
    }
    if (legacyDrift) fail(`${name}：不带单面页码的旧单有 ${legacyDrift} 组与原公式不一致`);
  }

  // 人工核价与自动核价都走同一套校验：越界的单面页码必须拒绝，报价历史保留单面页码。
  const Q = quoteApi(PRICE_SOURCES['home(学生端)']);
  const pending = { status: 'pending', paymentStatus: 'unpaid', pickupMode: 'pickup',
    files: [{ id: 'f1', name: 'a.pdf', pages: 10, copies: 1, doubleSided: true, singleSidedPages: '1', pageCountSource: 'content', pageCountVerified: true }] };
  const input = (single, version = 0) => ({ reviewed: true, expectedQuoteVersion: version, deliveryFeeMode: 'auto', adjustment: 0, files: [{ id: 'f1', pages: '10', copies: '1', doubleSided: true, singleSidedPages: single }] });
  try {
    const r = Q.approve(pending, input('1'), 'boss', new Date());
    if (r.totalPriceCents !== 180 || r.files[0].singleSidedPages !== '1' || Q.summarizeFile(r.files[0]).totalSheets !== 6) throw new Error('人工核价未按部分单面计价');
    const r2 = Q.approve({ ...pending, ...r }, input('2', 1), 'boss', new Date());
    if (r2.totalPriceCents !== 180 || r2.quoteHistory.length !== 1 || r2.quoteHistory[0].files[0].singleSidedPages !== '1') throw new Error('报价历史未保留单面页码');
    const auto = Q.autoApprove(pending, new Date());
    if (auto.totalPriceCents !== 180 || auto.files[0].singleSidedPages !== '1') throw new Error('自动核价未按部分单面计价');
    pass('人工核价 / 自动核价 / 报价历史：部分单面计价与留档正确');
  } catch (e) { fail(e.message); }
  for (const [label, run] of [
    ['人工核价', () => Q.approve(pending, input('11'), 'boss', new Date())],
    ['自动核价', () => Q.autoApprove({ ...pending, files: [{ ...pending.files[0], singleSidedPages: '99' }] }, new Date())]
  ]) {
    let message = '';
    try { run(); } catch (e) { message = e.message; }
    if (mentionsSidePages(message)) pass(`${label}：越界的单面页码被拒绝（${message}）`);
    else fail(`${label}：越界的单面页码未被拒绝（${message || '未报错'}）`);
  }
}

// ---- 汇总 ----
console.log('');
if (failures > 0) {
  console.error(`结果：${failures} 处不一致。请检查上面标 ❌ 的文件，保持五处计价逻辑同步。`);
  process.exit(1);
}
console.log('结果：全部通过 ✅（五处计价实现与 README 价目表完全一致）');
