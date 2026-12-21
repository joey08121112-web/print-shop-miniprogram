const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { PDFDocument } = require('pdf-lib');
const { createApp, passwordHash } = require('../server.cjs');
const Backend = require('../../utils/backend');
const Core = require('../../customer-web/core');
const Quote = require('../../shared/quote');
const printModel = require('../../components/milo-print-flow/model');
const orderModel = require('../../components/milo-order-flow/model');
const origin = 'https://your-api.example.com';

async function fixture(configured = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-mini-'));
  const app = createApp({ dataDir: dir, origin, adminHash: passwordHash('synthetic-owner-password'),
    ...(configured ? { wechatExchange: async code => code.startsWith('alice_') ? 'alice-openid' : code.startsWith('bob_') ? 'bob-openid' : '' } : {}) });
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const request = async (url, body, token, headers = {}) => {
    const r = await fetch(base + url, { method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
      headers: { ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers } });
    return { status: r.status, data: (r.headers.get('content-type') || '').includes('application/json') ? await r.json() : await r.arrayBuffer(), headers: r.headers };
  };
  const pdf = await PDFDocument.create(); for (let i = 0; i < 5; i++) pdf.addPage();
  const bytes = Buffer.from(await pdf.save());
  let serial = 0;
  function sdk(user = 'alice', sharedStorage = {}) {
    const state = { loseCreate: false, createdBody: null, calls: [], downloaded: false, opened: false };
    const wx = {
      getStorageSync: k => sharedStorage[k], setStorageSync: (k, v) => { sharedStorage[k] = structuredClone(v); }, removeStorageSync: k => { delete sharedStorage[k]; },
      login: o => o.success({ code: user + '_' + (++serial) + '_test_code' }),
      request: o => {
        const url = o.url.slice(origin.length); state.calls.push(url);
        if (url === '/api/orders' && o.method === 'POST') state.createdBody = structuredClone(o.data);
        request(url, o.method === 'POST' ? o.data : undefined, o.header.Authorization?.slice(7)).then(r => {
          if (state.loseCreate && url === '/api/orders' && o.method === 'POST' && r.status === 200) { state.loseCreate = false; o.fail({ errMsg: 'synthetic response loss' }); }
          else o.success({ statusCode: r.status, data: r.data });
        }).catch(o.fail);
      },
      uploadFile: o => {
        const form = new FormData(); form.set('file', new Blob([bytes]), 'wx-temp-without-extension'); form.set('fileName', o.formData.fileName);
        request(o.url.slice(origin.length), form, o.header.Authorization.slice(7)).then(r => o.success({ statusCode: r.status, data: JSON.stringify(r.data) })).catch(o.fail);
      },
      downloadFile: o => {
        assert(o.url.startsWith(origin + '/api/files/')); assert(o.header.Authorization);
        request(o.url.slice(origin.length), undefined, o.header.Authorization.slice(7)).then(r => { state.downloaded = r.status === 200; o.success({ statusCode: r.status, tempFilePath: '/synthetic/private.pdf' }); }).catch(o.fail);
      },
      openDocument: o => { assert.equal(o.showMenu, false); state.opened = true; o.success(); },
      showToast() {}, showModal: o => { if (o.success) o.success({ confirm: true }); }, navigateTo() {}, requestSubscribeMessage() { throw Error('Aliyun must not request unimplemented notifications'); }
    };
    return { wx, state, storage: sharedStorage, client: Backend.client(wx) };
  }
  return { app, dir, request, bytes, sdk, close: async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); app.locals.close(); fs.rmSync(dir, { recursive: true, force: true }); Quote.configurePricing(Quote.defaultPricing()); } };
}
function page(definition) { return { ...definition, data: structuredClone(definition.data), setData(patch) { Object.assign(this.data, patch); } }; }

