const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { PDFDocument } = require('pdf-lib');
const sharp = require('sharp');

const h = require('../parallel-a/harness.cjs');
const { load, event } = require('../parallel-b/harness.cjs');
const { web } = require('../revamp-c/harness.cjs');
const AutoPrint = require('../../print-helper/auto-print.cjs');
const Service = require('../../shared/orderService.js');
const OrderCache = require('../../utils/order-cache.js');

const ROOT = path.resolve(__dirname, '../..');
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

function makeFetch(bytesByUrl, defaultBytes) {
  return async url => {
    const buf = bytesByUrl && bytesByUrl[url] ? bytesByUrl[url] : defaultBytes;
    return {
      ok: true,
      status: 200,
      headers: { get: () => String(buf.length) },
      body: {
        getReader() {
          let sent = false;
          return {
            async read() {
              if (sent) return { done: true };
              sent = true;
              return { done: false, value: new Uint8Array(buf) };
            },
            async cancel() {}
          };
        }
      }
    };
  };
}

async function makeSimplePdfBytes(pages = 1) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([595, 842]);
  return Buffer.from(await doc.save());
}

test('1. Cross-layer mirror sync, zero truncation string, static dock, lazyCodeLoading & PowerShell script audit', async () => {
  const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

  const sharedCp = read('shared/cloudPrinter.js');
  assert.equal(read('cloudfunctions/adminApi/cloudPrinter.js'), sharedCp, 'adminApi/cloudPrinter.js out of sync');
  assert.equal(read('cloudfunctions/updateOrder/cloudPrinter.js'), sharedCp, 'updateOrder/cloudPrinter.js out of sync');

  const sharedOs = read('shared/orderService.js');
  assert.equal(read('cloudfunctions/adminApi/orderService.js'), sharedOs, 'adminApi/orderService.js out of sync');
  assert.equal(read('cloudfunctions/updateOrder/orderService.js'), sharedOs, 'updateOrder/orderService.js out of sync');

  const sharedQuote = read('shared/quote.js');
  for (const rel of [
    'cloudfunctions/adminApi/quote.js',
    'cloudfunctions/createOrder/quote.js',
    'cloudfunctions/updateOrder/quote.js',
    'admin-web/quote.js',
    'customer-web/quote.js'
  ]) {
    if (fs.existsSync(path.join(ROOT, rel))) {
      assert.equal(read(rel), sharedQuote, `${rel} out of sync with shared/quote.js`);
    }
  }

  const autoPrintSrc = read('print-helper/auto-print.cjs');
  assert.equal(autoPrintSrc.includes('详见后台'), false, 'auto-print.cjs must NOT contain "详见后台"');

  const dockWxss = read('components/milo-ui/dock.wxss');
  assert.equal(/transition|animation/.test(dockWxss), false, 'dock.wxss must remain 100% static');

  const appJson = JSON.parse(read('app.json'));
  assert.equal(appJson.lazyCodeLoading, 'requiredComponents');

  // Inspect generated PowerShell script for UTF-8 BOM, CRLF, balanced delimiters, and no stray "详见后台"
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-ps-check-'));
  try {
    const model = AutoPrint.buildCoverModel({
      code: 'A8F3C2',
      customerName: '陈雨桐同学',
      pickupMode: 'delivery',
      address: '竹园 3 栋 405 室',
      phone: '13800138000',
      remark: '部分彩页请保持原顺序',
      files: AutoPrint.SAMPLE_MANY_FILES
    });
    let rawPs = null;
    let psArgs = null;
    await assert.rejects(() => AutoPrint.renderWindowsCoverJpegs(model, tmpDir, (exe, args, _opts, cb) => {
      assert.equal(exe, 'powershell.exe');
      psArgs = args;
      const scriptPath = args[args.indexOf('-File') + 1];
      rawPs = fs.readFileSync(scriptPath);
      cb(new Error('inspect-only'));
    }), /inspect-only/);
    assert.ok(rawPs[0] === 0xEF && rawPs[1] === 0xBB && rawPs[2] === 0xBF, 'PS1 must start with UTF-8 BOM');
    const psText = rawPs.toString('utf8').slice(1);
    assert.ok(psText.includes('\r\n'), 'PS1 must use CRLF line endings');
    assert.ok(psArgs.includes('-NoProfile') && psArgs.includes('-NonInteractive'));
    assert.equal(psText.includes('详见后台'), false);
    assert.equal(psText.includes('打印员C的纸间'), false);
    assert.ok(psText.includes('RMW的纸间 · 打印取件清单'));
    assert.ok(psText.includes('"RMW的纸间 · " + [string]$d.stationName + " · 打印取件清单"'));
    assert.ok(psText.includes('取件码 / PICKUP CODE'));
    assert.ok(psText.includes('顾客备注：'));
    assert.equal(psText.includes('电话：'), false, 'cover sheet must NEVER print phone number');
    assert.equal(psText.includes('$d.phone'), false, 'cover sheet PS script must NEVER reference phone');
    assert.ok(psText.includes('清单续页'));

    let parens = 0, braces = 0, brackets = 0, inStr = false;
    for (let i = 0; i < psText.length; i++) {
      const ch = psText[i];
      if (ch === '"' && psText[i - 1] !== '`') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === '#') { while (i < psText.length && psText[i] !== '\n') i++; continue; }
      if (ch === '(') parens++;
      else if (ch === ')') parens--;
      else if (ch === '{') braces++;
      else if (ch === '}') braces--;
      else if (ch === '[') brackets++;
      else if (ch === ']') brackets--;
    }
    assert.deepEqual({ inStr, parens, braces, brackets }, { inStr: false, parens: 0, braces: 0, brackets: 0 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // waitPrinterIdle: no-op on non-win32, env-var passing & polling on win32, graceful degradation on errors
  const noopRes = await AutoPrint.waitPrinterIdle({ printer: 'HP' }, { sheets: 2 }, () => {}, undefined, { platform: 'darwin' });
  assert.equal(noopRes.skipped, true);

  const counts = ['2\r\n', '1\r\n', '0\r\n'];
  let pollCalls = 0;
  const evilName = 'HP"; Remove-Item -Recurse C:\\ #';
  const winRes = await AutoPrint.waitPrinterIdle(
    { printer: evilName },
    { sheets: 1 },
    () => {},
    (exe, args, opts, cb) => {
      pollCalls++;
      assert.equal(exe, 'powershell.exe');
      assert.equal(opts.env.MILO_PRINTER, evilName, 'printer name must pass strictly via env var');
      assert.equal(args.join(' ').includes('Remove-Item'), false, 'printer name must NEVER be interpolated into PS command');
      assert.ok(args.join(' ').includes('$env:MILO_PRINTER'));
      cb(null, counts.shift() || '0');
    },
    { platform: 'win32', settleMs: 0, pollMs: 0, maxWaitMs: 5000 }
  );
  assert.equal(pollCalls, 3);
  assert.equal(winRes.timedOut, false);

  const warnLogs = [];
  const degRes = await AutoPrint.waitPrinterIdle(
    { printer: 'HP' },
    { sheets: 1 },
    m => warnLogs.push(m),
    (_exe, _args, _opts, cb) => cb(new Error('spooler down')),
    { platform: 'win32', settleMs: 0, pollMs: 0, maxWaitMs: 5000 }
  );
  assert.equal(degRes.degraded, true);
  assert.ok(warnLogs.some(l => /降级/.test(l)));
});

test('2. Per-file sequential queue E2E: order stays processing without revision bump during progress, cover prints last, transitions to ready only on printerResult(ok:true)', async () => {
  h.reset();
  const pdf1 = await makeSimplePdfBytes(2);
  const pdf2 = await makeSimplePdfBytes(4);
  const pdf3 = await makeSimplePdfBytes(3);
  const sha = b => crypto.createHash('sha256').update(b).digest('hex');

  const order = h.seed({
    _id: 'order_seq_001',
    paymentMode: 'offline',
    quoteApprovedBy: 'auto',
    totalPriceCents: 180,
    totalPrice: 1.8,
    pickupMode: 'delivery',
    address: '3栋405',
    phone: '13800138000',
    customer: { nickname: '小明' },
    files: [
      { id: 'f1', fileID: 'cloud://env.b/print-files/order/s/f1.pdf', name: '01-高数.pdf', pages: 2, printPages: 2, printRange: '', copies: 1, color: false, colorPages: '', doubleSided: true, printPdfSha256: sha(pdf1), pageCountSource: 'content', pageCountVerified: true },
      { id: 'f2', fileID: 'cloud://env.b/print-files/order/s/f2.pdf', name: '02-线代.pdf', pages: 4, printPages: 4, printRange: '1-4', copies: 1, color: false, colorPages: '2', doubleSided: true, printPdfSha256: sha(pdf2), pageCountSource: 'content', pageCountVerified: true },
      { id: 'f3', fileID: 'cloud://env.b/print-files/order/s/f3.pdf', name: '03-英语.pdf', pages: 3, printPages: 3, printRange: '', copies: 2, color: false, colorPages: '', doubleSided: true, printPdfSha256: sha(pdf3), pageCountSource: 'content', pageCountVerified: true }
    ]
  });

  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = AutoPrint.fingerprint(rawToken);
  h.state.openid = 'boss';
  await h.handler('adminApi').main({ token: await h.adminSession(), action: 'setupPrinter', payload: { tokenHash } });

  const qRes = await h.handler('updateOrder').main({
    action: 'queuePrint',
    orderId: order._id,
    data: { operationId: 'op_seq_001', expectedRevision: order.revision || 0, expectedQuoteVersion: order.quoteVersion || 1 }
  });
  assert.equal(qRes.code, 0, qRes.message);
  assert.equal(qRes.printJob.includeCoverSheet, true);
  assert.equal(qRes.printJob.progress.phase, 'queued');
  assert.equal(qRes.printJob.progress.totalFiles, 3);
  assert.equal(qRes.printJob.progress.completedFiles, 0);
  assert.equal(qRes.printJob.progress.currentIndex, -1);
  assert.equal(qRes.printJob.progress.coverStatus, 'pending');
  assert.deepEqual(qRes.printJob.progress.files.map(f => f.status), ['queued', 'queued', 'queued']);

  const callPrinterApi = async (action, payload, token = rawToken) => h.handler('adminApi').main({
    httpMethod: 'POST',
    headers: { authorization: 'Bearer ' + token },
    body: JSON.stringify({ action, payload })
  });

  // Wrong token rejected on printerProgress
  const badAuth = await callPrinterApi('printerProgress', { orderId: order._id, jobId: qRes.printJob.id }, 'w'.repeat(48));
  assert.equal(badAuth.code, -1);
  assert.equal(badAuth.error, 'FORBIDDEN');

  // Claim job -> downloading + all 12 file fields
  const claimed = await callPrinterApi('printerClaim', { printerName: 'HP Smart Tank 728', platform: 'win32' });
  assert.equal(claimed.code, 0);
  assert.equal(claimed.job.includeCoverSheet, true);
  const dbAfterClaim = h.state.collections.orders.find(o => o._id === order._id);
  assert.equal(dbAfterClaim.status, 'processing');
  assert.equal(dbAfterClaim.printJob.status, 'sent');
  assert.equal(dbAfterClaim.printJob.progress.phase, 'downloading');
  assert.match(dbAfterClaim.printJob.message, /打印电脑已领取，正在准备第 1\/3 个文件/);
  const claimedRevision = dbAfterClaim.revision;
  const requiredKeys = ['id', 'name', 'pages', 'printPages', 'printRange', 'copies', 'color', 'colorPages', 'doubleSided', 'url', 'available', 'printPdfSha256'];
  for (const f of claimed.job.files) {
    for (const k of requiredKeys) assert.ok(k in f, `claimed file missing key ${k}`);
  }

  const urls = {
    f1: 'https://cloud1.tcloudbase.com/print-files/order/s/f1.pdf',
    f2: 'https://cloud1.tcloudbase.com/print-files/order/s/f2.pdf',
    f3: 'https://cloud1.tcloudbase.com/print-files/order/s/f3.pdf'
  };
  const job = {
    ...claimed.job,
    files: claimed.job.files.map(f => ({ ...f, available: true, url: urls[f.id] }))
  };

  const timeline = [];
  const progressSnapshots = [];
  const printRes = await AutoPrint.runCloudJob(
    job,
    { printer: 'HP Smart Tank 728', sumatra: 'SumatraPDF.exe', coverSheet: true },
    {
      fetchImpl: makeFetch({ [urls.f1]: pdf1, [urls.f2]: pdf2, [urls.f3]: pdf3 }),
      print: async (_cfg, file, settings) => {
        const isCover = path.basename(file).startsWith('cover-');
        timeline.push({ type: 'print', isCover, settings });
      },
      waitIdle: async (_cfg, meta) => {
        timeline.push({ type: 'waitIdle', name: meta.name });
      },
      onProgress: async (progress, message) => {
        await AutoPrint.reportProgressCloud(
          async (action, payload) => {
            const r = await callPrinterApi(action, payload);
            assert.equal(r.code, 0, r.message);
            assert.equal(r.ignored, false);
            return r;
          },
          job,
          progress,
          { printer: 'HP Smart Tank 728' },
          () => {},
          message
        );
        const curDoc = h.state.collections.orders.find(o => o._id === order._id);
        assert.equal(curDoc.status, 'processing', 'order MUST stay processing during all progress updates');
        assert.equal(curDoc.revision, claimedRevision, 'printerProgress MUST NOT bump revision');
        progressSnapshots.push(structuredClone(curDoc.printJob.progress));
      },
      log: () => {}
    }
  );
  assert.equal(printRes.ok, true, printRes.message);

  // f1: 1 run, f2: 1 run, f3: 2 runs (odd-page 3 duplex x 2 copies split!), cover: 1 run = 5 print + 5 waitIdle strictly alternating
  assert.equal(timeline.length, 10);
  for (let i = 0; i < 10; i += 2) {
    assert.equal(timeline[i].type, 'print');
    assert.equal(timeline[i + 1].type, 'waitIdle');
  }
  assert.equal(timeline[0].isCover, false);
  assert.equal(timeline[2].isCover, false);
  assert.equal(timeline[4].isCover, false);
  assert.equal(timeline[6].isCover, false);
  assert.equal(timeline[8].isCover, true, 'cover must print ONLY after all files finish');
  assert.equal(timeline[8].settings, AutoPrint.COVER_SETTINGS);

  // Verify exact phase sequence and per-file counters
  assert.equal(progressSnapshots[0].phase, 'downloading');
  const printingSnaps = progressSnapshots.filter(s => s.phase === 'printing');
  assert.equal(printingSnaps[0].completedFiles, 0);
  assert.equal(printingSnaps[0].currentIndex, 0);
  assert.equal(printingSnaps[0].files[0].status, 'printing');
  assert.equal(printingSnaps[1].completedFiles, 1);
  assert.equal(printingSnaps[1].files[0].status, 'done');
  assert.ok(printingSnaps[1].files[0].finishedAt);
  assert.equal(printingSnaps[2].completedFiles, 1);
  assert.equal(printingSnaps[2].currentIndex, 1);
  assert.equal(printingSnaps[2].files[1].status, 'printing');
  assert.equal(printingSnaps[5].completedFiles, 3);
  assert.deepEqual(printingSnaps[5].files.map(f => f.status), ['done', 'done', 'done']);

  const coverSnap = progressSnapshots.find(s => s.phase === 'cover');
  assert.ok(coverSnap);
  assert.equal(coverSnap.coverStatus, 'printing');
  assert.equal(coverSnap.completedFiles, 3);

  // Sanitization check before printerResult: extreme values bounded cleanly
  const weird = await callPrinterApi('printerProgress', {
    orderId: order._id,
    jobId: claimed.job.id,
    progress: {
      phase: 'bogus_phase',
      totalFiles: 999,
      completedFiles: 999,
      currentIndex: 999,
      coverStatus: 'weird',
      files: Array.from({ length: 80 }, (_, i) => ({ index: i, id: 'x'.repeat(200), name: 'n'.repeat(300), status: 'invalid' }))
    }
  });
  assert.equal(weird.code, 0);
  assert.equal(weird.printJob.progress.totalFiles, 50);
  assert.equal(weird.printJob.progress.completedFiles, 50);
  assert.equal(weird.printJob.progress.files.length, 50);
  assert.equal(weird.printJob.progress.files[0].id.length, 64);
  assert.equal(weird.printJob.progress.files[0].name.length, 160);
  assert.equal(weird.printJob.progress.files[0].status, 'queued');

  // Order is STILL processing until printerResult(ok: true)
  assert.equal(h.state.collections.orders.find(o => o._id === order._id).status, 'processing');

  // Finalize via printerResult(ok: true)
  const finalRes = await callPrinterApi('printerResult', {
    orderId: order._id,
    jobId: claimed.job.id,
    ok: true,
    message: printRes.message,
    printerName: 'HP Smart Tank 728',
    progress: printRes.progress
  });
  assert.equal(finalRes.code, 0);
  assert.equal(finalRes.order.status, 'ready');
  assert.equal(finalRes.printJob.status, 'printed');
  assert.equal(finalRes.printJob.progress.phase, 'done');
  assert.equal(finalRes.printJob.progress.totalFiles, 3);
  assert.equal(finalRes.printJob.progress.completedFiles, 3);
  assert.equal(finalRes.printJob.progress.currentIndex, -1);
  assert.equal(finalRes.printJob.progress.coverStatus, 'done');
  assert.ok(finalRes.printJob.progress.files.every(f => f.status === 'done' && !!f.finishedAt));

  // Late printerProgress after printed is cleanly ignored
  const late = await callPrinterApi('printerProgress', {
    orderId: order._id,
    jobId: claimed.job.id,
    progress: { phase: 'printing', completedFiles: 1 }
  });
  assert.equal(late.code, 0);
  assert.equal(late.ignored, true);

  // reportProgressCloud is best-effort (never throws)
  let loggedErr = false;
  await AutoPrint.reportProgressCloud(async () => { throw new Error('network down'); }, job, printRes.progress, { printer: 'HP' }, () => { loggedErr = true; });
  assert.equal(loggedErr, true);

  // Mid-queue failure keeps order processing and records exact failed file
  const failOrder = h.seed({
    _id: 'order_seq_fail',
    paymentMode: 'offline',
    quoteApprovedBy: 'auto',
    totalPriceCents: 60,
    totalPrice: 0.6,
    files: [
      { id: 'ff1', fileID: 'cloud://env.b/print-files/order/f/1.pdf', name: 'ok.pdf', pages: 1, printPages: 1, copies: 1, color: false, doubleSided: false, printPdfSha256: sha(pdf1), pageCountSource: 'content', pageCountVerified: true },
      { id: 'ff2', fileID: 'cloud://env.b/print-files/order/f/2.pdf', name: 'jam.pdf', pages: 1, printPages: 1, copies: 1, color: false, doubleSided: false, printPdfSha256: sha(pdf1), pageCountSource: 'content', pageCountVerified: true },
      { id: 'ff3', fileID: 'cloud://env.b/print-files/order/f/3.pdf', name: 'skip.pdf', pages: 1, printPages: 1, copies: 1, color: false, doubleSided: false, printPdfSha256: sha(pdf1), pageCountSource: 'content', pageCountVerified: true }
    ]
  });
  await h.handler('updateOrder').main({ action: 'queuePrint', orderId: failOrder._id, data: {} });
  const failClaim = await callPrinterApi('printerClaim', { printerName: 'HP Smart Tank 728' });
  let printCount = 0;
  let coverCalled = false;
  const failRun = await AutoPrint.runCloudJob(
    { ...failClaim.job, files: failClaim.job.files.map(f => ({ ...f, available: true, url: urls.f1 })) },
    { printer: 'HP Smart Tank 728', sumatra: 'SumatraPDF.exe', coverSheet: true },
    {
      fetchImpl: makeFetch({ [urls.f1]: pdf1 }),
      print: async () => {
        printCount++;
        if (printCount === 2) throw new Error('打印机卡纸');
      },
      waitIdle: async () => {},
      createCover: async () => { coverCalled = true; return Buffer.from('%PDF-1.4\n%%EOF\n'); },
      log: () => {}
    }
  );
  assert.equal(failRun.ok, false);
  assert.equal(coverCalled, false, 'must NOT print cover after mid-queue failure');
  assert.equal(failRun.progress.phase, 'failed');
  assert.equal(failRun.progress.completedFiles, 1);
  assert.deepEqual(failRun.progress.files.map(f => f.status), ['done', 'failed', 'queued']);

  const failRep = await callPrinterApi('printerResult', {
    orderId: failOrder._id,
    jobId: failClaim.job.id,
    ok: false,
    message: failRun.message,
    progress: failRun.progress
  });
  assert.equal(failRep.code, 0);
  assert.equal(failRep.order.status, 'processing');
  assert.equal(failRep.printJob.status, 'failed');
  assert.equal(failRep.printJob.progress.phase, 'failed');
  assert.equal(failRep.printJob.progress.completedFiles, 1);
  assert.equal(failRep.printJob.progress.files[1].status, 'failed');
});

test('3. Plan B multi-page cover sheet: 18-file 2-page PDF (duplex default vs reverse-simplex), 4-file 1-page simplex, exact color/B&W breakdown, and includeCoverSheet: false skip', async () => {
  const job18 = {
    id: 'pj_18',
    orderId: 'ord_18',
    code: 'A8F3C2',
    customerName: '陈雨桐同学',
    pickupMode: 'delivery',
    address: '竹园 3 栋 405 室',
    phone: '13800138000',
    pickupTime: '今天 18:30 前',
    remark: '部分彩页请保持原顺序，装订夹一下，谢谢老板！',
    files: AutoPrint.SAMPLE_MANY_FILES
  };

  const m18Duplex = AutoPrint.buildCoverModel(job18, { coverDuplex: true });
  assert.equal(m18Duplex.pageCount, 2);
  assert.equal(m18Duplex.totalFiles, 18);
  assert.equal(m18Duplex.fileCount, 18);
  assert.equal(m18Duplex.extraFiles, 0);
  assert.equal(m18Duplex.totalPages, 136);
  assert.equal(m18Duplex.totalColorPages, 30);
  assert.equal(m18Duplex.totalBwPages, 106);
  assert.equal(m18Duplex.totalSheets, 80);
  assert.equal(m18Duplex.pages[0].items.length + m18Duplex.pages[1].items.length, 18);
  assert.equal(JSON.stringify(m18Duplex).includes('详见后台'), false);
  assert.equal(JSON.stringify(m18Duplex).includes('13800138000'), false, 'cover model must NOT expose phone number');
  assert.equal(m18Duplex.remark, '部分彩页请保持原顺序，装订夹一下，谢谢老板！');
  assert.equal(AutoPrint.buildCoverModel({ ...job18, remark: 'A'.repeat(180) }).remark.length, 180, 'cover model supports up to 200-char user remark');
  assert.match(m18Duplex.pages[0].footerLeft, /剩余 7 个文件.*翻至本页背面/);
  assert.equal(m18Duplex.pages[0].footerRight, '第 1 / 2 页');
  assert.match(m18Duplex.pages[1].footerLeft, /全部 18 个文件、136 页（彩页 30 页 \/ 黑白 106 页）/);
  assert.equal(m18Duplex.pages[1].footerRight, '第 2 / 2 页（完）');

  // Exact range breakdown check: item 06 (18p, range 1-12, colorPages 3,7,11-12)
  const item06 = m18Duplex.fileLines[5];
  assert.equal(item06.kind, 'partial');
  assert.equal(item06.colorText, '3, 7, 11-12');
  assert.equal(item06.bwText, '1-2, 4-6, 8-10');
  assert.equal(item06.colorCount, 4);
  assert.equal(item06.bwCount, 8);
  assert.match(item06.rangeBadge, /选印范围：第 1-12 页（原 18 页）/);

  // Item 03 (2p, copies 2, full color)
  const item03 = m18Duplex.fileLines[2];
  assert.equal(item03.kind, 'color');
  assert.equal(item03.totalPrintPages, 4);
  assert.match(item03.colorBadge, /全彩：第 1-2 页（每份 2 页）/);

  // Simplex footer wording
  const m18Simplex = AutoPrint.buildCoverModel(job18, { coverDuplex: false });
  assert.match(m18Simplex.pages[0].footerLeft, /请翻看下一张清单续页/);

  // Fallback PDF: valid 2-page A4 PDF with /Count 2, zero "详见后台", zero phone number, and keeps remark
  const fb18 = AutoPrint.buildFallbackCoverPdf(job18);
  assert.equal(fb18.toString('utf8').includes('详见后台'), false);
  assert.equal(fb18.toString('latin1').includes('13800138000'), false, 'fallback cover PDF must NOT print phone number');
  assert.equal(fb18.toString('latin1').includes('Tel:'), false, 'fallback cover PDF must NOT include Tel label');
  assert.match(fb18.toString('latin1'), /Note:/);
  assert.match(fb18.toString('latin1'), /\/Count\s+2\b/);
  const parsedFb18 = await PDFDocument.load(fb18);
  assert.equal(parsedFb18.getPageCount(), 2);

  // jpegsToA4Pdf (2 pages) + jpegToA4Pdf (1 page)
  const jpg = await sharp({ create: { width: 124, height: 175, channels: 3, background: { r: 255, g: 255, b: 255 } } }).jpeg({ quality: 80 }).toBuffer();
  const multiJpgPdf = AutoPrint.jpegsToA4Pdf([jpg, jpg]);
  assert.match(multiJpgPdf.toString('latin1'), /\/Count\s+2\b/);
  assert.equal((await PDFDocument.load(multiJpgPdf)).getPageCount(), 2);
  const singleJpgPdf = AutoPrint.jpegToA4Pdf(jpg);
  assert.equal((await PDFDocument.load(singleJpgPdf)).getPageCount(), 1);

  // 4-file job -> 1 page
  const job4 = { ...job18, code: 'A1B2C3', files: AutoPrint.SAMPLE_NORMAL_FILES };
  const m4 = AutoPrint.buildCoverModel(job4);
  assert.equal(m4.pageCount, 1);
  assert.equal(m4.totalFiles, 4);
  assert.equal((await PDFDocument.load(AutoPrint.buildFallbackCoverPdf(job4))).getPageCount(), 1);

  // runCloudJob cover print modes (duplexlong vs reverse-simplex vs 1-page simplex vs includeCoverSheet: false)
  const samplePdf = await makeSimplePdfBytes(1);
  const sampleSha = crypto.createHash('sha256').update(samplePdf).digest('hex');
  const url = 'https://cloud1.tcloudbase.com/print-files/order/c/doc.pdf';
  const fetchImpl = makeFetch({ [url]: samplePdf });

  const makeRunnable = (baseJob, extra = {}) => ({
    ...baseJob,
    ...extra,
    files: baseJob.files.map(f => ({ ...f, available: true, url, printPdfSha256: sampleSha, copies: 1, doubleSided: false }))
  });

  // 18-file default (coverDuplex !== false) -> duplexlong, 1 cover call, 2-page PDF
  const callsDuplex = [];
  const resDuplex = await AutoPrint.runCloudJob(
    makeRunnable(job18),
    { printer: 'HP', sumatra: 'SumatraPDF.exe', coverSheet: true },
    {
      fetchImpl,
      print: async (_cfg, file, settings) => {
        if (path.basename(file).startsWith('cover-')) {
          callsDuplex.push({ settings, bytes: fs.readFileSync(file) });
        }
      },
      waitIdle: async () => {},
      log: () => {}
    }
  );
  assert.equal(resDuplex.ok, true, resDuplex.message);
  assert.equal(callsDuplex.length, 1);
  assert.equal(callsDuplex[0].settings, AutoPrint.COVER_DUPLEX_SETTINGS);
  assert.equal(callsDuplex[0].settings, 'fit,paper=A4,monochrome,duplexlong,1x');
  assert.equal((await PDFDocument.load(callsDuplex[0].bytes)).getPageCount(), 2);

  // 18-file coverDuplex: false -> reverse-simplex (page 2 first, page 1 second!)
  const callsSimplexRev = [];
  const resSimplexRev = await AutoPrint.runCloudJob(
    makeRunnable(job18),
    { printer: 'HP', sumatra: 'SumatraPDF.exe', coverSheet: true, coverDuplex: false },
    {
      fetchImpl,
      print: async (_cfg, file, settings) => {
        if (path.basename(file).startsWith('cover-')) {
          callsSimplexRev.push({ settings, text: fs.readFileSync(file).toString('latin1') });
        }
      },
      waitIdle: async () => {},
      log: () => {}
    }
  );
  assert.equal(resSimplexRev.ok, true, resSimplexRev.message);
  assert.equal(callsSimplexRev.length, 2);
  assert.equal(callsSimplexRev[0].settings, AutoPrint.COVER_SETTINGS);
  assert.equal(callsSimplexRev[1].settings, AutoPrint.COVER_SETTINGS);
  assert.match(callsSimplexRev[0].text, /Page 2\/2/, 'page 2 must print first so page 1 lands face-up on top');
  assert.match(callsSimplexRev[1].text, /Page 1\/2/, 'page 1 must print last so page 1 lands face-up on top');

  // 4-file -> 1-page simplex
  const calls4 = [];
  await AutoPrint.runCloudJob(
    makeRunnable(job4),
    { printer: 'HP', sumatra: 'SumatraPDF.exe', coverSheet: true },
    {
      fetchImpl,
      print: async (_cfg, file, settings) => {
        if (path.basename(file).startsWith('cover-')) calls4.push(settings);
      },
      waitIdle: async () => {},
      log: () => {}
    }
  );
  assert.deepEqual(calls4, [AutoPrint.COVER_SETTINGS]);

  // includeCoverSheet: false -> skip completely even when config.coverSheet: true
  let coverGenCalls = 0;
  const coverLogs = [];
  const resSkip = await AutoPrint.runCloudJob(
    makeRunnable(job4, { includeCoverSheet: false }),
    { printer: 'HP', sumatra: 'SumatraPDF.exe', coverSheet: true },
    {
      fetchImpl,
      print: async () => {},
      waitIdle: async () => {},
      createCover: async () => { coverGenCalls++; return Buffer.from('%PDF-1.4\n%%EOF\n'); },
      log: m => coverLogs.push(m)
    }
  );
  assert.equal(resSkip.ok, true);
  assert.equal(coverGenCalls, 0);
  assert.equal(resSkip.progress.coverStatus, 'skipped');
  assert.ok(coverLogs.some(l => l.includes('本单免封面直打，已跳过防混纸封面页')));

  // CLI smoke test: --test-cover --many --out <tmp>
  const tmpOut = path.join(os.tmpdir(), `milo-cli-cover-${Date.now()}.pdf`);
  try {
    execFileSync(process.execPath, [path.join(ROOT, 'print-helper/auto-print.cjs'), '--test-cover', '--many', '--out', tmpOut], { encoding: 'utf8' });
    const cliBytes = fs.readFileSync(tmpOut);
    assert.equal((await PDFDocument.load(cliBytes)).getPageCount(), 2);
  } finally {
    fs.rmSync(tmpOut, { force: true });
  }
});

test('4. Admin WXML button separation, outdated cloud function warning toast, live progress & dynamic 5s polling', async () => {
  const adminWxml = fs.readFileSync(path.join(ROOT, 'pages/admin/admin.wxml'), 'utf8');
  const outerMatches = [...adminWxml.matchAll(/<view\b[^>]*class="[^"]*\ba-print-pill\b(?!-)[^"]*"[^>]*>/g)];
  // 「打印中」订单的整单重发胶囊已换成「重新打印」按钮（见 test 10）；这里只校验仍存在的胶囊结构
  assert.ok(outerMatches.length >= 1, `expected >= 1 outer .a-print-pill wrappers, found ${outerMatches.length}`);
  for (const [tag] of outerMatches) {
    assert.equal(/\bbindtap=/.test(tag), false, `outer .a-print-pill must NOT have bindtap: ${tag}`);
    assert.equal(/\bcatchtap=/.test(tag), false, `outer .a-print-pill must NOT have catchtap: ${tag}`);
    assert.equal(/\bdata-cover=/.test(tag), false, `outer .a-print-pill must NOT have data-cover: ${tag}`);
  }
  const mainMatches = [...adminWxml.matchAll(/<view\b[^>]*class="[^"]*\ba-print-pill-main\b[^"]*"[^>]*>/g)];
  assert.equal(mainMatches.length, outerMatches.length);
  for (const [tag] of mainMatches) {
    assert.match(tag, /bindtap="sendToPrinter"/);
    assert.match(tag, /data-cover="1"/);
  }
  const skipMatches = [...adminWxml.matchAll(/<view\b[^>]*class="[^"]*\ba-print-pill-skip\b[^"]*"[^>]*>/g)];
  assert.equal(skipMatches.length, outerMatches.length);
  for (const [tag] of skipMatches) {
    assert.match(tag, /bindtap="sendToPrinter"/);
    assert.match(tag, /data-cover="0"/);
  }

  // Outdated cloud function warning toast test
  const toasts = [];
  let mockQueueResult = { code: 0, printJob: { status: 'queued' } }; // legacy response lacking includeCoverSheet: false
  const { instance: p, app } = load('pages/admin/admin.js', {
    showToast: o => toasts.push(o),
    cloud: {
      callFunction: async ({ data }) => {
        if (data.action === 'queuePrint') return { result: mockQueueResult };
        if (data.action === 'getPrinterStatus') return { result: { code: 0, configured: true, online: true, printerName: 'HP' } };
        if (data.action === 'queryStatistics') return { result: { code: 0, revenueCents: 0, completedCount: 0 } };
        return {
          result: {
            code: 0,
            hasMore: false,
            nextCursor: null,
            data: [{
              _id: 'ord_adm_1',
              status: 'pending',
              paymentMode: 'offline',
              quoteApprovedBy: 'auto',
              quoteStatus: 'approved',
              quoteVersion: 1,
              revision: 1,
              totalPriceCents: 30,
              createdAt: new Date().toISOString(),
              files: [{ id: 'f1', name: 'a.pdf', pages: 1, printPages: 1, copies: 1, color: false, doubleSided: false, priceCents: 30 }]
            }]
          }
        };
      }
    }
  });
  app.globalData.isAdmin = true;
  p.setData({ isAdmin: true });
  await p.loadOrders();
  await p.sendToPrinter(event({ id: 'ord_adm_1', cover: '0' }));
  assert.ok(toasts.some(t => t.title.includes('云函数 updateOrder 尚未更新，本次仍将附封面')), `unexpected toasts: ${JSON.stringify(toasts)}`);

  // Up-to-date backend confirms includeCoverSheet: false
  toasts.length = 0;
  mockQueueResult = { code: 0, printJob: { status: 'queued', includeCoverSheet: false } };
  await p.sendToPrinter(event({ id: 'ord_adm_1', cover: '0' }));
  assert.ok(toasts.some(t => /免封面/.test(t.title) && !/尚未更新/.test(t.title)));

  // Live progress formatting & per-file badges & dynamic polling interval
  const sampleOrders = [
    {
      _id: 'ord_p_1', status: 'processing', paymentMode: 'offline', quoteStatus: 'approved', createdAt: new Date().toISOString(),
      files: [
        { id: 'f1', name: 'a.pdf', pages: 2, printPages: 2, copies: 1, color: false, doubleSided: true },
        { id: 'f2', name: 'b.pdf', pages: 2, printPages: 2, copies: 1, color: false, doubleSided: true },
        { id: 'f3', name: 'c.pdf', pages: 2, printPages: 2, copies: 1, color: false, doubleSided: true },
        { id: 'f4', name: 'd.pdf', pages: 2, printPages: 2, copies: 1, color: false, doubleSided: true }
      ],
      printJob: {
        id: 'pj1', status: 'sent', includeCoverSheet: true,
        progress: {
          phase: 'printing', totalFiles: 4, completedFiles: 1, currentIndex: 1, currentFileId: 'f2', currentFileName: 'b.pdf', coverStatus: 'pending',
          files: [
            { index: 0, id: 'f1', name: 'a.pdf', status: 'done' },
            { index: 1, id: 'f2', name: 'b.pdf', status: 'printing' },
            { index: 2, id: 'f3', name: 'c.pdf', status: 'queued' },
            { index: 3, id: 'f4', name: 'd.pdf', status: 'failed' }
          ],
          updatedAt: new Date().toISOString()
        }
      }
    },
    {
      _id: 'ord_p_2', status: 'processing', paymentMode: 'offline', quoteStatus: 'approved', createdAt: new Date().toISOString(),
      files: [{ id: 'x1', name: 'x.pdf', pages: 2, printPages: 2, copies: 1, color: false, doubleSided: true }],
      printJob: { id: 'pj2', status: 'sent', includeCoverSheet: true, progress: { phase: 'cover', totalFiles: 1, completedFiles: 1, currentIndex: -1, currentFileId: '', currentFileName: '', coverStatus: 'printing', files: [{ index: 0, id: 'x1', name: 'x.pdf', status: 'done' }], updatedAt: new Date().toISOString() } }
    }
  ];
  const { instance: p2, app: app2 } = load('pages/admin/admin.js', {
    cloud: {
      callFunction: async ({ data }) => {
        if (data.action === 'queryAllOrders') return { result: { code: 0, hasMore: false, nextCursor: null, data: sampleOrders } };
        return { result: { code: 0 } };
      }
    }
  });
  app2.globalData.isAdmin = true;
  p2.setData({ isAdmin: true });
  assert.equal(p2._pollInterval(), 15000);
  await p2.loadOrders();
  assert.equal(p2._pollInterval(), 5000);
  const o1 = p2.data.orders[0];
  assert.equal(o1.printProgressPct, 25);
  assert.match(o1.printJobLabel, /1\/4.*b\.pdf/);
  assert.deepEqual(o1.files.map(f => f.printFileStatusLabel), ['已打印', '打印中', '等待中', '失败']);
  const o2 = p2.data.orders[1];
  assert.equal(o2.printProgressPct, 95);
  assert.match(o2.printJobLabel, /防混封面/);
  p.onHide();
  p2.onHide();
});

test('5. Backend query perf: updateOrder skips users collection for queryOwnOrders & own getOrder; Service.list owner fast-path preserves desc order & cursor', async () => {
  // Check updateOrder source order & mock db interception
  const updateIdxSrc = fs.readFileSync(path.join(ROOT, 'cloudfunctions/updateOrder/index.js'), 'utf8');
  const posOwn = updateIdxSrc.indexOf("action === 'queryOwnOrders'");
  const posUsers = updateIdxSrc.lastIndexOf("db.collection('users')");
  assert.ok(posOwn > 0 && posUsers > posOwn, 'queryOwnOrders must execute before querying users collection');

  let usersQueries = 0;
  const mockOrders = [
    { _id: 'ord_aaa111', _openid: 'stu1', status: 'pending', createdAt: new Date('2026-12-10T10:00:00Z'), files: [], totalPriceCents: 30 },
    { _id: 'ord_bbb222', _openid: 'stu1', status: 'ready', createdAt: new Date('2026-12-12T10:00:00Z'), files: [], totalPriceCents: 60 },
    { _id: 'ord_ccc333', _openid: 'stu1', status: 'delivered', createdAt: new Date('2026-12-12T10:00:00Z'), files: [], totalPriceCents: 90 },
    { _id: 'ord_other1', _openid: 'stu2', status: 'pending', createdAt: new Date('2026-12-13T10:00:00Z'), files: [], totalPriceCents: 30 }
  ];
  const makeDb = () => ({
    command: { lt: v => ({ $lt: v }), lte: v => ({ $lte: v }) },
    collection(name) {
      if (name === 'settings') {
        return {
          doc: id => ({
            async get() {
              if (id === 'stations') {
                return {
                  data: {
                    items: [
                      { id: 's1', code: '1', name: '1号打印点', managerName: '一号负责人', managerAvatar: 'https://example.com/a1.png', managerWechat: 'm1', open: true, enabled: true },
                      { id: 's2', code: '2', name: '2号打印点', managerName: '二号负责人', managerAvatar: 'https://example.com/a2.png', managerWechat: 'm2', open: true, enabled: true }
                    ]
                  }
                };
              }
              return { data: null };
            }
          })
        };
      }
      if (name === 'users') {
        usersQueries++;
        const allUsers = [{ _openid: 'boss', role: 'admin' }];
        return { where: cond => ({ get: async () => ({ data: allUsers.filter(u => !cond || !cond._openid || u._openid === cond._openid) }) }) };
      }
      if (name === 'orders') {
        const makeQ = (rows) => ({
          where(cond) {
            let next = rows.slice();
            if (cond._openid) next = next.filter(r => r._openid === cond._openid);
            if (cond._id && cond._id.$lt) next = next.filter(r => r._id < cond._id.$lt);
            if (cond._id && cond._id.$lte) next = next.filter(r => r._id <= cond._id.$lte);
            return makeQ(next);
          },
          orderBy(field, dir) {
            const next = rows.slice().sort((a, b) => (dir === 'desc' ? (b[field] > a[field] ? 1 : -1) : (a[field] > b[field] ? 1 : -1)));
            return makeQ(next);
          },
          limit(n) { return makeQ(rows.slice(0, n)); },
          async get() { return { data: rows.map(r => structuredClone(r)) }; }
        });
        return {
          ...makeQ(mockOrders),
          doc: id => ({ async get() { const d = mockOrders.find(r => r._id === id); return { data: d ? structuredClone(d) : null }; } })
        };
      }
      throw new Error('unexpected collection ' + name);
    }
  });

  // Load updateOrder/index.js with intercepted wx-server-sdk
  let currentOpenid = 'stu1';
  const db = makeDb();
  const fnPath = path.join(ROOT, 'cloudfunctions/updateOrder/index.js');
  const localReq = createRequire(fnPath);
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(fnPath, 'utf8'), {
    module: mod,
    exports: mod.exports,
    require: id => id === 'wx-server-sdk' ? {
      DYNAMIC_CURRENT_ENV: 'test',
      init() {},
      database: () => db,
      getWXContext: () => ({ OPENID: currentOpenid }),
      openapi: { subscribeMessage: { send: async () => {} } }
    } : localReq(id),
    console, process, Date, Buffer
  }, { filename: fnPath });

  const rOwn = await mod.exports.main({ action: 'queryOwnOrders', data: { limit: 2 } });
  assert.equal(rOwn.code, 0);
  assert.equal(usersQueries, 0, 'queryOwnOrders MUST skip users query');
  // Sorted by createdAt desc, then _id desc: ord_ccc333, ord_bbb222
  assert.deepEqual(rOwn.data.map(o => o._id), ['ord_ccc333', 'ord_bbb222']);
  assert.equal(rOwn.hasMore, true);

  const rPage2 = await mod.exports.main({ action: 'queryOwnOrders', data: { limit: 2, cursor: rOwn.nextCursor } });
  assert.equal(rPage2.code, 0);
  assert.equal(usersQueries, 0);
  assert.deepEqual(rPage2.data.map(o => o._id), ['ord_aaa111']);
  assert.equal(rPage2.hasMore, false);

  const rCode = await Service.list(db, { orderCode: 'BBB222' }, 'stu1');
  assert.deepEqual(rCode.data.map(o => o._id), ['ord_bbb222']);

  const rGetOwn = await mod.exports.main({ action: 'getOrder', orderId: 'ord_aaa111' });
  assert.equal(rGetOwn.code, 0);
  assert.equal(usersQueries, 0, 'own getOrder MUST skip users query');

  const rGetOther = await mod.exports.main({ action: 'getOrder', orderId: 'ord_other1' });
  assert.equal(rGetOther.code, -1);
  assert.equal(usersQueries, 1, 'cross-user getOrder must check users collection for admin role');
});

test('6. Mini-program OrderCache hydration, app.js prefetch, mine onReady fix, TabBar diff-gating, and live progress across orders/order-detail/mine', async () => {
  // Verify WXML hooks exist（2026-12-18 简化：顾客端去掉重复绿色进度条，保留 4 步进度轴与单文件+多文件提示）
  const ordersWxml = fs.readFileSync(path.join(ROOT, 'pages/orders/orders.wxml'), 'utf8');
  assert.doesNotMatch(ordersWxml, /class="o-prog/);
  assert.match(ordersWxml, /点击查看更多/);
  const detailWxml = fs.readFileSync(path.join(ROOT, 'pages/order-detail/order-detail.wxml'), 'utf8');
  assert.doesNotMatch(detailWxml, /class="d-prog/);
  assert.match(detailWxml, /milo-stepper/);
  const tplWxml = fs.readFileSync(path.join(ROOT, 'components/milo-order-flow/templates.wxml'), 'utf8');
  assert.match(tplWxml, /item\.printStatusLabel/);
  const mineWxml = fs.readFileSync(path.join(ROOT, 'pages/mine/mine.wxml'), 'utf8');
  assert.doesNotMatch(mineWxml, /class="m-prog-track"/);
  assert.match(mineWxml, /点击查看更多/);

  const rawProcessingOrder = {
    _id: 'ord_cust_99',
    status: 'processing',
    pickupMode: 'pickup',
    createdAt: new Date().toISOString(),
    totalPriceCents: 120,
    files: [
      { id: 'f1', name: '01-讲义.pdf', pages: 4, printPages: 4, copies: 1, color: false, doubleSided: true },
      { id: 'f2', name: '02-习题.pdf', pages: 4, printPages: 4, copies: 1, color: false, doubleSided: true },
      { id: 'f3', name: '03-答案.pdf', pages: 4, printPages: 4, copies: 1, color: false, doubleSided: true },
      { id: 'f4', name: '04-附录.pdf', pages: 4, printPages: 4, copies: 1, color: false, doubleSided: true }
    ],
    printJob: {
      id: 'pj_c1', status: 'sent', includeCoverSheet: true,
      progress: {
        phase: 'printing', totalFiles: 4, completedFiles: 2, currentIndex: 2, currentFileId: 'f3', currentFileName: '03-答案.pdf', coverStatus: 'pending',
        files: [
          { index: 0, id: 'f1', name: '01-讲义.pdf', status: 'done' },
          { index: 1, id: 'f2', name: '02-习题.pdf', status: 'done' },
          { index: 2, id: 'f3', name: '03-答案.pdf', status: 'printing' },
          { index: 3, id: 'f4', name: '04-附录.pdf', status: 'failed' }
        ],
        updatedAt: new Date().toISOString()
      }
    }
  };

  // app.js prefetch populates OrderCache without blocking _notifyReady
  const storage = {};
  const sharedGetStorage = k => storage[k];
  const sharedSetStorage = (k, v) => { storage[k] = structuredClone(v); };
  const sharedRemoveStorage = k => { delete storage[k]; };
  let appDef = null;
  let readyFiredBeforePrefetch = false;
  let prefetchResolved = false;
  const appPath = path.join(ROOT, 'app.js');
  const appWx = {
    getStorageSync: sharedGetStorage,
    setStorageSync: sharedSetStorage,
    removeStorageSync: sharedRemoveStorage,
    cloud: {
      init() {},
      callFunction(opts) {
        if (opts.name === 'login') {
          opts.success({ result: { openid: 'stu_cache_1', userInfo: { nickname: '阿明' }, isAdmin: false } });
          return;
        }
        return new Promise(resolve => setImmediate(() => {
          prefetchResolved = true;
          if (opts.name === 'updateOrder') resolve({ result: { code: 0, data: [rawProcessingOrder], hasMore: false, nextCursor: null } });
          else if (opts.name === 'getShopStatus') resolve({ result: { code: 0, open: false } });
          else resolve({ result: { code: 0 } });
        }));
      }
    }
  };
  vm.runInNewContext(fs.readFileSync(appPath, 'utf8'), {
    require: createRequire(appPath),
    App: obj => { appDef = obj; },
    wx: appWx,
    console, Date, Promise, setTimeout, clearTimeout
  }, { filename: appPath });
  const appInst = { ...appDef, globalData: structuredClone(appDef.globalData), _readyCallbacks: [] };
  appInst.onReady(() => { readyFiredBeforePrefetch = !prefetchResolved; });
  appInst.onLaunch();
  assert.equal(readyFiredBeforePrefetch, true, '_notifyReady must fire before prefetch completes');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(prefetchResolved, true);
  assert.equal(OrderCache.getOwnOrders(appWx, 'stu_cache_1').data.length, 1);
  assert.deepEqual({ open: OrderCache.getShopStatus(appWx).open, known: OrderCache.getShopStatus(appWx).known }, { open: false, known: true });

  // Orders page: instant 0ms hydration from OrderCache (no cloud call yet!)
  let ordersCloudCalls = 0;
  const ordersPage = load('pages/orders/orders.js', {
    getStorageSync: sharedGetStorage,
    setStorageSync: sharedSetStorage,
    removeStorageSync: sharedRemoveStorage,
    cloud: { callFunction: async () => { ordersCloudCalls++; return { result: { code: 0, data: [rawProcessingOrder], hasMore: false } }; } }
  });
  ordersPage.app.globalData.openid = 'stu_cache_1';
  let setDataCount = 0;
  const origSetData = ordersPage.instance.setData.bind(ordersPage.instance);
  ordersPage.instance.setData = (patch, cb) => { setDataCount++; return origSetData(patch, cb); };
  ordersPage.instance.onLoad();
  assert.equal(ordersCloudCalls, 0, 'hydration must happen before any cloud call');
  assert.equal(ordersPage.instance.data.loading, false);
  assert.equal(ordersPage.instance.data.orders.length, 1);
  assert.equal(ordersPage.instance.data.visibleOrders.length, 1);
  assert.equal(setDataCount, 1, 'hydration should batch into 1 setData call');
  const fo = ordersPage.instance.data.orders[0];
  assert.equal(fo.printProgress.active, true);
  assert.equal(fo.printProgress.pct, 50);
  assert.match(fo.printProgress.label, /2\/4.*03-答案\.pdf/);
  assert.deepEqual(fo.files.map(f => f.printStatusLabel), ['已打印', '已打印', '打印中', '失败']);
  assert.equal(ordersPage.instance._pollInterval(), 5000);
  ordersPage.instance.onHide();

  // Order detail: _pollInterval and progress formatting
  const detailPage = load('pages/order-detail/order-detail.js', {
    getStorageSync: sharedGetStorage,
    setStorageSync: sharedSetStorage,
    removeStorageSync: sharedRemoveStorage
  });
  const dFormatted = detailPage.instance.formatOrder(rawProcessingOrder);
  detailPage.instance.setData({ order: dFormatted });
  assert.equal(detailPage.instance._pollInterval(), 5000);
  assert.equal(dFormatted.printProgress.coverNote, '印完正文后将附防混纸封面页');
  // P1-2: partial / cover-only reprint hides status badges on files outside printJob.fileIds
  const custThree = rawProcessingOrder.files.slice(0, 3);
  const custSubset = detailPage.instance.formatOrder({
    ...rawProcessingOrder, files: custThree,
    printJob: { id: 'pj_cs', status: 'failed', includeCoverSheet: false, reprint: true, fileIds: ['f2', 'f3'], progress: { phase: 'failed', totalFiles: 2, completedFiles: 1, currentIndex: 1, coverStatus: 'skipped', files: [{ index: 0, id: 'f2', name: '02-习题.pdf', status: 'done' }, { index: 1, id: 'f3', name: '03-答案.pdf', status: 'failed' }] } }
  });
  assert.deepEqual(custSubset.files.map(f => f.printStatusLabel), ['', '已打印', '失败']);
  const custCoverOnly = detailPage.instance.formatOrder({
    ...rawProcessingOrder, status: 'ready', files: custThree,
    printJob: { id: 'pj_cc', status: 'printed', includeCoverSheet: true, reprint: true, fileIds: [], progress: { phase: 'done', totalFiles: 0, completedFiles: 0, currentIndex: -1, coverStatus: 'done', files: [] } }
  });
  assert.deepEqual(custCoverOnly.files.map(f => f.printStatusLabel), ['', '', '']);
  // Cancelled orders / cancelled printJob hide stale progress bars and per-file status badges
  const staleFilesProg = [{ index: 0, id: 'f1', name: '01-讲义.pdf', status: 'done' }, { index: 1, id: 'f2', name: '02-习题.pdf', status: 'printing' }, { index: 2, id: 'f3', name: '03-答案.pdf', status: 'queued' }];
  for (const pjCase of [
    { status: 'cancelled', printJob: { id: 'pj_cq', status: 'queued', progress: { phase: 'queued', totalFiles: 3, completedFiles: 0, files: staleFilesProg } } },
    { status: 'cancelled', printJob: { id: 'pj_cs2', status: 'sent', alert: { code: 'paperjam', label: '卡纸' }, progress: { phase: 'printing', totalFiles: 3, completedFiles: 1, files: staleFilesProg } } },
    { status: 'cancelled', printJob: { id: 'pj_cc2', status: 'cancelled', progress: { phase: 'cancelled', totalFiles: 3, completedFiles: 1, files: staleFilesProg } } },
    { status: 'cancelled', printJob: { id: 'pj_cp', status: 'printed', progress: { phase: 'done', totalFiles: 3, completedFiles: 3, files: staleFilesProg } } },
    { status: 'processing', printJob: { id: 'pj_pc', status: 'cancelled', progress: { phase: 'cancelled', totalFiles: 3, completedFiles: 1, files: staleFilesProg } } }
  ]) {
    const cf = detailPage.instance.formatOrder({ ...rawProcessingOrder, files: custThree, ...pjCase });
    assert.deepEqual(cf.files.map(f => f.printStatusLabel), ['', '', '']);
    assert.equal(cf.printProgress.active, false);
    assert.equal(cf.printProgress.completed, false);
  }

  // Completed (ready + printed) keeps 100% progress summary visible for customer (Plan A)
  const rawReadyOrder = {
    ...rawProcessingOrder,
    status: 'ready',
    printJob: {
      ...rawProcessingOrder.printJob,
      status: 'printed',
      progress: {
        ...rawProcessingOrder.printJob.progress,
        phase: 'done',
        completedFiles: 4,
        currentIndex: -1,
        currentFileName: '',
        coverStatus: 'done',
        files: rawProcessingOrder.files.map((f, index) => ({ index, id: f.id, name: f.name, status: 'done' }))
      }
    }
  };
  const dReady = detailPage.instance.formatOrder(rawReadyOrder);
  assert.equal(dReady.printProgress.active, false);
  assert.equal(dReady.printProgress.completed, true);
  assert.equal(dReady.printProgress.pct, 100);
  assert.match(dReady.printProgress.label, /全部 4\/4/);

  // Mine page: instant cache hydration + onReady async startup fix + cache skip rules
  let mineOrderCalls = 0, mineShopCalls = 0;
  const minePage = load('pages/mine/mine.js', {
    getStorageSync: sharedGetStorage,
    setStorageSync: sharedSetStorage,
    removeStorageSync: sharedRemoveStorage,
    cloud: {
      callFunction: async ({ name }) => {
        if (name === 'updateOrder') { mineOrderCalls++; return { result: { code: 0, data: [{ _id: 'ord_done_1', status: 'delivered', files: [] }], hasMore: false } }; }
        if (name === 'getShopStatus') { mineShopCalls++; return { result: { code: 0, open: true } }; }
        return { result: { code: 0 } };
      }
    }
  });
  minePage.app.globalData.openid = 'stu_cache_1';
  minePage.instance.onLoad();
  assert.equal(minePage.instance.data.mineCounts.printing, 1);
  assert.equal(minePage.instance.data.mineCurrentOrder.printProgressPct, 50);
  assert.match(minePage.instance.data.mineCurrentOrder.printProgressLabel, /2\/4.*03-答案\.pdf/);
  assert.equal(minePage.instance.data.shopClosed, true);
  assert.equal(minePage.instance.data.shopStatusKnown, true);

  // Fresh shopStatus (<30s) skips cloud call; processing order STILL refreshes loadMineOrders
  await minePage.instance.checkShopStatus({ useCache: true });
  assert.equal(mineShopCalls, 0, 'fresh shopStatus cache should skip redundant cloud call');
  await minePage.instance.loadMineOrders();
  assert.equal(mineOrderCalls, 1, 'processing order must NOT skip refresh');
  // Now cache holds only delivered order (no processing) -> second loadMineOrders skips cloud call
  await minePage.instance.loadMineOrders();
  assert.equal(mineOrderCalls, 1, 'fresh non-processing cache (<8s) should skip redundant cloud call');

  // Mine async onReady startup fix (tapping Mine before login completes)
  let asyncReadyCb = null;
  let asyncMineCalls = 0;
  const freshStorage = {};
  const mineAsync = load('pages/mine/mine.js', {
    getStorageSync: k => freshStorage[k],
    setStorageSync: (k, v) => { freshStorage[k] = v; },
    removeStorageSync: k => { delete freshStorage[k]; },
    cloud: {
      callFunction: async ({ name }) => {
        if (name === 'updateOrder') { asyncMineCalls++; return { result: { code: 0, data: [{ _id: 'ord_r1', status: 'ready', files: [{ name: 'r.pdf', pages: 1 }] }], hasMore: false } }; }
        return { result: { code: 0, open: true } };
      }
    }
  });
  mineAsync.app.globalData.openid = '';
  mineAsync.app.onReady = cb => { asyncReadyCb = cb; };
  mineAsync.instance.onLoad();
  assert.equal(asyncMineCalls, 0);
  mineAsync.app.globalData.openid = 'stu_async_1';
  asyncReadyCb(mineAsync.app.globalData);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(asyncMineCalls, 1, 'mine must load orders once async app.onReady resolves');
  assert.equal(mineAsync.instance.data.mineCounts.ready, 1);

  // custom-tab-bar diff-gating skips redundant setData
  const pageStub = { route: 'pages/orders/orders', data: {} };
  const tb = load('custom-tab-bar/index.js', {}, { getCurrentPages: () => [pageStub] });
  tb.app.globalData.isAdmin = false;
  let tbSetCalls = 0;
  const origTbSet = tb.instance.setData.bind(tb.instance);
  tb.instance.setData = (patch, cb) => { tbSetCalls++; return origTbSet(patch, cb); };
  tb.instance.updateTabBar();
  assert.equal(tbSetCalls, 1);
  tb.instance.updateTabBar();
  assert.equal(tbSetCalls, 1, 'unchanged TabBar state must skip redundant setData');

  // OrderCache invalidation on order creation AND order-detail mutation (submitAction)
  OrderCache.setOwnOrders(appWx, 'stu_cache_1', { data: [rawProcessingOrder] });
  assert.ok(OrderCache.getOwnOrders(appWx, 'stu_cache_1'));
  const homePage = load('pages/home/home.js', {
    getStorageSync: sharedGetStorage,
    setStorageSync: sharedSetStorage,
    removeStorageSync: sharedRemoveStorage,
    navigateTo() {},
    showToast() {}
  });
  homePage.app.globalData.openid = 'stu_cache_1';
  homePage.instance.applyRequestResult({ code: 0, state: 'succeeded', orderId: 'ord_new_1' });
  assert.equal(OrderCache.getOwnOrders(appWx, 'stu_cache_1'), null, 'creating an order must invalidate ownOrders cache');

  // order-detail submitAction clears ownOrders cache
  OrderCache.setOwnOrders(appWx, 'stu_cache_1', { data: [rawProcessingOrder] });
  const detailMut = load('pages/order-detail/order-detail.js', {
    getStorageSync: sharedGetStorage,
    setStorageSync: sharedSetStorage,
    removeStorageSync: sharedRemoveStorage,
    showToast() {},
    cloud: {
      callFunction: async ({ data }) => {
        if (data.action === 'getOrder') return { result: { code: 0, order: { ...rawProcessingOrder, status: 'cancelled' } } };
        return { result: { code: 0, order: { ...rawProcessingOrder, status: 'cancelled' }, message: '已取消' } };
      }
    }
  });
  detailMut.app.globalData.openid = 'stu_cache_1';
  detailMut.instance._orderId = rawProcessingOrder._id;
  detailMut.instance.setData({
    actionDraft: {
      orderId: rawProcessingOrder._id,
      action: 'userCancelOrder',
      operationId: 'op_cancel_test_01',
      expectedRevision: 0,
      expectedQuoteVersion: 1,
      fields: [],
      pending: false
    }
  });
  await detailMut.instance.submitAction();
  assert.equal(OrderCache.getOwnOrders(appWx, 'stu_cache_1'), null, 'mutating an order on order-detail must invalidate ownOrders cache');
  detailMut.instance.onHide();
});

test('7. Admin-web live per-file progress bar, per-file status badges, outdated backend warning & dynamic 4s polling', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'admin-web/index.html'), 'utf8');
  assert.ok(html.includes('方案 B 极简防混封面'));
  assert.ok(html.includes('逐文件实时打印进度队列'));

  const w = web();
  const baseOrder = {
    _id: 'ord_web_prog_1',
    status: 'processing',
    paymentMode: 'offline',
    quoteStatus: 'approved',
    quoteVersion: 1,
    revision: 2,
    totalPriceCents: 120,
    totalPrice: 1.2,
    createdAt: new Date().toISOString(),
    customer: { nickname: '小林' },
    capabilities: { canAdvance: true },
    files: [
      { id: 'f1', name: '01-done.pdf', pages: 2, printPages: 2, copies: 1, color: false, doubleSided: true },
      { id: 'f2', name: '02-active.pdf', pages: 2, printPages: 2, copies: 1, color: false, doubleSided: true },
      { id: 'f3', name: '03-wait.pdf', pages: 2, printPages: 2, copies: 1, color: false, doubleSided: true },
      { id: 'f4', name: '04-err.pdf', pages: 2, printPages: 2, copies: 1, color: false, doubleSided: true }
    ]
  };
  w.ctx.testOrder = baseOrder;

  // 1-arg compat: queued with cover / without cover
  const qHtml = w.ev("renderPrintJobBar({ status: 'queued', includeCoverSheet: false, progress: { totalFiles: 4, completedFiles: 0 } })");
  assert.match(qHtml, /4 个文件/);
  assert.match(qHtml, /免封面/);

  // downloading (6%)
  const dlHtml = w.ev("renderPrintJobBar({ status: 'sent', progress: { phase: 'downloading', totalFiles: 4, completedFiles: 0 } })");
  assert.match(dlHtml, /6%/);
  assert.match(dlHtml, /print-progress-track/);

  // printing (25%)
  const printJob = {
    id: 'pj_w1',
    status: 'sent',
    includeCoverSheet: true,
    printerName: 'HP 728',
    progress: {
      phase: 'printing',
      totalFiles: 4,
      completedFiles: 1,
      currentIndex: 1,
      currentFileId: 'f2',
      currentFileName: '02-active.pdf',
      coverStatus: 'pending',
      files: [
        { index: 0, id: 'f1', name: '01-done.pdf', status: 'done' },
        { index: 1, id: 'f2', name: '02-active.pdf', status: 'printing' },
        { index: 2, id: 'f3', name: '03-wait.pdf', status: 'queued' },
        { index: 3, id: 'f4', name: '04-err.pdf', status: 'failed' }
      ],
      updatedAt: new Date().toISOString()
    }
  };
  w.ctx.testOrder.printJob = printJob;
  const pHtml = w.ev('renderPrintJobBar(testOrder.printJob, testOrder)');
  assert.match(pHtml, /25%/);
  assert.match(pHtml, /02-active\.pdf/);
  assert.match(pHtml, /print-progress-fill/);

  // cover (95%)
  const cHtml = w.ev("renderPrintJobBar({ status: 'sent', progress: { phase: 'cover', totalFiles: 4, completedFiles: 4 } })");
  assert.match(cHtml, /95%/);
  assert.match(cHtml, /封面页/);

  // printed (100% Plan A completion bar)
  const doneHtml = w.ev("renderPrintJobBar({ status: 'printed', includeCoverSheet: true, printerName: 'HP 728', progress: { phase: 'done', totalFiles: 4, completedFiles: 4 } })");
  assert.match(doneHtml, /is-success is-progress/);
  assert.match(doneHtml, /100%/);
  assert.match(doneHtml, /全部 4\/4/);

  // failed with partial count
  const fHtml = w.ev("renderPrintJobBar({ status: 'failed', message: '缺纸', progress: { phase: 'failed', totalFiles: 4, completedFiles: 2, currentFileName: '03-wait.pdf' } })");
  assert.match(fHtml, /2\/4/);
  assert.match(fHtml, /缺纸/);

  // Order card renders per-file status pills + compact badge
  const cardHtml = w.ev('renderOrderCard(testOrder, 0, false)');
  assert.match(cardHtml, /已打印/);
  assert.match(cardHtml, /正在打印/);
  assert.match(cardHtml, /排队中/);
  assert.match(cardHtml, /打印失败/);

  const badgeHtml = w.ev('renderCompactPrintBadge(testOrder)');
  assert.match(badgeHtml, /已印 1\/4/);
  assert.match(badgeHtml, /02-active\.pdf/);

  // Outdated backend warning in queuePrintOrder(id, false)
  w.ev(`
    globalThis.toasts = [];
    showToast = (msg, tone) => toasts.push({ msg, tone });
    orders = [testOrder];
    busyActionId = '';
    callAdminApi = async () => ({ code: 0, printJob: { status: 'queued' } });
    loadOrders = async () => {};
  `);
  await w.ev("queuePrintOrder('ord_web_prog_1', false)");
  const toasts = w.ev('toasts');
  assert.ok(toasts.some(t => t.msg.includes('云函数 adminApi 尚未更新，本次仍将附防混封面') && t.tone === 'warning'), JSON.stringify(toasts));

  // Dynamic 4s polling when active print order exists, IDLE_POLL_MS (45s) when idle or blocked by edit
  const idleMs = w.ev('IDLE_POLL_MS');
  assert.equal(idleMs, 45000);
  w.ev('orders = [testOrder]; pricingDraft = null; financeDraft = null; openLocalModals.clear();');
  assert.equal(w.ev('desiredPollIntervalMs()'), 4000);
  w.ev('pricingDraft = { orderId: "ord_web_prog_1" };');
  assert.equal(w.ev('desiredPollIntervalMs()'), idleMs);
  w.ev('pricingDraft = null; orders = [{ _id: "idle_1", status: "ready", printJob: { status: "printed" } }];');
  assert.equal(w.ev('desiredPollIntervalMs()'), idleMs);
});

