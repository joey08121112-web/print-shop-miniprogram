// Shared WeChat Cloud print-queue rules used by updateOrder and adminApi.
// Token stays on the shop's print PC; cloud only stores and compares its SHA-256 fingerprint.
// At-most-once: a queued job transitions to `sent` atomically before temp URLs leave the server.
const crypto = require('crypto');
const Life = require('./orderLifecycle');
const Service = require('./orderService');
const Stations = require('./stations');

const PRINTER_DOC_ID = 'printer';
const PRINTER_LOCK_PREFIX = 'printerLock_';
const ONLINE_WINDOW_MS = 90 * 1000;
const HEX64 = /^[a-f0-9]{64}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43,128}$/;
const PROGRESS_PHASES = ['queued', 'downloading', 'printing', 'cover', 'done', 'failed'];
const FILE_STATUSES = ['queued', 'printing', 'done', 'failed'];
const COVER_STATUSES = ['pending', 'printing', 'done', 'skipped'];
const MAX_PROGRESS_FILES = 50;
// 打印机异常（打印电脑上报）：代码与 print-helper/auto-print.cjs 的 ALERT_CODES 保持一致。
const ALERT_CODES = ['paperjam', 'paperout', 'notoner', 'dooropen', 'offline', 'userintervention', 'service', 'binfull', 'paused', 'error', 'stalled'];
const ALERT_NOTIFY_DOC_ID = 'printAlertNotify';
// 微信一次性订阅：店主点一次「允许」只能发一条，这里记每位店主还剩几条可发（上限防刷）。
const ALERT_CREDITS_MAX = 30;
// 文件自上传起 24 小时自动删除，过了这个点的订单没法重新打印。
const FILE_RETENTION_MS = 24 * 3600 * 1000;
// 打印电脑领走任务后任务一直是 sent，等出纸期间每分钟至少报一次进度。超过这个时间没有任何更新，
// 说明打印电脑那边已经不在处理它（比如修打印机时重启了电脑）——不算「正在打印」，允许重新打印。
const STALE_SENT_MS = 10 * 60 * 1000;
// 通知店主用的短句（订阅消息 thing 字段 ≤ 20 字）。
const ALERT_TEXT = {
  paperjam: '打印机卡纸，订单已暂停',
  paperout: '打印机缺纸，订单已暂停',
  notoner: '打印机缺墨，订单已暂停',
  dooropen: '打印机盖未关，订单已暂停',
  offline: '打印机脱机，订单已暂停',
  userintervention: '打印机需人工处理，请查看',
  service: '打印机需维修，订单已暂停',
  binfull: '打印机出纸盒满，已暂停',
  paused: '打印被暂停，订单未完成',
  error: '打印机报错，订单已暂停',
  stalled: '打印机不出纸，请检查'
};
const alertText = code => ALERT_TEXT[ALERT_CODES.includes(code) ? code : 'error'];

const sha256 = v => crypto.createHash('sha256').update(String(v)).digest('hex');

function clampInt(v, min, max, fallback = min) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.trunc(n);
  if (i < min) return min;
  if (i > max) return max;
  return i;
}

function safeStr(v, maxLen = 120) {
  if (typeof v !== 'string') return '';
  return v.trim().slice(0, maxLen);
}

