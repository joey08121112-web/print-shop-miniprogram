// 方案四（可视化缩略图画廊 + 双向联动选页抽屉）端到端测试：
// 1) utils/page-picker.js 纯逻辑
// 2) office-converter + pdftoppm + parsePdfPreview(getPageThumbnails) 真实渲染与权限/指纹隔离
// 3) pages/print-preview 与 pages/home 双向同步、加文件回流与优雅降级
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PDFDocument, PageSizes, rgb } = require('pdf-lib');
const PagePicker = require('../../utils/page-picker');
const { createServer } = require('../../office-converter/server.cjs');
const pdfHarness = require('../print-pdf/harness.cjs');
const { load, event } = require('../parallel-b/harness.cjs');

const root = path.resolve(__dirname, '../..');
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

async function makePdf(pages, landscape = false) {
  const doc = await PDFDocument.create();
  const size = landscape ? [PageSizes.A4[1], PageSizes.A4[0]] : PageSizes.A4;
  for (let i = 0; i < pages; i++) doc.addPage(size);
  return Buffer.from(await doc.save());
}

async function uploadAndPrepare(name, bytes) {
  const ledger = pdfHarness.handler('fileLedger');
  const r = await ledger.main({ action: 'reserve', fileName: name, fileSize: bytes.length });
  assert.equal(r.code, 0, r.message);
  const fileID = 'cloud://synthetic-env.bucket/' + r.cloudPath;
  pdfHarness.state.files.set(fileID, bytes);
  const c = await ledger.main({ action: 'confirm', uploadId: r.uploadId, fileID });
  assert.equal(c.code, 0, c.message);
  const prep = await pdfHarness.handler('parsePdfPreview').main({ uploadId: r.uploadId });
  assert.equal(prep.code, 0, prep.message);
  return { uploadId: r.uploadId, fileID, prep };
}

test('page-picker 压缩/展开与三段模式反推准确', () => {
  assert.equal(PagePicker.compressPages([5, 2, 3, 4, 2]), '2-5');
  assert.equal(PagePicker.compressPages([1, 3, 5, 6]), '1,3,5-6');
  assert.deepEqual(PagePicker.inferRangeState([1, 2, 3, 4, 5, 6], 6).rangeMode, 'all');
  const cont = PagePicker.inferRangeState([2, 3, 4, 5], 6);
  assert.equal(cont.rangeMode, 'continuous');
  assert.equal(cont.rangeFrom, '2');
  assert.equal(cont.rangeTo, '5');
  assert.equal(cont.printRange, '2-5');
  const cust = PagePicker.inferRangeState([2, 3, 5], 6);
  assert.equal(cust.rangeMode, 'custom');
  assert.equal(cust.customRange, '2-3,5');
  assert.equal(PagePicker.applyContinuousRange('5', '2', 6).ok, false);
  assert.deepEqual(PagePicker.applyContinuousRange('2', '4', 6).pages, [2, 3, 4]);
  assert.deepEqual(PagePicker.applyCustomRange('1, 3-4, 3', 6).pages, [1, 3, 4]);
});

test('真实 pdftoppm 渲染竖版/横版 PDF 缩略图并严格校验归属与 SHA-256', async () => {
  pdfHarness.reset();
  const portrait = await uploadAndPrepare('report.pdf', await makePdf(4, false));
  const res = await pdfHarness.handler('parsePdfPreview').main({
    action: 'getPageThumbnails',
    uploadId: portrait.uploadId,
    printPdfSha256: portrait.prep.printPdfSha256,
    startPage: 1,
    endPage: 4,
    width: 280
  });
  assert.equal(res.code, 0, res.message);
  assert.equal(res.totalPages, 4);
  assert.equal(res.pages.length, 4);
  assert.equal(res.pages[0].page, 1);
  assert.equal(res.pages[0].landscape, false);
  assert(res.pages[0].dataUrl.startsWith('data:image/jpeg;base64,'));
  const rawJpeg = Buffer.from(res.pages[0].dataUrl.split(',')[1], 'base64');
  assert.equal(rawJpeg.subarray(0, 3).toString('hex'), 'ffd8ff');

  const landscape = await uploadAndPrepare('slides.pdf', await makePdf(2, true));
  const resL = await pdfHarness.handler('parsePdfPreview').main({
    action: 'getPageThumbnails',
    uploadId: landscape.uploadId,
    printPdfSha256: landscape.prep.printPdfSha256,
    startPage: 1,
    endPage: 2
  });
  assert.equal(resL.code, 0, resL.message);
  assert.equal(resL.pages.length, 2);
  assert.equal(resL.pages[0].landscape, true);

  // 指纹不匹配必须拒绝
  const wrongHash = await pdfHarness.handler('parsePdfPreview').main({
    action: 'getPageThumbnails',
    uploadId: portrait.uploadId,
    printPdfSha256: '0'.repeat(64)
  });
  assert.notEqual(wrongHash.code, 0);

  // 跨用户访问必须拒绝
  pdfHarness.state.openid = 'stranger';
  const other = await pdfHarness.handler('parsePdfPreview').main({
    action: 'getPageThumbnails',
    uploadId: portrait.uploadId,
    printPdfSha256: portrait.prep.printPdfSha256
  });
  assert.notEqual(other.code, 0);
});

test('缩略图服务未配置或不可用时返回 fallback 降级标记，不阻断页面', async () => {
  pdfHarness.reset();
  const u = await uploadAndPrepare('doc.pdf', await makePdf(2, false));
  const prevUrl = process.env.OFFICE_CONVERTER_URL;
  delete process.env.OFFICE_CONVERTER_URL;
  try {
    const res = await pdfHarness.handler('parsePdfPreview').main({
      action: 'getPageThumbnails',
      uploadId: u.uploadId,
      printPdfSha256: u.prep.printPdfSha256
    });
    assert.notEqual(res.code, 0);
    assert.equal(res.fallback, true);
  } finally {
    process.env.OFFICE_CONVERTER_URL = prevUrl;
  }
});