test('8. Print helper: printer alert detection, stop without the cover sheet, heartbeat while paused, resume or give up', async () => {
  const probe = over => JSON.stringify({ count: 1, printerState: 0, detectedError: 0, workOffline: false, jobs: [{ id: 1, status: 'Normal', printed: 0, total: 3 }], ...over });
  const st = over => JSON.parse(probe(over));
  // Windows reports errors through three signals plus job status text; the most specific code wins, consumable warnings stay separate
  assert.equal(AutoPrint.classifyPrinterState(st({ printerState: 8 })).alert, 'paperjam');
  assert.equal(AutoPrint.classifyPrinterState(st({ detectedError: 4 })).alert, 'paperout');
  assert.equal(AutoPrint.classifyPrinterState(st({ detectedError: 6 })).alert, 'notoner');
  assert.equal(AutoPrint.classifyPrinterState(st({ detectedError: 7 })).alert, 'dooropen');
  assert.equal(AutoPrint.classifyPrinterState(st({ workOffline: true })).alert, 'offline');
  assert.equal(AutoPrint.classifyPrinterState(st({ jobs: [{ id: 1, status: 'Paper Out, Error', printed: 0, total: 3 }] })).alert, 'paperout');
  assert.equal(AutoPrint.classifyPrinterState(st({ printerState: 0x2 | 0x400000 })).alert, 'dooropen');
  const warn = AutoPrint.classifyPrinterState(st({ detectedError: 3, jobs: [{ id: 1, status: 'Toner Low', printed: 1, total: 3 }] }));
  assert.equal(warn.alert, null);
  assert.deepEqual(warn.warnings.sort(), ['lowpaper', 'lowtoner']);
  assert.equal(AutoPrint.classifyPrinterState(st({})).alert, null);
  // Probe output parsing: the old numeric-only output still works; a single job object is normalized to a list
  assert.deepEqual(AutoPrint.parsePrinterState('2\n'), { count: 2, printerState: null, detectedError: null, workOffline: false, jobs: [] });
  assert.equal(AutoPrint.parsePrinterState(probe({ jobs: { id: 7, status: 'Error', printed: 2, total: 5 } })).jobs[0].id, 7);
  assert.equal(AutoPrint.parsePrinterState('not json'), null);
  // The printer name only travels through the environment variable; the command itself stays ASCII
  assert.ok(AutoPrint.PRINTER_STATE_PS.includes('$env:MILO_PRINTER'));
  assert.ok(!/[^\x00-\x7F]/.test(AutoPrint.PRINTER_STATE_PS));
  assert.deepEqual(AutoPrint.ALERT_CODES, ['paperjam', 'paperout', 'notoner', 'dooropen', 'offline', 'userintervention', 'service', 'binfull', 'paused', 'error', 'stalled']);

  // waitPrinterIdle with an injected clock (each poll advances 5 s; the last output repeats)
  const idleOut = JSON.stringify({ count: 0, printerState: 0, detectedError: 0, workOffline: false, jobs: [] });
  const moving = printed => JSON.stringify({ count: 1, printerState: 0, detectedError: 0, workOffline: false, jobs: [{ id: 1, status: 'Printing', printed, total: 20 }] });
  const jammed = JSON.stringify({ count: 1, printerState: 8, detectedError: 8, workOffline: false, jobs: [{ id: 1, status: 'Error', printed: 0, total: 20 }] });
  const stuck = JSON.stringify({ count: 1, printerState: 0, detectedError: 0, workOffline: false, jobs: [{ id: 1, status: 'Printing', printed: 0, total: 3 }] });
  const replay = outputs => { const list = [...outputs]; return (exe, args, opts, cb) => cb(null, list.length > 1 ? list.shift() : list[0]); };
  const mkClock = start => { let t = start; return { now: () => t, sleep: async ms => { t += ms; } }; };
  const wait = (outputs, clock, opts = {}) => {
    const events = { alerts: [], beats: [] };
    return AutoPrint.waitPrinterIdle({ printer: 'HP', stallSeconds: 60 }, { name: 'b.pdf', index: 1, sheets: 2 }, () => {}, replay(outputs), {
      platform: 'win32', settleMs: 0, pollMs: 5000, heartbeatMs: 60000, now: clock.now, sleep: clock.sleep,
      onAlert: a => events.alerts.push(a ? a.code : null), onHeartbeat: a => events.beats.push(a ? a.code : null), ...opts
    }).then(res => ({ res, events }));
  };
  // a) explicit jam: alert raised once, heartbeat every minute while paused, auto-resumes when paper moves again
  let clock = mkClock(1000000);
  let { res, events } = await wait([moving(0), ...Array(20).fill(jammed), ...Array(40).fill(0).map((_, i) => moving(i + 1)), idleOut], clock, { alertWaitMs: 5 * 60000 });
  assert.equal(res.timedOut, false);
  assert.deepEqual(events.alerts, ['paperjam', null]);
  assert.equal(events.beats[0], 'paperjam');
  assert.ok(events.beats.includes(null));
  // b) the driver reports page counts but they stop: "stalled" after the adaptive threshold, gives up at alertWait with the alert
  ({ res, events } = await wait([moving(1), moving(2)], mkClock(2000000), { alertWaitMs: 2 * 60000 }));
  assert.equal(res.timedOut, true);
  assert.equal(res.alert.code, 'stalled');
  assert.deepEqual(events.alerts, ['stalled']);
  // c) the driver reports no page counts: falls back to the expected print time (maxWait + stall) before calling it stalled
  clock = mkClock(3000000);
  ({ res, events } = await wait([stuck], clock, { maxWaitMs: 10000, stallMs: 20000, alertWaitMs: 30000 }));
  assert.equal(res.timedOut, true);
  assert.equal(res.alert.code, 'stalled');
  assert.deepEqual(events.alerts, ['stalled']);
  assert.equal(clock.now() - 3000000, 60000);
  // d) an explicit jam that lasts past the 15 s confirm window and then clears as the queue drains
  ({ res, events } = await wait([jammed, jammed, jammed, jammed, idleOut], mkClock(4000000), { alertWaitMs: 60000 }));
  assert.equal(res.timedOut, false);
  assert.equal(res.recovered, 'paperjam');
  assert.deepEqual(events.alerts, ['paperjam', null]);
  // e) not Windows / no printer configured: skipped, never waits
  assert.equal((await AutoPrint.waitPrinterIdle({}, {}, () => {}, replay([jammed]), { platform: 'darwin' })).skipped, true);
  assert.equal((await AutoPrint.waitPrinterIdle({ printer: '' }, {}, () => {}, replay([jammed]), { platform: 'win32' })).skipped, true);
  // f) reduced sensitivity: brief jam (< 15 s) and brief vague error (< 30 s) never false-alarm
  const softErr = printed => JSON.stringify({ count: 1, printerState: 2, detectedError: 0, workOffline: false, jobs: [{ id: 1, status: 'Error', printed, total: 20 }] });
  ({ res, events } = await wait([jammed, jammed, moving(1), idleOut], mkClock(4100000)));
  assert.equal(res.timedOut, false);
  assert.deepEqual(events.alerts, []);
  ({ res, events } = await wait([softErr(0), softErr(0), softErr(0), softErr(0), softErr(0), moving(1), idleOut], mkClock(4200000)));
  assert.equal(res.timedOut, false);
  assert.deepEqual(events.alerts, []);
  // g) vague error bit while pages keep advancing never alarms
  ({ res, events } = await wait([
    moving(1), softErr(1), softErr(1), softErr(2), softErr(2), softErr(2), softErr(3), softErr(3), softErr(4), idleOut
  ], mkClock(4300000)));
  assert.equal(res.timedOut, false);
  assert.deepEqual(events.alerts, []);
  // h) persistent vague error with no page movement alarms at 30 s and recovers once pages move again
  ({ res, events } = await wait([...Array(8).fill(softErr(1)), softErr(2), idleOut], mkClock(4400000), { alertWaitMs: 2 * 60000 }));
  assert.equal(res.timedOut, false);
  assert.deepEqual(events.alerts, ['error', null]);
  // i) default stall threshold is 180 s (3 min): a 100 s slow page does NOT false-alarm; 180 s+ does
  const slowClock = mkClock(4500000);
  const slowEvents = [];
  const slowRes = await AutoPrint.waitPrinterIdle({ printer: 'HP' }, { name: 'big.pdf', index: 0, sheets: 10 }, () => {}, replay([moving(1), ...Array(20).fill(moving(1)), moving(2), idleOut]), {
    platform: 'win32', settleMs: 0, pollMs: 5000, now: slowClock.now, sleep: slowClock.sleep,
    onAlert: a => slowEvents.push(a ? a.code : null)
  });
  assert.equal(slowRes.timedOut, false);
  assert.deepEqual(slowEvents, []);
  const stuckClock = mkClock(4600000);
  const stuckRes = await AutoPrint.waitPrinterIdle({ printer: 'HP' }, { name: 'big.pdf', index: 0, sheets: 2 }, () => {}, replay([moving(1)]), {
    platform: 'win32', settleMs: 0, pollMs: 5000, alertWaitMs: 60000, now: stuckClock.now, sleep: stuckClock.sleep
  });
  assert.equal(stuckRes.timedOut, true);
  assert.equal(stuckRes.alert.code, 'stalled');
  assert.equal(stuckClock.now() - 4600000, 180000 + 60000);

  // runCloudJob: the spooler reports a jam right after the 2nd file is sent -> stops there; the 3rd file and the cover sheet are never sent
  const samplePdf = await makeSimplePdfBytes(1);
  const sampleSha = crypto.createHash('sha256').update(samplePdf).digest('hex');
  const url = 'https://cloud1.tcloudbase.com/print-files/order/alert/doc.pdf';
  const sent = [], progressMsgs = [];
  let coverCalls = 0;
  const jobClock = mkClock(5000000);
  const jamJob = {
    id: 'pj_alert', orderId: 'ord_alert', code: 'A1B2C3', customerName: '小明同学', includeCoverSheet: true,
    files: ['one.pdf', 'two.pdf', 'three.pdf'].map((name, i) => ({ id: 'af' + (i + 1), name, pages: 1, available: true, url, printPdfSha256: sampleSha, copies: 1, doubleSided: false }))
  };
  const jamRes = await AutoPrint.runCloudJob(jamJob, { printer: 'HP', sumatra: 'SumatraPDF.exe', alertWaitMinutes: 2 }, {
    fetchImpl: makeFetch({ [url]: samplePdf }),
    print: async (config, file) => { sent.push(file); },
    createCover: async () => { coverCalls++; return Buffer.from('%PDF-1.4\n%%EOF\n'); },
    log: () => {},
    onProgress: (snap, msg) => progressMsgs.push(msg),
    // the 1st file prints normally; from the 2nd file on the real waitPrinterIdle sees the jam (injected clock)
    waitIdle: (config, fileMeta, log, _run, opts) => (fileMeta.index === 0)
      ? Promise.resolve({ waitedMs: 0, timedOut: false })
      : AutoPrint.waitPrinterIdle(config, fileMeta, log, replay([jammed]), { ...opts, platform: 'win32', settleMs: 0, pollMs: 1500, now: jobClock.now, sleep: jobClock.sleep })
  });
  assert.equal(jamRes.ok, false);
  assert.equal(jamRes.alert.code, 'paperjam');
  assert.equal(jamRes.alert.fileName, 'two.pdf');
  assert.equal(sent.length, 2);
  assert.equal(coverCalls, 0);
  assert.equal(jamRes.progress.files[1].status, 'failed');
  assert.equal(jamRes.progress.files[2].status, 'queued');
  assert.equal(jamRes.progress.coverStatus, 'pending');
  assert.match(jamRes.message, /重新打印/);
  assert.ok(progressMsgs.some(m => m.includes('已暂停在「two.pdf」')));
  assert.ok(progressMsgs.some(m => m.includes('仍在等待打印机恢复')), 'a heartbeat reaches the cloud while paused');

  // P1-1 regression A: jam then queue drains directly to 0 -> clears alert (onAlert(null)), file 2 has no stale alert, and a later non-alert error does not inherit paperjam
  const twoFileJob = {
    id: 'pj_drain', orderId: 'ord_drain', code: 'D1D2D3', customerName: '小明同学', includeCoverSheet: true,
    files: ['f1.pdf', 'f2.pdf'].map((name, i) => ({ id: 'df' + (i + 1), name, pages: 1, available: true, url, printPdfSha256: sampleSha, copies: 1, doubleSided: false }))
  };
  const drainAlerts = [], drainSnaps = [];
  let drainCovers = 0;
  const drainRes = await AutoPrint.runCloudJob(twoFileJob, { printer: 'HP', sumatra: 'SumatraPDF.exe' }, {
    fetchImpl: makeFetch({ [url]: samplePdf }),
    print: async () => {},
    createCover: async () => { drainCovers++; return Buffer.from('%PDF-1.4\n%%EOF\n'); },
    log: () => {},
    onProgress: snap => drainSnaps.push(snap),
    waitIdle: (config, fileMeta, log, _run, opts) => (fileMeta.index === 0)
      ? AutoPrint.waitPrinterIdle(config, fileMeta, log, replay([jammed, idleOut]), {
          ...opts, platform: 'win32', settleMs: 0, pollMs: 0, alertConfirmMs: 0,
          onAlert: a => { drainAlerts.push(a ? a.code : null); return opts.onAlert(a); }
        })
      : Promise.resolve({ waitedMs: 0, timedOut: false })
  });
  assert.equal(drainRes.ok, true);
  assert.equal(drainCovers, 1);
  assert.deepEqual(drainAlerts, ['paperjam', null]);
  assert.equal(drainRes.progress.alert, undefined);
  assert.ok(drainSnaps.filter(s => s.currentIndex === 1).every(s => !s.alert), 'file 2 snapshots must not carry stale alert');

  let drainFailCount = 0, drainFailCovers = 0;
  const drainFailRes = await AutoPrint.runCloudJob(twoFileJob, { printer: 'HP', sumatra: 'SumatraPDF.exe' }, {
    fetchImpl: makeFetch({ [url]: samplePdf }),
    print: async () => { if (++drainFailCount === 2) throw new Error('sumatra exit 1'); },
    createCover: async () => { drainFailCovers++; return Buffer.from('%PDF-1.4\n%%EOF\n'); },
    log: () => {},
    waitIdle: (config, fileMeta, log, _run, opts) => (fileMeta.index === 0)
      ? AutoPrint.waitPrinterIdle(config, fileMeta, log, replay([jammed, idleOut]), { ...opts, platform: 'win32', settleMs: 0, pollMs: 0, alertConfirmMs: 0 })
      : Promise.resolve({ waitedMs: 0, timedOut: false })
  });
  assert.equal(drainFailRes.ok, false);
  assert.equal(drainFailRes.alert, undefined, 'non-alert failure on file 2 must not inherit cleared paperjam');
  assert.equal(drainFailRes.progress.alert, undefined);
  assert.equal(drainFailRes.progress.files[0].status, 'done');
  assert.equal(drainFailRes.progress.files[1].status, 'failed');
  assert.equal(drainFailCovers, 0);

  // P1-1 regression B: 2 consecutive probe errors while alert is active -> preserves alert and halts job instead of continuing
  const mkJamThenErr = () => {
    let n = 0;
    return (_exe, _args, _opts, cb) => {
      n++;
      if (n === 1) return cb(null, jammed);
      cb(new Error('spooler timeout ' + (n - 1)));
    };
  };
  const errLogs = [];
  const degAlertRes = await AutoPrint.waitPrinterIdle({ printer: 'HP' }, { name: 'f1.pdf', index: 0, sheets: 1 }, m => errLogs.push(m), mkJamThenErr(), { platform: 'win32', settleMs: 0, pollMs: 0, alertConfirmMs: 0 });
  assert.equal(degAlertRes.degraded, true);
  assert.equal(degAlertRes.alert && degAlertRes.alert.code, 'paperjam');
  assert.ok(!errLogs.some(l => l.includes('降级继续')), 'must not claim degraded-continue during active alert');

  const degSent = [];
  let degCovers = 0;
  const degJobRes = await AutoPrint.runCloudJob(twoFileJob, { printer: 'HP', sumatra: 'SumatraPDF.exe' }, {
    fetchImpl: makeFetch({ [url]: samplePdf }),
    print: async (_c, f) => { degSent.push(f); },
    createCover: async () => { degCovers++; return Buffer.from('%PDF-1.4\n%%EOF\n'); },
    log: () => {},
    waitIdle: (config, fileMeta, log, _run, opts) => AutoPrint.waitPrinterIdle(config, fileMeta, log, mkJamThenErr(), { ...opts, platform: 'win32', settleMs: 0, pollMs: 0, alertConfirmMs: 0 })
  });
  assert.equal(degJobRes.ok, false);
  assert.equal(degJobRes.alert && degJobRes.alert.code, 'paperjam');
  assert.equal(degSent.length, 1);
  assert.equal(degJobRes.progress.files[0].status, 'failed');
  assert.equal(degJobRes.progress.files[1].status, 'queued');
  assert.equal(degCovers, 0);
});

