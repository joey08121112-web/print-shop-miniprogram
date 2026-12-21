// Local rules shared by independently deployed order handlers. No external effects here.
const Quote = require('./quote');
const crypto = require('crypto');
const MAX = 100000000;
const OWNER_ACTIONS = ['reportTransfer','requestCancellation','userCancelOrder','withdrawCancellation'];
const FIELDS = {
 reportTransfer:['amountCents','quoteVersion','transferredAt'], requestCancellation:['reason'], userCancelOrder:['reason'], withdrawCancellation:['cancellationId'],
 recordReceipt:['amountCents','quoteVersion','receiptKey','receivedAt','reportId','note'], confirmReceipt:['amountCents','quoteVersion','receiptKey','receivedAt','note'], revokeReceipt:['receiptId','note'], resolveTransferReport:['reportId','resolution','note'],
 confirmPayment:['note'],confirmFulfillment:['note'],confirmZeroPayment:[],
 approveCancellation:['cancellationId','retainedCents','note'],cancelOrder:['retainedCents','note'],rejectCancellation:['cancellationId','note'],
 createRefundTask:['amountCents','reason'],cancelRefundTask:['taskId','reason'],completeRefundTask:['taskId','amountCents','refundedAt','note'],
 verifyLegacyFunds:['amountCents','receivedAt','receiptKey','note'],advanceStatus:['nextStatus'],revertStatus:['targetStatus','note'],
 recalcPrice:['files','reviewed','deliveryFeeMode','deliveryFee','adjustment']
};
function fail(message,error='BUSINESS_RULE'){throw Object.assign(new Error(message),{error});}
function text(v,label){if(typeof v!=='string'||!v.trim()||v.length>200)fail(label+'须为1–200字','INVALID_ARGUMENT');return v.trim();}
function cents(v,zero=false){if(!Number.isSafeInteger(v)||v<(zero?0:1)||v>MAX)fail('金额须为规定范围内的整数分','INVALID_ARGUMENT');return v;}
function identity(v,label='操作ID'){if(typeof v!=='string'||!/^[A-Za-z0-9_-]{8,64}$/.test(v))fail(label+'格式无效','INVALID_ARGUMENT');return v;}
function actualTime(v,now){if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/.test(v)||!Number.isFinite(Date.parse(v))||Date.parse(v)>now.getTime())fail('实际时间无效或晚于当前时间','INVALID_ARGUMENT');return new Date(v).toISOString();}
function canonical(x){if(Array.isArray(x))return '['+x.map(canonical).join(',')+']';if(x&&typeof x==='object')return '{'+Object.keys(x).sort().filter(k=>x[k]!==undefined).map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}';return JSON.stringify(x);}
function digest(x){return crypto.createHash('sha256').update(canonical(x)).digest('hex');}
function payload(action,p){if(!FIELDS[action])fail('未知操作','INVALID_ARGUMENT');return Object.fromEntries(FIELDS[action].filter(k=>p[k]!==undefined).map(k=>[k,p[k]]));}
function legacyUnknown(o){return o.schemaVersion!==2 && !o.legacyFundsVerified && (o.paymentStatus==='confirmed'||['processing','ready','delivered'].includes(o.status)||o.legacyFinancialUnknown===true);}
function summary(o){const reports=o.transferReports||[],receipts=o.receipts||[],tasks=o.refundTasks||[];
 const known=!legacyUnknown(o),received=(o.legacyVerifiedCents||0)+receipts.filter(x=>!x.revoked).reduce((n,x)=>n+x.amountCents,0),refunded=tasks.filter(x=>x.status==='completed').reduce((n,x)=>n+x.amountCents,0);
 if(!Number.isSafeInteger(received)||received>MAX||!Number.isSafeInteger(refunded)||refunded>received)fail('累计资金异常，请人工核查');
 return {known,receivedCents:known?received:null,refundedCents:known?refunded:null,netCents:known?received-refunded:null,differenceCents:known&&Quote.isApproved(o)?received-refunded-o.totalPriceCents:null,pendingReports:reports.filter(x=>x.status==='pending').length,pendingRefunds:tasks.filter(x=>x.status==='pending').length};}