test('print-preview 画廊点页与抽屉双向同步，并准确回写到 home 清单与加文件触发', async () => {
  let navBack = 0;
  const hash = 'b'.repeat(64);
  const sampleFile = {
    id: 'f1', name: '实验报告.docx', pages: 6, copies: 1, color: false, doubleSided: true,
    printRange: '', uploadId: 'up1', printPdfSha256: hash, detectStatus: 'ready',
    pageCountSource: 'content', pageCountVerified: true
  };
  const { instance: preview, app } = load('pages/print-preview/print-preview.js', {
    navigateBack() { navBack++; },
    showToast() {},
    cloud: {
      callFunction: async q => {
        assert.equal(q.data.action, 'getPageThumbnails');
        return {
          result: {
            code: 0, totalPages: 6, startPage: 1, endPage: 6, printPdfSha256: hash,
            pages: Array.from({ length: 6 }, (_, i) => ({ page: i + 1, width: 320, height: 452, landscape: false, dataUrl: 'data:image/jpeg;base64,/9j/4AAQ' }))
          }
        };
      }
    }
  });
  app.globalData.printPreviewFile = { ...sampleFile };
  app.globalData.printPreviewFiles = [{ ...sampleFile }];
  preview.onLoad();
  await preview._fetchThumbnailsForRange(1, 6);
  assert.equal(preview.data.pageCards.length, 6);
  assert.equal(preview.data.pageCards[0].thumbUrl, 'data:image/jpeg;base64,/9j/4AAQ');
  assert.equal(preview.data.priceStr, '0.90'); // 6页黑白双面 = 3张 * 0.30

  // 画廊取消第 1 页和第 6 页 → 抽屉自动切到连续页 2-5
  preview.togglePage(event({ num: 1 }));
  preview.togglePage(event({ num: 6 }));
  assert.equal(preview.data.rangeMode, 'continuous');
  assert.equal(preview.data.rangeFrom, '2');
  assert.equal(preview.data.rangeTo, '5');
  assert.equal(preview.data.priceStr, '0.60'); // 4页黑白双面 = 2张 * 0.30

  // 画廊再取消第 4 页 → 抽屉自动切到指定页 2-3,5
  preview.togglePage(event({ num: 4 }));
  assert.equal(preview.data.rangeMode, 'custom');
  assert.equal(preview.data.customRange, '2-3,5');
  assert.equal(preview.data.priceStr, '0.60'); // 3页黑白双面 = 2张 * 0.30

  // 抽屉切回连续页输入 1-4、改全部彩色、份数 2 → 画廊缩略图与价格实时同步
  preview.setRangeMode(event({ mode: 'continuous' }));
  preview.inputRangeFrom({ detail: { value: '1' } });
  preview.inputRangeTo({ detail: { value: '4' } });
  preview.setColorMode(event({ mode: 'color' }));
  preview.stepCopies(event({ delta: 1 }));
  assert.deepEqual(preview.data.selectedPages, [1, 2, 3, 4]);
  assert.equal(preview.data.pageCards[0].isColor, true);
  assert.equal(preview.data.pageCards[4].selected, false);
  assert.equal(preview.data.priceStr, '1.60'); // 4页彩双面(0.80) * 2份

  // 单按钮「全不选 / 全选」切换：全不选时禁止把 printRange:''(全部页) 误回写到首页
  preview.toggleSelectAllPages();
  assert.equal(preview.data.selectedCount, 6); // 当前为 1-4，点一次应全选
  assert.equal(preview.data.isAllSelected, true);
  preview.toggleSelectAllPages(); // 全选态再点一次应全不选
  assert.equal(preview.data.selectedCount, 0);
  assert.equal(preview.data.canConfirm, false);
  // 0 页状态下再切回 1-4 页，验证最后一次有效修改才回写
  preview.toggleSelectAllPages();
  assert.equal(preview.data.selectedCount, 6);
  preview.setRangeMode(event({ mode: 'continuous' }));
  preview.inputRangeFrom({ detail: { value: '1' } });
  preview.inputRangeTo({ detail: { value: '4' } });

  // 点击「＋ 加文件」回流到 home
  preview.addMoreFiles();
  assert.equal(navBack, 1);
  assert.equal(app.globalData.pendingAddFile, true);
  assert.equal(app.globalData.printPreviewChanges.f1.printRange, '1-4');
  assert.equal(app.globalData.printPreviewChanges.f1.color, true);
  assert.equal(app.globalData.printPreviewChanges.f1.copies, 2);

  // home.onShow 合并变更并触发选文件
  let chose = 0;
  const storage = {};
  const homeLoaded = load('pages/home/home.js', {
    getStorageSync: k => storage[k] || null,
    setStorageSync: (k, v) => { storage[k] = structuredClone(v); },
    chooseMessageFile() { chose++; },
    showToast() {},
    cloud: { callFunction: async () => ({ result: { code: 0, open: true } }) }
  });
  homeLoaded.app.globalData.printPreviewChanges = app.globalData.printPreviewChanges;
  homeLoaded.app.globalData.pendingAddFile = true;
  homeLoaded.instance.setData({ files: [homeLoaded.instance.recomputeFile(sampleFile)] });
  homeLoaded.instance.saveDraft();
  homeLoaded.instance.onShow();
  assert.equal(chose, 1);
  assert.equal(homeLoaded.instance.data.files[0].printRange, '1-4');
  assert.equal(homeLoaded.instance.data.files[0].color, true);
  assert.equal(homeLoaded.instance.data.files[0].copies, 2);
  assert.equal(homeLoaded.instance.data.totalPriceStr, '1.60');
});

