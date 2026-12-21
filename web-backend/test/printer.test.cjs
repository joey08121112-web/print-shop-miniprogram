const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { PDFDocument } = require('pdf-lib');
const { createApp, passwordHash } = require('../server.cjs');
const Core = require('../../customer-web/core');
const Quote = require('../../shared/quote');
const Helper = require('../../print-helper/auto-print.cjs');
const origin = 'https://milo-test.example';
const token = crypto.randomBytes(32).toString('base64url');

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-printer-'));
  const app = createApp({ dataDir: dir, origin, adminHash: passwordHash('test-only-password'), printerTokenHash: Helper.fingerprint(token) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const client = () => {
    let cookie = '', csrf = '';
    return async (url, body) => {
      const response = await fetch(base + url, { ...(body !== undefined ? { method: 'POST', body: body instanceof FormData ? body : JSON.stringify(body) } : {}),
        headers: { Cookie: cookie, Origin: origin, ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), 'X-CSRF-Token': csrf } });
      if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
      const data = await response.json();
      if (data.csrfToken) csrf = data.csrfToken;
      return { status: response.status, data };
    };
  };
  const printer = (secret = token) => Helper.client({ server: base, token: secret });
  return { app, client, printer, close: async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); app.locals.close(); fs.rmSync(dir, { recursive: true, force: true }); Quote.configurePricing(Quote.defaultPricing()); } };
}
async function pdf(pages, size = [595, 842]) { const doc = await PDFDocument.create(); for (let i = 0; i < pages; i++) doc.addPage(size); return Buffer.from(await doc.save()); }
async function order(customer, bytes, spec) {
  await customer('/api/session');
  const form = new FormData(); form.set('file', new Blob([bytes]), '讲义.pdf');
  const u = (await customer('/api/uploads', form)).data;
  const body = { files: [{ id: 'file-1', uploadId: u.uploadId, name: '讲义.pdf', copies: 1, color: false, doubleSided: true, printRange: '', ...spec }],
    pickupMode: 'pickup', customerName: '测试', phone: '13800000000', address: '', remark: '', pickupAt: Core.slots()[0], pickupTimezone: 'Asia/Shanghai' };
  const q = (await customer('/api/quotes', body)).data;
  return (await customer('/api/orders', { ...body, quoteId: q.quoteId, requestId: crypto.randomUUID() })).data.order;
}
const act = (o, name, data = {}) => ({ action: name, data: { operationId: crypto.randomUUID(), expectedRevision: o.revision, expectedQuoteVersion: o.quoteVersion, ...data } });

test('自动打印：未开启或未收款不出单；收款后只领取一次；横版双面翻短边；结果回报与重打', async t => {
  const f = await fixture(); t.after(f.close);
  const shop = f.client(), admin = f.client(), api = f.printer();
  await admin('/api/session'); await admin('/api/admin/login', { username: 'owner', password: 'test-only-password' });
  await assert.rejects(f.printer(crypto.randomBytes(32).toString('base64url'))('/api/printer/claim'), e => e.status === 401);
  const unpaid = await order(shop, await pdf(3), {});
  let o = await order(shop, await pdf(5, [842, 595]), { copies: 2, color: true });
  assert.deepEqual(await api('/api/printer/claim'), { job: null, autoPrint: false });
  assert.equal((await admin('/api/admin/printer', { autoPrint: true })).data.autoPrint, true);
  assert.equal((await admin('/api/admin/printer')).data.seenAt !== null, true);
  assert.equal((await api('/api/printer/claim')).job, null, '未收款订单不能自动打印');

  o = (await admin('/api/admin/orders/' + o.id + '/actions', act(o, 'confirmReceipt', { amountCents: o.totalPriceCents, quoteVersion: o.quoteVersion, receiptKey: crypto.randomUUID(), receivedAt: new Date().toISOString(), note: '合成测试' }))).data.order;
  const { job } = await api('/api/printer/claim');
  assert.equal(job.orderId, o.id);
  assert.equal(job.files[0].landscape, true);
  assert.deepEqual(Helper.plan(job.files[0]), ['fit,paper=A4,color,duplexshort,1x', 'fit,paper=A4,color,duplexshort,1x'], '奇数页双面多份须分开打印');
  assert.equal((await api('/api/printer/claim')).job, null, '同一订单只领取一次');
  const listed = (await admin('/api/admin/orders')).data.orders;
  assert.equal(listed.find(x => x.id === o.id).status, 'processing');
  assert.equal(listed.find(x => x.id === unpaid.id).status, 'pending');

  const printed = [];
  const result = await Helper.runJob(job, {}, { api, print: async (_c, file, settings) => printed.push([fs.readFileSync(file).subarray(0, 5).toString(), settings]), log: () => {} });
  assert.deepEqual(result, { ok: true, message: '已发送 1 个文件到打印机' });
  assert.equal(printed.length, 2); assert.equal(printed[0][0], '%PDF-');
  await api('/api/printer/jobs/' + job.id + '/result', result);
  await assert.rejects(api('/api/printer/jobs/' + job.id + '/result', result), e => e.status === 409);
  assert.equal((await admin('/api/admin/orders')).data.orders.find(x => x.id === o.id).printJob.status, 'printed');

  assert.equal((await admin('/api/admin/orders/' + unpaid.id + '/reprint', {})).status, 409);
  assert.equal((await admin('/api/admin/orders/' + o.id + '/reprint', {})).status, 200);
  const again = (await api('/api/printer/claim')).job;
  assert.equal(again.orderId, o.id); assert.notEqual(again.id, job.id);
  await assert.rejects(api('/api/printer/jobs/' + job.id + '/files/' + job.files[0].uploadId), e => e.status === 404, '旧任务不能再下载');
  assert.equal((await shop('/api/printer/claim', {})).status, 401, '顾客会话不能领取打印任务');
});

