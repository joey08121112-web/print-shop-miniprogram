const assert=require('node:assert/strict');const {load,event,deferred}=require('../parallel-b/harness.cjs');
const tests=[];const test=(n,f)=>tests.push([n,f]);const f={id:'f',name:'本地隔离.pdf',pages:21,copies:1,color:false,doubleSided:true,uploadId:'test-upload',printPdfSha256:'a'.repeat(64),fileID:'test-only',detectStatus:'ready',pageCountSource:'content',pageCountVerified:true};
test('P09 配送阈值与两个文件独立起印',()=>{
 const {instance:p}=load('pages/home/home.js');p.setData({pickupMode:'delivery',files:[{...f,pages:39,doubleSided:false}]});p.recalculateTotal();assert.equal(p.data.totalPrice,11.7);
 p.setData({files:[{...f,pages:40,doubleSided:false}]});p.recalculateTotal();assert.equal(p.data.totalPrice,12);
 p.setData({pickupMode:'pickup',files:[{...f,pages:1},{...f,id:'g',pages:1}]});p.recalculateTotal();assert.equal(p.data.totalPrice,.6);assert.equal(p.data.files.reduce((n,f)=>n+f.summary.totalSheets,0),2);
});
test('P13 重复识别点击去重；解析中删除不复活文件',async()=>{
 const d=deferred();let calls=0;const {instance:p}=load('pages/home/home.js',{cloud:{callFunction(){calls++;return d.promise;}}});p.setData({files:[f]});const a=p.retryFile(event({id:'f'}));p.retryFile(event({id:'f'}));await new Promise(r=>setImmediate(r));assert.equal(calls,1);p.removeFile(event({id:'f'}));d.resolve({result:{code:0,pages:21,pageCountSource:'content',pageCountVerified:true}});await a;assert.equal(p.data.files.length,0);
});
test('P14 自动恢复与手动恢复并发共用一次找回',async()=>{
 const d=deferred();let reads=0;const storage={'milo_pending_order_v1_synthetic-user':{requestId:'stable-order-123',body:{files:[],pickupAt:'2026-10-27T10:00:00+08:00'},state:'unknown'}};
 const {instance:p}=load('pages/home/home.js',{getStorageSync:k=>storage[k],setStorageSync:(k,v)=>storage[k]=v,removeStorageSync:k=>delete storage[k],showToast(){},navigateTo(){},cloud:{callFunction(){reads++;return d.promise;}}});
 p.onLoad();const manual=p.recoverRequest();assert.equal(reads,1);d.resolve({result:{code:0,state:'succeeded',orderId:'synthetic'}});await manual;assert.equal(p.data.pendingRequest,null);
});
test('P16 持久化建单身份失败时不发送，原草稿保留',async()=>{
 let creates=0;const {instance:p}=load('pages/home/home.js',{setStorageSync(){throw Error('full');},showToast(){},showModal(){},requestSubscribeMessage(o){o.complete();},cloud:{callFunction(){creates++;}}});
 p.setData({files:[f],pickupMode:'pickup',selectedTime:require('../../utils/appointment').slots()[0].value});await p._submitOrder();assert.equal(creates,0);assert.equal(p.data.files.length,1);assert.equal(p.data.pendingRequest,null);
});
test('P31 免支付版付款页只读：码不立起，同步失败与重核后同样收起',async()=>{
 let revision=0,fail=false;const {instance:p}=load('pages/order-payment/order-payment.js',{cloud:{callFunction:async()=>{if(fail)throw Error('offline');return {result:{code:0,order:{_id:'o',revision,quoteVersion:revision+1,files:[],capabilities:{canPay:true},totalPriceCents:425}}};}}});p.onLoad({id:'o'});await p.loadOrders();assert.equal(p.data.paymentFresh,false,'免支付版不再立起付款码');await p.verifyPayment();assert.equal(p.data.paymentFresh,false);fail=true;await p.loadOrders();assert(p.data.syncError);fail=false;await p.loadOrders();assert.equal(p.data.paymentFresh,false);
});
test('P27 刷新保持已加载页；游标50+旧订单不会消失',async()=>{
 let calls=[];const {instance:p}=load('pages/orders/orders.js',{cloud:{callFunction:async o=>{calls.push(o.data.data.cursor);const second=o.data.data.cursor;return {result:{code:0,data:[{_id:second?'old':'new',status:second?'delivered':'pending',files:[],capabilities:{}}],hasMore:!second,nextCursor:second?null:'cursor-two'}};}}});await p.loadOrders();await p.loadMore();assert.equal(p.data.orders.length,2);calls=[];await p.loadOrders();assert.equal(p.data.orders.length,2);assert.deepEqual(calls,[null,'cursor-two']);p.selectFilter(event({filter:'all'}));assert(p.data.visibleOrders.some(o=>o._id==='old'));
});
test('实际预览使用有权访问的最终PDF，原生预览失败可重试',async()=>{
 let opened;const hash='a'.repeat(64);const {instance:p,app}=load('pages/print-preview/print-preview.js',{
  cloud:{callFunction:async()=>({result:{code:0,url:'https://synthetic.invalid/final.pdf',printPdfSha256:hash}})},
  downloadFile:o=>o.success({statusCode:200,tempFilePath:'/actual-final.pdf'}),openDocument(o){opened=o.filePath;o.fail();}
 });app.globalData.printPreviewFile={name:'local.docx',uploadId:'synthetic',printPdfSha256:hash,path:'/source.docx'};p.onLoad();await p.openPreview();assert.equal(opened,'/actual-final.pdf');assert.match(p.data.previewError,/无法打开打印 PDF/);assert.equal(p.data.opening,false);
});
module.exports=tests;
if(require.main===module)(async()=>{let failed=0;for(const[n,f]of tests){try{await f();console.log('PASS',n);}catch(e){failed++;console.error('FAIL',n,e.stack);}}console.log(`${tests.length-failed}/${tests.length} edge passed`);process.exitCode=failed?1:0;})();
