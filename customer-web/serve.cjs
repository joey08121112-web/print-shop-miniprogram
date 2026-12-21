// Serves this isolated customer preview only; no repository files, secrets or uploaded files.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const FILES = {
  'index.html': 'text/html; charset=utf-8', 'styles.css': 'text/css; charset=utf-8',
  'config.js': 'text/javascript; charset=utf-8', 'quote.js': 'text/javascript; charset=utf-8',
  'core.js': 'text/javascript; charset=utf-8', 'service.js': 'text/javascript; charset=utf-8',
  'local-retention.js': 'text/javascript; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8', 'pdf-worker.js': 'text/javascript; charset=utf-8',
  'admin-preview.html': 'text/html; charset=utf-8', 'admin-preview.js': 'text/javascript; charset=utf-8',
  'vendor/pdf-lib.min.js': 'text/javascript; charset=utf-8', 'paper-mark.png': 'image/png'
};
for (const font of ['noto-serif-sc', 'lora']) FILES[`fonts/${font}.woff2`] = 'font/woff2';
for (const icon of ['home', 'home-active', 'orders', 'orders-active', 'user', 'file']) FILES[`icons/${icon}.png`] = 'image/png';
function createServer() {
  return http.createServer((req, res) => {
    let file;
    try { file = decodeURIComponent(new URL(req.url, 'http://localhost').pathname).slice(1) || 'index.html'; }
    catch (_) { res.writeHead(400); return res.end('Bad request'); }
    if (!['GET', 'HEAD'].includes(req.method) || !FILES[file]) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': FILES[file], 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' blob: data:; connect-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
    });
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(path.join(__dirname, file));
    stream.on('error', () => res.destroy()); stream.pipe(res);
  });
}
if (require.main === module) {
  const port = Number(process.env.MILO_WEB_PORT || 8091);
  createServer().listen(port, '127.0.0.1', () => console.log(`milo 顾客网页：http://127.0.0.1:${port}/`));
}
module.exports = { createServer };
