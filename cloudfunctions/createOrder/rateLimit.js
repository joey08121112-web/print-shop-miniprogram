// 下单入口限流闸门（2026-11-28 方案一）。
// 目标：恶意或失控流量在进入下单台账（orderRequests）与文件处理之前就被礼貌拒绝，
// 保护云开发配额与转换服务；正常顾客完全无感。
// 设计：
// - 全局闸门：30 秒窗口内全店最多 50 次下单提交（原 10 次，期末高峰放宽，见下方 GLOBAL_MAX）；
// - 单人闸门：同一顾客 30 秒窗口内最多 10 次（原 2 次，覆盖同 requestId 幂等重试与修改后重提，见下方 USER_MAX）；
// - 计数器是「固定文档 + 条件自增」的数据库原子操作，多实例并发不超卖、重启不丢；
// - 结果查询（action=getRequestResult）绕行闸门：饱和时顾客仍能找回已建订单的结果；
// - 限流器自身故障一律放行（fail-open）：限流器坏了不能挡顾客下单，平台配额是最后兜底；
// - 回退开关：控制台函数环境变量 RATE_LIMIT_ENABLED=off 即关闭，无需回滚代码。
const COLLECTION = 'rateLimit';
const WINDOW_MS = 30 * 1000;
const GLOBAL_MAX = 50; // 期末高峰放宽：全店 30 秒最多 50 次提交
const USER_MAX = 10;   // 期末高峰放宽：单人 30 秒最多 10 次提交

// 集合只需创建一次；失败忽略（已存在、或测试桩不支持该方法）。
let collectionReady = false;
async function ensureCollection(db) {
  if (collectionReady) return;
  try { await db.createCollection(COLLECTION); } catch (e) { /* 已存在或测试桩不支持：忽略 */ }
  collectionReady = true;
}

// 回退开关：控制台环境变量 RATE_LIMIT_ENABLED=off 即整体关闭闸门（每次调用实时读取，改完即生效）。
function enabled() { return process.env.RATE_LIMIT_ENABLED !== 'off'; }

// 原子取号：桶不存在则创建（count=1）；存在则先试「窗口过期重置」，再试「未满自增」；都不中 = 已满。
// 自增未生效时读回文档，区分「真的满了」（正常拒绝）与「限流器状态异常」（保守放行）。
async function takeSlot(db, id, max, now) {
  const _ = db.command;
  try {
    await ensureCollection(db);
    try {
      await db.collection(COLLECTION).add({ data: { _id: id, count: 1, windowStart: now } });
      return { allowed: true };
    } catch (e) { /* 桶已存在（并发竞争或窗口复用）→ 条件更新路径 */ }

    // 1) 窗口过期 → 原子重置（仅当 windowStart 真的过期时生效）
    const roll = await db.collection(COLLECTION).where({ _id: id, windowStart: _.lt(now - WINDOW_MS) })
      .update({ data: { count: 1, windowStart: now } });
    if (roll.stats.updated) return { allowed: true };

    // 2) 窗口活跃 → 条件自增（仅当未达上限）
    const inc = await db.collection(COLLECTION).where({ _id: id, windowStart: _.gte(now - WINDOW_MS), count: _.lt(max) })
      .update({ data: { count: _.inc(1) } });
    if (inc.stats.updated) return { allowed: true };

    // 3) 自增没生效 → 读回文档区分「真的满了」vs「限流器状态异常」
    const snap = await db.collection(COLLECTION).doc(id).get().catch(() => null);
    const d = snap && snap.data;
    if (d && Number.isFinite(d.count) && Number.isFinite(d.windowStart) && now - d.windowStart < WINDOW_MS && d.count >= max) {
      return { allowed: false };
    }
    // 文档缺失 / 字段异常 / where 失灵 → 故障保守放行（fail-open）
    console.error('rateLimit 闸门状态异常，保守放行：', id, d ? { count: d.count, windowStart: d.windowStart } : '文档缺失');
    return { allowed: true };
  } catch (e) {
    console.error('rateLimit 限流器异常，放行本次提交：', e && e.message);
    return { allowed: true };
  }
}

// check(db, owner) → null = 放行；非 null = 直接作为云函数响应返回的礼貌拒绝。
async function check(db, owner) {
  if (!enabled()) return null;
  // 单人先判：防单个账号占满全店名额；被单人闸门拒绝时不占用全局名额。
  const user = await takeSlot(db, `rl-user-${owner}`, USER_MAX, Date.now());
  if (!user.allowed) return reject('提交太频繁啦，请稍等约30秒再试');
  const global = await takeSlot(db, 'rl-global', GLOBAL_MAX, Date.now());
  if (!global.allowed) return reject('现在下单的人有点多，请稍等约30秒再试');
  return null;
}

// 与 createOrder 失败响应同构；state='failed' 会走顾客端「可修改后重新提交」分支。
function reject(message) {
  return { code: -1, error: 'RATE_LIMITED', state: 'failed', message, retryable: true };
}

module.exports = { check, takeSlot, reject, enabled, COLLECTION, WINDOW_MS, GLOBAL_MAX, USER_MAX };
