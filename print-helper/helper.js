// Local authenticated opener. No shell commands and no automatic printing.
const http=require('http');
const https=require('https');
const fs=require('fs');
const os=require('os');
const path=require('path');
const crypto=require('crypto');
const {spawn}=require('child_process');
const {pipeline}=require('stream/promises');
const {Transform}=require('stream');
const STATE_DIR=path.join(os.homedir(),'.local','state','milo-print-helper');
const EXTENSIONS=new Set(['.pdf','.doc','.docx','.xls','.xlsx','.ppt','.pptx','.txt','.jpg','.jpeg','.png']);
const MAX_BYTES=50*1024*1024,MAX_REDIRECTS=3,TIMEOUT_MS=15000;
function configAt(dir=STATE_DIR){
 fs.mkdirSync(dir,{recursive:true,mode:0o700});const file=path.join(dir,'config.json');
 if(!fs.existsSync(file))fs.writeFileSync(file,JSON.stringify({token:crypto.randomBytes(32).toString('base64url'),allowedOrigins:['http://127.0.0.1:8080','http://localhost:8080'],allowedDownloadPrefixes:[]},null,2)+'\n',{mode:0o600,flag:'wx'});
 fs.chmodSync(file,0o600);const config=JSON.parse(fs.readFileSync(file,'utf8'));
 if(typeof config.token!=='string'||!/^[A-Za-z0-9_-]{43,}$/.test(config.token)||config.token==='milo-print-helper')throw Error('本机配对凭证无效，请重新生成本机配置');
 return config;
}
function validateURL(raw,config){
 const u=new URL(raw);if(u.protocol!=='https:'||u.username||u.password||u.port&&u.port!=='443'||u.hash||!/^[A-Za-z0-9/_.-]+$/.test(u.pathname))throw Error('下载仅支持可信桶HTTPS链接');
 const allowed=(config.allowedDownloadPrefixes||[]).some(value=>{try{const p=new URL(value);return p.protocol==='https:'&&/^[^.]+(?:\.[^.]+)*\.(?:myqcloud|tcloudbase)\.com$/.test(p.hostname)&&p.pathname!=='/'&&p.pathname.endsWith('/')&&!p.search&&!p.hash&&!p.username&&!p.password&&u.origin===p.origin&&u.pathname.startsWith(p.pathname)}catch(e){return false}});
 if(!allowed)throw Error('下载地址不在本机配置的精确桶及目录范围内');return u;
}
function safeName(name){if(typeof name!=='string')throw Error('缺少文件名');const safe=name.replace(/[\\/:*?"<>|\x00-\x1f]/g,'_').substring(0,120);if(!safe||!EXTENSIONS.has(path.extname(safe).toLowerCase()))throw Error('不支持此打印材料类型，拒绝脚本/应用/可执行文件');return safe;}
function checkContent(head,extension){
 const ascii=head.toString('latin1');if(ascii.startsWith('MZ')||ascii.startsWith('\x7fELF')||ascii.startsWith('#!')||['cffaedfe','cefaedfe','feedfacf','feedface','cafebabe'].includes(head.subarray(0,4).toString('hex')))throw Error('拒绝可执行文件内容');
 if(extension==='.pdf'&&!ascii.startsWith('%PDF-'))throw Error('PDF文件内容不匹配');
 if(['.docx','.xlsx','.pptx'].includes(extension)&&!ascii.startsWith('PK'))throw Error('Office文件内容不匹配');
 if(['.doc','.xls','.ppt'].includes(extension)&&head.subarray(0,8).toString('hex')!=='d0cf11e0a1b11ae1')throw Error('Office文件内容不匹配');
 if(['.jpg','.jpeg'].includes(extension)&&head.subarray(0,3).toString('hex')!=='ffd8ff')throw Error('图片内容不匹配');
 if(extension==='.png'&&head.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw Error('图片内容不匹配');
 if(extension==='.txt'&&head.includes(0))throw Error('文本文件内容不匹配');
}
async function download(raw,dest,config,deps={},hops=0,deadline=Date.now()+TIMEOUT_MS){
 const request=deps.get||https.get;const u=validateURL(raw,config);if(Date.now()>=deadline)throw Error('下载总时长超限');if(hops>MAX_REDIRECTS)throw Error('下载跳转次数超限');
 const res=await new Promise((resolve,reject)=>{let timer;const req=request(u,r=>{clearTimeout(timer);resolve(r)});timer=setTimeout(()=>req.destroy(new Error('下载连接或DNS超时')),Math.max(1,deadline-Date.now()));req.on('error',e=>{clearTimeout(timer);reject(e)});req.setTimeout(TIMEOUT_MS,()=>{req.destroy(new Error('下载连接超时'))});});
 if(res.statusCode>=300&&res.statusCode<400){res.resume();if(!res.headers.location)throw Error('下载跳转缺少地址');return download(new URL(res.headers.location,u).href,dest,config,deps,hops+1,deadline);}
 if(res.statusCode!==200){res.resume();throw Error('下载失败，HTTP '+res.statusCode)}
 if(Number(res.headers['content-length'])>MAX_BYTES){res.destroy();throw Error('文件体积超限')}
 const fsImpl=deps.fs||fs;let size=0,head=Buffer.alloc(0);const timer=setTimeout(()=>res.destroy(new Error('下载总时长超限')),Math.max(1,deadline-Date.now()));
 try{
  const limiter=new Transform({transform(chunk,enc,cb){size+=chunk.length;if(size>MAX_BYTES)return cb(Error('文件体积超限'));if(head.length<512)head=Buffer.concat([head,chunk]).subarray(0,512);cb(null,chunk)}});
  await pipeline(res,limiter,fsImpl.createWriteStream(dest,{flags:'wx',mode:0o600}));if(!size)throw Error('文件为空');checkContent(head,path.extname(dest).toLowerCase());return dest;
 }catch(e){try{await fsImpl.promises.unlink(dest)}catch(_){}throw e}finally{clearTimeout(timer)}
}
function openFile(file,platform=process.platform,launch=spawn){
 // User data is an argument, never a command string. Windows shell association uses a fixed system DLL entry.
 const command=platform==='win32'?'rundll32.exe':platform==='darwin'?'/usr/bin/open':'xdg-open';
 const args=platform==='win32'?['url.dll,FileProtocolHandler',file]:platform==='darwin'?['--',file]:[file];
 return new Promise((resolve,reject)=>{const child=launch(command,args,{shell:false,windowsHide:true,stdio:'ignore'});const timer=setTimeout(()=>reject(Error('系统打开结果未知，请先检查WPS；勿自动重复打开')),TIMEOUT_MS);child.once('error',e=>{clearTimeout(timer);reject(e)});child.once('exit',code=>{clearTimeout(timer);code===0?resolve():reject(Error('系统打开程序失败，请手动下载并按订单规格设置WPS'))});});
}
function createHelper(config,deps={}){
 if(!config||typeof config.token!=='string'||config.token.length<43||config.token==='milo-print-helper')throw Error('必须配置本机随机配对凭证');
 const dir=deps.downloadDir||path.join(STATE_DIR,'downloads');(deps.fs||fs).mkdirSync(dir,{recursive:true,mode:0o700});
 const stateDir=deps.stateDir||STATE_DIR;fs.mkdirSync(stateDir,{recursive:true,mode:0o700});
 const recordFile=path.join(stateDir,'operations.json');
 const records=new Map(fs.existsSync(recordFile)?JSON.parse(fs.readFileSync(recordFile,'utf8')):[]);
 const persist=()=>{const data=Array.from(records,([id,r])=>[id,{hash:r.hash,state:r.state==='opening'?'uncertain':r.state}]);const tmp=recordFile+'.tmp';fs.writeFileSync(tmp,JSON.stringify(data),{mode:0o600});fs.renameSync(tmp,recordFile);};
 const handler=async(req,res)=>{
  const origin=req.headers.origin,host=req.headers.host;
  const allowed=typeof origin==='string'&&origin!=='null'&&(config.allowedOrigins||[]).includes(origin);
  const send=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...(allowed?{'Access-Control-Allow-Origin':origin,'Vary':'Origin'}:{})});res.end(JSON.stringify(value))};
  if(host!=='127.0.0.1:9527'&&host!=='localhost:9527'&&!(deps.testHost&&host===deps.testHost))return send(403,{code:-1,message:'Host不被允许'});
  const u=new URL(req.url,'http://127.0.0.1:9527');
  if(req.method==='OPTIONS'){if(!allowed)return send(403,{code:-1,message:'来源不被允许'});res.writeHead(204,{'Access-Control-Allow-Origin':origin,'Vary':'Origin','Access-Control-Allow-Methods':'POST, GET, OPTIONS','Access-Control-Allow-Headers':'Authorization, Content-Type'});return res.end()}
  if(!allowed)return send(403,{code:-1,message:'来源不被允许，请通过已配置的本机HTTP后台配对'});
  const auth=req.headers.authorization||'',a=Buffer.from(auth),b=Buffer.from('Bearer '+config.token);
  if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return send(403,{code:-1,message:'未配对或凭证错误'});
  if(u.pathname==='/ping'&&req.method==='GET')return send(200,{code:0,platform:process.platform,paired:true,mode:'open-only',printingVerified:false,downloadConfigured:(config.allowedDownloadPrefixes||[]).length>0});
  if(u.pathname!=='/open'||req.method!=='POST')return send(405,{code:-1,message:'仅支持已认证POST打开；旧GET入口已关闭'});
  let body='';try{
   for await(const chunk of req){body+=chunk;if(Buffer.byteLength(body)>8192)throw Error('请求过长')}
   const p=JSON.parse(body);if(typeof p.operationId!=='string'||!/^[A-Za-z0-9_-]{8,64}$/.test(p.operationId))throw Error('缺少稳定打开操作ID');
   const name=safeName(p.name);validateURL(p.url,config);const url=new URL(p.url);if(path.extname(decodeURIComponent(url.pathname)).toLowerCase()!==path.extname(name).toLowerCase())throw Error('文件名与存储文件类型不一致');
   const hash=crypto.createHash('sha256').update(JSON.stringify({name,url:url.origin+url.pathname,fileKey:p.fileKey||''})).digest('hex');
   const old=records.get(p.operationId);if(old){if(old.hash!==hash)throw Error('同操作ID内容不一致');if(old.state==='downloading'&&!old.work)throw Error('此前下载被中断，请确认后人工重试');if(old.state==='uncertain')throw Error('打开结果待确认，请先检查WPS；确认未打开后人工重试');if(old.state==='failed')throw Error('此前下载已失败，请明确重试后再试');await old.work;return send(200,{code:0,replayed:true,message:'打开请求已处理，请查看WPS，尚未打印'})}
   if(records.size>=500)throw Error('本机操作记录已达上限；请先人工核对并备份操作记录，由维护者归档后恢复。重启不会自动清除记录');
   const dest=path.join(dir,crypto.randomBytes(16).toString('hex')+'-'+name),record={hash,state:'downloading'};
   record.work=(async()=>{await (deps.download||download)(p.url,dest,config,deps);record.state='opening';persist();await (deps.openFile||openFile)(dest);record.state='opened';persist();})();records.set(p.operationId,record);persist();
   try{await record.work}catch(e){record.state=record.state==='opening'?'uncertain':'failed';persist();throw e}
   return send(200,{code:0,message:'已请求系统打开文件，请在WPS核对订单规格；尚未打印'});
  }catch(e){return send(400,{code:-1,message:e.message})}
 };
 return http.createServer(handler);
}
if(require.main===module){const config=configAt();if(process.argv.includes('--diagnose')){console.log(JSON.stringify({mode:'open-only',platform:process.platform,printingVerified:false,allowedOrigins:config.allowedOrigins,allowedDownloadPrefixes:config.allowedDownloadPrefixes,configurationFile:path.join(STATE_DIR,'config.json')},null,2));}else if(process.argv.includes('--pair')){process.stdout.write(config.token+'\n')}else{const server=createHelper(config);server.listen(9527,'127.0.0.1',()=>{console.log('打印助手已启动于127.0.0.1:9527。配置在 '+path.join(STATE_DIR,'config.json'));console.log('请配置精确下载桶/目录，运行 --pair 在本机取得配对凭证，并在HTTP后台输入。不要截图、提交或分享凭证。')});}}
module.exports={configAt,validateURL,safeName,checkContent,download,openFile,createHelper,MAX_BYTES,MAX_REDIRECTS,TIMEOUT_MS};
