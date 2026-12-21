// Private service. Deploy behind HTTPS, with outbound network denied at infrastructure level.
const http = require('node:http');
const crypto = require('node:crypto');
const { convert, renderThumbnails, detectColorPages, EXTENSIONS, MAX_BYTES } = require('./convert.cjs');
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 8;
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_THUMB_CONCURRENCY = 2;
const MAX_COLOR_DETECT_CONCURRENCY = 2;

function createServer(token, converter = convert, thumbRenderer = renderThumbnails, colorDetector = detectColorPages) {
  if (typeof token !== 'string' || token.length < 32) throw Error('配置至少32字符的 OFFICE_CONVERTER_TOKEN');
  let busy = false;
  let thumbActive = 0;
  let colorActive = 0;
  // Short-lived, bounded, content-addressed PDF cache so freshly converted Office PDFs
  // and multi-batch thumbnail requests skip re-uploading the same PDF across the network.
  const pdfCache = new Map();
  let cacheBytes = 0;
  const purgeCache = () => {
    const now = Date.now();
    for (const [key, entry] of pdfCache) {
      if (entry.expiresAt <= now) {
        cacheBytes -= entry.buf.length;
        pdfCache.delete(key);
      }
    }
  };
  const cachePut = buf => {
    if (!Buffer.isBuffer(buf) || buf.length < 5 || buf.length > MAX_BYTES || !buf.subarray(0, 5).equals(Buffer.from('%PDF-'))) return '';
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    purgeCache();
    if (pdfCache.has(sha)) {
      const prev = pdfCache.get(sha);
      cacheBytes -= prev.buf.length;
      pdfCache.delete(sha);
    }
    while (pdfCache.size && (cacheBytes + buf.length > MAX_CACHE_BYTES || pdfCache.size >= MAX_CACHE_ENTRIES)) {
      const oldestKey = pdfCache.keys().next().value;
      const oldest = pdfCache.get(oldestKey);
      cacheBytes -= oldest.buf.length;
      pdfCache.delete(oldestKey);
    }
    if (buf.length <= MAX_CACHE_BYTES) {
      pdfCache.set(sha, { buf, expiresAt: Date.now() + CACHE_TTL_MS });
      cacheBytes += buf.length;
    }
    return sha;
  };
  const cacheGet = sha => {
    if (!/^[a-f0-9]{64}$/.test(sha || '')) return null;
    purgeCache();
    const entry = pdfCache.get(sha);
    if (!entry) return null;
    entry.expiresAt = Date.now() + CACHE_TTL_MS;
    pdfCache.delete(sha);
    pdfCache.set(sha, entry);
    return entry.buf;
  };
  return http.createServer(async (req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(body); };
    const a = Buffer.from(req.headers.authorization || ''), b = Buffer.from('Bearer ' + token);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return send(403, 'Forbidden');
    const isThumb = req.method === 'POST' && (req.url === '/thumbnails' || (req.url === '/convert' && req.headers['x-convert-mode'] === 'thumbnails'));
    if (isThumb) {
      if (thumbActive >= MAX_THUMB_CONCURRENCY) return send(429, 'Thumbnailer busy');
      if (Number(req.headers['content-length']) > MAX_BYTES) return send(413, 'File too large');
      thumbActive++;
      try {
        const chunks = []; let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_BYTES) { send(413, 'File too large'); return; }
          chunks.push(chunk);
        }
        let pdfBuf;
        if (!size) {
          const requestedSha = String(req.headers['x-pdf-sha256'] || '');
          if (!requestedSha) return send(400, 'Empty file');
          pdfBuf = cacheGet(requestedSha);
          if (!pdfBuf) return send(404, 'Cache miss');
        } else {
          pdfBuf = Buffer.concat(chunks);
          cachePut(pdfBuf);
        }
        const result = await thumbRenderer(pdfBuf, {
          startPage: req.headers['x-page-start'],
          endPage: req.headers['x-page-end'],
          width: req.headers['x-thumb-width'],
          quality: req.headers['x-thumb-quality']
        });
        const body = Buffer.from(JSON.stringify(result));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
        res.end(body);
      } catch (_) { if (!res.headersSent) send(422, 'Thumbnail rendering failed'); }
      finally { thumbActive--; }
      return;
    }
    const isColorDetect = req.method === 'POST' && (req.url === '/detect-color' || (req.url === '/convert' && req.headers['x-convert-mode'] === 'detect-color'));
    if (isColorDetect) {
      if (colorActive >= MAX_COLOR_DETECT_CONCURRENCY) return send(429, 'Color detector busy');
      if (Number(req.headers['content-length']) > MAX_BYTES) return send(413, 'File too large');
      colorActive++;
      try {
        const chunks = []; let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_BYTES) { send(413, 'File too large'); return; }
          chunks.push(chunk);
        }
        let pdfBuf;
        if (!size) {
          const requestedSha = String(req.headers['x-pdf-sha256'] || '');
          if (!requestedSha) return send(400, 'Empty file');
          pdfBuf = cacheGet(requestedSha);
          if (!pdfBuf) return send(404, 'Cache miss');
        } else {
          pdfBuf = Buffer.concat(chunks);
          cachePut(pdfBuf);
        }
        const result = await colorDetector(pdfBuf, {
          totalPages: req.headers['x-total-pages'],
          maxPages: req.headers['x-max-color-pages']
        });
        const body = Buffer.from(JSON.stringify(result));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
        res.end(body);
      } catch (_) { if (!res.headersSent) send(422, 'Color detection failed'); }
      finally { colorActive--; }
      return;
    }
    const ext = req.headers['x-file-extension'];
    if (req.method !== 'POST' || req.url !== '/convert' || !EXTENSIONS.has(ext)) return send(400, 'Unsupported request');
    if (busy) return send(429, 'Converter busy');
    if (Number(req.headers['content-length']) > MAX_BYTES) return send(413, 'File too large');
    busy = true;
    try {
      const chunks = []; let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BYTES) { send(413, 'File too large'); return; }
        chunks.push(chunk);
      }
      if (!size) return send(400, 'Empty file');
      const pdf = await converter(Buffer.concat(chunks), ext);
      const sha = cachePut(pdf);
      const headers = { 'Content-Type': 'application/pdf', 'Content-Length': pdf.length, 'Cache-Control': 'no-store' };
      if (sha) headers['X-Pdf-Sha256'] = sha;
      res.writeHead(200, headers); res.end(pdf);
    } catch (_) { if (!res.headersSent) send(422, 'Conversion failed'); }
    finally { busy = false; }
  });
}
if (require.main === module) {
  const server = createServer(process.env.OFFICE_CONVERTER_TOKEN);
  server.requestTimeout = 50000; server.headersTimeout = 10000;
  server.listen(Number(process.env.PORT || 8080), '0.0.0.0');
}
module.exports = { createServer };
