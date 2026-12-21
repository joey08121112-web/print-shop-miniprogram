/* Owner actions use the shared server state machine. No payment or printer is triggered here. */
(() => {
  const $ = id => document.getElementById(id), esc = x => String(x ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const money = x => '¥' + (Number(x || 0) / 100).toFixed(2);
  const time = x => x ? new Date(x).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '未填写';
  let csrf, rows = [], offset = null, selected, plan, working = false, preview = true;
  let pending;
  try { pending = JSON.parse(sessionStorage.getItem('milo-owner-pending') || 'null'); } catch (_) {}
  const note = x => { $('message').textContent = x; };
  async function feedback(button, label, action) {
    if (button.disabled) return;
    const text = button.textContent;
    button.disabled = true; button.textContent = label;
    try { return await action(); }
    finally { button.disabled = false; button.textContent = text; }
  }
  async function api(url, body) {
    const response = await fetch('/api' + url, { credentials: 'same-origin', ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(body) } : {}) });
    const data = await response.json();
    if (!response.ok) throw Object.assign(Error(data.message || '请求失败'), { rejected: response.status < 500 });
    return data;
  }
  function savePending(value) { if (value) sessionStorage.setItem('milo-owner-pending', JSON.stringify(value)); else sessionStorage.removeItem('milo-owner-pending'); pending = value; $('recovery').hidden = !value; }
  async function load(more = false, quiet = false) {
    if ($('refresh').disabled || $('more').disabled) return;
    $('refresh').disabled = $('more').disabled = true;
    if (!quiet) { $('refresh').textContent = more ? '正在加载更多…' : '正在读取订单…'; $('more').textContent = '正在加载…'; note('正在读取订单，请稍候。'); }
    try {
      const result = await api('/admin/orders' + (more && offset != null ? '?offset=' + offset : ''));
      rows = more ? rows.concat(result.orders) : result.orders; offset = result.nextOffset;
      $('more').hidden = offset == null; render(); if (!quiet) note('订单已更新。');
    } finally {
      $('refresh').disabled = $('more').disabled = false;
      $('refresh').textContent = '刷新订单'; $('more').textContent = '加载更多订单';
    }
  }
  let printer = null;
  function showPrinter(p) {
    printer = p; const online = p.seenAt && Date.now() - Date.parse(p.seenAt) < 90000;
    $('printerState').hidden = $('autoPrint').hidden = false;
    $('printerState').className = 'shop-state' + (online ? ' open' : '');
    $('printerState').textContent = !p.configured ? '打印机未配置' : online ? '打印机在线' : p.seenAt ? '打印机离线 · ' + short(p.seenAt) : '打印机未连接';
    $('autoPrint').textContent = '自动打印：' + (p.autoPrint ? '开' : '关');
    $('autoPrint').setAttribute('aria-pressed', String(!!p.autoPrint));
  }
  const JOB = { sent: ['已发送到打印机', ''], printed: ['自动打印已完成', 'ok'], failed: ['自动打印失败', 'bad'], queued: ['排队重新打印', ''] };
  const jobLine = o => { const j = o.printJob; if (!j || !JOB[j.status]) return ''; return `<p class="job ${JOB[j.status][1]}">${JOB[j.status][0]}${j.message && j.status === 'failed' ? '：' + esc(j.message) : ''} · ${esc(short(j.finishedAt || j.queuedAt || j.sentAt))}</p>`; };
  // Short code matches the "订单号后 6 位" customers put in the transfer note.
  const code = o => String(o.id || '').slice(-6).toUpperCase();
  const beijingDay = x => new Date(Date.parse(x) + 8 * 3600000).toISOString().slice(0, 10);
  const short = x => x ? new Date(x).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '时间未填写';
  const open = o => !['delivered', 'cancelled'].includes(o.status);
  const TABS = [
    ['active', '进行中', open],
    ['pay', '待收款', o => o.status === 'pending' && o.paymentStatus !== 'confirmed'],
    ['toprint', '待打印', o => o.status === 'pending' && o.paymentStatus === 'confirmed'],
    ['processing', '打印中', o => o.status === 'processing'],
    ['ready', '待取件', o => o.status === 'ready'],
    ['delivered', '已完成', o => o.status === 'delivered'],
    ['cancelled', '已取消', o => o.status === 'cancelled'],
    ['all', '全部', () => true]
  ];
  let tab = 'active';
  function tone(o) {
    if (o.cancellationNeedsAttention || o.financialNeedsAttention) return 'alert';
    return { delivered: 'done', cancelled: 'done', ready: 'ready', processing: 'printing' }[o.status] || (o.paymentStatus === 'confirmed' ? 'toprint' : 'pay');
  }
  const specs = f => `<span class="specs"><span class="spec">${f.printRange ? '第 ' + esc(f.printRange) + ' 页' : f.pages + ' 页'}</span><span class="spec${f.color || f.colorPages ? ' color' : ''}">${f.color ? '彩色' : f.colorPages ? '彩色第 ' + esc(f.colorPages) + ' 页，其余黑白' : '黑白'}</span><span class="spec${f.doubleSided ? ' duplex' : ''}">${f.doubleSided ? '双面' : '单面'}</span><span class="spec copies">× ${f.copies} 份</span></span>`;
  function render() {
    const term = $('search').value.trim().toLowerCase().replace(/^#/, ''), date = $('date').value, test = TABS.find(t => t[0] === tab)[2];
    const scoped = rows.filter(o => (!date || beijingDay(o.createdAt) === date) && (!term || [o.id, code(o), o.customerName, o.phone].join(' ').toLowerCase().includes(term)));
    const today = beijingDay(new Date().toISOString()), count = fn => rows.filter(fn).length;
    $('stats').innerHTML = [['待收款', count(TABS[1][2]), true], ['待打印', count(TABS[2][2]), true], ['待取件', count(TABS[4][2])], ['今日新单', count(o => beijingDay(o.createdAt) === today)]]
      .map(([label, n, hot]) => `<div class="${hot && n ? 'hot' : ''}"><dt>${label}</dt><dd>${n}</dd></div>`).join('');
    $('tabs').innerHTML = TABS.map(([key, label, fn]) => { const n = scoped.filter(fn).length; return `<button type="button" data-tab="${key}" aria-pressed="${key === tab}">${label}${n && key !== 'all' && key !== 'delivered' && key !== 'cancelled' ? `<b>${n}</b>` : ''}</button>`; }).join('');
    const matches = scoped.filter(test);
    $('orders').innerHTML = matches.map(o => {
      const next = actionsFor(o).find(a => a.primary);
      return `<article class="card"><div class="card-head"><span class="code">#${esc(code(o))}<small class="muted">${esc(short(o.createdAt))} 下单</small></span><span class="chip ${tone(o)}">${esc(o.displayStatus)}</span></div>
<div class="who"><strong>${esc(o.customerName)}${o.phone ? ' · ' + esc(o.phone) : ''}</strong><span>${o.pickupMode === 'delivery' ? '配送 · ' + esc(o.address) : '自取'}<br>${esc(short(o.pickupAt))}</span></div>
<ul class="files">${o.files.map(f => `<li><span class="fname" title="${esc(f.name)}">${esc(f.name)}</span>${specs(f)}</li>`).join('')}</ul>
${o.remark ? `<p class="log">备注：${esc(o.remark)}</p>` : ''}${jobLine(o)}
<div class="card-foot"><span class="price">${money(o.totalPriceCents)}</span><span class="btns"><button type="button" class="ghost" data-id="${esc(o.id)}">详情</button>${next ? `<button type="button" data-next="${esc(o.id)}" ${pending ? 'disabled' : ''}>${esc(next.label)}</button>` : ''}</span></div></article>`;
    }).join('') || `<p class="empty">${rows.length ? '这里暂时没有订单。' : '还没有订单，新订单会出现在这里。'}</p>`;
  }
  const names = { blackSingle:'黑白单面 / 页',blackDouble:'黑白双面 / 张',colorSingle:'彩色单面 / 页',colorDouble:'彩色双面 / 张',deliveryFee:'配送费',freeDeliveryFrom:'免配送费门槛' };
  async function loadSettings() {
    const s = await api('/admin/settings'), form = $('settings');
    $('rates').innerHTML = Object.keys(names).map(key => `<label>${names[key]}<input name="${key}" type="number" min="${key.includes('Fee') || key === 'freeDeliveryFrom' ? '0' : '.01'}" max="1000000" step=".01" value="${(s.pricing[key]/100).toFixed(2)}" required></label>`).join('');
    for (const k of ['open','pickupLocation','contactText']) form.elements[k].value = String(s[k]);
  }
  async function enter() {
    $('login').hidden = true; $('workspace').hidden = false; $('topActions').hidden = false; $('recovery').hidden = !pending;
    api('/shop').then(showShop).catch(() => {});
    api('/admin/printer').then(showPrinter).catch(() => {});
    await load();
  }
  function showShop(s) { $('shopState').hidden = false; $('shopState').className = 'shop-state' + (s.open ? ' open' : ''); $('shopState').textContent = s.open ? '接单中' : '休息中'; }
  function detail(o) {
    selected = o;
    const logs = (o.transferReports || []).map(r => `<p class="log">顾客报告转账 ${money(r.amountCents)} · ${esc(r.status)} · ${esc(time(r.reportedAt))}</p>`).join('') + (o.receipts || []).map(r => `<p class="log">到账登记 ${money(r.amountCents)} · ${esc(r.note)} · ${esc(time(r.receivedAt))}</p>`).join('') + (o.refundTasks || []).map(r => `<p class="log">人工退款 ${money(r.amountCents)} · ${esc(r.status)} · ${esc(r.reason)}</p>`).join('') + (o.cancellation ? `<p class="log">取消申请：${esc(o.cancellation.reason)} · ${esc(o.cancellation.status)}</p>` : '');
    $('detailContent').innerHTML = `<div class="detail-top"><div><span class="chip ${tone(o)}">${esc(o.displayStatus)}</span><h2>#${esc(code(o))}</h2><p>${esc(o.id)}</p></div><span class="price">${money(o.totalPriceCents)}</span></div>
<dl class="info"><dt>顾客</dt><dd>${esc(o.customerName)}${o.phone ? ' · ' + esc(o.phone) : ''}</dd><dt>取件</dt><dd>${o.pickupMode === 'delivery' ? '配送：' + esc(o.address) : '到店自取'} · ${esc(time(o.pickupAt))}<br><small>北京时间，需店家确认</small></dd><dt>备注</dt><dd>${esc(o.remark || '无')}</dd><dt>价格</dt><dd>打印 ${money(o.subtotalCents)} + 配送 ${money(o.deliveryFeeCents)} + 调整 ${money(o.adjustmentCents)}</dd><dt>已核实资金</dt><dd>到账 ${money(o.financialSummary.receivedCents)} · 已退 ${money(o.financialSummary.refundedCents)} · 净收 ${money(o.financialSummary.netCents)}</dd></dl>
<h3>打印文件 · ${o.files.length} 个</h3>` + o.files.map(f => `<div class="file"><strong>${esc(f.name)}</strong>${specs(f)}<p>共 ${f.pages} 页 · 小计 ${money(f.priceCents)} · 文件保留至 ${esc(time(f.fileExpiresAt))}</p><a href="${esc(f.previewUrl)}" target="_blank" rel="noopener">查看打印 PDF ↗</a><a href="${esc(f.originalUrl)}">下载原文件</a></div>`).join('') +
      (o.printJob ? `<h3>自动打印</h3>${jobLine(o)}` : '') + (logs ? `<h3>资金与取消记录</h3>${logs}` : '');
    const actions = actionsFor(o), reprint = o.status === 'processing' && !o.cancellationNeedsAttention && printer?.configured;
    $('actions').innerHTML = actions.map((a,i)=>`<button data-action="${i}" class="${a.primary ? '' : 'ghost'}" ${pending?'disabled':''}>${esc(a.label)}</button>`).join('') + (reprint ? '<button data-reprint class="ghost">重新发送到打印机</button>' : '');
    $('actions').onclick = event => {
      if (event.target.closest('[data-reprint]')) return feedback(event.target, '正在发送…', async () => { try { await api('/admin/orders/' + encodeURIComponent(o.id) + '/reprint', {}); $('detail').close(); await load(); note('已排队，打印电脑会在几秒内重新打印 #' + code(o) + '。'); } catch (e) { note(e.message); } });
      const button = event.target.closest('[data-action]'); if (button) actionForm(actions[Number(button.dataset.action)]);
    };
    if (!$('detail').open) $('detail').showModal();
  }
  function actionsFor(o) {
    const actions = [];
    const add = (label, action, fields = [], fixed = {}, hint = '') => actions.push({label,action,fields,fixed,hint,primary:['confirmReceipt','recordReceipt','advanceStatus'].includes(action)});
    const amount = ['amountCents','实际金额（元）','number',(o.totalPriceCents/100).toFixed(2)];
    const received = ['receivedAt','实际到账时间','datetime-local',''];
    const reason = ['note','核对 / 协商说明','text',''];
    if (o.capabilities.canConfirmReceipt) add('确认本单已到账','confirmReceipt',[received,reason],{amountCents:o.totalPriceCents,quoteVersion:o.quoteVersion,receiptKey:crypto.randomUUID()},'请先在微信核对本单确已到账 ' + money(o.totalPriceCents) + '。这只记录核对结果，不会扣款。');
    for (const r of (o.transferReports || []).filter(r => r.status === 'pending')) {
      add('核实转账报告并登记到账','recordReceipt',[['amountCents','核实的实际金额（元）','number',(r.amountCents/100).toFixed(2)],received,reason],{quoteVersion:r.quoteVersion,reportId:r.id,receiptKey:crypto.randomUUID()},'请对照微信实际流水，确认报告对应的真实到账。');
      add('记录未收到这笔转账','resolveTransferReport',[reason],{reportId:r.id,resolution:'not_received'});
    }
    if (o.capabilities.canConfirmFulfillment) add('确认金额已核清','confirmFulfillment',[reason]);
    if (o.capabilities.canAdvance) add({pending:'开始打印',processing:'标记待领取',ready:'标记已完成'}[o.status],'advanceStatus',[],{nextStatus:{pending:'processing',processing:'ready',ready:'delivered'}[o.status]},'推进订单状态。手动推进不会发送文件；需要自动打印请打开顶部「自动打印」，已收款订单会自动发送到打印机。');
    if (o.capabilities.canPrice) add('调整订单金额','recalcPrice',[['adjustment','加收或优惠（元，优惠填负数）','number',(o.adjustmentCents/100).toFixed(2)]],{files:o.files.map(f=>({id:f.id,pages:f.pages})),reviewed:true,deliveryFeeMode:'auto'},'调整会生成新报价版本，未付款时才可修改；文件页数以实际 PDF 为准。');
    if (o.cancellation?.status === 'pending') {
      add('同意取消申请','approveCancellation',[['retainedCents','协商保留费用（元）','number','0.00'],reason],{cancellationId:o.cancellation.id},'订单将取消；需要退款时会生成待办，必须另外在微信手动退款。');
      add('拒绝取消申请','rejectCancellation',[reason],{cancellationId:o.cancellation.id});
    }
    for (const r of (o.refundTasks || []).filter(r=>r.status === 'pending')) add('登记已完成手动退款','completeRefundTask',[['refundedAt','微信实际退款时间','datetime-local',''],reason],{taskId:r.id,amountCents:r.amountCents},'请先在微信实际退回 ' + money(r.amountCents) + '。这里不会自动退款。');
    return actions;
  }
  function actionForm(p) {
    plan = p; $('actionTitle').textContent = p.label + ' · #' + code(selected);
    $('actionHint').textContent = (preview?'内部体验：仅演练记录，请勿真实转账或打印。\n':'') + p.hint;
    $('fields').innerHTML = p.fields.map(([key,label,type,value])=>`<label>${esc(label)}<input name="${key}" type="${type}" value="${esc(value)}" ${type==='number'?'step=".01"':''} maxlength="200" required></label>`).join('');
    $('actionError').textContent = ''; $('action').showModal();
  }
  async function execute() {
    working = true; $('actionSubmit').disabled = $('retry').disabled = $('actionBack').disabled = true;
    $('actionSubmit').textContent = '正在记录，请稍候…'; $('retry').textContent = '正在核对原操作…';
    note('正在记录订单操作，请勿重复提交。');
    try {
      await api(pending.url, pending.body); savePending(null); $('action').close(); if ($('detail').open) $('detail').close(); await load(); note('操作已记录。');
    } catch (e) {
      if (e.rejected) { savePending(null); note(e.message + '；请刷新订单后重新核对。'); $('action').close(); $('detail').close(); }
      else { note('结果尚未确认，请保留原操作并重试。'); $('action').close(); }
    } finally {
      working = false; $('actionSubmit').disabled = $('retry').disabled = $('actionBack').disabled = false;
      $('actionSubmit').textContent = '确认记录'; $('retry').textContent = '查询并重试原操作';
    }
  }
  $('actionForm').onsubmit = async event => {
    event.preventDefault(); if (working || pending) return;
    try {
      const data = {...plan.fixed,operationId:crypto.randomUUID(),expectedRevision:selected.revision,expectedQuoteVersion:selected.quoteVersion};
      for (const [key,,type] of plan.fields) {
        const value = $('actionForm').elements[key].value;
        if (type === 'number') { if (!/^-?\d+(?:\.\d{1,2})?$/.test(value)) throw Error('金额最多两位小数'); data[key] = key === 'adjustment' ? value : Math.round(Number(value)*100); }
        else if (type === 'datetime-local') { if (!value || Date.parse(value)>Date.now()) throw Error('实际时间不能晚于现在'); data[key] = new Date(value).toISOString(); }
        else data[key] = value.trim();
      }
      savePending({url:'/admin/orders/'+encodeURIComponent(selected.id)+'/actions',body:{action:plan.action,data}}); await execute();
    } catch (e) { $('actionError').textContent = e.message; }
  };
  $('login').onsubmit = async event => {
    event.preventDefault();
    await feedback($('login').querySelector('button'), '正在登录…', async () => {
      try { const s = await api('/admin/login',Object.fromEntries(new FormData($('login')))); csrf = s.csrfToken; $('login').reset(); await enter(); } catch(e){note(e.message);}
    });
  };
  $('settings').onsubmit = async event => {
    event.preventDefault(); await feedback($('settings').querySelector('button:not([type=button])'), '正在保存设置…', async () => { try {
      const data = Object.fromEntries(new FormData($('settings'))), pricing = {};
      for (const key of Object.keys(names)) { if (!/^\d+(?:\.\d{1,2})?$/.test(data[key])) throw Error('价目最多两位小数'); pricing[key] = Math.round(Number(data[key])*100); }
      showShop(await api('/admin/settings',{pricing,open:data.open==='true',pickupLocation:data.pickupLocation,contactText:data.contactText})); $('settingsDialog').close(); note('价目与营业设置已保存。');
    } catch(e){note(e.message);} });
  };
  $('orders').onclick = event => {
    const button = event.target.closest('[data-id],[data-next]'); if (!button) return;
    if (button.dataset.id) return detail(rows.find(o=>o.id===button.dataset.id));
    selected = rows.find(o=>o.id===button.dataset.next); actionForm(actionsFor(selected).find(a=>a.primary));
  };
  $('tabs').onclick = event => { const button = event.target.closest('[data-tab]'); if (button) { tab = button.dataset.tab; render(); } };
  $('refresh').onclick = ()=>load().then(()=>note('已刷新。')).catch(e=>note(e.message));
  $('more').onclick = ()=>load(true).catch(e=>note(e.message));
  $('settingsToggle').onclick = ()=>feedback($('settingsToggle'), '正在读取设置…', async () => { try { await loadSettings(); $('settingsDialog').showModal(); } catch(e){note(e.message);} });
  $('settingsClose').onclick = ()=>$('settingsDialog').close();
  $('autoPrint').onclick = async () => {
    const next = !printer?.autoPrint;
    if ($('autoPrint').disabled || next && !confirm('开启后，所有「已收款待打印」的订单会依次自动发送到打印机。确定开启？')) return;
    $('autoPrint').disabled = true; $('autoPrint').textContent = '正在切换…';
    try { printer = await api('/admin/printer', { autoPrint: next }); note(next ? '自动打印已开启。' : '自动打印已关闭，正在打印的任务不受影响。'); }
    catch(e){note(e.message);}
    finally { $('autoPrint').disabled = false; showPrinter(printer); }
  };
  // Keep the workbench current without interrupting an open dialog or an unconfirmed operation.
  setInterval(() => {
    if (document.visibilityState !== 'visible' || $('workspace').hidden || pending || document.querySelector('dialog[open]')) return;
    load(false, true).catch(() => {}); api('/admin/printer').then(showPrinter).catch(() => {});
  }, 30000);
  for (const id of ['date','search']) $(id).oninput = render;
  $('actionBack').onclick = ()=>$('action').close(); $('retry').onclick = ()=>{if(pending&&!working)execute();};
  $('action').addEventListener('cancel', event => { if (working) event.preventDefault(); });
  api('/session').then(async s=>{csrf=s.csrfToken;preview=s.preview;$('environment').textContent=preview?'内部体验后台 · 仅测试订单，请勿真实转账或打印':'';if(s.admin)await enter();}).catch(e=>note(e.message));
})();
