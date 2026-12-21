// Actual webpage + actual handlers; only DB/storage/SDK/transport isolated.
const assert=require('node:assert/strict'),{web}=require('./harness.cjs'),h=require('../parallel-a/harness.cjs'),{load,event}=require('../parallel-b/harness.cjs');
const tests=[];const test=(n,f)=>tests.push([n,f]);
const when='2026-10-22T10:00';
function setup(){const w=web();w.ctx.bridge=async(a,p)=>h.handler('adminApi').main({token:await h.adminSession(),action:a,payload:p});w.ev("callAdminApi=async(a,p)=>{const r=await bridge(a,p);if(r.code!==0)throw Object.assign(Error(r.message),r);return r};statusFilter='all'");return w;}
function fill(w,values){for(const [k,v]of Object.entries(values))w.el('finance_'+k).value=v;}
async function execute(w,id,op,values={}){w.ev(`openFinanceModal(${JSON.stringify(id)});changeFinanceAction(${JSON.stringify(op)})`);fill(w,values);await w.ev('saveFinance()');assert.equal(w.ev('financeDraft'),null,w.el('financeError').textContent);}
test('P18/P19 actual creation -> receipt committed/lost -> reopen same receipt (idempotent) -> offline direct delivery',async()=>{
 h.reset();const r=await h.handler('createOrder').main(h.createPayload());assert.equal(r.code,0,r.message);const o=h.state.collections.orders[0];assert.equal(o.quoteApprovedBy,'auto');
 h.state.openid='customer';assert.equal((await h.call('mini','reportTransfer',{amountCents:90,quoteVersion:1},o._id)).code,0);
 const w=setup();await w.ev('loadOrders()');w.ctx.id=o._id;
 w.ev("globalThis.realBridge=bridge;globalThis.lost=false;bridge=async(a,p)=>{const r=await realBridge(a,p);if(!lost && p?.op==='recordReceipt'){lost=true;throw Error('injected response loss after receipt commit')}return r};openFinanceModal(id)");
 assert.equal(w.el('finance_amount').value,'');fill(w,{amount:'0.9',quoteVersion:'1',receiptKey:'synthetic_C_receipt_01',receivedAt:when,reportId:o.transferReports[0].id,note:'本地合成核对到账，未发生真实转账'});await w.ev('saveFinance()');
 assert.equal(o.receipts.length,1);assert.equal(o.paymentStatus,'unpaid');const op=w.ev('financeDraft.pending.operationId');w.ev('closeFinanceModal();openFinanceModal(id)');assert.equal(w.ev('financeDraft.pending.operationId'),op);await w.ev('saveFinance()');assert.equal(w.ev('financeDraft'),null);assert.equal(o.receipts.length,1);
 // 免支付版 offline 单不设履约确认闸门：默认动作保持到账登记，收款事实登记后可直接推进状态。
 w.ev("openFinanceModal(id)");assert.equal(w.ev('financeDraft.op'),'recordReceipt','免收款单无履约确认动作');assert.equal(w.ev('orders.find(x=>x._id===id).capabilities.canConfirmFulfillment'),false);
 for(const next of ['processing','ready','delivered']){w.ctx.next=next;await w.ev("orderAction(id,'advanceStatus',next)");assert.equal(o.status,next)}
});
test('P21 zero-total uses dedicated action, creates no receipt',async()=>{h.reset();const o=h.seed({totalPriceCents:0,totalPrice:0});const w=setup();await w.ev('loadOrders()');w.ev("openFinanceModal('order1')");assert.equal(w.ev('financeDraft.op'),'confirmZeroPayment');await w.ev('saveFinance()');assert.equal(o.paymentStatus,'confirmed');assert.equal(o.receipts.length,0)});
test('P23/P24 actual cancellation and late receipt generate refund; lost refund response never repeats amount',async()=>{
 h.reset();const o=h.seed();h.state.openid='customer';assert.equal((await h.call('mini','requestCancellation',{reason:'本地合成取消'})).code,0);const w=setup();await w.ev('loadOrders()');
 await execute(w,'order1','approveCancellation',{cancellationId:o.cancellation.id,retained:'0',note:'合成协商取消，尚未开始处理'});assert.equal(o.status,'cancelled');
 await execute(w,'order1','recordReceipt',{amount:'0.75',quoteVersion:'1',receiptKey:'synthetic_late_01',receivedAt:when,note:'合成取消后迟到账登记'});assert.equal(o.refundTasks.length,1);
 w.ev("globalThis.realBridge=bridge;globalThis.lostRefund=false;bridge=async(a,p)=>{const r=await realBridge(a,p);if(!lostRefund && p?.op==='completeRefundTask'){lostRefund=true;throw Error('injected lost refund response')}return r};openFinanceModal('order1');changeFinanceAction('completeRefundTask')");fill(w,{taskId:o.refundTasks[0].id,amount:'0.75',refundedAt:when,note:'仅合成线下退款登记，未发生真实退款'});await w.ev('saveFinance()');assert(w.ev('financeDraft.pending'));await w.ev('saveFinance()');assert.equal(o.refundTasks.filter(t=>t.status==='completed').length,1);assert.equal(o.receipts.length,1);
});
test('P20/P25 old unknown money stays unknown; short/over/old quote cannot open production',async()=>{
 for(const cents of [50,100]){h.reset();h.seed();h.state.openid='boss';assert.equal((await h.call('mini','recordReceipt',{amountCents:cents,quoteVersion:1,receiptKey:'synthetic_difference',receivedAt:when+':00+08:00',note:'合成差额登记'})).code,0);const w=setup();await w.ev('loadOrders()');assert.equal(w.ev('orders[0].capabilities.canAdvance'),false);assert(!w.ev('renderOrderCard(orders[0],0,false)').includes('onclick="smartOpen('));}
 h.reset();h.seed({schemaVersion:undefined,status:'processing',paymentStatus:'confirmed',totalPrice:undefined,totalPriceCents:undefined});const w=setup();await w.ev('loadOrders()');assert.equal(w.ev('orders[0].financialSummary.known'),false);assert.match(w.ev('renderFinanceSummary(orders[0])'),/实际到账金额未知/);
});
test('P27 actual handler finds old todo beyond100; mini loaded second page survives refresh',async()=>{
 h.reset();for(let i=0;i<165;i++)h.seed({_id:'order_'+String(i).padStart(4,'0'),financialNeedsAttention:i<25});
 const w=setup();w.ev("statusFilter='financial'");await w.ev('loadOrders()');assert.equal(w.ev('orders.length'),25);assert(w.ev("orders.some(o=>o._id==='order_0000')"));
 const {instance:p,app}=load('pages/admin/admin.js',{cloud:{callFunction:async q=>{h.state.openid='boss';return {result:await h.handler(q.name).main(q.data)}}},showToast(){}});app.globalData.isAdmin=true;p.setData({isAdmin:true,filter:'financial'});await p.loadOrders();await p.loadOrders(true);assert.equal(p.data.orders.length,25);await p.loadOrders();assert.equal(p.data.orders.length,25);p.onHide();
});
test('P28 actual handlers deny customer admin query and other order file access',async()=>{h.reset();h.seed();h.state.openid='stranger';const r=await h.handler('updateOrder').main({action:'queryAllOrders',data:{filter:'all'}});assert.notEqual(r.code,0);assert.notEqual((await h.handler('updateOrder').main({action:'getOrderFileUrl',orderId:'order1',data:{fileID:'cloud://test/other.pdf'}})).code,0);assert.notEqual((await h.handler('adminApi').main({secretKey:'wrong-synthetic',action:'queryOrders'})).code,0)});
(async()=>{let failed=0;for(const [n,f]of tests)try{await f();console.log('PASS',n)}catch(e){failed++;console.error('FAIL',n,e.stack)}console.log(JSON.stringify({passed:tests.length-failed,failed,evidence:'actual web/mini scripts -> actual local handlers + isolated SDK/database; no real funds/cloud'}));if(failed)process.exitCode=1})();