function hasNewFinance(o){return (o.receipts||[]).length>0||(o.transferReports||[]).length>0||(o.refundTasks||[]).length>0||!!o.legacyFundsVerified;}
function legacyContinues(o) { return o.schemaVersion !== 2 && !o.legacyFundsVerified && !(o.receipts || []).length && !(o.refundTasks || []).length && !(o.transferReports || []).some(r => r.status === 'pending') && !cancellationPending(o) && o.status !== 'cancelled'; }
function cancellationPending(o){return o.cancellation?.status==='pending';}
function financialAttention(o,s=summary(o)){
 if(s.pendingReports||s.pendingRefunds)return true;
 if(!s.known)return !legacyContinues(o);
 if(o.status==='cancelled')return s.netCents!==(o.settlementRetainedCents||0);
 if(s.receivedCents>0||s.refundedCents>0)return !Quote.isApproved(o)||s.netCents!==o.totalPriceCents||!o.fulfillmentConfirmation||o.fulfillmentConfirmation.quoteVersion!==o.quoteVersion;
 return false;
}
function isOffline(o){return !!(o&&o.paymentMode==='offline');}
function ready(o,s=summary(o)){
 if(o.status==='cancelled'||cancellationPending(o)||s.pendingReports||s.pendingRefunds)return false;
 if(isOffline(o))return true;
 if(legacyContinues(o)&&o.paymentStatus==='confirmed')return true;
 const c=o.fulfillmentConfirmation;
 return s.known&&Quote.isApproved(o)&&!!c&&c.quoteVersion===o.quoteVersion&&c.amountCents===o.totalPriceCents&&s.netCents===o.totalPriceCents&&o.paymentStatus==='confirmed';
}
function decorate(o){const s=summary(o),cancel=cancellationPending(o),offline=isOffline(o),attention=offline?false:financialAttention(o,s),strictConfirm=s.known&&Quote.isApproved(o)&&!cancel&&!s.pendingReports&&!s.pendingRefunds&&s.netCents===o.totalPriceCents;
 const activeReceipts=(o.receipts||[]).filter(r=>!r.revoked);
 const lastActive=activeReceipts[activeReceipts.length-1]||null;
 const capabilities={canPay:offline?false:Quote.canPay(o)&&!attention&&!cancel,canPrice:Quote.canPrice(o)&&!cancel,
 canRequestCancellation:!['cancelled','delivered'].includes(o.status)&&!cancel,canWithdrawCancellation:cancel,
 canAdvance:ready(o,s)&&['pending','processing','ready'].includes(o.status),canConfirmFulfillment:offline?false:strictConfirm&&o.status==='pending'&&o.totalPriceCents>0,
 canConfirmZeroPayment:offline?false:strictConfirm&&o.status==='pending'&&o.totalPriceCents===0&&s.receivedCents===0,
 canReportTransfer:offline?false:(o.status==='cancelled'||Quote.isApproved(o)&&o.totalPriceCents>0)&&!s.pendingReports,
 canConfirmReceipt:offline?false:o.schemaVersion===2&&o.status==='pending'&&o.paymentStatus!=='confirmed'&&Quote.isApproved(o)&&o.totalPriceCents>0&&s.known&&!attention&&o.financialNeedsAttention!==true&&!cancel&&!activeReceipts.length&&!(o.transferReports||[]).length&&!(o.refundTasks||[]).length&&!o.legacyFundsVerified,
 canRevokeReceipt:!!(o.status!=='cancelled'&&!cancel&&s.known&&lastActive&&(s.receivedCents-lastActive.amountCents)>=s.refundedCents),
 canRevertStatus:!!(o.status!=='cancelled'&&!cancel&&['delivered','ready','processing'].includes(o.status))};
 let displayStatus=o.status==='cancelled'?'已取消':o.status==='delivered'?'已完成':o.status==='ready'?'待取件 / 配送':o.status==='processing'?'打印中':offline?'待打印':o.paymentStatus==='confirmed'?'已收款待打印':!Quote.isApproved(o)?'待核价':o.totalPriceCents===0?'待确认免收款':'待付款';
 if(cancel)displayStatus=['processing','ready'].includes(o.status)?'暂停处理 / 取消协商待审':'取消待审核';else if(s.pendingRefunds)displayStatus='待人工退款';else if(s.pendingReports)displayStatus='已报告转账，待核对';else if(attention)displayStatus='资金待核查';
 return {...o,revision:o.revision||0,quoteVersion:o.quoteVersion||0,financialSummary:s,financialNeedsAttention:attention,cancellationNeedsAttention:cancel,capabilities,displayStatus,appointmentUncertain:!o.pickupAt};
}
function append(a,v,max,label){if(a.length>=max)fail(label+'记录已达上限，请联系店家人工核查','LIMIT_REACHED');a.push(v);}
function versionKnown(o,v){return Number.isSafeInteger(v)&&v>0&&(v===o.quoteVersion&&Quote.isApproved(o)||(o.quoteHistory||[]).some(q=>q.version===v));}
function copyOrder(value) {
 if(value instanceof Date)return new Date(value.getTime());
 if(Array.isArray(value))return value.map(copyOrder);
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,copyOrder(v)]));
 return value;
}
function apply(original,action,p,actor,now){
 const o=copyOrder(original);p=p||{};identity(p.operationId);const effective=payload(action,p),hash=digest({action,payload:effective});
 const old=(o.operations||[]).find(x=>x.id===p.operationId);
 if(old){if(old.digest!==hash||old.actor!==actor)fail('相同操作ID的内容或身份不一致','OPERATION_CONFLICT');return {replayed:true,order:original,result:old.result};}
 if(!Number.isSafeInteger(p.expectedRevision)||p.expectedRevision!==(o.revision||0))fail('订单已变化，请刷新后重新确认','STALE_REVISION');
 if(!Number.isSafeInteger(p.expectedQuoteVersion)||p.expectedQuoteVersion!==(o.quoteVersion||0))fail('报价已变化，请刷新后重新确认','STALE_QUOTE');
 const id=prefix=>prefix+'_'+crypto.createHash('sha256').update(o._id+':'+p.operationId+':'+prefix).digest('hex').slice(0,20);
 o.transferReports=o.transferReports||[];o.receipts=o.receipts||[];o.refundTasks=o.refundTasks||[];o.cancellationHistory=o.cancellationHistory||[];o.operations=o.operations||[];
 if(o.operations.length>=200)fail('操作记录已达上限，请人工核查','LIMIT_REACHED');
 let message='更新成功';
 const s=summary(o);
 const task=(amount,reason)=>{cents(amount);if(o.refundTasks.some(t=>t.status==='pending'))fail('已有待执行退款任务，请先核对该任务');append(o.refundTasks,{id:id('refund'),amountCents:amount,reason,status:'pending',createdAt:now,actor},30,'退款');};
 const automaticRefund=()=>{const v=summary(o);if(o.status==='cancelled'&&v.known&&v.netCents>(o.settlementRetainedCents||0)&&!o.refundTasks.some(x=>x.status==='pending'))task(v.netCents-(o.settlementRetainedCents||0),'取消协商后应人工退回');};
 const currentCancel=()=>{if(!cancellationPending(o)||p.cancellationId!==o.cancellation.id)fail('取消申请已变化，请刷新确认');return o.cancellation;};
 const cancelPrintJob=()=>{if(!o.printJob||(o.printJob.status!=='queued'&&o.printJob.status!=='sent'))return;const nowIso=(now instanceof Date?now:new Date(now)).toISOString();const next={...o.printJob,status:'cancelled',cancelledAt:nowIso,message:'订单已取消，打印任务已撤销'};if(next.alert&&typeof next.alert==='object'&&!next.alert.resolvedAt)next.alert={...next.alert,resolvedAt:nowIso};if(o.printJob.progress&&typeof o.printJob.progress==='object')next.progress={...o.printJob.progress,phase:'cancelled',currentIndex:-1,currentFileId:'',currentFileName:'',updatedAt:nowIso};o.printJob=next;};
 const settle=()=>{if(['delivered','cancelled'].includes(o.status))fail('已完成或已取消订单不能再次取消');const note=isOffline(o)&&(!p.note||!String(p.note).trim())?'店家取消打印':text(p.note,'协商说明');const retained=isOffline(o)&&p.retainedCents===undefined?0:p.retainedCents;cents(retained,true);if(s.known?retained>s.netCents:retained!==0)fail('保留费用超过可核实金额；未知资金须先人工核查');const c=o.cancellation||{id:id('cancel'),originalStatus:o.status,actor,requestedAt:now,reason:'店家协商取消'};o.cancellation={...c,status:'approved',resolvedAt:now,resolvedBy:actor,note,retainedCents:retained};if(!s.known)o.legacyFinancialUnknown=true;o.status='cancelled';cancelPrintJob();o.settlementRetainedCents=retained;automaticRefund();message=isOffline(o)?'已取消打印任务':'已登记取消；资金仍按记录核查，未自动退款';};
 switch(action){
 case 'recalcPrice':Object.assign(o,Quote.approve(o,p,actor,now));message='报价已批准，请核对最新版本';break;
 case 'reportTransfer':
  cents(p.amountCents);if(!versionKnown(o,p.quoteVersion))fail('所见报价版本不存在，请联系店家核查');if(o.totalPriceCents===0&&o.status!=='cancelled')fail('零元订单无需报告转账');if(o.transferReports.some(r=>r.status==='pending'))fail('已有待核对转账报告，请勿重复提交');
  append(o.transferReports,{id:id('report'),amountCents:p.amountCents,quoteVersion:p.quoteVersion,reportedAt:now,transferredAt:p.transferredAt?actualTime(p.transferredAt,now):null,status:'pending',actor},20,'转账报告');message='已报告转账，待店家核对';break;
 case 'resolveTransferReport':{const r=o.transferReports.find(x=>x.id===p.reportId&&x.status==='pending');if(!r||p.resolution!=='not_received')fail('报告已处理或核对结果无效');Object.assign(r,{status:'not_received',resolvedAt:now,resolvedBy:actor,note:text(p.note,'核对说明')});break;}
 case 'confirmReceipt':case 'recordReceipt':{
  const confirm=action==='confirmReceipt';
  if(confirm&&(!decorate(o).capabilities.canConfirmReceipt||p.quoteVersion!==o.quoteVersion||p.amountCents!==o.totalPriceCents))fail('本单金额或资金状态需单独核查，请使用实际到账登记，不可直接确认收款');
  cents(p.amountCents);identity(p.receiptKey,'核对标识');const note=text(p.note,'核对说明'),receivedAt=actualTime(p.receivedAt,now);
  if(!versionKnown(o,p.quoteVersion)&&!(o.schemaVersion!==2&&p.quoteVersion===0))fail('到账关联报价版本无效');
  if(o.receipts.some(r=>r.receiptKey===p.receiptKey)||o.legacyReceiptKey===p.receiptKey)fail('该核对标识已登记，请先查历史记录');
  let report;if(p.reportId){report=o.transferReports.find(x=>x.id===p.reportId&&x.status==='pending');if(!report)fail('报告已经处理，不能重复核款');}
  append(o.receipts,{id:id('receipt'),receiptKey:p.receiptKey,reportId:p.reportId||null,amountCents:p.amountCents,quoteVersion:p.quoteVersion,receivedAt,recordedAt:now,actor,note},50,'到账');
  if(report)Object.assign(report,{status:'received',resolvedAt:now,resolvedBy:actor,note});automaticRefund();
  if(confirm){o.fulfillmentConfirmation={quoteVersion:o.quoteVersion,amountCents:o.totalPriceCents,at:now,actor,kind:'funds',note};o.paymentStatus='confirmed';message='已核对本单到账并确认收款，等待安排打印';}
  else message='已登记核实到账，尚需核对履约条件';break;
 }
 case 'revokeReceipt':{
  if(o.status==='cancelled'||cancellationPending(o))fail('已取消或取消协商中的订单不可直接撤销收款');
  if(!s.known)fail('历史资金未核清，不可直接撤销收款');
  const active=o.receipts.filter(r=>!r.revoked);
  const target=p.receiptId?active.find(r=>r.id===p.receiptId):active[active.length-1];
  if(!target)fail('没有可撤销的收款记录');
  if(s.receivedCents-target.amountCents<s.refundedCents)fail('该笔收款已关联退款记录，不可直接撤销');
  const note=p.note!==undefined&&String(p.note).trim()?text(p.note,'撤销说明'):'店主撤销误点收款';
  Object.assign(target,{revoked:true,revokedAt:now,revokedBy:actor,revokeNote:note});
  if(target.reportId){const rep=o.transferReports.find(x=>x.id===target.reportId&&x.status==='received');if(rep)Object.assign(rep,{status:'pending',resolvedAt:null,resolvedBy:null,note:'原收款已撤销，待重新核对'});}
  const nextS=summary(o);
  if(!nextS.known||!Quote.isApproved(o)||nextS.netCents<o.totalPriceCents){o.fulfillmentConfirmation=null;if(o.paymentStatus==='confirmed')o.paymentStatus='unpaid';}
  message='已取消确认收款，订单已退回未收款状态';break;
 }
 case 'verifyLegacyFunds':if(o.schemaVersion===2||o.legacyFundsVerified)fail('仅允许一次核实历史未知资金');o.legacyVerifiedCents=cents(p.amountCents,true);o.legacyReceiptKey=identity(p.receiptKey,'核对标识');o.legacyFundsVerification={actor,at:now,receivedAt:actualTime(p.receivedAt,now),note:text(p.note,'历史核对依据')};o.legacyFundsVerified=true;automaticRefund();break;
 case 'confirmPayment':case 'confirmFulfillment':case 'confirmZeroPayment':{
  if(o.status!=='pending'||!Quote.isApproved(o)||!s.known||cancellationPending(o)||s.pendingReports||s.pendingRefunds||s.netCents!==o.totalPriceCents)fail('到账、报价、取消或退款尚未核清，不能确认履约');
  const zero=action==='confirmZeroPayment';if(zero?(o.totalPriceCents!==0||s.receivedCents!==0):o.totalPriceCents===0)fail('零元须使用免收款确认，且不可存在真实款项');
  o.fulfillmentConfirmation={quoteVersion:o.quoteVersion,amountCents:o.totalPriceCents,at:now,actor,kind:zero?'zero':'funds',note:zero?'已确认免收款':text(p.note,'资金核对说明')};o.paymentStatus='confirmed';message=zero?'已确认免收款':'已核对收款，可按规格人工处理';break;
 }
 case 'requestCancellation':case 'userCancelOrder':{
  if(['cancelled','delivered'].includes(o.status))fail('该订单不能自助取消，请联系店家');if(cancellationPending(o))fail('已有取消申请待审核');
  const reason=text(p.reason,'申请原因');if(o.cancellation)append(o.cancellationHistory,o.cancellation,20,'取消历史');
  o.cancellation={id:id('cancel'),status:'pending',reason,requestedAt:now,actor,originalStatus:o.status};
  // 自动打印版：除「从未报价」的新单外，系统自动定价（v1、老板未改价）且无资金事实的单也可直接取消——
  // 老板从未介入，取消不应再产生人工审核。
  const noMoneyNew=o.schemaVersion===2&&o.status==='pending'&&!hasNewFinance(o)&&o.paymentStatus!=='confirmed';
  const untouchedNew=(isOffline(o)&&o.status==='pending')||(noMoneyNew&&(((o.quoteVersion||0)===0&&!o.quoteApprovedAt)||(o.quoteApprovedBy==='auto'&&(o.quoteVersion||0)===1&&!(o.quoteHistory||[]).length)));
  if(untouchedNew){
   o.cancellation={...o.cancellation,status:'approved',resolvedAt:now,resolvedBy:actor,note:isOffline(o)?'尚未开始打印，已直接取消':'新单未由店家处理且无资金记录',retainedCents:0};o.status='cancelled';cancelPrintJob();o.settlementRetainedCents=0;message='已取消';
  }else message=['processing','ready'].includes(o.status)?'已申请暂停处理/取消协商，店家需人工停止尚未完成的操作':'取消申请已提交，待店家核对';break;
 }
 case 'withdrawCancellation':{const c=currentCancel();Object.assign(c,{status:'withdrawn',resolvedAt:now,resolvedBy:actor,note:'本人撤销申请'});break;}
 case 'rejectCancellation':{const c=currentCancel();Object.assign(c,{status:'rejected',resolvedAt:now,resolvedBy:actor,note:text(p.note,'拒绝说明')});break;}
 case 'approveCancellation':currentCancel();settle();break;
 case 'cancelOrder':settle();break;
 case 'createRefundTask':if(!s.known)fail('历史到账金额未知，请先补核实依据');cents(p.amountCents);if(p.amountCents>s.netCents)fail('退款金额超过已核实未退金额');task(p.amountCents,text(p.reason,'退款原因'));break;
 case 'cancelRefundTask':{const t=o.refundTasks.find(x=>x.id===p.taskId&&x.status==='pending');if(!t)fail('退款任务已执行或变化，不可撤销');Object.assign(t,{status:'cancelled',cancelledAt:now,cancelledBy:actor,cancelReason:text(p.reason,'撤销原因')});break;}
 case 'completeRefundTask':{const t=o.refundTasks.find(x=>x.id===p.taskId&&x.status==='pending');if(!t)fail('该退款任务已完成、撤销或不存在，请核对历史避免重复转账');if(!s.known||cents(p.amountCents)!==t.amountCents||p.amountCents>s.netCents)fail('退款登记金额不匹配或超过实收');Object.assign(t,{status:'completed',refundedAt:actualTime(p.refundedAt,now),completedAt:now,completedBy:actor,note:text(p.note,'退款核对说明')});automaticRefund();message='已登记人工退回；软件未执行退款';break;}
 case 'advanceStatus':{if(!ready(o))fail('资金或取消事项未核清，不能推进打印');const next={pending:'processing',processing:'ready',ready:'delivered'}[o.status];if(!next||p.nextStatus!==next)fail('不允许的状态流转');o.status=next;if(next==='delivered')o.deliveredAt=now;break;}
 case 'revertStatus':{
  if(o.status==='cancelled'||cancellationPending(o))fail('当前状态不可退回');
  const prevMap={delivered:'ready',ready:'processing',processing:'pending'};
  const target=p.targetStatus||prevMap[o.status];
  if(target!==prevMap[o.status])fail('不允许的状态回退');
  if(o.status==='processing'&&o.printJob&&['queued','sent'].includes(o.printJob.status))fail('订单正在打印队列中，请等待出纸后再调整');
  const note=p.note!==undefined&&String(p.note).trim()?text(p.note,'退回说明'):'店主退回订单状态';
  const from=o.status;
  o.status=target;
  if(target!=='delivered')o.deliveredAt=null;
  o.statusRevertHistory=o.statusRevertHistory||[];
  append(o.statusRevertHistory,{id:id('revert'),from,to:target,at:now,actor,note},30,'状态退回');
  message='已退回订单状态';break;
 }
 default:fail('未知操作','INVALID_ARGUMENT');
 }
 const after=summary(o);o.financialNeedsAttention=isOffline(o)?false:financialAttention(o,after);o.cancellationNeedsAttention=cancellationPending(o);o.revision=(o.revision||0)+1;o.updatedAt=now;
 const result={revision:o.revision,quoteVersion:o.quoteVersion||0,status:o.status,message};append(o.operations,{id:p.operationId,digest:hash,actor,result},200,'操作');
 return {order:o,result,message,replayed:false};
}
module.exports={FIELDS,OWNER_ACTIONS,apply,decorate,summary,ready,identity,digest,canonical,fail,legacyUnknown};
