const express = require('express');
const multer = require('multer');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const Quote = require('../shared/quote');
const Life = require('../shared/orderLifecycle');
const Core = require('../customer-web/core');
const Pdf = require('../shared/printPdf');
const { installWechat } = require('./wechat.cjs');
const { installPrinter } = require('./printer.cjs');
const ROOT = path.resolve(__dirname, '..');
const MAX_BYTES = 20 * 1024 * 1024;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const random = () => crypto.randomBytes(32).toString('base64url');
const fail = (status, message) => { throw Object.assign(Error(message), { status }); };
const constantEqual = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && crypto.timingSafeEqual(x, y); };
function passwordHash(password, salt = crypto.randomBytes(16).toString('hex')) {
  return salt + ':' + crypto.scryptSync(password, salt, 64).toString('hex');
}
function checkPassword(password, stored) {
  const [salt, digest] = String(stored).split(':');
  return !!salt && !!digest && constantEqual(passwordHash(password, salt), stored);
}
function createApp(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.MILO_DATA_DIR || path.join(__dirname, 'data'));
  const origin = options.origin || process.env.MILO_ORIGIN || 'http://127.0.0.1:8092';
  const secure = new URL(origin).protocol === 'https:';
  if (!secure && !['127.0.0.1', 'localhost'].includes(new URL(origin).hostname)) throw Error('非本机入口必须使用 HTTPS');
  const adminHash = options.adminHash || process.env.MILO_ADMIN_HASH;
  if (!/^[a-f0-9]{32}:[a-f0-9]{128}$/.test(adminHash || '')) throw Error('请先在服务器配置店主密码哈希');
  const preview = options.preview ?? process.env.MILO_PREVIEW !== '0';
  fs.mkdirSync(path.join(dataDir, 'files'), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dataDir, 'orders.sqlite'));
  db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  fs.chmodSync(path.join(dataDir, 'orders.sqlite'), 0o600);
  const stmt = sql => db.prepare(sql);
  const initial = { open: true, autoPrint: false, pricingVersion: 1, pricing: Quote.defaultPricing(), pickupLocation: '', contactText: '取件地点和营业时间，请先与店家确认。' };
  stmt('INSERT OR IGNORE INTO settings VALUES(1,?)').run(JSON.stringify(initial));
  const settings = () => JSON.parse(stmt('SELECT payload FROM settings WHERE id=1').get().payload);
  const transaction = fn => { db.exec('BEGIN IMMEDIATE'); try { const result = fn(); db.exec('COMMIT'); return result; } catch (e) { db.exec('ROLLBACK'); throw e; } };
  const filePath = (id, kind) => path.join(dataDir, 'files', id + (kind === 'original' ? '.original' : '.pdf'));
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self'; worker-src 'self'; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" });
    if (secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });
  app.get('/healthz', (_req, res) => res.json({ ok: true, preview }));
  app.use(express.json({ limit: '256kb', strict: true }));
  function setCookie(res, token) { res.cookie('milo_session', token, { httpOnly: true, secure, sameSite: 'strict', path: '/', maxAge: 7 * 86400000 }); }
  function newSession(res, admin = false, owner) {
    const token = random(), session = { owner: owner || crypto.randomUUID(), csrf: random(), admin: admin ? 1 : 0, expires: Date.now() + (admin ? 8 * 3600000 : 7 * 86400000) };
    stmt('INSERT INTO sessions VALUES(?,?,?,?,?)').run(hash(token), session.owner, session.csrf, session.admin, session.expires);
    setCookie(res, token); return { ...session, token_hash: hash(token) };
  }
  const wechat = installWechat(app, db, limit, options);
  const printer = installPrinter(app, { db, settings, filePath, transaction, saveSettings: value => stmt('UPDATE settings SET payload=? WHERE id=1').run(JSON.stringify(value)),
    tokenHash: options.printerTokenHash || process.env.MILO_PRINTER_TOKEN_SHA256 });
  app.use('/api', (req, res, next) => {
    req.session = wechat.authenticate(req);
    const match = (req.headers.cookie || '').match(/(?:^|;\s*)milo_session=([A-Za-z0-9_-]{43})(?:;|$)/);
    if (!req.session) req.session = match && stmt('SELECT * FROM sessions WHERE token_hash=? AND expires>?').get(hash(match[1]), Date.now());
    if (!req.session) {
      if (req.method !== 'GET') return res.status(401).json({ message: '会话已过期，请刷新后重试' });
      limit('session:' + req.ip, 100, 3600000);
      req.session = newSession(res);
    }
    if (!['GET', 'HEAD'].includes(req.method)) {
      if (!req.session.native && (req.headers.origin !== origin || !constantEqual(req.headers['x-csrf-token'], req.session.csrf))) return res.status(403).json({ message: '请求来源或安全校验失败，请刷新后重试' });
      if (!req.is('multipart/form-data') && (!req.body || typeof req.body !== 'object' || Array.isArray(req.body))) return res.status(400).json({ message: '请求内容无效' });
    }
    next();
  });
  const limits = new Map();
  function limit(key, count, ms) {
    const now = Date.now(), entry = limits.get(key);
    if (!entry || entry.until < now) { limits.set(key, { used: 1, until: now + ms }); return; }
    if (++entry.used > count) fail(429, '操作太频繁，请稍后再试');
  }
  const adminOnly = (req, _res, next) => req.session.admin ? next() : next(Object.assign(Error('请先登录店主后台'), { status: 401 }));
  printer.installAdmin(adminOnly);
  app.get('/api/session', (req, res) => res.json({ csrfToken: req.session.csrf, admin: !!req.session.admin, preview }));
  app.get('/api/shop', (_req, res) => { const s = settings(); res.json({ ...s, preview }); });
  const miniOnly = (req, _res, next) => req.session.native ? next() : next(Object.assign(Error('请通过微信小程序登录'), { status: 403 }));
  app.get('/api/mini/me', miniOnly, (req, res) => res.json({ userId: req.session.owner, userInfo: wechat.profile(req.session.owner), preview }));
  app.post('/api/mini/profile', miniOnly, (req, res) => {
    const nickname = req.body.nickname;
    if (typeof nickname !== 'string' || !nickname.trim() || nickname.trim().length > 20) fail(400, '请填写 1–20 字昵称');
    stmt('UPDATE mini_users SET nickname=? WHERE owner=?').run(nickname.trim(), req.session.owner);
    res.json({ userInfo: wechat.profile(req.session.owner) });
  });
  app.post('/api/admin/login', async (req, res) => {
    if (req.session.native) fail(403, '店主管理请使用网页后台登录');
    limit('login:' + req.ip, 8, 15 * 60000);
    if (req.body.username !== 'owner' || typeof req.body.password !== 'string' || req.body.password.length > 200 || !checkPassword(req.body.password, adminHash)) fail(401, '账号或密码不正确');
    const old = req.session;
    const session = newSession(res, true, old.owner);
    stmt('DELETE FROM sessions WHERE token_hash=?').run(old.token_hash);
    res.json({ csrfToken: session.csrf, admin: true, preview });
  });
  app.post('/api/admin/logout', adminOnly, (req, res) => { stmt('DELETE FROM sessions WHERE token_hash=?').run(req.session.token_hash); res.clearCookie('milo_session', { path: '/', secure, sameSite: 'strict', httpOnly: true }); res.json({ ok: true }); });
  let processing = false;
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: 1, fields: 1, parts: 2 } }).single('file');
  app.post('/api/uploads', async (req, res, next) => {
    limit('upload:' + req.session.owner, 30, 3600000); limit('uploadip:' + req.ip, 80, 3600000);
    if (processing) return res.status(429).json({ message: '正在处理其他文件，请稍后重试' });
    const quota = stmt('SELECT COUNT(*) AS count FROM uploads WHERE owner=? AND deleted=0').get(req.session.owner);
    if (quota.count >= 60) fail(429, '当前待处理文件过多，请等待到期清理');
    if (fs.statfsSync(dataDir).bavail * fs.statfsSync(dataDir).bsize < 1024 ** 3) fail(507, '服务器存储空间不足，请联系店家');
    processing = true;
    try {
      await new Promise((resolve, reject) => upload(req, res, err => err ? reject(err) : resolve()));
      if (!req.file?.size) fail(400, '请选择有效文件');
      if (Object.keys(req.body || {}).some(k => !req.session.native || k !== 'fileName')) fail(400, '上传字段无效');
      if (req.body.fileName !== undefined && (typeof req.body.fileName !== 'string' || !req.body.fileName || req.body.fileName.length > 180)) fail(400, '文件名称无效');
      const originalName = req.session.native && req.body.fileName ? req.body.fileName : Buffer.from(req.file.originalname, 'latin1').toString('utf8');
      const name = path.basename(originalName).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 180);
      const ext = Core.extension(name);
      if (!Core.TYPES.includes(ext)) fail(422, '不支持的文件类型');
      const uploadedAt = new Date().toISOString(), expires = Date.now() + Core.FILE_RETENTION_MS;
      let input = req.file.buffer;
      if (['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].includes(ext)) {
        if (!process.env.OFFICE_CONVERTER_URL || !process.env.OFFICE_CONVERTER_TOKEN) fail(503, '文档转换服务尚未就绪，请先上传 PDF 或图片');
        const result = await fetch(process.env.OFFICE_CONVERTER_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.OFFICE_CONVERTER_TOKEN, 'X-File-Extension': ext }, body: input, signal: AbortSignal.timeout(60000) });
        if (!result.ok) fail(result.status === 429 ? 429 : 422, '文档转换繁忙或失败，请重试或自行导出 PDF');
        input = Buffer.from(await result.arrayBuffer());
      }
      let prepared;
      try { prepared = await (options.prepare || Pdf.prepare)(input); }
      catch (_) { fail(422, '无法读取文件内容，请重新导出 PDF 或图片后重试'); }
      const id = crypto.randomUUID();
      try {
        await fsp.writeFile(filePath(id, 'original'), req.file.buffer, { mode: 0o600, flag: 'wx' });
        await fsp.writeFile(filePath(id, 'pdf'), prepared.pdf, { mode: 0o600, flag: 'wx' });
        stmt('INSERT INTO uploads(id,owner,name,pages,hash,uploaded_at,expires) VALUES(?,?,?,?,?,?,?)').run(id, req.session.owner, name, prepared.pages, prepared.sha256, uploadedAt, expires);
      } catch (e) { await Promise.allSettled(['original', 'pdf'].map(kind => fsp.unlink(filePath(id, kind)))); throw e; }
      res.json({ state: 'ready', uploadId: id, pages: prepared.pages, printPdfSha256: prepared.sha256, printPdfVersion: 1, printPdfName: name + '.pdf', pageCountSource: 'content', pageCountVerified: true, previewUrl: '/api/files/' + id + '/pdf', uploadedAt });
    } catch (e) { next(e); } finally { processing = false; }
  });
  function ownedUpload(id, owner) {
    const u = stmt('SELECT * FROM uploads WHERE id=? AND owner=?').get(String(id || ''), owner);
    if (!u) fail(404, '文件不存在或无权访问');
    if (u.deleted || u.expires <= Date.now()) fail(410, '文件已超过上传后 24 小时，请重新上传');
    return u;
  }
  app.get('/api/uploads/:id', (req, res) => {
    const u = ownedUpload(req.params.id, req.session.owner);
    res.json({ uploadId: u.id, pages: u.pages, printPdfSha256: u.hash, printPdfVersion: 1, printPdfName: u.name + '.pdf',
      pageCountSource: 'content', pageCountVerified: true, uploadedAt: u.uploaded_at, previewUrl: '/api/files/' + u.id + '/pdf' });
  });
  function quotation(body, owner, native = false) {
    if (!body || !Array.isArray(body.files) || !body.files.length || body.files.length > 20) fail(400, '每单需要 1–20 个文件');
    const pricing = settings().pricing;
    Quote.configurePricing(pricing);
    for (const key of ['customerName', 'phone', 'address', 'remark']) if (body[key] !== undefined && typeof body[key] !== 'string') fail(400, '联系方式格式无效');
    const details = Core.validateDetails(body, Date.now(), native), ids = new Set(), uploadIds = new Set();
    const files = body.files.map(f => {
      if (!f || typeof f.id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(f.id) || ids.has(f.id) || uploadIds.has(f.uploadId)) fail(400, '文件标识无效或重复');
      ids.add(f.id); uploadIds.add(f.uploadId);
      const u = ownedUpload(f.uploadId, owner), bytes = fs.readFileSync(filePath(u.id, 'pdf'));
      if (hash(bytes) !== u.hash) fail(409, '文件内容已变化，请重新上传');
      const spec = { id: f.id, uploadId: u.id, name: u.name, pages: u.pages, detectedPages: u.pages, contentSha256: u.hash, pageCountSource: 'content', pageCountVerified: true,
        copies: f.copies, color: f.color, colorPages: f.colorPages, doubleSided: f.doubleSided, printRange: f.printRange, uploadedAt: u.uploaded_at, fileExpiresAt: new Date(u.expires).toISOString() };
      const estimated = Quote.estimateFile(spec);
      return { ...spec, ...estimated, printPages: estimated.printPages, priceCents: estimated.priceCents };
    });
    const subtotalCents = files.reduce((sum, f) => sum + f.priceCents, 0);
    const deliveryFeeCents = details.pickupMode === 'delivery' && subtotalCents < pricing.freeDeliveryFrom ? pricing.deliveryFee : 0;
    const totalPriceCents = subtotalCents + deliveryFeeCents;
    if (!Number.isSafeInteger(totalPriceCents) || totalPriceCents > Quote.MAX_MONEY_CENTS) fail(400, '订单金额超出上限');
    return { ...details, files, subtotalCents, deliveryFeeCents, totalPriceCents };
  }
  const publicOrder = o => {
    const decorated = Life.decorate(o);
    return { ...decorated, files: o.files.map(f => ({ ...f, previewUrl: '/api/files/' + f.uploadId + '/pdf', originalUrl: '/api/files/' + f.uploadId + '/original' })),
      operations: undefined, owner: undefined, requestDigest: undefined };
  };
  app.post('/api/quotes', (req, res) => {
    limit('quote:' + req.session.owner, 120, 3600000);
    const s = settings(); if (!s.open) fail(409, '店家暂未接单');
    const payload = quotation(req.body, req.session.owner, req.session.native), id = crypto.randomUUID(), expires = Date.now() + 10 * 60000;
    stmt('INSERT INTO quotes VALUES(?,?,?,?,?,?)').run(id, req.session.owner, Life.digest(payload), JSON.stringify(payload), expires, s.pricingVersion);
    res.json({ quoteId: id, subtotalCents: payload.subtotalCents, deliveryFeeCents: payload.deliveryFeeCents, totalPriceCents: payload.totalPriceCents, expiresAt: new Date(expires).toISOString(), pricing: s.pricing });
  });
  app.post('/api/orders', (req, res) => {
    const requestId = Life.identity(req.body.requestId, '下单请求'), requestDigest = Life.digest(req.body);
    const result = transaction(() => {
      const existing = stmt('SELECT * FROM orders WHERE owner=? AND request_id=?').get(req.session.owner, requestId);
      if (existing) { if (existing.request_digest !== requestDigest) fail(409, '相同请求的内容不一致，请查询原订单'); return JSON.parse(existing.payload); }
      if (stmt('SELECT 1 FROM retired_requests WHERE owner=? AND request_id=?').get(req.session.owner, requestId)) fail(409, '原请求已关闭，请重新报价后下单');
      const s = settings(); if (!s.open) fail(409, '店家暂未接单');
      const q = stmt('SELECT * FROM quotes WHERE id=? AND owner=?').get(String(req.body.quoteId || ''), req.session.owner);
      if (!q || q.expires <= Date.now() || q.pricing_version !== s.pricingVersion) fail(409, '报价已过期或价目已更新，请重新核对');
      const payload = quotation(req.body, req.session.owner, req.session.native);
      if (Life.digest(payload) !== q.digest) fail(409, '文件、规格或取件信息已变化，请重新报价');
      const now = new Date().toISOString(), id = 'WEB-' + crypto.randomUUID();
      let o = { _id: id, id, owner: req.session.owner, requestId, ...payload, channel: req.session.native ? 'wechat' : 'web', customer: { nickname: payload.customerName }, schemaVersion: 2, revision: 0, status: 'pending', paymentStatus: 'unpaid', createdAt: now, updatedAt: now, preview,
        pricing: s.pricing, quoteVersion: 0, pricePending: true, transferReports: [], receipts: [], refundTasks: [], operations: [] };
      Object.assign(o, Quote.autoApprove(o, now));
      stmt('INSERT INTO orders VALUES(?,?,?,?,?,?)').run(id, req.session.owner, requestId, requestDigest, JSON.stringify(o), now);
      for (const f of o.files) stmt('INSERT INTO order_files VALUES(?,?)').run(id, f.uploadId);
      return o;
    });
    res.json({ state: 'succeeded', order: publicOrder(result) });
  });
  app.get('/api/orders/by-request/:requestId', (req, res) => {
    limit('lookup:' + req.session.owner, 120, 3600000);
    const id = Life.identity(req.params.requestId, '下单请求');
    const row = stmt('SELECT payload FROM orders WHERE owner=? AND request_id=?').get(req.session.owner, id);
    // Retire absent requests so an older, delayed POST can never commit after not_found.
    if (!row) stmt('INSERT OR IGNORE INTO retired_requests VALUES(?,?)').run(req.session.owner, id);
    res.json(row ? { state: 'succeeded', order: publicOrder(JSON.parse(row.payload)) } : { state: 'not_found' });
  });
  function listOrders(req, admin) {
    const offset = Number(req.query.offset || 0);
    if (!Number.isSafeInteger(offset) || offset < 0) fail(400, '分页无效');
    const rows = admin ? stmt('SELECT payload FROM orders ORDER BY created_at DESC LIMIT 101 OFFSET ?').all(offset)
      : stmt('SELECT payload FROM orders WHERE owner=? ORDER BY created_at DESC LIMIT 101 OFFSET ?').all(req.session.owner, offset);
    return { orders: rows.slice(0, 100).map(row => publicOrder(JSON.parse(row.payload))), nextOffset: rows.length > 100 ? offset + 100 : null };
  }
  app.get('/api/orders', (req, res) => res.json(listOrders(req, false)));
  app.get('/api/orders/:id', (req, res) => {
    const row = stmt('SELECT payload FROM orders WHERE id=? AND owner=?').get(req.params.id, req.session.owner);
    if (!row) fail(404, '订单不存在');
    res.json({ order: publicOrder(JSON.parse(row.payload)) });
  });
  app.get('/api/admin/orders', adminOnly, (req, res) => res.json(listOrders(req, true)));
  app.get('/api/files/:id/:kind', (req, res) => {
    if (!['pdf', 'original'].includes(req.params.kind)) fail(404, '文件不存在');
    const u = req.session.admin ? stmt('SELECT * FROM uploads WHERE id=?').get(req.params.id) : ownedUpload(req.params.id, req.session.owner);
    if (!u) fail(404, '文件不存在');
    if (u.deleted || u.expires <= Date.now()) fail(410, '文件已到期清理，订单记录仍保留');
    if (req.session.admin && !stmt('SELECT 1 FROM order_files WHERE upload_id=?').get(u.id)) fail(403, '该文件尚未关联订单');
    res.type(req.params.kind === 'pdf' ? 'application/pdf' : 'application/octet-stream');
    res.set('Content-Disposition', (req.params.kind === 'pdf' ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(req.params.kind === 'pdf' ? u.name + '.pdf' : u.name));
    res.sendFile(filePath(u.id, req.params.kind));
  });
  const ADMIN_ACTIONS = Object.keys(Life.FIELDS).filter(a => !Life.OWNER_ACTIONS.includes(a) && a !== 'verifyLegacyFunds');
  app.post('/api/orders/:id/actions', (req, res) => mutate(req, res, false));
  app.post('/api/admin/orders/:id/actions', adminOnly, (req, res) => mutate(req, res, true));
  function mutate(req, res, admin) {
    if (!(admin ? ADMIN_ACTIONS : Life.OWNER_ACTIONS).includes(req.body.action)) fail(403, '无权执行该操作');
    const result = transaction(() => {
      const row = stmt('SELECT * FROM orders WHERE id=?').get(req.params.id);
      if (!row || (!admin && row.owner !== req.session.owner)) fail(404, '订单不存在');
      Quote.configurePricing(settings().pricing);
      const changed = Life.apply(JSON.parse(row.payload), req.body.action, req.body.data || {}, admin ? 'web-owner' : req.session.owner, new Date());
      stmt('UPDATE orders SET payload=? WHERE id=?').run(JSON.stringify(changed.order), req.params.id);
      return publicOrder(changed.order);
    });
    res.json({ order: result });
  }
  app.get('/api/admin/settings', adminOnly, (_req, res) => res.json(settings()));
  app.post('/api/admin/settings', adminOnly, (req, res) => {
    const old = settings(), body = req.body;
    Quote.configurePricing(body.pricing);
    if (typeof body.open !== 'boolean' || typeof body.pickupLocation !== 'string' || body.pickupLocation.length > 100 || typeof body.contactText !== 'string' || body.contactText.length > 300) fail(400, '营业设置格式无效');
    const value = { open: body.open, autoPrint: !!old.autoPrint, pricing: Quote.getPricing(), pricingVersion: old.pricingVersion + 1, pickupLocation: body.pickupLocation.trim(), contactText: body.contactText.trim() };
    stmt('UPDATE settings SET payload=? WHERE id=1').run(JSON.stringify(value)); res.json(value);
  });
  app.get('/config.js', (_req, res) => {
    const s = settings(); res.type('js').send('window.MILO_CONFIG=Object.freeze(' + JSON.stringify({ apiBase: '/api', shopName: 'milo 打印', pickupLocation: s.pickupLocation, contactText: s.contactText, preview }) .replace(/</g, '\\u003c') + ');');
  });
  app.get('/admin', (_req, res) => res.sendFile(path.join(__dirname, 'public/admin.html')));
  app.get('/admin.js', (_req, res) => res.sendFile(path.join(__dirname, 'public/admin.js')));
  app.get('/admin.css', (_req, res) => res.sendFile(path.join(__dirname, 'public/admin.css')));
  const publicFiles = new Set(['index.html', 'styles.css', 'quote.js', 'core.js', 'local-retention.js', 'service.js', 'app.js', 'pdf-worker.js', 'vendor/pdf-lib.min.js', 'paper-mark.png', 'fonts/noto-serif-sc.woff2', 'fonts/lora.woff2', ...['home', 'home-active', 'orders', 'orders-active', 'user', 'file'].map(x => 'icons/' + x + '.png')]);
  app.use((req, res, next) => {
    const relative = req.path === '/' ? 'index.html' : req.path.slice(1);
    if (!['GET', 'HEAD'].includes(req.method) || !publicFiles.has(relative)) return next();
    res.sendFile(path.join(ROOT, 'customer-web', relative));
  });
  app.use((_req, res) => res.status(404).json({ message: '页面不存在' }));
  app.use((err, _req, res, _next) => {
    const status = err.status || (err instanceof multer.MulterError ? 413 : err.error ? 409 : /页|规格|份数|金额|称呼|手机|取件|配送|范围|价目|单价|字/.test(err.message) ? 400 : 500);
    if (!res.headersSent) res.status(status).json({ message: status === 500 ? '服务暂不可用，请查询原请求后重试' : err.message,
      ...(/^[A-Z_]+$/.test(err.error || '') ? { error: err.error } : {}), ...(status < 500 ? { retryable: false } : {}) });
  });
  let cleaning = false;
  async function cleanup() {
    if (cleaning) return;
    cleaning = true;
    try {
    for (const u of stmt('SELECT id FROM uploads WHERE deleted=0 AND expires<=?').all(Date.now())) {
      await Promise.all(['original', 'pdf'].map(kind => fsp.unlink(filePath(u.id, kind)).catch(e => { if (e.code !== 'ENOENT') throw e; })));
      stmt('UPDATE uploads SET deleted=1 WHERE id=?').run(u.id);
    }
    // A process crash between writing bytes and recording the upload must not
    // leave an untracked file forever. Never inspect or delete unrelated paths.
    for (const name of await fsp.readdir(path.join(dataDir, 'files'))) {
      const match = name.match(/^([a-f0-9-]{36})\.(original|pdf)$/);
      if (!match || stmt('SELECT 1 FROM uploads WHERE id=?').get(match[1])) continue;
      const filename = path.join(dataDir, 'files', name), stat = await fsp.stat(filename);
      if (Date.now() - stat.mtimeMs >= Core.FILE_RETENTION_MS) await fsp.unlink(filename);
    }
    const now = Date.now();
    stmt('DELETE FROM sessions WHERE expires<=?').run(now);
    stmt('DELETE FROM quotes WHERE expires<=?').run(now);
    stmt('DELETE FROM mini_sessions WHERE expires<=?').run(now);
    stmt('DELETE FROM mini_login_codes WHERE expires<=?').run(now);
    for (const [key, value] of limits) if (value.until < now) limits.delete(key);
    } finally { cleaning = false; }
  }
  const timer = setInterval(() => cleanup().catch(() => console.error('File cleanup requires attention')), 60000); timer.unref();
  app.locals.db = db; app.locals.cleanup = cleanup;
  app.locals.close = () => { clearInterval(timer); db.close(); };
  return app;
}
if (require.main === module) {
  const app = createApp();
  app.listen(Number(process.env.PORT || 8092), process.env.MILO_BIND || '127.0.0.1', () => console.log('milo backend ready'));
}
module.exports = { createApp, passwordHash };
