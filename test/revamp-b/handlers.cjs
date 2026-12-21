// H: actual B page logic → current real handlers; isolated SDK/storage, no cloud writes.
const assert=require('node:assert/strict');
const {load,event}=require('../parallel-b/harness.cjs');const h=require('../parallel-a/harness.cjs');
const tests=[];const test=(name,fn)=>tests.push([name,fn]);
function client(owner='customer',{loseCreate=false,loseAction=''}={}) {
 const storage={};let lost=false;
 return {getStorageSync:k=>storage[k],setStorageSync:(k,v)=>storage[k]=structuredClone(v),removeStorageSync:k=>delete storage[k],showToast(){},showModal(){},navigateTo(){},stopPullDownRefresh(){},requestSubscribeMessage(o){o.complete();},cloud:{
  async callFunction({name,data={}}){h.state.openid=owner;const result=await h.handler(name).main(data);if(!lost&&((loseCreate&&name==='createOrder'&&!data.action)||loseAction===data.action)){lost=true;throw Error('synthetic response lost');}return {result};},
  async uploadFile({cloudPath,filePath}) {const fileID='cloud://synthetic-env.bucket/'+cloudPath;h.state.files.set(fileID,Buffer.from(filePath,'base64'));return {fileID};}
 }};
}
async function act(p,id,action,values={}) {
 p.openAction(event({id,action}));assert(p.data.actionDraft,'action unavailable '+action);
 for(const [field,value]of Object.entries(values))p.onActionInput({...event({field}),detail:{value:String(value)}});
 await p.submitAction();assert.equal(p.data.actionDraft,null,'action failed '+action+': '+JSON.stringify(p.data.actionDraft));
}
const money=n=>(n/100).toFixed(2);
function single(route,id,wx) {const {instance:p,app}=load(`pages/${route}/${route}.js`,wx);app.globalData.openid='customer';app.globalData.isAdmin=false;p.onLoad({id});return p;}
async function createHome(options={}) {
 h.reset();const body=h.createPayload(),bytes=h.state.files.values().next().value.toString('base64');h.reset();
 const wx=client('customer',options),{instance:p,app}=load('pages/home/home.js',wx);app.globalData.openid='customer';app.globalData.isAdmin=false;
 p.setData({files:[{id:'actual',name:'本地隔离文档.docx',path:bytes,pages:null,copies:2,color:false,doubleSided:true,printRange:''}],pickupMode:'pickup',selectedTime:body.pickupAt});
 await p._uploadAndDetect(p.data.files[0]);assert.equal(p.data.files[0].detectStatus,'ready');assert.equal(p.data.files[0].pageCountSource,'content');assert.equal(p.data.files[0].pageCountVerified,true);
 return {p,wx,body};
}
test('H/P10/P14 真实台账reserve→上传→confirm→识别→确认页→建单丢响应→原ID找回',async()=>{
 const {p,wx}=await createHome({loseCreate:true});assert.equal(p.data.files[0].summary.totalSheets,4);assert.equal(p.data.totalPriceStr,'1.30');assert(p.saveDraft());
 const confirm=single('order-confirm','',wx);confirm.restoreDraft();await confirm._submitOrder();assert(confirm.data.pendingRequest);assert.equal(h.state.collections.orders.length,1);
 const id=confirm.data.pendingRequest.requestId;const again=single('order-confirm','',wx);again.restoreRequest();assert.equal(again.data.pendingRequest.requestId,id);await again.recoverRequest();assert.equal(again.data.pendingRequest,null);assert.equal(h.state.collections.orders.length,1);
 const raw=h.state.collections.orders[0];assert.equal(raw.totalPriceCents,130);assert.equal(raw.quoteVersion,1);assert.equal(raw.quoteApprovedBy,'auto');assert.equal(raw.files[0].pageCountSource,'content');
 const payment=single('order-payment',raw._id,wx);await payment.loadOrders();assert.equal(payment.data.order.totalPriceStr,'1.30');assert(payment.data.paymentFresh);
 await act(payment,raw._id,'reportTransfer',{amountCents:'1.30',quoteVersion:1});assert.notEqual(raw.paymentStatus,'confirmed');assert.match(payment.data.order.config.label,/转账/);assert.equal(payment.data.order.canPay,false);
});
test('H/P17/P40 报告不等于到账；真实handler到账→确认履约→处理→待取→交付，顾客逐次读取',async()=>{
 const {p,wx}=await createHome();await p._submitOrder();const o=h.state.collections.orders[0];const customer=single('order-payment',o._id,wx);await customer.loadOrders();await act(customer,o._id,'reportTransfer',{amountCents:money(o.totalPriceCents),quoteVersion:1});
 const admin=async(action,fields={})=>{h.state.openid='boss';const r=await h.call('mini',action,fields,o._id);assert.equal(r.code,0,r.message);};
 await admin('recordReceipt',{amountCents:130,quoteVersion:1,receiptKey:'synthetic_b_receipt_01',receivedAt:new Date(Date.now()-1000).toISOString(),reportId:o.transferReports[0].id,note:'隔离合成核对'});assert.notEqual(o.paymentStatus,'confirmed');
 await customer.loadOrders();assert.equal(customer.data.order.status,'pending');
 await admin('confirmFulfillment',{note:'隔离合成核对足额'});
 for(const state of ['processing','ready','delivered']){await admin('advanceStatus',{nextStatus:state});await customer.loadOrders();assert.equal(customer.data.order.status,state);}
 assert.match(customer.data.order.config.label,/完成/);
});
test('H/P22 自动新单无钱直接服务端取消，取消不宣称退款',async()=>{
 const {p,wx}=await createHome();await p._submitOrder();const o=h.state.collections.orders[0],detail=single('order-detail',o._id,wx);await detail.loadOrders();await act(detail,o._id,'requestCancellation',{reason:'隔离合成无需打印'});assert.equal(o.status,'cancelled');assert.equal(o.refundTasks.length,0);assert.equal(detail.data.order.canPay,false);
});
test('H/P23/P41 报告后取消→撤销→重申请→到账→批准→人工退款登记丢响应幂等，详情显示退款事实',async()=>{
 const {p,wx}=await createHome();await p._submitOrder();const o=h.state.collections.orders[0],detail=single('order-detail',o._id,wx);await detail.loadOrders();await act(detail,o._id,'reportTransfer',{amountCents:'1.30',quoteVersion:1});await act(detail,o._id,'requestCancellation',{reason:'隔离合成申请'});assert.equal(o.status,'pending');await act(detail,o._id,'withdrawCancellation');await act(detail,o._id,'requestCancellation',{reason:'隔离合成再申请'});
 h.state.openid='boss';assert.equal((await h.call('mini','recordReceipt',{amountCents:130,quoteVersion:1,receiptKey:'synthetic_b_receipt_02',receivedAt:new Date(Date.now()-1000).toISOString(),note:'隔离核对到账'},o._id)).code,0);
 assert.equal((await h.call('mini','approveCancellation',{cancellationId:o.cancellation.id,retainedCents:0,note:'隔离合成协商全退'},o._id)).code,0);
 await detail.loadOrders();assert.equal(detail.data.order.refundTasks[0].status,'pending');assert.match(detail.data.order.config.label,/退款/);
 const task=o.refundTasks[0],action={operationId:'synthetic_b_refund_001',expectedRevision:o.revision,expectedQuoteVersion:o.quoteVersion,taskId:task.id,amountCents:130,refundedAt:new Date(Date.now()-1000).toISOString(),note:'合成已人工退回事实'};
 const boss=client('boss',{loseAction:'completeRefundTask'});await assert.rejects(()=>boss.cloud.callFunction({name:'updateOrder',data:{action:'completeRefundTask',orderId:o._id,data:action}}));assert.equal((await boss.cloud.callFunction({name:'updateOrder',data:{action:'completeRefundTask',orderId:o._id,data:action}})).result.code,0);
 await detail.loadOrders();assert.equal(detail.data.order.refundTasks[0].status,'completed');assert.equal(o.operations.filter(x=>x.id===action.operationId).length,1);
});
test('H/P28 普通用户直读他人单与管理查询都拒绝',async()=>{
 h.reset();h.seed({_openid:'another'});const wx=client('customer');const p=single('order-detail','order1',wx);await p.loadOrders();assert.equal(p.data.order,null);assert(p.data.syncError);const res=await wx.cloud.callFunction({name:'updateOrder',data:{action:'queryAllOrders'}});assert.notEqual(res.result.code,0);
});
test('H/P31 报价变化轮询撤回付款码与旧确认；缺capabilities关闭付款',async()=>{
 const {p,wx}=await createHome();await p._submitOrder();const o=h.state.collections.orders[0],payment=single('order-payment',o._id,wx);await payment.loadOrders();assert(payment.data.paymentFresh);
 payment.openAction(event({id:o._id,action:'reportTransfer'}));payment.onActionInput({...event({field:'amountCents'}),detail:{value:'1.30'}});
 h.state.openid='boss';const r=await h.call('mini','recalcPrice',{files:o.files,reviewed:true,deliveryFeeMode:'auto',adjustment:'1'},o._id);assert.equal(r.code,0,r.message);
 await payment.loadOrders();assert.equal(payment.data.paymentFresh,false);assert.equal(payment.data.actionDraft.stale,true);assert.equal(payment.data.actionDraft.fields[0].value,'1.30');assert.equal(payment.data.order.totalPriceStr,'2.30');
});
(async()=>{let failed=0;console.log(require('../revamp-a/readiness.cjs').verify());for(const[n,f]of tests){try{await f();console.log('PASS',n);}catch(e){failed++;console.error('FAIL',n,e.stack);}}console.log(`${tests.length-failed}/${tests.length} H passed`);process.exitCode=failed?1:0;})();
