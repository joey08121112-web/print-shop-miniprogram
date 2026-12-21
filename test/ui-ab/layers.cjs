const assert=require('node:assert/strict');
const {load}=require('../parallel-b/harness.cjs');
const Layers=require('../../utils/layer-motion');
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const tab=()=>({data:{},setData(p){Object.assign(this.data,p);},updateTabBar(){this.setData({hidden:false});}});
const tests=[];const test=(name,fn)=>tests.push([name,fn]);
test('UI 保存资料成功后恢复导航，保留已保存昵称',async()=>{
 const tabs=tab(),{instance:p}=load('pages/mine/mine.js',{showToast(){},cloud:{callFunction:async()=>({result:{code:0,data:{nickname:'本地测试'}}})}});
 p.getTabBar=()=>tabs;p.setData({profile:{nickname:'',avatarFileID:'cloud://synthetic/avatar.png'}});p.openProfileModal();p.setData({nicknameInput:'本地测试',phoneInput:'13800138000'});p.toggleAuthAgree();await p.saveProfile();await wait(180);
 assert.equal(p.data.showProfileModal,false);assert.equal(p.data.profile.nickname,'本地测试');assert.equal(tabs.data.hidden,false);
});
test('UI 缺称呼或手机号时拦截下单并弹出资料框；称呼 + 手机号才能保存（头像可选，不自动续提）',async()=>{
 let calls=0;const {instance:p,app}=load('pages/order-confirm/order-confirm.js',{showToast(){},cloud:{callFunction:async()=>{calls++;return{result:{code:0,data:{}}};}}});
 app.globalData.openid='customer';app.globalData.userInfo=null;p.setData({files:[{id:'f1',name:'a.pdf'}]});
 p.handleOrder();assert.equal(p.data.showProfileModal,true);assert.notEqual(p.data.isSubmitting,true);
 p.setData({nicknameInput:'本地测试'});p.toggleAuthAgree();await p.saveProfile();assert.equal(calls,0,'缺手机号不得提交云端');assert.equal(p.data.showProfileModal,true);assert.match(p.data.authError,/手机号/);
 p.setData({phoneInput:'13800138000'});await p.saveProfile();assert.equal(calls,1);assert.equal(p.data.showProfileModal,false);assert.equal(p.data.profile.nickname,'本地测试');assert.equal(p.data.profile.phone,'13800138000');
});
test('UI 已有称呼但缺手机号：下单前拦截补填，手机号随资料一起提交云端',async()=>{
 const sent=[];const {instance:p,app}=load('pages/home/home.js',{showToast(){},cloud:{callFunction:async o=>{sent.push(o);return{result:{code:0,data:{}}};}}});
 app.globalData.openid='customer';app.globalData.userInfo=null;
 p.setData({files:[{id:'f1',name:'a.pdf'}],profile:{nickname:'老顾客',avatarFileID:''}});
 p.handleOrder();assert.equal(p.data.showProfileModal,true,'缺手机号应先补填');assert.notEqual(p.data.isSubmitting,true);
 p.onPhoneInput({detail:{value:'13800138000'}});p.toggleAuthAgree();await p.saveProfile();
 assert.equal(p.data.showProfileModal,false);assert.equal(p.data.profile.phone,'13800138000');
 const update=sent.find(o=>o.name==='getUserProfile');assert.equal(update.data.action,'update');assert.equal(update.data.phone,'13800138000');assert.equal(update.data.nickname,'老顾客');
});
test('UI 回到前台仍保留帮助窗并隐藏导航',()=>{
 const tabs=tab(),{instance:p}=load('pages/mine/mine.js');p.getTabBar=()=>tabs;p.showHelp();p.onShow();
 assert.equal(p.data.infoSheet,'help');assert.equal(tabs.data.hidden,true);
});
test('UI 旧窗口退出不能显示另一个窗口背后的导航',async()=>{
 const tabs=tab(),p={data:{},getTabBar:()=>tabs,setData(d){Object.assign(this.data,d);}};
 Layers.open(p,'infoSheet','help');Layers.close(p,'infoSheet','');Layers.open(p,'showProfileModal',true);await wait(180);
 assert.equal(p.data.infoSheet,'');assert.equal(p.data.showProfileModal,true);assert.equal(tabs.data.hidden,true);
});
test('UI 页面销毁后不再执行延迟 setData',async()=>{
 const {instance:p}=load('pages/mine/mine.js');p.showHelp();p.closeInfo();p.onUnload();let late=0;p.setData=()=>late++;
 await wait(180);assert.equal(late,0);
});
test('UI tab 组件刷新依据当前模态状态',()=>{
 const page={data:{infoSheet:'privacy'}},{instance:c}=load('custom-tab-bar/index.js',{}, {getCurrentPages:()=>[page]});
 c.updateTabBar();assert.equal(c.data.hidden,true);page.data.infoSheet='';c.updateTabBar();assert.equal(c.data.hidden,false);
});
test('UI 营业状态失败保持待确认，不冒称接单中',async()=>{
 let result={code:0,open:true},failed=false;const {instance:p}=load('pages/home/home.js',{cloud:{callFunction:async()=>{if(failed)throw Error('offline');return {result};}}});
 assert.equal(p.data.shopStatusKnown,false);p.checkShopStatus();await wait(0);assert.equal(p.data.shopStatusKnown,true);
 failed=true;p.checkShopStatus();await wait(0);assert.equal(p.data.shopStatusKnown,false);
 failed=false;result={code:0};p.checkShopStatus();await wait(0);assert.equal(p.data.shopStatusKnown,false);
});
test('UI 联系组件关闭立即通知且销毁清理计时器',()=>{
 let closed=0;
 const {instance:c,timers}=load('components/shop-contact/index.js',{setClipboardData(o){o.success&&o.success();},showToast(){}});
 c.triggerEvent=e=>{if(e==='close')closed++;};c.close();assert.equal(closed,1);assert.equal(timers.size,0);
 c.setData({info:{wechatId:'milo_test'}});c.copyWechat();assert(timers.size>0);
 c.lifetimes.detached.call(c);assert.equal(timers.size,0);
});
test('UI 操作成功或放弃草稿后恢复订单页导航',async()=>{
 const tabs=tab(),{instance:p}=load('pages/orders/orders.js',{showToast(){},cloud:{callFunction:async()=>({result:{code:0}})}});
 p.getTabBar=()=>tabs;p.loadOrders=async()=>true;p.setData({orders:[{_id:'o',capabilities:{canRequestCancellation:true}}]});
 const event={currentTarget:{dataset:{id:'o',action:'requestCancellation'}}};
 p.openAction(event);p.discardAction();assert.equal(tabs.data.hidden,false,'discard left navigation hidden');
 p.openAction(event);p.onActionInput({currentTarget:{dataset:{field:'reason'}},detail:{value:'本地测试'}});await p.submitAction();
 assert.equal(p.data.actionDraft,null);assert.equal(tabs.data.hidden,false,'success left navigation hidden');
});
test('UI 微信快速注册与手机号绑定校验，首屏不自动打断',async()=>{
 const storage={};const tabs=tab();let calls=0;
 const {instance:p,app}=load('pages/home/home.js',{getStorageSync:k=>storage[k],setStorageSync:(k,v)=>storage[k]=structuredClone(v),showToast(){},cloud:{uploadFile:async()=>({fileID:'cloud://synthetic/wx-avatar.png'}),callFunction:async()=>{calls++;return{result:{code:0,data:{nickname:'张同学'}}};}}});
 p.getTabBar=()=>tabs;app.globalData.openid='real-customer-01';app.globalData.userInfo=null;
 p.onLoad();assert.equal(p.data.showProfileModal,false,'首页不应自动打断弹出登录');p.openProfileModal();assert.equal(p.data.showProfileModal,true);assert.equal(tabs.data.hidden,true);
 p.onChooseAvatar({detail:{avatarUrl:'cloud://synthetic/wx-avatar.png'}});
 p.onNicknameInput({detail:{value:'张同学'}});
 p.onPhoneInput({detail:{value:'12345'}});assert.equal(p.data.phoneValid,false);
 await p.saveProfile({currentTarget:{dataset:{requirePhone:'1'}}});assert.equal(p.data.showProfileModal,true);assert.match(p.data.authError,/手机号/);
 p.onPhoneInput({detail:{value:'13800138000'}});assert.equal(p.data.phoneValid,true);
 assert.equal(p.data.authAgreed,false,'隐私同意默认不勾选，须用户主动勾选');
 await p.saveProfile({currentTarget:{dataset:{requirePhone:'1'}}});assert.equal(p.data.showProfileModal,true);assert.match(p.data.authError,/隐私/);
 p.toggleAuthAgree();assert.equal(p.data.authAgreed,true);
 await p.saveProfile({currentTarget:{dataset:{requirePhone:'1'}}});await wait(180);
 assert.equal(p.data.showProfileModal,false);assert.equal(p.data.profile.nickname,'张同学');
 assert.equal(p.data.profile.phone,'13800138000');assert.equal(p.data.profile.phoneMasked,'138****8000');
 assert.equal(p.data.phone,'13800138000');assert.equal(tabs.data.hidden,false);
 assert.deepEqual(storage['milo_user_auth_v1_real-customer-01'],{nickname:'张同学',avatarFileID:'cloud://synthetic/wx-avatar.png',phone:'13800138000'});
 assert.equal(storage['milo_user_auth_v1_default'],undefined,'注册缓存不得写入跨账号共享键');
});
test('UI 注册缓存只按微信号读取，不跨账号兜底',async()=>{
 const record={nickname:'甲同学',avatarFileID:'cloud://synthetic/a.png',phone:'13800138000'};
 const storage={'milo_user_auth_v1_accountA':record,'milo_user_auth_v1_default':record};
 const wx={getStorageSync:k=>storage[k],setStorageSync:(k,v)=>storage[k]=v,showToast(){}};
 const b=load('pages/home/home.js',wx);b.app.globalData.openid='accountB';b.app.globalData.userInfo=null;
 b.instance.syncProfile(null);
 assert.equal(b.instance.data.profile.nickname,'');assert.equal(b.instance.data.profile.phone,'');assert.equal(b.instance.data.profile.avatarFileID,'');
 const a=load('pages/home/home.js',wx);a.app.globalData.openid='accountA';a.app.globalData.userInfo=null;
 a.instance.syncProfile(null);
 assert.equal(a.instance.data.profile.nickname,'甲同学');assert.equal(a.instance.data.profile.phone,'13800138000');
});
test('UI 未取得 openid 时注册资料不写入本地缓存',async()=>{
 const storage={};
 const {instance:p,app}=load('pages/mine/mine.js',{getStorageSync:k=>storage[k],setStorageSync:(k,v)=>storage[k]=structuredClone(v),showToast(){},cloud:{uploadFile:async()=>({fileID:'cloud://synthetic/x.png'}),callFunction:async()=>({result:{code:0,data:{}}})}});
 app.globalData.openid='';app.globalData.userInfo=null;
 p.openProfileModal();p.setData({nicknameInput:'顾客',phoneInput:'13800138000',tempAvatarPath:'cloud://synthetic/x.png'});p.toggleAuthAgree();
 await p.saveProfile();
 assert.deepEqual(Object.keys(storage),[]);
});
test('UI 多文件等待共用一个计时器批量回写',async()=>{
 const writes=[];
 const wx={showToast(){},cloud:{callFunction:async o=>{if(o.name!=='parsePdfPreview')return{result:{code:0}};await wait(2600);return{result:{code:0,pages:2,printPdfSha256:'a'.repeat(64),uploadedAt:'2026-01-01T00:00:00Z'}};}}};
 const {instance:p}=load('pages/home/home.js',wx);
 const orig=p.setData.bind(p);p.setData=patch=>{writes.push(patch);orig(patch);};
 const isTick=w=>{const ks=Object.keys(w);return ks.length>0&&ks.every(k=>/^files\[\d+\]$/.test(k))&&Object.values(w).every(v=>v&&v.detectStatus==='detecting'&&v.waitSeconds>=1);};
 const mk=(id,name,uploadId)=>({id,name,path:'synthetic',size:10,uploadId,fileID:'cloud://synthetic/'+uploadId});
 p.setData({files:[mk('p1','a.pdf','u1'),mk('p2','b.pdf','u2')]});
 await Promise.all(p.data.files.map(f=>p._uploadAndDetect(f)));
 const ticks=writes.filter(isTick);
 // 共享计时器会把两个等待文件合并进同一次 setData；逐文件计时器永远只产生单键回写。
 assert(ticks.some(t=>Object.keys(t).length===2),'应有一次回写同时包含两个等待文件');
 assert(ticks.every(t=>Object.keys(t).length<=2),'回写不应超出等待文件数');
 assert(p.data.files.every(f=>f.detectStatus==='ready'));
 const before=writes.filter(isTick).length;
 await wait(1200);
 assert.equal(writes.filter(isTick).length,before,'完成后计时器应停止');
});
test('UI 页面销毁后等待计时器不再回写',async()=>{
 const writes=[];
 const wx={showToast(){},cloud:{callFunction:async o=>{if(o.name!=='parsePdfPreview')return{result:{code:0}};await wait(1500);return{result:{code:0,pages:2,printPdfSha256:'a'.repeat(64),uploadedAt:'2026-01-01T00:00:00Z'}};}}};
 const {instance:p}=load('pages/home/home.js',wx);
 const orig=p.setData.bind(p);p.setData=patch=>{writes.push(patch);orig(patch);};
 const isTick=w=>{const ks=Object.keys(w);return ks.length>0&&ks.every(k=>/^files\[\d+\]$/.test(k))&&Object.values(w).every(v=>v&&v.detectStatus==='detecting'&&v.waitSeconds>=1);};
 p.setData({files:[{id:'p1',name:'a.pdf',path:'synthetic',size:10,uploadId:'u1',fileID:'cloud://synthetic/u1'}]});
 const job=p._uploadAndDetect(p.data.files[0]);
 await wait(150);p.onUnload();
 const before=writes.length;await wait(1200);
 assert.equal(writes.slice(before).filter(isTick).length,0);
 await job;
});
test('UI 草稿恢复不覆盖在途任务已写入的上传凭证',()=>{
 const storage={};
 const wx={getStorageSync:k=>storage[k]||null,setStorageSync:(k,v)=>storage[k]=v,showToast(){}};
 const {instance:p,app}=load('pages/home/home.js',wx);
 storage['milo_print_draft_v2_'+app.globalData.openid]={files:[{id:'f1',name:'a.pdf',detectStatus:'detecting',uploadId:'',fileID:''}]};
 p.setData({files:[{id:'f1',name:'a.pdf',detectStatus:'detecting',uploadId:'u-live',fileID:'cloud://synthetic/live'}]});
 p._detectJobs=new Set(['f1']);
 p.restoreDraft();
 assert.equal(p.data.files[0].uploadId,'u-live','在途任务的内存凭证不能被旧草稿抹掉');
 assert.equal(p.data.files[0].fileID,'cloud://synthetic/live');
});
test('UI 找回在途时禁止修改失败请求，避免存下坏 pending',()=>{
 let modal=0;
 const {instance:p}=load('pages/home/home.js',{showModal(){modal++;},showToast(){}});
 p.setData({pendingRequest:{state:'failed',requestId:'r1',body:{}},isSubmitting:true});
 p.editFailedRequest();
 assert.equal(modal,0,'在途找回时不应弹出修改框');
});
test('UI 修改失败请求确认时若找回已启动则不清空 pending',()=>{
 let opts;
 const {instance:p}=load('pages/home/home.js',{showModal(o){opts=o;},showToast(){},removeStorageSync(){}});
 p.setData({pendingRequest:{state:'failed',requestId:'r1',body:{}},isSubmitting:false});
 p.editFailedRequest();
 assert(opts,'应弹出修改确认框');
 p.setData({isSubmitting:true});
 opts.success({confirm:true});
 assert(p.data.pendingRequest,'找回启动后确认不得清空 pending');
});
test('UI 文件提示弹窗改为手动打开：不自动弹出，手动打开隐藏导航，勾选不再提示后持久化',()=>{
 const storage={};const tabs=tab();
 const wx={getStorageSync:k=>storage[k],setStorageSync:(k,v)=>{storage[k]=v;}};
 const h1=load('pages/home/home.js',wx);
 h1.instance.getTabBar=()=>tabs;
 h1.instance.onLoad();
 assert.equal(h1.instance.data.showFileNotice,false);
 assert.equal(tabs.data.hidden,false);
 h1.instance.openFileNotice();
 assert.equal(h1.instance.data.showFileNotice,true);
 assert.equal(tabs.data.hidden,true);
 h1.instance.toggleFileNoticeMute();
 h1.instance.confirmFileNotice();
 assert.equal(h1.instance.data.showFileNotice,false);
 assert.equal(tabs.data.hidden,false);
 assert.equal(storage['milo_file_notice_muted_v1'],true);
 const h2=load('pages/home/home.js',wx);
 h2.instance.getTabBar=()=>tabs;
 h2.instance.onLoad();
 assert.equal(h2.instance.data.showFileNotice,false);
 h2.instance.openFileNotice();
 assert.equal(h2.instance.data.showFileNotice,true);
 assert.equal(tabs.data.hidden,true);
 const m=load('pages/mine/mine.js',{});
 m.instance.onLoad();
 assert.equal(m.instance.data.showFileNotice,false);
});
module.exports=tests;
if(require.main===module)(async()=>{let failed=0;for(const[n,f]of tests)try{await f();console.log('PASS',n);}catch(e){failed++;console.error('FAIL',n,e.message);}console.log(`${tests.length-failed}/${tests.length} layer regressions`);process.exitCode=failed?1:0;})();
