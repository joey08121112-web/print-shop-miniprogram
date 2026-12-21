// 云函数：adminApi
// 管理后台的「门卫」——所有管理操作都通过这里走
// 前端只需要传一个暗号（secretKey），不需要 access_token
// 订单操作与小程序端 updateOrder 云函数保持同一套规则（统一两套后台的数据模型）
const cloud = require('wx-server-sdk');
const https = require('https');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

// ===== 订阅消息模板 ID =====
// 环境变量优先（控制台配置了就用控制台的）；否则用下面引号里的值。
// 拿到模板 ID 后直接填进引号即可，无需去控制台配环境变量。
// 「审核结果通知」(10181)：工单号=character_string6、备注=thing3、通知时间=time4
// 「会议通知」(9077)：     时间=time1、地点=thing2、会议内容=thing3
// 「行程提醒」(18394)：    行程名称=thing1、地点=thing2、计划时间=time5
const TPL_PRICE = process.env.SUBSCRIBE_TEMPLATE_ID_PRICE || 'IuwLBfln0tbBgtYPxNwb0MlQ3yboqGskhDDMBPDCXIk';   // 核价完成·待支付（审核结果通知）
const TPL_READY = process.env.SUBSCRIBE_TEMPLATE_ID || 'Hwfd_N2xvrUZ3XSuNnaDQ-a3eCPKNeDSmwQAAdeX3UI';         // 打印完成·可取（会议通知）
const TPL_CANCEL = process.env.SUBSCRIBE_TEMPLATE_ID_CANCEL || 'acRg2KnTv0ST1f0lBIAFjUtOQ8SUgDctsBELAB-HgB8'; // 订单取消（行程提醒）
// 打印机异常提醒店主：复用「下单成功」的备忘录任务提醒模板（与 createOrder 同字段：thing1 / number3 / time7）；
// 以后想换成专门的「设备异常」模板，配环境变量 SUBSCRIBE_TEMPLATE_ID_PRINT_ALERT 即可。
const TPL_PRINT_ALERT = process.env.SUBSCRIBE_TEMPLATE_ID_PRINT_ALERT || 'esqwD6QCpY6TF0H_BW0d-nWMpyYffKava45krI1-qNQ';

// 与小程序端 updateOrder 一致的状态流转


// ===== 定价规则（与 updateOrder / createOrder 一致）=====
// 订阅消息 time 字段要求的格式：「2026年8月22日 10:30」（斜杠格式会被微信拒收）
function fmtTime() {
  const d = new Date(Date.now() + 8 * 3600 * 1000); // 统一北京时间
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

const DEFAULT_WX_APPID = 'touristappid';
let wxTokenCache = null; // { appid, token, expiresAt }

function postWxJson(url, bodyObj, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const req = https.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length },
      timeout: timeoutMs
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve(JSON.parse(text)); } catch (_) { reject(new Error('微信接口响应格式异常 HTTP ' + res.statusCode)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('微信接口请求超时')));
    req.on('error', err => reject(new Error((err && err.code) || (err && err.message) || '微信接口网络错误')));
    req.write(payload);
    req.end();
  });
}

function postWxRaw(url, bodyObj, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const req = https.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length },
      timeout: timeoutMs
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        statusCode: res.statusCode || 0,
        contentType: String(res.headers['content-type'] || ''),
        body: Buffer.concat(chunks)
      }));
    });
    req.on('timeout', () => req.destroy(new Error('微信接口请求超时')));
    req.on('error', err => reject(new Error((err && err.code) || (err && err.message) || '微信接口网络错误')));
    req.write(payload);
    req.end();
  });
}

async function getWxStableToken(appid, secret, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && wxTokenCache && wxTokenCache.appid === appid && wxTokenCache.expiresAt > now) {
    return wxTokenCache.token;
  }
  const res = await postWxJson('https://api.weixin.qq.com/cgi-bin/stable_token', {
    grant_type: 'client_credential',
    appid,
    secret,
    force_refresh: !!forceRefresh
  });
  if (!res || !res.access_token) {
    const code = res && res.errcode ? res.errcode : 'NO_TOKEN';
    const msg = res && res.errmsg ? res.errmsg : '获取 stable_token 失败';
    throw Object.assign(new Error(msg), { errCode: code, errMsg: msg });
  }
  const ttlSec = Math.max(60, (Number(res.expires_in) || 7200) - 300);
  wxTokenCache = { appid, token: res.access_token, expiresAt: now + ttlSec * 1000 };
  return res.access_token;
}

// 生成小程序太阳码的公共部分：成功返回 { dataUrl }，失败返回 { error, message }（不抛错，调用方直接回包）。
async function fetchWxacode(scene) {
  const wxSecret = String(process.env.WX_APPSECRET || '').trim();
  const wxAppId = String(process.env.WX_APPID || DEFAULT_WX_APPID).trim();
  if (!wxSecret) {
    return { error: 'CONFIG_MISSING', message: '云函数 adminApi 未配置 WX_APPSECRET，暂无法直接生成小程序码（可在微信公众平台按参数 ' + scene + ' 生成）' };
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const accessToken = await getWxStableToken(wxAppId, wxSecret, attempt === 1);
    const resp = await postWxRaw(
      `https://api.weixin.qq.com/wxa/getwxacodeunlimit?access_token=${encodeURIComponent(accessToken)}`,
      { scene, page: 'pages/home/home', check_path: false, width: 430, env_version: 'release' }
    );
    if (resp.contentType.includes('image/')) {
      return { dataUrl: `data:image/png;base64,${resp.body.toString('base64')}` };
    }
    let errJson = null;
    try { errJson = JSON.parse(resp.body.toString('utf8')); } catch (_) {}
    if (attempt === 0 && errJson && (Number(errJson.errcode) === 40001 || Number(errJson.errcode) === 42001)) {
      wxTokenCache = null;
      continue;
    }
    return {
      error: 'WX_API_ERROR',
      message: `生成小程序码失败（${(errJson && errJson.errcode) || resp.statusCode}）：${(errJson && errJson.errmsg) || '请确认小程序已正式发布'}`
    };
  }
  return { error: 'WX_API_ERROR', message: '生成小程序码失败，请稍后重试' };
}

// 通用订阅消息发送（模板未配置 / openid 缺失则跳过，不影响主流程）
// adminApi 常由打印脚本 / 网页后台通过 HTTP 访问服务触发，微信云调用会报 -501001（无小程序上下文）；
// 配置环境变量 WX_APPSECRET 后自动走官方 HTTPS 接口（stable_token + message/subscribe/send）。
// 返回 { ok, errcode }：调用方据此记账（比如微信回 43101 = 对方没订阅或额度用完）。
async function sendSubscribeDetailed(openid, templateId, data, page) {
  if (!templateId || !openid) return { ok: false, errcode: 0 };
  const targetPage = page || 'pages/orders/orders';
  const mpState = String(process.env.SUBSCRIBE_MINIPROGRAM_STATE || '').trim();
  const validState = ['developer', 'trial', 'formal'].includes(mpState) ? mpState : '';
  const wxSecret = String(process.env.WX_APPSECRET || '').trim();
  const wxAppId = String(process.env.WX_APPID || DEFAULT_WX_APPID).trim();
  try {
    if (wxSecret) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const token = await getWxStableToken(wxAppId, wxSecret, attempt === 1);
        const body = {
          touser: openid,
          template_id: templateId,
          page: targetPage,
          data,
          lang: 'zh_CN',
          ...(validState ? { miniprogram_state: validState } : {})
        };
        const res = await postWxJson(`https://api.weixin.qq.com/cgi-bin/message/subscribe/send?access_token=${encodeURIComponent(token)}`, body);
        if (res && Number(res.errcode) === 0) return { ok: true, errcode: 0 };
        if (attempt === 0 && res && (Number(res.errcode) === 40001 || Number(res.errcode) === 42001)) {
          wxTokenCache = null;
          continue;
        }
        console.warn('订阅消息发送失败（不影响主流程）:', templateId.slice(0, 8), res && res.errcode, res && res.errmsg);
        return { ok: false, errcode: Number(res && res.errcode) || 0 };
      }
      return { ok: false, errcode: 0 };
    }
    const req = {
      touser: openid,
      templateId: templateId,
      page: targetPage,
      data: data
    };
    if (validState) req.miniprogramState = validState;
    await cloud.openapi.subscribeMessage.send(req);
    return { ok: true, errcode: 0 };
  } catch (err) {
    const code = err && (err.errCode || '');
    const hint = Number(code) === -501001 ? '（HTTP 触发需在 adminApi 环境变量配置 WX_APPSECRET）' : '';
    console.warn('订阅消息发送失败（不影响主流程）:', code, (err && (err.errMsg || err.message)) || '', hint);
    return { ok: false, errcode: Number(code) || 0 };
  }
}

