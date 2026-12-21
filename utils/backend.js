const Config = require('../config/backend');
const clients = new WeakMap();
const enabled = app => app.globalData.backend === 'aliyun';

function createClient(wx, config = Config) {
  const origin = config.apiOrigin;
  if (!/^https:\/\/[A-Za-z0-9.-]+$/.test(origin || '')) throw Error('请配置小程序 HTTPS 服务地址');
  const key = 'milo_aliyun_session_v1_' + origin;
  let session, loggingIn;
  const storage = () => {
    if (!session) {
      const saved = wx.getStorageSync(key);
      if (saved && /^[A-Za-z0-9_-]{43}$/.test(saved.token || '') && /^wx:[a-f0-9]{64}$/.test(saved.userId || '') && saved.expiresAt > Date.now()) session = saved;
    }
    return session;
  };
  const raw = (path, data, token, upload) => new Promise((resolve, reject) => {
    const success = response => {
      let body = response.data;
      try { if (typeof body === 'string') body = JSON.parse(body); } catch (_) { return reject(Error('服务响应异常，请查询原请求后重试')); }
      if (response.statusCode >= 200 && response.statusCode < 300) return resolve(body);
      reject(Object.assign(Error(body?.message || '服务暂不可用，请稍后重试'), { status: response.statusCode, result: body }));
    };
    const common = { url: origin + path, timeout: 90000, header: token ? { Authorization: 'Bearer ' + token } : {}, success,
      fail: () => reject(Error('网络结果未确认，请检查连接并查询原请求')) };
    if (upload) wx.uploadFile({ ...common, filePath: upload.path, name: 'file', formData: { fileName: upload.name } });
    else wx.request({ ...common, method: data === undefined ? 'GET' : 'POST', data, header: { ...common.header, 'Content-Type': 'application/json' } });
  });
  function login() {
    if (storage()) return Promise.resolve(session);
    if (loggingIn) return loggingIn;
    loggingIn = (async () => {
      const code = await new Promise((resolve, reject) => wx.login({ success: r => r.code ? resolve(r.code) : reject(Error('微信登录失败，请重试')), fail: () => reject(Error('微信登录失败，请重试')) }));
      const value = await raw('/api/mini/login', { code });
      if (!/^[A-Za-z0-9_-]{43}$/.test(value.token || '') || !/^wx:[a-f0-9]{64}$/.test(value.userId || '') || !(value.expiresAt > Date.now())) throw Error('登录验证响应无效');
      wx.setStorageSync(key, value); session = value;
      return session;
    })().finally(() => { loggingIn = null; });
    return loggingIn;
  }
  async function request(path, data, upload) {
    if (!/^\/api\//.test(path) || path.includes('..')) throw Error('接口路径无效');
    let current = await login();
    try { return await raw(path, data, current.token, upload); }
    catch (err) {
      if (err.status !== 401) throw err;
      session = null; wx.removeStorageSync(key);
      current = await login();
      // A 401 is rejected before any mutation. Never retry a timed-out write.
      return raw(path, data, current.token, upload);
    }
  }
  async function me() {
    const result = await request('/api/mini/me');
    return { ...result, isAdmin: false, openid: result.userId };
  }
  async function upload(file) {
    const result = await request('/api/uploads', undefined, file);
    return { ...result, fileID: result.uploadId };
  }
  async function openPdf(file) {
    const meta = await request('/api/uploads/' + encodeURIComponent(file.uploadId));
    if (meta.printPdfSha256 !== file.printPdfSha256 || meta.previewUrl !== '/api/files/' + encodeURIComponent(file.uploadId) + '/pdf') throw Error('打印 PDF 已变化，请返回重新处理');
    let current = await login();
    const download = token => new Promise((resolve, reject) => wx.downloadFile({ url: origin + meta.previewUrl, header: { Authorization: 'Bearer ' + token }, timeout: 90000,
      success: r => r.statusCode === 200 ? resolve(r.tempFilePath) : reject(Object.assign(Error('PDF 下载失败或文件已到期，请重试'), { status: r.statusCode })),
      fail: () => reject(Error('PDF 下载失败，请检查网络后重试')) }));
    let filePath;
    try { filePath = await download(current.token); }
    catch (err) {
      if (err.status !== 401) throw err;
      session = null; wx.removeStorageSync(key); current = await login(); filePath = await download(current.token);
    }
    await new Promise((resolve, reject) => wx.openDocument({ filePath, fileType: 'pdf', showMenu: false, success: resolve, fail: () => reject(Error('无法打开打印 PDF，请重试')) }));
  }
  const orderResult = result => result.order ? { code: 0, ...result, orderId: result.order._id, totalPriceCents: result.order.totalPriceCents }
    : { code: 0, ...result, state: result.state === 'not_found' ? 'failed' : result.state, message: result.state === 'not_found' ? '原请求未建单且已关闭，可保留文件修改后重新提交。' : result.message };
  async function call(name, data = {}) {
    try {
      if (name === 'getShopStatus') return { code: 0, ...await request('/api/shop') };
      if (name === 'parsePdfPreview') return { code: 0, ...await request('/api/uploads/' + encodeURIComponent(data.uploadId)) };
      if (name === 'createOrder') return orderResult(await request(data.action === 'getRequestResult' ? '/api/orders/by-request/' + encodeURIComponent(data.requestId) : '/api/orders', data.action ? undefined : data));
      if (name === 'getUserProfile') {
        const result = await request('/api/mini/profile', { nickname: data.nickname });
        return { code: 0, data: result.userInfo };
      }
      if (name === 'updateOrder') {
        if (data.action === 'queryOwnOrders') {
          const offset = data.data?.cursor ?? 0;
          if (!Number.isSafeInteger(Number(offset)) || Number(offset) < 0) throw Error('订单分页无效');
          const r = await request('/api/orders?offset=' + Number(offset));
          return { code: 0, data: r.orders, hasMore: r.nextOffset !== null, nextCursor: r.nextOffset };
        }
        if (data.action === 'getOrder') return { code: 0, ...await request('/api/orders/' + encodeURIComponent(data.orderId)) };
        return { code: 0, ...await request('/api/orders/' + encodeURIComponent(data.orderId) + '/actions', { action: data.action, data: data.data }) };
      }
      throw Error('此功能尚未接入，请使用店主网页后台');
    } catch (err) {
      if (!err.status || err.status >= 500 || err.status === 401) throw err;
      return { code: 1, ...err.result, httpStatus: err.status, state: name === 'createOrder' && !data.action ? 'failed' : undefined, retryable: false };
    }
  }
  return { me, login, request, upload, openPdf, call };
}
function client(wx) {
  if (!clients.has(wx)) clients.set(wx, createClient(wx));
  return clients.get(wx);
}
function callFunction(wx, app, options) {
  if (!enabled(app)) return wx.cloud.callFunction(options);
  return client(wx).call(options.name, options.data).then(result => ({ result }));
}
module.exports = { enabled, client, createClient, callFunction };