test('9. Cloud functions: alert stored on printJob, owner notified once per alert, reprint only selected files, ready orders reprintable, expired files and non-admins blocked', async () => {
  const CloudPrinter = require('../../shared/cloudPrinter.js');
  assert.deepEqual(CloudPrinter.ALERT_CODES, AutoPrint.ALERT_CODES, 'cloud and helper must agree on alert codes');
  h.reset();
  const files = [
    { id: 'f1', fileID: 'cloud://env.b/print-files/order/s/f1.pdf', name: '01-高数.pdf', pages: 2, printPages: 2, printRange: '', copies: 1, color: false, colorPages: '', doubleSided: true },
    { id: 'f2', fileID: 'cloud://env.b/print-files/order/s/f2.pdf', name: '02-线代.pdf', pages: 4, printPages: 4, printRange: '', copies: 1, color: false, colorPages: '', doubleSided: true },
    { id: 'f3', fileID: 'cloud://env.b/print-files/order/s/f3.pdf', name: '03-英语.pdf', pages: 3, printPages: 3, printRange: '', copies: 1, color: false, colorPages: '', doubleSided: true }
  ];
  const base = { paymentMode: 'offline', quoteApprovedBy: 'auto', totalPriceCents: 270, totalPrice: 2.7, pickupMode: 'pickup', customer: { nickname: '小明' }, files };
  const order = h.seed({ ...base, _id: 'ord_alert_001' });
  const rawToken = crypto.randomBytes(32).toString('base64url');
  h.state.openid = 'boss';
  await h.handler('adminApi').main({ token: await h.adminSession(), action: 'setupPrinter', payload: { tokenHash: AutoPrint.fingerprint(rawToken) } });
  const printer = async (action, payload) => h.handler('adminApi').main({ httpMethod: 'POST', headers: { authorization: 'Bearer ' + rawToken }, body: JSON.stringify({ action, payload }) });
  const mini = (action, orderId, data = {}) => h.handler('updateOrder').main({ action, orderId, data });
  const dbOrder = id => h.state.collections.orders.find(o => o._id === id);
  const brief = r => ({ code: r.code, error: r.error });
  // several orders get queued below: drain every queued job (oldest/highest-priority first), completing each before claiming the next
  const drainClaims = async () => {
    const out = [];
    for (let i = 0; i < 6; i++) {
      const c = await printer('printerClaim', { printerName: 'HP', platform: 'win32' });
      if (!c.job) break;
      out.push(c.job);
      await printer('printerResult', { orderId: c.job.orderId, jobId: c.job.id, ok: true, message: 'drained' });
    }
    return out;
  };

  // One "allow" = one sendable reminder
  assert.equal((await mini('subscribePrintAlert', undefined, { accepted: true })).alertCredits, 1);
  assert.equal((await mini('subscribePrintAlert', undefined, { accepted: true })).alertCredits, 2);
  assert.equal((await mini('getPrinterStatus')).alertCredits, 2);

  const q = await mini('queuePrint', order._id, { operationId: 'op_alert_001', expectedRevision: 0, expectedQuoteVersion: order.quoteVersion || 1 });
  assert.equal(q.code, 0, q.message);
  const jobId = (await printer('printerClaim', { printerName: 'HP', platform: 'win32' })).job.id;
  const revisionAfterClaim = dbOrder(order._id).revision;

  // first alert: stored on printJob, owner notified once with the shared template, order untouched
  const alert = { code: 'paperjam', label: '卡纸', message: '打印机卡纸，已暂停在「02-线代.pdf」，处理后自动继续', fileIndex: 1, fileName: '02-线代.pdf' };
  const p1 = await printer('printerProgress', { orderId: order._id, jobId, progress: { phase: 'printing', totalFiles: 3, completedFiles: 1, currentIndex: 1, files: [{ index: 0, id: 'f1', status: 'done' }, { index: 1, id: 'f2', status: 'printing' }, { index: 2, id: 'f3', status: 'queued' }] }, message: alert.message, alert });
  assert.equal(p1.alertNotify, true);
  let job = dbOrder(order._id).printJob;
  assert.equal(job.alert.code, 'paperjam');
  assert.deepEqual(job.alertLog, ['paperjam:1']);
  assert.equal(dbOrder(order._id).status, 'processing');
  assert.equal(dbOrder(order._id).revision, revisionAfterClaim);
  assert.equal(h.state.notifications.length, 1);
  const note = h.state.notifications[0];
  assert.equal(note.touser, 'boss');
  assert.equal(note.templateId, 'esqwD6QCpY6TF0H_BW0d-nWMpyYffKava45krI1-qNQ');
  assert.equal(note.page, 'pages/admin/admin');
  assert.deepEqual(Object.keys(note.data).sort(), ['number3', 'thing1', 'time7']);
  assert.equal(note.data.thing1.value, '#RT_001 打印机卡纸，订单已暂停');
  assert.ok(note.data.thing1.value.startsWith('#RT_001 ') && note.data.thing1.value.length <= 20);
  // the same alert again (incl. the paused heartbeat): no second notification, print PC stays online
  assert.equal((await printer('printerProgress', { orderId: order._id, jobId, progress: { phase: 'printing' }, alert })).alertNotify, false);
  await printer('printerProgress', { orderId: order._id, jobId, progress: { phase: 'printing' }, message: '仍在等待打印机恢复（卡纸）', alert });
  assert.equal(dbOrder(order._id).printJob.message, '仍在等待打印机恢复（卡纸）');
  assert.equal((await mini('getPrinterStatus')).online, true);
  assert.equal(h.state.notifications.length, 1);
  // recovery marks it resolved; a different file alert notifies again and uses up a credit
  await printer('printerProgress', { orderId: order._id, jobId, progress: { phase: 'printing' }, message: '打印机已恢复，继续打印' });
  assert.ok(dbOrder(order._id).printJob.alert.resolvedAt);
  const alert3 = { ...alert, code: 'paperout', label: '缺纸', fileIndex: 2, fileName: '03-英语.pdf' };
  assert.equal((await printer('printerProgress', { orderId: order._id, jobId, progress: { phase: 'printing' }, alert: alert3 })).alertNotify, true);
  assert.equal(h.state.notifications.length, 2);
  assert.equal(h.state.notifications[1].data.thing1.value, '#RT_001 打印机缺纸，订单已暂停');
  assert.equal((await mini('getPrinterStatus')).alertCredits, 0);

  // giving up: the order stays processing with the alert kept, and no ready notification is sent
  const r1 = await printer('printerResult', { orderId: order._id, jobId, ok: false, message: '打印机缺纸，「03-英语.pdf」没打完，已暂停，请处理后重新打印', progress: { phase: 'failed', totalFiles: 3, completedFiles: 1, currentIndex: 2, files: [{ index: 0, id: 'f1', status: 'done' }, { index: 1, id: 'f2', status: 'done' }, { index: 2, id: 'f3', status: 'failed' }] }, alert: alert3 });
  assert.equal(r1.code, 0);
  assert.equal(r1.alertNotify, false);
  job = dbOrder(order._id).printJob;
  assert.equal(job.status, 'failed');
  assert.equal(job.alert.code, 'paperout');
  assert.equal(dbOrder(order._id).status, 'processing');
  assert.equal(h.state.notifications.length, 2);

  // reprint validation
  const cur = dbOrder(order._id);
  const val = (op, data) => mini('reprint', order._id, { operationId: op, ...data }).then(brief);
  assert.deepEqual(await val('op_reprint_bad1', { fileIds: ['nope'] }), { code: -1, error: 'INVALID_ARGUMENT' });
  assert.deepEqual(await val('op_reprint_bad2', { fileIds: [], includeCoverSheet: false }), { code: -1, error: 'INVALID_ARGUMENT' });
  // a sent job silent for > 10 min (print PC restarted while paused) may be reprinted; a fresh sent job may not
  const staleProgress = updatedAt => ({ phase: 'printing', totalFiles: 3, completedFiles: 0, currentIndex: 0, files: [{ index: 0, id: 'f1', status: 'printing' }], updatedAt });
  const ago = min => new Date(Date.now() - min * 60000).toISOString();
  h.seed({ ...base, _id: 'ord_alert_stale', status: 'processing', printJob: { id: 'pj_stale', status: 'sent', attempts: 1, sentAt: ago(40), alert, progress: staleProgress(ago(11)) } });
  assert.equal((await mini('reprint', 'ord_alert_stale', { operationId: 'op_reprint_stale', fileIds: ['f1'] })).code, 0);
  h.seed({ ...base, _id: 'ord_alert_fresh', status: 'processing', printJob: { id: 'pj_fresh', status: 'sent', attempts: 1, sentAt: ago(40), progress: staleProgress(ago(2)) } });
  assert.deepEqual(brief(await mini('reprint', 'ord_alert_fresh', { operationId: 'op_reprint_fresh', fileIds: ['f1'] })), { code: -1, error: 'PRINT_IN_PROGRESS' });
  // While ord_alert_fresh is actively sent, printerClaim must NOT hand out a second order (anti-interleave lock)
  assert.equal((await printer('printerClaim', { printerName: 'HP', platform: 'win32' })).job, null);
  assert.equal((await printer('printerResult', { orderId: 'ord_alert_fresh', jobId: 'pj_fresh', ok: true, message: 'done' })).code, 0);

  // reprint only f2 + f3 with the cover sheet: the print PC receives just those files
  const rp = await mini('reprint', order._id, { operationId: 'op_reprint_001', expectedRevision: cur.revision, expectedQuoteVersion: cur.quoteVersion, fileIds: ['f2', 'f3'], includeCoverSheet: true });
  assert.equal(rp.code, 0, rp.message);
  assert.equal(rp.message, '已加入重新打印队列');
  assert.equal(rp.printJob.reprint, true);
  assert.deepEqual(rp.printJob.fileIds, ['f2', 'f3']);
  assert.equal(rp.printJob.progress.totalFiles, 2);
  // Drain stale reprint first, then claim partial reprint of order._id
  let claimed = null;
  for (let i = 0; i < 4; i++) {
    const c = (await printer('printerClaim', { printerName: 'HP', platform: 'win32' })).job;
    if (!c) break;
    if (c.orderId === order._id) { claimed = c; break; }
    await printer('printerResult', { orderId: c.orderId, jobId: c.id, ok: true, message: 'drained' });
  }
  assert.ok(claimed, 'partial reprint is claimed');
  assert.equal(claimed.reprint, true);
  assert.deepEqual(claimed.files.map(f => f.id), ['f2', 'f3']);
  assert.equal(claimed.includeCoverSheet, true);
  // partial reprint fallback lookup maps index 0 to selected subset file (f2), not order.files[0] (f1)
  const partProg = await printer('printerProgress', { orderId: order._id, jobId: claimed.id, progress: { phase: 'printing', files: [{ status: 'printing' }] } });
  assert.equal(partProg.code, 0, partProg.message);
  assert.equal(partProg.printJob.progress.files[0].id, 'f2');
  assert.equal(partProg.printJob.progress.files[0].name, '02-线代.pdf');
  assert.equal((await printer('printerResult', { orderId: order._id, jobId: claimed.id, ok: true, message: 'partial done' })).code, 0);

  // admin-web path passes fileIds too (cover-only job on a separate order)
  const coverOnly = h.seed({ ...base, _id: 'ord_cover_only', status: 'processing', printJob: { id: 'pj_cover', status: 'failed', attempts: 1 } });
  const coverRes = await h.handler('adminApi').main({ token: await h.adminSession(), action: 'queuePrint', payload: { orderId: coverOnly._id, operationId: 'op_cover_only', fileIds: [], includeCoverSheet: true } });
  assert.equal(coverRes.code, 0, coverRes.message);
  assert.deepEqual(coverRes.printJob.fileIds, []);
  let coverClaim = null;
  for (let i = 0; i < 4; i++) {
    const c = (await printer('printerClaim', { printerName: 'HP', platform: 'win32' })).job;
    if (!c) break;
    if (c.orderId === coverOnly._id) { coverClaim = c; break; }
    await printer('printerResult', { orderId: c.orderId, jobId: c.id, ok: true, message: 'drained' });
  }
  assert.ok(coverClaim && coverClaim.orderId === coverOnly._id, 'cover-only job is claimed');
  assert.equal(coverClaim.files.length, 0);
  assert.equal(coverClaim.includeCoverSheet, true);

  // P0-2 regression: cover-only reprint prints cover, reports accurate message, and keeps progress.files empty (never marks all order.files done)
  let coverGen = 0, coverPrints = 0;
  const coverRun = await AutoPrint.runCloudJob(coverClaim, { printer: 'HP', sumatra: 'SumatraPDF.exe', coverSheet: true }, {
    createCover: async () => { coverGen++; return Buffer.from('%PDF-1.4\n%%EOF\n'); },
    print: async () => { coverPrints++; },
    waitIdle: async () => ({ waitedMs: 0, timedOut: false }),
    log: () => {},
    onProgress: async (progress, message) => {
      const r = await printer('printerProgress', { orderId: coverOnly._id, jobId: coverClaim.id, progress, message });
      assert.equal(r.code, 0, r.message);
    }
  });
  assert.equal(coverRun.ok, true);
  assert.equal(coverGen, 1);
  assert.equal(coverPrints, 1);
  assert.equal(coverRun.progress.coverStatus, 'done');
  assert.deepEqual(coverRun.progress.files, []);
  assert.equal(coverRun.message, '已打印防混纸封面页到 HP');
  assert.doesNotMatch(coverRun.message, /已打印 0 个文件/);
  const coverFinal = await printer('printerResult', { orderId: coverOnly._id, jobId: coverClaim.id, ok: true, message: coverRun.message, printerName: 'HP', progress: coverRun.progress });
  assert.equal(coverFinal.code, 0, coverFinal.message);
  assert.deepEqual(coverFinal.printJob.progress.files, []);
  assert.equal(coverFinal.printJob.progress.totalFiles, 0);
  assert.equal(coverFinal.printJob.progress.completedFiles, 0);
  assert.equal(coverFinal.printJob.progress.coverStatus, 'done');

  // ready order reprint (printout lost): status stays ready, customer is not notified again
  const order2 = h.seed({ ...base, _id: 'ord_alert_002', status: 'ready', readyAt: new Date(), printJob: { id: 'pj_old_002', status: 'printed', attempts: 1 } });
  assert.equal((await mini('reprint', order2._id, { operationId: 'op_reprint_002', fileIds: ['f1'], includeCoverSheet: false })).code, 0);
  const c2 = (await printer('printerClaim', { printerName: 'HP', platform: 'win32' })).job;
  assert.ok(c2 && c2.orderId === order2._id, 'ready-order reprint is claimed');
  assert.deepEqual(c2.files.map(f => f.id), ['f1']);
  const notifBeforeR2 = h.state.notifications.length;
  const r2 = await printer('printerResult', { orderId: order2._id, jobId: c2.id, ok: true, message: '已打印 1 个文件（免封面直打）到 HP' });
  assert.equal(r2.autoAdvancedReady, false);
  assert.equal(dbOrder(order2._id).status, 'ready');
  assert.equal(h.state.notifications.length, notifBeforeR2);
  assert.equal((await printer('printerClaim', { printerName: 'HP', platform: 'win32' })).job, null);

  // files are deleted 24 h after upload: an old order cannot be reprinted
  h.seed({ ...base, _id: 'ord_alert_003', status: 'processing', createdAt: ago(2 * 24 * 60), printJob: { id: 'pj_old_003', status: 'failed', attempts: 1 } });
  const expired = await mini('reprint', 'ord_alert_003', { operationId: 'op_reprint_003', fileIds: ['f1'] });
  assert.equal(expired.code, -1);
  assert.equal(expired.error, 'FILES_EXPIRED');
  assert.match(expired.message, /文件已过期/);

  // customers can neither reprint nor subscribe; with no credits left nobody is notified
  h.state.openid = 'customer';
  assert.equal((await mini('reprint', order2._id, { operationId: 'op_reprint_004', fileIds: ['f1'] })).error, 'FORBIDDEN');
  assert.equal((await mini('subscribePrintAlert', undefined, { accepted: true })).error, 'FORBIDDEN');
  h.state.openid = 'boss';
  const order4 = h.seed({ ...base, _id: 'ord_alert_004' });
  await mini('queuePrint', order4._id, { operationId: 'op_alert_004', expectedRevision: 0 });
  const c4 = await printer('printerClaim', { printerName: 'HP', platform: 'win32' });
  const notifBeforeP6 = h.state.notifications.length;
  const p6 = await printer('printerProgress', { orderId: order4._id, jobId: c4.job.id, progress: { phase: 'printing' }, alert: { code: 'offline', fileIndex: 0, fileName: '01-高数.pdf' } });
  assert.equal(p6.alertNotify, true);
  assert.equal(h.state.notifications.length, notifBeforeP6);
  assert.equal((await printer('printerResult', { orderId: order4._id, jobId: c4.job.id, ok: false, message: 'offline' })).code, 0);

  // cover-only printerResult with progress: null also keeps files empty
  const coverNull = h.seed({ ...base, _id: 'ord_cover_null', status: 'ready', readyAt: new Date(), printJob: { id: 'pj_cn0', status: 'printed', attempts: 1 } });
  assert.equal((await mini('reprint', coverNull._id, { operationId: 'op_cover_null', fileIds: [], includeCoverSheet: true })).code, 0);
  const cnClaim = (await printer('printerClaim', { printerName: 'HP', platform: 'win32' })).job;
  assert.equal(cnClaim.orderId, coverNull._id);
  const cnFinal = await printer('printerResult', { orderId: coverNull._id, jobId: cnClaim.id, ok: true, message: '已打印防混纸封面页到 HP', progress: null });
  assert.equal(cnFinal.code, 0, cnFinal.message);
  assert.deepEqual(cnFinal.printJob.progress.files, []);
  assert.equal(cnFinal.printJob.progress.totalFiles, 0);
  assert.equal(cnFinal.printJob.progress.completedFiles, 0);
  assert.equal(cnFinal.printJob.progress.coverStatus, 'done');

  // pending-style cover-only (reprint: false, explicit includeCoverSheet: true), Alibaba Cloud runJob cover-only, and malformed empty job
  let pcGen = 0, pcPrints = 0;
  const pcRun = await AutoPrint.runCloudJob({ id: 'pj_pc', orderId: 'o_pc', code: 'PC0001', reprint: false, includeCoverSheet: true, files: [] }, { printer: 'HP', coverSheet: true }, {
    createCover: async () => { pcGen++; return Buffer.from('%PDF-1.4\n%%EOF\n'); },
    print: async () => { pcPrints++; },
    waitIdle: async () => ({ waitedMs: 0, timedOut: false }),
    log: () => {}
  });
  assert.equal(pcGen, 1);
  assert.equal(pcPrints, 1);
  assert.equal(pcRun.progress.coverStatus, 'done');

  let aliGen = 0, aliPrints = 0;
  const aliRun = await AutoPrint.runJob({ id: 'pj_ali', code: 'ALI001', reprint: true, includeCoverSheet: true, files: [] }, { printer: 'HP', coverSheet: true }, {
    api: async () => { throw new Error('unexpected api call'); },
    createCover: async () => { aliGen++; return Buffer.from('%PDF-1.4\n%%EOF\n'); },
    print: async () => { aliPrints++; },
    waitIdle: async () => ({ waitedMs: 0, timedOut: false }),
    log: () => {}
  });
  assert.equal(aliRun.ok, true);
  assert.equal(aliGen, 1);
  assert.equal(aliPrints, 1);
  assert.equal(aliRun.progress.coverStatus, 'done');
  assert.equal(aliRun.message, '已打印防混纸封面页到打印机');

  let emptyGen = 0, emptyPrints = 0;
  const emptyRun = await AutoPrint.runJob({ id: 'pj_empty', code: 'EMP001', files: [] }, { printer: 'HP', coverSheet: true }, {
    api: async () => { throw new Error('unexpected api call'); },
    createCover: async () => { emptyGen++; return Buffer.from('%PDF-1.4\n%%EOF\n'); },
    print: async () => { emptyPrints++; },
    waitIdle: async () => ({ waitedMs: 0, timedOut: false }),
    log: () => {}
  });
  assert.equal(emptyGen, 0);
  assert.equal(emptyPrints, 0);
  assert.equal(emptyRun.progress.coverStatus, 'skipped');
  assert.match(emptyRun.message, /未打印封面页/);
  assert.doesNotMatch(emptyRun.message, /含防混纸封面页/);

  // P0-1 regression: >= 20 older ready/non-queued orders must NOT starve newer queued jobs
  const t0 = Date.now() - 3600000;
  for (let i = 0; i < 22; i++) {
    h.seed({ ...base, _id: 'ord_starve_old_r_' + i, status: 'ready', updatedAt: new Date(t0 + i * 1000), printJob: { id: 'pj_old_r_' + i, status: 'printed', attempts: 1 } });
  }
  for (let i = 0; i < 2; i++) {
    h.seed({ ...base, _id: 'ord_starve_nopj_' + i, status: 'ready', updatedAt: new Date(t0 + 22000 + i * 1000) });
  }
  h.seed({ ...base, _id: 'ord_starve_old_f', status: 'processing', updatedAt: new Date(t0 + 25000), printJob: { id: 'pj_old_f', status: 'failed', attempts: 1 } });
  h.seed({ ...base, _id: 'ord_starve_bad_r', status: 'ready', updatedAt: new Date(t0 + 26000), printJob: { id: 'pj_bad_r', status: 'queued', attempts: 1 } });
  h.seed({ ...base, _id: 'ord_starve_new_p', status: 'processing', updatedAt: new Date(t0 + 30000), printJob: { id: 'pj_new_p', status: 'queued', attempts: 1, includeCoverSheet: true } });
  h.seed({ ...base, _id: 'ord_starve_new_r', status: 'ready', updatedAt: new Date(t0 + 31000), printJob: { id: 'pj_new_r', status: 'queued', reprint: true, attempts: 2, fileIds: ['f1'], includeCoverSheet: false } });
  const sc1 = (await printer('printerClaim', { printerName: 'HP', platform: 'win32' })).job;
  assert.equal(sc1 && sc1.orderId, 'ord_starve_new_p');
  assert.equal((await printer('printerClaim', { printerName: 'HP', platform: 'win32' })).job, null, 'second claim blocked while sc1 is in-flight');
  assert.equal((await printer('printerResult', { orderId: sc1.orderId, jobId: sc1.id, ok: true, message: 'done' })).code, 0);
  const sc2 = (await printer('printerClaim', { printerName: 'HP', platform: 'win32' })).job;
  assert.equal(sc2 && sc2.orderId, 'ord_starve_new_r');
  assert.equal((await printer('printerResult', { orderId: sc2.orderId, jobId: sc2.id, ok: true, message: 'done' })).code, 0);
  const sc3 = (await printer('printerClaim', { printerName: 'HP', platform: 'win32' })).job;
  assert.equal(sc3, null);

  // P1-4 regression: every ALERT_CODE fits WeChat thing1 <= 20 chars with '#A1B2C3 ' prefix, and binfull arrives intact without clipping
  for (const code of CloudPrinter.ALERT_CODES) {
    const full = `#A1B2C3 ${CloudPrinter.alertText(code)}`;
    assert.ok(full.length <= 20, `${code} thing1 exceeds 20 chars (${full.length}): ${full}`);
  }
  assert.equal(CloudPrinter.alertText('binfull'), '打印机出纸盒满，已暂停');
  await mini('subscribePrintAlert', undefined, { accepted: true });
  const binOrder = h.seed({ ...base, _id: 'ord_00a1b2c3' });
  await mini('queuePrint', binOrder._id, { operationId: 'op_binfull_001', expectedRevision: 0 });
  const binClaim = (await printer('printerClaim', { printerName: 'HP', platform: 'win32' })).job;
  assert.equal(binClaim && binClaim.orderId, binOrder._id);
  const notesBeforeBin = h.state.notifications.length;
  await printer('printerProgress', { orderId: binOrder._id, jobId: binClaim.id, progress: { phase: 'printing' }, alert: { code: 'binfull', fileIndex: 0, fileName: '01-高数.pdf' } });
  assert.equal(h.state.notifications.length, notesBeforeBin + 1);
  assert.equal(h.state.notifications[notesBeforeBin].data.thing1.value, '#A1B2C3 打印机出纸盒满，已暂停');
  assert.ok(h.state.notifications[notesBeforeBin].data.thing1.value.length <= 20);
  assert.equal((await printer('printerResult', { orderId: binOrder._id, jobId: binClaim.id, ok: false, message: 'binfull' })).code, 0);

  // Cancelled-order stale printJob regressions
  // 1) Admin cancelOrder on queued order cancels printJob and printerClaim skips it
  h.state.openid = 'boss';
  const cQueued = h.seed({ ...base, _id: 'ord_cancel_queued' });
  const cqRes = await mini('queuePrint', cQueued._id, { operationId: 'op_cq_queue_1', expectedRevision: 0, expectedQuoteVersion: 1 });
  assert.equal(cqRes.code, 0, cqRes.message);
  const cqCancel = await mini('cancelOrder', cQueued._id, { operationId: 'op_cq_cancel_1', expectedRevision: dbOrder(cQueued._id).revision, expectedQuoteVersion: 1 });
  assert.equal(cqCancel.code, 0, cqCancel.message);
  const cqAfter = dbOrder(cQueued._id);
  assert.equal(cqAfter.status, 'cancelled');
  assert.equal(cqAfter.printJob.status, 'cancelled');
  assert.equal(cqAfter.printJob.message, '订单已取消，打印任务已撤销');
  assert.ok(cqAfter.printJob.cancelledAt && Number.isFinite(Date.parse(cqAfter.printJob.cancelledAt)));
  assert.equal(cqAfter.printJob.progress.phase, 'cancelled');
  assert.equal(cqAfter.printJob.progress.currentIndex, -1);
  assert.equal(cqAfter.printJob.progress.currentFileId, '');
  assert.equal(cqAfter.printJob.progress.currentFileName, '');
  assert.equal((await printer('printerClaim', { printerName: 'HP', platform: 'win32' })).job, null);

  // 2) Admin cancelOrder on sent order with unresolved alert resolves alert; late progress/result are ignored/replayed
  await mini('subscribePrintAlert', undefined, { accepted: true });
  const cSent = h.seed({ ...base, _id: 'ord_cancel_sent' });
  await mini('queuePrint', cSent._id, { operationId: 'op_cs_queue_1', expectedRevision: 0, expectedQuoteVersion: 1 });
  const csClaim = (await printer('printerClaim', { printerName: 'HP', platform: 'win32' })).job;
  assert.equal(csClaim && csClaim.orderId, cSent._id);
  await printer('printerProgress', { orderId: cSent._id, jobId: csClaim.id, progress: { phase: 'printing', currentIndex: 0, currentFileId: 'f1', currentFileName: '01-高数.pdf' }, alert: { code: 'paperjam', fileIndex: 0, fileName: '01-高数.pdf' } });
  const csCancel = await mini('cancelOrder', cSent._id, { operationId: 'op_cs_cancel_1', expectedRevision: dbOrder(cSent._id).revision, expectedQuoteVersion: 1 });
  assert.equal(csCancel.code, 0, csCancel.message);
  const csAfter = dbOrder(cSent._id);
  assert.equal(csAfter.status, 'cancelled');
  assert.equal(csAfter.printJob.status, 'cancelled');
  assert.ok(csAfter.printJob.alert && csAfter.printJob.alert.resolvedAt, 'unresolved alert must be marked resolved');
  assert.equal(csAfter.printJob.progress.phase, 'cancelled');
  assert.equal(csAfter.printJob.progress.currentIndex, -1);
  assert.equal(csAfter.printJob.progress.currentFileId, '');
  assert.equal(csAfter.printJob.progress.currentFileName, '');
  const notesBeforeLate = h.state.notifications.length;
  const csLateProg = await printer('printerProgress', { orderId: cSent._id, jobId: csClaim.id, progress: { phase: 'printing', completedFiles: 1 }, alert: { code: 'paperout', fileIndex: 1, fileName: '02-线代.pdf' } });
  assert.equal(csLateProg.code, 0);
  assert.equal(csLateProg.ignored, true);
  assert.equal(!!csLateProg.alertNotify, false);
  assert.equal(h.state.notifications.length, notesBeforeLate);
  const csLateRes = await printer('printerResult', { orderId: cSent._id, jobId: csClaim.id, ok: true, message: 'done' });
  assert.equal(csLateRes.code, 0);
  assert.equal(csLateRes.replayed, true);
  assert.equal(csLateRes.autoAdvancedReady, false);
  assert.equal(dbOrder(cSent._id).status, 'cancelled');
  assert.equal(dbOrder(cSent._id).printJob.status, 'cancelled');

  // 3) Legacy cancelled order with lingering printJob.status === 'sent'
  const cLegacy = h.seed({ ...base, _id: 'ord_cancel_legacy', status: 'cancelled', printJob: { id: 'pj_leg_sent', status: 'sent', attempts: 1, progress: { phase: 'printing', totalFiles: 3, completedFiles: 0, currentIndex: 0 } } });
  const clProg = await printer('printerProgress', { orderId: cLegacy._id, jobId: 'pj_leg_sent', progress: { phase: 'printing', completedFiles: 1 } });
  assert.equal(clProg.code, 0);
  assert.equal(clProg.ignored, true);
  const clRes = await printer('printerResult', { orderId: cLegacy._id, jobId: 'pj_leg_sent', ok: true, message: 'done' });
  assert.equal(clRes.code, 0);
  assert.equal(clRes.replayed, true);
  assert.equal(dbOrder(cLegacy._id).status, 'cancelled');
  assert.equal(dbOrder(cLegacy._id).printJob.status, 'sent');

  // 4) Admin cancelOrder on ready order with printed printJob (and failed printJob) preserves terminal printJob status
  const cPrinted = h.seed({ ...base, _id: 'ord_cancel_printed', status: 'ready', readyAt: new Date(), printJob: { id: 'pj_printed_keep', status: 'printed', attempts: 1, message: 'ok' } });
  assert.equal((await mini('cancelOrder', cPrinted._id, { operationId: 'op_cp_cancel_1', expectedRevision: 0, expectedQuoteVersion: 1 })).code, 0);
  assert.equal(dbOrder(cPrinted._id).status, 'cancelled');
  assert.equal(dbOrder(cPrinted._id).printJob.status, 'printed');
  assert.equal(dbOrder(cPrinted._id).printJob.cancelledAt, undefined);
  const cFailed = h.seed({ ...base, _id: 'ord_cancel_failed', status: 'processing', printJob: { id: 'pj_failed_keep', status: 'failed', attempts: 1, message: 'err' } });
  assert.equal((await mini('cancelOrder', cFailed._id, { operationId: 'op_cf_cancel_1', expectedRevision: 0, expectedQuoteVersion: 1 })).code, 0);
  assert.equal(dbOrder(cFailed._id).printJob.status, 'failed');

  // 5) Customer instant cancel (userCancelOrder) on offline pending order with queued printJob
  const cUser = h.seed({ ...base, _id: 'ord_cancel_user', _openid: 'customer', status: 'pending', printJob: { id: 'pj_user_q', status: 'queued', attempts: 1, progress: { phase: 'queued', totalFiles: 3, completedFiles: 0, currentIndex: -1 } } });
  h.state.openid = 'customer';
  const cuRes = await mini('userCancelOrder', cUser._id, { operationId: 'op_cu_cancel_1', expectedRevision: 0, expectedQuoteVersion: 1, reason: '不需要打印了' });
  h.state.openid = 'boss';
  assert.equal(cuRes.code, 0, cuRes.message);
  assert.equal(dbOrder(cUser._id).status, 'cancelled');
  assert.equal(dbOrder(cUser._id).printJob.status, 'cancelled');
  assert.equal(dbOrder(cUser._id).printJob.progress.phase, 'cancelled');

  // Priority queue (Rule A: priority = timestamp desc, updatedAt asc, missing < 0)
  const testDb = require('wx-server-sdk').database();
  const pt = Date.now() - 10000;
  const seedQ = (id, dtMs, extra = {}) => h.seed({
    ...base, _id: id, status: 'processing', updatedAt: new Date(pt + dtMs),
    printJob: { id: 'pj_' + id, status: 'queued', attempts: 1, priority: 0, includeCoverSheet: true, ...(extra.printJob || {}) },
    ...(extra.order || {})
  });
  // 1) Rule A: most recently pinned prints first (B at 100, C at 200 -> C, B, A)
  seedQ('ord_pri_a', 1000);
  seedQ('ord_pri_b', 2000);
  seedQ('ord_pri_c', 3000);
  const pb1 = await CloudPrinter.prioritizePrint(testDb, { orderId: 'ord_pri_b', prioritize: true, now: new Date(100) });
  assert.equal(pb1.code, 0, pb1.message);
  assert.equal(pb1.printJob.priority, 100);
  assert.equal(dbOrder('ord_pri_b').revision, 1);
  assert.equal(dbOrder('ord_pri_b').updatedAt.getTime(), pt + 2000);
  const pc1 = await CloudPrinter.prioritizePrint(testDb, { orderId: 'ord_pri_c', prioritize: true, now: new Date(200) });
  assert.equal(pc1.code, 0, pc1.message);
  assert.equal(pc1.printJob.priority, 200);
  assert.deepEqual((await drainClaims()).map(j => j.orderId), ['ord_pri_c', 'ord_pri_b', 'ord_pri_a']);

  // 2) Un-pinning restores original updatedAt FIFO spot (B pinned, C pinned then un-pinned -> B, A, C) & is idempotent
  seedQ('ord_pri2_a', 1000);
  seedQ('ord_pri2_b', 2000);
  seedQ('ord_pri2_c', 3000);
  await CloudPrinter.prioritizePrint(testDb, { orderId: 'ord_pri2_b', prioritize: true, now: new Date(100) });
  await CloudPrinter.prioritizePrint(testDb, { orderId: 'ord_pri2_c', prioritize: true, now: new Date(200) });
  const unpinC = await CloudPrinter.prioritizePrint(testDb, { orderId: 'ord_pri2_c', prioritize: false, now: new Date(300) });
  assert.equal(unpinC.code, 0);
  assert.equal(unpinC.printJob.priority, 0);
  assert.equal(dbOrder('ord_pri2_c').updatedAt.getTime(), pt + 3000);
  const revAfterUnpin = dbOrder('ord_pri2_c').revision;
  const unpinIdem = await CloudPrinter.prioritizePrint(testDb, { orderId: 'ord_pri2_c', prioritize: false, now: new Date(400) });
  assert.equal(unpinIdem.code, 0);
  assert.equal(dbOrder('ord_pri2_c').revision, revAfterUnpin);
  assert.deepEqual((await drainClaims()).map(j => j.orderId), ['ord_pri2_b', 'ord_pri2_a', 'ord_pri2_c']);

  // 3) Legacy queued doc without printJob.priority still claimed after priority: 0 and prioritized docs (missing < 0)
  h.seed({ ...base, _id: 'ord_pri_leg', status: 'processing', updatedAt: new Date(pt + 500), printJob: { id: 'pj_leg', status: 'queued', attempts: 1, includeCoverSheet: true } });
  seedQ('ord_pri_z', 1500, { printJob: { priority: 0 } });
  seedQ('ord_pri_hi', 2500, { printJob: { priority: 500 } });
  assert.deepEqual((await drainClaims()).map(j => j.orderId), ['ord_pri_hi', 'ord_pri_z', 'ord_pri_leg']);

  // 4) Non-queued / cancelled orders return error without mutation
  h.seed({ ...base, _id: 'ord_pri_sent', status: 'processing', printJob: { id: 'pj_ps', status: 'sent', attempts: 1, priority: 0 } });
  h.seed({ ...base, _id: 'ord_pri_printed', status: 'ready', printJob: { id: 'pj_pp', status: 'printed', attempts: 1, priority: 0 } });
  h.seed({ ...base, _id: 'ord_pri_failed', status: 'processing', printJob: { id: 'pj_pf', status: 'failed', attempts: 1, priority: 0 } });
  h.seed({ ...base, _id: 'ord_pri_cancelled', status: 'cancelled', printJob: { id: 'pj_px', status: 'queued', attempts: 1, priority: 0 } });
  assert.equal((await CloudPrinter.prioritizePrint(testDb, { orderId: 'ord_pri_sent', prioritize: true })).error, 'PRINT_IN_PROGRESS');
  assert.equal((await CloudPrinter.prioritizePrint(testDb, { orderId: 'ord_pri_printed', prioritize: true })).error, 'BUSINESS_RULE');
  assert.equal((await CloudPrinter.prioritizePrint(testDb, { orderId: 'ord_pri_failed', prioritize: true })).error, 'BUSINESS_RULE');
  assert.equal((await CloudPrinter.prioritizePrint(testDb, { orderId: 'ord_pri_cancelled', prioritize: true })).error, 'BUSINESS_RULE');
  for (const id of ['ord_pri_sent', 'ord_pri_printed', 'ord_pri_failed', 'ord_pri_cancelled']) {
    assert.equal(dbOrder(id).revision, 0);
    assert.equal(dbOrder(id).printJob.priority, 0);
  }
  assert.equal((await printer('printerResult', { orderId: 'ord_pri_sent', jobId: 'pj_ps', ok: true, message: 'done' })).code, 0);

  // 5) Non-admin updateOrder rejected (FORBIDDEN); admin updateOrder & adminApi wiring succeed
  seedQ('ord_pri_auth', 4000);
  h.state.openid = 'customer';
  assert.equal((await mini('prioritizePrint', 'ord_pri_auth', { prioritize: true })).error, 'FORBIDDEN');
  h.state.openid = 'boss';
  const miniPin = await mini('prioritizePrint', 'ord_pri_auth', { prioritize: true, expectedRevision: 0 });
  assert.equal(miniPin.code, 0, miniPin.message);
  assert.ok(miniPin.printJob.priority > 0);
  const webUnpin = await h.handler('adminApi').main({ token: await h.adminSession(), action: 'prioritizePrint', payload: { orderId: 'ord_pri_auth', prioritize: false, expectedRevision: 1 } });
  assert.equal(webUnpin.code, 0, webUnpin.message);
  assert.equal(webUnpin.printJob.priority, 0);
  assert.deepEqual((await drainClaims()).map(j => j.orderId), ['ord_pri_auth']);

  // 6) ready reprint with reprint: true allowed; ready queued without reprint: true rejected
  h.seed({ ...base, _id: 'ord_pri_r_ok', status: 'ready', updatedAt: new Date(pt + 5000), printJob: { id: 'pj_prok', status: 'queued', reprint: true, attempts: 2, priority: 0, includeCoverSheet: true } });
  h.seed({ ...base, _id: 'ord_pri_r_bad', status: 'ready', updatedAt: new Date(pt + 5100), printJob: { id: 'pj_prbad', status: 'queued', attempts: 1, priority: 0, includeCoverSheet: true } });
  assert.equal((await CloudPrinter.prioritizePrint(testDb, { orderId: 'ord_pri_r_ok', prioritize: true, now: new Date(999) })).printJob.priority, 999);
  assert.equal((await CloudPrinter.prioritizePrint(testDb, { orderId: 'ord_pri_r_bad', prioritize: true })).error, 'BUSINESS_RULE');
  assert.deepEqual((await drainClaims()).map(j => j.orderId), ['ord_pri_r_ok']);

  // 7) queuePrint initializes priority: 0 and reprint resets priority: 0
  const priFresh = h.seed({ ...base, _id: 'ord_pri_fresh', status: 'pending' });
  const qFresh = await mini('queuePrint', priFresh._id, { operationId: 'op_pri_fresh_1', expectedRevision: 0, expectedQuoteVersion: 1 });
  assert.equal(qFresh.code, 0, qFresh.message);
  assert.equal(qFresh.printJob.priority, 0);
  const priRp = h.seed({ ...base, _id: 'ord_pri_rp', status: 'ready', readyAt: new Date(), printJob: { id: 'pj_prp0', status: 'printed', attempts: 1, priority: 123456 } });
  const qRp = await mini('reprint', priRp._id, { operationId: 'op_pri_rp_1', fileIds: ['f1'] });
  assert.equal(qRp.code, 0, qRp.message);
  assert.equal(qRp.printJob.priority, 0);
  assert.equal((await drainClaims()).length, 2);

  // 8) Stale expectedRevision rejected without mutating
  h.seed({ ...base, _id: 'ord_pri_stale', status: 'processing', revision: 3, updatedAt: new Date(pt + 6000), printJob: { id: 'pj_pstale', status: 'queued', attempts: 1, priority: 0, includeCoverSheet: true } });
  assert.equal((await CloudPrinter.prioritizePrint(testDb, { orderId: 'ord_pri_stale', prioritize: true, expectedRevision: 2 })).error, 'STALE_REVISION');
  assert.equal(dbOrder('ord_pri_stale').revision, 3);
  assert.equal(dbOrder('ord_pri_stale').printJob.priority, 0);
  assert.deepEqual((await drainClaims()).map(j => j.orderId), ['ord_pri_stale']);
});

