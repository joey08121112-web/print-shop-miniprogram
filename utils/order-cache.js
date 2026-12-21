// 顾客端轻量缓存（内存 + wx Storage 双层）：让「记录」「我的」秒开，同时保持测试隔离与异常兜底。
const OWN_ORDERS_PREFIX = 'milo_own_orders_cache_v1_';
const SHOP_STATUS_KEY = 'milo_shop_status_cache_v1';
const MAX_CACHED_ORDERS = 50;

const memByScope = new WeakMap();
const fallbackMem = { ownOrders: Object.create(null), shopStatus: null };
const invalidatedSeqByOpenid = Object.create(null);
let cacheSeq = 0;

function scopeKey(wx) {
  if (!wx || typeof wx !== 'object') return null;
  return typeof wx.getStorageSync === 'function' ? wx.getStorageSync : wx;
}

function bucket(wx) {
  const key = scopeKey(wx);
  if (!key) return fallbackMem;
  let b = memByScope.get(key);
  if (!b) {
    b = { ownOrders: Object.create(null), shopStatus: null };
    memByScope.set(key, b);
  }
  return b;
}

function readStorage(wx, key) {
  try {
    if (wx && typeof wx.getStorageSync === 'function') {
      return wx.getStorageSync(key) || null;
    }
  } catch (_) {}
  return null;
}

function writeStorage(wx, key, value) {
  try {
    if (wx && typeof wx.setStorageSync === 'function') {
      wx.setStorageSync(key, value);
    }
  } catch (_) {}
}

function removeStorage(wx, key) {
  try {
    if (wx && typeof wx.removeStorageSync === 'function') {
      wx.removeStorageSync(key);
    }
  } catch (_) {}
}

function isFresh(entry, maxAgeMs) {
  if (!entry || !Number.isFinite(Number(entry.fetchedAt))) return false;
  const limit = Number(maxAgeMs);
  if (!Number.isFinite(limit) || limit <= 0) return false;
  return (Date.now() - Number(entry.fetchedAt)) < limit;
}

function getOwnOrders(wx, openid) {
  const id = String(openid || '').trim();
  if (!id) return null;
  const b = bucket(wx);
  const mem = b.ownOrders[id];
  const invSeq = invalidatedSeqByOpenid[id] || 0;
  if (mem && Array.isArray(mem.data) && (!invSeq || (mem._seq || 0) >= invSeq)) {
    return mem;
  }
  if (mem) delete b.ownOrders[id];
  const stored = readStorage(wx, OWN_ORDERS_PREFIX + id);
  if (stored && Array.isArray(stored.data)) {
    const hydrated = { ...stored, _seq: ++cacheSeq };
    b.ownOrders[id] = hydrated;
    return hydrated;
  }
  return null;
}

function setOwnOrders(wx, openid, payload) {
  const id = String(openid || '').trim();
  if (!id || !payload || !Array.isArray(payload.data)) return null;
  const entry = {
    data: payload.data.slice(0, MAX_CACHED_ORDERS),
    hasMore: !!payload.hasMore,
    nextCursor: payload.nextCursor || null,
    fetchedAt: Number.isFinite(Number(payload.fetchedAt)) ? Number(payload.fetchedAt) : Date.now()
  };
  bucket(wx).ownOrders[id] = { ...entry, _seq: ++cacheSeq };
  writeStorage(wx, OWN_ORDERS_PREFIX + id, entry);
  return entry;
}

function invalidateOwnOrders(wx, openid) {
  const id = String(openid || '').trim();
  if (!id) return;
  invalidatedSeqByOpenid[id] = ++cacheSeq;
  delete bucket(wx).ownOrders[id];
  removeStorage(wx, OWN_ORDERS_PREFIX + id);
}

function getShopStatus(wx) {
  const b = bucket(wx);
  if (b.shopStatus && typeof b.shopStatus.open === 'boolean') return b.shopStatus;
  const stored = readStorage(wx, SHOP_STATUS_KEY);
  if (stored && typeof stored.open === 'boolean') {
    b.shopStatus = stored;
    return stored;
  }
  return null;
}

function setShopStatus(wx, status) {
  if (!status || typeof status !== 'object') return null;
  const entry = {
    open: status.open !== false,
    known: !!status.known,
    fetchedAt: Number.isFinite(Number(status.fetchedAt)) ? Number(status.fetchedAt) : Date.now()
  };
  bucket(wx).shopStatus = entry;
  writeStorage(wx, SHOP_STATUS_KEY, entry);
  return entry;
}

module.exports = {
  OWN_ORDERS_PREFIX,
  SHOP_STATUS_KEY,
  getOwnOrders,
  setOwnOrders,
  invalidateOwnOrders,
  getShopStatus,
  setShopStatus,
  isFresh
};
