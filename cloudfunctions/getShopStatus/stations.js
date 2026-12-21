// Shared station & multi-admin authorization rules.
// Single source of truth synced to cloudfunctions/{adminApi,updateOrder,createOrder,getShopStatus,login,setAdmin}.
'use strict';

const STATIONS_DOC_ID = 'stations';
const STATION_ID_RE = /^s[1-9]\d?$/;

const DEFAULT_STATIONS = Object.freeze([
  Object.freeze({ id: 's1', code: '1', name: '1号打印点', location: '', managerNote: '', managerName: '', managerAvatar: '', managerWechat: '', hours: '', open: true, enabled: true }),
  Object.freeze({ id: 's2', code: '2', name: '2号打印点', location: '', managerNote: '', managerName: '', managerAvatar: '', managerWechat: '', hours: '', open: true, enabled: true })
]);

function safeText(v, maxLen) {
  if (typeof v !== 'string') return '';
  return v.trim().slice(0, maxLen);
}

function safeAvatar(v) {
  const s = safeText(v, 300);
  if (!s) return '';
  if (/^(?:cloud|https):\/\//i.test(s)) return s;
  return '';
}

function normalizeStationId(raw) {
  if (raw === null || raw === undefined) return '';
  const s = String(raw).trim().toLowerCase();
  if (!s) return '';
  if (STATION_ID_RE.test(s)) return s;
  if (/^[1-9]\d?$/.test(s)) return 's' + s;
  return '';
}

// Parse WeChat mini-program QR scene or launch query into a valid stationId ('s1' / 's2' / '').
// Accepts: 's=1', 's=s1', 'st=2', 'station=s2', '1', 's1', plus URL-encoded variants.
function parseStationParam(input) {
  if (!input) return '';
  if (typeof input === 'object') {
    const direct = normalizeStationId(input.stationId || input.station || input.st || input.s);
    if (direct) return direct;
    if (input.scene) return parseStationParam(input.scene);
    return '';
  }
  let text = String(input).trim();
  if (!text) return '';
  try { text = decodeURIComponent(text); } catch (_) {}
  const direct = normalizeStationId(text);
  if (direct) return direct;
  const parts = text.split(/[&;,\s]+/);
  for (const part of parts) {
    const m = part.match(/^(?:s|st|station|stationId)\s*=\s*([a-z0-9]+)$/i);
    if (m) {
      const id = normalizeStationId(m[1]);
      if (id) return id;
    }
  }
  return '';
}

function normalizeStationsConfig(raw) {
  const srcList = Array.isArray(raw)
    ? raw
    : (raw && Array.isArray(raw.items) ? raw.items : (raw && Array.isArray(raw.stations) ? raw.stations : null));
  const byId = new Map();
  if (srcList) {
    for (const item of srcList) {
      if (!item || typeof item !== 'object') continue;
      const id = normalizeStationId(item.id || item.code);
      if (id) byId.set(id, item);
    }
  }
  const orderedIds = [...DEFAULT_STATIONS.map(d => d.id)];
  for (const id of byId.keys()) {
    if (!orderedIds.includes(id) && orderedIds.length < 10) orderedIds.push(id);
  }
  return orderedIds.map(id => {
    const def = DEFAULT_STATIONS.find(d => d.id === id) || {
      id,
      code: id.slice(1),
      name: `${id.slice(1)}号打印点`,
      location: '',
      managerNote: '',
      managerName: '',
      managerAvatar: '',
      managerWechat: '',
      hours: '',
      open: true,
      enabled: true
    };
    const custom = byId.get(id) || {};
    const name = safeText(custom.name, 24) || def.name;
    const location = custom.location !== undefined ? safeText(custom.location, 60) : def.location;
    const managerNote = custom.managerNote !== undefined ? safeText(custom.managerNote, 32) : def.managerNote;
    const managerName = custom.managerName !== undefined ? safeText(custom.managerName, 24) : def.managerName;
    const managerAvatar = custom.managerAvatar !== undefined ? safeAvatar(custom.managerAvatar) : def.managerAvatar;
    const managerWechat = custom.managerWechat !== undefined ? safeText(custom.managerWechat, 40) : def.managerWechat;
    const hours = custom.hours !== undefined ? safeText(custom.hours, 32) : def.hours;
    const open = custom.open !== undefined ? custom.open !== false : def.open;
    const enabled = custom.enabled !== undefined ? custom.enabled !== false : def.enabled;
    return {
      id,
      code: def.code,
      name,
      location,
      managerNote,
      managerName,
      managerAvatar,
      managerWechat,
      hours,
      open,
      enabled
    };
  });
}

function publicStations(stations) {
  return normalizeStationsConfig(stations)
    .filter(s => s.enabled !== false)
    .map(s => ({
      id: s.id,
      code: s.code,
      name: s.name,
      location: s.location,
      managerName: s.managerName || '',
      managerAvatar: s.managerAvatar || '',
      managerWechat: s.managerWechat || '',
      hours: s.hours || '',
      open: s.open !== false
    }));
}

function stationContactOf(station) {
  if (!station || typeof station !== 'object') return null;
  const stationId = normalizeStationId(station.id || station.code);
  if (!stationId) return null;
  const managerName = safeText(station.managerName, 24);
  const managerAvatar = safeAvatar(station.managerAvatar);
  const managerWechat = safeText(station.managerWechat, 40);
  const location = safeText(station.location, 60);
  const hours = safeText(station.hours, 32);
  if (!managerName && !managerAvatar && !managerWechat && !location && !hours) return null;
  return { stationId, managerName, managerAvatar, managerWechat, location, hours };
}

// Fill missing public managerName / managerAvatar from bound WeChat station_admin records.
// Never exposes _openid, phone, or internal managerNote.
// When `cloud` is given, cloud:// avatars are swapped for temporary https links: storage is
// creator-only, so a customer client cannot load the manager's own avatar file directly.
async function enrichStationsWithManagers(db, stations, cloud) {
  const list = normalizeStationsConfig(stations);
  if (!db || typeof db.collection !== 'function') return list;
  const need = list.some(s => s.enabled !== false && (!s.managerName || !s.managerAvatar));
  if (!need) return list;
  try {
    const _ = db.command;
    const col = db.collection('users');
    const query = _ && typeof _.in === 'function'
      ? col.where({ role: _.in(['station_admin', 'admin']) })
      : col.where({ role: 'station_admin' });
    const res = await query.limit(50).get();
    const rows = Array.isArray(res && res.data) ? res.data : [];
    const byStation = new Map();
    for (const u of rows) {
      const st = normalizeStationId(u && u.stationId);
      if (!st) continue;
      if (byStation.has(st)) continue;
      const nick = safeText(u && u.nickname, 24);
      const avatar = safeAvatar(u && u.avatarFileID);
      if (nick || avatar) byStation.set(st, { nick, avatar });
    }
    const filled = list.map(s => {
      const hit = byStation.get(s.id);
      if (!hit) return s;
      return {
        ...s,
        managerName: s.managerName || hit.nick || '',
        managerAvatar: s.managerAvatar || hit.avatar || ''
      };
    });
    return await withTempAvatars(filled, cloud);
  } catch (_) {
    return list;
  }
}

// Swap cloud:// avatars for temporary https links (cloud functions only). Any failure keeps the
// original value so the client can fall back to the manager's initial.
async function withTempAvatars(list, cloud) {
  if (!cloud || typeof cloud.getTempFileURL !== 'function') return list;
  const ids = [...new Set(list.map(s => s.managerAvatar).filter(a => /^cloud:\/\//i.test(a || '')))];
  if (!ids.length) return list;
  try {
    const res = await cloud.getTempFileURL({ fileList: ids });
    const map = new Map();
    for (const e of (res && res.fileList) || []) {
      if (e && e.status === 0 && typeof e.tempFileURL === 'string' && /^https:\/\//i.test(e.tempFileURL)) map.set(e.fileID, e.tempFileURL);
    }
    return list.map(s => (map.has(s.managerAvatar) ? { ...s, managerAvatar: map.get(s.managerAvatar) } : s));
  } catch (_) {
    return list;
  }
}

async function readStations(db) {
  try {
    const r = await db.collection('settings').doc(STATIONS_DOC_ID).get();
    if (r && r.data) return normalizeStationsConfig(r.data);
  } catch (_) {}
  return normalizeStationsConfig(null);
}

function findStation(stations, idOrCode) {
  const id = normalizeStationId(idOrCode);
  if (!id) return null;
  const list = normalizeStationsConfig(stations);
  return list.find(s => s.id === id) || null;
}

// Resolve WeChat user record into normalized admin identity.
// Backward-compatible: legacy users with role='admin' and no stationId are super_admin.
function resolveMiniAdmin(userDoc) {
  if (!userDoc || typeof userDoc !== 'object') {
    return { isAdmin: false, isSuperAdmin: false, role: 'user', stationId: null };
  }
  const rawRole = String(userDoc.role || '').trim();
  const st = normalizeStationId(userDoc.stationId);
  if (rawRole === 'super_admin' || (rawRole === 'admin' && !st)) {
    return { isAdmin: true, isSuperAdmin: true, role: 'super_admin', stationId: null };
  }
  if ((rawRole === 'station_admin' || rawRole === 'admin') && st) {
    return { isAdmin: true, isSuperAdmin: false, role: 'station_admin', stationId: st };
  }
  return { isAdmin: false, isSuperAdmin: false, role: 'user', stationId: null };
}

function canAccessOrder(order, auth) {
  if (!auth || !auth.isAdmin) return false;
  if (auth.isSuperAdmin) return true;
  if (!auth.stationId) return false;
  const orderStation = normalizeStationId(order && order.stationId);
  return !!orderStation && orderStation === auth.stationId;
}

// ===== 统一入口自动派单（店主 2026-12-19 拍板；2026-12-20 起下单已改按金额分流，见本文件 chooseStationByAmount）=====
// 顾客扫同一个码下单，不再按 1/2 号点位归属；整笔订单由服务端分给一台打印机（单笔订单不拆）。
// 「谁闲」的判断顺序：
//   ① 在线（打印电脑 90 秒内有心跳，与 cloudPrinter.ONLINE_WINDOW_MS 保持一致）且营业中；
//   ② 待印纸张数少（pending / processing 订单的纸张数，已印好待取件的不占打印机）；
//   ③ 待印订单数少；
//   ④ 历史累计订单数少（只用于平局，避免长期偏差）；
//   ⑤ 全部相同 → 随机平局，避免并发下单全堆到同一台。
// 打印故障告警不参与派单（避免误判卡单），故障由超级管理员手动转派兜底。
const PRINTER_DOC_ID = 'printer';
const PRINTER_ONLINE_WINDOW_MS = 90 * 1000;
const PRINTER_TOKEN_HASH_RE = /^[a-f0-9]{64}$/;
const OPEN_ORDER_STATUSES = ['pending', 'processing'];
const OPEN_ORDER_SCAN_LIMIT = 1000;

// 订单纸张数：与 adminApi/orderService.js 的 sheetsOfOrder 同一口径（双面每 2 页算 1 张）。
function sheetsOfFiles(files) {
  let sheets = 0;
  for (const f of Array.isArray(files) ? files : []) {
    if (!f) continue;
    const pages = Number.isSafeInteger(f.printPages) && f.printPages > 0
      ? f.printPages
      : (Number.isSafeInteger(f.pages) && f.pages > 0 ? f.pages : 0);
    const copies = Number.isSafeInteger(f.copies) && f.copies > 0 ? f.copies : 1;
    if (pages > 0) sheets += (f.doubleSided ? Math.ceil(pages / 2) : pages) * copies;
  }
  return sheets;
}

// 读取 settings/printer 里各点位打印电脑的在线状态（结构与 cloudPrinter.normalizePrintersMap 一致）。
async function readPrinterOnlineMap(db, nowMs = Date.now()) {
  let doc = null;
  try {
    const r = await db.collection('settings').doc(PRINTER_DOC_ID).get();
    doc = r && r.data ? r.data : null;
  } catch (_) {
    doc = null;
  }
  const raw = doc && typeof doc.printers === 'object' && doc.printers ? doc.printers : {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const id = normalizeStationId(k || (v && v.stationId));
    if (!id || !v || typeof v !== 'object') continue;
    const hash = typeof v.tokenHash === 'string' ? v.tokenHash.trim().toLowerCase() : '';
    if (!PRINTER_TOKEN_HASH_RE.test(hash)) continue;
    const lastSeenAt = Number.isFinite(Number(v.lastSeenAt)) ? Number(v.lastSeenAt) : 0;
    out[id] = { configured: true, online: lastSeenAt > 0 && (nowMs - lastSeenAt) < PRINTER_ONLINE_WINDOW_MS, lastSeenAt };
  }
  return out;
}

// 各点位当前负荷：待印订单数 / 待印纸张数 / 历史累计订单数。查询失败按 0 处理（不阻断下单）。
async function readStationLoad(db, stationIds) {
  const ids = Array.isArray(stationIds) ? stationIds.filter(Boolean) : [];
  const load = {};
  for (const id of ids) load[id] = { openOrders: 0, openSheets: 0, totalOrders: 0 };
  const cmd = db && db.command;
  if (cmd && typeof cmd.in === 'function') {
    try {
      const res = await db.collection('orders').where({ status: cmd.in(OPEN_ORDER_STATUSES) }).limit(OPEN_ORDER_SCAN_LIMIT).get();
      for (const o of (res && res.data) || []) {
        const id = normalizeStationId(o && o.stationId);
        if (!id || !load[id]) continue;
        load[id].openOrders += 1;
        load[id].openSheets += sheetsOfFiles(o.files);
      }
    } catch (_) {}
  }
  await Promise.all(ids.map(async id => {
    try {
      const c = await db.collection('orders').where({ stationId: id }).count();
      load[id].totalOrders = c && Number.isFinite(Number(c.total)) ? Number(c.total) : 0;
    } catch (_) {}
  }));
  return load;
}

// 纯函数选点：候选 = 启用且营业中的点位；休息中的点位不接单；一个都没有时返回 null。
function chooseStationForOrder(stations, onlineMap, load, rng = Math.random) {
  const candidates = normalizeStationsConfig(stations).filter(s => s.enabled !== false && s.open !== false);
  if (!candidates.length) return null;
  const scored = candidates.map(st => {
    const l = (load && load[st.id]) || { openOrders: 0, openSheets: 0, totalOrders: 0 };
    return {
      station: st,
      online: !!(onlineMap && onlineMap[st.id] && onlineMap[st.id].online),
      openSheets: Number(l.openSheets) || 0,
      openOrders: Number(l.openOrders) || 0,
      totalOrders: Number(l.totalOrders) || 0,
      jitter: typeof rng === 'function' ? Number(rng()) || 0 : 0
    };
  });
  scored.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    if (a.openSheets !== b.openSheets) return a.openSheets - b.openSheets;
    if (a.openOrders !== b.openOrders) return a.openOrders - b.openOrders;
    if (a.totalOrders !== b.totalOrders) return a.totalOrders - b.totalOrders;
    if (a.jitter !== b.jitter) return a.jitter - b.jitter;
    return a.station.id < b.station.id ? -1 : (a.station.id > b.station.id ? 1 : 0);
  });
  return scored[0];
}

// 派单入口：读在线状态与负荷后选点。两台都离线也照常分配，不拒单。
async function pickStationForOrder(db, { stations, nowMs = Date.now(), rng = Math.random } = {}) {
  const list = normalizeStationsConfig(stations);
  const [online, load] = await Promise.all([
    readPrinterOnlineMap(db, nowMs).catch(() => ({})),
    readStationLoad(db, list.map(s => s.id)).catch(() => ({}))
  ]);
  const picked = chooseStationForOrder(list, online, load, rng);
  return picked ? { station: picked.station, online: picked.online, reason: picked.online ? 'online-idle' : 'offline-balanced' } : null;
}

// ===== 按订单金额分流（店主 2026-12-20 拍板；2026-12-21 补在线兜底）=====
// 整笔订单按服务端算出的订单金额分给一台打印机：≥ ¥8.00 归 1 号打印点，< ¥8.00 归 2 号打印点（单笔不拆）。
// 优先在「已启用、营业中且打印电脑在线（90 秒内有心跳）」的点位里按金额分流：
//   - 目标点位离线、休息或停用时，自动转给另一台营业且在线的点位（2 不在线转 1，1 不在线转 2）；
//   - 若全部营业中的分流点位都离线（如夜间关机或网络抖动），仍按金额分给营业中的点位（不拒单，等上线自领）；
//   - 全部休息或停用返回 null，由调用方拒单。
const AMOUNT_SPLIT_CENTS = 800;
const AMOUNT_SPLIT_HIGH_STATION_ID = 's1';
const AMOUNT_SPLIT_LOW_STATION_ID = 's2';

// 可接单的点位：已启用且营业中。
function openStations(stations) {
  return normalizeStationsConfig(stations).filter(s => s.enabled !== false && s.open !== false);
}

// 纯函数按金额选点：amountCents 必须是服务端算出的整数金额（分），不能用客户端自报的预估价。
// onlineMap 可选（来自 readPrinterOnlineMap）；传了且至少有 1 台营业中分流点位在线时，只从在线点位中选。
function chooseStationByAmount(stations, amountCents, onlineMap = null) {
  const openList = openStations(stations);
  if (!openList.length) return null;
  const splitOpen = openList.filter(s => s.id === AMOUNT_SPLIT_HIGH_STATION_ID || s.id === AMOUNT_SPLIT_LOW_STATION_ID);
  if (!splitOpen.length) return null;
  let pool = splitOpen;
  if (onlineMap && typeof onlineMap === 'object') {
    const onlinePool = splitOpen.filter(s => !!(onlineMap[s.id] && onlineMap[s.id].online));
    if (onlinePool.length) pool = onlinePool;
  }
  const high = amountCents >= AMOUNT_SPLIT_CENTS;
  const preferred = pool.find(s => s.id === (high ? AMOUNT_SPLIT_HIGH_STATION_ID : AMOUNT_SPLIT_LOW_STATION_ID));
  if (preferred) return preferred;
  return pool.find(s => s.id === (high ? AMOUNT_SPLIT_LOW_STATION_ID : AMOUNT_SPLIT_HIGH_STATION_ID)) || null;
}

// 全部启用点位的负责人联系信息（顾客端「两位都显示，并标出本单由谁打印」用）。
function stationContactsOf(stations) {
  return normalizeStationsConfig(stations)
    .filter(s => s.enabled !== false)
    .map(s => stationContactOf(s))
    .filter(Boolean);
}

module.exports = {
  STATIONS_DOC_ID,
  STATION_ID_RE,
  DEFAULT_STATIONS,
  PRINTER_DOC_ID,
  PRINTER_ONLINE_WINDOW_MS,
  OPEN_ORDER_STATUSES,
  normalizeStationId,
  parseStationParam,
  normalizeStationsConfig,
  publicStations,
  stationContactOf,
  stationContactsOf,
  enrichStationsWithManagers,
  readStations,
  findStation,
  resolveMiniAdmin,
  canAccessOrder,
  sheetsOfFiles,
  readPrinterOnlineMap,
  readStationLoad,
  chooseStationForOrder,
  pickStationForOrder,
  AMOUNT_SPLIT_CENTS,
  openStations,
  chooseStationByAmount
};