test('print-preview 静态样式与按钮作用域审计（零硬编码色、零非转圈动效、按钮防 184px 溢出）', () => {
  const wxml = fs.readFileSync(path.join(root, 'pages/print-preview/print-preview.wxml'), 'utf8');
  const wxss = fs.readFileSync(path.join(root, 'pages/print-preview/print-preview.wxss'), 'utf8');
  assert.deepEqual(wxss.match(/#[0-9a-fA-F]{3,8}\b/g), null, 'print-preview.wxss 不得含硬编码十六进制色');
  assert(!wxss.includes('transition'), 'print-preview.wxss 不得含 transition');
  for (const m of wxml.matchAll(/<button\b[^>]*class="([^"]+)"/g)) {
    const cls = m[1].split(/\s+/)[0];
    assert(wxss.includes(`.milo .${cls}`), `按钮类 .${cls} 须使用 .milo .${cls} 作用域覆盖微信默认宽度`);
  }
  assert(wxml.includes('bindtap="toggleSelectAllPages"'), '预览页右上角应合并为单个全选/全不选切换按钮');
  assert(!wxml.includes('bindtap="invertPages"'), '预览页不应保留重复的反选按钮');
  const homeWxml = fs.readFileSync(path.join(root, 'pages/home/home.wxml'), 'utf8');
  assert(!homeWxml.includes('class="h-preview"'), '首页文件卡片应合并修改与预览与选页，不保留重复的 h-preview 按钮');
  assert(homeWxml.includes('class="h-spec" bindtap="previewFile"'), '首页文件卡片规格条应直接打开预览与选页');
});

test('SHA-256 缓存命中跳过 COS 重复下载与跨区重传，多批翻页零重传', async () => {
  pdfHarness.reset();
  // 超 50 页文件在上传阶段跳过彩页扫描，转换服务缓存未预热，可真实验证首批缓存未命中→回源下载 1 次→二批命中零下载
  const doc = await uploadAndPrepare('multi-long.pdf', await makePdf(52, false));
  let downloads = 0;
  pdfHarness.state.downloadHook = () => { downloads++; };
  try {
    // 首批 1-4：缓存未命中，从 COS 下载 1 次并自动写入转换服务缓存
    const b1 = await pdfHarness.handler('parsePdfPreview').main({
      action: 'getPageThumbnails',
      uploadId: doc.uploadId,
      printPdfSha256: doc.prep.printPdfSha256,
      startPage: 1,
      endPage: 4,
      width: 260
    });
    assert.equal(b1.code, 0, b1.message);
    assert.equal(b1.pages.length, 4);
    assert.equal(downloads, 1);

    // 二批 5-8：直接命中转换服务 SHA-256 缓存，COS 下载次数保持 1（零重下、零重传）
    const b2 = await pdfHarness.handler('parsePdfPreview').main({
      action: 'getPageThumbnails',
      uploadId: doc.uploadId,
      printPdfSha256: doc.prep.printPdfSha256,
      startPage: 5,
      endPage: 8,
      width: 260
    });
    assert.equal(b2.code, 0, b2.message);
    assert.equal(b2.pages.length, 4);
    assert.equal(b2.pages[0].page, 5);
    assert.equal(downloads, 1, '第二批缩略图应命中 SHA-256 缓存，不再重复下载 PDF');
  } finally {
    pdfHarness.state.downloadHook = null;
  }
});

test('print-preview 真机环境将缩略图落本地文件避免 setData 超限，且失败可重试与降级回退', async () => {
  const hash = 'c'.repeat(64);
  const written = new Map();
  let calls = 0;
  let shouldFail = true;
  const sampleFile = {
    id: 'f2', name: '多页讲义.pdf', pages: 8, copies: 1, color: false, doubleSided: true,
    printRange: '', uploadId: 'up2', printPdfSha256: hash, detectStatus: 'ready',
    pageCountSource: 'content', pageCountVerified: true
  };
  const { instance: preview, app } = load('pages/print-preview/print-preview.js', {
    env: { USER_DATA_PATH: 'wxfile://usr' },
    getFileSystemManager: () => ({
      writeFile({ filePath, data, encoding, success }) {
        assert.equal(encoding, 'base64');
        written.set(filePath, data);
        success();
      }
    }),
    cloud: {
      callFunction: async q => {
        calls++;
        if (shouldFail) return { result: { code: -1, fallback: true, message: '缩略图服务暂不可用' } };
        const { startPage, endPage } = q.data;
        const pages = [];
        for (let p = startPage; p <= endPage; p++) {
          pages.push({ page: p, width: 260, height: 368, landscape: false, dataUrl: 'data:image/jpeg;base64,/9j/4AAQ' });
        }
        return { result: { code: 0, totalPages: 8, startPage, endPage, printPdfSha256: hash, pages } };
      }
    }
  });
  app.globalData.printPreviewFile = { ...sampleFile };
  app.globalData.printPreviewFiles = [{ ...sampleFile }];
  preview.onLoad();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(preview.data.thumbsFallback, true);
  assert.match(preview.data.thumbsHint, /暂不可用/);

  // 点击重试后，首屏 1-6 与后续 7-8 依次落本地文件
  shouldFail = false;
  preview.retryThumbnails();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(preview.data.thumbsFallback, false);
  assert(preview.data.pageCards[0].thumbUrl.startsWith('wxfile://usr/milo_t_'));
  assert(preview.data.pageCards[7].thumbUrl.startsWith('wxfile://usr/milo_t_'));
  assert.equal(written.size, 8);
  assert(calls >= 3, '应分批请求首屏 1-6 再自动补齐 7-8');

  // 若本地临时文件被系统清理导致 binderror，自动回退到 dataUrl
  preview.onThumbError(event({ num: 1 }));
  assert.equal(preview.data.pageCards[0].thumbUrl, 'data:image/jpeg;base64,/9j/4AAQ');
});

test('WPS 反斜杠路径 OOXML(.docx) 原地规范化后可正常转出 PDF', async () => {
  const { normalizeOoxmlZip, convert } = require('../../office-converter/convert.cjs');
  const orig = fs.readFileSync(path.join(root, 'test/print-pdf/fixtures/course.docx'));
  // 把 ZIP 头中的 word/document.xml 等斜杠伪造成 Windows/WPS 反斜杠 word\document.xml
  const mutated = Buffer.from(orig);
  const needle = Buffer.from('word/');
  let replaced = 0;
  for (let i = 0; i <= mutated.length - needle.length; i++) {
    if (mutated.subarray(i, i + needle.length).equals(needle)) {
      mutated[i + 4] = 0x5c; // '/' -> '\'
      replaced++;
    }
  }
  assert(replaced >= 2, '测试固件应包含多处 word/ 路径');
  const normalized = normalizeOoxmlZip(mutated);
  assert(normalized.includes(Buffer.from('word/')), '规范化后应恢复为正斜杠');
  assert(!normalized.includes(Buffer.from('word\\')), '规范化后不应残留反斜杠');
  const pdfBuf = await convert(mutated, 'docx');
  assert.equal(pdfBuf.subarray(0, 5).toString('utf8'), '%PDF-');
});

test('includeThumbs=true 随上传识别并行返回首屏缩略图，进入预览页即刻出图零二次等待', async () => {
  pdfHarness.reset();
  const ledger = pdfHarness.handler('fileLedger');
  const rawPdf = await makePdf(8, false);
  const r = await ledger.main({ action: 'reserve', fileName: 'instant.pdf', fileSize: rawPdf.length });
  assert.equal(r.code, 0, r.message);
  const fileID = 'cloud://synthetic-env.bucket/' + r.cloudPath;
  pdfHarness.state.files.set(fileID, rawPdf);
  assert.equal((await ledger.main({ action: 'confirm', uploadId: r.uploadId, fileID })).code, 0);

  const prep = await pdfHarness.handler('parsePdfPreview').main({ uploadId: r.uploadId, includeThumbs: true });
  assert.equal(prep.code, 0, prep.message);
  assert.equal(prep.pages, 8);
  assert(Array.isArray(prep.initialThumbs), '应随 prepare 并行返回 initialThumbs');
  assert.equal(prep.initialThumbs.length, 6, '首屏应预附前 6 页');
  assert(prep.initialThumbs[0].dataUrl.startsWith('data:image/jpeg;base64,'));

  // 模拟 home 收到 initialThumbs 写入全局缓存后直接打开 print-preview：1..6 页零请求直接显示，只补拉 7..8
  const requestedRanges = [];
  const sampleFile = {
    id: 'f3', name: 'instant.pdf', pages: 8, copies: 1, color: false, doubleSided: true,
    printRange: '', uploadId: r.uploadId, printPdfSha256: prep.printPdfSha256, detectStatus: 'ready',
    pageCountSource: 'content', pageCountVerified: true
  };
  const { instance: preview, app } = load('pages/print-preview/print-preview.js', {
    cloud: {
      callFunction: async q => {
        requestedRanges.push([q.data.startPage, q.data.endPage]);
        return {
          result: {
            code: 0, totalPages: 8, startPage: q.data.startPage, endPage: q.data.endPage,
            printPdfSha256: prep.printPdfSha256,
            pages: Array.from({ length: q.data.endPage - q.data.startPage + 1 }, (_, i) => ({
              page: q.data.startPage + i, width: 260, height: 368, landscape: false, dataUrl: 'data:image/jpeg;base64,/9j/4AAQ'
            }))
          }
        };
      }
    }
  });
  app.globalData._pdfThumbCache = {
    [`${r.uploadId}:${prep.printPdfSha256}`]: Object.fromEntries(prep.initialThumbs.map(x => [x.page, x]))
  };
  app.globalData.printPreviewFile = { ...sampleFile };
  app.globalData.printPreviewFiles = [{ ...sampleFile }];
  preview.onLoad();
  // 同步第一帧（无需 await 网络）就已有 P1..P6 缩略图！
  assert(preview.data.pageCards[0].thumbUrl.startsWith('data:image/jpeg;base64,'));
  assert(preview.data.pageCards[5].thumbUrl.startsWith('data:image/jpeg;base64,'));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(requestedRanges, [[7, 8]], '1-6 页已命中首屏预载，只应后台补拉 7-8 页');
});

test('微信云开发模式下启用部分彩色：单页切换彩页/黑白、取消最后一页彩页回到黑白与回写首页计价', async () => {
  let navBack = 0;
  const hash = 'd'.repeat(64);
  const sampleFile = {
    id: 'f_pc', name: '含照片作业.pdf', pages: 5, copies: 1, color: false, partialColor: false, colorPages: '',
    doubleSided: true, printRange: '', uploadId: 'up_pc', printPdfSha256: hash, detectStatus: 'ready',
    pageCountSource: 'content', pageCountVerified: true
  };
  const { instance: preview, app } = load('pages/print-preview/print-preview.js', {
    navigateBack() { navBack++; },
    showToast() {}
  });
  // 默认微信云开发模式（非 aliyun）也必须开放部分彩色
  app.globalData.backend = 'cloud';
  app.globalData.printPreviewFile = { ...sampleFile };
  app.globalData.printPreviewFiles = [{ ...sampleFile }];
  preview.onLoad();
  assert.equal(preview.data.partialColorSupported, true);

  // 切到部分彩色：默认选中第 1 页彩色（第1张一彩一黑0.35 + 第2张黑白0.30 + 尾页黑白0.30 = 0.95）
  preview.setColorMode(event({ mode: 'partial' }));
  assert.equal(preview.data.colorMode, 'partial');
  assert.deepEqual(Array.from(preview.data.colorPages), [1]);
  assert.equal(preview.data.priceStr, '0.95');

  // 取消第 1 页彩页：卡片圆片常驻后点两下等于撤销——最后一页彩页取消就回到「黑白」，不停在报错态
  preview.togglePageColor(event({ num: 1 }));
  assert.equal(preview.data.colorMode, 'black');
  assert.equal(preview.data.canConfirm, true);
  assert.equal(preview.data.colorError, '');
  assert.equal(preview.data.priceStr, '0.90');
  // 再点第 2 页：回到部分彩色，价格仍为 0.95，页卡状态同步
  preview.togglePageColor(event({ num: 2 }));
  assert.equal(preview.data.colorError, '');
  assert.equal(preview.data.canConfirm, true);
  assert.deepEqual(Array.from(preview.data.colorPages), [2]);
  assert.equal(preview.data.pageCards[0].isColor, false);
  assert.equal(preview.data.pageCards[1].isColor, true);
  assert.equal(preview.data.priceStr, '0.95');

  preview.confirmBack();
  assert.equal(navBack, 1);
  assert.deepEqual({ ...app.globalData.printPreviewChanges.f_pc }, {
    printRange: '',
    color: false,
    partialColor: true,
    colorPages: '2',
    partialSingle: false,
    singleSidedPages: '',
    doubleSided: true,
    copies: 1
  });

  // 回写到 home（云开发模式），校验 partialColorSupported 与部分彩色计价同步
  const storage = {};
  const homeLoaded = load('pages/home/home.js', {
    getStorageSync: k => storage[k] || null,
    setStorageSync: (k, v) => { storage[k] = structuredClone(v); },
    showToast() {},
    cloud: { callFunction: async () => ({ result: { code: 0, open: true } }) }
  });
  homeLoaded.app.globalData.backend = 'cloud';
  homeLoaded.app.globalData.printPreviewChanges = app.globalData.printPreviewChanges;
  homeLoaded.instance.setData({ files: [homeLoaded.instance.recomputeFile(sampleFile)] });
  homeLoaded.instance.saveDraft();
  homeLoaded.instance.onShow();
  assert.equal(homeLoaded.instance.data.partialColorSupported, true);
  assert.equal(homeLoaded.instance.data.files[0].colorPages, '2');
  assert.equal(homeLoaded.instance.data.files[0].colorLabel, '彩色第 2 页');
  assert.equal(homeLoaded.instance.data.totalPriceStr, '0.95');
});

test('部分彩色取消选印页同步清理输入框，且范围内外彩色页码报错清晰', () => {
  const hash = 'd'.repeat(64);
  const sampleFile = {
    id: 'f_sync', name: '彩色范围.pdf', pages: 5, copies: 1, color: false, doubleSided: true,
    printRange: '', uploadId: 'up_sync', printPdfSha256: hash, detectStatus: 'ready',
    pageCountSource: 'content', pageCountVerified: true
  };
  const { instance: preview, app } = load('pages/print-preview/print-preview.js', {
    navigateBack() {},
    showToast() {},
    cloud: { callFunction: async () => ({ result: { code: 0, totalPages: 5, pages: [] } }) }
  });
  app.globalData.printPreviewFile = { ...sampleFile };
  app.globalData.printPreviewFiles = [{ ...sampleFile }];
  preview.onLoad();

  // 选第 1、3 页彩印 → 取消打印第 1 页 → 抽屉输入框同步为 '3'
  preview.togglePageColor(event({ num: 1 }));
  preview.togglePageColor(event({ num: 3 }));
  assert.equal(preview.data.colorPagesInput, '1,3');
  preview.togglePage(event({ num: 1 }));
  assert.deepEqual(Array.from(preview.data.colorPages), [3]);
  assert.equal(preview.data.colorPagesInput, '3');
  assert.equal(preview.data.colorLabel, '部分彩(第3页)');

  // 再取消第 3 页彩页：没有彩页了就回到「黑白」，不残留已取消的 '1'，也不卡住确认
  preview.togglePageColor(event({ num: 3 }));
  assert.deepEqual(Array.from(preview.data.colorPages), []);
  assert.equal(preview.data.colorPagesInput, '');
  assert.equal(preview.data.colorMode, 'black');
  assert.equal(preview.data.canConfirm, true);
  assert.equal(preview.data.colorError, '');

  // 抽屉里明确选了「部分彩色」却一页彩页都没有（例如取消打印了唯一的彩页）→ 仍然拦截确认
  preview.setColorMode(event({ mode: 'partial' }));
  assert.deepEqual(Array.from(preview.data.colorPages), [2]);
  preview.togglePage(event({ num: 2 }));
  assert.equal(preview.data.canConfirm, false);
  assert.equal(preview.data.colorError, '请点选或填写彩色页码，或改回黑白');
  preview.togglePageColor(event({ num: 2 }));
  assert.equal(preview.data.colorError, '');
  assert.deepEqual(Array.from(preview.data.colorPages), [2]);

  // 限制打印范围为 1-3，手填彩页 '5' → 明确提示不在当前选印页范围内，且切换单双面后提示不丢失
  preview.setRangeMode(event({ mode: 'continuous' }));
  preview.inputRangeFrom({ detail: { value: '1' } });
  preview.inputRangeTo({ detail: { value: '3' } });
  preview.inputColorPages({ detail: { value: '5' } });
  assert.equal(preview.data.colorPagesInput, '5');
  assert.equal(preview.data.canConfirm, false);
  assert.equal(preview.data.colorError, '所填彩色页码不在当前选印页范围内');

  preview.setSideMode(event({ mode: 'single' }));
  assert.equal(preview.data.canConfirm, false);
  assert.equal(preview.data.colorError, '所填彩色页码不在当前选印页范围内');

  // 改为范围内的第 2 页 → 报错自动清除并恢复可确认
  preview.inputColorPages({ detail: { value: '2' } });
  assert.equal(preview.data.colorError, '');
  assert.equal(preview.data.canConfirm, true);
});

test('部分单面：画廊点「单面/双面」即时重算、按纸张看核对排纸、抽屉校验与回写首页', async () => {
  let navBack = 0; let toast = '';
  const hash = 'e'.repeat(64);
  const sampleFile = {
    id: 'f_ps', name: '论文.pdf', pages: 6, copies: 1, color: false, doubleSided: true,
    printRange: '', uploadId: 'up_ps', printPdfSha256: hash, detectStatus: 'ready',
    pageCountSource: 'content', pageCountVerified: true
  };
  const { instance: preview, app } = load('pages/print-preview/print-preview.js', {
    navigateBack() { navBack++; },
    showToast(o) { toast = o.title; }
  });
  app.globalData.printPreviewFile = { ...sampleFile };
  app.globalData.printPreviewFiles = [{ ...sampleFile }];
  preview.onLoad();
  assert.equal(preview.data.sideMode, 'duplex');
  assert.equal(preview.data.sideLabelText, '双面');
  assert.equal(preview.data.sheetViewAvailable, true);
  assert.equal(preview.data.galleryView, 'page');
  assert.equal(preview.data.priceStr, '0.90'); // 6 页黑白双面 = 3 张

  // 抽屉切到「部分单面」：默认把第 1 页设为单面 → 1 | 2-3 | 4-5 | 6 共 4 张
  preview.setSideMode(event({ mode: 'partial' }));
  assert.equal(preview.data.sideMode, 'partial');
  assert.equal(preview.data.singleSidedPagesInput, '1');
  assert.equal(preview.data.sideLabelText, '第 1 页单面，其余双面');
  assert.equal(preview.data.pageCards[0].isSingle, true);
  assert.equal(preview.data.pageCards[1].isSingle, false);
  assert.equal(preview.data.priceStr, '1.20');
  assert.equal(preview.data.sheetsCount, 4);

  // 画廊卡片把第 6 页也切成单面 → 1 | 2-3 | 4-5 | 6；再点第 1 页改回双面 → 1-2 | 3-4 | 5 | 6
  preview.togglePageSide(event({ num: 6 }));
  assert.equal(preview.data.singleSidedPagesInput, '1,6');
  assert.equal(preview.data.priceStr, '1.20');
  preview.togglePageSide(event({ num: 1 }));
  assert.equal(preview.data.singleSidedPagesInput, '6');
  assert.equal(preview.data.sideLabelText, '第 6 页单面，其余双面');
  assert.equal(preview.data.pageCards[0].isSingle, false);
  assert.equal(preview.data.pageCards[5].isSingle, true);
  assert.equal(preview.data.priceStr, '1.20');
  assert.equal(preview.data.sheetsCount, 4);

  // 把第 6 页也点回双面：没有单面页了就回到「全部双面」（画廊顶部已无快捷预设，撤销全靠卡片）
  preview.togglePageSide(event({ num: 6 }));
  assert.equal(preview.data.sideMode, 'duplex');
  assert.equal(preview.data.singleSidedPagesInput, '');
  assert.equal(preview.data.sideLabelText, '双面');
  assert.equal(preview.data.priceStr, '0.90');
  assert.equal(preview.data.sheetsCount, 3);

  // 在卡片上直接点第 1、2 页「单面」→ 1 | 2 | 3-4 | 5-6；切到「按纸张看」逐张核对
  preview.togglePageSide(event({ num: 1 }));
  preview.togglePageSide(event({ num: 2 }));
  assert.equal(preview.data.sideMode, 'partial');
  assert.equal(preview.data.singleSidedPagesInput, '1-2');
  assert.equal(preview.data.priceStr, '1.20');
  preview.setGalleryView(event({ view: 'sheet' }));
  assert.equal(preview.data.galleryView, 'sheet');
  assert.equal(preview.data.sheetGroups.length, 4);
  assert.equal(preview.data.sheetGroups[0].single, true);
  assert.equal(preview.data.sheetGroups[0].note, '单面 · 背面留白');
  assert.equal(preview.data.sheetGroups[0].centsText, '¥0.30');
  assert.equal(preview.data.sheetGroups[0].front.num, 1);
  assert.equal(preview.data.sheetGroups[0].back, null);
  assert.equal(preview.data.sheetGroups[2].single, false);
  assert.equal(preview.data.sheetGroups[2].note, '双面 · 黑白');
  assert.equal(preview.data.sheetGroups[2].front.num, 3);
  assert.equal(preview.data.sheetGroups[2].back.num, 4);
  // 纸张视图里同样能点圆片：把第 3 页点成单面 → 1 | 2 | 3 | 4 | 5-6 共 5 张，视图不动
  preview.togglePageSide(event({ num: 3 }));
  assert.equal(preview.data.galleryView, 'sheet');
  assert.equal(preview.data.singleSidedPagesInput, '1-3');
  assert.equal(preview.data.sheetGroups.length, 5);
  assert.equal(preview.data.priceStr, '1.50');
  preview.setGalleryView(event({ view: 'page' }));
  assert.equal(preview.data.galleryView, 'page');

  // 抽屉手填：非法 / 越界写法报「单面页码」并拦截确认；留空不报错（等同全部双面）；合法写法即时重算
  preview.setSideMode(event({ mode: 'partial' }));
  preview.inputSingleSidedPages({ detail: { value: '3-2' } });
  assert.equal(preview.data.canConfirm, false);
  assert.match(preview.data.sideError, /单面页码/);
  preview.confirmBack();
  assert.equal(navBack, 0);
  assert.match(toast, /单面页码/);
  preview.inputSingleSidedPages({ detail: { value: '9' } });
  assert.match(preview.data.sideError, /单面页码/);
  preview.inputSingleSidedPages({ detail: { value: '' } });
  assert.equal(preview.data.sideError, '');
  assert.equal(preview.data.sideMode, 'partial');
  assert.equal(preview.data.sideLabelText, '双面');
  assert.equal(preview.data.canConfirm, true);
  preview.inputSingleSidedPages({ detail: { value: '2,4' } });
  assert.equal(preview.data.sideError, '');
  assert.equal(preview.data.sideLabelText, '第 2,4 页单面，其余双面');
  assert.equal(preview.data.priceStr, '1.50'); // 1 | 2 | 3 | 4 | 5 = 5 张（夹在中间的单面页把邻页隔落单）
  assert.equal(preview.data.sheetsCount, 5);

  // 全部单面：抽屉切到「单面」后不再有纸张视图，摘要写「单面」
  preview.setSideMode(event({ mode: 'single' }));
  assert.equal(preview.data.sheetViewAvailable, false);
  assert.equal(preview.data.galleryView, 'page');
  assert.equal(preview.data.sideLabelText, '单面');
  assert.equal(preview.data.priceStr, '1.80');
  preview.setSideMode(event({ mode: 'partial' }));
  preview.inputSingleSidedPages({ detail: { value: '1-6' } });
  assert.equal(preview.data.sideLabelText, '全部单面');
  assert.equal(preview.data.priceStr, '1.80');
  preview.inputSingleSidedPages({ detail: { value: '2,4' } });
  preview.confirmBack();
  assert.equal(navBack, 1);
  assert.deepEqual({ ...app.globalData.printPreviewChanges.f_ps }, {
    printRange: '',
    color: false,
    partialColor: false,
    colorPages: '',
    partialSingle: true,
    singleSidedPages: '2,4',
    doubleSided: true,
    copies: 1
  });

  // 回写首页：规格条显示「第 2,4 页单面，其余双面」，合计按 5 张计
  const storage = {};
  const homeLoaded = load('pages/home/home.js', {
    getStorageSync: k => storage[k] || null,
    setStorageSync: (k, v) => { storage[k] = structuredClone(v); },
    showToast() {},
    cloud: { callFunction: async () => ({ result: { code: 0, open: true } }) }
  });
  homeLoaded.app.globalData.printPreviewChanges = app.globalData.printPreviewChanges;
  homeLoaded.instance.setData({ files: [homeLoaded.instance.recomputeFile(sampleFile)] });
  homeLoaded.instance.saveDraft();
  homeLoaded.instance.onShow();
  const hf = homeLoaded.instance.data.files[0];
  assert.equal(hf.sideMode, 'partial');
  assert.equal(hf.sideLabel, '第 2,4 页单面，其余双面');
  assert.equal(hf.doubleSided, true);
  assert.equal(hf.singleSidedPages, '2,4');
  assert.equal(homeLoaded.instance.data.totalSheets, 5);
  assert.equal(homeLoaded.instance.data.totalPriceStr, '1.50');
});

test('部分单面：页数不同时的视图开关与卡片直点、取消选印页同步清理单面页码，范围外页码报错清晰', () => {
  const hash = 'f'.repeat(64);
  const make = (id, pages) => {
    const sampleFile = {
      id, name: '讲义.pdf', pages, copies: 1, color: false, doubleSided: true, printRange: '',
      uploadId: 'up_' + id, printPdfSha256: hash, detectStatus: 'ready', pageCountSource: 'content', pageCountVerified: true
    };
    const { instance: preview, app } = load('pages/print-preview/print-preview.js', {
      navigateBack() {}, showToast() {},
      cloud: { callFunction: async () => ({ result: { code: 0, totalPages: pages, pages: [] } }) }
    });
    app.globalData.printPreviewFile = { ...sampleFile };
    app.globalData.printPreviewFiles = [{ ...sampleFile }];
    preview.onLoad();
    return preview;
  };
  // 1 页：没有「按纸张看」，但卡片上的「单面 / 双面」照样能点（再点一下回到双面）
  const one = make('f1', 1);
  assert.equal(one.data.sheetViewAvailable, false);
  one.togglePageSide(event({ num: 1 }));
  assert.equal(one.data.sideMode, 'partial');
  assert.equal(one.data.sideLabelText, '全部单面');
  assert.equal(one.data.priceStr, '0.30');
  one.togglePageSide(event({ num: 1 }));
  assert.equal(one.data.sideMode, 'duplex');
  assert.equal(one.data.priceStr, '0.30');
  // 2 页：直接点第 1 页「单面」→ 第 1 页独占一张 + 第 2 页落单，共 2 张
  const two = make('f2', 2);
  assert.equal(two.data.sheetViewAvailable, true);
  two.togglePageSide(event({ num: 1 }));
  assert.equal(two.data.sideLabelText, '第 1 页单面，其余双面');
  assert.equal(two.data.priceStr, '0.60');
  two.togglePageSide(event({ num: 1 }));
  assert.equal(two.data.sideMode, 'duplex');
  assert.equal(two.data.priceStr, '0.30');

  const five = make('f5', 5);
  five.setSideMode(event({ mode: 'partial' }));
  five.togglePageSide(event({ num: 3 }));
  assert.equal(five.data.singleSidedPagesInput, '1,3');
  // 取消打印第 1 页 → 单面页码同步为 '3'，不再残留已取消的页
  five.togglePage(event({ num: 1 }));
  assert.deepEqual(Array.from(five.data.singleSidedPages), [3]);
  assert.equal(five.data.singleSidedPagesInput, '3');
  assert.equal(five.data.sideLabelText, '第 3 页单面，其余双面');
  // 选印 2-3，手填单面页码 '5' → 明确提示不在当前选印页范围内
  five.setRangeMode(event({ mode: 'continuous' }));
  five.inputRangeFrom({ detail: { value: '2' } });
  five.inputRangeTo({ detail: { value: '3' } });
  five.inputSingleSidedPages({ detail: { value: '5' } });
  assert.equal(five.data.singleSidedPagesInput, '5');
  assert.equal(five.data.canConfirm, false);
  assert.equal(five.data.sideError, '所填单面页码不在当前选印页范围内');
  // 选印页全部设为单面 → 「全部单面」；改回范围内页码 → 报错清除
  five.inputSingleSidedPages({ detail: { value: '2-3' } });
  assert.equal(five.data.sideError, '');
  assert.equal(five.data.sideLabelText, '全部单面');
  assert.equal(five.data.priceStr, '0.60');
});

test('卡片「彩 / 黑」「单面 / 双面」常驻：进画廊直接点，不用先开部分彩色 / 部分单面', () => {
  const hash = 'a'.repeat(64);
  const sampleFile = {
    id: 'f_direct', name: '直点.pdf', pages: 6, copies: 1, color: false, doubleSided: true, printRange: '',
    uploadId: 'up_direct', printPdfSha256: hash, detectStatus: 'ready', pageCountSource: 'content', pageCountVerified: true
  };
  let navBack = 0;
  const { instance: preview, app } = load('pages/print-preview/print-preview.js', {
    navigateBack() { navBack++; },
    showToast() {},
    cloud: { callFunction: async () => ({ result: { code: 0, totalPages: 6, pages: [] } }) }
  });
  app.globalData.printPreviewFile = { ...sampleFile };
  app.globalData.printPreviewFiles = [{ ...sampleFile }];
  preview.onLoad();

  // 刚进画廊是「黑白 + 全部双面」：每张已勾选的卡片都带两颗圆片（都没点亮）
  assert.equal(preview.data.colorMode, 'black');
  assert.equal(preview.data.sideMode, 'duplex');
  assert.equal(preview.data.pageCards.length, 6);
  assert.equal(preview.data.pageCards.every(c => c.selected && !c.isColor && !c.isSingle), true);
  assert.equal(preview.data.priceStr, '0.90');

  // 直接点第 3 页「彩」→ 自动进入部分彩色并重算；再点一次撤销 → 回到黑白，不卡报错
  preview.togglePageColor(event({ num: 3 }));
  assert.equal(preview.data.colorMode, 'partial');
  assert.equal(preview.data.colorPagesInput, '3');
  assert.equal(preview.data.colorLabel, '部分彩(第3页)');
  assert.equal(preview.data.pageCards[2].isColor, true);
  assert.equal(preview.data.priceStr, '0.95'); // 第 2 张一彩一黑 0.35 + 两张黑白 0.60
  preview.togglePageColor(event({ num: 3 }));
  assert.equal(preview.data.colorMode, 'black');
  assert.equal(preview.data.colorError, '');
  assert.equal(preview.data.canConfirm, true);
  assert.equal(preview.data.priceStr, '0.90');

  // 直接点第 1 页「单面」→ 自动进入部分单面并重算；再点一次撤销 → 回到全部双面
  preview.togglePageSide(event({ num: 1 }));
  assert.equal(preview.data.sideMode, 'partial');
  assert.equal(preview.data.singleSidedPagesInput, '1');
  assert.equal(preview.data.pageCards[0].isSingle, true);
  assert.equal(preview.data.priceStr, '1.20'); // 1 | 2-3 | 4-5 | 6
  preview.togglePageSide(event({ num: 1 }));
  assert.equal(preview.data.sideMode, 'duplex');
  assert.equal(preview.data.singleSidedPagesInput, '');
  assert.equal(preview.data.priceStr, '0.90');

  // 全部彩色时点第 6 页「彩」→ 只有第 6 页转黑白，其余仍是彩页
  preview.setColorMode(event({ mode: 'color' }));
  assert.equal(preview.data.priceStr, '1.20'); // 3 张彩双面
  preview.togglePageColor(event({ num: 6 }));
  assert.equal(preview.data.colorMode, 'partial');
  assert.equal(preview.data.colorPagesInput, '1-5');
  assert.equal(preview.data.pageCards[4].isColor, true);
  assert.equal(preview.data.pageCards[5].isColor, false);
  assert.equal(preview.data.priceStr, '1.15'); // 2 张彩双面 0.80 + 第 3 张一彩一黑 0.35

  // 全部单面时点第 6 页「单面」→ 只有第 6 页转双面，其余仍是单面
  preview.setColorMode(event({ mode: 'black' }));
  preview.setSideMode(event({ mode: 'single' }));
  assert.equal(preview.data.priceStr, '1.80');
  preview.togglePageSide(event({ num: 6 }));
  assert.equal(preview.data.sideMode, 'partial');
  assert.equal(preview.data.singleSidedPagesInput, '1-5');
  assert.equal(preview.data.pageCards[4].isSingle, true);
  assert.equal(preview.data.pageCards[5].isSingle, false);
  assert.equal(preview.data.priceStr, '1.80'); // 5 页单面 + 尾页落单，仍是 6 张

  // 取消打印的页面不显示圆片；单面页里同步去掉这一页，勾回来后圆片恢复
  preview.togglePage(event({ num: 2 }));
  assert.equal(preview.data.pageCards[1].selected, false);
  assert.equal(preview.data.singleSidedPagesInput, '1,3-5');
  preview.togglePage(event({ num: 2 }));
  assert.equal(preview.data.pageCards[1].selected, true);
  preview.togglePageSide(event({ num: 2 }));
  assert.equal(preview.data.singleSidedPagesInput, '1-5');

  // 加入清单后首页拿到的就是卡片上点出来的结果
  preview.confirmBack();
  assert.equal(navBack, 1);
  assert.deepEqual({ ...app.globalData.printPreviewChanges.f_direct }, {
    printRange: '',
    color: false,
    partialColor: false,
    colorPages: '',
    partialSingle: true,
    singleSidedPages: '1-5',
    doubleSided: true,
    copies: 1,
    colorSuggestionDismissed: true
  });
});

test('卡片取消最后一页彩页回到黑白时，一并收起「检测到彩页」的建议条', () => {
  const hash = 'b'.repeat(64);
  const sampleFile = {
    id: 'f_sug', name: '带照片.pdf', pages: 4, copies: 1, color: false, partialColor: true, colorPages: '3',
    colorSuggestion: '3', colorSuggestionMode: 'partial', colorSuggestionDismissed: false,
    doubleSided: true, printRange: '', uploadId: 'up_sug', printPdfSha256: hash, detectStatus: 'ready',
    pageCountSource: 'content', pageCountVerified: true
  };
  const { instance: preview, app } = load('pages/print-preview/print-preview.js', {
    navigateBack() {}, showToast() {},
    cloud: { callFunction: async () => ({ result: { code: 0, totalPages: 4, pages: [] } }) }
  });
  app.globalData.printPreviewFile = { ...sampleFile };
  app.globalData.printPreviewFiles = [{ ...sampleFile }];
  preview.onLoad();
  assert.equal(preview.data.colorMode, 'partial');
  assert.equal(preview.data.colorSuggestionDismissed, false);
  assert.equal(preview.data.file.colorSuggestionMode, 'partial');

  // 点第 3 页「彩」取消唯一彩页 → 回到黑白，建议条一起收起，不留「确认采用」把单子带回彩色
  preview.togglePageColor(event({ num: 3 }));
  assert.equal(preview.data.colorMode, 'black');
  assert.equal(preview.data.canConfirm, true);
  assert.equal(preview.data.colorSuggestionDismissed, true);
  assert.equal(preview.data.priceStr, '0.60');
  preview.confirmBack();
  assert.deepEqual({ ...app.globalData.printPreviewChanges.f_sug }, {
    printRange: '',
    color: false,
    partialColor: false,
    colorPages: '',
    partialSingle: false,
    singleSidedPages: '',
    doubleSided: true,
    copies: 1,
    colorSuggestionDismissed: true
  });
});

test('首页三段打印方式（双面/单面/部分单面）：即时计价、报错、批量与下单透传，样式静态审计', async () => {
  const createCalls = [];
  const storage = {};
  const wxMock = {
    getStorageSync: k => storage[k],
    setStorageSync: (k, v) => { storage[k] = v; },
    removeStorageSync: k => { delete storage[k]; },
    navigateTo() {}, redirectTo() {}, switchTab() {},
    showToast() {},
    showModal: o => o.success && o.success({ confirm: true }),
    requestSubscribeMessage: o => o.complete && o.complete(),
    cloud: {
      callFunction: async ({ name, data }) => {
        if (name === 'getUserProfile') return { result: { code: 0, data: { nickname: data.nickname, avatarFileID: '' } } };
        if (name === 'getShopStatus') return { result: { code: 0, open: true } };
        if (name === 'createOrder') { createCalls.push(data); return { result: { code: 0, state: 'succeeded', orderId: 'order_side_1', totalPriceCents: 120, totalPrice: 1.2 } }; }
        return { result: { code: 0 } };
      }
    }
  };
  const { instance: home, app } = load('pages/home/home.js', wxMock);
  app.globalData.openid = 'stu_side_1';
  home.onLoad();
  const base = { id: 'f1', name: '作业.pdf', uploadId: 'up_1', fileID: 'cloud://env.b/print-files/pending/f1.pdf', printPdfSha256: 'a'.repeat(64), pages: 6, copies: 1, color: false, doubleSided: true, printRange: '', detectStatus: 'ready', pageCountSource: 'content', pageCountVerified: true };
  const current = () => home.data.files[0];
  home.setData({ files: [home.recomputeFile(base)] });
  home.recalculateTotal();
  assert.equal(current().sideMode, 'duplex');
  assert.equal(current().sideLabel, '双面');
  assert.equal(home.data.totalSheets, 3);
  assert.equal(home.data.batchAllDouble, false); // 只有 1 份文件时没有批量按钮亮着
  home.setData({ files: [home.recomputeFile(base), home.recomputeFile({ ...base, id: 'f2', name: '第二份.pdf' })] });
  home.recalculateTotal();
  assert.equal(home.data.batchAllDouble, true);

  home.setSideMode(event({ id: 'f1', mode: 'partial' }));
  assert.equal(current().sideMode, 'partial');
  assert.equal(current().doubleSided, true);
  assert.equal(current().singleSidedPages, '1');
  assert.equal(current().sideLabel, '第 1 页单面，其余双面');
  assert.equal(current().priceStr, '1.20');
  assert.equal(home.data.totalSheets, 7); // 4 + 3
  assert.equal(home.data.batchAllDouble, false);

  home.inputSingleSidedPages({ currentTarget: { dataset: { id: 'f1' } }, detail: { value: '1,6' } });
  assert.equal(current().singleSidedPages, '1,6');
  assert.equal(current().sideLabel, '第 1,6 页单面，其余双面');
  assert.equal(current().priceStr, '1.20');
  home.inputSingleSidedPages({ currentTarget: { dataset: { id: 'f1' } }, detail: { value: '9' } });
  assert.match(current().sideError, /单面页码/);
  assert.equal(current().priceStr, '待确认');
  home.inputSingleSidedPages({ currentTarget: { dataset: { id: 'f1' } }, detail: { value: '' } });
  assert.equal(current().sideError, null);
  assert.equal(current().sideMode, 'partial'); // 清空输入框后仍停在「部分单面」，输入框不会消失
  assert.equal(current().sideLabel, '双面');
  home.inputSingleSidedPages({ currentTarget: { dataset: { id: 'f1' } }, detail: { value: '1' } });

  home.setSideMode(event({ id: 'f1', mode: 'single' }));
  assert.equal(current().doubleSided, false);
  assert.equal(current().singleSidedPages, '');
  assert.equal(current().sideLabel, '单面');
  assert.equal(current().priceStr, '1.80');
  home.setSideMode(event({ id: 'f1', mode: 'duplex' }));
  assert.equal(current().sideMode, 'duplex');
  assert.equal(current().priceStr, '0.90');

  // 批量统一双面：会把某个文件上的单面页码一并清掉
  home.setSideMode(event({ id: 'f1', mode: 'partial' }));
  home.batchSetDoubleSided(event({ duplex: '1' }));
  assert.equal(home.data.files.every(f => f.sideMode === 'duplex' && f.singleSidedPages === '' && !f.partialSingle), true);
  assert.equal(home.data.batchAllDouble, true);

  // 下单时 singleSidedPages 原样交给云函数；全部单面的文件不带单面页码
  home.selectPickupMode(event({ mode: 'delivery' }));
  home.inputAddress({ detail: { value: '3栋405' } });
  home.inputPhone({ detail: { value: '13800138000' } });
  home.setData({ files: [home.recomputeFile({ ...base, partialSingle: true, singleSidedPages: '1,6' }), home.recomputeFile({ ...base, id: 'f2', name: '第二份.pdf', doubleSided: false })] });
  await home.handleOrder();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(createCalls.length, 1);
  const sentFiles = createCalls[0].files || createCalls[0].payload.files;
  assert.equal(sentFiles[0].singleSidedPages, '1,6');
  assert.equal(sentFiles[0].doubleSided, true);
  assert.equal(sentFiles[1].singleSidedPages, '');
  assert.equal(sentFiles[1].doubleSided, false);
  // 单面页码非法的文件不能下单，并提示「单面页码」
  createCalls.length = 0;
  home.setData({ files: [home.recomputeFile({ ...base, partialSingle: true, singleSidedPages: '9' })] });
  await home.handleOrder();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(createCalls.length, 0);

  // 静态审计：卡片底栏一行（页码 + 常驻圆片）互不误触、文件名胶囊不挤掉页数、首页三段与输入框齐全
  const wxml = fs.readFileSync(path.join(root, 'pages/print-preview/print-preview.wxml'), 'utf8');
  const wxss = fs.readFileSync(path.join(root, 'pages/print-preview/print-preview.wxss'), 'utf8');
  const homeWxml = fs.readFileSync(path.join(root, 'pages/home/home.wxml'), 'utf8');
  assert(wxml.includes('<view class="pg-card-foot" catchtap="preventBubble">'), '卡片底部操作区须阻止冒泡，点按钮不能连带勾选/取消打印');
  for (const m of wxml.matchAll(/<button\b[^>]*class="pg-tag-btn[^"]*"[^>]*>/g)) assert(m[0].includes('catchtap='), '彩页/单面按钮必须用 catchtap：' + m[0]);
  for (const m of wxml.matchAll(/<button\b[^>]*class="pg-zoom-btn"[^>]*>/g)) assert(m[0].includes('catchtap='), '放大按钮必须用 catchtap');
  assert(wxml.includes('catchtap="togglePageSide"') && wxml.includes('catchtap="togglePageColor"'));
  assert(wxss.includes('.milo .pg-tag-btn.is-single { background: var(--milo-primary); color: var(--milo-white); }'));
  assert(wxss.includes('.milo .pg-tag-btn.is-color { background: var(--milo-info); color: var(--milo-white); }'));
  const tagRule = wxss.match(/\.milo \.pg-tag-btn \{[^}]*\}/)[0];
  assert(tagRule.includes('height: 56rpx') && tagRule.includes('font-size: 22rpx') && tagRule.includes('font-weight: 600') && tagRule.includes('background: var(--milo-stone-pill)'));
  assert(wxss.includes('.pg-card-acts { display: flex; align-items: center; gap: 8rpx; flex: none; }'), '「彩 / 黑」「单面 / 双面」两颗小圆片靠右并排');
  // 两颗圆片常驻：只看这一页是否勾选打印，不再要求先开「部分彩色 / 部分单面」
  assert(wxml.includes('<view wx:if="{{card.selected}}" class="pg-card-acts">'));
  assert(!wxml.includes('colorMode === \'partial\'}}" class="pg-tag-btn') && !wxml.includes('sideMode === \'partial\'}}" class="pg-tag-btn'), '圆片不能再挂在部分模式的条件上');
  assert(wxml.includes('{{card.isColor ? \'彩\' : \'黑\'}}') && wxml.includes('{{card.isSingle ? \'单面\' : \'双面\'}}'));
  const foot = wxml.slice(wxml.indexOf('<view class="pg-card-foot" catchtap="preventBubble">'), wxml.indexOf('</template>'));
  assert((foot.match(/class="pg-card-row"/g) || []).length === 1 && !foot.includes('pg-zoom-btn'), '底栏只有一行：页码在左、圆片在右，放大不占底栏');
  const zoomRule = wxss.match(/\.milo \.pg-zoom-btn \{[^}]*\}/)[0];
  assert(zoomRule.includes('position: absolute') && zoomRule.includes('left: 22rpx'), '放大入口缩到缩略图左上角');
  // 画廊顶部的快捷预设已删（抽屉里同一组一起删），「按纸张看 / 按原页看」保留
  assert(wxml.includes('bindtap="setGalleryView"') && !wxml.includes('applySidePreset') && !wxml.includes('pg-preset'));
  assert(!wxss.includes('pg-preset') && !wxss.includes('pg-card-toggles'));
  const tabRule = wxss.match(/\.milo \.pg-file-tab \{[^}]*\}/)[0];
  assert(tabRule.includes('max-width: 460rpx'), '文件名胶囊要限宽，长文件名不能把页数挤出屏幕');
  assert(wxss.includes('.pg-file-tab-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }'), '长文件名省略号截断');
  assert(wxss.includes('.pg-file-tab-meta { flex: none;'), '页数标签不参与压缩');
  assert(wxml.includes('<text class="pg-file-tab-name">{{index + 1}}. {{item.name || \'未命名文件\'}}</text>'));
  assert(wxml.includes('placeholder="如 1 或 1,6；其余页双面"'));
  assert(homeWxml.includes('data-mode="partial" bindtap="setSideMode"'));
  assert(homeWxml.includes('bindinput="inputSingleSidedPages"'));
  assert(homeWxml.includes('placeholder="如 1 或 1,6；其余页双面"'));
  assert(homeWxml.includes("{{item.sideLabel || (item.doubleSided ? '双面' : '单面')}}"));
});

