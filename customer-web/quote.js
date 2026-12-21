// P0-B 纯业务规则。云函数和网页的同名副本随部署打包，测试校验逐字一致。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PrintQuote = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const MAX_PAGES = 10000, MAX_COPIES = 999, MAX_RANGE = 100, MAX_MONEY_CENTS = 100000000;
  const DEFAULT_PRICING = Object.freeze({ blackSingle: 30, blackDouble: 30, colorSingle: 40, colorDouble: 40, deliveryFee: 100, freeDeliveryFrom: 1000 });
  let pricing = { ...DEFAULT_PRICING };
  function configurePricing(value) {
    if (!value || Object.keys(DEFAULT_PRICING).some(key => !Number.isSafeInteger(value[key]) || value[key] < 0 || value[key] > MAX_MONEY_CENTS)) throw Error('价目须填写非负整数分');
    if (['blackSingle', 'blackDouble', 'colorSingle', 'colorDouble'].some(key => value[key] < 1)) throw Error('打印单价必须大于零');
    pricing = Object.fromEntries(Object.keys(DEFAULT_PRICING).map(key => [key, value[key]]));
    return { ...pricing };
  }
  const getPricing = () => ({ ...pricing });
  const defaultPricing = () => ({ ...DEFAULT_PRICING });
  function integer(value, label, max) {
    const n = typeof value === 'number' ? value : (typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN);
    if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error(`${label}须为 1–${max} 的整数`);
    return n;
  }
  function moneyCents(value, label) {
    if (typeof value !== 'number' && typeof value !== 'string') throw new Error(`${label}格式无效`);
    const text = String(value).trim(), match = text.match(/^(-?)(\d+)(?:\.(\d{1,2}))?$/);
    if (!match) throw new Error(`${label}须为最多两位小数的金额`);
    const cents = (Number(match[2]) * 100 + Number((match[3] || '').padEnd(2, '0'))) * (match[1] ? -1 : 1);
    if (!Number.isSafeInteger(cents) || Math.abs(cents) > MAX_MONEY_CENTS) throw new Error(`${label}超出金额上限`);
    return cents;
  }
  function calculateFilePriceCents(pages, copies, color, doubleSided) {
    pages = integer(pages, '打印页数', MAX_PAGES); copies = integer(copies, '份数', MAX_COPIES);
    const single = color ? pricing.colorSingle : pricing.blackSingle, double = color ? pricing.colorDouble : pricing.blackDouble;
    return (doubleSided ? Math.floor(pages / 2) * double + (pages % 2) * single : pages * single) * copies;
  }
  // 部分彩色 / 部分单面共用排纸：flags、sides 与 nums（实际打印页码，升序）一一对应，即该页是否彩色、是否单面。
  // 双面一张两面都彩用彩色双面价、都黑用黑白双面价，一彩一黑取两者平均（四舍五入到分）；
  // 单面页独占一张（背面留白）、尾页及被单面页隔开的落单页各自成张，均按各自单面价。sheets 始终是单份的物理纸张。
  function sheetLayout(file, nums, colorPages, singleSidedPages) {
    const colored = new Set(expand(colorPages)), singleSided = new Set(expand(singleSidedPages));
    const flags = nums.map(p => !!file.color || colored.has(p)), sides = nums.map(p => singleSided.has(p));
    const sheets = [];
    for (let i = 0; i < nums.length; i++) {
      // 仅当双面打印、当前页与下一页都不是单面页时才拼成一张；否则（末尾或下一页被设为单面）落单成张。
      if (file.doubleSided && !sides[i] && i + 1 < nums.length && !sides[i + 1]) {
        sheets.push({ pages: [nums[i], nums[i + 1]], mode: 'duplex',
          cents: flags[i] && flags[i + 1] ? pricing.colorDouble : !flags[i] && !flags[i + 1] ? pricing.blackDouble : Math.round((pricing.colorDouble + pricing.blackDouble) / 2) });
        i++;
      } else sheets.push({ pages: [nums[i]], mode: 'single', cents: flags[i] ? pricing.colorSingle : pricing.blackSingle });
    }
    return { flags, sides, sheets };
  }
  const pageNumbers = (range, pages) => range ? expand(range) : Array.from({ length: pages }, (_, i) => i + 1);
  function calculateFilePrice(pages, copies, color, doubleSided) {
    return calculateFilePriceCents(pages, copies, color, doubleSided) / 100;
  }
  function parsePrintRange(value, totalPages) {
    try {
      if (value !== undefined && value !== null && typeof value !== 'string') throw new Error('打印范围格式无效');
      const text = value == null ? '' : value;
      if (text.length > MAX_RANGE) throw new Error(`打印范围最多 ${MAX_RANGE} 个字符，请简化范围`);
      const limit = totalPages == null || totalPages === '' ? MAX_PAGES : integer(totalPages, '总页数', MAX_PAGES);
      if (!text.trim()) return { printPages: null, normalized: '', error: null };
      const ranges = text.split(/[,，]/).map(token => {
        const match = token.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
        if (!match) throw new Error('打印范围须如 1-3,5，不能包含空项');
        const a = integer(match[1], '页码', MAX_PAGES), b = integer(match[2] || match[1], '页码', MAX_PAGES);
        if (a > b || b > limit) throw new Error(`打印范围无效或超出总页数 ${limit}`);
        return [a, b];
      }).sort((a, b) => a[0] - b[0]);
      const merged = [];
      for (const range of ranges) {
        const last = merged[merged.length - 1];
        if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
        else merged.push(range.slice());
      }
      return { printPages: merged.reduce((sum, r) => sum + r[1] - r[0] + 1, 0),
        normalized: merged.map(r => r[0] === r[1] ? String(r[0]) : `${r[0]}-${r[1]}`).join(','), error: null };
    } catch (err) { return { printPages: null, normalized: '', error: err.message }; }
  }
  const expand = normalized => normalized ? normalized.split(',').flatMap(r => { const [a, b = a] = r.split('-').map(Number); return Array.from({ length: b - a + 1 }, (_, i) => a + i); }) : [];
  function estimateFile(file) {
    const copies = integer(file.copies, '份数', MAX_COPIES);
    for (const key of ['color', 'doubleSided']) if (file[key] !== undefined && typeof file[key] !== 'boolean') throw new Error('彩色和单双面参数无效');
    const pages = file.pages == null || file.pages === '' ? null : integer(file.pages, '总页数', MAX_PAGES);
    const range = parsePrintRange(file.printRange, pages);
    if (range.error) throw new Error(range.error);
    // 「全部彩色」优先；否则 colorPages 列出的页按彩色、其余按黑白。
    const partial = file.color ? { normalized: '', error: null } : parsePrintRange(file.colorPages, pages);
    if (partial.error) throw new Error(partial.error.replace('打印范围', '彩色页码'));
    // 「全部单面」时单面页码无意义，归一为空；否则 singleSidedPages 列出的页各自单面成张，其余页两两双面。
    const side = file.doubleSided ? parsePrintRange(file.singleSidedPages, pages) : { normalized: '', error: null };
    if (side.error) throw new Error(side.error.replace('打印范围', '单面页码').replace(/^页码/, '单面页码'));
    const printPages = range.printPages === null ? pages : range.printPages;
    let priceCents = null, colorPrintPages = null, sheetsPerCopy = null;
    if (printPages !== null && !partial.normalized && !side.normalized) {
      priceCents = calculateFilePriceCents(printPages, copies, !!file.color, !!file.doubleSided);
      colorPrintPages = file.color ? printPages : 0;
      sheetsPerCopy = file.doubleSided ? Math.ceil(printPages / 2) : printPages;
    } else if (printPages !== null) {
      const layout = sheetLayout(file, pageNumbers(range.normalized, pages), partial.normalized, side.normalized);
      priceCents = layout.sheets.reduce((sum, s) => sum + s.cents, 0) * copies;
      colorPrintPages = layout.flags.filter(Boolean).length;
      sheetsPerCopy = layout.sheets.length;
    }
    return { copies, pages, printPages, printRange: range.normalized, colorPages: partial.normalized, singleSidedPages: side.normalized, colorPrintPages, sheetsPerCopy,
      priceCents, price: priceCents === null ? null : priceCents / 100 };
  }
  // 单份排纸明细（画廊「按纸张看」用）：每张纸 { pages 正反面页码, mode 'single' 单面页或落单 | 'duplex', cents 单张金额 }；页数未知返回 null。
  function layoutSheets(file) {
    const e = estimateFile({ ...file, copies: 1 });
    if (e.printPages === null) return null;
    return sheetLayout(file, pageNumbers(e.printRange, e.pages), e.colorPages, e.singleSidedPages).sheets;
  }
  // 展示摘要复用计价规则；缺少页数证据的旧单不能按扩展名升级可信级别。
  function summarizeFile(file) {
    const estimate = estimateFile({ ...file, copies: file.copies === undefined ? 1 : file.copies });
    const selectedPages = estimate.pages === null ? null : estimate.printPages;
    const sheetsPerCopy = selectedPages === null ? null : estimate.sheetsPerCopy;
    const pageCountSource = estimate.pages !== null && ['content', 'metadata'].includes(file.pageCountSource) ? file.pageCountSource : 'unknown';
    return { totalPages: estimate.pages, selectedPages, copies: estimate.copies, sheetsPerCopy, colorPages: estimate.colorPages, singleSidedPages: estimate.singleSidedPages, colorPrintPages: estimate.colorPrintPages,
      totalSheets: sheetsPerCopy === null ? null : sheetsPerCopy * estimate.copies,
      priceCents: selectedPages === null ? null : estimate.priceCents,
      pageCountSource, pageCountVerified: pageCountSource === 'content' && file.pageCountVerified === true };
  }
  function isApproved(order) {
    return order.quoteStatus === 'approved' && Number.isSafeInteger(order.quoteVersion) && order.quoteVersion > 0 &&
      !!order.quoteApprovedAt && !!order.quoteApprovedBy && order.pricePending === false &&
      Number.isSafeInteger(order.totalPriceCents) && order.totalPriceCents >= 0 && order.totalPriceCents <= MAX_MONEY_CENTS &&
      order.totalPrice === order.totalPriceCents / 100;
  }
  function moneyFrozen(order) { return order.cancellation?.status === 'pending' || (order.transferReports || []).some(r => r.status === 'pending') || (order.receipts || []).length > 0 || order.legacyFundsVerified === true || (order.refundTasks || []).some(t => t.status === 'pending'); }
  function canPay(order) { return order.status === 'pending' && order.paymentStatus !== 'confirmed' && !moneyFrozen(order) && isApproved(order) && order.totalPriceCents > 0; }
  function canPrice(order) { return order.status === 'pending' && order.paymentStatus !== 'confirmed' && !moneyFrozen(order); }
  function approve(order, payload, actor, time) {
    if (!canPrice(order)) throw new Error('只有未确认收款、尚未开始处理的订单可以核价');
    if (!payload || payload.reviewed !== true) throw new Error('请先确认已在打印电脑核对所有文件、总页数及规格');
    const version = order.quoteVersion === undefined ? 0 : order.quoteVersion;
    if (!Number.isSafeInteger(version) || version < 0 || !Number.isSafeInteger(payload.expectedQuoteVersion) || payload.expectedQuoteVersion !== version) throw new Error('报价版本已变化，请刷新订单后重新核对');
    if (version >= 50) throw new Error('该订单改价次数过多，请联系店家核查');
    if (!Array.isArray(order.files) || !order.files.length || order.files.length > 50 || !Array.isArray(payload.files) || payload.files.length !== order.files.length) throw new Error('必须逐一核对本单全部文件');
    const ids = new Set();
    const files = order.files.map(original => {
      if (!original.id || ids.has(original.id)) throw new Error('订单文件标识异常，请联系店家核查');
      ids.add(original.id);
      const matches = payload.files.filter(f => f && f.id === original.id);
      if (matches.length !== 1) throw new Error('文件不匹配，请刷新后核对全部文件');
      const input = matches[0];
      const pages = integer(input.pages, '实际总页数（有范围也须核对）', MAX_PAGES);
      if (original.detectedPages != null && pages !== original.detectedPages) throw new Error('实际总页数与文件识别结果不一致，请核查文件');
      const result = estimateFile({ ...original, ...input, pages });
      return { ...original, pages, copies: result.copies, color: input.color === undefined ? !!original.color : input.color,
        doubleSided: input.doubleSided === undefined ? !!original.doubleSided : input.doubleSided,
        ...(original.pageCountSource === 'metadata' && pages !== original.pages ? { pageCountSource: 'unknown', pageCountVerified: false } : {}),
        printRange: result.printRange, printPages: result.printPages, colorPages: result.colorPages, singleSidedPages: result.singleSidedPages, priceCents: result.priceCents, price: result.price,
        pricePending: false, isEstimated: false, rangeError: null };
    });
    const subtotalCents = files.reduce((sum, f) => sum + f.priceCents, 0);
    const isDelivery = order.pickupMode === 'delivery' || (!order.pickupMode && order.delivery === true);
    const autoFee = isDelivery && subtotalCents < pricing.freeDeliveryFrom ? pricing.deliveryFee : 0;
    const deliveryFeeMode = payload.deliveryFeeMode === undefined
      ? (payload.deliveryFee !== undefined || order.deliveryFeeMode === 'manual' ? 'manual' : 'auto') : payload.deliveryFeeMode;
    if (!['auto', 'manual'].includes(deliveryFeeMode)) throw new Error('配送费模式无效');
    const deliveryFeeCents = deliveryFeeMode === 'auto' ? autoFee
      : moneyCents(payload.deliveryFee === undefined ? (order.deliveryFeeCents === undefined ? order.deliveryFee : order.deliveryFeeCents / 100) : payload.deliveryFee, '配送费');
    if (deliveryFeeCents < 0 || (!isDelivery && deliveryFeeCents !== 0)) throw new Error('配送费须非负，自取配送费为零');
    const previousAdjustment = order.adjustmentCents === undefined ? (order.adjustment === undefined ? 0 : order.adjustment) : order.adjustmentCents / 100;
    const adjustmentCents = moneyCents(payload.adjustment === undefined ? previousAdjustment : payload.adjustment, '加收或优惠');
    const totalPriceCents = subtotalCents + deliveryFeeCents + adjustmentCents;
    if (!Number.isSafeInteger(totalPriceCents) || totalPriceCents < 0 || totalPriceCents > MAX_MONEY_CENTS) throw new Error('合计金额无效，优惠不能超过应收金额');
    const quoteHistory = Array.isArray(order.quoteHistory) ? order.quoteHistory.slice() : [];
    if (isApproved(order)) quoteHistory.push({ version: order.quoteVersion, totalPriceCents: order.totalPriceCents,
      deliveryFeeCents: order.deliveryFeeCents, adjustmentCents: order.adjustmentCents,
      approvedAt: order.quoteApprovedAt, approvedBy: order.quoteApprovedBy,
      files: order.files.map(f => ({ id: f.id, pages: f.pages, printRange: f.printRange, printPages: f.printPages, copies: f.copies, color: f.color, colorPages: f.colorPages || '', singleSidedPages: f.singleSidedPages || '', doubleSided: f.doubleSided, priceCents: f.priceCents })) });
    return { files, subtotalCents, deliveryFeeCents, deliveryFee: deliveryFeeCents / 100, deliveryFeeMode,
      adjustmentCents, adjustment: adjustmentCents / 100, totalPriceCents, totalPrice: totalPriceCents / 100,
      pricePending: false, quoteStatus: 'approved', quoteVersion: version + 1, quoteApprovedAt: time, quoteApprovedBy: actor, quoteHistory };
  }
  // 自动打印版：全部文件页数已由服务端识别时，直接生成正式报价，不经老板核价。
  // 与人工核价 approve 共用同一套公式与校验（范围越界同样拒绝），批准人固定为 'auto'；任一文件页数未知即拒绝。
  // 页数信任分两级：PDF/图片由内容实证（detectedPages 锚点，人工不可改）；
  // docx/pptx 取文件自带的页数元数据（老板发现不符仍可人工改价兜底）。
  function autoApprove(order, time) {
    if (!Array.isArray(order.files) || !order.files.length) throw new Error('订单没有文件，无法自动计价');
    const files = order.files.map(f => {
      if (!Number.isSafeInteger(f.pages) || f.pages < 1) throw new Error(`文件「${f.name || '未命名'}」无法自动识别页数，请转成 PDF 后重新上传`);
      return { id: f.id, pages: f.pages };
    });
    return approve(order, { reviewed: true, expectedQuoteVersion: order.quoteVersion === undefined ? 0 : order.quoteVersion, deliveryFeeMode: 'auto', adjustment: 0, files }, 'auto', time);
  }
  return { MAX_PAGES, MAX_COPIES, MAX_RANGE, MAX_MONEY_CENTS, configurePricing, getPricing, defaultPricing, integer, moneyCents, calculateFilePriceCents, calculateFilePrice, parsePrintRange, estimateFile, summarizeFile, layoutSheets, isApproved, canPay, canPrice, approve, autoApprove };
});
