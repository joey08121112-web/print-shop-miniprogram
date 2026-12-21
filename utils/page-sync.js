// 前台轮询 + 单次请求去重；隐藏页面使在途读失效，结果不会回写新页面。
const nativeTimers = { setTimeout, clearTimeout };
function cancel(page) {
  if (page._syncRequest) page._syncRequest.cancel();
  page._syncRequest = null;
}
function stop(page) {
  page._syncActive = false;
  page._syncSession = null;
  const timers = page._syncTimers || nativeTimers;
  if (page._syncTimer) timers.clearTimeout(page._syncTimer);
  page._syncTimer = null;
  cancel(page);
}
function start(page, refresh, timers = nativeTimers, getInterval) {
  stop(page);
  page._syncTimers = timers;
  page._syncActive = true;
  const session = {};
  page._syncSession = session;
  const nextDelay = () => {
    const raw = typeof getInterval === 'function' ? getInterval() : getInterval;
    const ms = Number(raw);
    return Number.isFinite(ms) && ms >= 1000 ? ms : 15000;
  };
  const tick = () => {
    if (page._syncSession !== session) return;
    Promise.resolve(refresh()).finally(() => {
      if (page._syncSession === session) page._syncTimer = timers.setTimeout(tick, nextDelay());
    });
  };
  tick();
}
function run(page, query, apply) {
  if (page._syncRequest) return page._syncRequest.promise;
  const timers = page._syncTimers || nativeTimers;
  let finish, deadline;
  const abandoned = new Promise(resolve => { finish = resolve; });
  const request = { cancel() { timers.clearTimeout(deadline); finish({ abandoned: true }); } };
  page._syncRequest = request;
  page.setData({ syncBusy: true });
  const timeout = new Promise((resolve, reject) => {
    deadline = timers.setTimeout(() => reject(new Error('同步超时，请重试')), 15000);
  });
  let result;
  try { result = query(); } catch (err) { result = Promise.reject(err); }
  request.promise = Promise.race([Promise.resolve(result), timeout, abandoned]).then(value => {
    if (page._syncRequest !== request || value && value.abandoned) return false;
    apply(value);
    page.setData({ syncError: '', lastSyncedAt: require('./order-display').beijingTime(Date.now()) });
    return true;
  }).catch(err => {
    if (page._syncRequest !== request) return false;
    page.setData({ syncError: err.message || err.errMsg || '同步失败，请重试', loading: false, loadingMore: false });
    if (page.onSyncFailure) page.onSyncFailure();
    return false;
  }).finally(() => {
    timers.clearTimeout(deadline);
    if (page._syncRequest === request) { page._syncRequest = null; page.setData({ syncBusy: false }); }
  });
  return request.promise;
}
module.exports = { start, stop, cancel, run };
