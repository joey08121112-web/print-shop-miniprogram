// Current product source compiled by WeChat; isolated App/query fixtures forbid cloud writes.
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'../..'),out=path.join(root,'交付/本地UI-A布局B配色-2026-10-26');
const project=path.resolve(process.argv[2]||path.join(out,'wechat-ui-v3')),shots=path.join(out,'screenshots/wechat');fs.mkdirSync(shots,{recursive:true});
const fromWidth=Number(process.env.MILO_UI_FROM_WIDTH||320);
const records=fromWidth>320?JSON.parse(fs.readFileSync(path.join(out,'wechat-partial.json'))).records.filter(r=>r.cssWidth<fromWidth):[];
function cli(tool,args={}) {
 const argv=['-c','Codex',tool,'--project',project];for(const[k,v]of Object.entries(args))argv.push('--'+k,typeof v==='object'?JSON.stringify(v):String(v));
 const r=cp.spawnSync('python3',['-c','import subprocess,sys; r=subprocess.run(sys.argv[1:],capture_output=True,text=True); print(r.stdout); print(r.stderr,file=sys.stderr);sys.exit(r.returncode)','wechatide',...argv],{encoding:'utf8',timeout:55000});let j;try{j=JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));}catch{throw Error(r.stdout+r.stderr);}
 fs.appendFileSync(path.join(out,'logs/wechat-operations.jsonl'),JSON.stringify({tool,args,result:j})+'\n');assert(j.ok && j.result?.success!==false,JSON.stringify(j));return j.result;
}
function ev(code){return cli('automation_evaluate',{'fn-source':'function(){if(getApp().globalData.openid!=="synthetic-user")throw Error("isolated project required");const p=getCurrentPages().slice(-1)[0];'+code+'}'}).result.result;}
function nav(url,action='navigateTo'){ev('if('+JSON.stringify(action)+ '==="switchTab" && p.route==='+JSON.stringify(url.split('?')[0].replace('/','',1))+')return true;wx['+JSON.stringify(action)+']('+JSON.stringify(action==='navigateBack'?{}:{url})+');return true;');}
function tap(selector){cli('automation_element_action',{action:'tap',selector});}
function snap(name,width){const info=ev('return wx.getWindowInfo();');assert.equal(info.windowWidth,width);const r=cli('simulator_screenshot',{path:path.join(shots,name+'-'+width+'.png'),optimize:false,wait:.5});records.push({state:name,cssWidth:width,cssHeight:info.windowHeight,path:path.relative(root,r.path),pixels:[r.imageWidth,r.imageHeight],evidence:'W compile/interaction; synthetic state and query, no cloud/funds/device printing'});console.log('PASS W',width,name);}
const file={id:'ab-file',name:'本轮合成_课程资料_21页.pdf',pages:21,copies:1,color:false,doubleSided:true,printRange:'',uploadId:'synthetic-upload',fileID:'synthetic-file',pageCountSource:'content',pageCountVerified:true,detectStatus:'ready'};
const event=(id='ab-file',extra={})=>({currentTarget:{dataset:{id,...extra}}});
try {
 for(const [width,device]of [[320,'B-QA-320x568'],[375,'iPhone 12/13 mini'],[390,'iPhone 12/13 (Pro)'],[430,'iPhone 14/15 Pro Max']]) {
  if(width<fromWidth)continue;
  const beforeDevice=cli('simulator_get_device').current.name;
  if(beforeDevice!==device)cli('simulator_set_device',{device});
  cli('open_project_window');cli('simulator_open_page',{page:'pages/home/home'});
  cli('simulator_screenshot',{path:path.join(shots,'device-'+width+'.png'),optimize:false,wait:1});
  nav('/pages/home/home','switchTab');
  ev('p.setData({files:[],hasFiles:false,editingFileId:"",infoSheet:"",pendingRequest:null});p.saveDraft();');snap('01-首页',width);
  if(width===375){ev('getApp().choiceCount=0;wx.chooseMessageFile=o=>{getApp().choiceCount++;o.fail({errMsg:"synthetic cancel"});};');tap('.choose-file');tap('.upload-arrow');assert.equal(ev('return getApp().choiceCount;'),2);tap('.preset-color');assert.equal(ev('return p.data.selectedPreset;'),'color');ev('p.setData({selectedPreset:"daily"});');}
  ev('p.setData({files:[p.recomputeFile('+JSON.stringify(file)+')],activeFileId:"ab-file"});p.recalculateTotal();');assert.equal(ev('return p.data.totalPriceStr;'),'4.25');assert.equal(cli('automation_element_action',{action:'text',selector:'.title'}),'文件已准备好');snap('02-上传后摘要',width);
  tap('.spec-entry');snap('03-规格抽屉',width);
  ev('p.inputPrintRange('+JSON.stringify({...event(),detail:{value:'1-25'}})+');');assert(ev('return !!p.data.files[0].rangeError;'));snap('04-范围错误',width);
  ev('p.inputPrintRange('+JSON.stringify({...event(),detail:{value:''}})+');p.updateFileCopies('+JSON.stringify(event('ab-file',{action:'plus'}))+');');assert.equal(ev('return p.data.totalPriceStr;'),'8.50');
  tap('.sheet-actions .primary');
  ev('p.previewFile('+JSON.stringify(event())+');');snap('05-实际预览入口',width);nav('','navigateBack');
  ev('p.goToConfirm();');snap('06-确认交付',width);
  ev('p.selectPickupMode({currentTarget:{dataset:{mode:"delivery"}}});p.inputAddress({detail:{value:"合成测试楼 101（非真实地址）"}});p.inputPhone({detail:{value:"13800000000"}});p.generateTimeSlots();p.changeTime({detail:{value:0}});wx.pageScrollTo({scrollTop:420});');snap('07-配送输入',width);nav('','navigateBack');
  nav('/pages/orders/orders','switchTab');snap('08-订单列表',width);
  nav('/pages/order-payment/order-payment?id=synthetic_auto_0004');ev('const o=p.data.orders[0];o.capabilities.canReportTransfer=true;p.setData({orders:[o]});p.openAction({currentTarget:{dataset:{id:o._id,action:"reportTransfer"}}});');snap('09-转账申报',width);nav('','navigateBack');
  ev('getApp().globalData.isAdmin=true;');nav('/pages/admin/admin');snap('10-店主管理',width);
  ev('p.toggleOrder({currentTarget:{dataset:{id:p.data.orders[0]._id}}});');snap('11-店主工单',width);
  if(width===375){ev('p.openAction({currentTarget:{dataset:{id:p.data.orders[0]._id,action:"recordReceipt"}}});');snap('12-实际到账表单',width);}
  nav('','navigateBack');ev('getApp().globalData.isAdmin=false;');
 }
 nav('/pages/home/home','switchTab');ev('p.setData({files:[p.recomputeFile({...'+JSON.stringify(file)+',pages:null,detectStatus:"uploading"})]});p.recalculateTotal();');snap('13-上传识别中',430);
 ev('p.setData({files:[p.recomputeFile({...'+JSON.stringify(file)+',pages:null,detectStatus:"failed",detectError:"合成识别失败，请重试或转 PDF。"})]});p.recalculateTotal();');assert(ev('return p.data.pricePending;'));snap('14-识别失败',430);
 ev('p.setData({files:[p.recomputeFile({...'+JSON.stringify(file)+',copies:100,name:"合成_长文件名课程论文与附件_完整换行与三位金额_2026秋季_final_version.pdf"})]});p.recalculateTotal();');assert.equal(ev('return p.data.totalPriceStr;'),'425.00');snap('15-长名大金额',430);
 nav('/pages/mine/mine','switchTab');snap('16-我的',430);ev('p.showHelp();');snap('17-帮助',430);ev('p.closeInfo();');
 nav('/pages/order-detail/order-detail?id=synthetic_ready_0005');snap('18-取件详情',430);nav('','navigateBack');
 nav('/pages/order-detail/order-detail?id=synthetic_refund_0006');snap('19-取消退款',430);ev('wx.pageScrollTo({scrollTop:900});');snap('20-退款事实',430);nav('','navigateBack');
 nav('/pages/home/home','switchTab');ev('p.setData({files:[],hasFiles:false});p.saveDraft();');ev('p.showPrices();');snap('21-价目',430);ev('p.closeInfo();');tap('.topline button');snap('22-联系待配置',430);
 fs.writeFileSync(path.join(out,'wechat-checks.json'),JSON.stringify({passed:true,project,records,realCloud:false,realFunds:false,physicalPrinting:false},null,2));console.log('WECHAT_UI_PASSED',records.length);
} catch(e){fs.writeFileSync(path.join(out,'wechat-partial.json'),JSON.stringify({passed:false,error:e.stack,records},null,2));throw e;}
