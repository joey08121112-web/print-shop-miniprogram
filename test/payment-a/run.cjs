// Current source -> real local handlers, with isolated SDK/storage only. No funds or cloud writes.
const assert=require('node:assert/strict');
const h=require('../parallel-a/harness.cjs');
const {load,event}=require('../parallel-b/harness.cjs');
const {web}=require('../revamp-c/harness.cjs');
const tests=[];const test=(name,fn)=>tests.push([name,fn]);
const receipt=(extra={})=>({amountCents:75,quoteVersion:1,receiptKey:'payment_a_fact_001',receivedAt:new Date(Date.now()-60000).toISOString(),note:'本地合成：已核对本单备注、付款人及到账时间，无真实收款',...extra});
function setupWeb(){const w=web();w.ctx.bridge=async(a,p)=>h.handler('adminApi').main({token:await h.adminSession(),action:a,payload:p});w.ev("callAdminApi=async(a,p)=>{const r=await bridge(a,p);if(r.code!==0)throw Object.assign(Error(r.message),r);return r}");return w;}
function adminClient({lose=false,storage={}}={}){let lost=false;return{storage,wx:{getStorageSync:k=>storage[k],setStorageSync:(k,v)=>storage[k]=structuredClone(v),removeStorageSync:k=>delete storage[k],showToast(){},cloud:{async callFunction(q){h.state.openid='boss';const result=await h.handler(q.name).main(q.data);if(lose&&!lost&&q.data.action==='confirmReceipt'){lost=true;throw Error('synthetic committed response loss')}return{result};}}}};}
async function mini(client){const {instance:p,app}=load('pages/admin/admin.js',client.wx);app.globalData.openid='boss';app.globalData.isAdmin=true;p.setData({isAdmin:true});await p.loadOrders();return p;}
for(const route of ['mini','web'])test(route+' no customer report: atomic receipt and confirmation; replay does not duplicate',async()=>{
 h.reset();const o=h.seed();h.state.openid='boss';const before=await h.query(route,'queryAllOrders',{filter:'pending'});assert.equal(before.data.length,1);assert.equal(before.data[0].capabilities.canConfirmReceipt,true);
 const fields=receipt({operationId:'payment_a_atomic_'+route});const r=await h.call(route,'confirmReceipt',fields);assert.equal(r.code,0,r.message);assert.equal(o.receipts.length,1);assert.equal(o.transferReports.length,0);assert.equal(o.paymentStatus,'confirmed');assert.equal(o.status,'pending');assert.equal(r.order.capabilities.canAdvance,true);assert.equal(r.order.capabilities.canConfirmReceipt,false);assert.equal(o.fulfillmentConfirmation.quoteVersion,1);
 assert.equal((await h.call(route,'confirmReceipt',fields)).replayed,true);assert.equal(o.receipts.length,1);
 assert.notEqual((await h.call(route,'confirmReceipt',receipt({receiptKey:'payment_a_second_001'}))).code,0);assert.equal(o.receipts.length,1);
});
test('customer cannot confirm receipt',async()=>{h.reset();const o=h.seed();assert.equal((await h.call('mini','confirmReceipt',receipt())).error,'FORBIDDEN');assert.equal(o.receipts,undefined);});
test('amount, quote, cancellation, reports, existing funds and invalid facts cannot partially commit',async()=>{
 const cases=[{p:{amountCents:50}},{p:{amountCents:100}},{p:{quoteVersion:0}},{p:{receivedAt:new Date(Date.now()+86400000).toISOString()}},{p:{receiptKey:'bad'}},{p:{note:''}},{order:{cancellation:{status:'pending',id:'cancel_001'}}},{order:{status:'cancelled'}},{order:{totalPriceCents:0,totalPrice:0}},{order:{transferReports:[{id:'old_report',status:'pending',amountCents:75}]}},{order:{receipts:[{id:'prior',receiptKey:'prior_receipt',amountCents:25,quoteVersion:1}]}},{order:{schemaVersion:undefined}}];
 for(const scenario of cases){h.reset();const o=h.seed(scenario.order);h.state.openid='boss';const before=structuredClone(o);const r=await h.call('mini','confirmReceipt',receipt(scenario.p));assert.notEqual(r.code,0,JSON.stringify(scenario));assert.deepEqual(o,before,'rejected action modified order');}
});
test('concurrent revision or quote change refuses confirmation',async()=>{
 for(const stale of [{expectedRevision:1},{expectedQuoteVersion:2}]){h.reset();const o=h.seed();h.state.openid='boss';const r=await h.call('web','confirmReceipt',receipt(stale));assert.match(r.error,/STALE/);assert.equal(o.receipts,undefined);}
});
test('transaction update failure rolls back receipt and confirmation together',async()=>{h.reset();h.seed();h.state.openid='boss';h.state.fault='order-after-update';assert.notEqual((await h.call('mini','confirmReceipt',receipt())).code,0);const o=h.state.collections.orders[0];assert.equal(o.paymentStatus,'unpaid');assert.equal(o.receipts,undefined);});
test('ordinary pending orders appear in default mini and web worktables without a report',async()=>{
 h.reset();h.seed();const p=await mini(adminClient());assert.equal(p.data.filter,'pending');assert.equal(p.data.orders.length,1);assert(p.data.orders[0].adminActions.some(a=>a.action==='confirmReceipt'));const w=setupWeb();assert.equal(w.ev('statusFilter'),'pending');await w.ev('loadOrders()');assert.equal(w.ev('orders.length'),1);w.ev("openFinanceModal('order1')");assert.equal(w.ev('financeDraft.op'),'confirmReceipt');assert.equal(w.el('finance_amount').value,'');assert.match(w.el('financeHistory').innerHTML,/ORDER1|order1/);
});
test('mini atomic confirmation recovers a lost response under the same operation identity',async()=>{
 h.reset();const o=h.seed();const client=adminClient({lose:true}),p=await mini(client);p.openAction(event({id:o._id,action:'confirmReceipt'}));assert(p.data.actionDraft);assert.equal(p.data.actionDraft.fields.find(f=>f.key==='amountCents').value,'');assert(!p.data.actionDraft.fields.some(f=>['quoteVersion','reportId'].includes(f.key)));
 const facts=receipt();for(const field of p.data.actionDraft.fields)p.onActionInput({...event({field:field.key}),detail:{value:field.key==='amountCents'?'0.75':field.key==='receivedAt'?require('../../utils/order-display').beijingTime(facts.receivedAt):facts[field.key]}});
 await p.submitAction();assert(p.data.actionDraft.pending);const id=p.data.actionDraft.pending.operationId;assert.equal(o.receipts.length,1);assert.equal(o.paymentStatus,'confirmed');const again=await mini(adminClient({storage:client.storage}));again.restoreAction();assert.equal(again.data.actionDraft.pending.operationId,id);await again.submitAction();assert.equal(again.data.actionDraft,null);assert.equal(o.receipts.length,1);assert.equal(o.operations.length,1);
});
test('web atomic confirmation recovers a lost response without duplicate receipt',async()=>{
 h.reset();const o=h.seed(),w=setupWeb();await w.ev('loadOrders()');w.ev("originalBridge=bridge;lost=false;bridge=async(a,p)=>{const r=await originalBridge(a,p);if(!lost&&p?.op==='confirmReceipt'){lost=true;throw Error('synthetic response loss')}return r};openFinanceModal('order1')");
 for(const[k,v]of Object.entries({amount:'0.75',receiptKey:'payment_a_web_001',receivedAt:'2026-10-26T09:00',note:receipt().note}))w.el('finance_'+k).value=v;
 await w.ev('saveFinance()');assert(w.ev('financeDraft.pending'));assert.equal(o.receipts.length,1);const id=w.ev('financeDraft.pending.operationId');w.ev("closeFinanceModal();openFinanceModal('order1')");assert.equal(w.ev('financeDraft.pending.operationId'),id);await w.ev('saveFinance()');assert.equal(w.ev('financeDraft'),null);assert.equal(o.receipts.length,1);assert.equal(o.paymentStatus,'confirmed');
});
test('short-code lookup finds old orders across 100 rows, preserves collisions, and scopes cursors',async()=>{
 h.reset();for(let i=0;i<125;i++)h.seed({_id:'new_'+String(i).padStart(8,'0')});h.seed({_id:'a_ABC123',status:'cancelled'});h.seed({_id:'b_abc123',paymentStatus:'confirmed'});h.state.openid='boss';
 for(const route of ['mini','web']){const r=await h.query(route,'queryAllOrders',{filter:'pending',orderCode:'abc123',limit:1});assert.equal(r.data.length,1);assert.equal(r.hasMore,true);const next=await h.query(route,'queryAllOrders',{filter:'pending',orderCode:'ABC123',limit:1,cursor:r.nextCursor});assert.equal(next.data.length,1);assert.notEqual(r.data[0]._id,next.data[0]._id);assert.equal(next.hasMore,false);assert.notEqual((await h.query(route,'queryAllOrders',{filter:'pending',orderCode:'XYZ123',cursor:r.nextCursor})).code,0);}
 h.state.openid='customer';const own=await h.handler('updateOrder').main({action:'queryOwnOrders',data:{orderCode:'ABC123'}});assert.equal(own.data.length,2);h.state.openid='boss';assert.notEqual((await h.query('mini','queryAllOrders',{orderCode:'*'})).code,0);
});
test('customer payment page never sends a report; clipboard success and failure stay truthful',async()=>{
 h.reset();h.seed({_id:'order_ABC123'});const {instance:p,app}=load('pages/order-payment/order-payment.js',{setClipboardData:o=>o.fail(),showToast:o=>{p.lastToast=o.title}});app.globalData.openid='customer';p.setData({order:{orderIdShort:'ABC123'}});p.copyTransferReference();assert.match(p.lastToast,/手动|复制失败/);
 const fs=require('node:fs'),page=fs.readFileSync('pages/order-payment/order-payment.wxml','utf8');assert(!page.includes('data-action="reportTransfer"'));assert.match(page,/不用.*确认|无需.*确认/);assert.match(page,/copyTransferReference/);
});
test('returning from another page revalidates the same quote without an extra confirmation',async()=>{
 h.reset();h.seed();const {instance:p,app}=load('pages/order-payment/order-payment.js',{cloud:{callFunction:async q=>{h.state.openid='customer';return{result:await h.handler(q.name).main(q.data)};}}});app.globalData.openid='customer';p.onLoad({id:'order1'});await p.loadOrders();assert.equal(p.data.paymentFresh,true);p.onHide();assert.equal(p.data.paymentFresh,false);p.onShow();await p.loadOrders();assert.equal(p.data.paymentFresh,true);p.onHide();
});
test('short-code search is wired through both owner clients and does not expose other customers',async()=>{
 h.reset();h.seed({_id:'old_A1B2C3'});h.seed({_id:'other_A1B2C3',_openid:'other-customer'});const p=await mini(adminClient());p.setData({orderIdSearch:'a1b2c3'});await p.loadOrders();assert.equal(p.data.orders.length,2);const w=setupWeb();w.el('exactOrderId').value='a1b2c3';await w.ev('lookupOrder()');assert.equal(w.ev('orders.length'),2);h.state.openid='customer';const own=await h.handler('updateOrder').main({action:'queryOwnOrders',data:{orderCode:'A1B2C3'}});assert.equal(own.data.length,1);assert.equal(own.data[0]._id,'old_A1B2C3');
});
test('cancelled order with late payment still uses existing manual refund path',async()=>{h.reset();const o=h.seed({quoteApprovedBy:'auto'});assert.equal((await h.call('mini','requestCancellation',{reason:'本地合成取消'})).order.status,'cancelled');h.state.openid='boss';assert.equal((await h.call('mini','recordReceipt',receipt())).code,0);assert.equal(o.refundTasks.length,1);assert.equal(o.refundTasks[0].amountCents,75);assert.notEqual(o.paymentStatus,'confirmed');});
(async()=>{let failed=0;for(const[n,f]of tests)try{await f();console.log('PASS',n)}catch(e){failed++;console.error('FAIL',n,e.stack)}console.log(JSON.stringify({passed:tests.length-failed,failed,evidence:'Current source and real local handlers with isolated SDK/storage. No cloud, funds or physical printing.'}));if(failed)process.exitCode=1;})();
