const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');
// 限流闸门在测试桩环境默认关闭（专项测试 test/rate-limit/ 自行打开验证）。
process.env.RATE_LIMIT_ENABLED='off';
const clone = x => structuredClone(x);
let s, tail;
function reset() {
 s={collections:{orders:[],users:[{_id:'boss',_openid:'boss',role:'admin'}],settings:[],fileUploads:[],orderRequests:[]},files:new Map(),openid:'customer',seq:0,notifications:[],fault:null}; tail=Promise.resolve(); adminToken=null; adminTokenPromise=null; return s;
}
function match(r,q) {return Object.entries(q).every(([k,v])=>{const a=r[k]; if(v instanceof Date)return a instanceof Date&&a.getTime()===v.getTime(); if(k==='files.fileID')return (r.files||[]).some(f=>f.fileID===v); if(v&&v.op){return ({lt:()=>a<v.v,lte:()=>a<=v.v,gt:()=>a>v.v,gte:()=>a>=v.v,in:()=>v.v.includes(a),neq:()=>a!==v.v,exists:()=> (a!==undefined)===v.v,and:()=>v.v.every(x=>match({[k]:a},{[k]:x}))})[v.op]();} return a===v;});}
function dbFactory(){const db={command:Object.fromEntries(['lt','lte','gt','gte','in','neq','and','exists'].map(op=>[op,v=>({op,v})])),serverDate:()=>new Date(),collection(n){
 const rows=()=>s.collections[n]||(s.collections[n]=[]);
 function query(q={}){let lim=Infinity,off=0,sort=[];const api={where:x=>query(x),limit(x){lim=x;return api},skip(x){off=x;return api},orderBy(k,d){sort.push([k,d]);return api},async get(){let a=rows().filter(r=>match(r,q)); for(const [k,d] of sort.slice().reverse())a.sort((x,y)=>(x[k]>y[k]?1:x[k]<y[k]?-1:0)*(d==='desc'?-1:1));return {data:clone(a.slice(off,off+lim))}},async count(){return {total:rows().filter(r=>match(r,q)).length}},async remove(){const old=rows();s.collections[n]=old.filter(r=>!match(r,q));return {stats:{removed:old.length-s.collections[n].length}}},async update({data}){if(s.updateHook)await s.updateHook(n,q,data);let cnt=0;for(const r of rows())if(match(r,q)){Object.assign(r,clone(data));cnt++}if(s.afterUpdateHook)await s.afterUpdateHook(n,q,data);return {stats:{updated:cnt}}}};return api;}
 const coll={...query(),doc(id){return {async get(){return {data:clone(rows().find(r=>r._id===id))}},async set({data}){let r=rows().find(x=>x._id===id);if(r)Object.assign(r,clone(data));else rows().push({...clone(data),_id:id});return {_id:id}},async update({data}){const r=rows().find(x=>x._id===id);assert(r);Object.assign(r,clone(data));if(s.fault==='order-after-update'&&n==='orders')throw Error('injected transaction update failure');return {stats:{updated:1}}}}},async add({data}){const id=data._id||n+'-'+ ++s.seq;assert(!rows().some(x=>x._id===id));rows().push({...clone(data),_id:id});return {_id:id}}};return coll;
 },runTransaction(fn){const p=tail.then(async()=>{const b=clone(s.collections);let result;try{result=await fn({collection:n=>({doc:id=>db.collection(n).doc(id)})})}catch(e){for(const [name,rows] of Object.entries(b)){const current=s.collections[name]||[];s.collections[name]=rows.map(saved=>{const obj=current.find(r=>r._id===saved._id)||{};for(const k of Object.keys(obj))delete obj[k];return Object.assign(obj,saved)});}throw e}if(s.retryOnce){s.retryOnce=false;for(const [name,rows]of Object.entries(b)){const current=s.collections[name]||[];s.collections[name]=rows.map(saved=>{const obj=current.find(r=>r._id===saved._id)||{};for(const k of Object.keys(obj))delete obj[k];return Object.assign(obj,saved)})}result=await fn({collection:n=>({doc:id=>db.collection(n).doc(id)})});}if(s.fault==='order-after-write'&&s.collections.orders.length>b.orders.length)throw Error('injected committed transaction response loss');return result});tail=p.catch(()=>{});return p}};return db;}
