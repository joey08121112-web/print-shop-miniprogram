// 导出真实页面的微信开发者工具合成界面包。只返回静态查询夹具，所有写操作拒绝。
const fs=require('fs');const path=require('path');const crypto=require('crypto');
const root=path.resolve(__dirname,'../..');
if (!process.argv[2]) throw Error('必须显式指定本轮隔离 UI 输出目录，禁止覆盖旧归档');
const out=path.resolve(process.argv[2]);
if (![path.join(root,'协作计划/2026-10-23-一页快印/交付/B/'),path.join(root,'交付/本地UI-A布局B配色-2026-10-26/')].some(base=>out.startsWith(base))) throw Error('输出必须位于明确授权的隔离交付目录');
if (fs.existsSync(path.join(out,'UI-SOURCE-MANIFEST.json'))) throw Error('输出已封存，请使用新的隔离目录');
fs.mkdirSync(out,{recursive:true});const hashes={};
function copy(relative) {
 const src=path.join(root,relative),dest=path.join(out,relative);
 if(fs.statSync(src).isDirectory()){fs.mkdirSync(dest,{recursive:true});for(const name of fs.readdirSync(src))copy(path.join(relative,name));return;}
 if(/^images[/\\]qrcode/.test(relative))return;
 fs.mkdirSync(path.dirname(dest),{recursive:true});fs.copyFileSync(src,dest);hashes[relative]=crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex');
}
for(const relative of ['pages','custom-tab-bar','components','utils','images','config/backend.js','shared/quote.js','app.json','app.wxss'])copy(relative);
const info={wechatId:'',friendQr:'',pickupLocation:'',businessNote:'',quoteNote:''};
fs.mkdirSync(path.join(out,'config'),{recursive:true});fs.writeFileSync(path.join(out,'config/shop-info.js'),'module.exports='+JSON.stringify(info,null,2)+';\n');
const customer=[{_id:'synthetic_report_0001',schemaVersion:2,revision:2,status:'pending',paymentStatus:'unpaid',quoteStatus:'approved',quoteVersion:1,quoteApprovedAt:'2026-10-22T02:00:00Z',quoteApprovedBy:'synthetic',pricePending:false,totalPrice:0.75,totalPriceCents:75,createdAt:'2026-10-22T01:00:00Z',pickupMode:'pickup',pickupAt:'2026-10-23T10:00:00+08:00',customer:{nickname:'合成顾客（非真实订单）'},files:[{id:'f1',name:'合成文件_非常长的课程资料与实验报告_用于验证完整文件名在小屏幕上换行与选择_2026年秋季学期_final_version.docx',pages:3,copies:1,color:false,doubleSided:false,price:0.75,printPages:3}],displayStatus:'已报告转账，待核对',capabilities:{canPay:false,canReportTransfer:false,canRequestCancellation:true,canPrice:false},transferReports:[{id:'synthetic_report_01',amountCents:75,quoteVersion:1,status:'pending',reportedAt:'2026-10-22T02:00:00Z'}],financialSummary:{known:true,receivedCents:0,refundedCents:0,netCents:0,differenceCents:-75,pendingReports:1,pendingRefunds:0}},
{_id:'synthetic_legacy_0002',status:'delivered',paymentStatus:'confirmed',createdAt:'2026-10-12T02:00:00Z',pickupMode:'pickup',pickupTime:'明天 10:00',files:[{id:'f2',name:'合成旧文件.pdf',pages:5,copies:1,price:1.25}],displayStatus:'已完成',totalPrice:1.25,capabilities:{},financialSummary:{known:false},customer:{}}];
const review={_id:'synthetic_review_0003',schemaVersion:2,revision:0,status:'pending',paymentStatus:'unpaid',quoteStatus:'pending',quoteVersion:0,pricePending:true,totalPrice:null,totalPriceCents:null,createdAt:'2026-10-21T02:00:00Z',pickupMode:'pickup',pickupAt:'2026-10-23T10:00:00+08:00',files:[{id:'f3',name:'合成_待核页数_长文件名排版与勾选检查_不得提交真实核价.docx',pages:null,copies:1,color:false,doubleSided:false}],displayStatus:'待核价',capabilities:{canPrice:true,canRequestCancellation:true},financialSummary:{known:true,receivedCents:0,refundedCents:0,netCents:0,differenceCents:null,pendingReports:0,pendingRefunds:0},customer:{}};
// 自动打印版代表单：刚下单即自动定价（actor=auto），订单页立刻可付款；管理页显示「自动定价」徽标、改价编辑器默认收起
const autoNew={_id:'synthetic_auto_0004',schemaVersion:2,revision:0,status:'pending',paymentStatus:'unpaid',quoteStatus:'approved',quoteVersion:1,quoteApprovedAt:'2026-10-22T08:30:00Z',quoteApprovedBy:'auto',pricePending:false,totalPrice:2.1,totalPriceCents:210,subtotalCents:210,deliveryFeeCents:0,deliveryFeeMode:'auto',adjustmentCents:0,createdAt:'2026-10-22T08:30:00Z',pickupMode:'pickup',pickupAt:'2026-10-24T10:00:00+08:00',customer:{nickname:'合成顾客（自动定价单）'},files:[{id:'f4',name:'合成_自动定价_课件第3章.pdf',pages:5,copies:2,color:false,doubleSided:true,price:2.1,priceCents:210,printPages:5,printRange:''}],displayStatus:'待付款',capabilities:{canPay:true,canPrice:true,canRequestCancellation:true,canReportTransfer:false},financialSummary:{known:true,receivedCents:0,refundedCents:0,netCents:0,differenceCents:-210,pendingReports:0,pendingRefunds:0}};
const sample={id:'synthetic-ui-file',name:'本地合成测试文档.pdf',pages:21,copies:1,color:false,doubleSided:true,printRange:'',uploadId:'synthetic-upload-only',fileID:'synthetic-file-only',detectStatus:'ready',pageCountSource:'content',pageCountVerified:true};
const ready={...autoNew,_id:'synthetic_ready_0005',status:'ready',displayStatus:'待领取',capabilities:{canPay:false,canRequestCancellation:true}};
const refund={...autoNew,_id:'synthetic_refund_0006',status:'cancelled',displayStatus:'待人工退款',capabilities:{},cancellation:{id:'synthetic-cancel',status:'approved',reason:'合成取消申请',note:'合成协商全退'},refundTasks:[{id:'synthetic-refund',amountCents:210,status:'pending',createdAt:'2026-10-26T01:00:00Z',reason:'合成全退'}],financialSummary:{known:true,receivedCents:210,refundedCents:0,netCents:210,differenceCents:0,pendingReports:0,pendingRefunds:1}};
const fixtures={customer:[autoNew,ready,refund,...customer],admin:[autoNew,review,...customer],draft:{files:[sample],activeFileId:sample.id,pickupMode:'pickup',selectedTime:'',selectedTimeLabel:'',address:'',phone:'',remark:''}};
if(process.argv[3]==='empty')fixtures.draft.files=[];
if(process.argv[3]==='large')fixtures.draft.files=[{...sample,copies:100,name:'合成_很长的课程文件名与三位金额排版检查_完整文件名可换行并选择_秋季最终版.pdf'}];
if(process.argv[3]==='failure')fixtures.draft.files=[{...sample,pages:null,pageCountSource:'unknown',pageCountVerified:false,detectStatus:'failed',detectError:'本地合成页数识别失败，请重试或转成 PDF 后上传'}];
fs.writeFileSync(path.join(out,'synthetic-fixtures.js'),'module.exports='+JSON.stringify(fixtures,null,2)+';\n');
fs.writeFileSync(path.join(out,'app.js'),`// 合成界面测试引导，不是产品 App；不初始化云环境，不执行任何云写操作。
const fixtures=require('./synthetic-fixtures');
const clone=x=>JSON.parse(JSON.stringify(x));
wx.cloud.uploadFile=async()=>{throw Error('合成界面包禁止上传');};
wx.cloud.deleteFile=async()=>{throw Error('合成界面包禁止清理');};
wx.requestSubscribeMessage=opts=>{if(opts.complete)opts.complete({errMsg:'synthetic only'});};
wx.cloud.callFunction=async function({name,data={}}) {
 if(name==='getShopStatus')return {result:{code:0,open:true}};
 if(name==='updateOrder' && ['queryOwnOrders','queryAllOrders'].includes(data.action)) {
  if(wx.getStorageSync('synthetic_offline'))throw Error('合成弱网：暂未同步');
  return {result:{code:0,data:clone(data.action==='queryOwnOrders'?fixtures.customer:fixtures.admin),hasMore:false,nextCursor:null}};
 }
 if(name==='updateOrder' && data.action==='getOrder')return {result:{code:0,order:clone(fixtures.customer.find(o=>o._id===data.orderId))}};
 return {result:{code:-1,error:'FORBIDDEN',retryable:false,message:'合成界面包禁止写入；业务联调请运行本地handlers测试'}};
};
App({onLaunch(){wx.setStorageSync('milo_print_draft_v2_synthetic-user',fixtures.draft);},globalData:{openid:'synthetic-user',isAdmin:false,ready:true,userInfo:{nickname:'合成测试（云写入禁用）'}},onReady(cb){cb(this.globalData);}});
`);
const cfg=JSON.parse(fs.readFileSync(path.join(root,'project.config.json')));delete cfg.cloudfunctionRoot;cfg.projectname='B-合成界面-云写入禁用';cfg.miniprogramRoot='./';fs.writeFileSync(path.join(out,'project.config.json'),JSON.stringify(cfg,null,2));
const app=JSON.parse(fs.readFileSync(path.join(out,'app.json')));app.window.navigationBarTitleText='合成测试 · 云写入禁用';fs.writeFileSync(path.join(out,'app.json'),JSON.stringify(app,null,2));
fs.writeFileSync(path.join(out,'sitemap.json'),'{"rules":[]}');
fs.writeFileSync(path.join(out,'UI-SOURCE-MANIFEST.json'),JSON.stringify({evidence:'Actual product pages/components/styles; synthetic App/query fixtures; no cloud initialization/mutations; test icon is NOT a QR code',sourceSha256:hashes,configuration:'shop info intentionally unconfigured; no payment QR included',overrides:['app.js','app.json navigation title','config/shop-info.js','project.config.json test roots/name','synthetic-fixtures.js']},null,2));
console.log(out);