test('10. Mini admin page: alert bar and interrupted jobs, reprint dialog defaults and payload, bell subscription and silent top-up', async () => {
  const Actions = require('../../utils/order-actions.js');
  const adminWxml = fs.readFileSync(path.join(ROOT, 'pages/admin/admin.wxml'), 'utf8');
  const dialogWxml = fs.readFileSync(path.join(ROOT, 'utils/action-dialog.wxml'), 'utf8');
  // static wiring: bell, reprint entries, check rows, no whole-order retry pill for processing orders
  assert.match(adminWxml, /class="a-bell[^"]*"[^>]*bindtap="tapPrintAlertBell"/);
  assert.match(adminWxml, /class="a-btn-reprint \{\{[^}]*\}\}"[\s\S]{0,120}?data-action="reprint"\s+bindtap="openAction"/);
  assert.match(adminWxml, /wx:if="\{\{item\.canReprint && item\.status === 'processing'\}\}"/);
  assert.match(adminWxml, /wx:if="\{\{item\.canReprint && item\.status === 'ready'\}\}"/);
  assert.doesNotMatch(adminWxml, /a-print-pill is-retry/);
  assert.match(dialogWxml, /class="action-check[\s\S]{0,260}?bindtap="toggleActionCheck"/);
  assert.match(dialogWxml, /actionDraft\.action !== 'reprint'\}\}" class="action-warning"/);
  // non-admins can never open the reprint dialog
  assert.equal(Actions.allowed({ canReprint: true }, 'reprint', false), false);
  assert.equal(Actions.allowed({ canReprint: false }, 'reprint', true), false);

  const now = Date.now();
  const iso = msAgo => new Date(now - msAgo).toISOString();
  const files = [
    { id: 'f1', name: '01-高数.pdf', pages: 2, printPages: 2, copies: 1, doubleSided: true, color: false, priceCents: 40 },
    { id: 'f2', name: '02-线代.pdf', pages: 4, printPages: 4, copies: 2, doubleSided: false, color: false, priceCents: 200 },
    { id: 'f3', name: '03-英语.pdf', pages: 3, printPages: 3, copies: 1, doubleSided: true, color: false, priceCents: 60 }
  ];
  const base = { status: 'processing', paymentMode: 'offline', quoteApprovedBy: 'auto', quoteStatus: 'approved', quoteVersion: 1, revision: 3, totalPriceCents: 300, createdAt: iso(60000), customer: { nickname: '小明' }, pickupMode: 'pickup', files };
  const prog = (st, extra = {}) => ({ phase: 'printing', totalFiles: 3, completedFiles: st.filter(s => s === 'done').length, currentIndex: st.findIndex(s => s !== 'done'), currentFileId: 'f2', currentFileName: '02-线代.pdf', coverStatus: 'pending', files: st.map((s, i) => ({ index: i, id: files[i].id, name: files[i].name, status: s })), updatedAt: iso(30000), ...extra });
  const alert = { code: 'paperjam', label: '卡纸', message: '打印机卡纸，已暂停在「02-线代.pdf」，处理后自动继续', fileIndex: 1, fileName: '02-线代.pdf', at: iso(20000) };
  const orders = [
    { ...base, _id: 'o_pause', printJob: { id: 'pj1', status: 'sent', includeCoverSheet: true, progress: prog(['done', 'printing', 'queued']), alert } },
    { ...base, _id: 'o_interrupt', printJob: { id: 'pj1', status: 'sent', includeCoverSheet: true, progress: prog(['done', 'printing', 'queued'], { updatedAt: iso(11 * 60000) }), alert } },
    { ...base, _id: 'o_failed', printJob: { id: 'pj2', status: 'failed', includeCoverSheet: true, progress: prog(['done', 'done', 'failed'], { phase: 'failed', currentIndex: 2 }) } },
    { ...base, _id: 'o_subset', printJob: { id: 'pj3', status: 'failed', includeCoverSheet: false, reprint: true, fileIds: ['f2', 'f3'], progress: { phase: 'failed', totalFiles: 2, completedFiles: 1, currentIndex: 1, coverStatus: 'skipped', files: [{ index: 0, id: 'f2', name: '02-线代.pdf', status: 'done' }, { index: 1, id: 'f3', name: '03-英语.pdf', status: 'failed' }], updatedAt: iso(30000) } } },
    { ...base, _id: 'o_ready', status: 'ready', printJob: { id: 'pj4', status: 'printed', includeCoverSheet: true, progress: prog(['done', 'done', 'done'], { phase: 'done', currentIndex: -1, coverStatus: 'done' }) } },
    { ...base, _id: 'o_expired', status: 'ready', createdAt: iso(25 * 3600000), printJob: { id: 'pj5', status: 'printed' } },
    { ...base, _id: 'o_pending', status: 'pending', revision: 0 }
  ];
  const calls = [], toasts = [], subscribes = [];
  const wx = {
    showToast: o => toasts.push(o.title),
    cloud: { callFunction: async ({ data }) => {
      calls.push(data);
      if (data.action === 'queryAllOrders') return { result: { code: 0, data: orders, hasMore: false, nextCursor: null } };
      if (data.action === 'getPrinterStatus') return { result: { code: 0, configured: true, online: true, printerName: 'HP', alertCredits: 2 } };
      if (data.action === 'queryStatistics') return { result: { code: 0, revenueCents: 0, completedCount: 0 } };
      if (data.action === 'subscribePrintAlert') return { result: { code: 0, alertCredits: 3 } };
      if (data.action === 'reprint' || data.action === 'queuePrint') return { result: { code: 0, message: '已加入重新打印队列', printJob: { status: 'queued' } } };
      return { result: { code: 0 } };
    } },
    requestSubscribeMessage: o => { subscribes.push(o.tmplIds); o.success({ [o.tmplIds[0]]: 'accept' }); },
    getSetting: o => o.success({ subscriptionsSetting: { itemSettings: { 'esqwD6QCpY6TF0H_BW0d-nWMpyYffKava45krI1-qNQ': 'accept' } } })
  };
  const { instance: p, app } = load('pages/admin/admin.js', wx);
  app.globalData.isAdmin = true;
  p.onLoad();
  p.onShow();
  await p.loadOrders();
  const by = id => p.data.orders.find(o => o._id === id);
  // paused: red bar, still active (5 s polling), no reprint; the top pill turns red
  assert.equal(by('o_pause').printJobTone, 'danger');
  assert.match(by('o_pause').printJobLabel, /^⚠ 打印机卡纸，已暂停在「02-线代.pdf」/);
  assert.equal(by('o_pause').printJobActive, true);
  assert.equal(by('o_pause').canReprint, false);
  assert.equal(p.data.printAlertLabel, '卡纸');
  assert.match(p.data.printAlertText, /^⚠ 打印机卡纸/);
  assert.equal(p._pollInterval(), 5000);
  // interrupted: no longer active, reprint offered
  assert.equal(by('o_interrupt').printJobActive, false);
  assert.equal(by('o_interrupt').canReprint, true);
  assert.match(by('o_interrupt').printJobLabel, /打印电脑已断开.*请点「重新打印」/);
  // failed / ready offer reprint; expired and pending do not
  assert.equal(by('o_failed').canReprint, true);
  assert.equal(by('o_ready').canReprint, true);
  assert.equal(by('o_expired').canReprint, false);
  assert.equal(by('o_pending').canReprint, false);
  assert.equal(by('o_pending').reprintOptions, null);
  // dialog defaults: only unfinished files ticked; cover ticked only when it did not print last time
  assert.deepEqual(by('o_failed').reprintOptions.files.map(f => f.checked), [false, false, true]);
  assert.equal(by('o_failed').reprintOptions.cover, true);
  assert.match(by('o_failed').reprintOptions.files[2].sub, /没打完$/);
  assert.deepEqual(by('o_subset').reprintOptions.files.map(f => f.checked), [false, false, true]);
  assert.equal(by('o_subset').reprintOptions.cover, false);
  assert.equal(by('o_subset').reprintOptions.coverText, '上次免封面');
  assert.deepEqual(by('o_subset').files.map(f => f.printFileStatusLabel), ['', '已打印', '失败']);
  assert.deepEqual(by('o_ready').reprintOptions.files.map(f => f.checked), [false, false, false]);
  assert.equal(by('o_ready').reprintOptions.cover, false);
  assert.equal(by('o_ready').reprintOptions.coverText, '上次已打印');
  assert.equal(p.data.alertCredits, 2);

  p.openAction(event({ id: 'o_failed', action: 'reprint' }));
  let d = p.data.actionDraft;
  assert.equal(d.title, '重新打印');
  assert.equal(d.submitLabel, '开始补打');
  assert.deepEqual(d.fields.map(f => [f.key, f.type, f.value]), [['pick_f1', 'check', '0'], ['pick_f2', 'check', '0'], ['pick_f3', 'check', '1'], ['cover', 'check', '1']]);
  assert.equal(d.reprintText, '将补打 1 个文件 + 防混纸封面页');
  assert.equal(d.reprintOk, true);
  p.toggleActionCheck(event({ field: 'cover' }));
  p.toggleActionCheck(event({ field: 'pick_f1' }));
  d = p.data.actionDraft;
  assert.equal(d.reprintText, '将补打 2 个文件（免封面）');
  calls.length = 0;
  await p.submitAction();
  const sent = calls.find(c => c.action === 'reprint');
  assert.ok(sent, 'reprint request reaches updateOrder');
  assert.deepEqual(sent.data.fileIds, ['f1', 'f3']);
  assert.equal(sent.data.includeCoverSheet, false);
  assert.ok(sent.data.operationId && sent.data.expectedRevision === 3);
  assert.equal(p.data.actionDraft, null);
  assert.equal(toasts.slice(-1)[0], '已加入重新打印队列');
  // nothing ticked: refused locally; cover-only is allowed
  p.openAction(event({ id: 'o_ready', action: 'reprint' }));
  assert.equal(p.data.actionDraft.reprintOk, false);
  assert.equal(Actions.reprintSummary(p.data.actionDraft).reprintOk, false);
  p.toggleActionCheck(event({ field: 'cover' }));
  calls.length = 0;
  await p.submitAction();
  assert.deepEqual(calls.find(c => c.action === 'reprint').data.fileIds, []);
  // a paused job cannot be reprinted while the print PC is still waiting on it
  p.openAction(event({ id: 'o_pause', action: 'reprint' }));
  assert.equal(p.data.actionDraft, null);

  // bell: one tap = one WeChat authorization = one more sendable reminder
  subscribes.length = 0;
  calls.length = 0;
  p.tapPrintAlertBell();
  await new Promise(r => setImmediate(r));
  // (values created inside the page's JS realm are compared by JSON)
  assert.equal(subscribes.length, 1);
  assert.equal(subscribes[0][0], 'esqwD6QCpY6TF0H_BW0d-nWMpyYffKava45krI1-qNQ');
  assert.equal(subscribes[0].length, 1);
  assert.equal(calls.filter(c => c.action === 'subscribePrintAlert').length, 1);
  assert.equal(p.data.alertCredits, 3);
  // with "always keep this choice" on, every print tap quietly tops up one more
  assert.equal(p._printAlertAlways, true);
  subscribes.length = 0;
  calls.length = 0;
  await p.sendToPrinter(event({ id: 'o_pending', cover: '1' }));
  assert.equal(subscribes.length, 1);
  assert.equal(calls.filter(c => c.action === 'queuePrint').length, 1);
  // bell when WeChat notifications were disabled in settings: prompts and opens wx.openSetting on confirm
  const modals = [];
  let openedSettings = 0;
  const wxOff = {
    ...wx,
    showModal: o => { modals.push(o); if (o.success) o.success({ confirm: true }); },
    openSetting: o => { openedSettings++; if (o && o.complete) o.complete(); },
    requestSubscribeMessage: o => o.success({ [o.tmplIds[0]]: 'reject' }),
    getSetting: o => o.success({ subscriptionsSetting: { mainSwitch: false, itemSettings: {} } })
  };
  const { instance: pOff, app: appOff } = load('pages/admin/admin.js', wxOff);
  appOff.globalData.isAdmin = true;
  pOff.onLoad();
  pOff.tapPrintAlertBell();
  assert.equal(modals.length, 1);
  assert.equal(modals[0].confirmText, '去设置');
  assert.equal(openedSettings, 1);
  assert.equal(pOff._printAlertAlways, false);
  // bell when user just tapped Cancel on a normal popup (mainSwitch on, not permanently rejected): toast only, no modal
  modals.length = 0;
  toasts.length = 0;
  const wxCancel = {
    ...wx,
    showModal: o => { modals.push(o); },
    openSetting: () => { openedSettings++; },
    requestSubscribeMessage: o => o.success({ [o.tmplIds[0]]: 'reject' }),
    getSetting: o => o.success({ subscriptionsSetting: { mainSwitch: true, itemSettings: {} } })
  };
  const { instance: pCancel, app: appCancel } = load('pages/admin/admin.js', wxCancel);
  appCancel.globalData.isAdmin = true;
  pCancel.onLoad();
  pCancel.tapPrintAlertBell();
  assert.equal(modals.length, 0);
  assert.equal(toasts.slice(-1)[0], '没有开启提醒；需要时再点一次铃铛');

  // Cancelled-order stale printJob UI: no spinner, no file badges, no top alert banner, 15s poll
  orders.splice(0, orders.length,
    { ...base, _id: 'o_can_q', status: 'cancelled', printJob: { id: 'pjc1', status: 'queued', progress: prog(['queued', 'queued', 'queued'], { phase: 'queued', completedFiles: 0, currentIndex: -1 }) } },
    { ...base, _id: 'o_can_s', status: 'cancelled', printJob: { id: 'pjc2', status: 'sent', includeCoverSheet: true, progress: prog(['done', 'printing', 'queued']), alert } },
    { ...base, _id: 'o_can_c', status: 'cancelled', printJob: { id: 'pjc3', status: 'cancelled', progress: prog(['done', 'printing', 'queued'], { phase: 'cancelled' }), alert } },
    { ...base, _id: 'o_can_p', status: 'cancelled', printJob: { id: 'pjc4', status: 'printed', progress: prog(['done', 'done', 'done'], { phase: 'done' }) } }
  );
  await p.loadOrders();
  for (const id of ['o_can_q', 'o_can_s', 'o_can_c', 'o_can_p']) {
    const co = by(id);
    assert.equal(co.printJobLabel, '', `${id} hides printJobLabel`);
    assert.equal(co.printJobBusy, false, `${id} hides spinner`);
    assert.equal(co.printJobActive, false, `${id} not active`);
    assert.deepEqual(co.files.map(f => f.printFileStatusLabel), ['', '', ''], `${id} hides file badges`);
  }
  assert.equal(p.data.printAlertLabel, '', 'cancelled order never triggers top alert banner');
  assert.equal(p._pollInterval(), 15000, 'cancelled order does not hold 5s polling');

  // Rule A priority UI (pages/admin/admin.js)
  orders.splice(0, orders.length,
    { ...base, _id: 'o_q0', revision: 4, printJob: { id: 'pjq0', status: 'queued', priority: 0 } },
    { ...base, _id: 'o_q1', revision: 7, printJob: { id: 'pjq1', status: 'queued', priority: 12345 } },
    { ...base, _id: 'o_qsent', printJob: { id: 'pjqs', status: 'sent', updatedAt: iso(1000) } },
    { ...base, _id: 'o_qcan', status: 'cancelled', printJob: { id: 'pjqc', status: 'queued' } },
    { ...base, _id: 'o_qr_plain', status: 'ready', printJob: { id: 'pjqr1', status: 'queued', reprint: false } },
    { ...base, _id: 'o_qr_rep', status: 'ready', printJob: { id: 'pjqr2', status: 'queued', reprint: true } }
  );
  await p.loadOrders();
  assert.equal(by('o_q0').canPrioritizePrint, true);
  assert.equal(by('o_q0').printJobPriority, 0);
  assert.equal(by('o_q0').printJobLabel.startsWith('已置顶 · '), false);
  assert.equal(by('o_q1').canPrioritizePrint, true);
  assert.equal(by('o_q1').printJobPriority, 12345);
  assert.equal(by('o_q1').printJobLabel.startsWith('已置顶 · '), true);
  assert.equal(by('o_qsent').canPrioritizePrint, false);
  assert.equal(by('o_qcan').canPrioritizePrint, false);
  assert.equal(by('o_qr_plain').canPrioritizePrint, false);
  assert.equal(by('o_qr_rep').canPrioritizePrint, true);
  calls.length = 0;
  await p.togglePrintPriority(event({ id: 'o_q0', prioritize: '1', revision: '4' }));
  assert.equal(JSON.stringify(calls.find(c => c.action === 'prioritizePrint')), JSON.stringify({ action: 'prioritizePrint', orderId: 'o_q0', data: { prioritize: true, expectedRevision: 4 } }));
  calls.length = 0;
  await p.togglePrintPriority(event({ id: 'o_q1', prioritize: '0', revision: '7' }));
  assert.equal(JSON.stringify(calls.find(c => c.action === 'prioritizePrint')), JSON.stringify({ action: 'prioritizePrint', orderId: 'o_q1', data: { prioritize: false, expectedRevision: 7 } }));
  assert.equal(p.data.printingId, '');
});