// 兼容原有调用：只关心成没成。
async function sendSubscribe(openid, templateId, data, page) {
  const res = await sendSubscribeDetailed(openid, templateId, data, page);
  return !!(res && res.ok);
}

// 打印完成（可取/可配送）通知 ——「会议通知」(9077) 字段：时间=time1、地点=thing2、会议内容=thing3
async function sendReadyNotify(order, orderId) {
  if (!TPL_READY || !order._openid) return;
  const addr = String(order.address || '').trim().substring(0, 20) || '配送上门';
  const shortCode = String(orderId || (order && order._id) || '').slice(-6).toUpperCase();
  const isDelivery = order.pickupMode === 'delivery';
  const content = isDelivery
    ? (shortCode ? `打印完成，#${shortCode}即将配送` : '打印完成，即将配送')
    : (shortCode ? `打印完成，取件码#${shortCode}可取` : '打印完成，可以取件了');
  await sendSubscribe(order._openid, TPL_READY, {
    time1: { value: fmtTime() },
    thing2: { value: isDelivery ? addr : '到店自取' },
    thing3: { value: content.substring(0, 20) }
  });
}

// 打印机异常（卡纸 / 缺纸 / 缺墨 / 脱机…）→ 微信通知超级管理员 + 对应打印点管理员，点开直达小程序管理页。
// 收件人与「一次性订阅」额度由 CloudPrinter.notifyPrintAlert 管；发送失败只记日志，不影响打印流程。
async function sendPrintAlertNotify(orderRef, alert) {
  const orderObj = typeof orderRef === 'string' ? { _id: orderRef } : (orderRef || null);
  const orderId = orderObj && orderObj._id;
  if (!TPL_PRINT_ALERT || !orderId || !alert) return;
  const stTag = orderObj.stationName ? `[${String(orderObj.stationName).slice(0, 5)}]` : '';
  await CloudPrinter.notifyPrintAlert(db, orderObj, alert, (openid, safe) => {
    const shortCode = String(orderId).slice(-6).toUpperCase();
    const parsedNo = /^[0-9A-F]{1,8}$/.test(shortCode) ? parseInt(shortCode, 16) : NaN;
    const numericNo = Number.isFinite(parsedNo) && parsedNo > 0 ? parsedNo : ((Date.now() % 900000) + 100000);
    const prefix = stTag ? `${stTag}#${shortCode} ` : (shortCode ? `#${shortCode} ` : '');
    return sendSubscribeDetailed(openid, TPL_PRINT_ALERT, {
      thing1: { value: `${prefix}${CloudPrinter.alertText(safe.code)}`.substring(0, 20) },
      number3: { value: String(numericNo) },
      time7: { value: fmtTime() }
    }, 'pages/admin/admin');
  });
}

const Life = require('./orderLifecycle');
const Service = require('./orderService');
const CloudPrinter = require('./cloudPrinter');
const Stations = require('./stations');

// 暗号防爆破：记录最近失败的尝试时间（实例内存级，冷启动清零；多实例各算各的，但足以挡住脚本乱试）
const MAX_AUTH_FAILS = 10;
const AUTH_LOCK_MS = 10 * 60 * 1000; // 失败达上限后锁定 10 分钟
let authFails = [];
// 登录失败按来源 IP 计数（实例内存级）：谁乱试只锁谁，不会把店主自己关在门外。
// 拿不到来源 IP 时不提前拦截——正确密码永远放行，宁可少一层限流也不能做拒绝服务。
const loginFails = new Map();
function loginFailKey(headers) {
  const h = headers || {};
  const raw = String(h['x-forwarded-for'] || h['X-Forwarded-For'] || h['x-real-ip'] || h['X-Real-IP'] || '').split(',')[0].trim();
  return /^[0-9a-fA-F:.]{3,45}$/.test(raw) ? raw : '';
}
function recordLoginFail(key, fails, nowTs) {
  if (!key) return;
  loginFails.set(key, [...fails, nowTs]);
  if (loginFails.size > 500) {
    for (const [k, v] of loginFails) {
      if (!v.some(t => nowTs - t < AUTH_LOCK_MS)) loginFails.delete(k);
    }
  }
}

// ===== 管理密码登录（升级多账号与独立会话池）：密码 scrypt 加密存储，会话 token 七天有效 =====
// 超级管理员沿用原有密码（账号 admin 或留空）并保留旧暗号（ADMIN_SECRET_KEY）作为恢复通道；
// 点位管理员各自拥有独立账号密码和会话 token，三人同时在线互不踢下线。
const crypto = require('crypto');
const AUTH_DOC_ID = 'adminAuth';
const ATTR_DOC_ID = 'attributionGroups';
const TOKEN_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_ACTIVE_SESSIONS = 30;
const USERNAME_RE = /^[a-z0-9][a-z0-9_-]{1,23}$/;
const STATS_CACHE_TTL_MS = 30 * 1000;
const AVATAR_CACHE_TTL_MS = 10 * 60 * 1000;
const ATTR_CACHE_TTL_MS = 60 * 1000;
const STATIONS_CACHE_TTL_MS = 30 * 1000;
const sha256 = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const scryptHash = (password, salt) => crypto.scryptSync(String(password), String(salt), 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString('hex');
const safeEqualHex = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !a) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
};
// 文本等长比较：暗号不要用 === 比，避免时序侧信道。
const safeEqualText = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ba = Buffer.from(a, 'utf8'), bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
};
const PASSWORD_MIN = 8, PASSWORD_MAX = 64;

const statsCache = new Map(); // cacheKey -> { at, value }
let attrCache = null;  // { at, groups }
let stationsCache = null; // { at, items }
const avatarUrlCache = new Map(); // fileID -> { url, expiresAt }

function invalidateStatsCache() { statsCache.clear(); }
function invalidateAttrCache() { attrCache = null; statsCache.clear(); }
function invalidateStationsCache() { stationsCache = null; statsCache.clear(); }

async function readStationsCached(useCache = false) {
  if (useCache && stationsCache && (Date.now() - stationsCache.at) < STATIONS_CACHE_TTL_MS) {
    return stationsCache.items;
  }
  const items = await Stations.readStations(db);
  stationsCache = { at: Date.now(), items };
  return items;
}