test('pdftoppm 真实识别含彩图页：过滤蓝色网址与纯灰/黑页，超 50 页跳过检测', async () => {
  pdfHarness.reset();
  const doc = await PDFDocument.create();
  // 第1页：纯黑内容
  const p1 = doc.addPage(PageSizes.A4);
  p1.drawRectangle({ x: 80, y: 650, width: 300, height: 40, color: rgb(0.05, 0.05, 0.05) });
  // 第2页：黑字 + 极细蓝色超链接（约 0.04% 面积，应被双门槛过滤）
  const p2 = doc.addPage(PageSizes.A4);
  p2.drawRectangle({ x: 80, y: 650, width: 300, height: 30, color: rgb(0.05, 0.05, 0.05) });
  p2.drawRectangle({ x: 80, y: 610, width: 60, height: 3, color: rgb(0, 0.35, 0.95) });
  // 第3页：大片高饱和橙红照片色块
  const p3 = doc.addPage(PageSizes.A4);
  p3.drawRectangle({ x: 100, y: 380, width: 240, height: 180, color: rgb(0.95, 0.25, 0.1) });
  // 第4页：大片中性灰方块（非彩色）
  const p4 = doc.addPage(PageSizes.A4);
  p4.drawRectangle({ x: 100, y: 380, width: 240, height: 180, color: rgb(0.5, 0.5, 0.5) });
  // 第5页：大片蓝绿图表色块
  const p5 = doc.addPage(PageSizes.A4);
  p5.drawRectangle({ x: 100, y: 400, width: 200, height: 160, color: rgb(0.05, 0.72, 0.85) });

  const mixedPdf = Buffer.from(await doc.save());
  const mixed = await uploadAndPrepare('mixed-photos.pdf', mixedPdf);
  assert.deepEqual(mixed.prep.detectedColorPages, [3, 5]);
  assert.notEqual(mixed.prep.colorDetectSkipped, true);

  // 超 50 页长文档保护：跳过自动扫描而不卡死
  pdfHarness.reset();
  const longPdf = await makePdf(52, false);
  const longDoc = await uploadAndPrepare('long-book.pdf', longPdf);
  assert.equal(longDoc.prep.pages, 52);
  assert.equal(longDoc.prep.colorDetectSkipped, true);
  assert.deepEqual(longDoc.prep.detectedColorPages, []);
});