function safeIso(v) {
  if (typeof v !== 'string' || !v.trim()) return '';
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

// 打印电脑上报的打印机异常：只认已知代码、文案限长，文件序号必须落在订单文件范围内。
function sanitizeAlert(raw, order, now = new Date()) {
  if (!raw || typeof raw !== 'object') return null;
  const code = ALERT_CODES.includes(raw.code) ? raw.code : 'error';
  const rawIdx = Number.isSafeInteger(raw.fileIndex) ? raw.fileIndex : -1;
  const fileIndex = clampInt(rawIdx, -1, MAX_PROGRESS_FILES - 1, -1);
  const orderFiles = Array.isArray(order && order.files) ? order.files : [];
  const fallbackName = orderFiles[fileIndex] && orderFiles[fileIndex].name;
  return {
    code,
    label: safeStr(raw.label, 40),
    message: safeStr(raw.message, 120) || `打印机异常（${code}）`,
    fileIndex,
    fileName: safeStr(raw.fileName, 160) || safeStr(fallbackName, 160) || (fileIndex < 0 ? '防混纸封面页' : ''),
    at: safeIso(raw.at) || now.toISOString()
  };
}

// 本次打印任务实际要打的文件：重新打印可以只打选中的几个（printJob.fileIds）。
function jobFilesOf(order) {
  const all = Array.isArray(order && order.files) ? order.files : [];
  const picked = order && order.printJob && Array.isArray(order.printJob.fileIds) ? order.printJob.fileIds : null;
  return picked ? all.filter(f => f && picked.includes(f.id)) : all;
}

function printJobStale(job, nowMs = Date.now()) {
  if (!job || job.status !== 'sent') return false;
  const ms = Date.parse((job.progress && job.progress.updatedAt) || job.sentAt || '');
  return Number.isFinite(ms) && nowMs - ms > STALE_SENT_MS;
}

function buildInitialFilesProgress(orderFiles, status = 'queued', finishedAtIso = '') {
  const raw = Array.isArray(orderFiles) ? orderFiles.slice(0, MAX_PROGRESS_FILES) : [];
  const safeStatus = FILE_STATUSES.includes(status) ? status : 'queued';
  return raw.map((f, idx) => {
    const item = {
      index: idx,
      id: safeStr(f && f.id, 64),
      name: safeStr(f && f.name, 160) || '打印文件.pdf',
      status: safeStatus
    };
    if (finishedAtIso && safeStatus === 'done') item.finishedAt = finishedAtIso;
    return item;
  });
}

function buildInitialProgress(orderFiles, { phase = 'queued', includeCoverSheet = true, now = new Date() } = {}) {
  const files = buildInitialFilesProgress(orderFiles, 'queued');
  return {
    phase: PROGRESS_PHASES.includes(phase) ? phase : 'queued',
    totalFiles: files.length,
    completedFiles: 0,
    currentIndex: -1,
    currentFileId: '',
    currentFileName: '',
    coverStatus: includeCoverSheet === false ? 'skipped' : 'pending',
    files,
    updatedAt: now.toISOString()
  };
}

function sanitizeProgress(raw, order, existingJob, now = new Date()) {
  const input = raw && typeof raw === 'object' ? raw : null;
  const existing = existingJob && existingJob.progress && typeof existingJob.progress === 'object'
    ? existingJob.progress
    : null;
  const orderFiles = jobFilesOf(existingJob ? { ...(order || {}), printJob: existingJob } : order).slice(0, MAX_PROGRESS_FILES);
  const includeCoverSheet = existingJob ? existingJob.includeCoverSheet !== false : true;
  const existingFiles = existing && Array.isArray(existing.files) ? existing.files : [];

  let files;
  if (input && Array.isArray(input.files) && input.files.length > 0) {
    files = input.files.slice(0, MAX_PROGRESS_FILES).map((entry, idx) => {
      const ordFile = orderFiles[idx] || null;
      const prevFile = existingFiles[idx] || null;
      const status = FILE_STATUSES.includes(entry && entry.status) ? entry.status : 'queued';
      const item = {
        index: clampInt(entry && entry.index, 0, MAX_PROGRESS_FILES - 1, idx),
        id: safeStr(entry && entry.id, 64) || safeStr(ordFile && ordFile.id, 64),
        name: safeStr(entry && entry.name, 160) || safeStr(ordFile && ordFile.name, 160) || '打印文件.pdf',
        status
      };
      const fin = safeIso(entry && entry.finishedAt) || (status === 'done' && prevFile ? safeIso(prevFile.finishedAt) : '');
      if (fin) item.finishedAt = fin;
      return item;
    });
  } else if (existingFiles.length > 0 && orderFiles.length > 0) {
    files = existingFiles.slice(0, MAX_PROGRESS_FILES).map((entry, idx) => {
      const ordFile = orderFiles[idx] || null;
      const status = FILE_STATUSES.includes(entry && entry.status) ? entry.status : 'queued';
      const item = {
        index: clampInt(entry && entry.index, 0, MAX_PROGRESS_FILES - 1, idx),
        id: safeStr(entry && entry.id, 64) || safeStr(ordFile && ordFile.id, 64),
        name: safeStr(entry && entry.name, 160) || safeStr(ordFile && ordFile.name, 160) || '打印文件.pdf',
        status
      };
      const fin = safeIso(entry && entry.finishedAt);
      if (fin) item.finishedAt = fin;
      return item;
    });
  } else {
    files = buildInitialFilesProgress(orderFiles, 'queued');
  }

  const fallbackTotal = files.length || orderFiles.length;
  const totalFiles = input && input.totalFiles !== undefined
    ? clampInt(input.totalFiles, 0, MAX_PROGRESS_FILES, fallbackTotal)
    : clampInt(existing && existing.totalFiles, 0, MAX_PROGRESS_FILES, fallbackTotal);
  const maxCompleted = totalFiles > 0 ? totalFiles : MAX_PROGRESS_FILES;
  const completedFromFiles = files.filter(f => f.status === 'done').length;
  const completedFiles = input && input.completedFiles !== undefined
    ? clampInt(input.completedFiles, 0, maxCompleted, completedFromFiles)
    : (existing && existing.completedFiles !== undefined
      ? clampInt(existing.completedFiles, 0, maxCompleted, completedFromFiles)
      : Math.min(completedFromFiles, maxCompleted));

  const phase = input && PROGRESS_PHASES.includes(input.phase)
    ? input.phase
    : (existing && PROGRESS_PHASES.includes(existing.phase) ? existing.phase : 'printing');

  const maxIndex = totalFiles > 0 ? Math.min(totalFiles - 1, MAX_PROGRESS_FILES - 1) : -1;
  const rawIdx = input && input.currentIndex !== undefined
    ? input.currentIndex
    : (existing && existing.currentIndex !== undefined ? existing.currentIndex : -1);
  const currentIndex = clampInt(rawIdx, -1, maxIndex, -1);

  const curFile = currentIndex >= 0 && files[currentIndex] ? files[currentIndex] : null;
  const currentFileId = input && typeof input.currentFileId === 'string'
    ? safeStr(input.currentFileId, 64)
    : (curFile ? curFile.id : '');
  const currentFileName = input && typeof input.currentFileName === 'string'
    ? safeStr(input.currentFileName, 160)
    : (curFile ? curFile.name : '');

  const coverStatus = includeCoverSheet === false
    ? 'skipped'
    : (input && COVER_STATUSES.includes(input.coverStatus)
      ? input.coverStatus
      : (existing && COVER_STATUSES.includes(existing.coverStatus) ? existing.coverStatus : 'pending'));

  return {
    phase,
    totalFiles,
    completedFiles,
    currentIndex,
    currentFileId,
    currentFileName,
    coverStatus,
    files,
    updatedAt: now.toISOString()
  };
}

function formatProgressMessage(progress, includeCoverSheet = true) {
  const total = progress.totalFiles || (progress.files ? progress.files.length : 0);
  const done = progress.completedFiles || 0;
  const idx = progress.currentIndex;
  const curEntry = idx >= 0 && progress.files && progress.files[idx] ? progress.files[idx] : null;
  const curName = progress.currentFileName || (curEntry ? curEntry.name : '');

  if (progress.phase === 'queued') {
    return includeCoverSheet === false
      ? '已加入打印队列（免封面直打），等待打印电脑领取'
      : '已加入打印队列（含防混纸封面页），等待打印电脑领取';
  }
  if (progress.phase === 'downloading') {
    return total > 0
      ? `打印电脑已领取，正在准备第 1/${total} 个文件`
      : '打印电脑已领取，正在准备打印文件';
  }
  if (progress.phase === 'printing') {
    if (idx >= 0 && total > 0) {
      if (curEntry && curEntry.status === 'done') {
        return (curName ? `已打印 ${done}/${total} 个文件：${curName}` : `已打印 ${done}/${total} 个文件`).slice(0, 200);
      }
      const n = Math.min(total, idx + 1);
      return (curName ? `正在打印第 ${n}/${total} 个文件：${curName}` : `正在打印第 ${n}/${total} 个文件`).slice(0, 200);
    }
    return total > 0 ? `已打印 ${done}/${total} 个文件` : '正在打印中';
  }
  if (progress.phase === 'cover') {
    return '正文已印完，正在打印防混纸封面页';
  }
  if (progress.phase === 'done') {
    return total > 0 ? `已打印全部 ${total} 个文件` : '打印已完成';
  }
  if (progress.phase === 'failed') {
    if (curName) return `打印失败（${curName}）`.slice(0, 200);
    if (done > 0 && total > 0) return `打印中断（已完成 ${done}/${total} 个文件）`;
    return '打印失败';
  }
  return '正在打印中';
}

async function readPrinterDoc(db) {
  try {
    const res = await db.collection('settings').doc(PRINTER_DOC_ID).get();
    return res && res.data ? res.data : null;
  } catch (_) {
    return null;
  }
}

function resolveExpectedHash(doc) {
  const fromDoc = doc && typeof doc.tokenHash === 'string' && HEX64.test(doc.tokenHash) ? doc.tokenHash : '';
  if (fromDoc) return fromDoc;
  const fromEnv = typeof process.env.PRINTER_TOKEN_HASH === 'string' && HEX64.test(process.env.PRINTER_TOKEN_HASH) ? process.env.PRINTER_TOKEN_HASH : '';
  return fromEnv;
}

function normalizePrintersMap(doc) {
  const raw = doc && typeof doc.printers === 'object' && doc.printers ? doc.printers : {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const id = Stations.normalizeStationId(k || (v && v.stationId));
    if (!id || !v || typeof v !== 'object') continue;
    const hash = typeof v.tokenHash === 'string' && HEX64.test(v.tokenHash.trim().toLowerCase()) ? v.tokenHash.trim().toLowerCase() : '';
    if (!hash) continue;
    out[id] = {
      stationId: id,
      tokenHash: hash,
      printerName: safeStr(v.printerName, 120),
      platform: safeStr(v.platform, 32),
      lastSeenAt: Number.isFinite(Number(v.lastSeenAt)) ? Number(v.lastSeenAt) : 0,
      updatedAt: v.updatedAt || null
    };
  }
  return out;
}

async function getPrinterStatus(db, nowMs = Date.now(), viewerOpenid = '', opts = {}) {
  const doc = await readPrinterDoc(db);
  const stationScope = opts && opts.stationScope ? Stations.normalizeStationId(opts.stationScope) : '';
  const stationsList = Stations.normalizeStationsConfig(opts && opts.stations);
  const printersMap = normalizePrintersMap(doc);
  const hasStationEntries = Object.keys(printersMap).length > 0;
  const legacyHash = resolveExpectedHash(doc);
  const legacyLastSeen = doc && Number.isFinite(Number(doc.lastSeenAt)) ? Number(doc.lastSeenAt) : null;
  const legacyOnline = !!legacyHash && legacyLastSeen !== null && (nowMs - legacyLastSeen) < ONLINE_WINDOW_MS;
  const legacyName = (doc && typeof doc.printerName === 'string' ? doc.printerName : '').slice(0, 120);

  const stationEntries = stationsList.map(st => {
    const p = printersMap[st.id] || null;
    const configured = !!(p && p.tokenHash);
    const lastSeenAt = p && Number.isFinite(Number(p.lastSeenAt)) && Number(p.lastSeenAt) > 0 ? Number(p.lastSeenAt) : null;
    const online = configured && lastSeenAt !== null && (nowMs - lastSeenAt) < ONLINE_WINDOW_MS;
    return {
      stationId: st.id,
      stationName: st.name,
      configured,
      online,
      lastSeenAt,
      printerName: p ? p.printerName : ''
    };
  });

  // 打印异常提醒还剩几条可发（微信一次性订阅的额度）；不传 openid 时为 null。
  let alertCredits = null;
  if (viewerOpenid) {
    const notifyDoc = await readAlertNotifyDoc(db);
    alertCredits = alertCreditsOf(notifyDoc, viewerOpenid);
  }

  if (stationScope) {
    const mine = stationEntries.find(e => e.stationId === stationScope) || {
      stationId: stationScope,
      stationName: `${stationScope.slice(1)}号打印点`,
      configured: false,
      online: false,
      lastSeenAt: null,
      printerName: ''
    };
    return {
      code: 0,
      stationId: mine.stationId,
      configured: mine.configured,
      online: mine.online,
      lastSeenAt: mine.lastSeenAt,
      alertCredits,
      printerName: mine.printerName,
      printers: [mine]
    };
  }

  const anyStationConfigured = stationEntries.some(e => e.configured);
  const anyStationOnline = stationEntries.some(e => e.online);
  const configured = anyStationConfigured || !!legacyHash;
  const online = anyStationOnline || legacyOnline;
  const seenCandidates = [
    ...(legacyLastSeen !== null ? [legacyLastSeen] : []),
    ...stationEntries.map(e => e.lastSeenAt).filter(v => v !== null)
  ];
  const lastSeenAt = seenCandidates.length ? Math.max(...seenCandidates) : null;
  let printerName = legacyName;
  if (hasStationEntries) {
    const onlineLabels = stationEntries.filter(e => e.online).map(e => e.printerName ? `${e.stationName}(${e.printerName})` : e.stationName);
    const cfgLabels = stationEntries.filter(e => e.configured).map(e => e.printerName ? `${e.stationName}(${e.printerName})` : e.stationName);
    printerName = (onlineLabels.length ? onlineLabels : cfgLabels).join(' · ').slice(0, 120) || legacyName;
  }
  return {
    code: 0,
    configured,
    online,
    lastSeenAt,
    alertCredits,
    printerName,
    printers: stationEntries,
    legacyConfigured: !!legacyHash,
    legacyOnline
  };
}

async function bindPrinterFingerprint(db, tokenHash, stationId = '') {
  const normalized = typeof tokenHash === 'string' ? tokenHash.trim().toLowerCase() : '';
  if (!HEX64.test(normalized)) {
    Life.fail('打印机指纹须为 64 位小写十六进制 SHA-256', 'INVALID_ARGUMENT');
  }
  const existing = await readPrinterDoc(db);
  const printers = normalizePrintersMap(existing);
  const st = stationId ? Stations.normalizeStationId(stationId) : '';
  if (stationId && !st) {
    Life.fail('打印点标识无效', 'INVALID_ARGUMENT');
  }
  if (st) {
    for (const [otherId, entry] of Object.entries(printers)) {
      if (otherId !== st && entry.tokenHash === normalized) {
        Life.fail('两台打印电脑不能共用同一份凭证，请在新电脑重新初始化生成独立指纹', 'BUSINESS_RULE');
      }
    }
    const prev = printers[st] || {};
    printers[st] = {
      stationId: st,
      tokenHash: normalized,
      printerName: prev.printerName || '',
      platform: prev.platform || '',
      lastSeenAt: prev.lastSeenAt || 0,
      updatedAt: db.serverDate ? db.serverDate() : new Date()
    };
    const data = {
      ...(existing && existing.tokenHash ? { tokenHash: existing.tokenHash } : {}),
      ...(existing && existing.printerName ? { printerName: existing.printerName } : {}),
      ...(existing && existing.lastSeenAt ? { lastSeenAt: existing.lastSeenAt } : {}),
      printers,
      updatedAt: db.serverDate ? db.serverDate() : new Date()
    };
    await db.collection('settings').doc(PRINTER_DOC_ID).set({ data });
    return { code: 0, configured: true, stationId: st, message: `已绑定打印点（${st}）打印机指纹` };
  }
  const data = {
    tokenHash: normalized,
    printerName: existing && existing.printerName ? existing.printerName : '',
    lastSeenAt: existing && existing.lastSeenAt ? existing.lastSeenAt : 0,
    ...(Object.keys(printers).length ? { printers } : {}),
    updatedAt: db.serverDate ? db.serverDate() : new Date()
  };
  await db.collection('settings').doc(PRINTER_DOC_ID).set({ data });
  return { code: 0, configured: true, message: '打印机指纹已绑定' };
}

async function verifyPrinterToken(db, providedToken) {
  const token = typeof providedToken === 'string' ? providedToken.trim() : '';
  if (!TOKEN_RE.test(token)) return { ok: false, reason: '打印机凭证格式无效' };
  const doc = await readPrinterDoc(db);
  const actualBuf = Buffer.from(sha256(token));
  const printers = normalizePrintersMap(doc);
  for (const [st, entry] of Object.entries(printers)) {
    const expectedBuf = Buffer.from(entry.tokenHash);
    if (actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf)) {
      return { ok: true, doc, tokenHash: entry.tokenHash, stationId: st, legacy: false };
    }
  }
  const expected = resolveExpectedHash(doc);
  if (!expected) {
    if (!Object.keys(printers).length) return { ok: false, reason: '云端尚未配置打印机指纹' };
    return { ok: false, reason: '打印机凭证无效' };
  }
  const expectedBuf = Buffer.from(expected);
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, reason: '打印机凭证无效' };
  }
  return { ok: true, doc, tokenHash: expected, stationId: null, legacy: true };
}