test('原生微信适配：实际 PDF → 报价 → 建单丢响应找回 → 同一店主后台 → 自助取消', async t => {
  const f = await fixture(); t.after(f.close);
  const alice = f.sdk(), bob = f.sdk('bob'); const identity = await alice.client.me();
  assert.match(identity.userId, /^wx:[a-f0-9]{64}$/); assert.equal(identity.isAdmin, false);
  const app = { globalData: { backend: 'aliyun', openid: identity.userId, preview: true }, onReady(cb) { cb(this.globalData); } };
  const home = page(printModel(alice.wx, app, 'home'));
  home.setData({ files: [{ id: 'mini-file', name: '微信聊天五页.pdf', path: '/synthetic/file', size: f.bytes.length, copies: 1, color: false, doubleSided: true, printRange: '' }],
    selectedTime: Core.slots()[0], pickupMode: 'pickup' });
  await home._uploadAndDetect(home.data.files[0]);
  assert.equal(home.data.files[0].pages, 5); assert.equal(home.data.totalPriceStr, '1.05'); assert.equal(home.data.files[0].detectStatus, 'ready');
  await alice.client.openPdf(home.data.files[0]); assert(alice.state.downloaded && alice.state.opened);
  alice.state.loseCreate = true; await home._submitOrder();
  assert.equal(alice.state.calls.filter(p => p === '/api/orders').length, 1);
  assert(home.data.pendingRequest); const pending = structuredClone(home.data.pendingRequest);
  assert(pending.body.quoteId); assert.equal(f.app.locals.db.prepare('SELECT COUNT(*) n FROM orders').get().n, 1);
  await home.recoverRequest(); assert.equal(home.data.pendingRequest, null);
  assert.equal(f.app.locals.db.prepare('SELECT COUNT(*) n FROM orders').get().n, 1);
  const list = await alice.client.call('updateOrder', { action: 'queryOwnOrders', data: {} });
  const order = list.data[0]; assert.equal(order.channel, 'wechat'); assert.equal(order.totalPriceCents, 105); assert.equal(order.phone, '');
  assert.equal(order.files[0].name, '微信聊天五页.pdf'); assert.equal(order.files[0].pages, 5);
  const replay = await alice.client.call('createOrder', { ...pending.body, requestId: pending.requestId }); assert.equal(replay.orderId, order._id);
  assert.equal((await bob.client.call('updateOrder', { action: 'queryOwnOrders', data: {} })).data.length, 0);
  assert.equal((await bob.client.call('updateOrder', { action: 'getOrder', orderId: order._id })).code, 1);
  await assert.rejects(bob.client.openPdf({ uploadId: order.files[0].uploadId, printPdfSha256: order.files[0].contentSha256 }));
  const me = f.app.locals.db.prepare('SELECT * FROM mini_sessions WHERE owner=?').get(identity.userId);
  assert.equal(me.token_hash.length, 64); assert(!JSON.stringify(identity).includes('session_key'));
  const view = page(orderModel(alice.wx, app, 'order-payment', { setTimeout, clearTimeout }));
  const formatted = view.formatOrder(order); assert.equal(formatted.canPay, false); assert.equal(formatted.canReportTransfer, false);
  let admin = await f.request('/api/session'); let cookie = admin.headers.get('set-cookie').split(';')[0], csrf = admin.data.csrfToken;
  admin = await f.request('/api/admin/login', { username: 'owner', password: 'synthetic-owner-password' }, null, { Cookie: cookie, Origin: origin, 'X-CSRF-Token': csrf });
  cookie = admin.headers.get('set-cookie').split(';')[0]; csrf = admin.data.csrfToken;
  const rows = await f.request('/api/admin/orders', undefined, null, { Cookie: cookie }); assert.equal(rows.data.orders[0]._id, order._id);
  const action = { operationId: crypto.randomUUID(), expectedRevision: order.revision, expectedQuoteVersion: order.quoteVersion };
  const advance = await f.request('/api/admin/orders/' + order._id + '/actions', { action: 'advanceStatus', data: { ...action, nextStatus: 'processing' } }, null, { Cookie: cookie, Origin: origin, 'X-CSRF-Token': csrf });
  assert.equal(advance.status, 409); // No payment confirmation, no printing.
  const cancel = await alice.client.call('updateOrder', { action: 'requestCancellation', orderId: order._id, data: { ...action, reason: '合成测试，勿打印' } });
  assert.equal(cancel.code, 0); assert.equal(cancel.order.status, 'cancelled');
  const again = await alice.client.call('updateOrder', { action: 'requestCancellation', orderId: order._id, data: { ...action, reason: '合成测试，勿打印' } });
  assert.equal(again.code, 0);
  const restarted = f.sdk('alice', alice.storage); assert.equal((await restarted.client.me()).userId, identity.userId);
  assert.equal((await restarted.client.call('updateOrder', { action: 'queryOwnOrders', data: {} })).data[0]._id, order._id);
});

