// 云函数：createOrder
// 服务端识别页数并自动计价（自动打印版），防止客户端篡改。
// 全部文件页数识别成功 → 建单即生成正式报价（quoteApprovedBy='auto'），顾客立刻可付款；
// 任一文件无法识别页数 → 拒单并提示转 PDF，不再产生「待核价」订单。
// 注意：默认快照预算20秒，平台建议至少30秒；配置与实际大文件仍需云端验证。
const cloud = require('wx-server-sdk');
const crypto = require('crypto');
const Quote = require('./quote');
const Request = require('./orderRequest');
const Gate = require('./rateLimit'); // 下单闸门：30秒窗口全店10次/单人2次，结果查询绕行（见 rateLimit.js）
const PrintPdf = require('./printPdf');
const Processing = require('./fileProcessing');
const Stations = require('./stations');

// 单份文件识别超时保护；计入快照处理总预算。
const DETECT_TIMEOUT_MS = Processing.PARSE_TIMEOUT_MS;
// ===== 订阅消息模板 ID =====
// 环境变量优先（控制台配置了就用控制台的）；否则用下面引号里的值。
// 拿到模板 ID 后直接填进引号即可，无需去控制台配环境变量。
// 模板「备忘录任务提醒」(17066)：任务名称=thing1、任务编号=number3（纯数字）、提醒时间=time7
const TPL_ORDER = process.env.SUBSCRIBE_TEMPLATE_ID_ORDER || 'esqwD6QCpY6TF0H_BW0d-nWMpyYffKava45krI1-qNQ'; // 下单成功

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

// ===== 可信文件归属（P0-A 返修）=====
// 订单文件一律来自 fileLedger 台账（uploadId），不采信任何客户端自报 fileID——
// 云函数以管理权限代替顾客访问对象，只查前缀/路径/存在性无法证明归属，旧兼容通道已整体移除。
// 旧版小程序客户端会收到明确的「请更新小程序」提示；已有订单不受影响（查看走订单自身引用）。

// 快照固化预算：把所有文件复制到服务端控制的 order/ 目录的最长时间。
// 可用环境变量覆盖，默认45秒（包含解析），云端函数超时建议配 60 秒；另留数据库和收尾时间。
const SNAPSHOT_BUDGET_MS = Processing.snapshotBudget(process.env.SNAPSHOT_BUDGET_MS);
const READ_CONCURRENCY = 8;
const SNAPSHOT_CONCURRENCY = 6;
const DELETE_BATCH_SIZE = 50;

// 限并发池：出错后停止派发新任务，但会等所有在途任务全部落定后再抛错，避免并发写尚未结束就回滚。
async function runPool(items, limit, worker) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let next = 0;
  let firstErr = null;
  const workers = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workers }, async () => {
    while (!firstErr) {
      const idx = next++;
      if (idx >= items.length) return;
      try {
        results[idx] = await worker(items[idx], idx);
      } catch (err) {
        if (!firstErr) firstErr = err;
        return;
      }
    }
  }));
  if (firstErr) throw firstErr;
  return results;
}