test('打印参数：黑白单面、页码范围、偶数页双面合并份数、非法范围拒绝', () => {
  assert.deepEqual(Helper.plan({ copies: 3, printRange: '2-5,8', color: false, doubleSided: false, pages: 10, printPages: 5 }), ['2-5,8,fit,paper=A4,monochrome,simplex,3x']);
  assert.deepEqual(Helper.plan({ copies: 2, color: false, doubleSided: true, pages: 4 }), ['fit,paper=A4,monochrome,duplexlong,2x']);
  assert.throws(() => Helper.plan({ copies: 1, printRange: '1;calc', pages: 3 }), /页码范围/);
  assert.throws(() => Helper.plan({ copies: 0, pages: 3 }), /份数/);
});

test('部分彩色：服务端按彩色页计价、拒绝越界页码，打印任务整份用彩色模式', async t => {
  const f = await fixture(); t.after(f.close);
  const shop = f.client(), admin = f.client(), api = f.printer();
  await admin('/api/session'); await admin('/api/admin/login', { username: 'owner', password: 'test-only-password' });
  await shop('/api/session');
  const form = new FormData(); form.set('file', new Blob([await pdf(5)]), '讲义.pdf');
  const u = (await shop('/api/uploads', form)).data;
  const body = colorPages => ({ files: [{ id: 'file-1', uploadId: u.uploadId, name: '讲义.pdf', copies: 1, color: false, colorPages, doubleSided: true, printRange: '' }],
    pickupMode: 'pickup', customerName: '测试', phone: '13800000000', address: '', remark: '', pickupAt: Core.slots()[0], pickupTimezone: 'Asia/Shanghai' });
  assert.equal((await shop('/api/quotes', body('9'))).status, 400);
  const q = (await shop('/api/quotes', body('3'))).data;
  assert.equal(q.totalPriceCents, 40 + 60 + 25);
  let o = (await shop('/api/orders', { ...body('3'), quoteId: q.quoteId, requestId: crypto.randomUUID() })).data.order;
  assert.equal(o.totalPriceCents, 125); assert.equal(o.files[0].colorPages, '3');
  await admin('/api/admin/printer', { autoPrint: true });
  o = (await admin('/api/admin/orders/' + o.id + '/actions', act(o, 'confirmReceipt', { amountCents: 125, quoteVersion: o.quoteVersion, receiptKey: crypto.randomUUID(), receivedAt: new Date().toISOString(), note: '合成测试' }))).data.order;
  const { job } = await api('/api/printer/claim');
  assert.equal(job.files[0].colorPages, '3');
  assert.deepEqual(Helper.plan(job.files[0]), ['fit,paper=A4,color,duplexlong,1x']);
});
