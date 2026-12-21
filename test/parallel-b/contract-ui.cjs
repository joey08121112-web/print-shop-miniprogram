const assert=require('assert/strict');
const {load,event}=require('./harness.cjs');
const tests=[]; const test=(n,f)=>tests.push([n,f]);
test('B6 跨午夜保留绝对预约，不随设备时区移动，过期明确重选',()=>{
  const Time=require('../../utils/appointment');
  const now=Date.parse('2026-10-22T23:59:00+08:00'); const slots=Time.slots(now);
  assert.equal(slots[0].value,'2026-10-23T08:00:00+08:00');
  assert.equal(Time.valid(slots[0].value,Date.parse('2026-10-23T08:01:00+08:00')),false);
  assert.equal(Time.valid('2026-10-23T08:00:00Z',now),false);
});
test('B5 丢响应持久化稳定请求，重新进入先找结果，不重新上传',async()=>{
  const storage={};let creates=0,lookups=0;
  const wx={getStorageSync:k=>storage[k],setStorageSync:(k,v)=>{storage[k]=structuredClone(v);},removeStorageSync:k=>delete storage[k],showToast(){},showModal(){},
    requestSubscribeMessage(o){o.complete();},cloud:{callFunction:async o=>{
      if(o.data.action==='getRequestResult'){lookups++;return {result:{code:0,state:'succeeded',orderId:'synthetic-order'}};}
      creates++;throw new Error('synthetic lost response');
    }}};
  const {instance:p}=load('pages/home/home.js',wx);
  p._now=()=>Date.parse('2026-10-22T10:00:00+08:00');
  p.setData({files:[{id:'f',name:'test.pdf',fileID:'test-only',uploadId:'test-upload',printPdfSha256:'a'.repeat(64),pages:2,copies:1,color:false,doubleSided:false}],pickupMode:'pickup',selectedTime:'2026-10-23T10:00:00+08:00'});
  await p._submitOrder(); assert.equal(creates,1);assert.ok(p.data.pendingRequest);
  const id=p.data.pendingRequest.requestId;
  const {instance:again}=load('pages/home/home.js',wx);again.restoreRequest();
  assert.equal(again.data.pendingRequest.requestId,id);await again.recoverRequest();
  assert.equal(lookups,1);assert.equal(creates,1);assert.equal(again.data.pendingRequest,null);
});
test('B7 金额严格转整数分，不接受指数或多位小数',()=>{
  const Actions=require('../../utils/order-actions');assert.equal(Actions.cents('1.23'),123);
  for(const s of ['1e2','1.001','-1','Infinity',''])assert.throws(()=>Actions.cents(s));
});
test('B7 弱网动作重试保留operationId与原revision，不自动套新价',async()=>{
  const storage={};let calls=[];
  const wx={getStorageSync:k=>storage[k],setStorageSync:(k,v)=>storage[k]=structuredClone(v),removeStorageSync:k=>delete storage[k],showToast(){},cloud:{callFunction:async o=>{calls.push(structuredClone(o));if(calls.length===1)throw Error('lost');return {result:{code:0,message:'已报告转账'}};}}};
  const {instance:p}=load('pages/orders/orders.js',wx);p.loadOrders=async()=>true;
  p.setData({orders:[{_id:'synthetic-order',revision:2,quoteVersion:1,capabilities:{canReportTransfer:true}}]});
  p.openAction({...event({id:'synthetic-order',action:'reportTransfer'})});
  p.onActionInput({...event({field:'amountCents'}),detail:{value:'1.23'}});
  await p.submitAction();assert.ok(p.data.actionDraft);const first=calls[0].data.data;
  p.data.orders[0].revision=9;p.data.orders[0].quoteVersion=3;await p.submitAction();
  assert.deepEqual(calls[1].data.data,first);assert.equal(first.expectedRevision,2);assert.equal(first.expectedQuoteVersion,1);assert.equal(first.amountCents,123);
});
test('B7 缺少服务端capabilities默认拒绝付款及修改',async()=>{
  const {instance:p}=load('pages/orders/orders.js',{cloud:{callFunction:async()=>({result:{code:0,data:[{_id:'old',status:'pending',files:[],totalPrice:1,quoteStatus:'approved',quoteVersion:1,quoteApprovedAt:'2026-01-01',quoteApprovedBy:'admin',pricePending:false,totalPriceCents:100}]}})},showToast(){}});
  await p.loadOrders();assert.equal(p.data.orders[0].canPay,false);
});
module.exports=tests;
test('B4 打开付款区必须独立重新查询单笔，不能复用点击前在途旧查询',async()=>{
  const {deferred}=require('./harness.cjs');const old=deferred();let calls=[];
  const paid={_id:'o',status:'pending',quoteVersion:2,paymentStatus:'confirmed',files:[],capabilities:{canPay:false},displayStatus:'已收款待打印'};
  const {instance:p}=load('pages/orders/orders.js',{cloud:{callFunction:async o=>{calls.push(o.data.action);if(o.data.action==='getOrder')return {result:{code:0,order:paid}};return old.promise;}},showToast(){}});
  p.loadOrders();const opening=p.openPayment(event({id:'o'}));
  old.resolve({result:{code:0,data:[{...paid,paymentStatus:'unpaid',quoteVersion:1,capabilities:{canPay:true}}]}});
  await opening;assert.ok(calls.includes('getOrder'));assert.equal(p.data.orders[0].showPayQr,false);assert.equal(p.data.orders[0].quoteVersion,2);
});
test('B7 陈旧弹窗不自动重放，显式重新确认前保持原payload',async()=>{
  const storage={};let calls=0;
  const {instance:p}=load('pages/orders/orders.js',{getStorageSync:k=>storage[k],setStorageSync:(k,v)=>storage[k]=structuredClone(v),removeStorageSync:k=>delete storage[k],showToast(){},cloud:{callFunction:async()=>{calls++;return {result:{code:-1,error:'STALE_REVISION',retryable:false,message:'订单已变化'}};}}});
  p.setData({orders:[{_id:'o',revision:0,quoteVersion:1,capabilities:{canRequestCancellation:true}}]});
  p.openAction(event({id:'o',action:'requestCancellation'}));p.onActionInput({...event({field:'reason'}),detail:{value:'合成取消原因'}});
  await p.submitAction();assert.equal(p.data.actionDraft.stale,true);await p.submitAction();assert.equal(calls,1);
});
test('B4 管理第二页编辑单在远端变化后仍能检测冲突',async()=>{
  let changed=false;let requested=[];
  const rows=Array.from({length:21},(_,i)=>({_id:'o'+i,status:'pending',revision:0,files:[{id:'f',pages:2,copies:1}],capabilities:{canPrice:true}}));
  const {instance:p}=load('pages/admin/admin.js',{cloud:{callFunction:async o=>{requested.push(o.data.data.cursor);return {result:{code:0,data:o.data.data.cursor?[{...rows[20],revision:changed?1:0}]:rows.slice(0,20),hasMore:!o.data.data.cursor,nextCursor:o.data.data.cursor?null:'second'}};}},showToast(){}});
  await p.loadOrders();await p.loadOrders(true);p.onQuoteFileInput({...event({orderid:'o20',fileid:'f',field:'editPages'}),detail:{value:'9'}});
  changed=true;requested=[];await p.loadOrders();assert.deepEqual(requested,[null,'second']);assert.equal(p.data.orders.find(o=>o._id==='o20').remoteConflict,true);
});
test('B7 存储失败时不发送资金动作，准确提示尚未发送',async()=>{
  let calls=0;const {instance:p}=load('pages/orders/orders.js',{getStorageSync(){},setStorageSync(){throw Error('full');},cloud:{callFunction(){calls++;}},showToast(){}});
  p.setData({orders:[{_id:'o',capabilities:{canRequestCancellation:true}}]});p.openAction(event({id:'o',action:'requestCancellation'}));
  p.onActionInput({...event({field:'reason'}),detail:{value:'test'}});await p.submitAction();assert.equal(calls,0);assert.match(p.data.actionDraft.error,/尚未发送/);
});
test('B7 非法金额在发送前保留输入并显示具体校验原因',async()=>{
  let calls=0;const {instance:p}=load('pages/orders/orders.js',{cloud:{callFunction(){calls++;}},showToast(){}});
  p.setData({orders:[{_id:'o',quoteVersion:1,capabilities:{canReportTransfer:true}}]});p.openAction(event({id:'o',action:'reportTransfer'}));
  p.onActionInput({...event({field:'amountCents'}),detail:{value:'1e2'}});await p.submitAction();assert.equal(calls,0);assert.equal(p.data.actionDraft.fields[0].value,'1e2');assert.match(p.data.actionDraft.error,/金额/);
});
test('B5 恢复查询失败后不依据旧not_found状态再次发送',async()=>{
 let calls=0;
 const {instance:p}=load('pages/home/home.js',{cloud:{callFunction:async()=>{calls++;throw Error('offline');}},showToast(){},showModal(){}});
 p.setData({pendingRequest:{requestId:'stable_request_0001',state:'not_found',body:{}}});await p.retryRequest();assert.equal(calls,1);
});
test('B4 点击管理重试按钮触发重新同步，不能被事件对象误判为翻页',async()=>{
 let cursor='unset';const {instance:p}=load('pages/admin/admin.js',{cloud:{callFunction:async o=>{cursor=o.data.data.cursor;return {result:{code:0,data:[],hasMore:false,nextCursor:null}};}},showToast(){}});
 p.setData({nextCursor:'second'});await p.loadOrders(event({}));assert.equal(cursor,null);
});
test('B4 同步失败保留最后成功时间、显示错误并收起旧付款码',async()=>{
 let fail=false;const {instance:p}=load('pages/orders/orders.js',{cloud:{callFunction:async()=>{if(fail)throw Error('synthetic offline');return {result:{code:0,data:[{_id:'o',status:'pending',files:[],capabilities:{canPay:true}}]}};}},showToast(){}});
 await p.loadOrders();const synced=p.data.lastSyncedAt;p.data.orders[0].showPayQr=true;fail=true;await p.loadOrders();
 assert.equal(p.data.lastSyncedAt,synced);assert.match(p.data.syncError,/offline/);assert.equal(p.data.orders[0].showPayQr,false);
});
test('B7 收起结果未知弹窗后仍有可达的原操作恢复入口',async()=>{
 const storage={};const {instance:p}=load('pages/orders/orders.js',{getStorageSync:k=>storage[k],setStorageSync:(k,v)=>storage[k]=structuredClone(v),removeStorageSync:k=>delete storage[k],cloud:{callFunction:async()=>{throw Error('lost');}},showToast(){}});
 p.setData({orders:[{_id:'o',capabilities:{canRequestCancellation:true}}]});p.openAction(event({id:'o',action:'requestCancellation'}));p.onActionInput({...event({field:'reason'}),detail:{value:'test'}});await p.submitAction();
 const id=p.data.actionDraft.pending.operationId;p.closeAction();assert.equal(p.data.pendingActionNotice,true);p.restoreAction();assert.equal(p.data.actionDraft.pending.operationId,id);
});
