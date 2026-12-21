// 实际 B 页面 → 实际 A 云函数 handlers。SDK/事务/存储是隔离合成桩，非真实云。
const assert=require('assert/strict');
const fs=require('fs');const crypto=require('crypto');const path=require('path');
const {root,load,event}=require('./harness.cjs');
const h=require('../parallel-a/harness.cjs');
function wxFor(owner,{loseCreate=false,loseAction=''}={}) {
  const storage={};let lost=false;
  return {getStorageSync:k=>storage[k],setStorageSync:(k,v)=>storage[k]=structuredClone(v),removeStorageSync:k=>delete storage[k],showToast(){},showModal(o){if(o.success)o.success({confirm:true});},stopPullDownRefresh(){},requestSubscribeMessage(o){o.complete();},
    cloud:{async callFunction(o){h.state.openid=owner;const result=await h.handler(o.name).main(o.data || {});
      if(!lost&&((loseCreate&&o.name==='createOrder'&&!o.data.action)||loseAction===o.data.action)){lost=true;throw Error('synthetic transport lost after handler result');}
      return {result};
    }}
  };
}
function page(name,owner,opts) {
  const wx=wxFor(owner,opts);const loaded=load(`pages/${name}/${name}.js`,wx);loaded.app.globalData.openid=owner;loaded.app.globalData.isAdmin=owner==='boss';loaded.instance.setData({isAdmin:owner==='boss',...(name==='admin'?{filter:'all',filterIndex:0}:{})});return {...loaded,wx};
}
async function act(p,id,action,values={}) {
  p.openAction(event({id,action}));assert(p.data.actionDraft,`missing form ${action}`);
  for(const [field,value] of Object.entries(values))p.onActionInput({...event({field}),detail:{value:String(value)}});
  await p.submitAction();assert.equal(p.data.actionDraft,null,`action ${action}: ${p.data.actionDraft && p.data.actionDraft.error}`);
}
const time=()=>require('../../utils/order-display').beijingTime(Date.now()-120000);
const tests=[];const test=(name,fn)=>tests.push([name,fn]);
test('集成门禁：A_BACKEND_READY、契约及每个源码 SHA-256 自行核对',()=>{
 console.log(require('../revamp-a/readiness.cjs').verify());
 console.log(require('../revamp-a/readiness.cjs').verifyHistorical());
});
test('真实集成：普通自取建单丢响应→重进找回→已自动定价→报告→到账→履约',async()=>{
 h.reset();const body=h.createPayload();const cred=h.state.collections.fileUploads[0];
 const home=page('home','customer',{loseCreate:true});home.instance.setData({files:body.files.map(f=>({...f,fileID:cred.fileID})),pickupMode:'pickup',selectedTime:body.pickupAt});
 await home.instance._submitOrder();assert(home.instance.data.pendingRequest);assert.equal(h.state.collections.orders.length,1);
 // 使用同一持久化存储重新创建页面，模拟退出后重进。
 const again=load('pages/home/home.js',home.wx);again.app.globalData.openid='customer';again.instance.restoreRequest();await again.instance.recoverRequest();assert.equal(again.instance.data.pendingRequest,null);
 // 自动打印版：建单即自动定价（docx 元数据 3 页 = ¥0.90），无需老板核价即可付款
 const o=h.state.collections.orders[0];assert.equal(o.quoteStatus,'approved');assert.equal(o.quoteApprovedBy,'auto');assert.equal(o.quoteVersion,1);assert.equal(o.totalPriceCents,90);
 // 免支付版：顾客端无付款码、不报转账；老板端直接免收款推进打印
 const customer=page('orders','customer').instance;await customer.loadOrders();assert.equal(customer.data.orders[0].showPayQr,false);await customer.openPayment(event({id:o._id}));assert.equal(customer.data.orders[0].showPayQr,false);
 const admin=page('admin','boss').instance;await admin.loadOrders();assert.equal(admin.data.orders[0].canConfirmFulfillment,false,'免收款订单不走核款履约');
 admin.advanceStatus(event({id:o._id}));assert.equal(o.status,'pending','opening confirmation must not start processing');assert.equal(admin.data.actionDraft.fields[0].value,'processing');await admin.submitAction();assert.equal(o.status,'processing');
});
test('真实集成：未知页数核价→零元确认，不展示码或引导零元转账',async()=>{
 h.reset();const o=h.seed({quoteStatus:'pending',quoteVersion:0,quoteApprovedAt:undefined,quoteApprovedBy:undefined,totalPrice:null,totalPriceCents:null,pricePending:true,files:[{id:'f1',name:'unknown.docx',pages:null,copies:1}]});
 const a=page('admin','boss').instance;await a.loadOrders();a.onQuoteFileInput({...event({orderid:o._id,fileid:'f1',field:'editPages'}),detail:{value:'2'}});a.onQuoteMoneyInput({...event({orderid:o._id,field:'editAdjustment'}),detail:{value:'-0.60'}});
 assert.equal(a.data.reviewFlags[o._id],false);a.onReviewChange({...event({orderid:o._id}),detail:{value:['reviewed']}});await a.recalcPrice(event({id:o._id}));assert.equal(o.totalPriceCents,0);
 await act(a,o._id,'confirmZeroPayment');const c=page('orders','customer').instance;await c.loadOrders();assert.equal(c.data.orders[0].canPay,false);assert.equal(c.data.orders[0].canReportTransfer,false);
});
test('真实集成：取消待审→撤销→重新申请→核实迟到账→批准→人工退款丢响应重试',async()=>{
 h.reset();const o=h.seed();const c=page('orders','customer').instance;await c.loadOrders();
 await act(c,o._id,'requestCancellation',{reason:'合成取消申请'});assert.equal(o.cancellation.status,'pending');assert.equal(o.status,'pending');await act(c,o._id,'withdrawCancellation');assert.equal(o.cancellation.status,'withdrawn');
 await act(c,o._id,'requestCancellation',{reason:'合成再次取消'});
 const a=page('admin','boss',{loseAction:'completeRefundTask'}).instance;await a.loadOrders();
 await act(a,o._id,'recordReceipt',{amountCents:'0.75',quoteVersion:'1',receiptKey:'ui_receipt_002',receivedAt:time(),note:'合成取消前迟到账'});
 await act(a,o._id,'approveCancellation',{retainedCents:'0',note:'合成协商不打印全退'});assert.equal(o.status,'cancelled');
 const task=o.refundTasks.find(t=>t.status==='pending');assert(task);
 a.openAction(event({id:o._id,action:'completeRefundTask'}));for(const [field,value]of Object.entries({taskId:task.id,amountCents:'0.75',refundedAt:time(),note:'合成已人工退回登记'}))a.onActionInput({...event({field}),detail:{value}});
 await a.submitAction();assert(a.data.actionDraft.pending);const op=a.data.actionDraft.pending.operationId;await a.submitAction();assert.equal(a.data.actionDraft,null);assert.equal(o.refundTasks.filter(t=>t.status==='completed').length,1);assert.equal(o.operations.filter(x=>x.id===op).length,1);
});
test('真实集成：报价变化与陈旧核价草稿、老订单身份及预约不猜日期',async()=>{
 h.reset();const o=h.seed({schemaVersion:undefined,customer:{},pickupTime:'明天 10:00',pickupAt:undefined,createdAt:new Date('2026-10-12T02:00:00Z')});
 const a=page('admin','boss').instance;await a.loadOrders();a.onQuoteFileInput({...event({orderid:o._id,fileid:'f1',field:'editCopies'}),detail:{value:'2'}});a.onReviewChange({...event({orderid:o._id}),detail:{value:['reviewed']}});
 h.state.openid='boss';const r=await h.call('mini','recalcPrice',{files:o.files,reviewed:true,deliveryFeeMode:'auto',adjustment:'0'});assert.equal(r.code,0,r.message);
 await a.loadOrders();assert.equal(a.data.orders[0].remoteConflict,true);assert.equal(a.data.reviewFlags[o._id],false);assert.match(a.data.orders[0].customerName,/未设置昵称/);assert.match(a.data.orders[0].pickupTimeStr,/日期未确认/);assert.match(a.data.orders[0].createdAtStr,/2026-10-12 10:00/);
 const c=page('orders','customer').instance;await c.loadOrders();o.quoteVersion++;await c.loadOrders();assert.match(c.data.quoteNotice,/打印状态已更新/);
});
test('真实集成：165单旧待办服务端可查、游标加载更多、完整下单日期',async()=>{
 h.reset();for(let i=0;i<165;i++)h.seed({_id:'order_'+String(i).padStart(4,'0'),financialNeedsAttention:i<25,createdAt:new Date(2026,0,1)});
 const a=page('admin','boss').instance;a.setData({filter:'financial'});await a.loadOrders();assert.equal(a.data.orders.length,20);await a.loadOrders(true);assert.equal(a.data.orders.length,25);assert(a.data.orders.some(o=>o._id==='order_0000'));
 a.setData({filter:'all',orderIdSearch:'order_0000',orders:[]});a._pageDepth=1;await a.loadOrders();assert.equal(a.data.orders.length,1);assert.equal(a.data.orders[0]._id,'order_0000');
});
module.exports=tests;