async function recordHeartbeat(db, existingDoc, tokenHash, { printerName, platform, stationId } = {}, nowMs = Date.now()) {
  const st = stationId ? Stations.normalizeStationId(stationId) : '';
  const printers = normalizePrintersMap(existingDoc);
  if (st) {
    const prev = printers[st] || {};
    const safeName = typeof printerName === 'string' && printerName.trim() ? printerName.trim().slice(0, 120) : (prev.printerName || '');
    const safePlatform = typeof platform === 'string' && platform.trim() ? platform.trim().slice(0, 32) : (prev.platform || '');
    printers[st] = {
      stationId: st,
      tokenHash: prev.tokenHash || tokenHash,
      printerName: safeName,
      platform: safePlatform,
      lastSeenAt: nowMs,
      updatedAt: db.serverDate ? db.serverDate() : new Date(nowMs)
    };
    const patch = { printers, updatedAt: db.serverDate ? db.serverDate() : new Date(nowMs) };
    try {
      if (existingDoc) await db.collection('settings').doc(PRINTER_DOC_ID).update({ data: patch });
      else await db.collection('settings').doc(PRINTER_DOC_ID).set({ data: patch });
    } catch (_) {
      try { await db.collection('settings').doc(PRINTER_DOC_ID).set({ data: { ...(existingDoc || {}), ...patch } }); } catch (__) {}
    }
    return;
  }
  const safeName = typeof printerName === 'string' ? printerName.trim().slice(0, 120) : (existingDoc && existingDoc.printerName ? existingDoc.printerName : '');
  const safePlatform = typeof platform === 'string' ? platform.trim().slice(0, 32) : (existingDoc && existingDoc.platform ? existingDoc.platform : '');
  const patch = {
    tokenHash: (existingDoc && existingDoc.tokenHash) || tokenHash,
    printerName: safeName,
    platform: safePlatform,
    lastSeenAt: nowMs,
    ...(Object.keys(printers).length ? { printers } : {}),
    updatedAt: db.serverDate ? db.serverDate() : new Date(nowMs)
  };
  try {
    if (existingDoc) {
      await db.collection('settings').doc(PRINTER_DOC_ID).update({ data: patch });
    } else {
      await db.collection('settings').doc(PRINTER_DOC_ID).set({ data: patch });
    }
  } catch (e) {
    try { await db.collection('settings').doc(PRINTER_DOC_ID).set({ data: patch }); } catch (_) {}
  }
}

