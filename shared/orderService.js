const Life = require('./orderLifecycle');
const Stations = require('./stations');
function error(e){return {code:-1,error:e.error||'INTERNAL_ERROR',message:e.error?e.message:'服务暂不可用，请保留操作身份后重试',retryable:!e.error};}
async function read(db,id){if(typeof id!=='string'||!id||id.length>128)Life.fail('订单ID无效','INVALID_ARGUMENT');try{return (await db.collection('orders').doc(id).get()).data||null}catch(e){if(/not exist|not found|DOCUMENT_NOT_EXIST/i.test(e.message))return null;throw e;}}
function resolveStationFilter(p={}){
 const forced=p.stationScope?Stations.normalizeStationId(p.stationScope):'';
 if(forced)return forced;
 const raw=p.stationId===undefined||p.stationId===''?'all':String(p.stationId).trim().toLowerCase();
 if(raw==='all'||raw==='legacy')return raw;
 const id=Stations.normalizeStationId(raw);
 if(!id)Life.fail('打印点筛选无效','INVALID_ARGUMENT');
 return id;
}
function matchesStation(order,stationFilter){
 if(!stationFilter||stationFilter==='all')return true;
 const st=Stations.normalizeStationId(order&&order.stationId);
 if(stationFilter==='legacy')return !st;
 return st===stationFilter;
}
async function mutate(db,{orderId,action,data,openid,admin,actor,stationScope}){
 const scope=stationScope?Stations.normalizeStationId(stationScope):'';
 try{return await db.runTransaction(async t=>{const o=await read(t,orderId);if(!o)Life.fail('订单不存在','NOT_FOUND');if(Life.OWNER_ACTIONS.includes(action)){if(o._openid!==openid)Life.fail('无权修改此订单','FORBIDDEN')}else{if(!admin)Life.fail('无权限执行此操作','FORBIDDEN');if(scope&&Stations.normalizeStationId(o.stationId)!==scope)Life.fail('无权操作其他打印点的订单','FORBIDDEN');}
 const r=Life.apply(o,action,data,actor,new Date());if(!r.replayed){const patch={...r.order};delete patch._id;await t.collection('orders').doc(orderId).update({data:patch})}return {code:0,order:Life.decorate(r.order),replayed:r.replayed,message:r.message||r.result.message,result:r.result};});}catch(e){return error(e);}
}
async function reassignStation(db,{orderId,targetStationId,targetStationName='',expectedRevision,note='',actor='admin',now=new Date()}={}){
 try{
  const nextId=Stations.normalizeStationId(targetStationId);
  if(!nextId)Life.fail('目标打印点无效','INVALID_ARGUMENT');
  const safeName=String(targetStationName||'').trim().slice(0,24)||`${nextId.slice(1)}号打印点`;
  const safeNote=String(note||'').trim().slice(0,120);
  const nowDate=now instanceof Date?now:new Date(now);
  return await db.runTransaction(async t=>{
   const cur=await read(t,orderId);
   if(!cur)Life.fail('订单不存在','NOT_FOUND');
   if(Number.isSafeInteger(expectedRevision)&&expectedRevision!==(cur.revision||0))Life.fail('订单已变化，请刷新后重试','STALE_REVISION');
   if(['delivered','cancelled'].includes(cur.status))Life.fail('已完成或已取消的订单无法转派打印点','BUSINESS_RULE');
   const job=cur.printJob||null;
   if(job&&job.status==='sent'){
    const updatedMs=Date.parse((job.progress&&job.progress.updatedAt)||job.sentAt||'');
    const stale=Number.isFinite(updatedMs)&&(nowDate.getTime()-updatedMs>10*60*1000);
    if(!stale)Life.fail('该订单正在当前打印机出纸中，无法转派；请等打完或异常中断后再转派','PRINT_IN_PROGRESS');
   }
   const prevId=Stations.normalizeStationId(cur.stationId)||'';
   const prevName=String(cur.stationName||'').trim()||(prevId?`${prevId.slice(1)}号打印点`:'历史单');
   if(prevId===nextId)return {code:0,order:Life.decorate(cur),message:`订单已在${safeName}`};
   const nextHistory=[...(Array.isArray(cur.stationHistory)?cur.stationHistory.slice(-19):[]),{from:prevId,fromName:prevName,to:nextId,toName:safeName,at:nowDate.toISOString(),actor:String(actor||'admin').slice(0,64),note:safeNote}];
   let nextJob=job;
   if(job&&job.status==='queued'){
    nextJob={...job,stationId:nextId,stationName:safeName,message:`已转派至${safeName}，等待对应打印电脑领取`};
   }
   const updated={...cur,stationId:nextId,stationName:safeName,...(nextJob?{printJob:nextJob}:{}),stationHistory:nextHistory,revision:(cur.revision||0)+1,updatedAt:nowDate};
   const patch={...updated};delete patch._id;
   await t.collection('orders').doc(orderId).update({data:patch});
   return {code:0,order:Life.decorate(updated),message:`已转派至${safeName}`};
  });
 }catch(e){return error(e);}
}
const filters=['all','pending','processing','ready','delivered','cancelled','financial','cancellation','printable'];
const payFilters=['all','unpaid','paid'];
const PERSON_GROUPS=['all','staffa','staffb','staffc','other'];
const DEFAULT_ATTRIBUTION_GROUPS=[
 {key:'staffa',label:'打印员A',role:'管理员 · 微信代打',isAdmin:true,aliases:['打印员A'],openids:[]},
 {key:'staffb',label:'打印员B · 小号B',role:'管理员 · 双号合并',isAdmin:true,aliases:['打印员B','StaffB','StaffBAlt'],openids:[],subBuckets:[
  {key:'staffb',label:'打印员B',aliases:['打印员B','StaffB']},
  {key:'staffbalt',label:'小号B',aliases:['小号B','StaffBAlt']}
 ]},
 {key:'staffc',label:'打印员C',role:'管理员 · 微信代打',isAdmin:true,aliases:['打印员C'],openids:[]}
];
const OTHER_ATTRIBUTION_GROUP={key:'other',label:'其他人员',role:'顾客自行注册下单',isAdmin:false};
function cleanStringList(input,maxItems,maxLen){
 const raw=Array.isArray(input)?input:(typeof input==='string'?input.split(/[,，、;\n]+/):[]);
 const out=[],seen=new Set();
 for(const item of raw){
  const s=String(item==null?'':item).trim();
  if(!s||s.length>maxLen)continue;
  const k=s.toLowerCase();
  if(seen.has(k))continue;
  seen.add(k);out.push(s);
  if(out.length>=maxItems)break;
 }
 return out;
}
function normalizeAttributionConfig(raw){
 const srcList=Array.isArray(raw)?raw:(raw&&Array.isArray(raw.groups)?raw.groups:null);
 const byKey=new Map();
 if(srcList){for(const g of srcList)if(g&&typeof g.key==='string')byKey.set(g.key,g);}
 else if(raw&&typeof raw==='object'){for(const [k,v] of Object.entries(raw))if(v&&typeof v==='object')byKey.set(k,{...v,key:k});}
 const res=DEFAULT_ATTRIBUTION_GROUPS.map(def=>{
  const custom=byKey.get(def.key);
  const label=custom&&typeof custom.label==='string'&&custom.label.trim()&&custom.label.trim().length<=24?custom.label.trim():def.label;
  const aliases=custom&&custom.aliases!==undefined?cleanStringList(custom.aliases,30,40):[...def.aliases];
  const openids=custom&&custom.openids!==undefined?cleanStringList(custom.openids,20,128):[...def.openids];
  const group={key:def.key,label,role:def.role,isAdmin:true,aliases,openids};
  if(def.subBuckets)group.subBuckets=def.subBuckets.map(sb=>({key:sb.key,label:sb.label,aliases:[...sb.aliases]}));
  return group;
 });
 Object.defineProperty(res,'_norm',{value:true,enumerable:false});
 return res;
}
function matchAttributionGroup(order,groupsInput){
 const groups=Array.isArray(groupsInput)&&groupsInput._norm?groupsInput:normalizeAttributionConfig(groupsInput);
 const openid=String(order&&order._openid||'').trim();
 const nick=String(order&&order.customer&&order.customer.nickname||'').trim().toLowerCase();
 for(const g of groups){
  const byOpenid=!!(openid&&g.openids&&g.openids.includes(openid));
  const byNick=!!(nick&&g.aliases&&g.aliases.some(a=>a.toLowerCase()===nick));
  if(byOpenid||byNick){
   let subKey=null;
   if(g.subBuckets&&g.subBuckets.length){
    const matchedSub=g.subBuckets.find(sb=>nick&&sb.aliases.some(a=>a.toLowerCase()===nick));
    subKey=matchedSub?matchedSub.key:g.subBuckets[0].key;
   }
   return {key:g.key,label:g.label,isAdmin:true,subKey};
  }
 }
 return {key:OTHER_ATTRIBUTION_GROUP.key,label:OTHER_ATTRIBUTION_GROUP.label,isAdmin:false,subKey:null};
}
function sheetsOfOrder(o){
 let sheets=0;
 for(const f of (o&&o.files)||[]){
  const p=Number.isSafeInteger(f.printPages)&&f.printPages>0?f.printPages:(Number.isSafeInteger(f.pages)&&f.pages>0?f.pages:0);
  const c=Number.isSafeInteger(f.copies)&&f.copies>0?f.copies:1;
  if(p>0)sheets+=(f.doubleSided?Math.ceil(p/2):p)*c;
 }
 return sheets;
}
function classifyBatchPay(order){
 if(!order)return {eligible:false,reason:'订单不存在'};
 const o=order.capabilities?order:Life.decorate(order);
 if(o.status==='cancelled')return {eligible:false,reason:'订单已取消'};
 const cents=amountCentsOf(o);
 if(isPaidOrder(o,cents))return {eligible:false,reason:'已完成收款'};
 if(!Number.isSafeInteger(cents)||cents<=0)return {eligible:false,reason:'金额未知或为零'};
 if(o.cancellationNeedsAttention||o.cancellation?.status==='pending')return {eligible:false,reason:'取消申请待审核'};
 const s=o.financialSummary;
 if(o.financialNeedsAttention)return {eligible:false,reason:'资金状态待核查'};
 if(s&&(!s.known||s.pendingReports>0||s.pendingRefunds>0))return {eligible:false,reason:'有待核对转账报告或待退款任务'};
 const useConfirm=!!(o.capabilities&&o.capabilities.canConfirmReceipt);
 const canRecord=o.paymentMode==='offline'||!!(s&&s.known&&!s.pendingReports&&!s.pendingRefunds);
 if(!useConfirm&&!canRecord)return {eligible:false,reason:'需人工单独核对资金'};
 return {eligible:true,op:useConfirm?'confirmReceipt':'recordReceipt',amountCents:cents,order:o};
}
function accepts(o,f){if(f==='all')return true;if(f==='financial')return o.financialNeedsAttention;if(f==='cancellation')return o.cancellationNeedsAttention;if(f==='printable')return o.status==='pending'&&o.capabilities.canAdvance;return o.status===f;}
function createdAtMs(v){if(v&&typeof v==='object'&&v.$date)v=v.$date;const t=v instanceof Date?v.getTime():Date.parse(v);return Number.isFinite(t)?t:0;}
function compareOrderDesc(a,b){const dt=createdAtMs(b.createdAt)-createdAtMs(a.createdAt);if(dt!==0)return dt;return b._id>a._id?1:b._id<a._id?-1:0;}
function cursorEncode(v){return Buffer.from(JSON.stringify(v)).toString('base64url');}
function cursorDecode(v){try{if(typeof v!=='string'||v.length>2048)throw Error();const x=JSON.parse(Buffer.from(v,'base64url'));if(!x||typeof x.last!=='string'||x.last.length>128||typeof x.high!=='string'||x.high.length>128||!Number.isFinite(Date.parse(x.at)))throw Error();if(x.lastT!==undefined&&(!Number.isSafeInteger(x.lastT)||x.lastT<0))throw Error();return x}catch(e){Life.fail('分页游标无效，请刷新','INVALID_ARGUMENT');}}
function dateKey(v){if(v&&typeof v==='object'&&v.$date)v=v.$date;const d=new Date(v);return Number.isFinite(d.getTime())?new Date(d.getTime()+8*3600000).toISOString().slice(0,10):null;}
function isValidDateKey(v){return typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v+'T00:00:00Z'))&&new Date(v+'T00:00:00Z').toISOString().slice(0,10)===v;}
function isValidMonthKey(v){return typeof v==='string'&&/^\d{4}-(0[1-9]|1[0-2])$/.test(v);}
function amountCentsOf(o){let a=o&&o.totalPriceCents;if(Number.isSafeInteger(a)&&a>=0&&a<=100000000)return a;const v=String(o&&o.totalPrice);if(/^\d+(\.\d{1,2})?$/.test(v)){const c=Math.round(Number(v)*100);if(Number.isSafeInteger(c)&&c>=0&&c<=100000000)return c;}return null;}
function isPaidOrder(o,cents){if(!o)return false;if(o.paymentStatus==='confirmed')return true;const s=o.financialSummary;return !!(s&&s.known&&Number.isSafeInteger(cents)&&cents>0&&s.netCents>=cents);}
function isUnpaidOrder(o,cents){if(!o||o.status==='cancelled')return false;if(!Number.isSafeInteger(cents)||cents<=0)return false;return !isPaidOrder(o,cents);}
function emptyBucket(extra){return {...extra,count:0,totalCents:0,paidCount:0,paidCents:0,unpaidCount:0,unpaidCents:0};}
function addToBucket(b,cents,paid,unpaid){b.count++;if(cents!==null){b.totalCents+=cents;if(paid){b.paidCount++;b.paidCents+=cents;}else if(unpaid){b.unpaidCount++;b.unpaidCents+=cents;}}}
async function* scan(db,owner,high,last){let pos=last;while(true){const q={};if(owner)q._openid=owner;if(pos)q._id=db.command.lt(pos);else if(high)q._id=db.command.lte(high);const r=await db.collection('orders').where(q).orderBy('_id','desc').limit(100).get();if(!r.data.length)return;for(const o of r.data)yield o;pos=r.data[r.data.length-1]._id;if(r.data.length<100)return;}}
async function list(db,p={},owner){
 const filter=owner?'all':(p.filter||'all'),limit=p.limit===undefined?20:p.limit;
 if(!filters.includes(filter)||!Number.isSafeInteger(limit)||limit<1||limit>100)Life.fail('查询筛选或条数无效','INVALID_ARGUMENT');
 const orderCode=p.orderCode===undefined?'':String(p.orderCode).trim().toUpperCase();
 if(p.orderCode!==undefined&&!/^[A-Z0-9]{6}$/.test(orderCode))Life.fail('转账备注号须为6位字母或数字','INVALID_ARGUMENT');
 const date=owner||p.date===undefined||p.date===''?null:String(p.date).trim();
 const month=owner||p.month===undefined||p.month===''?null:String(p.month).trim();
 const dateFrom=owner||p.dateFrom===undefined||p.dateFrom===''?null:String(p.dateFrom).trim();
 const dateTo=owner||p.dateTo===undefined||p.dateTo===''?null:String(p.dateTo).trim();
 if(date!==null&&!isValidDateKey(date))Life.fail('查询日期无效','INVALID_ARGUMENT');
 if(month!==null&&!isValidMonthKey(month))Life.fail('查询月份无效','INVALID_ARGUMENT');
 if(dateFrom!==null&&!isValidDateKey(dateFrom))Life.fail('起始日期无效','INVALID_ARGUMENT');
 if(dateTo!==null&&!isValidDateKey(dateTo))Life.fail('结束日期无效','INVALID_ARGUMENT');
 const payFilter=owner||p.payFilter===undefined?'all':String(p.payFilter);
 if(!payFilters.includes(payFilter))Life.fail('收款筛选无效','INVALID_ARGUMENT');
 const personGroup=owner||p.personGroup===undefined||p.personGroup===''?'all':String(p.personGroup).trim();
 if(!PERSON_GROUPS.includes(personGroup))Life.fail('人员板块筛选无效','INVALID_ARGUMENT');
 const stationFilter=owner?'all':resolveStationFilter(p);
 const attrGroups=personGroup!=='all'?normalizeAttributionConfig(p.attributionGroups):null;
 const excludeCancelled=!owner&&p.excludeCancelled===true;
 const unpaidFirst=!owner&&p.unpaidFirst===true;
 const page=owner||p.page===undefined?null:Number(p.page);
 if(page!==null&&(!Number.isSafeInteger(page)||page<1||page>10000))Life.fail('页码无效','INVALID_ARGUMENT');
 if(p.orderId){const o=await read(db,p.orderId);if(!o||(owner&&o._openid!==owner)||(!owner&&!matchesStation(o,stationFilter)))Life.fail('订单不存在或无权读取','NOT_FOUND');const dec=Life.decorate(o);const c0=amountCentsOf(dec);const s0=emptyBucket({});if(dec.status!=='cancelled')addToBucket(s0,c0,isPaidOrder(dec,c0),isUnpaidOrder(dec,c0));return {code:0,data:[dec],nextCursor:null,hasMore:false,total:1,page:1,pageSize:limit,totalPages:1,summary:s0,snapshotAt:new Date().toISOString()};}
 const c=p.cursor?cursorDecode(p.cursor):null;if(c&&(c.filter!==filter||c.owner!==(owner||'')||(c.orderCode||'')!==orderCode))Life.fail('游标不属于当前查询','INVALID_ARGUMENT');
 if(owner){
  const at=c?.at||new Date().toISOString();
  const matched=[];
  for await(const raw of scan(db,owner)){
   if(orderCode&&String(raw._id||'').slice(-6).toUpperCase()!==orderCode)continue;
   matched.push({raw,t:createdAtMs(raw.createdAt)});
  }
  matched.sort((a,b)=>{const dt=b.t-a.t;if(dt!==0)return dt;return b.raw._id>a.raw._id?1:b.raw._id<a.raw._id?-1:0;});
  const total=matched.length,totalPages=Math.max(1,Math.ceil(total/limit));
  let high=c?.high,last=null,lastT=null;const data=[];
  const hasCursorTime=c&&typeof c.lastT==='number';
  for(const item of matched){
   const raw=item.raw,t=item.t;
   if(c){if(hasCursorTime?(t>c.lastT||(t===c.lastT&&raw._id>=c.last)):raw._id>=c.last)continue;}
   if(!high)high=raw._id;
   if(data.length===limit)return {code:0,data,hasMore:true,nextCursor:cursorEncode({last,lastT,high,at,filter,owner,orderCode}),total,page:c?null:1,pageSize:limit,totalPages,snapshotAt:at};
   const o=Life.decorate(raw);
   if(raw.financialNeedsAttention===true)o.financialNeedsAttention=true;
   if(raw.cancellationNeedsAttention===true)o.cancellationNeedsAttention=true;
   data.push(o);last=o._id;lastT=t;
  }
  return {code:0,data,hasMore:false,nextCursor:null,total,page:c?null:1,pageSize:limit,totalPages,snapshotAt:at};
 }
 const all=[];for await(const raw of scan(db,owner))all.push(raw);
 all.sort(compareOrderDesc);
 const at=c?.at||new Date().toISOString();
 const hasDateScope=!!(date||month||dateFrom||dateTo);
 const scopeMatched=[];
 const summary=emptyBucket({});
 for(const raw of all){
  if(!matchesStation(raw,stationFilter))continue;
  if(hasDateScope){
   const dk=dateKey(raw.createdAt);
   if(!dk)continue;
   if(date&&dk!==date)continue;
   if(month&&!dk.startsWith(month+'-'))continue;
   if(dateFrom&&dk<dateFrom)continue;
   if(dateTo&&dk>dateTo)continue;
  }
  if(personGroup!=='all'&&matchAttributionGroup(raw,attrGroups).key!==personGroup)continue;
  const o=Life.decorate(raw); // Existing historical todo markers stay discoverable; no batch migration.
  if(raw.financialNeedsAttention===true)o.financialNeedsAttention=true;
  if(raw.cancellationNeedsAttention===true)o.cancellationNeedsAttention=true;
  if(excludeCancelled&&o.status==='cancelled')continue;
  if(!(orderCode?o._id.slice(-6).toUpperCase()===orderCode:accepts(o,filter)))continue;
  const cents=amountCentsOf(o),paid=isPaidOrder(o,cents),unpaid=isUnpaidOrder(o,cents);
  if(o.status!=='cancelled')addToBucket(summary,cents,paid,unpaid);
  if(payFilter==='paid'&&!paid)continue;
  if(payFilter==='unpaid'&&!unpaid)continue;
  scopeMatched.push({o,t:createdAtMs(raw.createdAt),paid,unpaid});
 }
 const total=scopeMatched.length,totalPages=Math.max(1,Math.ceil(total/limit));
 if(!c&&page!==null){
  if(unpaidFirst)scopeMatched.sort((a,b)=>(a.unpaid===b.unpaid?0:(a.unpaid?-1:1)));
  const start=(page-1)*limit,slice=scopeMatched.slice(start,start+limit);
  const data=slice.map(x=>x.o),hasMore=start+limit<total;
  const lastItem=slice[slice.length-1],firstItem=scopeMatched[0];
  const nextCursor=hasMore&&lastItem&&firstItem&&!unpaidFirst&&!hasDateScope&&payFilter==='all'&&!excludeCancelled&&personGroup==='all'&&stationFilter==='all'
   ?cursorEncode({last:lastItem.o._id,lastT:lastItem.t,high:firstItem.o._id,at,filter,owner:owner||'',orderCode}):null;
  return {code:0,data,hasMore,nextCursor,total,page,pageSize:limit,totalPages,summary,snapshotAt:at};
 }
 let high=c?.high,last=null,lastT=null;const data=[];
 const hasCursorTime=c&&typeof c.lastT==='number';
 for(const item of scopeMatched){
  const o=item.o,t=item.t;
  if(c){if(hasCursorTime?(t>c.lastT||(t===c.lastT&&o._id>=c.last)):o._id>=c.last)continue;}
  if(!high)high=o._id;
  if(data.length===limit)return {code:0,data,hasMore:true,nextCursor:cursorEncode({last,lastT,high,at,filter,owner:owner||'',orderCode}),total,page:c?null:1,pageSize:limit,totalPages,summary,snapshotAt:at};
  data.push(o);last=o._id;lastT=t;
 }
 return {code:0,data,hasMore:false,nextCursor:null,total,page:c?null:1,pageSize:limit,totalPages,summary,snapshotAt:at};
}
function makeAttributionPeriod(attrGroups){
 const makeGroup=g=>{
  const b={...emptyBucket({key:g.key,label:g.label,role:g.role,isAdmin:!!g.isAdmin}),sheets:0};
  if(g.subBuckets&&g.subBuckets.length){
   b.sub={};
   for(const sb of g.subBuckets)b.sub[sb.key]={key:sb.key,label:sb.label,count:0,totalCents:0,paidCents:0,unpaidCents:0};
  }
  return b;
 };
 const groups=[...attrGroups.map(makeGroup),makeGroup(OTHER_ATTRIBUTION_GROUP)];
 const byKey=Object.fromEntries(groups.map(g=>[g.key,g]));
 return {total:{...emptyBucket({}),sheets:0},groups,byKey};
}
function addToAttributionPeriod(period,match,cents,paid,unpaid,sheets){
 addToBucket(period.total,cents,paid,unpaid);
 period.total.sheets+=sheets;
 const g=period.byKey[match.key]||period.byKey.other;
 addToBucket(g,cents,paid,unpaid);
 g.sheets+=sheets;
 if(match.subKey&&g.sub&&g.sub[match.subKey]){
  const sb=g.sub[match.subKey];
  sb.count++;
  if(cents!==null){sb.totalCents+=cents;if(paid)sb.paidCents+=cents;else if(unpaid)sb.unpaidCents+=cents;}
 }
}
function makeStationPeriod(stationsList){
 const list=Stations.normalizeStationsConfig(stationsList);
 const groups=[
  ...list.map(st=>({...emptyBucket({id:st.id,code:st.code,name:st.name,location:st.location,managerNote:st.managerNote}),sheets:0})),
  {...emptyBucket({id:'legacy',code:'',name:'历史老单',location:'',managerNote:'升级前订单'}),sheets:0}
 ];
 const byId=Object.fromEntries(groups.map(g=>[g.id,g]));
 return {total:{...emptyBucket({}),sheets:0},groups,byId};
}
function addToStationPeriod(period,stationId,cents,paid,unpaid,sheets){
 addToBucket(period.total,cents,paid,unpaid);
 period.total.sheets+=sheets;
 const key=Stations.normalizeStationId(stationId)||'legacy';
 const g=period.byId[key]||period.byId.legacy;
 addToBucket(g,cents,paid,unpaid);
 g.sheets+=sheets;
}
async function statistics(db,p={}){
 const date=p.date||dateKey(new Date());
 if(!isValidDateKey(date))Life.fail('统计日期无效','INVALID_ARGUMENT');
 const stationFilter=resolveStationFilter(p);
 const stationsList=Stations.normalizeStationsConfig(p.stations);
 const nowMs=Date.now();
 let completedCount=0,revenueCents=0,unknownAmountCount=0,unknownDateCount=0,refundsRecordedCents=0;
 const todayKey=dateKey(new Date(nowMs)),yesterdayKey=dateKey(new Date(nowMs-86400000));
 const weekFrom=dateKey(new Date(nowMs-6*86400000)),monthFrom=dateKey(new Date(nowMs-29*86400000));
 const attrGroups=normalizeAttributionConfig(p.attributionGroups);
 const attrDay=makeAttributionPeriod(attrGroups);
 const attrWeek=makeAttributionPeriod(attrGroups);
 const attrMonth=makeAttributionPeriod(attrGroups);
 const attrAll=makeAttributionPeriod(attrGroups);
 const stDay=makeStationPeriod(stationsList);
 const stWeek=makeStationPeriod(stationsList);
 const stMonth=makeStationPeriod(stationsList);
 const stAll=makeStationPeriod(stationsList);
 const nickCountMap=new Map();
 const allTime={...emptyBucket({}),cancelledCount:0,unknownAmountCount:0};
 const dailyMap=new Map(),monthlyMap=new Map(),monthDays=new Map();
 for await(const raw of scan(db)){
  if(!matchesStation(raw,stationFilter))continue;
  const o=Life.decorate(raw);
  const amount=amountCentsOf(o);
  if(o.status==='delivered'){
   if(!o.deliveredAt||!dateKey(o.deliveredAt))unknownDateCount++;
   else if(dateKey(o.deliveredAt)===date){
    completedCount++;
    if(amount===null)unknownAmountCount++;else revenueCents+=amount;
   }
  }
  for(const t of o.refundTasks||[])if(t.status==='completed'&&dateKey(t.completedAt)===date)refundsRecordedCents+=t.amountCents;
  if(o.status==='cancelled'){allTime.cancelledCount++;continue;}
  if(amount===null)allTime.unknownAmountCount++;
  const paid=isPaidOrder(o,amount),unpaid=isUnpaidOrder(o,amount);
  const sheets=sheetsOfOrder(o);
  const match=matchAttributionGroup(o,attrGroups);
  addToBucket(allTime,amount,paid,unpaid);
  addToAttributionPeriod(attrAll,match,amount,paid,unpaid,sheets);
  addToStationPeriod(stAll,raw.stationId,amount,paid,unpaid,sheets);
  const rawNick=String(o.customer&&o.customer.nickname||'').trim();
  if(rawNick){
   const nk=rawNick.toLowerCase();
   const prev=nickCountMap.get(nk);
   if(prev)prev.count++;
   else nickCountMap.set(nk,{nickname:rawNick,count:1,groupKey:match.key});
  }
  const dk=dateKey(raw.createdAt);
  if(dk){
   if(!dailyMap.has(dk))dailyMap.set(dk,emptyBucket({date:dk}));
   addToBucket(dailyMap.get(dk),amount,paid,unpaid);
   const mk=dk.slice(0,7);
   if(!monthlyMap.has(mk))monthlyMap.set(mk,emptyBucket({month:mk}));
   addToBucket(monthlyMap.get(mk),amount,paid,unpaid);
   if(!monthDays.has(mk))monthDays.set(mk,new Set());
   monthDays.get(mk).add(dk);
   if(dk===todayKey){addToAttributionPeriod(attrDay,match,amount,paid,unpaid,sheets);addToStationPeriod(stDay,raw.stationId,amount,paid,unpaid,sheets);}
   if(dk>=weekFrom&&dk<=todayKey){addToAttributionPeriod(attrWeek,match,amount,paid,unpaid,sheets);addToStationPeriod(stWeek,raw.stationId,amount,paid,unpaid,sheets);}
   if(dk>=monthFrom&&dk<=todayKey){addToAttributionPeriod(attrMonth,match,amount,paid,unpaid,sheets);addToStationPeriod(stMonth,raw.stationId,amount,paid,unpaid,sheets);}
  }
 }
 const daily=[...dailyMap.values()].sort((a,b)=>b.date.localeCompare(a.date));
 const monthly=[...monthlyMap.values()].sort((a,b)=>b.month.localeCompare(a.month)).map(m=>({...m,daysCount:monthDays.get(m.month)?monthDays.get(m.month).size:0}));
 const today=dailyMap.get(todayKey)||emptyBucket({date:todayKey});
 const yesterday=dailyMap.get(yesterdayKey)||emptyBucket({date:yesterdayKey});
 const strip=x=>({total:x.total,groups:x.groups});
 const knownNicknames=[...nickCountMap.values()].sort((a,b)=>b.count-a.count).slice(0,30);
 const configOut=attrGroups.map(g=>({key:g.key,label:g.label,role:g.role,aliases:[...g.aliases],openids:[...g.openids]}));
 return {
  code:0,date,timezone:'Asia/Shanghai',stationFilter,
  completedCount,revenueCents,unknownAmountCount,unknownDateCount,refundsRecordedCents,
  ledger:{timezone:'Asia/Shanghai',todayKey,yesterdayKey,allTime,today,yesterday,daily,monthly},
  stationBreakdown:{
   timezone:'Asia/Shanghai',
   ranges:{day:todayKey,week:`${weekFrom} ~ ${todayKey}`,month:`${monthFrom} ~ ${todayKey}`},
   periods:{day:strip(stDay),week:strip(stWeek),month:strip(stMonth),all:strip(stAll)}
  },
  attribution:{
   timezone:'Asia/Shanghai',
   ranges:{day:todayKey,week:`${weekFrom} ~ ${todayKey}`,month:`${monthFrom} ~ ${todayKey}`},
   config:configOut,
   knownNicknames,
   periods:{day:strip(attrDay),week:strip(attrWeek),month:strip(attrMonth),all:strip(attrAll)}
  }
 };
}
async function batchEligible(db,p={}){
 const date=p.date===undefined||p.date===''?null:String(p.date).trim();
 const month=p.month===undefined||p.month===''?null:String(p.month).trim();
 const dateFrom=p.dateFrom===undefined||p.dateFrom===''?null:String(p.dateFrom).trim();
 const dateTo=p.dateTo===undefined||p.dateTo===''?null:String(p.dateTo).trim();
 if(date!==null&&!isValidDateKey(date))Life.fail('查询日期无效','INVALID_ARGUMENT');
 if(month!==null&&!isValidMonthKey(month))Life.fail('查询月份无效','INVALID_ARGUMENT');
 if(dateFrom!==null&&!isValidDateKey(dateFrom))Life.fail('起始日期无效','INVALID_ARGUMENT');
 if(dateTo!==null&&!isValidDateKey(dateTo))Life.fail('结束日期无效','INVALID_ARGUMENT');
 const personGroup=p.personGroup===undefined||p.personGroup===''?'all':String(p.personGroup).trim();
 if(!PERSON_GROUPS.includes(personGroup))Life.fail('人员板块筛选无效','INVALID_ARGUMENT');
 const stationFilter=resolveStationFilter(p);
 const limit=p.limit===undefined?100:Number(p.limit);
 if(!Number.isSafeInteger(limit)||limit<1||limit>100)Life.fail('单批条数须为 1-100','INVALID_ARGUMENT');
 const attrGroups=normalizeAttributionConfig(p.attributionGroups);
 const hasDateScope=!!(date||month||dateFrom||dateTo);
 const all=[];for await(const raw of scan(db))all.push(raw);
 all.sort(compareOrderDesc);
 const eligible=[],skipped=[];
 let totalEligibleCents=0,truncated=false;
 for(const raw of all){
  if(!matchesStation(raw,stationFilter))continue;
  if(hasDateScope){
   const dk=dateKey(raw.createdAt);
   if(!dk)continue;
   if(date&&dk!==date)continue;
   if(month&&!dk.startsWith(month+'-'))continue;
   if(dateFrom&&dk<dateFrom)continue;
   if(dateTo&&dk>dateTo)continue;
  }
  const match=matchAttributionGroup(raw,attrGroups);
  if(personGroup!=='all'&&match.key!==personGroup)continue;
  const o=Life.decorate(raw);
  if(raw.financialNeedsAttention===true)o.financialNeedsAttention=true;
  if(raw.cancellationNeedsAttention===true)o.cancellationNeedsAttention=true;
  if(o.status==='cancelled')continue;
  const cents=amountCentsOf(o);
  if(isPaidOrder(o,cents))continue;
  const check=classifyBatchPay(o);
  const firstFile=(o.files&&o.files[0]&&o.files[0].name)||'打印文件';
  const fileSummary=(o.files&&o.files.length>1)?`${firstFile} 等 ${o.files.length} 份`:firstFile;
  const item={
   orderId:o._id,
   code:String(o._id||'').slice(-6).toUpperCase(),
   nickname:String(o.customer&&o.customer.nickname||'').trim()||'未留称呼',
   groupKey:match.key,
   groupLabel:match.label,
   createdAt:o.createdAt,
   status:o.status,
   displayStatus:o.displayStatus,
   amountCents:cents,
   fileSummary,
   sheets:sheetsOfOrder(o),
   revision:o.revision||0,
   quoteVersion:o.quoteVersion||0
  };
  if(check.eligible){
   if(eligible.length>=limit){truncated=true;continue;}
   eligible.push(item);
   totalEligibleCents+=check.amountCents;
  }else{
   skipped.push({...item,reason:check.reason});
  }
 }
 return {code:0,eligible,skipped,totalEligibleCents,truncated};
}
module.exports={mutate,reassignStation,list,statistics,batchEligible,read,error,DEFAULT_ATTRIBUTION_GROUPS,normalizeAttributionConfig,matchAttributionGroup,classifyBatchPay,sheetsOfOrder};