test('前端自动建议部分彩色与用户确认/改回全黑白，预设彩色与超长文档不受影响', async () => {
  const hash = 'e'.repeat(64);
  const longHash = 'f'.repeat(64);
  let mode = 'mixed';
  const storage = {};
  const wx = {
    getStorageSync: k => storage[k] || null,
    setStorageSync: (k, v) => { storage[k] = structuredClone(v); },
    showToast() {},
    cloud: {
      callFunction: async q => {
        if (q.name === 'getShopStatus') return { result: { code: 0, open: true } };
        if (q.name === 'fileLedger') {
          if (q.data.action === 'reserve') return { result: { code: 0, uploadId: 'up_' + mode, cloudPath: 'print-files/pending/' + mode + '.pdf' } };
          return { result: { code: 0 } };
        }
        if (q.name === 'parsePdfPreview') {
          if (mode === 'mixed') {
            return { result: { code: 0, pages: 5, printPdfSha256: hash, pageCountSource: 'content', pageCountVerified: true, detectedColorPages: [3, 5] } };
          }
          if (mode === 'long') {
            return { result: { code: 0, pages: 52, printPdfSha256: longHash, pageCountSource: 'content', pageCountVerified: true, detectedColorPages: [], colorDetectSkipped: true } };
          }
          return { result: { code: 0, pages: 5, printPdfSha256: hash, pageCountSource: 'content', pageCountVerified: true, detectedColorPages: [3, 5] } };
        }
        return { result: { code: 0 } };
      }
    }
  };
  const { instance: home, app } = load('pages/home/home.js', wx);
  home.onLoad();

  // 1) 默认黑白文件扫出 3,5 彩页 → 自动建议设为部分彩色，总价按 2 彩页 + 3 黑白页计价
  mode = 'mixed';
  const f1 = { id: 'f_mix', name: '实验报告.pdf', path: 'p', size: 100, pages: null, copies: 1, color: false, partialColor: false, colorPages: '', doubleSided: true, printRange: '', detectStatus: 'queued', detectError: '', uploadId: 'up_mix', fileID: 'cloud://e/mix.pdf' };
  home.setData({ files: [home.recomputeFile(f1)] });
  await home._processPdfFile(home.data.files[0]);
  const ready1 = home.data.files[0];
  assert.equal(ready1.partialColor, true);
  assert.equal(ready1.color, false);
  assert.equal(ready1.colorPages, '3,5');
  assert.equal(ready1.colorSuggestionMode, 'partial');
  assert.equal(ready1.colorSuggestion, '3,5');
  assert.equal(ready1.colorSuggestionDismissed, false);
  // 5页双面：P1+P2黑白(0.30) + P3+P4一面彩一面黑(0.35) + P5彩尾页(0.40) = 1.05
  assert.equal(ready1.priceStr, '1.05');

  // 顾客在首页点「改回全黑白」→ 价格回到纯黑白 0.90，且横幅关闭
  home.revertColorSuggestion({ currentTarget: { dataset: { id: 'f_mix' } } });
  assert.equal(home.data.files[0].partialColor, false);
  assert.equal(home.data.files[0].colorPages, '');
  assert.equal(home.data.files[0].colorSuggestionDismissed, true);
  assert.equal(home.data.files[0].priceStr, '0.90');

  // 2) 超 50 页文档 → 保持全黑白，出现跳过提示
  mode = 'long';
  const f2 = { id: 'f_long', name: '教材.pdf', path: 'p2', size: 100, pages: null, copies: 1, color: false, partialColor: false, colorPages: '', doubleSided: true, printRange: '', detectStatus: 'queued', detectError: '', uploadId: 'up_long', fileID: 'cloud://e/long.pdf' };
  home.setData({ files: [...home.data.files, home.recomputeFile(f2)] });
  await home._processPdfFile(home.data.files[1]);
  assert.equal(home.data.files[1].color, false);
  assert.equal(home.data.files[1].partialColor, false);
  assert.equal(home.data.files[1].colorSuggestionMode, 'skipped');
  assert.equal(home.data.files[1].colorSuggestionDismissed, false);

  // 3) 顾客提前选择了「全部彩色」预设 → 扫出部分彩页时也不覆盖全部彩色
  mode = 'preset_color';
  const f3 = { id: 'f_col', name: '全彩画册.pdf', path: 'p3', size: 100, pages: null, copies: 1, color: true, partialColor: false, colorPages: '', doubleSided: false, printRange: '', detectStatus: 'queued', detectError: '', uploadId: 'up_col', fileID: 'cloud://e/col.pdf' };
  home.setData({ files: [...home.data.files, home.recomputeFile(f3)] });
  await home._processPdfFile(home.data.files[2]);
  assert.equal(home.data.files[2].color, true);
  assert.equal(home.data.files[2].partialColor, false);
  assert.equal(home.data.files[2].colorSuggestionDismissed, true);

  // 4) print-preview 中展示建议横幅并支持「确认采用」与「改回全黑白」
  const { instance: preview, app: pApp } = load('pages/print-preview/print-preview.js', {
    navigateBack() {},
    showToast() {},
    cloud: { callFunction: async () => ({ result: { code: 0, totalPages: 5, pages: [] } }) }
  });
  pApp.globalData.printPreviewFile = { ...ready1 };
  pApp.globalData.printPreviewFiles = [{ ...ready1 }];
  preview.onLoad();
  assert.equal(preview.data.colorMode, 'partial');
  assert.equal(preview.data.colorSuggestionMode, 'partial');
  assert.equal(preview.data.colorSuggestionDismissed, false);
  preview.dismissColorSuggestion();
  assert.equal(preview.data.colorMode, 'partial');
  assert.deepEqual(Array.from(preview.data.colorPages), [3, 5]);
  assert.equal(preview.data.colorSuggestionDismissed, true);
  preview.revertColorSuggestion();
  assert.equal(preview.data.colorMode, 'black');
  assert.deepEqual(Array.from(preview.data.colorPages), []);
  assert.equal(preview.data.colorSuggestionDismissed, true);
  assert.equal(pApp.globalData.printPreviewChanges.f_mix.color, false);
  assert.equal(pApp.globalData.printPreviewChanges.f_mix.partialColor, false);
  assert.equal(pApp.globalData.printPreviewChanges.f_mix.colorPages, '');
  assert.equal(pApp.globalData.printPreviewChanges.f_mix.colorSuggestionDismissed, true);
});

(async () => {
  process.env.OFFICE_CONVERTER_TOKEN = 'synthetic-loopback-only-key-000000000000';
  const server = createServer(process.env.OFFICE_CONVERTER_TOKEN);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  process.env.OFFICE_CONVERTER_URL = 'http://127.0.0.1:' + server.address().port + '/convert';
  process.env.MILO_LOCAL_CONVERTER = '1';
  let failed = 0;
  try {
    for (const [name, fn] of tests) {
      try { await fn(); console.log('PASS', name); }
      catch (e) { failed++; console.error('FAIL', name, e.stack); }
    }
  } finally {
    await new Promise(r => server.close(r));
  }
  console.log(`PagePicker: ${tests.length - failed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})();