// Admin action: queue a ready order for the shop's connected print PC.
// For offline-settlement orders (paymentMode='offline'), no online payment confirmation is required.
// For paid-mode orders, all payment, quote, and cancellation invariants remain strictly enforced.
async function queuePrint(db, { orderId, operationId, expectedRevision, expectedQuoteVersion, includeCoverSheet, fileIds, actor, stationScope = null, targetStationId = '', stations = null, now = new Date() }) {
  try {
    const scope = stationScope ? Stations.normalizeStationId(stationScope) : '';
    const coverSheet = includeCoverSheet === false ? false : true;
    // 重新打印可以只打选中的文件：fileIds 是订单文件 id 的子集（空数组 = 只打封面页）；不传 = 整单。
    const picked = Array.isArray(fileIds)
      ? [...new Set(fileIds.map(x => String(x || '').trim()).filter(Boolean))]
      : null;
    const opId = typeof operationId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(operationId)
      ? operationId
      : 'qp_' + crypto.randomBytes(12).toString('hex');
    return await db.runTransaction(async t => {
      const o = await Service.read(t, orderId);
      if (!o) Life.fail('订单不存在', 'NOT_FOUND');
      if (scope && Stations.normalizeStationId(o.stationId) !== scope) {
        Life.fail('无权操作其他打印点的订单', 'FORBIDDEN');
      }
      const d = Life.decorate(o);
      const offline = o.paymentMode === 'offline';
      if (!Life.ready(o) || (!offline && o.paymentStatus !== 'confirmed') || d.cancellationNeedsAttention) {
        Life.fail(offline ? '订单已取消或正在申请取消，不能发送打印' : '订单未确认收款或存在取消/资金异常，不能发送打印', 'BUSINESS_RULE');
      }
      // 待取件的订单也能重新打印（比如卡纸那页打花了、或 printout 丢了），状态保持不变。
      if (!['pending', 'processing', 'ready'].includes(o.status)) {
        Life.fail('只有待打印、打印中或待取件的订单可以发送打印', 'BUSINESS_RULE');
      }
      // 文件上传满 24 小时自动删除：过了期的订单直接拦下，不排进队列再失败。
      const createdAtMs = Date.parse(o && o.createdAt);
      if (o.status !== 'pending' && Number.isFinite(createdAtMs) && now.getTime() - createdAtMs > FILE_RETENTION_MS) {
        Life.fail('文件已过期（上传满 24 小时自动删除），无法重新打印', 'FILES_EXPIRED');
      }
      let nextOrder = o;
      if (o.status === 'pending') {
        const applied = Life.apply(
          o,
          'advanceStatus',
          {
            operationId: opId,
            expectedRevision: Number.isSafeInteger(expectedRevision) ? expectedRevision : (o.revision || 0),
            expectedQuoteVersion: Number.isSafeInteger(expectedQuoteVersion) ? expectedQuoteVersion : (o.quoteVersion || 0),
            nextStatus: 'processing'
          },
          actor,
          now
        );
        nextOrder = applied.order;
      } else {
        if (Number.isSafeInteger(expectedRevision) && expectedRevision !== (o.revision || 0)) {
          Life.fail('订单已变化，请刷新后重试', 'STALE_REVISION');
        }
        if (Number.isSafeInteger(expectedQuoteVersion) && expectedQuoteVersion !== (o.quoteVersion || 0)) {
          Life.fail('报价已变化，请刷新后重试', 'STALE_QUOTE');
        }
        // sent 但很久没动静 = 打印电脑中途断了（见 printJobStale）：放行重新打印；其余照旧拦住。
        if (o.printJob && ['queued', 'sent'].includes(o.printJob.status) && !printJobStale(o.printJob, now.getTime())) {
          Life.fail('该订单已在打印队列或正在打印中，请勿重复发送', 'PRINT_IN_PROGRESS');
        }
        if (o.status === 'ready' && !o.printJob) {
          Life.fail('该订单没有自动打印记录，无法重新打印', 'BUSINESS_RULE');
        }
        nextOrder = { ...o, revision: (o.revision || 0) + 1, updatedAt: now };
      }

      const prevAttempts = nextOrder.printJob && Number.isSafeInteger(nextOrder.printJob.attempts) ? nextOrder.printJob.attempts : 0;
      const prevJob = nextOrder.printJob || null;
      const allFiles = Array.isArray(nextOrder.files) ? nextOrder.files : [];
      let subset = null;
      if (picked) {
        if (picked.length > allFiles.length || picked.some(id => !allFiles.some(f => f && f.id === id))) {
          Life.fail('重新打印的文件不属于本订单', 'INVALID_ARGUMENT');
        }
        if (!picked.length && !coverSheet) {
          Life.fail('请至少勾选一个文件或封面页', 'INVALID_ARGUMENT');
        }
        subset = allFiles.filter(f => f && picked.includes(f.id)).map(f => f.id);
      }
      const rawFiles = subset ? allFiles.filter(f => subset.includes(f.id)) : allFiles;
      const reprint = o.status !== 'pending' || !!prevJob;
      const jobStationId = Stations.normalizeStationId(nextOrder.stationId) || Stations.normalizeStationId(targetStationId) || '';
      const matchedStation = jobStationId ? Stations.findStation(stations, jobStationId) : null;
      const jobStationName = safeStr(nextOrder.stationName, 24) || (matchedStation ? matchedStation.name : '');
      nextOrder.printJob = {
        id: 'pj_' + crypto.randomBytes(12).toString('hex'),
        status: 'queued',
        attempts: prevAttempts + 1,
        priority: 0,
        includeCoverSheet: coverSheet,
        ...(jobStationId ? { stationId: jobStationId } : {}),
        ...(jobStationName ? { stationName: jobStationName } : {}),
        ...(subset ? { fileIds: subset } : {}),
        ...(reprint ? { reprint: true, reprintOf: prevJob ? (prevJob.id || '') : '' } : {}),
        queuedAt: now.toISOString(),
        queuedBy: actor,
        progress: buildInitialProgress(rawFiles, { phase: 'queued', includeCoverSheet: coverSheet, now }),
        message: reprint
          ? `已加入重新打印队列（${rawFiles.length} 个文件${coverSheet ? ' + 防混纸封面页' : ' · 免封面'}），等待打印电脑领取`
          : (coverSheet
            ? '已加入打印队列（含防混纸封面页），等待打印电脑领取'
            : '已加入打印队列（免封面直打），等待打印电脑领取')
      };
      const patch = { ...nextOrder };
      delete patch._id;
      await t.collection('orders').doc(orderId).update({ data: patch });
      return {
        code: 0,
        order: Life.decorate(nextOrder),
        printJob: nextOrder.printJob,
        message: reprint ? '已加入重新打印队列' : '已加入打印队列'
      };
    });
  } catch (e) {
    return Service.error(e);
  }
}

