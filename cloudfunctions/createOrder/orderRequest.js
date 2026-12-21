const crypto=require('crypto');
const Quote=require('./quote');
function fail(message,error='INVALID_ARGUMENT'){throw Object.assign(new Error(message),{error});}
function identity(v){if(typeof v!=='string'||!/^[A-Za-z0-9_-]{8,64}$/.test(v))fail('缺少稳定下单请求ID，请更新小程序');return v;}
function canonical(v){if(Array.isArray(v))return '['+v.map(canonical).join(',')+']';if(v&&typeof v==='object')return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';return JSON.stringify(v);}
const hash=v=>crypto.createHash('sha256').update(v).digest('hex');
function normalize(event){identity(event.requestId);if(!Array.isArray(event.files)||!event.files.length||event.files.length>50)fail('每单须有1–50个文件');const files=event.files.map(f=>{if(!f||typeof f.uploadId!=='string'||!f.uploadId||f.uploadId.length>64)fail('缺少有效上传凭证');let e;try{e=Quote.estimateFile(f);}catch(err){fail(err.message,'INVALID_ARGUMENT');}return {uploadId:f.uploadId,id:String(f.id||f.uploadId).substring(0,40),name:String(f.name||'未知文件').substring(0,80),pages:e.pages,copies:e.copies,color:!!f.color,...(e.colorPages?{colorPages:e.colorPages}:{}),...(e.singleSidedPages?{singleSidedPages:e.singleSidedPages}:{}),doubleSided:!!f.doubleSided,printRange:e.printRange,printPdfSha256:String(f.printPdfSha256||'')};});const pickupMode=['pickup','delivery'].includes(event.pickupMode)?event.pickupMode:event.delivery?'delivery':'';if(!pickupMode)fail('请选择取件方式');const delivery=pickupMode==='delivery';const body={files,pickupMode,pickupAt:event.pickupAt,pickupTimezone:event.pickupTimezone,address:delivery?String(event.address||'').trim().substring(0,100):'',phone:delivery?String(event.phone||'').trim().substring(0,20):'',remark:String(event.remark||'').substring(0,200)};if(delivery&&(!body.address||!body.phone))fail('请填写配送地址和手机号');if(typeof body.pickupAt!=='string'||typeof body.pickupTimezone!=='string')fail('请选择明确的北京时间预约日期');return {body,digest:hash(canonical(body))};}
function appointment(event,now=Date.now()){
 const v=event.pickupAt;
 if(v==='asap'&&(event.pickupTimezone==='Asia/Shanghai'||!event.pickupTimezone))return {pickupAt:'asap',pickupTimezone:'Asia/Shanghai',pickupTime:'尽快打印'};
 if(event.pickupTimezone!=='Asia/Shanghai'||typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:(?:00|30):00\+08:00$/.test(v))fail('预约须使用北京时间的绝对日期及整点/半点');
 const t=Date.parse(v),local=Number.isFinite(t)?new Date(t+8*3600000).toISOString().slice(0,19)+'+08:00':'';
 if(local!==v||t<=now||t>now+7*86400000||v.slice(11,16)<'08:00'||v.slice(11,16)>'22:00')fail('预约已过期或超出未来7天08:00–22:00，请重新选择');
 return {pickupAt:v,pickupTimezone:'Asia/Shanghai',pickupTime:v.slice(0,10)+' '+v.slice(11,16)+'（北京时间，希望取件时间，需店家确认）'};
}
function keys(owner,id){const k=hash(owner+':'+identity(id));return {key:'request_'+k,orderId:'order_'+k};}
async function read(ref){try{return (await ref.get()).data||null}catch(e){if(/not exist|not found|DOCUMENT_NOT_EXIST/i.test(e.message))return null;throw e;}}
// Recover only a stale *precommit* worker. Fence its journal token in the same transaction
// as restoring upload slots. Abandoned snapshot locations remain in the private journal;
// this path never deletes objects and never retries an ambiguous committing phase.
async function recover(db,k) {
 return db.runTransaction(async t=>{
  const ref=t.collection('orderRequests').doc(k.key),row=await read(ref);
  if(!row||row.state!=='processing'||Date.now()-new Date(row.updatedAt).getTime()<=600000)return row;
  const order=await read(t.collection('orders').doc(k.orderId));if(order)return row;
  if(!['validating','copying'].includes(row.phase)||!Array.isArray(row.uploadIds))return row;
  const abandoned=(row.abandonedSnapshots||[]).slice();const resets=[];
  for(const id of row.uploadIds){const upload=await read(t.collection('fileUploads').doc(id));
   if(!upload||upload._openid!==row._openid||!['binding','uploaded'].includes(upload.state))return row;
   if(upload.state==='binding'){
    if(upload.bindingToken!==row.bindingToken)return row;
    if(upload.snapshotFileID)abandoned.push({uploadId:id,snapshotFileID:upload.snapshotFileID,snapshotPath:upload.snapshotPath,bindingToken:upload.bindingToken,archivedAt:new Date()});
    resets.push(id);
   }
  }
  if(abandoned.length>100)return row;
  for(const id of resets)await t.collection('fileUploads').doc(id).update({data:{state:'uploaded',bindingToken:'',snapshotFileID:'',snapshotPath:'',updatedAt:new Date()}});
  const patch={state:'failed',token:crypto.randomBytes(16).toString('hex'),abandonedSnapshots:abandoned,updatedAt:new Date(),message:'中断的建单前处理已恢复，可沿用原ID同内容重试；旧快照定位已保留待核查'};
  await ref.update({data:patch});return {...row,...patch};
 });
}
async function result(db,owner,id){
 const k=keys(owner,id);const order=await read(db.collection('orders').doc(k.orderId));
 if(order&&order._openid===owner)return {code:0,state:'succeeded',requestId:id,orderId:order._id,businessDigest:order.businessDigest,quoteVersion:order.quoteVersion,pricePending:order.pricePending,totalPriceCents:order.totalPriceCents,totalPrice:order.totalPrice};
 const row=await recover(db,k)||await read(db.collection('orderRequests').doc(k.key));
 if(!row)return {code:0,state:'not_found',requestId:id,message:'暂未找到请求，可沿用同ID同内容查询或重试'};
 const expired=Date.now()-new Date(row.updatedAt).getTime()>600000,state=row.state==='processing'&&expired?'unknown':row.state;
 return {code:state==='unknown'?-1:0,error:state==='unknown'?'RESULT_UNKNOWN':undefined,state,requestId:id,businessDigest:row.businessDigest,message:row.message||'保留请求身份后再次查询，勿重复下单'};
}
async function claim(db,owner,id,digest,uploadIds){const k=keys(owner,id),token=crypto.randomBytes(16).toString('hex');return db.runTransaction(async t=>{const ref=t.collection('orderRequests').doc(k.key),row=await read(ref),order=await read(t.collection('orders').doc(k.orderId));if(order){if(order.businessDigest!==digest)fail('同请求ID的下单内容不一致','REQUEST_CONFLICT');return {response:{code:0,state:'succeeded',requestId:id,orderId:k.orderId,businessDigest:digest,quoteVersion:order.quoteVersion,pricePending:order.pricePending,totalPriceCents:order.totalPriceCents,totalPrice:order.totalPrice}};}
 if(row&&row.businessDigest!==digest)fail('同请求ID的下单内容不一致，请先找回原请求','REQUEST_CONFLICT');
 if(row&&row.state!=='failed')return {response:{code:row.state==='unknown'?-1:0,error:row.state==='unknown'?'RESULT_UNKNOWN':undefined,state:Date.now()-new Date(row.updatedAt).getTime()>600000?'unknown':row.state,requestId:id,message:'原请求处理中或结果待核对，请先查询原结果'}};
 await ref.set({data:{_openid:owner,requestId:id,businessDigest:digest,orderId:k.orderId,uploadIds,abandonedSnapshots:row?.abandonedSnapshots||[],token,state:'processing',phase:'validating',updatedAt:new Date()}});return {...k,token};});}
async function phase(db,request,name,extra={}){return db.runTransaction(async t=>{const ref=t.collection('orderRequests').doc(request.key),row=await read(ref);if(!row||row.token!==request.token||row.state!=='processing')fail('请求处理权已变化，请先查询结果','RESULT_UNKNOWN');await ref.update({data:{phase:name,updatedAt:new Date(),...extra}});});}
async function failed(db,request,message,unknown=false){if(!request?.key)return;await db.runTransaction(async t=>{const ref=t.collection('orderRequests').doc(request.key),row=await read(ref);if(row?.token===request.token&&row.state==='processing')await ref.update({data:{state:unknown?'unknown':'failed',message,updatedAt:new Date()}});});}
async function claimUpload(db,request,rowId,owner,bindingToken,snapshotFileID,snapshotPath){
 return db.runTransaction(async t=>{
  const row=await read(t.collection('orderRequests').doc(request.key));
  if(!row||row.token!==request.token||row.state!=='processing'||row.phase!=='copying')fail('请求处理权已变化，请先查找原结果','RESULT_UNKNOWN');
  const ref=t.collection('fileUploads').doc(rowId),upload=await read(ref);
  if(!upload||upload._openid!==owner||upload.state!=='uploaded')return {stats:{updated:0}};
  await ref.update({data:{state:'binding',bindingToken,snapshotFileID,snapshotPath,updatedAt:new Date()}});
  return {stats:{updated:1}};
 });
}
async function commit(db,request,data){return db.runTransaction(async t=>{const ref=t.collection('orderRequests').doc(request.key),row=await read(ref);if(row?.token!==request.token||row.state!=='processing')fail('下单结果待确认，请先查找原请求','RESULT_UNKNOWN');const target=t.collection('orders').doc(request.orderId),old=await read(target);if(old){if(old.businessDigest!==data.businessDigest)fail('请求内容冲突','REQUEST_CONFLICT')}else await target.set({data});await ref.update({data:{state:'succeeded',phase:'committed',updatedAt:new Date()}});return {_id:request.orderId};});}
module.exports={normalize,appointment,identity,keys,result,claim,phase,failed,commit,read,claimUpload};
