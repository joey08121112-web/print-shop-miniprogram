// 云函数入口文件 - updateOrder
const cloud = require('wx-server-sdk');

cloud.init({
  env: cloud.DYNAMIC_CURRENT_ENV
});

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

// ===== 定价规则（与 createOrder 一致）=====



// 订阅消息 time 字段要求的格式：「2026年8月22日 10:30」（斜杠格式会被微信拒收）
function fmtTime() {
  const d = new Date(Date.now() + 8 * 3600 * 1000); // 统一北京时间
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

// 通用订阅消息发送（模板未配置 / openid 缺失则跳过，不影响主流程）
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

const Life = require('./orderLifecycle');
const Service = require('./orderService');
const CloudPrinter = require('./cloudPrinter');
const Stations = require('./stations');

async function attachOrderContacts(orders) {
  const list = Array.isArray(orders) ? orders : [];
  if (!list.length) return list;
  try {
    const raw = await Stations.readStations(db);
    const enriched = await Stations.enrichStationsWithManagers(db, raw, cloud);
    // 两位负责人都会展示；本单实际打印的那位由客户端按 order.stationId 标出。
    const all = Stations.stationContactsOf(enriched);
    const byId = new Map(all.map(c => [c.stationId, c]));
    return list.map(o => {
      const sid = Stations.normalizeStationId(o && o.stationId);
      const contact = sid ? byId.get(sid) : null;
      return {
        ...o,
        ...(contact ? { stationContact: contact } : {}),
        ...(all.length ? { stationContacts: all } : {})
      };
    });
  } catch (_) {
    return list;
  }
}

exports.main = async (event = {}) => {
  const openid = cloud.getWXContext().OPENID;
  if (!openid) return { code: -1, error: 'FORBIDDEN', message: '请重新登录', retryable: false };
  const { action, orderId, data = {} } = event;
  try {
    if (action === 'queryOwnOrders') {
      const res = await Service.list(db, data, openid);
      if (res && res.code === 0 && Array.isArray(res.data)) {
        return { ...res, data: await attachOrderContacts(res.data) };
      }
      return res;
    }
    if (action === 'getOrder') {
      const order = await Service.read(db, orderId || data.orderId);
      if (!order) Life.fail('订单不存在或无权读取', 'NOT_FOUND');
      if (order._openid !== openid) {
        const auth = await resolveCallerAdmin(openid);
        // 统一入口后两位负责人看和操作都不分点位（店主 2026-12-19 拍板）：只要是管理员就能看任意订单。
        if (!auth.isAdmin) Life.fail('订单不存在或无权读取', 'NOT_FOUND');
      }
      const [decorated] = await attachOrderContacts([Life.decorate(order)]);
      return { code: 0, order: decorated };
    }
    const auth = await resolveCallerAdmin(openid);
    const admin = auth.isAdmin;
    // 统一入口后（店主 2026-12-19 拍板）：两位负责人看和操作都不分点位；点位管理员只保留本点位营业开关。
    const actor = 'mini:' + (auth.isSuperAdmin ? 'super:' : (auth.stationId ? auth.stationId + ':' : '')) + openid;

    if (action === 'getAdminContext') {
      if (!admin) Life.fail('无权限执行此操作', 'FORBIDDEN');
      const [shopRes, stationsList] = await Promise.all([
        db.collection('settings').doc('shop').get().catch(() => null),
        Stations.readStations(db)
      ]);
      const globalOpen = shopRes && shopRes.data ? shopRes.data.open !== false : true;
      const visibleStations = auth.isSuperAdmin
        ? stationsList
        : stationsList.filter(s => s.id === auth.stationId);
      return {
        code: 0,
        role: auth.role,
        isSuperAdmin: auth.isSuperAdmin,
        stationId: auth.stationId,
        globalOpen,
        stations: visibleStations
      };
    }
    if (action === 'setStationStatus') {
      if (!admin) Life.fail('无权限执行此操作', 'FORBIDDEN');
      const open = !!(data && data.open);
      const reqTarget = data && data.target;
      if (auth.isSuperAdmin && (!reqTarget || reqTarget === 'global')) {
        await db.collection('settings').doc('shop').set({ data: { open, updatedAt: db.serverDate() } });
        return { code: 0, target: 'global', open, message: open ? '全店营业中' : '全店休息中' };
      }
      const targetId = auth.isSuperAdmin ? Stations.normalizeStationId(data && data.stationId) : auth.stationId;
      if (!targetId) Life.fail('打印点标识无效', 'INVALID_ARGUMENT');
      const stationsList = await Stations.readStations(db);
      const idx = stationsList.findIndex(s => s.id === targetId);
      if (idx < 0) Life.fail('打印点不存在', 'NOT_FOUND');
      stationsList[idx] = { ...stationsList[idx], open };
      await db.collection('settings').doc(Stations.STATIONS_DOC_ID).set({
        data: { items: stationsList, updatedAt: db.serverDate(), updatedBy: actor }
      });
      return {
        code: 0,
        target: targetId,
        stationId: targetId,
        open,
        stations: auth.isSuperAdmin ? stationsList : stationsList.filter(s => s.id === auth.stationId),
        message: `${stationsList[idx].name}${open ? '已开启接单' : '已切换为休息中'}`
      };
    }
    if (action === 'reassignStation') {
      if (!auth.isSuperAdmin) Life.fail('仅超级管理员可以转派打印点', 'FORBIDDEN');
      const stationsList = await Stations.readStations(db);
      const target = Stations.findStation(stationsList, data && data.targetStationId);
      if (!target || target.enabled === false) Life.fail('目标打印点不存在或已停用', 'INVALID_ARGUMENT');
      return await Service.reassignStation(db, {
        orderId,
        targetStationId: target.id,
        targetStationName: target.name,
        expectedRevision: data && data.expectedRevision,
        note: data && data.note,
        actor
      });
    }
    if (action === 'queryAllOrders' || action === 'queryStatistics') {
      if (!admin) Life.fail('无权限执行此操作', 'FORBIDDEN');
      const stationsList = await Stations.readStations(db);
      const scoped = { ...data, stations: stationsList };
      return action === 'queryAllOrders' ? await Service.list(db, scoped) : await Service.statistics(db, scoped);
    }
    if (action === 'getPrinterStatus') {
      if (!admin) Life.fail('无权限执行此操作', 'FORBIDDEN');
      const stationsList = await Stations.readStations(db);
      // 两位负责人看到两台打印电脑的实时状态（不分点位）。
      return await CloudPrinter.getPrinterStatus(db, Date.now(), openid, { stations: stationsList });
    }
    // queuePrint = 首次发送；reprint = 重新打印：只打勾选的文件（data.fileIds）+ 可选封面，待取件的订单也可以（状态不变）。
    if (action === 'queuePrint' || action === 'reprint') {
      if (!admin) Life.fail('无权限执行此操作', 'FORBIDDEN');
      const stationsList = await Stations.readStations(db);
      return await CloudPrinter.queuePrint(db, {
        orderId,
        operationId: data.operationId,
        expectedRevision: data.expectedRevision,
        expectedQuoteVersion: data.expectedQuoteVersion,
        includeCoverSheet: data.includeCoverSheet,
        fileIds: data.fileIds,
        targetStationId: auth.isSuperAdmin ? (data.targetStationId || '') : auth.stationId,
        stations: stationsList,
        actor
      });
    }
    if (action === 'prioritizePrint') {
      if (!admin) Life.fail('无权限执行此操作', 'FORBIDDEN');
      return await CloudPrinter.prioritizePrint(db, {
        orderId,
        prioritize: data.prioritize,
        expectedRevision: data.expectedRevision
      });
    }
    // 管理员在小程序里点了「允许」接收打印异常提醒：记一次可发额度（微信一次性订阅，点一次发一条）。
    if (action === 'subscribePrintAlert') {
      if (!admin) Life.fail('无权限执行此操作', 'FORBIDDEN');
      return await CloudPrinter.subscribePrintAlert(db, openid, { accepted: data.accepted !== false });
    }
    if (action === 'getOrderFileUrl') {
      if (!admin) Life.fail('无权限执行此操作', 'FORBIDDEN');
      const order = await Service.read(db, orderId);
      const fileID = data.fileID;
      if (!order) Life.fail('订单不存在', 'NOT_FOUND');
      if (typeof fileID !== 'string' || fileID.length > 200 || !(order.files || []).some(f => f.fileID === fileID)) Life.fail('该文件不属于此订单', 'FORBIDDEN');
      const r = await cloud.getTempFileURL({ fileList: [fileID] });
      const entry = (r.fileList || [])[0];
      if (!entry || entry.status !== 0 || !entry.tempFileURL) Life.fail('文件链接暂不可用');
      return { code: 0, url: entry.tempFileURL };
    }
    const result = await Service.mutate(db, { orderId, action, data, openid, admin, actor });
    if (result.code === 0 && !result.replayed) {
      const order = result.order;
      if (action === 'recalcPrice') await sendSubscribe(order._openid, TPL_PRICE, { character_string6: { value: orderId.slice(-6).toUpperCase() }, thing3: { value: '报价已批准，请查看最新金额' }, time4: { value: fmtTime() } });
      if (action === 'advanceStatus' && order.status === 'ready') await sendReadyNotify(order, orderId);
      if (order.status === 'cancelled' && ['cancelOrder', 'approveCancellation', 'requestCancellation', 'userCancelOrder'].includes(action)) {
        await sendSubscribe(order._openid, TPL_CANCEL, order.paymentMode === 'offline'
          ? { thing1: { value: '打印任务已取消' }, thing2: { value: '如需打印请重新提交' }, time5: { value: fmtTime() } }
          : { thing1: { value: '订单已取消，请查看资金处理记录' }, thing2: { value: '如有转账请联系店家核对' }, time5: { value: fmtTime() } });
      }
      if (action === 'recalcPrice') Object.assign(result, { totalPrice: order.totalPrice, totalPriceCents: order.totalPriceCents, quoteStatus: order.quoteStatus, quoteVersion: order.quoteVersion, pricePending: false, pendingFiles: [] });
    }
    return result;
  } catch (e) { return Service.error(e); }
};

async function resolveCallerAdmin(openid) {
  const users = await db.collection('users').where({ _openid: openid }).get();
  const list = (users && users.data) || [];
  let best = { isAdmin: false, isSuperAdmin: false, role: 'user', stationId: null };
  for (const u of list) {
    const info = Stations.resolveMiniAdmin(u);
    if (info.isSuperAdmin) return info;
    if (info.isAdmin) best = info;
  }
  return best;
}