// Admin action: pin (Rule A: priority = timestamp desc) or un-pin (priority = 0) a queued print job.
// Keeps `updatedAt` unchanged so cancelling priority restores the job's original FIFO queue position.
async function prioritizePrint(db, { orderId, prioritize, expectedRevision, stationScope = null, now = new Date() } = {}) {
  try {
    if (typeof orderId !== 'string' || !orderId.trim()) {
      Life.fail('缺少订单标识', 'INVALID_ARGUMENT');
    }
    const scope = stationScope ? Stations.normalizeStationId(stationScope) : '';
    const want = !!prioritize;
    const ts = (now instanceof Date ? now : new Date(now)).getTime();
    return await db.runTransaction(async t => {
      const cur = await Service.read(t, orderId);
      if (!cur) Life.fail('订单不存在', 'NOT_FOUND');
      if (scope && Stations.normalizeStationId(cur.stationId) !== scope) {
        Life.fail('无权操作其他打印点的订单', 'FORBIDDEN');
      }
      if (Number.isSafeInteger(expectedRevision) && expectedRevision !== (cur.revision || 0)) {
        Life.fail('订单已变化，请刷新后重试', 'STALE_REVISION');
      }
      const d = Life.decorate(cur);
      if (cur.status === 'cancelled' || !Life.ready(cur) || d.cancellationNeedsAttention) {
        Life.fail('订单已取消、未就绪或正在申请取消，无法调整打印顺序', 'BUSINESS_RULE');
      }
      if (!['processing', 'ready'].includes(cur.status) || !cur.printJob) {
        Life.fail('该订单不在打印队列中，无法调整顺序', 'BUSINESS_RULE');
      }
      if (cur.printJob.status === 'sent') {
        Life.fail('该订单已在打印中，无法插队', 'PRINT_IN_PROGRESS');
      }
      if (cur.printJob.status !== 'queued') {
        Life.fail('该订单不在打印队列中，无法调整顺序', 'BUSINESS_RULE');
      }
      if (cur.status === 'ready' && cur.printJob.reprint !== true) {
        Life.fail('该订单不是待打印的补打任务，无法插队', 'BUSINESS_RULE');
      }
      const curPri = Number(cur.printJob.priority) > 0 ? Number(cur.printJob.priority) : 0;
      if (!want && curPri === 0) {
        return { code: 0, order: d, printJob: cur.printJob, message: '已取消插队' };
      }
      const nextJob = { ...cur.printJob, priority: want ? ts : 0 };
      const updated = { ...cur, printJob: nextJob, revision: (cur.revision || 0) + 1 };
      const patch = { ...updated };
      delete patch._id;
      await t.collection('orders').doc(orderId).update({ data: patch });
      return {
        code: 0,
        order: Life.decorate(updated),
        printJob: nextJob,
        message: want ? '已置顶，下一单优先打印' : '已取消插队'
      };
    });
  } catch (e) {
    return Service.error(e);
  }
}

function printerLockDocId(stationId) {
  const st = stationId ? Stations.normalizeStationId(stationId) : '';
  return PRINTER_LOCK_PREFIX + (st || 'legacy');
}

async function readDocSafe(ref) {
  try {
    const r = await ref.get();
    return (r && r.data) || null;
  } catch (e) {
    if (e && /not exist|not found|DOCUMENT_NOT_EXIST/i.test(String(e.message || e))) return null;
    throw e;
  }
}

function isJobActiveInFlight(order, matchesPrinter, nowMs) {
  if (!order || !['processing', 'ready'].includes(order.status)) return false;
  if (!order.printJob || order.printJob.status !== 'sent') return false;
  if (!matchesPrinter(order)) return false;
  return !printJobStale(order.printJob, nowMs);
}