// 订阅消息 time 字段要求的格式：「2026年8月22日 10:30」（斜杠格式会被微信拒收）
function fmtTime() {
  const d = new Date(Date.now() + 8 * 3600 * 1000); // 统一北京时间
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

// 发送订阅消息（下单/核价/打印完成/取消）。模板 ID 见文件顶部 TPL_*（环境变量可覆盖），未配置则跳过。
async function sendSubscribe(openid, templateId, data, page) {
  if (!templateId || !openid) return false;
  try {
    const req = {
      touser: openid,
      templateId: templateId,
      page: page || 'pages/orders/orders',
      data: data
    };
    const mpState = String(process.env.SUBSCRIBE_MINIPROGRAM_STATE || '').trim();
    if (['developer', 'trial', 'formal'].includes(mpState)) req.miniprogramState = mpState;
    await cloud.openapi.subscribeMessage.send(req);
    return true;
  } catch (err) {
    console.warn('订阅消息发送失败（不影响主流程）:', err && (err.errCode || ''), err && (err.errMsg || err.message));
    return false;
  }
}

async function create(event, context, request) {
  const wxContext = cloud.getWXContext();
  const openid = wxContext.OPENID;

  if (!openid || !wxContext.ENV) return { code: -1, message: '登录状态无效，请重新进入小程序' };
  const { files, delivery, pickupMode, pickupTime, remark, address, phone } = event || {};
  const appointment = Request.appointment(event);

  // 参数校验
  if (!Array.isArray(files) || files.length === 0) {
    return { code: -1, message: '请上传至少一个文件' };
  }
  if (files.length > 50) {
    return { code: -1, message: '一次最多 50 个文件' };
  }

  // 取件方式与配送联系信息前置校验（纯内存校验，先于数据库查询）
  const validPickupMode = pickupMode === 'delivery' || pickupMode === 'pickup' ? pickupMode : (delivery ? 'delivery' : '');
  const useDelivery = validPickupMode === 'delivery';

  // 并行拉取：待打印单数、营业状态、打印点配置、打印电脑在线状态、用户头像昵称（五者互不依赖，合并一次等待）
  const [pendingCnt, shopRes, stationsList, printerOnlineMap, userRes] = await Promise.all([
    db.collection('orders').where({ _openid: openid, status: 'pending' }).count().catch(() => null),
    db.collection('settings').doc('shop').get().catch(() => null),
    Stations.readStations(db).catch(() => Stations.normalizeStationsConfig(null)),
    Stations.readPrinterOnlineMap(db).catch(() => ({})),
    db.collection('users').where({ _openid: openid }).get().catch(err => {
      console.warn('读取用户昵称失败（不影响下单）:', err.message);
      return null;
    })
  ]);

  // 防灌单：期末高峰放宽至每人同时最多 20 笔待打印任务
  if (pendingCnt && pendingCnt.total >= 20) {
    return { code: -1, message: '您有多笔打印任务待处理，请等待印好后再提交' };
  }

  // 取件方式校验
  if (!validPickupMode) {
    return { code: -1, message: '请选择取件方式' };
  }

  // 店主休息中：服务端兜底拦截（网页后台「休息中」写入 settings/shop.open=false）。
  // 小程序首页的提示只是前端拦截，页面停留中的顾客仍可能提交订单，必须以服务端为准；
  // settings 集合未建 / 读取失败 → 按营业中处理（查询故障不阻断生意，与 getShopStatus 口径一致）
  if (shopRes && shopRes.data && shopRes.data.open === false) {
    return { code: -1, message: '店主休息中，暂停接单，请营业后再下单' };
  }

  // 打印点归属（2026-12-20 店主拍板）：不再接受客户端点位参数，旧的 1/2 号专属码一律忽略；
  // 整笔订单按服务端算出的订单金额分给一台打印机（单笔不拆）：≥ ¥8.00 归 1 号，< ¥8.00 归 2 号；
  // 负责人自己下的单固定分给自己那台机器。金额要等正式报价出来才有，所以这里只做「有没有点位可接单」
  // 的前置检查（别让顾客白等文件处理），具体分给谁在建单前按金额定（见下方 autoApprove 之后）。
  const callerUser = userRes && Array.isArray(userRes.data) ? userRes.data : [];
  let ownStationId = '';
  for (const u of callerUser) {
    const info = Stations.resolveMiniAdmin(u);
    if (info.role === 'station_admin' && info.stationId) { ownStationId = info.stationId; break; }
  }
  const ownStation = ownStationId ? Stations.findStation(stationsList, ownStationId) : null;
  // 负责人自己那台「休息暂停中」时不接单；若自己那台不在线而另一台营业中分流点位在线，也自动转给在线那台（店主 2026-12-21 要求）。
  const openSplitStations = Stations.openStations(stationsList).filter(s => s.id === 's1' || s.id === 's2');
  const hasAnyOnlineSplitStation = openSplitStations.some(s => !!(printerOnlineMap[s.id] && printerOnlineMap[s.id].online));
  const ownStationOnline = !!(ownStation && printerOnlineMap[ownStation.id] && printerOnlineMap[ownStation.id].online);
  const ownStationForOrder = ownStation && ownStation.enabled !== false && ownStation.open !== false && (ownStationOnline || !hasAnyOnlineSplitStation)
    ? ownStation
    : null;
  if (!ownStationForOrder && !Stations.openStations(stationsList).length) {
    return { code: -1, message: '当前没有可接单的打印点，请稍后再试' };
  }
  const enrichedStations = await Stations.enrichStationsWithManagers(db, stationsList, cloud).catch(() => stationsList);
  const stationContacts = Stations.stationContactsOf(enrichedStations);

  // 配送订单必须有地址和手机号
  if (useDelivery) {
    if (!address || !String(address).trim()) {
      return { code: -1, message: '请填写配送地址' };
    }
    if (!phone || !String(phone).trim()) {
      return { code: -1, message: '请填写手机号' };
    }
  }

  // ===== 文件归属验证（P0-A 返修，先于计价）=====
  // 每个文件必须持有台账 uploadId（reserved→uploaded 由 fileLedger 云函数认定归属），
  // fileID 一律取台账服务端值；客户端自报 fileID 不再有任何兼容分支（A1）。
  for (const f of files) {
    if (!f || !f.uploadId || String(f.uploadId).length > 64) {
      return { code: -1, message: `文件「${(f && f.name) || '未命名'}」缺少有效上传凭证，请更新小程序到最新版本后重新上传` };
    }
  }
  const uploadRows = await runPool(files, READ_CONCURRENCY, async f => {
    try { return (await db.collection('fileUploads').doc(String(f.uploadId)).get()).data || null; }
    catch (e) { return null; }
  });
  const resolved = [];
  for (let fi = 0; fi < files.length; fi++) {
    const f = files[fi];
    const row = uploadRows[fi];
    if (!row || row._openid !== openid) {
      return { code: -1, message: `文件「${f.name || '未命名'}」的上传记录不存在或无权使用，请删除后重新上传` };
    }
    if (row.state !== 'uploaded' || !row.fileID) {
      return { code: -1, message: `文件「${f.name || '未命名'}」尚未完成上传确认或已失效，请稍候重试或重新上传` };
    }
    const fileID = String(row.fileID);
    const parts = fileID.replace(/^cloud:\/\//, '').split('/');
    if (!fileID.startsWith('cloud://') || fileID.length > 200 ||
        !parts[0].startsWith(wxContext.ENV + '.') || parts.slice(1).join('/') !== row.cloudPath ||
        !String(row.cloudPath || '').startsWith('print-files/pending/')) {
      return { code: -1, message: '文件上传记录无效，请重新上传' };
    }
    if (resolved.some(rv => rv.rowId === row._id)) return { code: -1, message: '同一上传文件不能重复加入，请调整份数或分别上传' };
    if (row.printPdfVersion !== PrintPdf.VERSION || !/^[a-f0-9]{64}$/.test(row.printPdfSha256 || '') || f.printPdfSha256 !== row.printPdfSha256) {
      return { code: -1, message: '请先完成打印 PDF 处理并核对预览，再提交订单' };
    }
    const pdfID = String(row.printPdfFileID || ''), pdfParts = pdfID.replace(/^cloud:\/\//, '').split('/');
    if (!pdfID.startsWith('cloud://') || pdfID.length > 200 || !pdfParts[0].startsWith(wxContext.ENV + '.') ||
        pdfParts.slice(1).join('/') !== row.printPdfPath || !String(row.printPdfPath).startsWith('print-files/prepared/')) {
      return { code: -1, message: '打印 PDF 记录无效，请重新处理文件' };
    }
    resolved.push({ index: fi, name: f.name, fileName: row.printPdfName, rowId: row._id, fileID,
      printPdfFileID: pdfID, printPdfSha256: row.printPdfSha256, cloudPath: row.cloudPath });
  }

  // 自动打印版：先按客户端参数预估展示；最终页数与价格一律以服务端识别为准（见下方固化快照后的识别）。
  const processedFiles = [];
  for (let fi = 0; fi < files.length; fi++) {
    const f = files[fi], rv = resolved[fi];
    const safeName = String(rv.fileName || '打印文件.pdf').substring(0, 80);
    const safeFileID = rv.fileID;
    const safeId = String(f.id || rv.rowId).substring(0, 40);
    try {
      const estimate = Quote.estimateFile(f);
      if (processedFiles.some(pf => pf.id === safeId)) throw new Error('文件标识重复，请重新选择文件');
      processedFiles.push({
        id: safeId, name: safeName, originalName: String(f.name || '').substring(0, 80), fileID: safeFileID, trusted: true, uploadId: rv.rowId, printPdfSha256: rv.printPdfSha256,
        pages: estimate.pages, detectedPages: null, copies: estimate.copies,
        color: !!f.color, colorPages: estimate.colorPages, singleSidedPages: estimate.singleSidedPages, doubleSided: !!f.doubleSided,
        printRange: estimate.printRange, printPages: estimate.printPages,
        estimatedPriceCents: estimate.priceCents, estimatedPrice: estimate.price,
        price: null, priceCents: null, pricePending: true, isEstimated: true, pdfParseSkipped: false
      });
    } catch (err) { return { code: -1, message: `文件「${safeName}」${err.message}` }; }
  }

  // 读取下单人头像昵称手机号，冗余写入订单（老板靠手机号联系下单人；之后改名不影响历史订单）
  const deliveryPhone = useDelivery ? String(phone || '').trim().substring(0, 20) : '';
  let customer = { nickname: '', avatarFileID: '', phone: deliveryPhone };
  if (userRes && Array.isArray(userRes.data) && userRes.data.length > 0) {
    const profilePhone = String(userRes.data[0].phone || '').trim().substring(0, 20);
    customer = {
      nickname: String(userRes.data[0].nickname || '').substring(0, 20),
      avatarFileID: String(userRes.data[0].avatarFileID || '').substring(0, 200),
      // 资料里的手机号优先；旧账号资料里没有手机号时，配送单退回用配送联系电话
      phone: /^1[3-9]\d{9}$/.test(profilePhone) ? profilePhone : deliveryPhone
    };
  }

  // 先抢占再复制；每次请求使用独立 token，失败请求只能回收自己的快照。
  // 快照预期 ID 在上传前登记，上传响应丢失或回滚失败时仍有恢复线索。
  const bindingToken = crypto.randomBytes(12).toString('hex');
  await Request.phase(db, request, 'copying', { bindingToken });
  const claimed = [];
  const snapshotStart = Date.now();
  const checkBudget = () => {
    if (Date.now() - snapshotStart >= SNAPSHOT_BUDGET_MS) {
      throw Object.assign(new Error('文件处理时间超限'), { userMessage: '文件处理时间超限，请减少单次下单的文件数量后重试' });
    }
  };
  const rollback = async () => {
    await runPool(claimed, SNAPSHOT_CONCURRENCY, async rv => {
      try {
        // 建单可能已成功但响应丢失：没有证明快照无引用，绝不回收或释放上传位。
        const used = await db.collection('orders').where({ 'files.fileID': rv.snapshotFileID }).count();
        if (used.total > 0) return;
        const del = await cloud.deleteFile({ fileList: [rv.snapshotFileID] });
        const entry = (del.fileList || []).find(e => e && e.fileID === rv.snapshotFileID);
        if (!entry || entry.status !== 0) throw new Error('快照删除结果未确认');
        await db.collection('fileUploads')
          .where({ _id: rv.rowId, state: 'binding', bindingToken })
          .update({ data: { state: 'uploaded', snapshotFileID: '', snapshotPath: '', bindingToken: '', updatedAt: db.serverDate() } });
      } catch (err) {
        // 保持 binding 与快照定位信息；清理函数在保护窗口后核对订单引用再重试。
        console.warn('快照回滚待恢复:', rv.rowId, err.message);
        await db.collection('fileUploads').where({ _id: rv.rowId, state: 'binding', bindingToken })
          .update({ data: { lastError: '快照回滚待核对，请勿重复提交', updatedAt: db.serverDate() } }).catch(() => {});
      }
    });
  };

  let orderWriteStarted = false;
  try {
    for (const rv of resolved) {
      rv.snapshotPath = `print-files/order/${bindingToken}/${rv.rowId}.pdf`;
      const bucket = rv.fileID.replace(/^cloud:\/\//, '').split('/')[0];
      rv.snapshotFileID = `cloud://${bucket}/${rv.snapshotPath}`;
      if (rv.snapshotFileID.length > 200) throw new Error('文件存储标识过长，请重新上传');
    }
    await runPool(resolved, SNAPSHOT_CONCURRENCY, async rv => {
      checkBudget();
      const claim = await Request.claimUpload(db, request, rv.rowId, openid, bindingToken, rv.snapshotFileID, rv.snapshotPath);
      if (!claim.stats || claim.stats.updated !== 1) {
        throw new Error(`文件「${rv.name || '未命名'}」正在处理或已失效，请先查看订单后再重试`);
      }
      claimed.push(rv);
    });
    claimed.sort((a, b) => a.index - b.index);

    await runPool(claimed, SNAPSHOT_CONCURRENCY, async rv => {
      checkBudget();
      const dl = await Processing.withTimeout(() => cloud.downloadFile({ fileID: rv.printPdfFileID }), SNAPSHOT_BUDGET_MS - (Date.now() - snapshotStart));
      checkBudget();
      if (crypto.createHash('sha256').update(dl.fileContent).digest('hex') !== rv.printPdfSha256) throw Error('打印 PDF 已变化，请返回重新处理并核对预览');
      // 同一份已验指纹的不可变字节并行执行：上传订单快照 + 核验页数；
      // 使用 allSettled 确保在途上传一定落定后再进入任何错误回滚，同时省去重复回读下载的整轮往返。
      const [upRes, inspectRes] = await Promise.allSettled([
        cloud.uploadFile({ cloudPath: rv.snapshotPath, fileContent: dl.fileContent }),
        PrintPdf.inspect(dl.fileContent, Math.min(DETECT_TIMEOUT_MS, Math.max(1, SNAPSHOT_BUDGET_MS - (Date.now() - snapshotStart))))
      ]);
      if (upRes.status === 'rejected') throw upRes.reason;
      if (inspectRes.status === 'rejected') throw inspectRes.reason;
      const up = upRes.value;
      const detected = inspectRes.value;
      if (up.fileID !== rv.snapshotFileID) throw new Error('文件快照标识与预期不符，请联系店家核对');
      if (detected.sha256 !== rv.printPdfSha256) throw Error('打印 PDF 快照与已核对文件不一致');
      checkBudget();
      const pf = processedFiles[rv.index];
      pf.pages = detected.pages;
      pf.pageCountSource = 'content';
      pf.pageCountVerified = true;
      pf.detectedPages = detected.pages;
      pf.isEstimated = false;
      pf.pdfParseSkipped = false;
      try {
        const estimate = Quote.estimateFile(pf);
        pf.printPages = estimate.printPages;
        pf.printRange = estimate.printRange;
        pf.colorPages = estimate.colorPages;
        pf.singleSidedPages = estimate.singleSidedPages;
        pf.estimatedPriceCents = estimate.priceCents;
        pf.estimatedPrice = estimate.price;
      } catch (err) { throw Object.assign(new Error(err.message), { userMessage: `文件「${pf.name}」${err.message}` }); }
      checkBudget();
    });
    processedFiles.forEach((pf, i) => { pf.fileID = resolved[i].snapshotFileID; });

    // 建单即自动定价：全部文件页数已由服务端识别，直接生成正式报价（actor='auto'），顾客立刻可付款。
    let quote;
    try { quote = Quote.autoApprove({ status: 'pending', paymentStatus: 'unpaid', files: processedFiles, pickupMode: validPickupMode }, new Date()); }
    catch (err) { throw Object.assign(new Error(err.message), { userMessage: err.message }); }
    // 按金额定打印点：必须用服务端刚算出的正式金额（不能用客户端自报的预估价），
    // 且必须在写订单之前定好——否则打印任务没有归属点位，哪台打印电脑都领不到。
    // 目标点位「休息暂停中」或打印电脑不在线（另一台营业且在线时）自动退给另一台（负责人自己下的单同理）。
    const pickedStation = ownStationForOrder || Stations.chooseStationByAmount(stationsList, quote.totalPriceCents, printerOnlineMap);
    if (!pickedStation) {
      throw Object.assign(new Error('当前没有可接单的打印点，请稍后再试'), { userMessage: '当前没有可接单的打印点，请稍后再试' });
    }
    const resolvedStation = enrichedStations.find(s => s && s.id === pickedStation.id) || pickedStation;
    const resolvedStationContact = Stations.stationContactOf(resolvedStation);
    orderWriteStarted = true;
    await Request.phase(db, request, 'committing');
    const addRes = await Request.commit(db, request, {
        _openid: openid,
        schemaVersion: 2, revision: 0, requestId: event.requestId, businessDigest: request.digest,
        transferReports: [], receipts: [], refundTasks: [], cancellationHistory: [], operations: [],
        financialNeedsAttention: false, cancellationNeedsAttention: false,
        customer: customer,
        files: processedFiles,
        delivery: useDelivery,
        ...quote,
        estimatedTotalCents: quote.totalPriceCents,
        pickupMode: validPickupMode,
        pickupTime: appointment.pickupTime, pickupAt: appointment.pickupAt, pickupTimezone: appointment.pickupTimezone,
        address: useDelivery ? String(address).trim().substring(0, 100) : '',
        phone: useDelivery ? String(phone).trim().substring(0, 20) : '',
        remark: (remark || '').substring(0, 200),
        status: 'pending',
        paymentMode: 'offline',
        paymentStatus: 'unpaid',
        ...(resolvedStation ? { stationId: resolvedStation.id, stationName: resolvedStation.name } : {}),
        createdAt: db.serverDate(),
        updatedAt: db.serverDate()
    });

    // 订单已原子落库：台账落绑、未引用 pending 原件批量清理、订阅消息三路并行收尾，大幅缩短顾客等待。
    const totalPrintPages = quote.files.reduce((sum, f) => sum + (f.printPages || f.pages || 0) * (f.copies || 1), 0);
    await Promise.all([
      runPool(claimed, READ_CONCURRENCY, async rv => {
        await db.collection('fileUploads').where({ _id: rv.rowId, state: 'binding', bindingToken })
          .update({ data: { state: 'bound', orderId: addRes._id, updatedAt: db.serverDate() } })
          .catch(err => { console.warn('订单已建，台账落绑待恢复:', rv.rowId, err.message); });
      }),
      (async () => {
        const unused = [];
        await runPool(claimed, READ_CONCURRENCY, async rv => {
          try {
            // 即使历史订单仍引用某个 pending 原件，也不能借新订单落绑误删它。
            const used = await db.collection('orders').where({ 'files.fileID': rv.fileID }).count();
            if (used.total === 0) unused.push(rv.fileID);
          } catch (e) {
            console.warn('pending 原件删除待重试:', rv.fileID, e.message);
          }
        });
        const uniqueUnused = [...new Set(unused)];
        for (let i = 0; i < uniqueUnused.length; i += DELETE_BATCH_SIZE) {
          const batch = uniqueUnused.slice(i, i + DELETE_BATCH_SIZE);
          try {
            const del = await cloud.deleteFile({ fileList: batch });
            const list = del.fileList || [];
            for (const fid of batch) {
              const entry = list.find(e => e && e.fileID === fid);
              if (!entry || entry.status !== 0) console.warn('pending 原件删除待重试:', fid);
            }
          } catch (e) {
            console.warn('pending 原件批量删除待重试:', e.message);
          }
        }
      })(),
      (() => {
        const shortCode = addRes._id.slice(-6).toUpperCase();
        const parsedNo = /^[0-9A-F]{1,8}$/.test(shortCode) ? parseInt(shortCode, 16) : NaN;
        const numericNo = Number.isFinite(parsedNo) && parsedNo > 0 ? parsedNo : ((Date.now() % 900000) + 100000);
        return sendSubscribe(openid, TPL_ORDER, {
          thing1: { value: `打印已提交#${shortCode}共${totalPrintPages}页`.substring(0, 20) },
          number3: { value: String(numericNo) },
          time7: { value: fmtTime() }
        });
      })()
    ]);

    return {
      code: 0, state: 'succeeded', requestId: event.requestId, businessDigest: request.digest,
      message: '提交成功，等待打印',
      orderId: addRes._id,
      ...(resolvedStation ? { stationId: resolvedStation.id, stationName: resolvedStation.name } : {}),
      ...(resolvedStationContact ? { stationContact: resolvedStationContact } : {}),
      ...(stationContacts.length ? { stationContacts } : {}),
      paymentMode: 'offline',
      totalPrice: quote.totalPrice,
      totalPriceCents: quote.totalPriceCents,
      pricePending: false,
      quoteStatus: 'approved', quoteVersion: quote.quoteVersion, estimatedTotalCents: quote.totalPriceCents,
      pdfParseSkipped: processedFiles.some(f => f.pdfParseSkipped),
      files: quote.files.map(f => ({ name: f.name, pages: f.pages, price: f.price, pricePending: f.pricePending,
        pageCountSource: f.pageCountSource, pageCountVerified: f.pageCountVerified }))
    };
  } catch (err) {
    if (err.error === 'FILE_PROCESSING_TIMEOUT') err.userMessage = err.message;
    if (orderWriteStarted) {
      // SDK 抛错不能证明事务未提交；保留材料和占用，保护窗口后再恢复。
      for (const rv of claimed) {
        await db.collection('fileUploads').where({ _id: rv.rowId, state: 'binding', bindingToken })
          .update({ data: { lastError: '订单写入结果待核对，请先查看订单页', updatedAt: db.serverDate() } }).catch(() => {});
      }
    } else {
      await rollback();
    }
    console.error('创建订单未完成:', err);
    // 明确失败时把真实原因（如「请转成 PDF」）存进 journal，找回结果不再误导用户反复查询
    await Request.failed(db, request, orderWriteStarted ? '文件处理或下单结果需查询' : (err.userMessage || '文件处理或下单未完成'), orderWriteStarted).catch(() => {});
    return { code: -1, state: orderWriteStarted ? 'unknown' : 'failed', error: orderWriteStarted ? 'RESULT_UNKNOWN' : 'BUSINESS_RULE', retryable: orderWriteStarted, message: err.userMessage || '文件处理或下单未完成，请保留请求身份并查询结果' };
  }

}
exports.main = async (event = {}, context) => {
  const { OPENID: owner, ENV } = cloud.getWXContext();
  if (!owner || !ENV) return { code: -1, state: 'failed', error: 'FORBIDDEN', message: '登录状态无效，请重新进入小程序', retryable: false };
  let request;
  try {
    if (event.action === 'getRequestResult') return await Request.result(db, owner, event.requestId);
    // 下单闸门（见 rateLimit.js）：结果查询已在上面绕行；新提交在进入台账与文件处理前先过闸。
    const limited = await Gate.check(db, owner);
    if (limited) return limited;
    const normalized = Request.normalize(event);
    request = await Request.claim(db, owner, event.requestId, normalized.digest, normalized.body.files.map(f => f.uploadId));
    if (request.response) return request.response;
    request.digest = normalized.digest;
    const result = await create({ ...normalized.body, requestId: event.requestId }, context, request);
    if (result.code !== 0 && result.state !== 'unknown') await Request.failed(db, request, result.message);
    return result.code === 0 || result.state ? result : { ...result, state: 'failed', error: 'BUSINESS_RULE', retryable: false };
  } catch (e) {
    if (request?.key) await Request.failed(db, request, '提交校验失败，可沿用原请求重试').catch(() => {});
    return { code: -1, state: 'failed', error: e.error || 'INTERNAL_ERROR', message: e.error ? e.message : '服务暂不可用，请保留请求身份查询结果', retryable: !e.error };
  }
};