async function readAttributionGroups(useCache = false) {
  if (useCache && attrCache && (Date.now() - attrCache.at) < ATTR_CACHE_TTL_MS) {
    return attrCache.groups;
  }
  let raw = null;
  try {
    const r = await db.collection('settings').doc(ATTR_DOC_ID).get();
    raw = r && r.data ? r.data : null;
  } catch (_) {}
  const groups = Service.normalizeAttributionConfig(raw);
  attrCache = { at: Date.now(), groups };
  return groups;
}

async function resolveAvatarUrls(ordersList) {
  const now = Date.now();
  const ids = [...new Set(ordersList.map(o => o.customer && o.customer.avatarFileID).filter(Boolean))].slice(0, 50);
  if (!ids.length) return;
  const missing = [];
  for (const id of ids) {
    const hit = avatarUrlCache.get(id);
    if (!hit || hit.expiresAt <= now) missing.push(id);
  }
  if (missing.length) {
    try {
      const urls = await cloud.getTempFileURL({ fileList: missing });
      for (const f of (urls.fileList || [])) {
        if (f.status === 0 && /^https:\/\//.test(f.tempFileURL || '')) {
          avatarUrlCache.set(f.fileID, { url: f.tempFileURL, expiresAt: now + AVATAR_CACHE_TTL_MS });
        }
      }
      if (avatarUrlCache.size > 400) {
        for (const [k, v] of avatarUrlCache.entries()) {
          if (v.expiresAt <= now || avatarUrlCache.size > 300) avatarUrlCache.delete(k);
        }
      }
    } catch (e) { console.warn('头像链接暂不可用，不影响订单查询'); }
  }
  ordersList.forEach(o => {
    const fid = o.customer && o.customer.avatarFileID;
    const hit = fid && avatarUrlCache.get(fid);
    if (hit && hit.expiresAt > now) o.customer.avatarUrl = hit.url;
  });
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function readAuthDoc() {
  try { const r = await db.collection('settings').doc(AUTH_DOC_ID).get(); return r.data || null; } catch (_) { return null; }
}
function pruneSessions(rawSessions, now = Date.now(), revokeUsername = '') {
  const src = rawSessions && typeof rawSessions === 'object' ? rawSessions : {};
  const entries = Object.entries(src).filter(([, s]) => {
    if (!s || typeof s !== 'object') return false;
    if (!(Number(s.expiresAt) > now)) return false;
    if (revokeUsername && s.username === revokeUsername) return false;
    return true;
  });
  entries.sort((a, b) => (Number(b[1].createdAt) || 0) - (Number(a[1].createdAt) || 0));
  return Object.fromEntries(entries.slice(0, MAX_ACTIVE_SESSIONS));
}
function normalizeAccountsMap(doc) {
  const raw = doc && typeof doc.accounts === 'object' && doc.accounts ? doc.accounts : {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const uname = String(k || (v && v.username) || '').trim().toLowerCase();
    if (!uname || uname === 'admin' || !USERNAME_RE.test(uname) || !v || typeof v !== 'object') continue;
    const st = Stations.normalizeStationId(v.stationId);
    if (!st || !v.passwordHash || !v.salt) continue;
    out[uname] = {
      username: uname,
      displayName: String(v.displayName || '').trim().slice(0, 24) || `${st.slice(1)}号打印点管理员`,
      role: 'station_admin',
      stationId: st,
      salt: String(v.salt),
      passwordHash: String(v.passwordHash),
      disabled: v.disabled === true,
      updatedAt: v.updatedAt || null
    };
  }
  return out;
}
async function issueSession(identity = null, existingDoc = null) {
  const now = Date.now();
  const doc = existingDoc || (await readAuthDoc()) || {};
  const id = identity || { username: 'admin', displayName: '超级管理员', role: 'super_admin', stationId: null };
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = sha256(token);
  const expiresAt = now + TOKEN_TTL_MS;
  const sessions = pruneSessions(doc.sessions, now);
  sessions[tokenHash] = {
    username: id.username,
    displayName: id.displayName,
    role: id.role,
    stationId: id.stationId || null,
    expiresAt,
    createdAt: now
  };
  const patch = {
    sessions,
    tokenUpdatedAt: db.serverDate(),
    ...(id.role === 'super_admin' ? { tokenHash, tokenExpiresAt: expiresAt } : {})
  };
  await db.collection('settings').doc(AUTH_DOC_ID).update({ data: patch });
  return {
    token,
    expiresAt,
    account: {
      username: id.username,
      displayName: id.displayName,
      role: id.role,
      isSuperAdmin: id.role === 'super_admin',
      stationId: id.stationId || null
    }
  };
}
function maskPhone(p) {
  const s = String(p || '').trim();
  return /^1\d{10}$/.test(s) ? s.slice(0, 3) + '****' + s.slice(7) : '';
}

exports.main = async (event, context) => {
  // HTTP 网关访问时事件被包成 {httpMethod, headers, body:"..."}，JSON 在 body 字符串里；
  // 小程序直调（callFunction）时 event 就是业务对象本身。这里统一成业务对象。
  let rawHeaders = {};
  if (event && typeof event === 'object' && !event.action && (event.httpMethod || typeof event.body === 'string')) {
    rawHeaders = event.headers || {};
    try { event = event.body ? JSON.parse(event.body) : {}; } catch (_) { event = {}; }
  }
  const { secretKey, action, payload } = event;
  const validKey = process.env.ADMIN_SECRET_KEY;

  // ===== 打印电脑独立通道（最小权限：只凭独立打印机 token 领取所属点位已放行的打印任务、上报进度并回报结果） =====
  if (action === 'printerClaim' || action === 'printerProgress' || action === 'printerResult') {
    const authHeader = String(rawHeaders.authorization || rawHeaders.Authorization || '');
    const headerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const providedToken = event.printerToken || headerToken;
    const auth = await CloudPrinter.verifyPrinterToken(db, providedToken);
    if (!auth.ok) {
      return { code: -1, error: 'FORBIDDEN', retryable: false, message: auth.reason || '打印机凭证无效' };
    }
    try {
      const stationsList = await readStationsCached(true);
      await CloudPrinter.recordHeartbeat(db, auth.doc, auth.tokenHash, { ...(payload || {}), stationId: auth.stationId });
      if (action === 'printerClaim') {
        return await CloudPrinter.claimPrintJob(db, cloud, { ...(payload || {}), stationId: auth.stationId, stations: stationsList });
      }
      if (action === 'printerProgress') {
        const prog = await CloudPrinter.reportPrintProgress(db, { ...(payload || {}), printerStationId: auth.stationId });
        if (prog && prog.code === 0 && prog.alertNotify) {
          await sendPrintAlertNotify({ _id: prog.orderId, stationId: prog.stationId || auth.stationId, stationName: prog.stationName }, prog.alert);
        }
        return prog;
      }
      const res = await CloudPrinter.reportPrintResult(db, { ...(payload || {}), printerStationId: auth.stationId });
      if (res && res.code === 0) invalidateStatsCache();
      if (res && res.code === 0 && res.alertNotify) {
        const ord = res.order || {};
        await sendPrintAlertNotify({ _id: ord._id, stationId: ord.stationId || auth.stationId, stationName: ord.stationName }, res.alert);
      }
      if (res && res.code === 0 && !res.replayed && res.autoAdvancedReady && res.order) {
        await sendReadyNotify(res.order, res.order._id);
      }
      return res;
    } catch (err) {
      console.error('adminApi 打印通道错误:', err);
      return Service.error(err);
    }
  }

  // ===== 第零步：登录相关动作（无需鉴权，自带防爆破） =====
  if (action === 'adminAuthStatus') {
    const doc = await readAuthDoc();
    return { code: 0, passwordSet: !!(doc && doc.passwordHash), legacyKeyConfigured: !!validKey, multiAccountSupported: true };
  }
  if (action === 'adminSetupPassword') {
    const newPassword = payload && payload.newPassword;
    if (typeof newPassword !== 'string' || newPassword.length < PASSWORD_MIN || newPassword.length > PASSWORD_MAX) {
      return { code: -1, error: 'BAD_PASSWORD', retryable: false, message: `管理密码需 ${PASSWORD_MIN}-${PASSWORD_MAX} 位` };
    }
    // 首次设置即成为超级管理员，必须凭部署时配置的旧暗号，否则任何人可抢注。
    const provided = Buffer.from(typeof secretKey === 'string' ? secretKey : '');
    const expected = Buffer.from(validKey || '');
    if (!validKey || provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
      return { code: -1, error: 'FORBIDDEN', retryable: false, message: '首次设置需凭部署时配置的 ADMIN_SECRET_KEY' };
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = scryptHash(newPassword, salt);
    let alreadySet = false;
    await db.runTransaction(async tx => {
      let doc = null;
      try { doc = (await tx.collection('settings').doc(AUTH_DOC_ID).get()).data; } catch (_) {}
      if (doc && doc.passwordHash) { alreadySet = true; return; }
      await tx.collection('settings').doc(AUTH_DOC_ID).set({ data: { salt, passwordHash, accounts: {}, sessions: {}, createdAt: db.serverDate() } });
    });
    if (alreadySet) return { code: -1, error: 'ALREADY_SET', retryable: false, message: '管理密码已设置，请直接登录或用旧通道修改' };
    const session = await issueSession({ username: 'admin', displayName: '超级管理员', role: 'super_admin', stationId: null });
    return { code: 0, token: session.token, expiresAt: session.expiresAt, account: session.account, message: '超级管理员密码已创建' };
  }
  if (action === 'adminLogin') {
    const rawUser = payload && typeof payload.username === 'string' ? payload.username.trim().toLowerCase() : '';
    const password = payload && payload.password;
    const nowTs = Date.now();
    // 按来源 IP 限流：只锁乱试的那个来源，店主用正确密码永远能登录。
    const failKey = loginFailKey(rawHeaders);
    const fails = failKey ? (loginFails.get(failKey) || []).filter(t => nowTs - t < AUTH_LOCK_MS) : [];
    if (failKey && fails.length >= MAX_AUTH_FAILS) return { code: -1, error: 'FORBIDDEN', retryable: false, message: '尝试次数过多，请 10 分钟后再试' };
    const doc = await readAuthDoc();
    if (!rawUser || rawUser === 'admin' || rawUser === 'super') {
      if (!doc || !doc.passwordHash || typeof password !== 'string' || !safeEqualHex(scryptHash(password, doc.salt), doc.passwordHash)) {
        recordLoginFail(failKey, fails, nowTs);
        return { code: -1, error: 'FORBIDDEN', retryable: false, message: '账号或密码错误' };
      }
      if (failKey) loginFails.delete(failKey);
      const session = await issueSession({ username: 'admin', displayName: '超级管理员', role: 'super_admin', stationId: null }, doc);
      return { code: 0, token: session.token, expiresAt: session.expiresAt, account: session.account };
    }
    const accounts = normalizeAccountsMap(doc);
    const acc = accounts[rawUser];
    if (!acc || acc.disabled || typeof password !== 'string' || !safeEqualHex(scryptHash(password, acc.salt), acc.passwordHash)) {
      recordLoginFail(failKey, fails, nowTs);
      return { code: -1, error: 'FORBIDDEN', retryable: false, message: acc && acc.disabled ? '该账号已被停用，请联系超级管理员' : '账号或密码错误' };
    }
    if (failKey) loginFails.delete(failKey);
    const session = await issueSession({
      username: acc.username,
      displayName: acc.displayName,
      role: 'station_admin',
      stationId: acc.stationId
    }, doc);
    return { code: 0, token: session.token, expiresAt: session.expiresAt, account: session.account };
  }

  // ===== 第一步：验证身份（多会话 token 或 旧暗号） =====
  const token = event.token;
  let authed = false, viaLegacyKey = false;
  let authDoc = null;
  let sessionInfo = null;
  if (token && /^[a-f0-9]{64}$/.test(token)) {
    authDoc = await readAuthDoc();
    const h = sha256(token);
    const nowTs = Date.now();
    const sess = authDoc && authDoc.sessions && typeof authDoc.sessions === 'object' ? authDoc.sessions[h] : null;
    if (sess && Number(sess.expiresAt) > nowTs) {
      if (sess.role === 'super_admin') {
        authed = true;
        sessionInfo = {
          username: 'admin',
          displayName: sess.displayName || '超级管理员',
          role: 'super_admin',
          isAdmin: true,
          isSuperAdmin: true,
          stationId: null
        };
      } else if (sess.role === 'station_admin') {
        const accounts = normalizeAccountsMap(authDoc);
        const liveAcc = accounts[sess.username];
        if (liveAcc && !liveAcc.disabled && liveAcc.stationId === Stations.normalizeStationId(sess.stationId)) {
          authed = true;
          sessionInfo = {
            username: liveAcc.username,
            displayName: liveAcc.displayName,
            role: 'station_admin',
            isAdmin: true,
            isSuperAdmin: false,
            stationId: liveAcc.stationId
          };
        }
      }
    } else if (authDoc && authDoc.tokenHash === h && Number(authDoc.tokenExpiresAt) > nowTs) {
      authed = true;
      sessionInfo = {
        username: 'admin',
        displayName: '超级管理员',
        role: 'super_admin',
        isAdmin: true,
        isSuperAdmin: true,
        stationId: null
      };
    }
  }
  if (!authed && validKey && safeEqualText(secretKey, validKey)) {
    // 旧暗号只保留两条通道：首次初始化（adminSetupPassword，在鉴权前处理）与忘记密码找回（adminChangePassword）。
    // 其余动作一律要求登录会话——静态环境变量不该是永久、不可撤销、不过期的超管后门。
    if (action !== 'adminChangePassword') {
      console.warn('adminApi: 旧暗号仅可用于找回密码，已拒绝动作', action);
      return { code: -1, error: 'FORBIDDEN', retryable: false, message: '部署暗号只能用于首次设置或找回密码；请用账号密码登录后再操作' };
    }
    authed = true;
    viaLegacyKey = true;
    sessionInfo = {
      username: 'admin',
      displayName: '超级管理员',
      role: 'super_admin',
      isAdmin: true,
      isSuperAdmin: true,
      stationId: null
    };
  }
  if (!authed) {
    if (token || secretKey) {
      const nowTs = Date.now();
      authFails = authFails.filter(t => nowTs - t < AUTH_LOCK_MS);
      // 只有错误尝试才计数/触发锁定；正确凭证永远放行——
      // 否则坏人故意输错 10 次就能把老板锁在门外（拒绝服务漏洞）
      authFails.push(nowTs);
      const locked = authFails.length >= MAX_AUTH_FAILS;
      return { code: -1, error: 'FORBIDDEN', retryable: false, message: locked ? '尝试次数过多，请 10 分钟后再试' : '登录已过期，请重新登录', authExpired: !locked };
    }
    return { code: -1, error: 'FORBIDDEN', retryable: false, message: '请先登录', authExpired: true };
  }
  authFails = [];

  // 统一入口后（店主 2026-12-19 拍板）：两位负责人看和操作都不分点位，订单不再按点位隔离。
  // 点位管理员仍只保留「本点位营业开关」；账号、打印电脑绑定、转派、小程序码等仍是超级管理员专属。
  const ownStationId = sessionInfo.isSuperAdmin ? '' : (sessionInfo.stationId || '');
  const actor = sessionInfo.isSuperAdmin ? 'admin-web' : (`web:${sessionInfo.stationId}:${sessionInfo.username}`);
  const requireSuper = () => {
    if (!sessionInfo.isSuperAdmin) Life.fail('仅超级管理员可执行此操作', 'FORBIDDEN');
  };

  // ===== 第二步：根据 action 执行不同操作 =====
  try {
    if (action === 'adminMe') {
      const [shopRes, stationsList] = await Promise.all([
        db.collection('settings').doc('shop').get().catch(() => null),
        readStationsCached(false)
      ]);
      const globalOpen = shopRes && shopRes.data ? shopRes.data.open !== false : true;
      const visibleStations = sessionInfo.isSuperAdmin
        ? stationsList
        : stationsList.filter(s => s.id === sessionInfo.stationId);
      return {
        code: 0,
        account: {
          username: sessionInfo.username,
          displayName: sessionInfo.displayName,
          role: sessionInfo.role,
          isSuperAdmin: sessionInfo.isSuperAdmin,
          stationId: sessionInfo.stationId
        },
        globalOpen,
        stations: visibleStations
      };
    } else if (action === 'adminLogout') {
      const doc = authDoc || (await readAuthDoc());
      if (doc) {
        const h = token ? sha256(token) : '';
        const sessions = pruneSessions(doc.sessions);
        if (h && sessions[h]) delete sessions[h];
        const patch = { sessions };
        if (h && doc.tokenHash === h) { patch.tokenHash = ''; patch.tokenExpiresAt = 0; }
        await db.collection('settings').doc(AUTH_DOC_ID).update({ data: patch });
      }
      return { code: 0, message: '已退出登录' };
    } else if (action === 'adminChangePassword') {
      const { oldPassword, newPassword } = payload || {};
      if (typeof newPassword !== 'string' || newPassword.length < PASSWORD_MIN || newPassword.length > PASSWORD_MAX) {
        return { code: -1, error: 'BAD_PASSWORD', retryable: false, message: `新密码需 ${PASSWORD_MIN}-${PASSWORD_MAX} 位` };
      }
      const doc = authDoc || (await readAuthDoc());
      if (sessionInfo.isSuperAdmin) {
        if (!viaLegacyKey) {
          // token 登录必须验旧密码；旧暗号通道免验（密码找回通道）
          if (!doc || !doc.passwordHash || typeof oldPassword !== 'string' || !safeEqualHex(scryptHash(oldPassword, doc.salt), doc.passwordHash)) {
            return { code: -1, error: 'FORBIDDEN', retryable: false, message: '旧密码不正确' };
          }
        }
        const salt = crypto.randomBytes(16).toString('hex');
        const nextHash = scryptHash(newPassword, salt);
        const sessions = pruneSessions(doc && doc.sessions, Date.now(), 'admin');
        const accounts = normalizeAccountsMap(doc);
        await db.collection('settings').doc(AUTH_DOC_ID).set({
          data: { salt, passwordHash: nextHash, tokenHash: '', tokenExpiresAt: 0, accounts, sessions, updatedAt: db.serverDate() }
        });
        const session = await issueSession({ username: 'admin', displayName: '超级管理员', role: 'super_admin', stationId: null });
        return { code: 0, token: session.token, expiresAt: session.expiresAt, account: session.account, message: '超级管理员密码已更新，请记住新密码' };
      }
      const accounts = normalizeAccountsMap(doc);
      const curAcc = accounts[sessionInfo.username];
      if (!curAcc || typeof oldPassword !== 'string' || !safeEqualHex(scryptHash(oldPassword, curAcc.salt), curAcc.passwordHash)) {
        return { code: -1, error: 'FORBIDDEN', retryable: false, message: '旧密码不正确' };
      }
      const salt = crypto.randomBytes(16).toString('hex');
      accounts[sessionInfo.username] = { ...curAcc, salt, passwordHash: scryptHash(newPassword, salt), updatedAt: new Date().toISOString() };
      const sessions = pruneSessions(doc && doc.sessions, Date.now(), sessionInfo.username);
      await db.collection('settings').doc(AUTH_DOC_ID).update({ data: { accounts, sessions, updatedAt: db.serverDate() } });
      const session = await issueSession({
        username: curAcc.username,
        displayName: curAcc.displayName,
        role: 'station_admin',
        stationId: curAcc.stationId
      });
      return { code: 0, token: session.token, expiresAt: session.expiresAt, account: session.account, message: '管理密码已更新，请记住新密码' };
    } else if (action === 'getStationsConfig') {
      const [shopRes, stationsList] = await Promise.all([
        db.collection('settings').doc('shop').get().catch(() => null),
        readStationsCached(false)
      ]);
      const globalOpen = shopRes && shopRes.data ? shopRes.data.open !== false : true;
      return {
        code: 0,
        globalOpen,
        stations: sessionInfo.isSuperAdmin ? stationsList : stationsList.filter(s => s.id === sessionInfo.stationId)
      };
    } else if (action === 'setStationsConfig') {
      requireSuper();
      const rawItems = payload && (payload.stations || payload.items || payload);
      if (!Array.isArray(rawItems) || !rawItems.length) {
        return { code: -1, error: 'INVALID_ARGUMENT', retryable: false, message: '请提供有效的打印点配置' };
      }
      const normalized = Stations.normalizeStationsConfig(rawItems);
      await db.collection('settings').doc(Stations.STATIONS_DOC_ID).set({
        data: { items: normalized, updatedAt: db.serverDate(), updatedBy: actor }
      });
      invalidateStationsCache();
      return { code: 0, stations: normalized, message: '打印点设置已保存，小程序与后台即刻生效' };
    } else if (action === 'listAdminAccounts') {
      requireSuper();
      const doc = authDoc || (await readAuthDoc());
      const accounts = normalizeAccountsMap(doc);
      return {
        code: 0,
        accounts: Object.values(accounts).map(a => ({
          username: a.username,
          displayName: a.displayName,
          role: a.role,
          stationId: a.stationId,
          disabled: !!a.disabled,
          updatedAt: a.updatedAt || null
        }))
      };
    } else if (action === 'upsertAdminAccount') {
      requireSuper();
      const p = payload || {};
      const username = String(p.username || '').trim().toLowerCase();
      if (!USERNAME_RE.test(username) || username === 'admin' || username === 'super') {
        return { code: -1, error: 'INVALID_ARGUMENT', retryable: false, message: '账号须为 2-24 位小写字母、数字、下划线或短横线，且不可为 admin/super' };
      }
      const st = Stations.normalizeStationId(p.stationId);
      if (!st) return { code: -1, error: 'INVALID_ARGUMENT', retryable: false, message: '请选择所属打印点（1号点/2号点）' };
      const doc = (await readAuthDoc()) || {};
      const accounts = normalizeAccountsMap(doc);
      const prev = accounts[username] || null;
      const password = typeof p.password === 'string' ? p.password : '';
      if (!prev && (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX)) {
        return { code: -1, error: 'BAD_PASSWORD', retryable: false, message: `新账号密码需 ${PASSWORD_MIN}-${PASSWORD_MAX} 位` };
      }
      if (password && (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX)) {
        return { code: -1, error: 'BAD_PASSWORD', retryable: false, message: `密码需 ${PASSWORD_MIN}-${PASSWORD_MAX} 位` };
      }
      const displayName = String(p.displayName || (prev && prev.displayName) || '').trim().slice(0, 24) || `${st.slice(1)}号打印点管理员`;
      const salt = password ? crypto.randomBytes(16).toString('hex') : prev.salt;
      const passwordHash = password ? scryptHash(password, salt) : prev.passwordHash;
      const disabled = p.disabled !== undefined ? !!p.disabled : !!(prev && prev.disabled);
      accounts[username] = {
        username,
        displayName,
        role: 'station_admin',
        stationId: st,
        salt,
        passwordHash,
        disabled,
        updatedAt: new Date().toISOString()
      };
      const revoke = !!(password || disabled || (prev && prev.stationId !== st));
      const sessions = pruneSessions(doc.sessions, Date.now(), revoke ? username : '');
      if (doc.passwordHash) {
        await db.collection('settings').doc(AUTH_DOC_ID).update({ data: { accounts, sessions, updatedAt: db.serverDate() } });
      } else {
        await db.collection('settings').doc(AUTH_DOC_ID).set({ data: { ...doc, accounts, sessions, updatedAt: db.serverDate() } });
      }
      return {
        code: 0,
        account: { username, displayName, role: 'station_admin', stationId: st, disabled },
        message: prev ? `账号「${username}」已更新` : `已创建点位管理员账号「${username}」`
      };
    } else if (action === 'toggleAdminAccount') {
      requireSuper();
      const p = payload || {};
      const username = String(p.username || '').trim().toLowerCase();
      const doc = (await readAuthDoc()) || {};
      const accounts = normalizeAccountsMap(doc);
      const cur = accounts[username];
      if (!cur) return { code: -1, error: 'NOT_FOUND', retryable: false, message: '账号不存在' };
      const disabled = !!p.disabled;
      accounts[username] = { ...cur, disabled, updatedAt: new Date().toISOString() };
      const sessions = pruneSessions(doc.sessions, Date.now(), disabled ? username : '');
      await db.collection('settings').doc(AUTH_DOC_ID).update({ data: { accounts, sessions, updatedAt: db.serverDate() } });
      return { code: 0, username, disabled, message: disabled ? `已停用账号「${username}」并立即下线` : `已恢复启用账号「${username}」` };
    } else if (action === 'deleteAdminAccount') {
      requireSuper();
      const username = String((payload && payload.username) || '').trim().toLowerCase();
      const doc = (await readAuthDoc()) || {};
      const accounts = normalizeAccountsMap(doc);
      if (!accounts[username]) return { code: -1, error: 'NOT_FOUND', retryable: false, message: '账号不存在' };
      delete accounts[username];
      const sessions = pruneSessions(doc.sessions, Date.now(), username);
      await db.collection('settings').doc(AUTH_DOC_ID).update({ data: { accounts, sessions, updatedAt: db.serverDate() } });
      return { code: 0, username, message: `已删除账号「${username}」` };
    } else if (action === 'listWechatUsers') {
      requireSuper();
      const kw = String((payload && payload.keyword) || '').trim().toLowerCase();
      const rows = [];
      let pos = null;
      for (let page = 0; page < 5; page++) {
        const q = pos ? { _id: db.command.lt(pos) } : {};
        const r = await db.collection('users').where(q).orderBy('_id', 'desc').limit(100).get();
        const data = (r && r.data) || [];
        if (!data.length) break;
        rows.push(...data);
        pos = data[data.length - 1]._id;
        if (data.length < 100) break;
      }
      const mapped = rows.map(u => {
        const info = Stations.resolveMiniAdmin(u);
        return {
          openid: u._openid || '',
          nickname: String(u.nickname || '').trim() || '未设昵称',
          phoneMasked: maskPhone(u.phone),
          role: info.role,
          isAdmin: info.isAdmin,
          isSuperAdmin: info.isSuperAdmin,
          stationId: info.stationId,
          _rawPhone: String(u.phone || '')
        };
      }).filter(u => {
        if (!u.openid) return false;
        if (!kw) return true;
        return u.nickname.toLowerCase().includes(kw) || u._rawPhone.includes(kw) || u.openid.toLowerCase().includes(kw);
      });
      mapped.sort((a, b) => (a.isAdmin === b.isAdmin ? 0 : (a.isAdmin ? -1 : 1)));
      return {
        code: 0,
        users: mapped.slice(0, 100).map(({ _rawPhone, ...pub }) => pub)
      };
    } else if (action === 'setWechatAdmin') {
      requireSuper();
      const p = payload || {};
      const targetOpenid = String(p.openid || '').trim();
      const role = String(p.role || '').trim();
      if (!targetOpenid || targetOpenid.length > 128) {
        return { code: -1, error: 'INVALID_ARGUMENT', retryable: false, message: '缺少微信用户标识' };
      }
      if (!['super_admin', 'station_admin', 'user'].includes(role)) {
        return { code: -1, error: 'INVALID_ARGUMENT', retryable: false, message: '角色无效' };
      }
      let nextStationId = '';
      if (role === 'station_admin') {
        nextStationId = Stations.normalizeStationId(p.stationId);
        if (!nextStationId) return { code: -1, error: 'INVALID_ARGUMENT', retryable: false, message: '请选择所属打印点' };
      }
      const res = await db.collection('users').where({ _openid: targetOpenid }).get();
      if (!res.data || !res.data.length) {
        return { code: -1, error: 'NOT_FOUND', retryable: false, message: '未找到该微信用户，请先让对方打开一次小程序' };
      }
      await db.collection('users').doc(res.data[0]._id).update({
        data: { role, stationId: nextStationId }
      });
      return {
        code: 0,
        openid: targetOpenid,
        role,
        stationId: nextStationId || null,
        message: role === 'user' ? '已取消该微信管理员权限' : (role === 'super_admin' ? '已设为微信超级管理员' : `已绑定为${nextStationId.slice(1)}号打印点微信管理员`)
      };
    } else if (action === 'generateStationQr') {
      requireSuper();
      const st = Stations.normalizeStationId(payload && payload.stationId);
      if (!st) return { code: -1, error: 'INVALID_ARGUMENT', retryable: false, message: '请选择有效的打印点' };
      const stationsList = await readStationsCached(false);
      const station = Stations.findStation(stationsList, st);
      if (!station) return { code: -1, error: 'NOT_FOUND', retryable: false, message: '打印点不存在' };
      const scene = `s=${station.code}`;
      const wxRes = await fetchWxacode(scene);
      if (wxRes.dataUrl) {
        return { code: 0, stationId: station.id, stationName: station.name, scene, dataUrl: wxRes.dataUrl };
      }
      return { code: -1, error: wxRes.error, retryable: false, message: wxRes.message };
    } else if (action === 'generateShopQr') {
      // 统一入口小程序码（2026-12-19 合二为一）：不带点位参数，顾客扫同一个码，由服务端按空闲自动分配打印机。
      requireSuper();
      const scene = 'shop';
      const wxRes = await fetchWxacode(scene);
      if (wxRes.dataUrl) {
        return { code: 0, scene, dataUrl: wxRes.dataUrl };
      }
      return { code: -1, error: wxRes.error, retryable: false, message: wxRes.message };
    } else if (action === 'reassignStation') {
      requireSuper();
      const p = payload || {};
      const stationsList = await readStationsCached(false);
      const target = Stations.findStation(stationsList, p.targetStationId);
      if (!target || target.enabled === false) {
        return { code: -1, error: 'INVALID_ARGUMENT', retryable: false, message: '目标打印点不存在或已停用' };
      }
      const r = await Service.reassignStation(db, {
        orderId: p.orderId,
        targetStationId: target.id,
        targetStationName: target.name,
        expectedRevision: p.expectedRevision,
        note: p.note,
        actor
      });
      if (r && r.code === 0) invalidateStatsCache();
      return r;
    } else if (action === 'queryOrders') {
      const p = payload || {};
      const attributionGroups = (p.personGroup && p.personGroup !== 'all')
        ? await readAttributionGroups(true)
        : undefined;
      const queryParams = {
        ...p,
        ...(attributionGroups ? { attributionGroups } : {})
      };
      const result = await Service.list(db, queryParams);
      await resolveAvatarUrls(result.data || []);
      return result;
    } else if (action === 'queryStatistics') {
      const p = payload || {};
      const effStation = p.stationId ? String(p.stationId).trim().toLowerCase() : 'all';
      const cacheKey = `${String(p.date || 'today')}|${effStation}`;
      const hit = statsCache.get(cacheKey);
      if (p.allowCache === true && hit && (Date.now() - hit.at) < STATS_CACHE_TTL_MS) {
        return hit.value;
      }
      const [attributionGroups, stationsList] = await Promise.all([
        readAttributionGroups(p.allowCache === true),
        readStationsCached(p.allowCache === true)
      ]);
      const res = await Service.statistics(db, {
        ...p,
        attributionGroups,
        stations: stationsList
      });
      if (res && res.code === 0) {
        statsCache.set(cacheKey, { at: Date.now(), value: res });
      }
      return res;
    } else if (action === 'getAttributionConfig') {
      const groups = await readAttributionGroups(false);
      return {
        code: 0,
        groups: groups.map(g => ({ key: g.key, label: g.label, role: g.role, aliases: [...g.aliases], openids: [...g.openids] }))
      };
    } else if (action === 'setAttributionConfig') {
      requireSuper();
      const rawGroups = payload && (payload.groups || payload);
      if (!rawGroups || typeof rawGroups !== 'object') {
        return { code: -1, error: 'INVALID_ARGUMENT', retryable: false, message: '请提供有效的人员归组配置' };
      }
      const normalized = Service.normalizeAttributionConfig(rawGroups);
      const stored = normalized.map(g => ({ key: g.key, label: g.label, aliases: [...g.aliases], openids: [...g.openids] }));
      await db.collection('settings').doc(ATTR_DOC_ID).set({
        data: { groups: stored, updatedAt: db.serverDate(), updatedBy: actor }
      });
      invalidateAttrCache();
      return {
        code: 0,
        groups: normalized.map(g => ({ key: g.key, label: g.label, role: g.role, aliases: [...g.aliases], openids: [...g.openids] })),
        message: '人员归组配置已保存，全店统计已按新规则生效'
      };
    } else if (action === 'queryBatchEligible') {
      const attributionGroups = await readAttributionGroups(true);
      return await Service.batchEligible(db, {
        ...(payload || {}),
        attributionGroups
      });
    } else if (action === 'batchMarkPaid') {
      const p = payload || {};
      const rawIds = Array.isArray(p.orderIds) ? p.orderIds : [];
      const orderIds = [...new Set(rawIds.map(x => String(x || '').trim()).filter(Boolean))];
      if (!orderIds.length || orderIds.length > 100) {
        return { code: -1, error: 'INVALID_ARGUMENT', retryable: false, message: '单次批量收款须选择 1–100 笔订单' };
      }
      const batchId = (typeof p.batchId === 'string' && /^[A-Za-z0-9_-]{6,48}$/.test(p.batchId))
        ? p.batchId
        : 'bat_' + crypto.randomBytes(8).toString('hex');
      const safeNote = (typeof p.note === 'string' && p.note.trim())
        ? p.note.trim().slice(0, 60)
        : '一键批量确认收款';
      const receivedAtIso = new Date(Date.now() - 10000).toISOString();
      const succeeded = [], skipped = [], failed = [];
      let totalCents = 0;

      await runPool(orderIds, 4, async (orderId) => {
        try {
          const raw = await Service.read(db, orderId);
          const code = orderId.slice(-6).toUpperCase();
          const check = Service.classifyBatchPay(raw);
          const nickname = String((raw && raw.customer && raw.customer.nickname) || '').trim() || '未留称呼';
          if (!check.eligible) {
            skipped.push({ orderId, code, nickname, reason: check.reason });
            return;
          }
          const opId = 'bat_' + sha256(batchId + ':' + orderId).slice(0, 24);
          const receiptKey = 'bat_' + sha256(batchId + ':' + orderId + ':rcpt').slice(0, 20);
          const res = await Service.mutate(db, {
            orderId,
            action: check.op,
            data: {
              operationId: opId,
              expectedRevision: check.order.revision || 0,
              expectedQuoteVersion: check.order.quoteVersion || 0,
              amountCents: check.amountCents,
              quoteVersion: check.order.quoteVersion || 1,
              receiptKey,
              receivedAt: receivedAtIso,
              note: safeNote
            },
            admin: true,
            actor
          });
          if (res.code === 0 && res.order) {
            const matchedReceipt = (res.order.receipts || []).find(r => r.receiptKey === receiptKey && !r.revoked)
              || (res.order.receipts || []).filter(r => !r.revoked).slice(-1)[0];
            totalCents += check.amountCents;
            succeeded.push({
              orderId,
              code,
              nickname,
              amountCents: check.amountCents,
              receiptId: matchedReceipt ? matchedReceipt.id : null,
              order: res.order
            });
          } else {
            failed.push({ orderId, code, nickname, message: res.message || '收款确认未成功' });
          }
        } catch (err) {
          failed.push({ orderId, code: orderId.slice(-6).toUpperCase(), nickname: '', message: (err && err.message) || '处理异常' });
        }
      });

      invalidateStatsCache();
      return {
        code: 0,
        batchId,
        succeeded,
        skipped,
        failed,
        totalCents,
        message: succeeded.length
          ? `已批量确认收款 ${succeeded.length} 单（合计 ¥${(totalCents / 100).toFixed(2)}）${skipped.length ? `，自动跳过 ${skipped.length} 单` : ''}`
          : (skipped.length ? `未收款：已自动跳过 ${skipped.length} 笔不符合条件或已收订单` : '批量收款未完成')
      };
    } else if (action === 'batchRevokePaid') {
      const p = payload || {};
      const rawItems = Array.isArray(p.items) ? p.items : [];
      if (!rawItems.length || rawItems.length > 100) {
        return { code: -1, error: 'INVALID_ARGUMENT', retryable: false, message: '单次批量撤销须包含 1–100 笔订单' };
      }
      const batchId = (typeof p.batchId === 'string' && /^[A-Za-z0-9_-]{6,48}$/.test(p.batchId))
        ? p.batchId
        : 'ubt_' + crypto.randomBytes(8).toString('hex');
      const safeNote = (typeof p.note === 'string' && p.note.trim())
        ? p.note.trim().slice(0, 60)
        : '店主撤销一键批量收款';
      const revoked = [], failed = [];

      await runPool(rawItems, 4, async (entry) => {
        const orderId = String((entry && entry.orderId) || '').trim();
        const receiptId = entry && entry.receiptId ? String(entry.receiptId).trim() : undefined;
        if (!orderId) return;
        const code = orderId.slice(-6).toUpperCase();
        try {
          const raw = await Service.read(db, orderId);
          if (!raw) { failed.push({ orderId, code, message: '订单不存在' }); return; }
          const opId = 'ubt_' + sha256(batchId + ':' + orderId + ':' + (receiptId || '')).slice(0, 24);
          const res = await Service.mutate(db, {
            orderId,
            action: 'revokeReceipt',
            data: {
              operationId: opId,
              expectedRevision: raw.revision || 0,
              expectedQuoteVersion: raw.quoteVersion || 0,
              ...(receiptId ? { receiptId } : {}),
              note: safeNote
            },
            admin: true,
            actor
          });
          if (res.code === 0 && res.order) {
            revoked.push({ orderId, code, order: res.order });
          } else {
            failed.push({ orderId, code, message: res.message || '撤销失败' });
          }
        } catch (err) {
          failed.push({ orderId, code, message: (err && err.message) || '撤销异常' });
        }
      });

      invalidateStatsCache();
      return {
        code: 0,
        revoked,
        failed,
        message: revoked.length
          ? `已撤回 ${revoked.length} 单批量收款，退回「未收款」状态`
          : '未能撤回任何收款记录'
      };
    } else if (action === 'updateOrder') {
      const { orderId, op } = payload || {};
      const result = await Service.mutate(db, { orderId, action: op, data: payload || {}, admin: true, actor });
      if (result.code === 0) invalidateStatsCache();
      if (result.code === 0 && !result.replayed) {
        const order = result.order;
        if (op === 'recalcPrice') await sendSubscribe(order._openid, TPL_PRICE, { character_string6: { value: orderId.slice(-6).toUpperCase() }, thing3: { value: '报价已批准，请查看最新金额' }, time4: { value: fmtTime() } });
        if (op === 'advanceStatus' && order.status === 'ready') await sendReadyNotify(order, orderId);
        if (['cancelOrder', 'approveCancellation'].includes(op) && order.status === 'cancelled') {
          await sendSubscribe(order._openid, TPL_CANCEL, order.paymentMode === 'offline'
            ? { thing1: { value: '打印任务已取消' }, thing2: { value: '如需打印请重新提交' }, time5: { value: fmtTime() } }
            : { thing1: { value: '订单已取消，请查看资金记录' }, thing2: { value: '如有转账请联系店家核对' }, time5: { value: fmtTime() } });
        }
        if (op === 'recalcPrice') Object.assign(result, { totalPrice: order.totalPrice, totalPriceCents: order.totalPriceCents, quoteStatus: order.quoteStatus, quoteVersion: order.quoteVersion, pricePending: false, pendingFiles: [] });
      }
      return result;
    } else if (action === 'getShopStatus') {
      // 读取营业状态：超管返回全店开关 + 全部点位；点位管理员返回所属点位开关。
      const [shopRes, stationsList] = await Promise.all([
        db.collection('settings').doc('shop').get().catch(() => null),
        readStationsCached(false)
      ]);
      const globalOpen = shopRes && shopRes.data ? shopRes.data.open !== false : true;
      if (ownStationId) {
        const mine = Stations.findStation(stationsList, ownStationId);
        const stationOpen = mine ? mine.open !== false : true;
        return {
          code: 0,
          open: stationOpen,
          globalOpen,
          stationId: ownStationId,
          stations: mine ? [mine] : []
        };
      }
      return { code: 0, open: globalOpen, globalOpen, stations: stationsList };

    } else if (action === 'setShopStatus') {
      const open = !!(payload && payload.open);
      const reqStation = payload && payload.stationId ? Stations.normalizeStationId(payload.stationId) : '';
      if (ownStationId || reqStation) {
        const targetId = ownStationId || reqStation;
        if (!targetId) return { code: -1, error: 'INVALID_ARGUMENT', retryable: false, message: '打印点标识无效' };
        const stationsList = await readStationsCached(false);
        const idx = stationsList.findIndex(s => s.id === targetId);
        if (idx < 0) return { code: -1, error: 'NOT_FOUND', retryable: false, message: '打印点不存在' };
        stationsList[idx] = { ...stationsList[idx], open };
        await db.collection('settings').doc(Stations.STATIONS_DOC_ID).set({
          data: { items: stationsList, updatedAt: db.serverDate(), updatedBy: actor }
        });
        invalidateStationsCache();
        return {
          code: 0,
          open,
          stationId: targetId,
          stations: ownStationId ? [stationsList[idx]] : stationsList,
          message: `${stationsList[idx].name}${open ? '营业中' : '休息中'}`
        };
      }
      await db.collection('settings').doc('shop').set({
        data: { open: open, updatedAt: db.serverDate() }
      });
      return { code: 0, open: open, globalOpen: open, message: open ? '全店营业中' : '全店休息中' };

    } else if (action === 'getPrinterStatus') {
      const stationsList = await readStationsCached(true);
      return await CloudPrinter.getPrinterStatus(db, Date.now(), '', { stations: stationsList });

    } else if (action === 'setupPrinter') {
      requireSuper();
      return await CloudPrinter.bindPrinterFingerprint(db, payload && payload.tokenHash, payload && payload.stationId);

    } else if (action === 'queuePrint') {
      const p = payload || {};
      const stationsList = await readStationsCached(true);
      const qRes = await CloudPrinter.queuePrint(db, {
        orderId: p.orderId,
        operationId: p.operationId,
        expectedRevision: p.expectedRevision,
        expectedQuoteVersion: p.expectedQuoteVersion,
        includeCoverSheet: p.includeCoverSheet,
        fileIds: p.fileIds,
        targetStationId: sessionInfo.isSuperAdmin ? (p.targetStationId || '') : sessionInfo.stationId,
        stations: stationsList,
        actor
      });
      if (qRes && qRes.code === 0) invalidateStatsCache();
      return qRes;

    } else if (action === 'prioritizePrint') {
      const p = payload || {};
      return await CloudPrinter.prioritizePrint(db, {
        orderId: p.orderId,
        prioritize: p.prioritize,
        expectedRevision: p.expectedRevision
      });

    } else if (action === 'getFileUrl') {
      // 获取文件下载链接：两位负责人不分点位（店主 2026-12-19 拍板），任何订单的文件都能下载；
      // 但点位管理员仍必须带订单标识并校验文件属于该订单，避免凭 fileID 探测任意文件。
      const { fileID, orderId } = payload || {};
      if (!fileID) {
        return { code: -1, error: 'INVALID_ARGUMENT', retryable: false, message: '缺少 fileID' };
      }
      if (!sessionInfo.isSuperAdmin) {
        if (!orderId) return { code: -1, error: 'FORBIDDEN', retryable: false, message: '缺少订单标识，无权获取文件链接' };
        const order = await Service.read(db, orderId);
        if (!order || !(order.files || []).some(f => f && f.fileID === fileID)) {
          return { code: -1, error: 'FORBIDDEN', retryable: false, message: '该文件不属于此订单' };
        }
      }
      const res = await cloud.getTempFileURL({
        fileList: [fileID]
      });
      const entry = (res.fileList || [])[0];
      if (entry && entry.status === 0 && entry.tempFileURL) {
        return { code: 0, url: entry.tempFileURL };
      }
      return { code: -1, error: 'BUSINESS_RULE', retryable: false, message: '获取文件链接失败' };

    } else {
      return { code: -1, error: 'INVALID_ARGUMENT', retryable: false, message: `未知操作: ${action}` };
    }
  } catch (err) {
    console.error('adminApi 错误:', err);
    return Service.error(err);
  }
};