// Print PC action: update heartbeat and atomically claim one queued print job (at-most-once, single-in-flight per station).
async function claimPrintJob(db, cloud, { printerName = '', platform = '', stationId = null, stations = null, now = new Date() } = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const safePrinter = String(printerName || '').trim().slice(0, 120);
  const myStation = stationId ? Stations.normalizeStationId(stationId) : '';
  const printerDoc = myStation ? null : await readPrinterDoc(db);
  const hasStationPrinters = myStation ? true : Object.keys(normalizePrintersMap(printerDoc)).length > 0;
  const matchesPrinter = o => {
    const jst = Stations.normalizeStationId((o && o.printJob && o.printJob.stationId) || (o && o.stationId));
    if (myStation) return jst === myStation;
    return hasStationPrinters ? !jst : true;
  };
  // 打印中的订单照常领取；待取件的订单只领取明确点了「重新打印」的任务。
  const res = await db.collection('orders')
    .where({
      status: db.command && db.command.in ? db.command.in(['processing', 'ready']) : 'processing',
      'printJob.status': 'queued'
    })
    .orderBy('printJob.priority', 'desc')
    .orderBy('updatedAt', 'asc')
    .limit(50).get();
  const candidates = (res && res.data ? res.data : []).filter(o => o && o.printJob && o.printJob.status === 'queued'
    && (o.status === 'processing' || o.printJob.reprint === true)
    && matchesPrinter(o));

  if (!candidates.length) return { code: 0, job: null };

  // 防串单（第一道）：本打印点只要还有未超时的在印任务（status=sent 且 10 分钟内有进度），绝不发第二单。
  const sentRes = await db.collection('orders')
    .where({
      status: db.command && db.command.in ? db.command.in(['processing', 'ready']) : 'processing',
      'printJob.status': 'sent'
    })
    .limit(50).get();
  const activeSent = (sentRes && sentRes.data ? sentRes.data : []).find(o => isJobActiveInFlight(o, matchesPrinter, nowMs));
  if (activeSent) return { code: 0, job: null };

  // 防串单（第二道）：在事务内用本点位独占锁文档（settings/printerLock_<station>）串行化并发领单，
  // 即使两个助手进程在同一毫秒发起 printerClaim，也只会有一方领到订单。
  const lockId = printerLockDocId(myStation);
  const existingLock = await readDocSafe(db.collection('settings').doc(lockId));
  if (!existingLock) {
    try {
      await db.collection('settings').add({
        data: { _id: lockId, stationId: myStation || 'legacy', orderId: '', jobId: '', claimedAt: '', updatedAt: nowDate }
      });
    } catch (_) {
      // Concurrent initialization created the lock doc first; safe to continue into transaction.
    }
  }

  let claimed = null;
  for (const cand of candidates) {
    try {
      const outcome = await db.runTransaction(async t => {
        const lockRef = t.collection('settings').doc(lockId);
        const lockRow = await readDocSafe(lockRef);
        if (lockRow && lockRow.orderId && lockRow.jobId) {
          const holder = await Service.read(t, lockRow.orderId);
          if (holder && holder.printJob && holder.printJob.id === lockRow.jobId && isJobActiveInFlight(holder, matchesPrinter, nowMs)) {
            return { busy: true };
          }
        }
        const cur = await Service.read(t, cand._id);
        if (!cur || !['processing', 'ready'].includes(cur.status) || !cur.printJob || cur.printJob.status !== 'queued') return null;
        if (cur.status === 'ready' && cur.printJob.reprint !== true) return null;
        if (!matchesPrinter(cur)) return null;
        const d = Life.decorate(cur);
        const offline = cur.paymentMode === 'offline';
        if (!Life.ready(cur) || (!offline && cur.paymentStatus !== 'confirmed') || d.cancellationNeedsAttention) return null;
        const coverSheet = cur.printJob.includeCoverSheet !== false;
        const rawFiles = jobFilesOf(cur);
        if (!rawFiles.length && !coverSheet) return null;
        const existingProg = cur.printJob.progress;
        const existingFiles = existingProg && Array.isArray(existingProg.files) && existingProg.files.length
          ? existingProg.files.slice(0, MAX_PROGRESS_FILES).map((f, idx) => ({
              index: idx,
              id: safeStr(f && f.id, 64) || safeStr(rawFiles[idx] && rawFiles[idx].id, 64),
              name: safeStr(f && f.name, 160) || safeStr(rawFiles[idx] && rawFiles[idx].name, 160) || '打印文件.pdf',
              status: 'queued'
            }))
          : buildInitialFilesProgress(rawFiles, 'queued');
        const totalFiles = existingFiles.length;
        const nextProgress = {
          phase: 'downloading',
          totalFiles,
          completedFiles: 0,
          currentIndex: -1,
          currentFileId: '',
          currentFileName: '',
          coverStatus: coverSheet ? 'pending' : 'skipped',
          files: existingFiles,
          updatedAt: nowDate.toISOString()
        };
        const nextJob = {
          ...cur.printJob,
          status: 'sent',
          sentAt: nowDate.toISOString(),
          printerName: safePrinter,
          progress: nextProgress,
          message: totalFiles > 0
            ? `打印电脑已领取，正在准备第 1/${totalFiles} 个文件`
            : '打印电脑已领取，正在准备打印文件'
        };
        const updated = { ...cur, printJob: nextJob, revision: (cur.revision || 0) + 1, updatedAt: nowDate };
        const patch = { ...updated };
        delete patch._id;
        await t.collection('orders').doc(cur._id).update({ data: patch });
        const lockPayload = {
          stationId: myStation || 'legacy',
          orderId: cur._id,
          jobId: nextJob.id,
          claimedAt: nowDate.toISOString(),
          updatedAt: nowDate
        };
        if (lockRow) await lockRef.update({ data: lockPayload });
        else await lockRef.set({ data: lockPayload });
        return { order: updated };
      });
      if (outcome && outcome.busy) return { code: 0, job: null };
      if (outcome && outcome.order) { claimed = outcome.order; break; }
    } catch (_) {
      // Another worker or admin updated this order or station lock concurrently; try next candidate or hit busy lock.
    }
  }

  if (!claimed) return { code: 0, job: null };

  const rawFiles = jobFilesOf(claimed);
  const fileIds = rawFiles.map(f => f && f.fileID).filter(Boolean);
  const urlMap = new Map();
  if (fileIds.length) {
    try {
      const urlRes = await cloud.getTempFileURL({ fileList: fileIds });
      for (const entry of (urlRes && urlRes.fileList) || []) {
        if (entry && entry.status === 0 && typeof entry.tempFileURL === 'string' && /^https:\/\//.test(entry.tempFileURL)) {
          urlMap.set(entry.fileID, entry.tempFileURL);
        }
      }
    } catch (e) {
      console.warn('获取打印文件链接失败:', e && e.message);
    }
  }

  const files = rawFiles.map(f => {
    const url = f && f.fileID ? (urlMap.get(f.fileID) || '') : '';
    return {
      id: f.id || '',
      name: f.name || '打印文件.pdf',
      url,
      available: !!url,
      printPdfSha256: f.printPdfSha256 || '',
      pages: f.pages || null,
      printPages: f.printPages || f.pages || null,
      printRange: f.printRange || '',
      copies: f.copies || 1,
      color: !!f.color,
      colorPages: f.colorPages || '',
      // 部分单面页码：下单/核价时已由 Quote 归一校验，这里原样透传；打印助手 plan 再按格式校验，异常则拒印该文件。
      singleSidedPages: typeof f.singleSidedPages === 'string' ? f.singleSidedPages : '',
      doubleSided: !!f.doubleSided
    };
  });

  const claimedStationId = Stations.normalizeStationId((claimed.printJob && claimed.printJob.stationId) || claimed.stationId);
  const claimedStationInfo = claimedStationId ? Stations.findStation(stations, claimedStationId) : null;
  const claimedStationName = safeStr((claimed.printJob && claimed.printJob.stationName) || claimed.stationName, 24) || (claimedStationInfo ? claimedStationInfo.name : '');

  return {
    code: 0,
    job: {
      id: claimed.printJob.id,
      orderId: claimed._id,
      code: claimed._id ? String(claimed._id).slice(-6).toUpperCase() : '------',
      ...(claimedStationId ? { stationId: claimedStationId } : {}),
      ...(claimedStationName ? { stationName: claimedStationName } : {}),
      includeCoverSheet: claimed.printJob.includeCoverSheet !== false,
      reprint: claimed.printJob.reprint === true,
      customerName: (claimed.customer && claimed.customer.nickname) || '顾客',
      pickupMode: claimed.pickupMode === 'delivery' ? 'delivery' : 'pickup',
      pickupTime: claimed.pickupTime || (claimed.pickupAt === 'asap' ? '尽快打印' : ''),
      address: claimed.pickupMode === 'delivery' ? String(claimed.address || '') : '',
      phone: claimed.pickupMode === 'delivery' ? String(claimed.phone || '') : '',
      remark: String(claimed.remark || ''),
      createdAt: claimed.createdAt ? new Date(claimed.createdAt).toISOString() : now.toISOString(),
      files
    }
  };
}

