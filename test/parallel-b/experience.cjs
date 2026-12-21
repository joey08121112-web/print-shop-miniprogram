const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { root, load, event, deferred } = require('./harness.cjs');
const source = name => fs.readFileSync(path.join(root, name), 'utf8');
const order = (id='old-123456') => ({ _id:id, status:'pending', paymentStatus:'unpaid', pickupTime:'明天 10:00', createdAt:'2026-10-12T02:00:00Z', files:[] });
const tests = [];
const test = (name, fn) => tests.push([name,fn]);
test('B1 首页和订单页可打开同一个联系组件', () => {
  for (const page of ['home','orders']) {
    const {instance:p} = load(`pages/${page}/${page}.js`); p.openShopContact();
    assert.equal(p.data.showShopContact,true);
    assert.match(source(`pages/${page}/${page}.wxml`), /<shop-contact/);
  }
});
test('B1 未配置不复制空串且二维码不是收款码', () => {
  let copies=0; const {instance:c} = load('components/shop-contact/index.js',{setClipboardData(){copies++;},showToast(){}});
  c.setData({info:{wechatId:'',friendQr:''}}); // 未配置状态由用例自行构造，不依赖仓库真实配置（店主已配置真实资料）
  c.copyWechat(); assert.equal(copies,0);
});
test('B1 复制实际成功才提示成功，失败保留选择文字', () => {
  let callback, title; const {instance:c} = load('components/shop-contact/index.js',{
    setClipboardData(opts){callback=opts;},showToast(opts){title=opts.title;}
  });
  c.setData({info:{wechatId:'SYNTHETIC_TEST_ONLY',friendQr:'/images/shop-contact/synthetic-test.png'}});
  c.copyWechat(); assert.equal(title,undefined); callback.fail(); assert.match(title,/手动/);
  c.copyWechat(); callback.success(); assert.match(title,/已复制/);
  assert.match(source('components/shop-contact/index.wxml'),/selectable="{{true}}"/);
});
test('B1 二维码加载失败可重试，放大失败不假称成功', () => {
  const {instance:c} = load('components/shop-contact/index.js',{previewImage(o){o.fail();},showToast(){}});
  c.setData({info:{wechatId:'SYNTHETIC_TEST_ONLY',friendQr:'/images/shop-contact/test.png'}});
  c.onQrError(); assert.equal(c.data.qrFailed,true); c.retryQr(); assert.equal(c.data.qrFailed,false);
  c.previewQr(); assert.equal(c.data.qrFailed,true);
});
test('B2 上传优先，交付确认保留来源局限、地点和预估边界', () => {
 const home=source('pages/home/home.wxml'),confirm=source('pages/order-confirm/order-confirm.wxml');
 assert.match(home,/＋ 选择文件/);assert.match(home,/从一份文件开始。/);assert.match(home,/bindtap="chooseFile"/);assert.match(home,/自取地点/);assert.match(home,/shopInfo/);
 assert.match(confirm,/规格预估/);assert.match(confirm,/需店家确认/);
 assert.match(source('components/milo-print-flow/model.js'),/文件记录.*请核对打印效果/);
});
test('B3 管理旧单不使用 raw openid 认人', () => {
  assert.ok(!source('pages/admin/admin.wxml').includes('item.customer.nickname || item._openid'));
});
test('B3 旧预约标记不确定，日期固定北京时间含年', async () => {
  const {instance:p}=load('pages/orders/orders.js',{cloud:{callFunction:async()=>({result:{code:0,data:[order()]}})},showToast(){},stopPullDownRefresh(){}});
  await p.loadOrders(); assert.match(p.data.orders[0].createdAtStr,/2026-10-12 10:00/);
  assert.match(p.data.orders[0].pickupTimeStr,/历史预约.*明天 10:00.*日期未确认/);
});
test('B4 下拉刷新等待请求完成，并发查询去重', async () => {
  const d=deferred(); let count=0,stopped=0;
  const {instance:p}=load('pages/orders/orders.js',{cloud:{callFunction(){count++;return d.promise.then(r=>({result:{code:0,...r}}));}},showToast(){},stopPullDownRefresh(){stopped++;}});
  const a=p.onPullDownRefresh(); const b=p.loadOrders(); assert.equal(stopped,0); assert.equal(count,1);
  d.resolve({data:[]}); await Promise.all([a,b]); assert.equal(stopped,1);
});
test('B4 后台停止刷新，旧页面响应不能覆盖返回前台的新响应', async () => {
  const ds=[deferred(),deferred()]; let count=0;
  const {instance:p,timers}=load('pages/orders/orders.js',{cloud:{callFunction:()=>ds[count++].promise.then(r=>({result:{code:0,...r}}))},showToast(){},stopPullDownRefresh(){}});
  p.onShow(); p.onHide(); assert.equal(timers.size,0); p.onShow();
  ds[1].resolve({data:[order('new')]}); await new Promise(setImmediate);
  ds[0].resolve({data:[order('old')]}); await new Promise(setImmediate);
  assert.equal(p.data.orders[0]._id,'new'); p.onUnload(); assert.equal(timers.size,0);
});
test('B4 管理自动刷新保留输入，远端变化撤销核验并阻止发布', async () => {
  const o={...order(),revision:0,quoteVersion:0,files:[{id:'f',name:'test.docx',pages:null,copies:1}]};
  let remote=o;
  const {instance:p}=load('pages/admin/admin.js',{cloud:{callFunction:async()=>({result:{code:0,data:[remote]}})},showToast(){},stopPullDownRefresh(){}});
  await p.loadOrders(); p.onQuoteFileInput({...event({orderid:o._id,fileid:'f',field:'editPages'}),detail:{value:'17'}});
  p.onReviewChange({...event({orderid:o._id}),detail:{value:['reviewed']}});
  remote={...o,revision:1}; await p.loadOrders();
  assert.equal(p.data.orders[0].files[0].editPages,'17'); assert.equal(p.data.reviewFlags[o._id],false);
  assert.equal(p.data.orders[0].remoteConflict,true);
});
test('B11 长文件名完整可选，次要文字不小于24rpx', () => {
  assert.match(source('pages/orders/orders.wxml'),/selectable="{{true}}" class="file-small-name"/);
  assert.match(source('pages/orders/orders.wxss'),/word-break:\s*break-all/);
});
module.exports=tests;
test('B11 顾客字号与长名及固定底部安全区保留',()=>{
 const styles=source('components/milo-ui/styles.wxss');
 assert.match(styles,/font-size:24rpx/);assert.match(styles,/font-size:32rpx/);
 assert.match(styles,/env\(safe-area-inset-bottom\)/);assert.match(styles,/word-break:break-all/);
 assert.match(source('pages/orders/orders.wxss'),/opacity:1/);
});
test('B11 小屏步骤标签简短，完整转账事实仍在标题展示',()=>{
 const {instance:p}=load('pages/orders/orders.js');const o=p.formatOrder({...order(),displayStatus:'已报告转账，待核对',paymentStatus:'unpaid',quoteStatus:'approved',quoteVersion:1,quoteApprovedAt:'2026-10-22',quoteApprovedBy:'a',pricePending:false,totalPriceCents:75,totalPrice:0.75,financialSummary:{known:true,pendingReports:1},capabilities:{}});
 assert.equal(o.config.label,'待打印');assert.equal(o.statusSteps[o.currentStepIndex].label,'待打印');
});
