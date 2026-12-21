const assert=require('node:assert/strict'),fs=require('node:fs');
const {load,event}=require('../parallel-b/harness.cjs');
const tests=[];const test=(name,fn)=>tests.push([name,fn]);
const file={id:'f',name:'课程资料.pdf',pages:21,copies:1,color:false,doubleSided:true,uploadId:'test-upload',printPdfSha256:'a'.repeat(64),fileID:'test-only',pageCountSource:'content',pageCountVerified:true};
test('P42 四项导航（含缩印）、非tab管理和全部顾客路由',()=>{
 const app=require('../../app.json');assert.deepEqual(app.tabBar.list.map(t=>t.text),['打印','缩印','记录','我的']);
 for(const p of ['suoyin','mine','print-preview','order-detail'])assert(app.pages.includes(`pages/${p}/${p}`),'页面未注册: '+p);
 assert(!app.pages.includes('pages/order-confirm/order-confirm'),'免支付版不再注册确认页');
 assert(!app.pages.includes('pages/order-payment/order-payment'),'免支付版不再注册付款页');
 assert(!app.tabBar.list.some(t=>t.pagePath.includes('admin')));
});
test('P01/P02 首页使用共享摘要：21页双面两份22张850分',()=>{
 const {instance:p}=load('pages/home/home.js');const f=p.recomputeFile({...file,copies:2});assert.equal(f.summary.totalSheets,22);assert.equal(f.summary.priceCents,660);assert.equal(f.priceStr,'6.60');
});
test('P13 选文件默认黑白双面，所有类型经真实识别入口',async()=>{
 const calls=[];const {instance:p}=load('pages/home/home.js',{chooseMessageFile(o){o.success({tempFiles:[{name:'photo.png',path:'/test.png',size:5},{name:'test.pdf',path:'/test.pdf',size:5}]});}});
 p._uploadAndDetect=f=>{calls.push(f);};p.chooseFile();assert.equal(p.data.files.length,2);assert(p.data.files.every(f=>f.doubleSided && !f.color));assert.equal(calls.length,2);assert(p.data.files.every(f=>f.pages===null));
});
test('P13 真机选文件触发 onHide/onShow 不被旧空草稿抹掉',async()=>{
 const storage={};
 const {instance:p}=load('pages/home/home.js',{
  getStorageSync:k=>storage[k],
  setStorageSync:(k,v)=>{storage[k]=structuredClone(v);},
  cloud:{callFunction:async()=>({result:{open:true}})},
  chooseMessageFile(o){
   p.onHide();
   o.success({tempFiles:[{name:'demo.docx',path:'/tmp/demo.docx',size:1280}]});
   p.onShow();
  }
 });
 p._uploadViaLedger=async()=>new Promise(()=>{});
 p.chooseFile();
 assert.equal(p.data.files.length,1);
 assert.equal(p.data.hasFiles,true);
 assert.equal(p.data.files[0].name,'demo.docx');
 // 即使草稿存储仍是旧空列表，restoreDraft 也不得丢弃内存中在途上传的新文件
 storage[p._draftKey()]={files:[],pickupMode:'pickup'};
 p.restoreDraft();
 assert.equal(p.data.files.length,1);
 assert.equal(p.data.hasFiles,true);
 p.onUnload();
});
test('P08 非法范围保留原值并禁结算，重复去重',()=>{
 const {instance:p}=load('pages/home/home.js');let f=p.recomputeFile({...file,printRange:'1-25'});assert(f.rangeError);assert.equal(f.printRange,'1-25');
 f=p.recomputeFile({...file,printRange:'1-3,3,5'});assert.equal(f.summary.selectedPages,4);assert.equal(f.summary.priceCents,60);
});
test('P13 上传失败保留其它文件，重试复用uploadId不重传',async()=>{
 let parses=0,uploads=0;const {instance:p}=load('pages/home/home.js',{showToast(){},nextTick:f=>f(),cloud:{callFunction:async()=>{parses++;return {result:{code:0,pages:21,printPdfSha256:'a'.repeat(64),pageCountSource:'content',pageCountVerified:true}};}}});
 p._uploadViaLedger=async()=>{uploads++;throw Error('offline');};p.setData({files:[{...file,id:'ok'},{...file,id:'bad',uploadId:'',fileID:'',pages:null}]});await p._uploadAndDetect(p.data.files[1]);assert.equal(p.data.files[1].detectStatus,'failed');assert.equal(p.data.files[0].pages,21);
 p.setData({files:[{...file,id:'ok'},{...file,id:'bad',pages:null,detectStatus:'failed'}]});await p.retryFile(event({id:'bad'}));assert.equal(uploads,1);assert.equal(parses,1);assert.equal(p.data.files[1].detectStatus,'ready');
});
test('P14 草稿跨确认页往返，保留每文件非法输入与绝对时间',()=>{
 const storage={};const wx={getStorageSync:k=>storage[k],setStorageSync:(k,v)=>storage[k]=structuredClone(v)};const {instance:p}=load('pages/home/home.js',wx);
 p.setData({files:[{...file,printRange:'1-25'}],selectedTime:'2026-10-24T10:00:00+08:00',pickupMode:'pickup'});assert(p.saveDraft());
 const {instance:c}=load('pages/order-confirm/order-confirm.js',wx);c.restoreDraft();assert.equal(c.data.files[0].printRange,'1-25');assert(c.data.files[0].rangeError);assert.equal(c.data.selectedTime,p.data.selectedTime);
});
test('P16 草稿存储失败不跳转确认、不发送建单',()=>{
 let nav=0;const {instance:p}=load('pages/home/home.js',{setStorageSync(){throw Error('full');},showToast(){},navigateTo(){nav++;}});p.setData({files:[p.recomputeFile(file)]});p.goToConfirm();assert.equal(nav,0);
});
test('P42 我的管理员入口必须确认身份',()=>{
 let nav=0;const {instance:p,app}=load('pages/mine/mine.js',{navigateTo(){nav++;}});app.globalData.isAdmin=false;p.openAdmin();assert.equal(nav,0);app.globalData.isAdmin=true;p.openAdmin();assert.equal(nav,1);
});
test('P31 付款页独立查询，失败和缺capabilities都收起码',async()=>{
 let fail=false;const {instance:p}=load('pages/order-payment/order-payment.js',{cloud:{callFunction:async o=>{assert.equal(o.data.action,'getOrder');if(fail)throw Error('offline');return {result:{code:0,order:{_id:'o',files:[],status:'pending',totalPriceCents:425,quoteVersion:1,capabilities:{}}}};}}});p.onLoad({id:'o'});await p.loadOrders();assert.equal(p.data.order.canPay,false);fail=true;await p.loadOrders();assert(p.data.syncError);assert.equal(p.data.paymentFresh,false);
});
test('P32 建单成功跳订单详情（免支付版），付款页保留返回首页与查看订单，联系店家按钮居中圆角',()=>{
 const redirected=[],navigated=[],switched=[];
 const {instance:c}=load('pages/order-confirm/order-confirm.js',{
  removeStorageSync(){},setStorageSync(){},showToast(){},
  redirectTo(o){redirected.push(o.url);},
  navigateTo(o){navigated.push(o.url);}
 });
 c.applyRequestResult({code:0,state:'succeeded',orderId:'ord_nav_01',totalPriceCents:160});
 assert.deepEqual(navigated,['/pages/order-detail/order-detail?id=ord_nav_01']);assert.deepEqual(redirected,[]);

 const {instance:pay}=load('pages/order-payment/order-payment.js',{switchTab(o){switched.push(o.url);}});
 pay.goHome();pay.goOrders();
 assert.deepEqual(switched,['/pages/home/home','/pages/orders/orders']);
 const payWxml=fs.readFileSync('pages/order-payment/order-payment.wxml','utf8');
 assert(payWxml.includes('bindtap="goHome"') && payWxml.includes('返回首页'));
 const contactWxss=fs.readFileSync('components/shop-contact/index.wxss','utf8');
 assert(contactWxss.includes('.contact-panel .contact-button'));
 assert(contactWxss.includes('width: 100%'));
 assert(contactWxss.includes('border-radius: 999rpx'));
});
tests.push(...require('./extra.cjs'));
tests.push(...require('../ui-ab/layers.cjs'));
(async()=>{let failed=0;for(const [name,fn]of tests){try{await fn();console.log('PASS',name);}catch(e){failed++;console.error('FAIL',name,e.stack);}}console.log(`${tests.length-failed}/${tests.length} passed`);process.exitCode=failed?1:0;})();