// 把新上报的打印机异常并进打印任务。同一任务、同一文件、同一种异常只通知一次（alertLog 记已通知过的键）；
// 这次没带异常、而之前有未恢复的异常 → 标记已恢复。返回 null 表示无需改动。
function mergeAlert(prevJob, incoming, nowIso) {
  const prev = (prevJob && prevJob.alert) || null;
  const log = prevJob && Array.isArray(prevJob.alertLog) ? prevJob.alertLog.slice(-20) : [];
  if (!incoming) {
    if (!prev || prev.resolvedAt) return null;
    return { alert: { ...prev, resolvedAt: nowIso }, alertLog: log, notify: false };
  }
  const key = `${incoming.code}:${incoming.fileIndex}`;
  const notify = !log.includes(key);
  if (notify) log.push(key);
  return {
    alert: { ...incoming, notifiedAt: notify || !prev || !prev.notifiedAt ? nowIso : prev.notifiedAt },
    alertLog: log,
    notify
  };
}

// Print PC action: report live per-file progress while a claimed job is `sent`.
// Updates ONLY `printJob` and `updatedAt` — never alters `order.status` or bumps `revision`.
// 带 alert = 打印机异常：存进 printJob.alert，首次出现时返回 alertNotify=true（由入口负责通知店主）。
async function reportPrintProgress(db, { orderId, jobId, progress, printerName = '', message = '', alert = null, printerStationId = null, now = new Date() } = {}) {
  try {
    if (typeof orderId !== 'string' || !orderId.trim() || typeof jobId !== 'string' || !jobId.trim()) {
      Life.fail('缺少订单或打印任务标识', 'INVALID_ARGUMENT');
    }
    const myStation = printerStationId ? Stations.normalizeStationId(printerStationId) : '';
    return await db.runTransaction(async t => {
      const cur = await Service.read(t, orderId);
      if (!cur || !cur.printJob || cur.printJob.id !== jobId) Life.fail('打印任务不存在', 'NOT_FOUND');
      const jst = Stations.normalizeStationId(cur.printJob.stationId || cur.stationId);
      if (myStation && jst && jst !== myStation) Life.fail('无权回报其他打印点的任务', 'FORBIDDEN');
      if (cur.status === 'cancelled' || cur.printJob.status !== 'sent') {
        return { code: 0, ignored: true, printJob: cur.printJob };
      }
      const includeCoverSheet = cur.printJob.includeCoverSheet !== false;
      const nextProgress = sanitizeProgress(progress, cur, cur.printJob, now);
      const nowIso = now.toISOString();
      const merged = mergeAlert(cur.printJob, sanitizeAlert(alert, cur, now) || sanitizeAlert(progress && progress.alert, cur, now), nowIso);
      const customMessage = safeStr(message, 200);
      const nextJob = {
        ...cur.printJob,
        printerName: safeStr(printerName, 120) || safeStr(cur.printJob.printerName, 120),
        progress: nextProgress,
        message: customMessage || (merged && merged.alert ? merged.alert.message : '') || formatProgressMessage(nextProgress, includeCoverSheet),
        ...(merged ? { alert: merged.alert, alertLog: merged.alertLog } : {})
      };
      await t.collection('orders').doc(orderId).update({
        data: {
          printJob: nextJob,
          updatedAt: now
        }
      });
      return {
        code: 0,
        ignored: false,
        printJob: nextJob,
        orderId,
        stationId: Stations.normalizeStationId(nextJob.stationId || cur.stationId),
        stationName: safeStr(nextJob.stationName || cur.stationName, 24),
        alertNotify: !!(merged && merged.notify),
        alert: merged ? merged.alert : null
      };
    });
  } catch (e) {
    return Service.error(e);
  }
}

