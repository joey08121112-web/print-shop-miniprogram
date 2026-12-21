// Pull-mode auto printing. The shop's Windows helper polls with a bearer token; the server stores only its SHA-256.
// At-most-once: a job is marked sent before any bytes leave, so a crash never reprints automatically.
const fs = require('node:fs');
const crypto = require('node:crypto');
const { PDFDocument } = require('pdf-lib');
const Life = require('../shared/orderLifecycle');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = (status, message) => { throw Object.assign(Error(message), { status }); };

// Landscape pages (e.g. PPT) must flip on the short edge to read correctly when duplexed.
async function mostlyLandscape(bytes) {
  try {
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    const pages = doc.getPages();
    const wide = pages.filter(p => { const { width, height } = p.getSize(), turned = p.getRotation().angle % 180 !== 0; return turned ? height > width : width > height; }).length;
    return wide * 2 > pages.length;
  } catch (_) { return false; }
}

// Printer routes must be mounted before the cookie/CSRF session middleware; the returned admin installer after it.
function installPrinter(app, { db, settings, saveSettings, filePath, transaction, tokenHash }) {
  const stmt = sql => db.prepare(sql);
  let seenAt = null;
  const configured = /^[a-f0-9]{64}$/.test(tokenHash || '');
  function printerOnly(req, _res, next) {
    if (!configured) return next(Object.assign(Error('自动打印未配置'), { status: 503 }));
    const match = String(req.headers.authorization || '').match(/^Bearer ([A-Za-z0-9_-]{43,128})$/);
    const actual = Buffer.from(match ? hash(match[1]) : ''), expected = Buffer.from(tokenHash);
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return next(Object.assign(Error('打印机凭证无效'), { status: 401 }));
    seenAt = new Date().toISOString();
    next();
  }
  const save = o => stmt('UPDATE orders SET payload=? WHERE id=?').run(JSON.stringify(o), o.id);
  const byJob = id => {
    const row = stmt("SELECT payload FROM orders WHERE json_extract(payload,'$.printJob.id')=?").get(String(id || ''));
    if (!row) fail(404, '打印任务不存在');
    return JSON.parse(row.payload);
  };

  app.post('/api/printer/claim', printerOnly, async (_req, res) => {
    if (!settings().autoPrint) return res.json({ job: null, autoPrint: false });
    const now = new Date(), at = now.toISOString();
    const order = transaction(() => {
      const rows = stmt("SELECT payload FROM orders WHERE json_extract(payload,'$.status') IN ('pending','processing') ORDER BY created_at").all();
      for (const row of rows) {
        let o = JSON.parse(row.payload);
        const d = Life.decorate(o), job = o.printJob;
        const fresh = !job && o.status === 'pending' && d.capabilities.canAdvance;
        const again = job?.status === 'queued' && o.status === 'processing' && !d.cancellationNeedsAttention;
        if (!fresh && !again) continue;
        if (fresh) o = Life.apply(o, 'advanceStatus', { operationId: crypto.randomUUID(), expectedRevision: d.revision, expectedQuoteVersion: d.quoteVersion, nextStatus: 'processing' }, 'auto-printer', now).order;
        o.printJob = { id: crypto.randomUUID(), status: 'sent', sentAt: at, attempts: (job?.attempts || 0) + 1 };
        save(o);
        return o;
      }
      return null;
    });
    if (!order) return res.json({ job: null, autoPrint: true });
    const files = [];
    for (const f of order.files) {
      const u = stmt('SELECT * FROM uploads WHERE id=?').get(f.uploadId);
      const available = !!u && !u.deleted && u.expires > Date.now();
      files.push({ uploadId: f.uploadId, name: f.name, pages: f.pages, printPages: f.printPages || f.pages, printRange: f.printRange || '', copies: f.copies, color: !!f.color, colorPages: f.colorPages || '', doubleSided: !!f.doubleSided,
        available, landscape: available ? await mostlyLandscape(fs.readFileSync(filePath(u.id, 'pdf'))) : false });
    }
    res.json({ job: { id: order.printJob.id, orderId: order.id, code: order.id.slice(-6).toUpperCase(), customerName: order.customerName, files } });
  });

  app.get('/api/printer/jobs/:job/files/:upload', printerOnly, (req, res) => {
    const o = byJob(req.params.job);
    if (o.printJob.status !== 'sent' || !o.files.some(f => f.uploadId === req.params.upload)) fail(404, '文件不属于当前打印任务');
    const u = stmt('SELECT * FROM uploads WHERE id=?').get(req.params.upload);
    if (!u || u.deleted || u.expires <= Date.now()) fail(410, '文件已到期清理，请让顾客重新上传');
    res.type('application/pdf').sendFile(filePath(u.id, 'pdf'));
  });

  app.post('/api/printer/jobs/:job/result', printerOnly, (req, res) => {
    const { ok, message } = req.body || {};
    if (typeof ok !== 'boolean' || (message !== undefined && typeof message !== 'string')) fail(400, '回报格式无效');
    transaction(() => {
      const o = byJob(req.params.job);
      if (o.printJob.status !== 'sent') fail(409, '任务已有结果');
      o.printJob = { ...o.printJob, status: ok ? 'printed' : 'failed', finishedAt: new Date().toISOString(), message: String(message || '').slice(0, 200) };
      save(o);
    });
    res.json({ ok: true });
  });

  return { installAdmin(adminOnly) {
  app.get('/api/admin/printer', adminOnly, (_req, res) => res.json({ configured, autoPrint: !!settings().autoPrint, seenAt }));
  app.post('/api/admin/printer', adminOnly, (req, res) => {
    if (typeof req.body.autoPrint !== 'boolean') fail(400, '自动打印开关无效');
    // Separate from price settings so toggling never invalidates customers' open quotes.
    saveSettings({ ...settings(), autoPrint: req.body.autoPrint });
    res.json({ configured, autoPrint: req.body.autoPrint, seenAt });
  });
  app.post('/api/admin/orders/:id/reprint', adminOnly, (req, res) => {
    const order = transaction(() => {
      const row = stmt('SELECT payload FROM orders WHERE id=?').get(req.params.id);
      if (!row) fail(404, '订单不存在');
      const o = JSON.parse(row.payload);
      if (o.status !== 'processing' || Life.decorate(o).cancellationNeedsAttention) fail(409, '只有打印中、且无取消申请的订单可以重新发送');
      if (o.printJob?.status === 'queued') return o;
      o.printJob = { id: o.printJob?.id, attempts: o.printJob?.attempts || 0, status: 'queued', queuedAt: new Date().toISOString() };
      save(o);
      return o;
    });
    res.json({ printJob: order.printJob });
  });
  } };
}
module.exports = { installPrinter, mostlyLandscape };
