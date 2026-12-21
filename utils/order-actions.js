const Layers = require('./layer-motion');
const Quote = require('../shared/quote');
// v1 冻结契约的表单字段与动作。只保存单个待确认操作，避免弱网重试换身份。
const definitions = {
  reportTransfer: ['我已转账', [['amountCents','实际转账金额（元）','money'],['quoteVersion','转账所依据的报价版本','integer']]],
  requestCancellation: ['申请取消 / 暂停协商', [['reason','申请原因','text']]],
  withdrawCancellation: ['撤销本人取消申请', [['cancellationId','当前申请ID','text']]],
  recordReceipt: ['登记已核实到账', [['amountCents','实际到账金额（元，不默认应收）','money'],['quoteVersion','实际关联报价版本（历史未知填0）','integer'],['receiptKey','核对标识','text'],['receivedAt','实际到账时间（北京时间）','time'],['reportId','关联报告ID（无报告可留空）','optional'],['note','核对事实（顾客可见）','text']]],
  confirmReceipt: ['核对收款', [['amountCents','实际到账金额（元）','money'],['receiptKey','核对标识','text'],['receivedAt','实际到账时间（北京时间）','time'],['note','核对备注','text']]],
  resolveTransferReport: ['核查报告未到账', [['reportId','待核查报告ID','text'],['note','核查说明（顾客可见）','text']]],
  confirmFulfillment: ['核对资金并确认履约', [['note','已核对的资金和差额说明（顾客可见）','text']]],
  confirmZeroPayment: ['确认免收款', []],
  approveCancellation: ['同意取消并登记协商', [['cancellationId','申请ID','text'],['retainedCents','协商保留费用（元，必须明确填0或实际费用）','zeroMoney'],['note','协商结果（顾客可见，需人工停止未完成操作）','text']]],
  rejectCancellation: ['拒绝取消申请', [['cancellationId','申请ID','text'],['note','拒绝原因（顾客可见）','text']]],
  cancelOrder: ['店家取消并登记协商', [['retainedCents','协商保留费用（元，必须明确填0或实际费用）','zeroMoney'],['note','协商说明（顾客可见）','text']]],
  createRefundTask: ['建立人工退款待办', [['amountCents','拟退金额（元）','money'],['reason','退款原因（顾客可见）','text']]],
  cancelRefundTask: ['撤销未执行退款待办', [['taskId','未执行任务ID','text'],['reason','撤销原因（顾客可见）','text']]],
  completeRefundTask: ['登记已人工退回', [['taskId','退款任务ID','text'],['amountCents','已人工退回金额（元）','money'],['refundedAt','实际退款时间（北京时间）','time'],['note','已核实退回事实（顾客可见）','text']]],
  verifyLegacyFunds: ['补核历史资金依据', [['amountCents','核实历史到账总额（元，含历史退款核查）','zeroMoney'],['receivedAt','实际核对时间（北京时间）','time'],['receiptKey','核对标识','text'],['note','历史资金依据（顾客可见）','text']]],
  advanceStatus: ['推进履约状态', [['nextStatus','目标状态','text']]],
  recalcPrice: ['批准报价', []],
  // 重新打印：勾选要补打的文件 + 可选封面页（勾选行动态生成，见 reprintFields）
  reprint: ['重新打印', []]
};
function id(prefix) { return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 14); }
function beijingTime(ts) {
  const bj = new Date(ts + 8 * 3600000), pad = n => String(n).padStart(2, '0');
  return `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`;
}
function autoReceiptKey(orderShort) {
  const code = String(orderShort || 'ORDER').replace(/[^A-Za-z0-9]/g, '').slice(-6) || 'ORDER';
  return `rcpt_${code}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}
function summarizeOrderPrint(order) {
  if (order && order.printSummary) return order.printSummary;
  const files = Array.isArray(order && order.files) ? order.files : [];
  if (!files.length) return '';
  let pages = 0, sheets = 0, pagesKnown = true, sheetsKnown = true;
  let hasColor = false, hasBw = false;
  for (const f of files) {
    if (f.color || f.colorPages) hasColor = true;
    else hasBw = true;
    try {
      const s = Quote.summarizeFile(f);
      if (s.selectedPages !== null) pages += s.selectedPages * (s.copies || 1);
      else pagesKnown = false;
      if (s.totalSheets !== null) sheets += s.totalSheets;
      else sheetsKnown = false;
    } catch (_) {
      pagesKnown = false; sheetsKnown = false;
    }
  }
  const colorStr = hasColor && hasBw ? '黑白+彩印' : hasColor ? '彩印' : '黑白';
  const parts = [`${files.length} 份文件`];
  if (pagesKnown && pages > 0) parts.push(`共 ${pages} 页`);
  if (sheetsKnown && sheets > 0) parts.push(`${sheets} 张纸`);
  parts.push(colorStr);
  return parts.join(' · ');
}
function cents(value, allowZero = false) {
  if (!/^\d+(?:\.\d{1,2})?$/.test(String(value).trim())) throw new Error('金额须为最多两位小数的正数');
  const [whole, decimal=''] = String(value).trim().split('.');
  const n = Number(whole)*100 + Number(decimal.padEnd(2,'0'));
  if (!Number.isSafeInteger(n) || n < (allowZero ? 0 : 1) || n > 100000000) throw new Error('金额超出范围');
  return n;
}
function key(owner) { return 'milo_pending_action_v1_' + owner; }
function allowed(order, action, admin) {
  const c=order.capabilities || {};
  const common={reportTransfer:c.canReportTransfer, requestCancellation:c.canRequestCancellation, withdrawCancellation:c.canWithdrawCancellation};
  if (!admin) return !!common[action];
  // 重新打印：只看管理页按订单算好的 canReprint（打印中 / 待取件、文件没过期、当前没有任务在跑）
  if (action==='reprint') return !!order.canReprint;
  if (['recordReceipt','resolveTransferReport','approveCancellation','rejectCancellation','cancelOrder','createRefundTask','cancelRefundTask','completeRefundTask','verifyLegacyFunds'].includes(action)) return !!order.capabilities;
  return !!({confirmReceipt:c.canConfirmReceipt,confirmFulfillment:c.canConfirmFulfillment,confirmZeroPayment:c.canConfirmZeroPayment,advanceStatus:c.canAdvance,recalcPrice:c.canPrice}[action]);
}
// 顾客侧只看到一句话说明与必要输入：内部 ID、版本号与店主核账提示都不出现。
function customerCopy(order, action) {
  // 唯一判断来源：order-view 按服务端同条件算出的 canCancelDirectly
  const direct=action==='requestCancellation'&&!!order.canCancelDirectly;
  const offline=order.paymentMode==='offline';
  if(action==='requestCancellation') return direct
    ? {title:offline?'取消打印':'取消订单',context:'取消后不可恢复，需要时重新提交即可。',submitLabel:'确认取消',hide:{reason:'顾客取消打印'}}
    : {title:['processing','ready'].includes(order.status)?'申请暂停并取消':'申请取消',context:['processing','ready'].includes(order.status)?(offline?'店家会先暂停处理，并确认取消。':'店家会先暂停处理，再和你确认取消与费用。'):'提交后由店家确认，确认前任务保持不变。',submitLabel:'提交申请',labels:{reason:'取消原因'}};
  if(action==='withdrawCancellation') return {title:'撤回取消申请',context:'撤回后店家会继续处理。',submitLabel:'撤回申请',hide:{cancellationId:null}};
  if(action==='reportTransfer') return {submitLabel:'提交'};
  return {};
}
// 管理端常用操作精简文案：自动生成内部核对标识与时间，避免要求店主手填技术字段。
function adminCopy(order, action) {
  const short = String(order._id || '').slice(-6).toUpperCase();
  const expected = Number.isSafeInteger(order.totalPriceCents) ? (order.totalPriceCents / 100).toFixed(2) : '';
  if (order.paymentMode === 'offline' && (action === 'cancelOrder' || action === 'approveCancellation')) {
    return {
      title: action === 'approveCancellation' ? '同意取消打印' : '取消打印任务',
      submitLabel: '确认取消',
      context: `取件码 #${short}`,
      printSummary: summarizeOrderPrint(order),
      hide: { retainedCents: '0', note: '店家取消打印' }
    };
  }
  if (action === 'confirmReceipt') {
    return {
      title: '核对收款',
      submitLabel: '确认已收款',
      context: `取件码 #${short} · 应收 ¥${expected || '0.00'}`,
      printSummary: summarizeOrderPrint(order),
      placeholders: { amountCents: expected ? `请对照微信账单输入，如 ${expected}` : '请输入实收金额' },
      hide: {
        receiptKey: autoReceiptKey(short),
        receivedAt: beijingTime(Date.now() - 60000),
        note: '已核对微信到账'
      }
    };
  }
  if (action === 'recordReceipt' || action === 'verifyLegacyFunds') {
    return {
      hide: { receiptKey: autoReceiptKey(short) }
    };
  }
  if (action === 'reprint') {
    return {
      title: '重新打印',
      submitLabel: '开始补打',
      context: `取件码 #${short} · 默认只勾没打完的文件，已经打好的不会再打一遍`,
      printSummary: summarizeOrderPrint(order)
    };
  }
  return {};
}
// 「重新打印」的勾选行：每个文件一行（key = pick_<文件id>）+ 封面页一行；默认值由管理页算好放在 order.reprintOptions。
function reprintFields(order) {
  const opts=(order && order.reprintOptions) || {files:[],cover:false,coverText:''};
  return [
    ...opts.files.map(f=>({key:'pick_'+f.id,label:f.label,sub:f.sub || '',type:'check',hidden:false,value:f.checked?'1':'0',placeholder:''})),
    {key:'cover',label:'防混纸封面页',sub:opts.coverText || '',type:'check',hidden:false,value:opts.cover?'1':'0',placeholder:''}
  ];
}
// 勾选结果：补打几个文件、带不带封面、能不能提交。
function reprintSummary(d) {
  const on=f=>f && f.type==='check' && f.value==='1';
  const fields=d.fields || [];
  const picked=fields.filter(f=>on(f) && f.key.indexOf('pick_')===0).length;
  const cover=fields.some(f=>on(f) && f.key==='cover');
  return {reprintPicked:picked,reprintCover:cover,reprintOk:picked>0 || cover,reprintText:`将补打 ${picked} 个文件${cover?' + 防混纸封面页':'（免封面）'}`};
}
function draft(order, action, admin) {
  const [baseTitle, specs]=definitions[action];
  const copy=admin?adminCopy(order, action):customerCopy(order, action);
  const title=copy.title||baseTitle;
  const fields=action==='reprint'
    ? reprintFields(order)
    : specs.map(([key,label,type])=>{const hidden=!!(copy.hide&&key in copy.hide);const preset=hidden&&copy.hide[key]!==null?copy.hide[key]:'';return {key,label:(copy.labels||{})[key]||label,placeholder:(copy.placeholders||{})[key]||'',type,hidden,value:key==='quoteVersion'?String(order.quoteVersion || 0):key==='cancellationId'?(order.cancellation || {}).id || '':preset};});
  const d={orderId:order._id,orderIdShort:String(order._id||'').slice(-6).toUpperCase(),isAdmin:!!admin,submitLabel:copy.submitLabel||'',action,title,expectedRevision:order.revision || 0,expectedQuoteVersion:order.quoteVersion || 0,
    fields,
    context:copy.context||'',
    printSummary:copy.printSummary||'',
    error:'',pending:null,stale:false};
  if(action==='reprint')Object.assign(d,reprintSummary(d));
  return d;
}
function payload(d) {
  if(d.action==='reprint') {
    const s=reprintSummary(d);
    if(!s.reprintOk)throw Error('请至少勾选一个文件或封面页');
    return {operationId:id('op'),expectedRevision:d.expectedRevision,expectedQuoteVersion:d.expectedQuoteVersion,
      fileIds:(d.fields || []).filter(f=>f.type==='check'&&f.value==='1'&&f.key.indexOf('pick_')===0).map(f=>f.key.slice(5)),includeCoverSheet:s.reprintCover};
  }
  const fields={};
  for(const f of d.fields) {
    const text=String(f.value).trim();
    if(f.type==='optional' && !text)continue;
    if(f.type==='money'||f.type==='zeroMoney') fields[f.key]=cents(text,f.type==='zeroMoney');
    else if(f.type==='integer') { if(!/^\d+$/.test(text)||!Number.isSafeInteger(Number(text)))throw Error('报价版本须为非负整数');fields[f.key]=Number(text); }
    else if(f.type==='time') {
      const value=text.replace(' ','T');
      const iso=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)?value+':00+08:00':value;
      if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/.test(iso)||!Number.isFinite(Date.parse(iso))||Date.parse(iso)>Date.now())throw Error('请填实际发生的北京时间，如 2026-10-22 10:00');
      fields[f.key]=iso;
    } else { if(!text||text.length>(['note','reason'].includes(f.key)?200:64))throw Error(f.label+'未填写或过长');fields[f.key]=text; }
  }
  if(d.action==='resolveTransferReport')fields.resolution='not_received';
  if(d.action==='confirmReceipt')fields.quoteVersion=d.expectedQuoteVersion;
  return {operationId:id('op'),expectedRevision:d.expectedRevision,expectedQuoteVersion:d.expectedQuoteVersion,...(d.extraPayload || {}),...fields};
}
function bind(wx, app) {
 const getApp = () => app;
 return {
  openAction(e) {
    const {id:orderId,action}=e.currentTarget.dataset;
    const order=this.data.orders.find(o=>o._id===orderId);
    if(!order||!definitions[action]||!allowed(order,action,this.data.isAdmin))return;
    const saved=wx.getStorageSync(key(getApp().globalData.openid));
    if(saved) { Layers.open(this,'actionDraft',saved);return; }
    Layers.open(this,'actionDraft',draft(order,action,this.data.isAdmin));
  },
  discardAction() {
    const d=this.data.actionDraft;
    if(!d || this.data.actionBusy || (d.pending && !d.stale))return;
    wx.removeStorageSync(key(getApp().globalData.openid));Layers.open(this,'actionDraft',null,{pendingActionNotice:false});
  },
  closeAction() {
    if(this.data.actionBusy)return;
    this.setData({pendingActionNotice:!!wx.getStorageSync(key(getApp().globalData.openid))});
    Layers.close(this,'actionDraft',null);
  },
  preventBubble() {},
  // 「填入当前时间」：按北京时间填成 payload 接受的 YYYY-MM-DD HH:mm
  fillCurrentBeijingTime(e) {
    const d=this.data.actionDraft;if(!d||d.pending||this.data.actionBusy)return;
    const bj=new Date(Date.now()+8*3600000),pad=n=>String(n).padStart(2,'0');
    const value=`${bj.getUTCFullYear()}-${pad(bj.getUTCMonth()+1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`;
    this.setData({actionDraft:{...d,fields:d.fields.map(f=>f.key===e.currentTarget.dataset.field?{...f,value}:f)}});
  },
  onActionInput(e) {
    const d=this.data.actionDraft;if(!d||d.pending)return;
    this.setData({actionDraft:{...d,fields:d.fields.map(f=>f.key===e.currentTarget.dataset.field?{...f,value:e.detail.value}:f)}});
  },
  // 勾选行（重新打印用）：点一下整行切换勾选，并同步「将补打 N 个文件」
  toggleActionCheck(e) {
    const d=this.data.actionDraft;if(!d||d.pending||this.data.actionBusy)return;
    const field=e.currentTarget.dataset.field;
    const fields=d.fields.map(f=>f.key===field?{...f,value:f.value==='1'?'0':'1'}:f);
    this.setData({actionDraft:{...d,fields,...(d.action==='reprint'?reprintSummary({...d,fields}):{})}});
  },
  restoreAction() {
    const saved=wx.getStorageSync(key(getApp().globalData.openid));if(saved)Layers.open(this,'actionDraft',{isAdmin:!!this.data.isAdmin,orderIdShort:String(saved.orderId||'').slice(-6).toUpperCase(),...saved},{pendingActionNotice:true});
  },
  async reconfirmAction() {
    const d=this.data.actionDraft;if(!d||!d.stale)return;
    if(!await this.loadOrders())return;
    const order=this.data.orders.find(o=>o._id===d.orderId);
    if(!order)return;
    wx.removeStorageSync(key(getApp().globalData.openid));
    if(d.action==='recalcPrice') {
      Layers.open(this,'actionDraft',null,{[`reviewFlags.${d.orderId}`]:false}); return;
    }
    // 按最新订单重建表单（取消方式可能变了），只带回用户自己填过的可见字段
    const fresh=draft(order,d.action,this.data.isAdmin);
    const typed={};for(const f of d.fields||[])if(!f.hidden)typed[f.key]=f.value;
    const next={...fresh,fields:fresh.fields.map(f=>!f.hidden&&f.key in typed?{...f,value:typed[f.key]}:f)};
    if(d.action==='reprint')Object.assign(next,reprintSummary(next));
    this.setData({actionDraft:{...next,error:this.data.isAdmin?'已加载最新版本。请再次核对输入、金额和报价，再提交。':'订单有更新，请再确认一次。'}});
  },
  async submitAction() {
    const d=this.data.actionDraft;if(!d||this.data.actionBusy||d.stale)return;
    let request=d.pending;
    let sent=false, validated=!!request;
    try {
      if(!request) {
        request=payload(d);
        validated=true;
        const saved={...d,pending:request};
        wx.setStorageSync(key(getApp().globalData.openid),saved);
        this.setData({actionDraft:saved});
      }
      this.setData({actionBusy:true});
      sent=true;
      const res=await require('./backend').callFunction(wx, app, {name:'updateOrder',data:{orderId:d.orderId,action:d.action,data:request}});
      const result=res.result || {};
      if(result.code!==0) {
        const stale=['STALE_REVISION','STALE_QUOTE'].includes(result.error);
        const failed={...this.data.actionDraft,error:result.message || '操作未完成',stale};
        // 明确失败允许用户修订或直接关闭；只有陈旧版本或结果未知的操作保留本地挂起记录。
        if(!stale && result.retryable===false) {
          failed.pending=null;
          wx.removeStorageSync(key(getApp().globalData.openid));
        } else {
          wx.setStorageSync(key(getApp().globalData.openid),failed);
        }
        this.setData({actionDraft:failed});return;
      }
      wx.removeStorageSync(key(getApp().globalData.openid));Layers.open(this,'actionDraft',null,{pendingActionNotice:false});
      if(this._dirtyOrders)delete this._dirtyOrders[d.orderId];
      wx.showToast({title:result.message || '已登记，请查看订单',icon:'none'});
      await this.loadOrders();
    } catch(err) {
      this.setData({actionDraft:{...this.data.actionDraft,error:sent?'结果待确认，请使用原操作重试；不要重复线下转账或退款。':(validated?'无法保存操作身份，尚未发送，请重试。':err.message)}});
    } finally {this.setData({actionBusy:false});}
  }
};
}
module.exports={definitions,id,cents,allowed,draft,payload,bind,reprintSummary};