// Print PC action: report print completion or error for a claimed `sent` job.
// When ok === true and the order is still `processing` with no pending cancellation,
// automatically advances the order to `ready` so the caller can immediately notify the customer.
async function reportPrintResult(db, { orderId, jobId, ok, message = '', printerName = '', progress = null, alert = null, printerStationId = null, now = new Date() } = {}) {
  try {
    if (typeof ok !== 'boolean') Life.fail('回报格式无效', 'INVALID_ARGUMENT');
    if (typeof orderId !== 'string' || !orderId.trim() || typeof jobId !== 'string' || !jobId.trim()) {
      Life.fail('缺少订单或打印任务标识', 'INVALID_ARGUMENT');
    }
    const myStation = printerStationId ? Stations.normalizeStationId(printerStationId) : '';
    return await db.runTransaction(async t => {
      const cur = await Service.read(t, orderId);
      if (!cur || !cur.printJob || cur.printJob.id !== jobId) Life.fail('打印任务不存在', 'NOT_FOUND');
      const jst = Stations.normalizeStationId(cur.printJob.stationId || cur.stationId);
      if (myStation && jst && jst !== myStation) Life.fail('无权回报其他打印点的任务', 'FORBIDDEN');
      if (cur.status === 'cancelled' || cur.printJob.status !== 'sent') {
        return { code: 0, replayed: true, printJob: cur.printJob, order: Life.decorate(cur), autoAdvancedReady: false };
      }
      const includeCoverSheet = cur.printJob.includeCoverSheet !== false;
      const baseProgress = sanitizeProgress(progress, cur, cur.printJob, now);
      const nowIso = now.toISOString();
      // 失败时保留打印机异常（界面据此显示原因、云端据此通知店主）；成功则把未恢复的异常标为已恢复。
      const merged = mergeAlert(
        cur.printJob,
        ok ? null : (sanitizeAlert(alert, cur, now) || sanitizeAlert(progress && progress.alert, cur, now)),
        nowIso
      );
      let finalProgress;
      if (ok) {
        const doneFiles = baseProgress.files.map(f => ({
          ...f,
          status: 'done',
          finishedAt: f.finishedAt || nowIso
        }));
        const totalFiles = doneFiles.length || baseProgress.totalFiles;
        finalProgress = {
          phase: 'done',
          totalFiles,
          completedFiles: totalFiles,
          currentIndex: -1,
          currentFileId: '',
          currentFileName: '',
          coverStatus: includeCoverSheet ? 'done' : 'skipped',
          files: doneFiles,
          updatedAt: nowIso
        };
      } else {
        const failedFiles = baseProgress.files.map(f => ({ ...f }));
        if (
          !failedFiles.some(f => f.status === 'failed') &&
          baseProgress.currentIndex >= 0 &&
          failedFiles[baseProgress.currentIndex] &&
          failedFiles[baseProgress.currentIndex].status === 'printing'
        ) {
          failedFiles[baseProgress.currentIndex].status = 'failed';
        }
        finalProgress = {
          ...baseProgress,
          phase: 'failed',
          files: failedFiles,
          updatedAt: nowIso
        };
      }
      const nextJob = {
        ...cur.printJob,
        status: ok ? 'printed' : 'failed',
        finishedAt: nowIso,
        printerName: String(printerName || cur.printJob.printerName || '').trim().slice(0, 120),
        progress: finalProgress,
        message: String(message || (ok ? '已发送到打印机' : '打印失败')).slice(0, 200),
        ...(merged ? { alert: merged.alert, alertLog: merged.alertLog } : {})
      };
      const dec = Life.decorate(cur);
      const canAutoReady = ok && cur.status === 'processing' && !dec.cancellationNeedsAttention && Life.ready(cur);
      const updated = {
        ...cur,
        ...(canAutoReady ? { status: 'ready', readyAt: now } : {}),
        printJob: nextJob,
        revision: (cur.revision || 0) + 1,
        updatedAt: now
      };
      const patch = { ...updated };
      delete patch._id;
      await t.collection('orders').doc(orderId).update({ data: patch });
      return {
        code: 0,
        replayed: false,
        printJob: nextJob,
        order: Life.decorate(updated),
        autoAdvancedReady: canAutoReady,
        alertNotify: !!(merged && merged.notify),
        alert: merged ? merged.alert : null
      };
    });
  } catch (e) {
    return Service.error(e);
  }
}

async function readAlertNotifyDoc(db) {
  try {
    const r = await db.collection('settings').doc(ALERT_NOTIFY_DOC_ID).get();
    return r && r.data && typeof r.data === 'object' ? r.data : {};
  } catch (_) {
    return {};
  }
}

function alertCreditsOf(doc, openid) {
  const credits = doc && typeof doc.credits === 'object' && doc.credits ? doc.credits : {};
  const n = Number(credits[openid]);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

// 店主在小程序里点了「允许」接收打印异常提醒：记一次可发额度（微信一次性订阅，点一次发一条）。
async function subscribePrintAlert(db, openid, { accepted = true, now = new Date() } = {}) {
  const id = safeStr(openid, 128);
  if (!id) Life.fail('无法识别订阅人', 'INVALID_ARGUMENT');
  if (!accepted) return { code: 0, alertCredits: 0, message: '未开启打印异常提醒' };
  const doc = await readAlertNotifyDoc(db);
  const credits = { ...(doc && typeof doc.credits === 'object' && doc.credits ? doc.credits : {}) };
  credits[id] = Math.min(ALERT_CREDITS_MAX, alertCreditsOf({ credits }, id) + 1);
  try {
    await db.collection('settings').doc(ALERT_NOTIFY_DOC_ID).set({ data: { credits, updatedAt: db.serverDate ? db.serverDate() : now } });
  } catch (_) {
    // 记账失败不影响订阅本身：真发不出时微信会如实返回，界面照常提示再点一次。
  }
  return { code: 0, alertCredits: credits[id], message: `打印异常提醒已开启（可发 ${credits[id]} 条）` };
}

// 打印机异常 → 微信通知超级管理员 + 对应打印点管理员（另一点位管理员不打扰）。
async function notifyPrintAlert(db, order, alert, send, { now = new Date() } = {}) {
  const safe = sanitizeAlert(alert, order, now);
  if (!safe || typeof send !== 'function') return { sent: 0, skipped: 0 };
  const orderStation = Stations.normalizeStationId((order && order.printJob && order.printJob.stationId) || (order && order.stationId));
  let openids = [];
  try {
    const q = db.command && db.command.in
      ? { role: db.command.in(['admin', 'super_admin', 'station_admin']) }
      : { role: 'admin' };
    const res = await db.collection('users').where(q).limit(20).get();
    const list = (res && res.data) || [];
    const seen = new Set();
    for (const u of list) {
      if (!u || typeof u._openid !== 'string' || !u._openid || seen.has(u._openid)) continue;
      const info = Stations.resolveMiniAdmin(u);
      if (!info.isAdmin) continue;
      if (info.isSuperAdmin || (orderStation && info.stationId === orderStation)) {
        seen.add(u._openid);
        openids.push(u._openid);
      }
    }
  } catch (_) {
    return { sent: 0, skipped: 0 };
  }
  if (!openids.length) return { sent: 0, skipped: 0 };
  const doc = await readAlertNotifyDoc(db);
  const credits = { ...(doc && typeof doc.credits === 'object' && doc.credits ? doc.credits : {}) };
  let sent = 0, skipped = 0, changed = false;
  for (const openid of openids) {
    // 记过账且已是 0 的不再浪费请求；从没记过账的照常尝试（没订阅过微信会回 43101，届时记 0）。
    if (Number.isSafeInteger(credits[openid]) && credits[openid] <= 0) { skipped++; continue; }
    let result = null;
    try { result = await send(openid, safe) || {}; } catch (_) { result = {}; }
    if (result.ok) {
      sent++;
      if (Number.isSafeInteger(credits[openid])) { credits[openid] = Math.max(0, credits[openid] - 1); changed = true; }
    } else if ([43101, 43104, 43107].includes(Number(result.errcode))) {
      credits[openid] = 0;
      changed = true;
    }
  }
  if (changed) {
    try {
      await db.collection('settings').doc(ALERT_NOTIFY_DOC_ID).set({ data: { credits, updatedAt: db.serverDate ? db.serverDate() : now } });
    } catch (_) {}
  }
  return { sent, skipped };
}

module.exports = {
  PRINTER_DOC_ID,
  ONLINE_WINDOW_MS,
  ALERT_CODES,
  ALERT_NOTIFY_DOC_ID,
  sha256,
  alertText,
  sanitizeAlert,
  mergeAlert,
  jobFilesOf,
  printJobStale,
  STALE_SENT_MS,
  getPrinterStatus,
  bindPrinterFingerprint,
  verifyPrinterToken,
  recordHeartbeat,
  queuePrint,
  prioritizePrint,
  claimPrintJob,
  reportPrintProgress,
  reportPrintResult,
  subscribePrintAlert,
  notifyPrintAlert,
  readAlertNotifyDoc,
  alertCreditsOf
};