test('微信身份来自服务端验证；无配置关闭；伪造身份/无效令牌不降级；网页 CSRF 仍强制', async t => {
  const f = await fixture(); t.after(f.close);
  const bad = await f.request('/api/mini/login', { code: 'invalid_test_code', openid: 'alice-openid', admin: true }); assert.equal(bad.status, 502);
  const first = await f.request('/api/mini/login', { code: 'alice_unique_code', openid: 'bob-openid', admin: true }); assert.equal(first.status, 200);
  const token = first.data.token; assert.equal(first.headers.get('set-cookie'), null); assert(!('openid' in first.data)); assert(!('session_key' in first.data));
  assert.equal((await f.request('/api/mini/login', { code: 'alice_unique_code' })).status, 401);
  assert.equal((await f.request('/api/admin/orders', undefined, token)).status, 401);
  assert.equal((await f.request('/api/admin/login', { username: 'owner', password: 'synthetic-owner-password' }, token)).status, 403);
  assert.equal((await f.request('/api/orders', undefined, 'x'.repeat(43))).status, 401);
  const session = await f.request('/api/session'), cookie = session.headers.get('set-cookie').split(';')[0];
  assert.equal((await f.request('/api/quotes', {}, null, { Cookie: cookie })).status, 403);
  assert.equal((await f.request('/api/mini/me', undefined, null, { Cookie: cookie })).status, 403);
  const profile = await f.request('/api/mini/profile', { nickname: '微信测试顾客' }, token); assert.equal(profile.data.userInfo.nickname, '微信测试顾客');
  const repeat = await f.request('/api/mini/login', { code: 'alice_another_code' }); assert.equal(repeat.data.userId, first.data.userId);
  assert.equal(repeat.data.userInfo.nickname, '微信测试顾客');
  f.app.locals.db.prepare('UPDATE mini_sessions SET expires=0 WHERE owner=?').run(first.data.userId);
  assert.equal((await f.request('/api/orders', undefined, token)).status, 401);
  await f.app.locals.cleanup(); assert.equal(f.app.locals.db.prepare('SELECT COUNT(*) n FROM mini_sessions').get().n, 0);
  const disabled = await fixture(false); t.after(disabled.close);
  assert.equal((await disabled.request('/api/mini/status')).data.configured, false);
  assert.equal((await disabled.request('/api/mini/login', { code: 'alice_disabled_code' })).status, 503);
});

test('微信原生建单请求被服务端封存后才允许修改；报价变更、24 小时文件期限和持久化沿用统一后端', async t => {
  const f = await fixture(); t.after(f.close); const a = f.sdk(); const me = await a.client.me();
  const upload = await a.client.upload({ name: '五页.pdf', path: '/synthetic' });
  const details = { files: [{ id: 'f', uploadId: upload.uploadId, copies: 1, color: false, doubleSided: true, printRange: '', pages: 999, name: 'forged.pdf', priceCents: 1 }],
    pickupMode: 'pickup', customerName: '微信测试', phone: '', address: '', pickupAt: Core.slots()[0] };
  const quote = await a.client.request('/api/quotes', details); assert.equal(quote.totalPriceCents, 105);
  const id = crypto.randomUUID();
  const missing = await a.client.call('createOrder', { action: 'getRequestResult', requestId: id }); assert.equal(missing.state, 'failed');
  const retired = await a.client.call('createOrder', { ...details, quoteId: quote.quoteId, requestId: id }); assert.equal(retired.state, 'failed');
  assert.equal(f.app.locals.db.prepare('SELECT COUNT(*) n FROM orders').get().n, 0);
  const result = await a.client.call('createOrder', { ...details, quoteId: quote.quoteId, requestId: crypto.randomUUID() }); assert.equal(result.code, 0); assert.equal(result.order.totalPriceCents, 105);
  const savedSettings = JSON.parse(f.app.locals.db.prepare('SELECT payload FROM settings WHERE id=1').get().payload);
  savedSettings.pricingVersion++; f.app.locals.db.prepare('UPDATE settings SET payload=? WHERE id=1').run(JSON.stringify(savedSettings));
  assert.equal((await a.client.call('createOrder', { ...details, quoteId: quote.quoteId, requestId: crypto.randomUUID() })).state, 'failed');
  const other = createApp({ dataDir: f.dir, origin, adminHash: passwordHash('synthetic-restart'), wechatExchange: async () => 'unused' });
  assert.equal(other.locals.db.prepare('SELECT COUNT(*) n FROM orders WHERE owner=?').get(me.userId).n, 1); other.locals.close();
  f.app.locals.db.prepare('UPDATE uploads SET expires=0 WHERE id=?').run(upload.uploadId); await f.app.locals.cleanup();
  await assert.rejects(a.client.request('/api/uploads/' + upload.uploadId), e => e.status === 410);
  await assert.rejects(a.client.openPdf({ uploadId: upload.uploadId, printPdfSha256: result.order.files[0].contentSha256 }));
  assert.equal((await a.client.call('updateOrder', { action: 'getOrder', orderId: result.orderId })).order.totalPriceCents, 105);
});