const env='synthetic-env',bucket=env+'.bucket';
const sdk={init(){},DYNAMIC_CURRENT_ENV:env,database:dbFactory,getWXContext:()=>({OPENID:s.openid,ENV:env}),async downloadFile({fileID}){if(s.downloadHook)await s.downloadHook(fileID);if(!s.files.has(fileID))throw Error('missing synthetic file');return {fileContent:s.files.get(fileID)}},async uploadFile({cloudPath,fileContent}){if(s.uploadHook)await s.uploadHook(cloudPath,fileContent);const fileID=`cloud://${bucket}/${cloudPath}`;s.files.set(fileID,fileContent);return {fileID}},async deleteFile({fileList}){if(s.deleteHook)return s.deleteHook(fileList);return {fileList:fileList.map(fileID=>{s.files.delete(fileID);return {fileID,status:0}})}},async getTempFileURL({fileList}){return {fileList:fileList.map(fileID=>({fileID,status:0,tempFileURL:'https://bucket.synthetic.invalid/'+encodeURIComponent(fileID)}))}},openapi:{subscribeMessage:{async send(x){if(s.notificationFails)throw Error('injected notification');s.notifications.push(x)}}}};
const load=Module._load;Module._load=function(n,p,m){if(n==='wx-server-sdk')return sdk;return load.call(this,n,p,m)};
const root=path.resolve(__dirname,'../..');const handlers={};
function handler(n){return handlers[n]||(handlers[n]=require(path.join(root,'cloudfunctions',n,'index.js')))}
process.env.ADMIN_SECRET_KEY='synthetic-test-key';
function seed(extra={}){const o={_id:'order1',_openid:'customer',schemaVersion:2,revision:0,status:'pending',paymentStatus:'unpaid',quoteStatus:'approved',quoteVersion:1,quoteApprovedAt:new Date(),quoteApprovedBy:'boss',pricePending:false,totalPriceCents:75,totalPrice:.75,pickupMode:'pickup',createdAt:new Date(),files:[{id:'f1',name:'sample.docx',pages:3,copies:1,color:false,doubleSided:false,printRange:''}],...extra};s.collections.orders.push(o);return o;}
let op=0, adminToken=null, adminTokenPromise=null;
// 部署暗号只用于「首次设置 / 找回密码」；业务动作一律带会话 token，与生产策略一致。
// 并发安全：页面会同时发起统计与订单两个请求，必须共用同一次签发，否则第二次会撞上「密码已设置」。
async function adminSession(){
  if(adminToken&&(s.collections.settings||[]).some(d=>d&&d._id==='adminAuth'))return adminToken;
  if(adminTokenPromise)return adminTokenPromise;
  adminToken=null;
  adminTokenPromise=(async()=>{
    const r=await handler('adminApi').main({secretKey:'synthetic-test-key',action:'adminSetupPassword',payload:{newPassword:'SyntheticAdmin123'}});
    if(!r||r.code!==0||!r.token)throw new Error('测试会话初始化失败：'+((r&&r.message)||'unknown'));
    adminToken=r.token;return adminToken;
  })();
  try{return await adminTokenPromise;}finally{adminTokenPromise=null;}
}
async function call(route,action,data={},id='order1'){const o=s.collections.orders.find(x=>x._id===id)||{};const d={operationId:'synthetic_op_'+ ++op,expectedRevision:o.revision||0,expectedQuoteVersion:o.quoteVersion||0,...data};return route==='web'?handler('adminApi').main({token:await adminSession(),action:'updateOrder',payload:{orderId:id,op:action,...d}}):handler('updateOrder').main({action,orderId:id,data:d});}
async function query(route,action,data={}){return route==='web'?handler('adminApi').main({token:await adminSession(),action:action==='queryAllOrders'?'queryOrders':action,payload:data}):handler('updateOrder').main({action,data});}
// 最小合法 docx（zip 内 [Content_Types].xml 声明 word、app.xml 写 Pages=3），
// 自动打印版建单要求服务端能真实识别页数，不能用任意字符串充当文件内容。
const DOCX_BASE64='UEsDBAoAAAAAAG2AVl12H1eVrAAAAKwAAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbDw/eG1sIHZlcnNpb249IjEuMCI/PjxUeXBlcz48T3ZlcnJpZGUgUGFydE5hbWU9Ii93b3JkL2RvY3VtZW50LnhtbCIgQ29udGVudFR5cGU9ImFwcGxpY2F0aW9uL3ZuZC5vcGVueG1sZm9ybWF0cy1vZmZpY2Vkb2N1bWVudC53b3JkcHJvY2Vzc2luZ21sLmRvY3VtZW50Lm1haW4reG1sIi8+PC9UeXBlcz5QSwMECgAAAAAAbYBWXQAAAAAAAAAAAAAAAAkAAABkb2NQcm9wcy9QSwMECgAAAAAAbYBWXbv8MM8+AAAAPgAAABAAAABkb2NQcm9wcy9hcHAueG1sPD94bWwgdmVyc2lvbj0iMS4wIj8+PFByb3BlcnRpZXM+PFBhZ2VzPjM8L1BhZ2VzPjwvUHJvcGVydGllcz5QSwECFAAKAAAAAABtgFZddh9XlawAAACsAAAAEwAAAAAAAAAAAAAAAAAAAAAAW0NvbnRlbnRfVHlwZXNdLnhtbFBLAQIUAAoAAAAAAG2AVl0AAAAAAAAAAAAAAAAJAAAAAAAAAAAAEAAAAN0AAABkb2NQcm9wcy9QSwECFAAKAAAAAABtgFZdu/wwzz4AAAA+AAAAEAAAAAAAAAAAAAAAAAAEAQAAZG9jUHJvcHMvYXBwLnhtbFBLBQYAAAAAAwADALYAAABwAQAAAAA=';
function upload(){const id='upload1',cloudPath='print-files/pending/customer/synthetic.docx',fileID=`cloud://${bucket}/${cloudPath}`;s.collections.fileUploads.push({_id:id,_openid:'customer',state:'uploaded',cloudPath,fileID,fileName:'sample.docx'});s.files.set(fileID,Buffer.from(DOCX_BASE64,'base64'));return {uploadId:id,id:'f1',name:'sample.docx',pages:3,copies:1,color:false,doubleSided:false,printRange:''};}
function appointment(){let d=new Date(Date.now()+86400000+8*3600000);return d.toISOString().slice(0,10)+'T10:00:00+08:00';}
function createPayload(){return {requestId:'synthetic_request_001',files:[upload()],pickupMode:'pickup',pickupAt:appointment(),pickupTimezone:'Asia/Shanghai',remark:''};}
module.exports={reset,get state(){return s},seed,call,query,handler,createPayload,appointment,adminSession};
reset();