test('11. Admin-web: alert bar and red printer pill, interrupted jobs, reprint button, modal defaults and payload, context menu entry', async () => {
  const w = web();
  const now = Date.now();
  const iso = msAgo => new Date(now - msAgo).toISOString();
  const files = [
    { id: 'f1', name: '01-高数.pdf', pages: 2, printPages: 2, copies: 1, doubleSided: true },
    { id: 'f2', name: '02-线代.pdf', pages: 4, printPages: 4, copies: 2, doubleSided: false },
    { id: 'f3', name: '03-英语.pdf', pages: 3, printPages: 3, copies: 1, doubleSided: true, singleSidedPages: '2' }
  ];
  const base = { status: 'processing', paymentMode: 'offline', createdAt: iso(60000), revision: 3, quoteVersion: 1, customer: { nickname: '小明' }, files };
  const prog = (st, extra = {}) => ({ phase: 'printing', totalFiles: 3, completedFiles: st.filter(s => s === 'done').length, currentIndex: st.findIndex(s => s !== 'done'), coverStatus: 'pending', files: st.map((s, i) => ({ index: i, id: files[i].id, name: files[i].name, status: s })), updatedAt: iso(30000), ...extra });
  w.ctx.alert = { code: 'paperjam', label: '卡纸', message: '打印机卡纸，已暂停在「02-线代.pdf」，处理后自动继续', fileIndex: 1, fileName: '02-线代.pdf' };
  w.ctx.paused = { ...base, _id: 'o_pause', printJob: { id: 'pj1', status: 'sent', includeCoverSheet: true, printerName: 'HP', progress: prog(['done', 'printing', 'queued']), alert: w.ctx.alert } };
  w.ctx.interrupted = { ...base, _id: 'o_interrupt', printJob: { ...w.ctx.paused.printJob, progress: prog(['done', 'printing', 'queued'], { updatedAt: iso(11 * 60000) }) } };
  w.ctx.failed = { ...base, _id: 'o_failed', printJob: { id: 'pj2', status: 'failed', includeCoverSheet: true, progress: prog(['done', 'done', 'failed'], { phase: 'failed', currentIndex: 2 }) } };
  w.ctx.subset = { ...base, _id: 'o_subset', printJob: { id: 'pj3', status: 'failed', includeCoverSheet: false, reprint: true, fileIds: ['f2', 'f3'], progress: { phase: 'failed', totalFiles: 2, completedFiles: 1, currentIndex: 1, coverStatus: 'skipped', files: [{ index: 0, id: 'f2', status: 'done' }, { index: 1, id: 'f3', status: 'failed' }], updatedAt: iso(30000) } } };
  w.ctx.ready = { ...base, _id: 'o_ready', status: 'ready', printJob: { id: 'pj4', status: 'printed', includeCoverSheet: true, progress: prog(['done', 'done', 'done'], { phase: 'done', currentIndex: -1, coverStatus: 'done' }) } };
  w.ctx.expired = { ...w.ctx.ready, _id: 'o_expired', createdAt: iso(25 * 3600000) };
  const ev = s => w.ev(s);

  // paused: red badge and alert bar, still active, no reprint; printer pill turns red
  assert.match(ev('renderCompactPrintBadge(paused)'), /print-live-badge is-alert[^>]*>.*⚠ 卡纸 · 已暂停/);
  assert.match(ev('renderPrintAlertBar(paused)'), /print-job-bar is-alert">⚠ 打印机异常：卡纸，已暂停在「02-线代.pdf」/);
  // P0-4: escape alert.fileName in renderPrintAlertBar and paused alert.label in busyLabel
  w.ctx.xssPaused = { ...w.ctx.paused, printJob: { ...w.ctx.paused.printJob, alert: { ...w.ctx.alert, label: '卡纸<script>1</script>', fileName: 'a<img src=x onerror=1>.pdf' } } };
  const xssBar = ev('renderPrintAlertBar(xssPaused)');
  assert.ok(xssBar.includes('a&lt;img src=x onerror=1&gt;.pdf') && !xssBar.includes('<img'), 'renderPrintAlertBar must escape alert.fileName');
  const xssCard = ev('renderOrderCard(xssPaused, 0, false)');
  assert.ok(xssCard.includes('class="btn-print-busy">⚠ 打印机卡纸&lt;script&gt;1&lt;/script&gt;') && !xssCard.includes('<script'), 'renderOrderCard busyLabel must escape alert.label');
  assert.match(ev('renderPrintJobBar(paused.printJob, paused)'), /print-job-bar is-alert[\s\S]*print-job-bar is-info is-progress/);
  assert.equal(ev('isPrintJobActive(paused)'), true);
  assert.equal(ev('canReprintOrder(paused)'), false);
  ev('orders=[paused];cloudPrinter={configured:true,online:true,printerName:"HP"};renderPrinterStatus()');
  assert.equal(w.el('cloudPrinterPillText').textContent, '⚠ 打印机异常：卡纸');
  assert.equal(ev('desiredPollIntervalMs()'), 4000);
  // P1-3: a newly seen alert beeps once (sound on), never on the first load (even when empty or non-home), and not again for the same alert
  ev('soundEnabled=true;globalThis.beeps=0;playBeep=()=>{beeps++};lastTopOrderId="o_pause";printAlertsPrimed=false;seenPrintAlerts.clear();orders=[paused];notePrintAlerts()');
  assert.equal(ev('beeps'), 0, 'first load with existing alert must not beep');
  assert.equal(ev('printAlertsPrimed'), true);
  ev('notePrintAlerts()');
  assert.equal(ev('beeps'), 0, 'repeating same pre-existing alert must not beep');
  ev('printAlertsPrimed=false;seenPrintAlerts.clear();orders=[];notePrintAlerts()');
  assert.equal(ev('beeps'), 0, 'empty first load does not beep');
  assert.equal(ev('printAlertsPrimed'), true, 'empty first load still primes alert detector');
  ev('orders=[paused];notePrintAlerts()');
  assert.equal(ev('beeps'), 1, 'first new alert after empty first load beeps once');
  ev('notePrintAlerts()');
  assert.equal(ev('beeps'), 1, 'same alert does not beep again');
  ev('beeps=0;lastTopOrderId=null;printAlertsPrimed=false;seenPrintAlerts.clear();orders=[];notePrintAlerts();orders=[paused];notePrintAlerts()');
  assert.equal(ev('beeps'), 1, 'new alert still beeps on non-home view when lastTopOrderId is null');
  // interrupted: no longer active, reprint offered, pill back to normal
  assert.match(ev('renderCompactPrintBadge(interrupted)'), /打印电脑已断开 · 请重新打印/);
  assert.match(ev('renderPrintAlertBar(interrupted)'), /打印电脑已断开，这次任务停在「02-线代.pdf」没有完成/);
  assert.equal(ev('isPrintJobActive(interrupted)'), false);
  assert.equal(ev('canReprintOrder(interrupted)'), true);
  ev('orders=[interrupted];renderPrinterStatus()');
  assert.equal(w.el('cloudPrinterPillText').textContent, '打印在线 · HP');
  // failed offers reprint; ready offers reprint; expired does not
  assert.equal(ev('canReprintOrder(failed)'), true);
  assert.equal(ev('canReprintOrder(ready)'), true);
  assert.equal(ev('canReprintOrder(expired)'), false);
  assert.match(ev('renderReprintBtn(ready, false, "btn")'), /openReprintModal\('o_ready'\)[^>]*>重新打印</);

  // modal defaults: only unfinished files ticked; cover ticked only when it did not print last time
  ev('orders=[failed];openReprintModal("o_failed")');
  // (values created inside the page's JS realm are compared by JSON)
  let st = ev('({files: reprintState.files.map(f => [f.state, f.checked, f.meta]), cover: reprintState.cover, coverText: reprintState.coverText})');
  assert.equal(JSON.stringify(st.files.map(f => [f[0], f[1]])), JSON.stringify([['done', false], ['done', false], ['failed', true]]));
  assert.equal(st.files[2][2], '部分单面 · 3 页');
  assert.equal(st.cover, true);
  assert.equal(st.coverText, '上次没打成');
  assert.equal(w.el('reprintConfirmBtn').disabled, false);
  assert.equal(w.el('reprintCount').textContent, '1');
  assert.equal(w.el('reprintCoverNote').textContent, ' + 防混纸封面页');
  ev('toggleReprintFile(0)');
  ev('globalThis.sent=[];callAdminApi=async(a,p)=>{sent.push([a,p]);return {code:0,order:failed,printJob:{...failed.printJob,status:"queued",fileIds:p.fileIds}}}');
  await ev('confirmReprint()');
  assert.equal(ev('sent[0][0]'), 'queuePrint');
  assert.equal(ev('sent[0][1].orderId'), 'o_failed');
  assert.equal(JSON.stringify(ev('sent[0][1].fileIds')), JSON.stringify(['f1', 'f3']));
  assert.equal(ev('sent[0][1].includeCoverSheet'), true);
  assert.equal(ev('reprintState'), null);
  // a partial reprint remembers only its own files
  ev('orders=[subset];openReprintModal("o_subset")');
  st = ev('({files: reprintState.files.map(f => [f.state, f.checked]), cover: reprintState.cover, coverText: reprintState.coverText})');
  assert.equal(JSON.stringify(st.files), JSON.stringify([['skipped', false], ['done', false], ['failed', true]]));
  assert.equal(st.cover, false);
  // P1-2: admin-web getFilePrintStatus skips files outside fileIds (partial reprint & cover-only)
  assert.equal(JSON.stringify(ev('subset.files.map((f, i) => (getFilePrintStatus(subset, f, i) || {}).status || "")')), JSON.stringify(['', 'done', 'failed']));
  assert.equal(JSON.stringify(ev('(() => { const co = { ...ready, printJob: { ...ready.printJob, reprint: true, fileIds: [], progress: { phase: "done", totalFiles: 0, completedFiles: 0, currentIndex: -1, coverStatus: "done", files: [] } } }; return co.files.map((f, i) => (getFilePrintStatus(co, f, i) || {}).status || ""); })()')), JSON.stringify(['', '', '']));
  // ready order: nothing ticked, submit disabled until something is picked; cover-only allowed; all on / all off
  ev('orders=[ready];openReprintModal("o_ready")');
  assert.equal(w.el('reprintConfirmBtn').disabled, true);
  ev('toggleReprintCover()');
  assert.equal(w.el('reprintConfirmBtn').disabled, false);
  assert.equal(w.el('reprintConfirmBtn').textContent, '只补打封面页');
  ev('toggleReprintAll(true)');
  assert.equal(ev('reprintState.files.every(f => f.checked)'), true);
  ev('toggleReprintAll(false);toggleReprintCover();closeReprintModal()');
  // expired files: the dialog refuses to open
  ev('orders=[expired];openReprintModal("o_expired")');
  assert.equal(ev('reprintState'), null);
  // list, management view and context menu entry points
  ev('statusFilter="all";orders=[failed];renderGrid(false)');
  assert.match(w.el('orderList').innerHTML, /重新打印/);
  ev('orders=[paused];renderGrid(false)');
  let html = w.el('orderList').innerHTML;
  assert.doesNotMatch(html, /重新打印/);
  assert.match(html, /⚠ 卡纸 · 已暂停/);
  ev('orders=[ready];renderGrid(false)');
  assert.doesNotMatch(w.el('orderList').innerHTML, /重新打印/);
  ev('orders=[ready];openOrderCtxMenu({preventDefault(){}}, "o_ready")');
  assert.match(w.el('ctxMenu').innerHTML, /openReprintModal\('o_ready'\)/);
  ev('orders=[failed,ready,paused];statusFilter=MGMT_VIEWS[0];renderGrid(false)');
  html = w.el('mgmtView').innerHTML;
  assert.equal((html.match(/重新打印/g) || []).length, 2);
  assert.equal((html.match(/print-job-bar is-alert/g) || []).length, 1);
  // P1-3: renderAll() refreshes the top printer pill after fetchPrinterStatus(); doLogout() resets printAlertsPrimed
  const pillClasses = new Set();
  w.el('cloudPrinterPill').classList = {
    add: c => pillClasses.add(c),
    remove: c => pillClasses.delete(c),
    toggle: (c, f) => (f === undefined ? (pillClasses.has(c) ? pillClasses.delete(c) : pillClasses.add(c)) : (f ? pillClasses.add(c) : pillClasses.delete(c))),
    contains: c => pillClasses.has(c)
  };
  ev('statusFilter="all";orders=[];callAdminApi=async a => a==="getPrinterStatus" ? { code:0, configured:true, online:true, printerName:"HP" } : { code:0 }');
  await ev('fetchPrinterStatus()');
  assert.equal(w.el('cloudPrinterPillText').textContent, '打印在线 · HP');
  assert.equal(pillClasses.has('is-alert'), false);
  ev('orders=[paused];renderAll(false)');
  assert.equal(w.el('cloudPrinterPillText').textContent, '⚠ 打印机异常：卡纸');
  assert.equal(pillClasses.has('is-alert'), true);
  assert.equal(pillClasses.has('is-online'), false);
  ev('orders=[interrupted];renderAll(false)');
  assert.equal(w.el('cloudPrinterPillText').textContent, '打印在线 · HP');
  assert.equal(pillClasses.has('is-alert'), false);
  assert.equal(pillClasses.has('is-online'), true);

  // Cancelled-order stale printJob UI (legacy queued/sent+alert, cancelled, and printed)
  w.ctx.cQueued = { ...base, _id: 'ord_can_q01', status: 'cancelled', printJob: { id: 'pjc1', status: 'queued', progress: prog(['queued', 'queued', 'queued'], { phase: 'queued', completedFiles: 0, currentIndex: -1 }) } };
  w.ctx.cSentAlert = { ...base, _id: 'ord_can_s02', status: 'cancelled', printJob: { ...w.ctx.paused.printJob, id: 'pjc2' } };
  w.ctx.cCancelled = { ...base, _id: 'ord_can_c03', status: 'cancelled', printJob: { ...w.ctx.paused.printJob, id: 'pjc3', status: 'cancelled' } };
  w.ctx.cPrinted = { ...base, _id: 'ord_can_p04', status: 'cancelled', printJob: { ...w.ctx.ready.printJob, id: 'pjc4', status: 'printed' } };
  for (const name of ['cQueued', 'cSentAlert', 'cCancelled', 'cPrinted']) {
    assert.equal(ev(`isPrintJobActive(${name})`), false, `${name} inactive`);
    assert.equal(ev(`activePrintAlert(${name})`), null, `${name} no alert`);
    assert.equal(ev(`renderPrintAlertBar(${name})`), '', `${name} no alert bar`);
    assert.equal(ev(`getFilePrintStatus(${name}, ${name}.files[0], 0)`), null, `${name} no file 0 status`);
    assert.equal(ev(`getFilePrintStatus(${name}, ${name}.files[1], 1)`), null, `${name} no file 1 status`);
    assert.equal(ev(`renderCompactPrintBadge(${name})`), '', `${name} no compact badge`);
    assert.equal(ev(`renderPrintJobBar(${name}.printJob, ${name})`), '', `${name} no job bar`);
  }
  assert.equal(ev('renderPrintJobBar({ status: "cancelled" })'), '', '1-arg cancelled printJob bar is empty');
  ev('orders=[cQueued,cSentAlert,cCancelled,cPrinted,paused];renderSidebar()');
  assert.equal(Number(w.el('navCount-printerQueue').textContent), 1, 'printerQueue nav count excludes cancelled orders');
  ev('statusFilter="printerQueue";renderMgmtView()');
  const qHtml = w.el('mgmtView').innerHTML;
  assert.match(qHtml, /o_pause/);
  for (const id of ['ord_can_q01', 'ord_can_s02', 'ord_can_c03', 'ord_can_p04']) assert.ok(!qHtml.includes(id), `printerQueue excludes ${id}`);
  ev('statusFilter="all";orders=[cPrinted,cSentAlert];renderGrid(false)');
  const listCanHtml = w.el('orderList').innerHTML;
  assert.ok(!listCanHtml.includes('已自动出纸') && !listCanHtml.includes('已出纸'), 'cancelled row omits 已自动出纸');
  assert.ok(!listCanHtml.includes('print-live-badge'), 'cancelled row omits live print badge');
  const cardCanHtml = ev('renderOrderCard(cSentAlert, 0, false)');
  assert.ok(!cardCanHtml.includes('print-job-bar') && !cardCanHtml.includes('btn-print-busy') && !cardCanHtml.includes('file-print-pill'));
  ev('orders=[cSentAlert];renderPrinterStatus()');
  assert.equal(pillClasses.has('is-alert'), false, 'cancelled alert order does not turn pill red');
  assert.equal(w.el('cloudPrinterPillText').textContent, '打印在线 · HP');

  // B: #loading starts hidden in markup and loadOrders never unhides it
  const adminHtmlSrc = fs.readFileSync(path.join(ROOT, 'admin-web/index.html'), 'utf8');
  assert.match(adminHtmlSrc, /<div id="loading" class="kpi-grid hidden">/);
  const loadClasses = new Set(['kpi-grid', 'hidden']);
  w.el('loading').classList = {
    add: c => loadClasses.add(c),
    remove: c => loadClasses.delete(c),
    toggle: (c, f) => (f === undefined ? (loadClasses.has(c) ? loadClasses.delete(c) : loadClasses.add(c)) : (f ? loadClasses.add(c) : loadClasses.delete(c))),
    contains: c => loadClasses.has(c)
  };
  let hiddenInFlight = false;
  w.ctx.callAdminApi = async () => { hiddenInFlight = loadClasses.has('hidden'); return { code: 0, data: [], hasMore: false, nextCursor: null }; };
  ev('statusFilter="all";orders=[];queryBusy=false');
  await ev('loadOrders(false, { skipStats: true })');
  assert.equal(hiddenInFlight, true, '#loading stays hidden while loadOrders runs');
  assert.equal(loadClasses.has('hidden'), true, '#loading stays hidden after loadOrders finishes');

  // C: 「全部」attribution period button (server ranges omit `all`, falls back to 「全部历史」)
  const mkPeriod = cents => ({ total: { count: 1, sheets: 2, totalCents: cents, paidCount: 1, paidCents: cents, unpaidCount: 0, unpaidCents: 0 }, groups: [] });
  w.ctx._tmpAttr = {
    ranges: { day: '2026-12-17', week: '2026-12-11 ~ 2026-12-17', month: '2026-11-18 ~ 2026-12-17' },
    periods: { day: mkPeriod(100), week: mkPeriod(200), month: mkPeriod(300), all: mkPeriod(9900) }
  };
  ev('attributionStats=_tmpAttr;setAttrPeriod("all")');
  assert.equal(ev('attrPeriod'), 'all');
  const kpiAll = w.el('ordersKpiStrip').innerHTML;
  assert.ok(kpiAll.includes('全店总打印金额（全部）'), 'KPI strip title shows 全部');
  assert.ok(kpiAll.includes('全部历史'), 'KPI strip range falls back to 全部历史');
  assert.ok(kpiAll.includes('¥99.00'), 'KPI strip displays periods.all total');
  assert.match(kpiAll, /class="is-on" onclick="setAttrPeriod\('all'\)">全部<\/button>/);
  const repAll = ev('renderReportAttributionCard(c => "¥" + ((c || 0) / 100).toFixed(2))');
  assert.ok(repAll.includes('四人分账与总打印金额（全部）'), 'report card title shows 全部');
  assert.ok(repAll.includes('¥99.00'), 'report card displays periods.all total');
  assert.match(repAll, /class="rec-seg-btn is-on" onclick="setAttrPeriod\('all'\)">全部<\/button>/);
  assert.equal(ev('buildClientAttribution([paused]).ranges.all'), '全部历史');
  ev('attributionStats=null;orders=[paused];setAttrPeriod("all")');

  // Rule A priority UI (admin-web/index.html)
  w.ctx.qUnpinnedLate = { ...base, _id: 'ord_qlate1', revision: 4, updatedAt: iso(10000), printJob: { id: 'pjq1', status: 'queued', priority: 0 } };
  w.ctx.qUnpinnedEarly = { ...base, _id: 'ord_qearl2', revision: 5, updatedAt: { $date: iso(40000) }, printJob: { id: 'pjq2', status: 'queued', priority: 0 } };
  w.ctx.qPinnedLow = { ...base, _id: 'ord_qpinl3', status: 'ready', revision: 6, updatedAt: iso(5000), printJob: { id: 'pjq3', status: 'queued', reprint: true, priority: 1000 } };
  w.ctx.qPinnedHigh = { ...base, _id: 'ord_qpinh4', revision: 7, updatedAt: iso(2000), printJob: { id: 'pjq4', status: 'queued', priority: 2000 } };
  w.ctx.qReadyPlain = { ...base, _id: 'ord_qrpln5', status: 'ready', updatedAt: iso(50000), printJob: { id: 'pjq5', status: 'queued', reprint: false } };
  for (const name of ['qUnpinnedLate', 'qUnpinnedEarly', 'qPinnedLow', 'qPinnedHigh']) assert.equal(ev(`canPrioritizePrint(${name})`), true, `${name} can prioritize`);
  for (const name of ['paused', 'cQueued', 'qReadyPlain', 'ready']) assert.equal(ev(`canPrioritizePrint(${name})`), false, `${name} cannot prioritize`);
  assert.ok(ev('renderCompactPrintBadge(qPinnedHigh)').includes('↑ 已置顶 · '));
  assert.ok(!ev('renderCompactPrintBadge(qUnpinnedLate)').includes('已置顶'));
  assert.ok(ev('renderPrintJobBar(qPinnedHigh.printJob, qPinnedHigh)').includes('已置顶 · '));
  assert.ok(!ev('renderPrintJobBar(qUnpinnedLate.printJob, qUnpinnedLate)').includes('已置顶'));
  ev('orders=[qUnpinnedLate,qPinnedLow,qUnpinnedEarly,qPinnedHigh,paused,failed];statusFilter="printerQueue";renderMgmtView()');
  const pqHtml = w.el('mgmtView').innerHTML;
  const pqOrder = ['o_pause', 'ord_qpinh4', 'ord_qpinl3', 'ord_qearl2', 'ord_qlate1', 'o_failed'].map(id => pqHtml.indexOf(id));
  assert.ok(pqOrder.every(i => i >= 0) && pqOrder.every((pos, i) => i === 0 || pqOrder[i - 1] < pos), `unexpected printerQueue order: ${pqOrder}`);
  assert.ok(pqHtml.includes('↑ 插队') && pqHtml.includes('取消插队'));
  ev('statusFilter="all";orders=[qUnpinnedLate,qPinnedLow];renderGrid(false)');
  const priListHtml = w.el('orderList').innerHTML;
  assert.match(priListHtml, /togglePrintPriority\('ord_qlate1', true\)[^>]*>↑ 插队<\/button>/);
  assert.match(priListHtml, /togglePrintPriority\('ord_qpinl3', false\)[^>]*>取消插队<\/button>/);
  assert.match(ev('renderOrderCard(qUnpinnedLate, 0, false)'), /togglePrintPriority\('ord_qlate1', true\)[^>]*>↑ 插队<\/button>/);
  assert.match(ev('renderOrderCard(qPinnedHigh, 0, false)'), /togglePrintPriority\('ord_qpinh4', false\)[^>]*>取消插队<\/button>/);
  ev('globalThis.priCalls=[];orders=[qUnpinnedLate];callAdminApi=async(a,p)=>{priCalls.push([a,p]);const cur=findOrderById(p.orderId);return {code:0,order:{...cur,revision:(cur.revision||0)+1,printJob:{...cur.printJob,priority:p.prioritize?999:0}}}}');
  await ev('togglePrintPriority("ord_qlate1", true)');
  await ev('togglePrintPriority("ord_qlate1", false)');
  assert.equal(JSON.stringify(ev('priCalls')), JSON.stringify([
    ['prioritizePrint', { orderId: 'ord_qlate1', prioritize: true, expectedRevision: 4 }],
    ['prioritizePrint', { orderId: 'ord_qlate1', prioritize: false, expectedRevision: 5 }]
  ]));
  assert.equal(ev('busyOrderIds.size'), 0);

  w.ctx.localStorage.removeItem = () => {};
  w.el('loginMode').dataset = {};
  ev('printAlertsPrimed=true;seenPrintAlerts.add("k");doLogout()');
  assert.equal(ev('printAlertsPrimed'), false, 'doLogout resets printAlertsPrimed');
  assert.equal(ev('seenPrintAlerts.size'), 0, 'doLogout clears seenPrintAlerts');
});

(async () => {
  const argv = process.argv.slice(2);
  let filter = '';
  let quiet = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--only' || argv[i] === '--grep') {
      filter = String(argv[++i] || '').toLowerCase();
    } else if (argv[i].startsWith('--only=')) {
      filter = argv[i].slice('--only='.length).toLowerCase();
    } else if (argv[i].startsWith('--grep=')) {
      filter = argv[i].slice('--grep='.length).toLowerCase();
    } else if (argv[i] === '--quiet' || argv[i] === '-q') {
      quiet = true;
    }
  }
  const selected = filter ? tests.filter(([name]) => name.toLowerCase().includes(filter)) : tests;
  if (filter && !selected.length) {
    console.error(`No test matched --only ${JSON.stringify(filter)}`);
    process.exit(1);
  }
  let passed = 0, failed = 0;
  for (const [name, fn] of selected) {
    try {
      await fn();
      if (!quiet) console.log('PASS', name);
      passed++;
    } catch (e) {
      console.error('FAIL', name, e && e.stack ? e.stack : e);
      failed++;
    }
  }
  console.log(`${passed}/${selected.length} print-progress-cover tests passed${filter ? ` (filtered by ${JSON.stringify(filter)})` : ''}`);
  if (failed) process.exit(1);
})();
