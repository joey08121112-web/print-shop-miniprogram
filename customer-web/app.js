/* Customer UI. Real uploads, quotations and orders use service.js, never browser-supplied prices. */
(function () {
  const $ = id => document.getElementById(id), Core = MiloWeb, Service = MiloService;
  const escape = value => String(value == null ? '' : value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
  if (Service.configError) { $('globalError').textContent = Service.configError; $('globalError').hidden = false; return; }
  let orderFilter = 'active';
  let files = [], preset = 'daily', busy = false, review = null, resultOrder = null, shopAvailable = !Service.live, shopInfo = {}, recovery = 'checking';
  const pendingKey = 'milo-web-pending-' + (Service.live ? 'cloud' : 'local');
  let pending;
  try { pending = JSON.parse(localStorage.getItem(pendingKey) || 'null'); } catch (_) { pending = null; }
  function error(message, target = 'globalError') { $(target).textContent = message || ''; $(target).hidden = !message; }
  function openDialog(id) { if (!$(id).open) $(id).showModal(); }
  function info(title, html) { $('infoTitle').textContent = title; $('infoContent').innerHTML = html; openDialog('infoDialog'); }
  function pickupMode() { return document.querySelector('[name="pickupMode"]:checked').value; }
  function details() { return Core.validateDetails(Object.fromEntries(new FormData($('detailsForm')))); }
  function updateSlots() {
    const selected = $('pickupAt').value;
    $('pickupAt').replaceChildren(...Core.slots().map(value => {
      const option = new Option(value.slice(5, 10).replace('-', '月') + '日 ' + value.slice(11, 16), value);
      option.selected = value === selected; return option;
    }));
  }
  const busyLabels = { quote: '正在核对价格…', submit: '正在保存订单…', recover: '正在查询上一单…' };
  const recoveryCopy = {
    checking: ['上一单还没确认是否提交成功，正在查询…', '再查一次'],
    processing: ['上一单还在处理，先不要重复下单，稍后再查一次。', '再查一次'],
    offline: ['暂时查不到上一单的结果，先不要重复下单，稍后再查一次。', '再查一次'],
    not_found: ['上一单没有提交成功，可以放心重新提交。', '重新提交（不会重复下单）'],
    failed: ['上一单没有提交成功，请检查文件和信息。', '修改后重新提交']
  };
  const pickupCode = order => String(order.id).slice(-6).toUpperCase();
  const pickupLabel = mode => mode === 'delivery' ? '宿舍配送' : '自取';
  function waiting(message) { return `<span class="wait-spinner" aria-hidden="true"></span><span>${escape(message)}</span>`; }
  function fileElapsed(file) {
    if (!file.startedAt) return '尚未开始上传';
    const elapsed = Math.floor((Date.now() - file.startedAt) / 1000);
    return `已等待 ${elapsed} 秒${elapsed >= 45 ? ' · 接近复杂文档处理上限（最长 90 秒），若超时可点击重试' : elapsed >= 15 ? ' · 较大文件可能需要更久，请勿重复上传' : elapsed >= 8 ? ' · 正在细致处理排版，请稍候' : ''}`;
  }
  function fileProgress(file) {
    const stage = file.stage || 'queued', pdf = Core.extension(file.name) === 'pdf';
    const titles = { queued: '等待前面的文件处理', connecting: '正在连接上传服务', uploading: '正在上传文件', reading: '正在读取文件', processing: pdf ? '正在核验 PDF 页数' : '正在转换为打印 PDF' };
    const hint = stage === 'queued' ? '文件会逐份处理，轮到后自动开始。' : stage === 'processing' ? (Service.live ? '文件已发送，正在等待转换与页数核验结果。' : '在当前浏览器处理，不会上传给店家。') : '请保持页面打开，完成后会自动显示页数和价格。';
    const steps = Service.live ? ['上传文件', pdf ? '核验页数' : '转换 PDF', '准备完成'] : ['读取文件', pdf ? '核验页数' : '生成 PDF', '准备完成'];
    const current = stage === 'processing' ? 1 : 0;
    return `<div class="wait-title" role="status">${waiting(titles[stage])}${stage === 'uploading' && file.percent != null ? `<strong>${file.percent}%</strong>` : ''}</div><ol class="file-steps" aria-label="文件处理步骤">${steps.map((name, index) => `<li class="${index < current ? 'done' : index === current && stage !== 'queued' ? 'current' : ''}"${index === current && stage !== 'queued' ? ' aria-current="step"' : ''}>${index < current ? '✓' : index + 1} ${name}</li>`).join('')}</ol>${stage === 'uploading' ? `<progress max="100"${file.percent == null ? '' : ` value="${file.percent}"`} aria-label="文件上传进度"></progress>` : ''}<p class="wait-hint">${hint}</p><p class="wait-elapsed" aria-hidden="true">${fileElapsed(file)}</p>`;
  }
  function updateFileProgress(file, clockOnly = false) {
    const panel = $('fileList').querySelector(`[data-progress="${file.id}"]`);
    if (!panel) return;
    if (clockOnly) panel.querySelector('.wait-elapsed').textContent = fileElapsed(file);
    else panel.innerHTML = fileProgress(file);
  }
  function lock() {
    const disabled = busy || !!pending;
    for (const control of $('detailsForm').elements) control.disabled = disabled;
    $('chooseFiles').disabled = $('uploadArrow').disabled = disabled;
    document.querySelectorAll('[data-preset]').forEach(button => { button.disabled = disabled; });
    $('recoveryPanel').hidden = !pending;
    $('recoverButton').disabled = !!busy;
    const copy = recoveryCopy[busy === 'recover' ? 'checking' : recovery];
    $('recoveryText').textContent = copy[0];
    $('recoverButton').textContent = busy === 'recover' ? busyLabels.recover : copy[1];
    $('submitOrder').disabled = !!busy;
    $('submitOrder').textContent = busy === 'submit' ? busyLabels.submit : Service.live ? '确认下单' : '保存本地体验订单';
    const message = busy ? busyLabels[busy] + (busy === 'quote' ? '请稍候，核价完成后会打开确认页。' : '请保持页面打开，避免重复下单。') : '';
    for (const id of ['operationStatus', 'reviewStatus']) { $(id).hidden = !busy; $(id).innerHTML = busy ? waiting(message) : ''; }
    $('reviewDialog').querySelectorAll('[data-close]').forEach(button => { button.disabled = busy; });
  }
  function expireSelections() {
    let changed = false;
    for (const file of files) {
      if (file.status === 'expired' || !Core.fileExpired(file)) continue;
      if (file.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(file.previewUrl);
      file.previewUrl = ''; file.printBlob = undefined; file.original = null;
      file.status = 'expired'; file.message = '文件已超过上传后 24 小时，请移除并重新选择。';
      changed = true;
    }
    return changed;
  }
  function render() {
    expireSelections();
    document.body.classList.toggle('home-empty', !files.length);
    const processing = files.filter(file => file.status === 'processing').length;
    $('filesSection').hidden = !files.length;
    $('fileCount').textContent = `${files.length} 份文件`;
    $('chooseFiles').textContent = files.length ? '＋ 继续添加文件' : '＋ 选择文件';
    $('homeTitle').textContent = processing ? '正在准备你的文件' : files.length ? (files.every(file => file.status === 'ready') ? '文件已准备好' : '核对一下文件') : '今天，想打印什么？';
    $('homeSubtitle').textContent = processing ? `已就绪 ${files.filter(file => file.status === 'ready').length} / ${files.length} 份 · 处理完成后即可核对价格` : files.length ? '选好规格，价格清清楚楚' : '把文件交给 milo，剩下的慢慢来。';
    const openSpecs = new Set(Array.from(document.querySelectorAll('[data-specs][open]'), node => node.dataset.specs));
    const summary = Core.summarize(files, pickupMode());
    const locked = busy || !!pending;
    $('fileList').innerHTML = files.map(file => {
      let detail, problem;
      if (file.status === 'ready') try { detail = PrintQuote.summarizeFile(file); } catch (e) { problem = e.message; }
      const meta = file.status === 'processing' ? '处理完成后显示页数与价格' : file.status === 'expired' ? '请重新选择文件' : file.status === 'failed' ? '请检查提示后重试' : `${file.pages == null ? '页数未知' : file.pages + ' 页'} · ${detail ? detail.totalSheets + ' 张纸' : '规格待核对'} · ${file.original.size < 1048576 ? Math.max(1, Math.round(file.original.size / 1024)) + ' KB' : (file.original.size / 1048576).toFixed(1) + ' MB'}`;
      const state = file.status === 'ready' ? '已就绪' : file.status === 'processing' ? (file.stage === 'queued' ? '排队中' : '处理中') : file.status === 'expired' ? '已过期' : '需重试';
      const disabled = locked ? ' disabled' : '';
      return `<article class="file-card" data-file="${file.id}" data-status="${file.status}" aria-labelledby="file-name-${file.id}"><div class="file-top"><div class="file-type" aria-hidden="true"><img src="icons/file.png" alt=""><span>${escape(Core.extension(file.name).toUpperCase())}</span></div><div class="file-info"><div class="file-caption">打印文件 <span class="file-state">${state}</span></div><h3 class="file-name" id="file-name-${file.id}">${escape(file.name)}</h3><div class="file-meta">${meta}</div></div><button class="icon-button small" data-action="remove" aria-label="移除 ${escape(file.name)}"${disabled}>×</button></div>
        ${file.status === 'processing' ? `<div class="file-progress" data-progress="${file.id}">${fileProgress(file)}</div>` : ''}
        ${file.status === 'ready' ? `<details class="spec-details" data-specs="${file.id}" ${openSpecs.has(file.id) ? 'open' : ''}><summary>${escape(Core.colorLabel(file))} · ${file.doubleSided ? '双面' : '单面'} · ${escape(file.copies)} 份 · ${escape(file.printRange || '全部页码')}</summary><div class="spec-row spec-row-stack"><span>打印颜色</span><div class="segments segments-3"><button data-action="black" class="${!file.color && !file.partialColor ? 'selected' : ''}" aria-pressed="${!file.color && !file.partialColor}"${disabled}>黑白</button><button data-action="color" class="${file.color ? 'selected' : ''}" aria-pressed="${file.color}"${disabled}>全部彩色</button><button data-action="partial" class="${file.partialColor && !file.color ? 'selected' : ''}" aria-pressed="${!!file.partialColor && !file.color}"${disabled}>部分彩色</button></div></div>${file.partialColor && !file.color ? `<label class="field range-field">彩色页码<input placeholder="如 3,7-8；其余页按黑白" maxlength="100" value="${escape(file.colorPages || '')}" data-setting="colorPages"${disabled}><small class="muted">只有这些页按彩色计价；整份文件会用彩色模式一次打完，页序和双面不受影响。</small></label>` : ''}<div class="spec-row"><span>打印方式</span><div class="segments"><button data-action="double" class="${file.doubleSided ? 'selected' : ''}" aria-pressed="${file.doubleSided}"${disabled}>双面</button><button data-action="single" class="${!file.doubleSided ? 'selected' : ''}" aria-pressed="${!file.doubleSided}"${disabled}>单面</button></div></div><label class="spec-row field">份数<input class="copies" type="number" inputmode="numeric" min="1" max="999" value="${escape(file.copies)}" data-setting="copies"${disabled}></label><label class="field range-field">打印范围<input placeholder="全部打印，或填写 1-3,5" maxlength="100" value="${escape(file.printRange)}" data-setting="printRange"${disabled}></label><p class="muted">每份文件独立起印，双面尾页按单面计算。</p></details>` : ''}
        ${file.message || problem ? `<div class="file-error" role="alert">${escape(file.message || problem)} ${file.status === 'failed' ? `<button class="text-button" data-action="retry"${disabled}>重试处理</button>` : ''}</div>` : ''}
        <div class="file-bottom">${file.previewUrl ? `<a class="file-preview" href="${escape(file.previewUrl)}" target="_blank" rel="noopener">预览打印 PDF ↗</a>` : '<span class="muted">处理成功后可预览</span>'}<div class="file-price-block"><small>此文件小计</small><strong class="file-price">${Core.money(detail ? detail.priceCents : null)}</strong></div></div></article>`;
    }).join('');
    $('detailsSection').hidden = !files.length;
    $('addressField').hidden = pickupMode() !== 'delivery';
    $('detailsForm').elements.address.required = pickupMode() === 'delivery';
    $('summaryFiles').innerHTML = files.length ? files.map(file => {
      let price = null; try { if (file.status === 'ready') price = PrintQuote.estimateFile(file).priceCents; } catch (_) {}
      return `<div class="summary-file"><span>${escape(file.name)}<small>${escape(Core.colorLabel(file))} · ${file.doubleSided ? '双面' : '单面'} · ${escape(file.copies)} 份</small></span><strong>${Core.money(price)}</strong></div>`;
    }).join('') : '<div class="empty-summary">文件还没到，<br>先让这里空一会儿。</div>';
    $('subtotal').textContent = files.length ? Core.money(summary.subtotalCents) : '—';
    $('deliveryFee').textContent = pickupMode() === 'pickup' ? '¥0（自取）' : summary.ready ? Core.money(summary.deliveryFeeCents) : '—';
    $('total').textContent = $('mobileTotal').textContent = files.length ? Core.money(summary.totalPriceCents) : '¥0.00';
    $('mobileCheckout').hidden = !files.length;
    const canReview = summary.ready && !locked && shopAvailable;
    $('reviewButton').disabled = $('mobileReview').disabled = !canReview;
    const label = busy ? busyLabels[busy] : pending ? (['not_found', 'failed'].includes(recovery) ? '请先处理上一单' : '正在确认上一单') : !files.length ? '先选择一份文件' : processing ? '文件处理中，请稍候' : !summary.ready ? '等待文件与规格确认' : !shopAvailable ? '暂不可下单' : '确认订单';
    $('reviewButton').textContent = $('mobileReview').textContent = label;
    lock();
  }
  async function processFile(file) {
    file.status = 'processing'; file.message = ''; file.startedAt = Date.now(); file.stage = Service.live ? 'connecting' : 'reading'; render();
    const timer = setInterval(() => { if (files.includes(file)) updateFileProgress(file, true); }, 1000);
    try {
      const prepared = await Service.prepare(file.original, progress => { Object.assign(file, progress); if (files.includes(file)) updateFileProgress(file); });
      if (!files.includes(file)) return;
      Object.assign(file, prepared, { status: 'ready' });
      if (prepared.printBlob) file.previewUrl = URL.createObjectURL(prepared.printBlob);
    } catch (e) { if (files.includes(file)) { file.status = 'failed'; file.message = e.message; } }
    finally { clearInterval(timer); }
    render();
  }
  let preparationQueue = Promise.resolve();
  async function addFiles(selected) {
    if (busy || pending) return;
    error('');
    const added = [], failures = [];
    for (const original of selected) {
      try {
        Core.validateFile(original, files.length);
        const file = { id: crypto.randomUUID(), name: original.name, original, status: 'processing', stage: 'queued', copies: 1,
          color: preset === 'color', doubleSided: preset !== 'color', printRange: '' };
        files.push(file); added.push(file);
      } catch (e) { failures.push(original.name + '：' + e.message); }
    }
    if (failures.length) error(failures.join('；'));
    render();
    for (const file of added) preparationQueue = preparationQueue.then(() => files.includes(file) && processFile(file));
    await preparationQueue;
  }
  function orderRows(orderFiles) {
    return orderFiles.map(file => `<div class="review-row"><strong>${escape(file.name)}<br><small class="muted">${escape(Core.colorLabel(file))} · ${file.doubleSided ? '双面' : '单面'} · ${file.copies} 份 · ${escape(file.printRange || '全部页码')}</small></strong><span>${Core.money(PrintQuote.estimateFile(file).priceCents)}</span></div>`).join('');
  }
  async function showReview() {
    error('');
    if (busy || pending) return;
    try {
      const summary = Core.summarize(files, pickupMode());
      if (!summary.ready) throw Error(summary.error || '请先选择文件');
      if (!$('detailsForm').reportValidity()) return;
      updateSlots();
      const body = { ...details(), files: files.map(Core.fileSpec) };
      busy = 'quote'; render();
      const quotation = await Service.quote(body);
      review = { body, quotation };
      error('', 'reviewError');
      $('reviewContent').innerHTML = `<div class="review-files">${orderRows(body.files)}</div><div class="review-row"><span>取件方式</span><strong>${pickupLabel(body.pickupMode)}</strong></div><div class="review-row"><span>称呼与电话</span><strong>${escape(body.customerName)} · ${escape(body.phone)}</strong></div>${body.address ? `<div class="review-row"><span>楼栋 / 房间</span><strong>${escape(body.address)}</strong></div>` : ''}<div class="review-row"><span>希望取件时间</span><strong>${escape(body.pickupAt.slice(0, 16).replace('T', ' '))}<br>北京时间，需店家确认</strong></div>${body.remark ? `<div class="review-row"><span>备注</span><strong>${escape(body.remark)}</strong></div>` : ''}<div class="review-row"><span>配送费</span><strong>${Core.money(quotation.deliveryFeeCents)}${body.pickupMode === 'pickup' ? '（自取）' : ''}</strong></div><div class="summary-total"><span>合计</span><strong>${Core.money(quotation.totalPriceCents)}</strong></div><div class="notice">文件自上传起保留 24 小时，到期清理，订单记录保留。${Service.live ? '' : '这是本地体验，不会发给店家，也无需付款。'}</div>`;
      openDialog('reviewDialog');
    } catch (e) { error(e.message); }
    finally { busy = false; render(); }
  }
  function savePending(value) {
    // Persist only a request ID; phone numbers and file bodies are not placed in localStorage.
    if (value) localStorage.setItem(pendingKey, JSON.stringify(value));
    else localStorage.removeItem(pendingKey);
    pending = value;
  }
  function validateOrder(order) {
    if (!order || !order.id || !Array.isArray(order.files) || !Number.isSafeInteger(order.totalPriceCents) || order.totalPriceCents < 0) throw Error('下单结果还没确认，请再查一次');
    return order;
  }
  function showResult(order) {
    resultOrder = validateOrder(order);
    for (const file of files) if (file.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(file.previewUrl);
    files = []; review = null; $('detailsForm').reset(); updateSlots();
    $('reviewDialog').close();
    $('resultTitle').textContent = order.local ? '本地体验订单，已保存。' : '订单已提交。';
    const pay = !order.local && !order.preview && PrintQuote.canPay(order);
    $('resultContent').innerHTML = `<p class="notice">${order.local ? '这是本地体验：文件与订单只存于当前浏览器，店家尚未收到，也无需付款。' : order.preview ? '体验订单已进入测试后台，请勿真实转账。' : pay ? '店家已收到订单，转账后就开始打印。' : '店家已收到订单，可以在「订单」里查看进度。'}</p><p class="order-reference">取件码 ${escape(pickupCode(order))}</p>${pay ? payBlock(order) : `<div class="summary-total"><span>合计</span><strong>${Core.money(order.totalPriceCents)}</strong></div>`}${order.local ? '<p><a class="button secondary full" href="admin-preview.html">查看本地订单与文件 ↗</a></p>' : ''}`;
    openDialog('resultDialog');
  }
  function payBlock(order) {
    const code = escape(pickupCode(order)), wechat = shopInfo.wechatId || MILO_CONFIG.wechatId || '', qr = shopInfo.friendQr || MILO_CONFIG.friendQr || '';
    const copyButton = value => `<button type="button" class="text-button copy-button" data-copy="${escape(value)}">复制</button><span class="copy-feedback" role="status"></span>`;
    return `<div class="pay-block"><div class="summary-total"><span>合计</span><strong>${Core.money(order.totalPriceCents)}</strong></div>${wechat ? `<p class="pay-line">微信转账给店家：<strong>${escape(wechat)}</strong> ${copyButton(wechat)}</p>${/^\/[^/]/.test(qr) ? `<img class="pay-qr" src="${escape(qr)}" alt="店家微信二维码">` : ''}` : `<p class="pay-line">付款方式请<button type="button" class="text-button copy-button" data-contact>联系店家</button></p>`}<p class="pay-line">转账备注：取件码 <strong class="pickup-code">${code}</strong> ${copyButton(pickupCode(order))}</p><p class="muted">转账后不用回来确认，店家核对到账就开始打印。</p></div>`;
  }
  async function submit() {
    if (busy || pending || !review) return;
    error('', 'reviewError');
    if (Date.now() >= Date.parse(review.quotation.expiresAt)) return error('确认页停留太久，请关闭后重新点「确认订单」', 'reviewError');
    try { Core.validateDetails(review.body); } catch (e) { return error(e.message, 'reviewError'); }
    busy = 'submit';
    const requestId = crypto.randomUUID();
    try {
      savePending({ requestId }); render();
      const response = await Service.create({ ...review.body, requestId, quoteId: review.quotation.quoteId }, files);
      if (response.state !== 'succeeded') throw Error('下单结果还没确认');
      const order = validateOrder(response.order);
      // The durable order is the source of truth even if removing the recovery marker fails.
      try { savePending(null); } catch (_) { pending = null; }
      showResult(order);
    } catch (e) {
      if (!pending || e.rejected) { try { savePending(null); } catch (_) {} }
      if (pending) { recovery = 'checking'; $('reviewDialog').close(); } else error(e.message, 'reviewError');
    } finally { busy = false; render(); }
    if (pending) recover();
  }
  async function recover() {
    if (!pending || busy) return;
    busy = 'recover'; render();
    try {
      const response = await Service.findRequest(pending.requestId);
      if (response.state === 'succeeded') {
        const order = validateOrder(response.order); savePending(null); showResult(order);
      } else if (response.state === 'not_found' || response.state === 'failed') {
        if (review) recovery = response.state;
        else { savePending(null); error('上一单没有提交成功，重新选择文件下单即可。'); }
      } else recovery = 'processing';
    } catch (e) { recovery = 'offline'; }
    finally { busy = false; render(); }
  }
  function recoveryAction() {
    if (busy || !pending) return;
    if (recovery !== 'not_found' && recovery !== 'failed') return recover();
    const resubmit = recovery === 'not_found' && review;
    savePending(null); recovery = 'checking'; render();
    if (resubmit) { openDialog('reviewDialog'); submit(); }
    else error('上一单没有提交成功，检查文件和信息后再确认订单。');
  }
  function showView(view) {
    document.body.dataset.view = view;
    for (const name of ['print', 'orders', 'mine']) $(name + 'View').hidden = name !== view;
    document.querySelectorAll('.tab-item').forEach(button => {
      const active = button.dataset.view === view;
      button.classList.toggle('active', active);
      if (active) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
      if (button.dataset.view !== 'mine') button.querySelector('img').src = 'icons/' + (button.dataset.view === 'print' ? 'home' : 'orders') + (active ? '-active' : '') + '.png';
    });
  }
  let historyRequest = 0;
  async function history() {
    const request = ++historyRequest;
    showView('orders');
    $('ordersHint').textContent = Service.live ? '在这个浏览器里下的订单都在这里。' : '仅当前浏览器的体验订单，店家尚未收到。';
    $('ordersContent').innerHTML = `<p class="operation-status" role="status">${waiting('正在读取订单，请稍候…')}</p>`;
    try {
      const orders = Service.live ? (await Service.orders()).orders : await Service.local.list();
      if (request !== historyRequest) return;
      if (!Array.isArray(orders)) throw Error('订单列表暂不可用，请稍后重试');
      const visible = orders.filter(order => orderFilter === 'all' || !['delivered', 'cancelled'].includes(order.status));
      const status = { pending: '待付款', processing: '打印中', ready: '待取件', delivered: '已完成', cancelled: '已取消' };
      const statusLabel = order => order.status === 'pending' && order.paymentStatus === 'confirmed' ? '待打印' : order.status === 'ready' && order.pickupMode === 'delivery' ? '待配送' : status[order.status];
      const payNote = order => order.preview ? '内部体验，请勿真实转账' : order.paymentStatus === 'confirmed' ? '店家已确认收款' : order.transferReports?.length ? '已收到转账记录，店家核对中，请勿重复付款' : order.status === 'pending' ? '待付款 · 转账时备注取件码 ' + pickupCode(order) : '';
      const tone = order => ['delivered', 'cancelled'].includes(order.status) ? 'done' : order.status === 'ready' ? 'ready' : order.status === 'processing' ? 'printing' : 'pay';
      const specs = file => [file.printRange ? '第 ' + file.printRange + ' 页' : file.pages == null ? '页数未知' : file.pages + ' 页', Core.colorLabel(file), file.doubleSided ? '双面' : '单面', file.copies + ' 份'].map(escape).join(' · ');
      $('ordersContent').innerHTML = (visible.length ? visible.map(order => `<article class="history-item order-card"><div class="order-head"><span class="order-code">取件码 ${escape(pickupCode(order))}<small>${new Date(order.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })} 下单 · 北京时间</small></span><span class="status-chip" data-tone="${Service.live ? tone(order) : 'done'}">${Service.live ? escape(order.displayStatus || statusLabel(order) || '状态待确认') : '本地体验'}</span></div><ul class="order-files">${order.files.map(file => `<li><span class="file-name">${escape(file.name)}</span><span class="order-specs">${specs(file)}</span></li>`).join('')}</ul><div class="order-foot">${Service.live ? `<span class="order-note">${escape(payNote(order))}</span>` : '<span></span>'}<strong class="order-price">${Core.money(order.totalPriceCents)}</strong></div>${Service.live && !order.preview && PrintQuote.canPay(order) ? payBlock(order) : ''}${Service.live ? `${order.capabilities?.canRequestCancellation ? `<button class="text-button order-cancel" data-cancel="${escape(order.id)}">${order.status === 'pending' && order.quoteApprovedBy === 'auto' && order.quoteVersion === 1 && !order.transferReports?.length && !order.receipts?.length ? '取消订单' : '申请取消'}</button>` : ''}${order.capabilities?.canWithdrawCancellation ? `<button class="text-button order-cancel" data-withdraw="${escape(order.id)}">撤回取消申请</button>` : ''}` : `<a class="button secondary" href="admin-preview.html#${encodeURIComponent(order.id)}">查看文件和订单</a>`}</article>`).join('') : '<p class="muted">这里暂时没有订单。</p>');
      $('ordersContent').onclick = event => {
        const button = event.target.closest('[data-cancel],[data-withdraw]');
        if (button) cancellationDialog(orders.find(o => o.id === (button.dataset.cancel || button.dataset.withdraw)), !!button.dataset.withdraw);
      };
      renderActionRecovery();
    } catch (e) {
      if (request !== historyRequest) return;
      $('ordersContent').innerHTML = `<p class="error-message" role="alert">${escape(e.message)}</p><button class="button secondary" id="retryHistory">重新读取订单</button>`;
      $('retryHistory').onclick = history;
      renderActionRecovery();
    }
  }
  const actionKey = 'milo-customer-pending-action';
  let pendingAction = null, actionBusy = false;
  try { pendingAction = JSON.parse(sessionStorage.getItem(actionKey) || 'null'); } catch (_) {}
  async function retryAction() {
    if (!pendingAction || actionBusy) return;
    actionBusy = true; renderActionRecovery();
    try {
      await Service.action(pendingAction.id, pendingAction.body);
      sessionStorage.removeItem(actionKey); pendingAction = null; await history();
    } catch (e) {
      if (e.rejected) { sessionStorage.removeItem(actionKey); pendingAction = null; }
      info('订单操作', `<p class="notice">${escape(e.rejected ? e.message : '还没确认是否操作成功，请点订单列表上方的按钮再试一次，不会重复提交。')}</p>`);
    } finally { actionBusy = false; renderActionRecovery(); }
  }
  function renderActionRecovery() {
    document.getElementById('actionRecovery')?.remove();
    if (!pendingAction) return;
    const button = document.createElement('button'); button.id = 'actionRecovery'; button.className = 'button secondary';
    button.textContent = actionBusy ? '正在更新订单，请稍候…' : '再试一次上次的操作（不会重复提交）'; button.disabled = actionBusy; button.onclick = retryAction;
    button.setAttribute('aria-live', 'polite');
    $('ordersContent').prepend(button);
  }
  function cancellationDialog(order, withdraw) {
    if (actionBusy) return;
    if (pendingAction) return renderActionRecovery();
    const dialog = document.createElement('dialog'); dialog.className = 'info-dialog';
    dialog.innerHTML = `<form><h2>${withdraw ? '撤回取消申请' : '取消订单'}</h2><p class="notice">${withdraw ? '撤回后，店家可继续核对订单。' : '未付款且店家未改价的新单可直接取消；有转账记录或店家已改价的订单，需要店家审核。软件不会自动退款。'}</p>${withdraw ? '' : '<label>取消原因<input name="reason" maxlength="200" required placeholder="请简要填写原因"></label>'}<p role="alert"></p><div class="dialog-actions"><button class="button primary" type="submit">确认${withdraw ? '撤回' : '提交'}</button><button class="button secondary" type="button">返回</button></div></form>`;
    dialog.querySelector('[type=button]').onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    dialog.querySelector('form').onsubmit = event => {
      event.preventDefault();
      try {
        const data = {operationId:crypto.randomUUID(),expectedRevision:order.revision,expectedQuoteVersion:order.quoteVersion};
        if (withdraw) data.cancellationId = order.cancellation.id;
        else { data.reason = dialog.querySelector('input').value.trim(); if (!data.reason) throw Error('请填写取消原因'); }
        const value = {id:order.id,body:{action:withdraw?'withdrawCancellation':'userCancelOrder',data}};
        sessionStorage.setItem(actionKey,JSON.stringify(value)); pendingAction = value; dialog.close(); retryAction();
      } catch (e) { dialog.querySelector('[role=alert]').textContent = e.message; }
    };
    document.body.append(dialog); dialog.showModal();
  }
  document.querySelectorAll('[data-order-filter]').forEach(button => { button.onclick = () => {
    orderFilter = button.dataset.orderFilter;
    document.querySelectorAll('[data-order-filter]').forEach(item => { const selected = item === button; item.classList.toggle('selected', selected); item.setAttribute('aria-pressed', selected); });
    history();
  }; });
  $('uploadArrow').onclick = () => $('fileInput').click();
  $('chooseFiles').onclick = () => $('fileInput').click();
  $('fileInput').onchange = event => { addFiles(Array.from(event.target.files)); event.target.value = ''; };
  $('dropZone').ondragover = event => { event.preventDefault(); if (!busy && !pending) $('dropZone').classList.add('dragging'); };
  $('dropZone').ondragleave = () => $('dropZone').classList.remove('dragging');
  $('dropZone').ondrop = event => { event.preventDefault(); $('dropZone').classList.remove('dragging'); addFiles(Array.from(event.dataTransfer.files)); };
  document.addEventListener('dragover', event => event.preventDefault());
  document.addEventListener('drop', event => event.preventDefault());
  $('fileList').onclick = event => {
    const preview = event.target.closest('a[href]');
    if (preview) {
      const file = files.find(f => f.id === preview.closest('[data-file]')?.dataset.file);
      if (file && Core.fileExpired(file)) { event.preventDefault(); render(); error('文件已超过上传后 24 小时，请重新选择'); }
      return;
    }
    const button = event.target.closest('[data-action]');
    if (!button || busy || pending) return;
    const file = files.find(f => f.id === button.closest('[data-file]').dataset.file);
    if (!file) return;
    switch (button.dataset.action) {
      case 'remove': removeWithUndo(file); break;
      case 'retry':
        file.status = 'processing'; file.stage = 'queued'; file.message = ''; file.startedAt = null; render();
        preparationQueue = preparationQueue.then(() => files.includes(file) && processFile(file)); return;
      case 'black': file.color = false; file.partialColor = false; file.colorPages = ''; break;
      case 'color': file.color = true; file.partialColor = false; file.colorPages = ''; break;
      case 'partial': file.color = false; file.partialColor = true; break;
      case 'double': file.doubleSided = true; break;
      case 'single': file.doubleSided = false; break;
    }
    render();
  };
  let removed = null, undoTimer = 0;
  function finishRemoval() {
    clearTimeout(undoTimer);
    if (removed?.file.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(removed.file.previewUrl);
    removed = null; $('undoToast').classList.remove('show');
  }
  function removeWithUndo(file) {
    finishRemoval();
    removed = { file, index: files.indexOf(file) };
    files = files.filter(f => f !== file);
    $('undoText').textContent = '已移除 ' + file.name;
    $('undoToast').classList.add('show');
    undoTimer = setTimeout(finishRemoval, 4000);
  }
  $('undoButton').onclick = () => {
    if (!removed || busy || pending) return;
    const { file, index } = removed;
    clearTimeout(undoTimer); removed = null; $('undoToast').classList.remove('show');
    files.splice(Math.min(index, files.length), 0, file);
    // A file removed mid-processing lost its result; queue it again (skipped if it finishes first).
    if (file.status === 'processing') preparationQueue = preparationQueue.then(() => files.includes(file) && file.status === 'processing' && processFile(file));
    render();
  };
  $('fileList').oninput = event => {
    if (!event.target.dataset.setting || busy || pending) return;
    const setting = event.target.dataset.setting;
    const file = files.find(f => f.id === event.target.closest('[data-file]').dataset.file);
    const selection = ['printRange', 'colorPages'].includes(setting) ? [event.target.selectionStart, event.target.selectionEnd] : null;
    file[setting] = event.target.value; render();
    const input = $('fileList').querySelector(`[data-file="${file.id}"] [data-setting="${setting}"]`);
    input.focus({ preventScroll: true });
    if (selection) input.setSelectionRange(...selection);
  };
  document.querySelectorAll('[data-preset]').forEach(button => { button.onclick = () => {
    if (busy || pending) return;
    preset = button.dataset.preset;
    document.querySelectorAll('[data-preset]').forEach(item => { const selected = item === button; item.classList.toggle('selected', selected); item.setAttribute('aria-pressed', selected); });
    $('localHelp').textContent = (Service.live ? '' : '本地支持 PDF 和图片。') + '此设置用于之后添加的文件；已有文件可逐份修改。';
  }; });
  $('detailsForm').onchange = render;
  $('reviewButton').onclick = $('mobileReview').onclick = showReview;
  $('submitOrder').onclick = submit;
  $('recoverButton').onclick = recoveryAction;
  $('privacyLink').onclick = () => $('minePrivacy').click();
  document.addEventListener('click', event => {
    if (event.target.closest('[data-contact]')) return $('contactButton').click();
    const copy = event.target.closest('[data-copy]');
    if (!copy) return;
    const note = copy.nextElementSibling, done = ok => { note.textContent = ok ? '已复制' : '请长按手动复制'; clearTimeout(copy.timer); copy.timer = setTimeout(() => { note.textContent = ''; }, 2000); };
    (navigator.clipboard ? navigator.clipboard.writeText(copy.dataset.copy) : Promise.reject()).then(() => done(true), () => done(false));
  });
  $('historyButton').onclick = $('mineOrders').onclick = history;
  document.querySelectorAll('.tab-item').forEach(button => { button.onclick = () => {
    if (button.dataset.view === 'orders') history(); else showView(button.dataset.view);
  }; });
  $('minePrices').onclick = () => $('priceButton').click();
  $('mineContact').onclick = $('pickupLocation').onclick = () => $('contactButton').click();
  $('mineHelp').onclick = () => info('使用说明', '<p class="notice">选择文件 → 核对打印 PDF 和规格 → 填写取件信息 → 确认订单。</p><p class="muted">支持 PDF、JPG/JPEG、PNG，单个文件不超过 20 MB。本地体验暂不支持 Office 转换，不会发送订单给店家，也无需付款。</p>');
  $('minePrivacy').onclick = () => info('文件与隐私', '<p class="notice">文件自上传成功起保留 24 小时，到期清理，不因打印状态延期。订单、金额和打印规格记录保留。</p><p class="muted">' + (Service.live ? '文件清理后，需要补打请重新上传。' : '当前是本地体验：文件只存于当前浏览器。浏览器关闭期间无法执行清理，重新打开后会检查并清理过期文件。') + '</p>');
  $('contactButton').onclick = () => info('联系店家', `<p class="notice">${escape(MILO_CONFIG.contactText)}</p><p class="muted">${MILO_CONFIG.pickupLocation ? '自取地点：' + escape(MILO_CONFIG.pickupLocation) : '店家尚未配置公开联系方式。正式开放前会补齐。'}</p>`);
  $('priceButton').onclick = () => info('每一页，都明明白白。', '<table class="price-table"><thead><tr><th>打印类型</th><th>单面</th><th>双面</th></tr></thead><tbody><tr><td>黑白</td><td>¥0.25 / 页</td><td>¥0.40 / 张</td></tr><tr><td>彩色</td><td>¥0.50 / 页</td><td>¥0.80 / 张</td></tr></tbody></table><p class="notice">双面每两页算一张，最后剩一页按单面计价。每份文件、每一份独立计算。配送订单不满 ¥10 加收 ¥1，满 ¥10 免配送费；自取免配送费。</p><p class="muted">例如：黑白双面 5 页、1 份 = 2 × ¥0.40 + ¥0.25 = ¥1.05。</p>');
  document.querySelectorAll('[data-close]').forEach(button => { button.onclick = () => { if (!busy) $(button.dataset.close).close(); }; });
  $('reviewDialog').addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  $('newOrder').onclick = () => {
    if (!resultOrder) return;
    resultOrder = null;
    $('resultDialog').close(); error(''); render(); $('chooseFiles').focus();
  };
  if (MILO_CONFIG.pickupLocation) $('pickupLocation').textContent = '自取地点：' + MILO_CONFIG.pickupLocation;
  if (Service.live) {
    $('modeNotice').hidden = $('localHelp').hidden = $('adminLink').hidden = true;
    $('shopStatus').textContent = '正在连接店家…';
    $('historyButton').textContent = '查看我的订单与历史 ›';
    $('visitorHint').textContent = '查看你的订单、价目和取件说明';
    $('mineHelp').onclick = () => info('使用说明', '<p class="notice">选择文件 → 核对打印 PDF 和规格 → 填写取件信息 → 确认订单。</p><p class="muted">请核对最终 PDF 的分页和版式。单个文件不超过 20 MB，页数未知时无法下单。下单后按提示微信转账，店家核对到账就开始打印。</p>');
    Service.shop().then(shop => {
      shopInfo = shop;
      if (shop.preview) {
        $('modeNotice').hidden = false;
        $('modeNotice').textContent = '内部体验 · 订单会进入测试后台 · 请勿转账，勿上传真实个人文件';
        $('shopStatus').textContent = '内部体验';
      }
      $('priceButton').onclick = () => {
        const p = PrintQuote.getPricing();
        info('打印价目', `<table class="price-table"><thead><tr><th>类型</th><th>单面 / 页</th><th>双面 / 张</th></tr></thead><tbody><tr><td>黑白</td><td>${Core.money(p.blackSingle)}</td><td>${Core.money(p.blackDouble)}</td></tr><tr><td>彩色</td><td>${Core.money(p.colorSingle)}</td><td>${Core.money(p.colorDouble)}</td></tr><tr><td>一面彩一面黑</td><td>—</td><td>${Core.money(Math.round((p.colorDouble + p.blackDouble) / 2))}</td></tr></tbody></table><p class="notice">双面尾页按单面计算，每个文件独立起印。配送满 ${Core.money(p.freeDeliveryFrom)} 免费，否则 ${Core.money(p.deliveryFee)}；自取免费。</p>`);
      };
      shopAvailable = shop.open === true; $('shopStatus').textContent = shop.preview ? '内部体验' : shopAvailable ? '接单中' : '休息中'; render();
    }).catch(() => { $('shopStatus').textContent = '暂无法连接'; error('暂时无法确认店家营业状态，请稍后刷新再试。'); });
  }
  updateSlots(); render();
  if (pending) recover();
  window.addEventListener('pageshow', updateSlots);
  const checkExpiry = () => {
    if (expireSelections()) render();
    if (!Service.live) Service.local.cleanup().catch(e => error(e.message));
  };
  checkExpiry();
  setInterval(checkExpiry, 60000);
  window.addEventListener('focus', checkExpiry);
})();