test('实际 App 启动走微信原生登录而不再初始化云开发；会话到期只在明确 401 后重新登录', async t => {
  const f = await fixture(); t.after(f.close); const a = f.sdk();
  a.wx.cloud = { init() { throw Error('Aliyun must not initialise Tencent Cloud'); } };
  const vm = require('node:vm'), { createRequire } = require('node:module');
  const filename = path.resolve(__dirname, '../../app.js'); let app;
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { require: createRequire(filename), App: value => { app = value; }, wx: a.wx, console });
  const ready = new Promise(resolve => app.onReady(resolve)); app.onLaunch(); await ready;
  assert.equal(app.globalData.backend, 'aliyun'); assert.match(app.globalData.openid, /^wx:/); assert.equal(app.globalData.isAdmin, false); assert.equal(app.globalData.loginError, '');
  const oldOwner = app.globalData.openid;
  f.app.locals.db.prepare('UPDATE mini_sessions SET expires=0').run();
  assert.equal((await a.client.me()).userId, oldOwner);
  assert.equal(a.state.calls.filter(p => p === '/api/mini/login').length, 2);
  const uploaded = await a.client.upload({ name: '过期后重传.pdf', path: '/synthetic' });
  const p = page(printModel(a.wx, app, 'home'));
  p.setData({ files: [p.recomputeFile({ id: 'expired', name: '过期后重传.pdf', path: '/synthetic', size: f.bytes.length, uploadId: uploaded.uploadId, fileID: uploaded.fileID,
    uploadedAt: '2000-01-01T00:00:00Z', pages: 5, copies: 1, color: false, doubleSided: true, printRange: '', printPdfSha256: 'a'.repeat(64), detectStatus: 'ready' })] });
  assert.equal(p.data.files[0].uploadId, ''); await p.retryFile({ currentTarget: { dataset: { id: 'expired' } } });
  assert.equal(p.data.files[0].detectStatus, 'ready'); assert(p.data.files[0].fileID); assert(p.data.files[0].uploadId !== uploaded.uploadId);
});

test('生产登录交换仅向微信官方 HTTPS 发送服务端密钥，原始身份和 session_key 不返回客户端，异常不泄漏 URL', async t => {
  const previousSecret = process.env.WECHAT_APP_SECRET, originalFetch = global.fetch;
  const secret = crypto.randomBytes(16).toString('hex'); process.env.WECHAT_APP_SECRET = secret;
  let throws = false, exchanges = 0;
  t.after(() => { global.fetch = originalFetch; if (previousSecret === undefined) delete process.env.WECHAT_APP_SECRET; else process.env.WECHAT_APP_SECRET = previousSecret; });
  global.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.hostname !== 'api.weixin.qq.com') return originalFetch(input, options);
    assert.equal(url.protocol, 'https:'); assert.equal(url.pathname, '/sns/jscode2session'); assert.equal(url.searchParams.get('secret'), secret);
    assert.equal(url.searchParams.get('appid'), 'touristappid'); assert.equal(url.searchParams.get('grant_type'), 'authorization_code');
    exchanges++; if (throws) throw Error(url.toString());
    return Response.json({ openid: 'official-provider-test-openid', session_key: 'synthetic-upstream-private-key' });
  };
  const f = await fixture(false); t.after(f.close);
  const login = await f.request('/api/mini/login', { code: 'provider_success_code' });
  assert.equal(login.status, 200); assert.equal(exchanges, 1);
  const visible = JSON.stringify(login.data);
  for (const text of [secret, 'synthetic-upstream-private-key', 'official-provider-test-openid']) assert(!visible.includes(text));
  throws = true;
  const failed = await f.request('/api/mini/login', { code: 'provider_network_failure' }); assert.equal(failed.status, 502);
  assert(!JSON.stringify(failed.data).includes(secret)); assert(!JSON.stringify(failed.data).includes('api.weixin.qq.com'));
});
