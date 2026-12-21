// Export current product UI to a new simulator-only project. Cloud writes are refused.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const root=path.resolve(__dirname,'../..'),out=path.join(root,'交付/收款A-本地实现-2026-10-26/wechat-isolated');
if(fs.existsSync(out))throw Error('隔离项目已存在，请勿覆盖验收证据');
fs.mkdirSync(out,{recursive:true});const hashes={};
function copy(relative){const src=path.join(root,relative);if(fs.statSync(src).isDirectory()){for(const name of fs.readdirSync(src))copy(path.join(relative,name));return;}if(/^images[/\\]qrcode/.test(relative))return;const dest=path.join(out,relative);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.copyFileSync(src,dest);hashes[relative]=crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex');}
for(const file of ['pages','components','utils','custom-tab-bar','images','app.json','app.wxss','config/backend.js','shared/quote.js'])copy(file);
const Q=require('../../shared/quote'),Life=require('../../shared/orderLifecycle');
const order={_id:'synthetic_payment_A1B2C3',_openid:'synthetic-payment-a',schemaVersion:2,revision:0,status:'pending',paymentStatus:'unpaid',pickupMode:'pickup',pickupAt:'2026-10-27T10:00:00+08:00',createdAt:new Date(),files:[{id:'file1',name:'合成_高数复习资料_21页.pdf',pages:21,copies:2,color:false,doubleSided:true,pageCountSource:'content',pageCountVerified:true}],transferReports:[],receipts:[],refundTasks:[],customer:{nickname:'合成顾客（非真实收款）'}};
Object.assign(order,Q.autoApprove(order,new Date()));
const fixtures=[Life.decorate(order),Life.decorate({...order,_id:'synthetic_payment_D4E5F6'})];
fs.writeFileSync(path.join(out,'fixture.js'),'module.exports='+JSON.stringify(fixtures,null,2)+';');
fs.mkdirSync(path.join(out,'config'),{recursive:true});fs.writeFileSync(path.join(out,'config/shop-info.js'),'module.exports={wechatId:"",friendQr:"",pickupLocation:"",businessNote:"",quoteNote:""};');
for(const name of ['qrcode0.png','qrcode1.png'])fs.copyFileSync(path.join(root,'设计方案/2026-10-26-收款流程三版/demo-qr.png'),path.join(out,'images',name));
fs.writeFileSync(path.join(out,'app.js'),`// Test bootstrap: no CloudBase initialization, upload, payment, or mutation.
const fixtures=require('./fixture');const clone=x=>JSON.parse(JSON.stringify(x));
wx.cloud.callFunction=async({name,data={}})=>{let result={code:-1,error:'FORBIDDEN',retryable:false,message:'隔离界面验收：禁止真实云写入与资金操作'};if(name==='getShopStatus')result={code:0,open:true};if(name==='updateOrder'&&['queryOwnOrders','queryAllOrders'].includes(data.action))result={code:0,data:clone(fixtures),hasMore:false,nextCursor:null};if(name==='updateOrder'&&data.action==='getOrder')result={code:0,order:clone(fixtures.find(o=>o._id===data.orderId))};return {result};};
wx.cloud.uploadFile=async()=>{throw Error('隔离项目禁止上传')};wx.cloud.deleteFile=async()=>{throw Error('隔离项目禁止删除')};wx.requestSubscribeMessage=o=>o.complete&&o.complete();
App({globalData:{openid:'synthetic-payment-a',isAdmin:false,ready:true},onReady(cb){cb(this.globalData)}});`);
const app=JSON.parse(fs.readFileSync(path.join(out,'app.json')));app.pages=['pages/order-payment/order-payment','pages/admin/admin',...app.pages.filter(p=>!['pages/order-payment/order-payment','pages/admin/admin'].includes(p))];app.window.navigationBarTitleText='A 版验收 · 演示码无法付款';fs.writeFileSync(path.join(out,'app.json'),JSON.stringify(app,null,2));
const config=JSON.parse(fs.readFileSync(path.join(root,'project.config.json')));delete config.cloudfunctionRoot;config.miniprogramRoot='./';config.projectname='milo-A-隔离验收-禁止云写入';fs.writeFileSync(path.join(out,'project.config.json'),JSON.stringify(config,null,2));fs.writeFileSync(path.join(out,'sitemap.json'),'{"rules":[]}');
fs.writeFileSync(path.join(out,'SOURCE-MANIFEST.json'),JSON.stringify({kind:'ISOLATED_WECHAT_UI_ONLY',sourceSha256:hashes,overrides:['app.js','app.json','project.config.json','config/shop-info.js','images/qrcode0.png','images/qrcode1.png','fixture.js'],realCloud:false,realFunds:false},null,2));
console.log(out);
