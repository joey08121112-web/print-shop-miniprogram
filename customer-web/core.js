(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./quote'));
  else root.MiloWeb = factory(root.PrintQuote);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Quote) {
  const MAX_BYTES = 20 * 1024 * 1024;
  const FILE_RETENTION_MS = 24 * 60 * 60 * 1000;
  function fileExpiresAt(uploadedAt) {
    const timestamp = typeof uploadedAt === 'string' ? Date.parse(uploadedAt) : NaN;
    return Number.isFinite(timestamp) ? new Date(timestamp + FILE_RETENTION_MS).toISOString() : null;
  }
  function fileExpired(file, now = Date.now()) {
    const expiresAt = fileExpiresAt(file.uploadedAt);
    return !!expiresAt && now >= Date.parse(expiresAt);
  }
  const TYPES = ['pdf', 'jpg', 'jpeg', 'png', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'];
  function extension(name) { return String(name).split('.').pop().toLowerCase(); }
  function validateFile(file, count) {
    if (count >= 20) throw Error('每单最多 20 个文件，请分批下单');
    if (!TYPES.includes(extension(file.name))) throw Error('请选择 PDF、图片、Word、Excel 或 PPT 文件');
    if (!file.size || file.size > MAX_BYTES) throw Error('文件须非空且不超过 20 MB');
  }
  function summarize(files, pickupMode) {
    if (!files.length) return { ready: false, subtotalCents: null, deliveryFeeCents: 0, totalPriceCents: null };
    try {
      if (files.some(f => fileExpired(f))) throw Error('文件已超过上传后 24 小时，请移除并重新选择');
      if (files.some(f => f.status !== 'ready')) throw Error('请等待全部文件处理成功，或移除处理失败的文件');
      if (files.some(f => f.partialColor && !f.color && !String(f.colorPages || '').trim())) throw Error('选了「部分彩色」的文件请填写彩色页码，或改回黑白');
      const details = files.map(f => Quote.summarizeFile(f));
      if (details.some(f => f.selectedPages === null || f.priceCents === null)) throw Error('有文件页数未知，暂时不能下单，请移除后重新上传');
      const subtotalCents = details.reduce((sum, f) => sum + f.priceCents, 0);
      const pricing = Quote.getPricing();
      const deliveryFeeCents = pickupMode === 'delivery' && subtotalCents < pricing.freeDeliveryFrom ? pricing.deliveryFee : 0;
      const totalPriceCents = subtotalCents + deliveryFeeCents;
      if (!Number.isSafeInteger(totalPriceCents) || totalPriceCents > Quote.MAX_MONEY_CENTS) throw Error('订单金额超出上限，请分批下单');
      return { ready: true, details, subtotalCents, deliveryFeeCents, totalPriceCents };
    } catch (error) { return { ready: false, error: error.message, subtotalCents: null, deliveryFeeCents: 0, totalPriceCents: null }; }
  }
  function slots(now = Date.now()) {
    const day = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
    const start = Date.parse(day + 'T00:00:00+08:00');
    const result = [];
    for (let date = 0; date <= 7; date++) for (let halfHour = 16; halfHour <= 44; halfHour++) {
      const timestamp = start + date * 86400000 + halfHour * 1800000;
      if (timestamp > now && timestamp <= now + 7 * 86400000) {
        result.push(new Date(timestamp + 8 * 3600000).toISOString().slice(0, 19) + '+08:00');
      }
    }
    return result;
  }
  function validateDetails(data, now = Date.now(), allowPickupWithoutPhone = false) {
    if (!['pickup', 'delivery'].includes(data.pickupMode)) throw Error('请选择取件方式');
    if (!String(data.customerName || '').trim() || data.customerName.length > 40) throw Error('请填写称呼，最多 40 个字');
    const phone = String(data.phone || '').trim();
    if (!(allowPickupWithoutPhone && data.pickupMode === 'pickup' && !phone) && !/^1[3-9]\d{9}$/.test(phone)) throw Error('请填写有效的 11 位手机号码，方便店家联系');
    if (data.pickupMode === 'delivery' && !String(data.address || '').trim()) throw Error('请填写配送地址');
    if (String(data.address || '').length > 100 || String(data.remark || '').length > 200) throw Error('地址或备注过长，请精简后重试');
    if (!slots(now).includes(data.pickupAt)) throw Error('请重新选择未来 7 天内、08:00–22:00 的北京时间');
    return { pickupMode: data.pickupMode, customerName: data.customerName.trim(), phone,
      address: data.pickupMode === 'delivery' ? data.address.trim() : '', remark: String(data.remark || '').trim(),
      pickupAt: data.pickupAt, pickupTimezone: 'Asia/Shanghai' };
  }
  function fileSpec(file) {
    const result = Quote.estimateFile(file);
    return { id: file.id, uploadId: file.uploadId, name: file.name, pages: file.pages, copies: result.copies,
      color: file.color, colorPages: result.colorPages, doubleSided: file.doubleSided, printRange: result.printRange,
      uploadedAt: file.uploadedAt, fileExpiresAt: fileExpiresAt(file.uploadedAt) };
  }
  const colorLabel = file => file.color ? '彩色' : String(file.colorPages || '').trim() ? '彩色第 ' + String(file.colorPages).trim() + ' 页，其余黑白' : file.partialColor ? '部分彩色' : '黑白';
  const money = cents => cents == null ? '—' : '¥' + (cents / 100).toFixed(2);
  return { MAX_BYTES, FILE_RETENTION_MS, fileExpiresAt, fileExpired, TYPES, extension, validateFile, summarize, slots, validateDetails, fileSpec, colorLabel, money };
});
