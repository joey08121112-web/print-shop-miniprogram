const Display=require('./order-display');
function decorate(order) {
  const c=order.capabilities || {}, summary=order.financialSummary;
  const money=n=>Number.isSafeInteger(n)?'¥'+(n/100).toFixed(2):'未知';
  const offline=order.paymentMode==='offline';
  const adminActions=[];
  const add=(action,label)=>adminActions.push({action,label});
  if(order.capabilities) {
    if(!offline) {
      if(c.canConfirmReceipt)add('confirmReceipt','核对收款');
      add('recordReceipt','登记已核实到账');
      if((order.transferReports || []).some(r=>r.status==='pending'))add('resolveTransferReport','核查报告未到账');
      if(summary && !summary.known)add('verifyLegacyFunds','补核历史资金依据');
    }
    if(order.cancellation && order.cancellation.status==='pending') {add('approveCancellation',offline?'同意取消':'同意取消并登记协商');add('rejectCancellation','拒绝取消申请');}
    if(!['cancelled','delivered'].includes(order.status))add('cancelOrder',offline?'取消打印任务':'店家取消并登记协商');
    if(!offline) {
      if(summary && summary.known && summary.netCents>0 && !summary.pendingRefunds)add('createRefundTask','建立人工退款待办');
      if((order.refundTasks || []).some(t=>t.status==='pending')) {add('completeRefundTask','登记已人工退回');add('cancelRefundTask','撤销未执行退款待办');}
      if(c.canConfirmFulfillment)add('confirmFulfillment','核对资金并确认履约');
      if(c.canConfirmZeroPayment)add('confirmZeroPayment','确认免收款');
    }
  }
  const finance=(order.transferReports||[]).length||(order.receipts||[]).length||(order.refundTasks||[]).length;
  // 与服务端 requestCancellation 的「未经店家处理的新单直接取消」同条件：此时顾客看到的是「取消打印/订单」而不是协商。
  const canCancelDirectly=(offline&&order.status==='pending')||(order.schemaVersion===2&&order.status==='pending'&&order.paymentStatus!=='confirmed'&&!finance&&(((order.quoteVersion||0)===0&&!order.quoteApprovedAt)||(order.quoteApprovedBy==='auto'&&(order.quoteVersion||0)===1&&!(order.quoteHistory||[]).length)));
  const customerMoney=offline||!summary||!summary.known?'':[summary.receivedCents>0?'已收款 '+money(summary.receivedCents):'',summary.refundedCents>0?'已退回 '+money(summary.refundedCents):''].filter(Boolean).join(' · ');
  return {...order, adminActions, canCancelDirectly,
    cancelLabel:canCancelDirectly?(offline?'取消打印':'取消订单'):['processing','ready'].includes(order.status)?'申请暂停并取消':'申请取消',
    hasMoneyFacts:offline?!!order.cancellation:!!(finance||order.cancellation),customerMoneySummary:customerMoney,
    showRefundHint:!offline&&!!(order.cancellation&&order.cancellation.status==='approved'&&summary&&summary.receivedCents>0),
    cancellationReasonStr:order.cancellation&&order.cancellation.reason&&order.cancellation.reason!=='顾客取消订单'?order.cancellation.reason:'',
    cancellationNoteStr:order.cancellation&&order.cancellation.note&&order.cancellation.note!=='新单未由店家处理且无资金记录'?order.cancellation.note:'',
    cancellationStatusStr:order.cancellation ? ({pending:'等店家确认',approved:'已同意',rejected:'店家未同意',withdrawn:'已撤回'}[order.cancellation.status] || '待核查') : '',
    customerName:Display.customer(order),createdAtStr:Display.beijingTime(order.createdAt),pickupTimeStr:Display.pickupTime(order),
    canPay:!!c.canPay,canPrice:!!c.canPrice,canReportTransfer:!!c.canReportTransfer,
    canRequestCancellation:!!c.canRequestCancellation,canWithdrawCancellation:!!c.canWithdrawCancellation,
    canAdvance:!!c.canAdvance,canConfirmReceipt:!!c.canConfirmReceipt,canConfirmFulfillment:!!c.canConfirmFulfillment,canConfirmZeroPayment:!!c.canConfirmZeroPayment,
    moneySummary:!summary || !summary.known?'历史资金金额待人工核查':`已核实到账 ${money(summary.receivedCents)} · 已登记退回 ${money(summary.refundedCents)} · 净保留 ${money(summary.netCents)} · 与应收差额 ${money(summary.differenceCents)}`,
    transferReports:(order.transferReports || []).map(r=>({...r,amountStr:money(r.amountCents),timeStr:Display.beijingTime(r.reportedAt),statusStr:({pending:'已报告，待核查',received:'已核查到账',not_received:'核查未到账'}[r.status] || '待核查')})),
    receipts:(order.receipts || []).map(r=>({...r,amountStr:money(r.amountCents),timeStr:Display.beijingTime(r.receivedAt)})),
    refundTasks:(order.refundTasks || []).map(r=>({...r,amountStr:money(r.amountCents),timeStr:Display.beijingTime(r.refundedAt || r.createdAt),statusStr:({pending:'人工退款待办',completed:'已登记人工退回',cancelled:'未执行任务已撤销'}[r.status] || '状态待核查')}))
  };
}
module.exports={decorate};
