(function () {
  const $ = id => document.getElementById(id);
  const escape = value => String(value || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let urls = [];
  async function refresh() {
    $('refresh').disabled = true; $('adminError').hidden = true;
    urls.forEach(item => URL.revokeObjectURL(item.url)); urls = [];
    try {
      if (MiloService.live) throw Error('已配置云端接口。本地预览不提供真实订单管理，请使用店主后台。');
      const orders = await MiloService.local.list();
      $('orders').innerHTML = orders.length ? orders.map(order => `<article class="admin-order" id="${escape(order.id)}"><div class="review-row"><h2>${escape(order.customerName)} · ${order.files.length} 份文件</h2><strong>${MiloWeb.money(order.totalPriceCents)}</strong></div><p class="order-reference">${escape(order.id)}</p><p class="muted">${new Date(order.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}（北京时间） · 体验订单，未收款</p><div class="review-row"><span>取件与联系</span><strong>${order.pickupMode === 'delivery' ? '送到楼下' : '到店自取'} · ${escape(order.phone)}</strong></div><div class="review-row"><span>希望取件时间</span><strong>${escape(order.pickupAt.slice(0, 16).replace('T', ' '))}（北京时间）</strong></div>${order.address ? `<p class="muted">地址：${escape(order.address)}</p>` : ''}${order.remark ? `<p class="muted">备注：${escape(order.remark)}</p>` : ''}${order.files.map(file => `<div class="admin-file"><strong>${escape(file.name)}</strong><div class="muted">${file.pages} 页 · ${file.color ? '彩色' : '黑白'} · ${file.doubleSided ? '双面' : '单面'} · ${file.copies} 份 · 范围：${escape(file.printRange || '全部页码')}</div>${file.storageStatus === 'expired' ? '<p class="muted">文件已超过 24 小时并清理，订单记录保留</p>' : `<button class="text-button" data-file="${escape(order.id + '/' + file.id)}">打开打印 PDF ↗</button>`}</div>`).join('')}</article>`).join('') : '<p class="muted">还没有订单。返回顾客网页，选择 PDF 或图片后完成一次本地下单。</p>';
      const id = decodeURIComponent(location.hash.slice(1));
      if (id) document.getElementById(id)?.scrollIntoView();
    } catch (e) { $('adminError').textContent = e.message; $('adminError').hidden = false; }
    finally { $('refresh').disabled = false; }
  }
  $('orders').onclick = async event => {
    const button = event.target.closest('[data-file]'); if (!button) return;
    // Open immediately on the click so browsers do not block the asynchronous preview.
    const preview = window.open('about:blank', '_blank');
    if (preview) preview.opener = null;
    try {
      const file = await MiloService.local.read('files', button.dataset.file);
      if (!file?.blob) { await refresh(); throw Error('文件已超过 24 小时并清理，或文件不存在；订单记录保留'); }
      const url = URL.createObjectURL(file.blob); urls.push({ url, expiresAt: file.fileExpiresAt });
      if (preview) preview.location.replace(url);
      else { const link = document.createElement('a'); link.href = url; link.download = file.name.replace(/\.[^.]+$/, '') + '.pdf'; link.click(); }
    } catch (e) { preview?.close(); $('adminError').textContent = e.message; $('adminError').hidden = false; }
  };
  $('refresh').onclick = refresh;
  $('clear').onclick = () => $('clearDialog').showModal();
  $('keep').onclick = () => $('clearDialog').close();
  $('confirmClear').onclick = async () => {
    try { await MiloService.local.clear(); localStorage.removeItem('milo-web-pending-local'); $('clearDialog').close(); await refresh(); }
    catch (e) { $('adminError').textContent = e.message; $('adminError').hidden = false; }
  };
  window.addEventListener('focus', refresh);
  setInterval(async () => {
    if (MiloService.live) return;
    const now = Date.now();
    for (const item of urls) if (Date.parse(item.expiresAt) <= now) URL.revokeObjectURL(item.url);
    try { const result = await MiloService.local.cleanup(); if (result.expiredFiles) await refresh(); }
    catch (e) { $('adminError').textContent = e.message; $('adminError').hidden = false; }
  }, 60000);
  refresh();
})();
