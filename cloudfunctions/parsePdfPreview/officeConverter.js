const https = require('https');
const http = require('http');
const crypto = require('crypto');
const { MAX_BYTES } = require('./printPdf');
const EXTENSIONS = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx']);
const MAX_THUMB_JSON_BYTES = 8 * 1024 * 1024;
const MAX_COLOR_DETECT_JSON_BYTES = 256 * 1024;
const MAX_CI_XML_BYTES = 256 * 1024;
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 8 });
const ciQueueCache = new Map();

function camSafeUrlEncode(str) {
  return encodeURIComponent(String(str))
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A');
}

function sha1Hex(data) {
  return crypto.createHash('sha1').update(data).digest('hex');
}

function hmacSha1Hex(key, data) {
  return crypto.createHmac('sha1', key).update(data).digest('hex');
}

function buildCosAuthorization({ secretId, secretKey, method, pathname, query = {}, host, nowSec }) {
  const now = Number.isFinite(nowSec) ? Math.floor(nowSec) : Math.floor(Date.now() / 1000);
  const keyTime = `${now - 60};${now + 300}`;
  const signKey = hmacSha1Hex(secretKey, keyTime);

  const paramEntries = Object.entries(query)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => [camSafeUrlEncode(k).toLowerCase(), camSafeUrlEncode(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const urlParamList = paramEntries.map(([k]) => k).join(';');
  const httpParameters = paramEntries.map(([k, v]) => `${k}=${v}`).join('&');

  const encodedHost = camSafeUrlEncode(String(host || '').trim());
  const headerList = 'host';
  const httpHeaders = `host=${encodedHost}`;

  const httpString = `${String(method || 'get').toLowerCase()}\n${pathname}\n${httpParameters}\n${httpHeaders}\n`;
  const stringToSign = `sha1\n${keyTime}\n${sha1Hex(httpString)}\n`;
  const signature = hmacSha1Hex(signKey, stringToSign);

  return `q-sign-algorithm=sha1&q-ak=${secretId}&q-sign-time=${keyTime}&q-key-time=${keyTime}&q-header-list=${headerList}&q-url-param-list=${urlParamList}&q-signature=${signature}`;
}

function resolveTencentCiConfig() {
  const secretId = String(process.env.TENCENT_CI_SECRET_ID || '').trim();
  const secretKey = String(process.env.TENCENT_CI_SECRET_KEY || '').trim();
  const bucket = String(process.env.TENCENT_CI_BUCKET || '').trim();
  const region = String(process.env.TENCENT_CI_REGION || '').trim();
  if (!secretId || !secretKey || !bucket || !region) return null;
  if (!/^[a-z0-9-]+-\d+$/.test(bucket) || !/^[a-z0-9-]+$/.test(region)) return null;

  let cosEndpoint = { protocol: 'https:', hostname: `${bucket}.cos.${region}.myqcloud.com`, port: null };
  let ciEndpoint = { protocol: 'https:', hostname: `${bucket}.ci.${region}.myqcloud.com`, port: null };
  if (process.env.MILO_LOCAL_CONVERTER === '1' && process.env.TENCENT_CI_ENDPOINT) {
    try {
      const override = new URL(process.env.TENCENT_CI_ENDPOINT);
      if (['127.0.0.1', 'localhost'].includes(override.hostname) && ['http:', 'https:'].includes(override.protocol)) {
        const ep = { protocol: override.protocol, hostname: override.hostname, port: override.port ? Number(override.port) : null };
        cosEndpoint = ep;
        ciEndpoint = ep;
      }
    } catch (_) { return null; }
  }
  return { secretId, secretKey, bucket, region, cosEndpoint, ciEndpoint };
}

function isTencentCiEnabled() {
  return !!resolveTencentCiConfig();
}

function cosRequest({ endpoint, secretId, secretKey, method, pathname, query = {}, body = null, contentType = '', timeoutMs = 10000, maxResponseBytes = MAX_BYTES }) {
  const isHttps = endpoint.protocol === 'https:';
  const hostHeader = endpoint.port ? `${endpoint.hostname}:${endpoint.port}` : endpoint.hostname;
  const queryString = Object.entries(query)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${camSafeUrlEncode(k)}=${camSafeUrlEncode(v)}`)
    .join('&');
  const fullPath = queryString ? `${pathname}?${queryString}` : pathname;
  const auth = buildCosAuthorization({ secretId, secretKey, method, pathname, query, host: hostHeader });
  const headers = { Host: hostHeader, Authorization: auth };
  if (contentType) headers['Content-Type'] = contentType;
  if (body !== null && body !== undefined) headers['Content-Length'] = Buffer.byteLength(body);

  return new Promise((resolve, reject) => {
    const req = (isHttps ? https : http).request({
      protocol: endpoint.protocol,
      hostname: endpoint.hostname,
      port: endpoint.port || undefined,
      method,
      path: fullPath,
      agent: isHttps ? httpsAgent : undefined,
      headers
    }, res => {
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > maxResponseBytes) req.destroy(Error('CI_RESPONSE_TOO_LARGE'));
        else chunks.push(chunk);
      });
      res.once('error', () => reject(Error('CI_READ_ERROR')));
      res.once('end', () => resolve({
        statusCode: res.statusCode || 0,
        headers: res.headers || {},
        body: Buffer.concat(chunks)
      }));
    });
    const timer = setTimeout(() => req.destroy(Error('CI_TIMEOUT')), Math.max(500, timeoutMs));
    req.once('error', err => reject(err && err.message ? err : Error('CI_NETWORK_ERROR')));
    req.once('close', () => clearTimeout(timer));
    if (body !== null && body !== undefined) req.end(body);
    else req.end();
  });
}

function isValidPdfBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 5 && buf.length <= MAX_BYTES && buf.subarray(0, 5).equals(Buffer.from('%PDF-'));
}

function xmlTag(xml, tag) {
  const m = String(xml || '').match(new RegExp('<' + tag + '>([^<]*)</' + tag + '>'));
  return m ? m[1].trim() : '';
}

function parseActiveQueueId(xml) {
  const blocks = String(xml || '').match(/<QueueList>[\s\S]*?<\/QueueList>/g) || [];
  let fallback = '';
  for (const block of blocks) {
    const id = xmlTag(block, 'QueueId');
    if (!id) continue;
    if (!fallback) fallback = id;
    if (/^Active$/i.test(xmlTag(block, 'State'))) return id;
  }
  return fallback || xmlTag(xml, 'QueueId');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function getCiDocQueueId(cfg, timeoutMs) {
  const cacheKey = `${cfg.bucket}:${cfg.region}:${cfg.ciEndpoint.hostname}:${cfg.ciEndpoint.port || ''}`;
  const cached = ciQueueCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.queueId;
  const res = await cosRequest({
    endpoint: cfg.ciEndpoint,
    secretId: cfg.secretId,
    secretKey: cfg.secretKey,
    method: 'GET',
    pathname: '/docqueue',
    timeoutMs,
    maxResponseBytes: MAX_CI_XML_BYTES
  });
  if (res.statusCode !== 200) throw Error(`CI_QUEUE_HTTP_${res.statusCode}`);
  const queueId = parseActiveQueueId(res.body.toString('utf8'));
  if (!queueId || !/^[a-zA-Z0-9_-]+$/.test(queueId)) throw Error('CI_QUEUE_MISSING');
  ciQueueCache.set(cacheKey, { queueId, expiresAt: Date.now() + 30 * 60 * 1000 });
  return queueId;
}

async function convertViaTencentCi(content, extension, timeoutMs, cfg) {
  const deadline = Date.now() + Math.max(5000, timeoutMs);
  const left = () => deadline - Date.now();
  const jobTag = crypto.randomBytes(12).toString('hex');
  const srcKey = `tmp/${jobTag}.${extension}`;
  const outKey = `tmp/${jobTag}.pdf`;
  let createdOut = false;

  try {
    // 1. Upload source document to dedicated private temp bucket (no user filename)
    const putRes = await cosRequest({
      endpoint: cfg.cosEndpoint,
      secretId: cfg.secretId,
      secretKey: cfg.secretKey,
      method: 'PUT',
      pathname: '/' + srcKey,
      body: content,
      contentType: 'application/octet-stream',
      timeoutMs: Math.min(10000, Math.max(2000, left())),
      maxResponseBytes: MAX_CI_XML_BYTES
    });
    if (putRes.statusCode !== 200) throw Error(`CI_PUT_HTTP_${putRes.statusCode}`);

    // 2A. Fast path: synchronous real-time doc-preview -> PDF
    const syncBudget = Math.min(16000, Math.max(4000, Math.floor(left() * 0.55)));
    try {
      const syncRes = await cosRequest({
        endpoint: cfg.cosEndpoint,
        secretId: cfg.secretId,
        secretKey: cfg.secretKey,
        method: 'GET',
        pathname: '/' + srcKey,
        query: { 'ci-process': 'doc-preview', dstType: 'pdf', srcType: extension },
        timeoutMs: syncBudget,
        maxResponseBytes: MAX_BYTES
      });
      if (syncRes.statusCode === 200 && isValidPdfBuffer(syncRes.body)) {
        return syncRes.body;
      }
      if (syncRes.statusCode === 403 || syncRes.statusCode === 401) {
        throw Error(`CI_AUTH_HTTP_${syncRes.statusCode}`);
      }
    } catch (syncErr) {
      if (syncErr && /^CI_AUTH_HTTP_/.test(syncErr.message || '')) throw syncErr;
      // Timeout or non-200 on large/complex file: fall through to async DocProcess job
    }

    // 2B. Large/complex file path: asynchronous DocProcess job -> download PDF
    if (left() < 5000) throw Error('CI_TIMEOUT');
    const queueId = await getCiDocQueueId(cfg, Math.min(4000, left()));
    const jobXml = [
      '<Request>',
      '<Tag>DocProcess</Tag>',
      `<Input><Object>${srcKey}</Object></Input>`,
      '<Operation>',
      `<DocProcess><SrcType>${extension}</SrcType><TgtType>pdf</TgtType></DocProcess>`,
      `<Output><Region>${cfg.region}</Region><Bucket>${cfg.bucket}</Bucket><Object>${outKey}</Object></Output>`,
      '</Operation>',
      `<QueueId>${queueId}</QueueId>`,
      '</Request>'
    ].join('');
    const submitRes = await cosRequest({
      endpoint: cfg.ciEndpoint,
      secretId: cfg.secretId,
      secretKey: cfg.secretKey,
      method: 'POST',
      pathname: '/doc_jobs',
      body: jobXml,
      contentType: 'application/xml',
      timeoutMs: Math.min(6000, left()),
      maxResponseBytes: MAX_CI_XML_BYTES
    });
    if (submitRes.statusCode !== 200) throw Error(`CI_JOB_SUBMIT_HTTP_${submitRes.statusCode}`);
    const jobId = xmlTag(submitRes.body.toString('utf8'), 'JobId');
    if (!jobId || !/^[a-zA-Z0-9_-]+$/.test(jobId)) throw Error('CI_JOB_ID_MISSING');
    createdOut = true;

    let attempt = 0;
    while (left() > 2500) {
      await sleep(attempt < 3 ? 650 : 1100);
      attempt++;
      if (left() <= 1500) break;
      const pollRes = await cosRequest({
        endpoint: cfg.ciEndpoint,
        secretId: cfg.secretId,
        secretKey: cfg.secretKey,
        method: 'GET',
        pathname: '/doc_jobs/' + jobId,
        timeoutMs: Math.min(4000, left()),
        maxResponseBytes: MAX_CI_XML_BYTES
      });
      if (pollRes.statusCode !== 200) continue;
      const pollXml = pollRes.body.toString('utf8');
      const state = xmlTag(pollXml, 'State');
      if (state === 'Success') {
        const dlRes = await cosRequest({
          endpoint: cfg.cosEndpoint,
          secretId: cfg.secretId,
          secretKey: cfg.secretKey,
          method: 'GET',
          pathname: '/' + outKey,
          timeoutMs: Math.min(10000, Math.max(2000, left())),
          maxResponseBytes: MAX_BYTES
        });
        if (dlRes.statusCode !== 200 || !isValidPdfBuffer(dlRes.body)) throw Error(`CI_DOWNLOAD_INVALID_${dlRes.statusCode}`);
        return dlRes.body;
      }
      if (state === 'Failed' || state === 'Pause') {
        const errCode = xmlTag(pollXml, 'Code') || state;
        throw Error(`CI_JOB_FAILED_${errCode}`);
      }
    }
    throw Error('CI_JOB_TIMEOUT');
  } finally {
    // Best-effort immediate cleanup; bucket 1-day lifecycle rule acts as safety net.
    const keysToDelete = createdOut ? [srcKey, outKey] : [srcKey];
    await Promise.all(keysToDelete.map(k => cosRequest({
      endpoint: cfg.cosEndpoint,
      secretId: cfg.secretId,
      secretKey: cfg.secretKey,
      method: 'DELETE',
      pathname: '/' + k,
      timeoutMs: 2500,
      maxResponseBytes: 4096
    }).catch(() => null)));
  }
}

function resolveEndpoint() {
  const raw = process.env.OFFICE_CONVERTER_URL, token = process.env.OFFICE_CONVERTER_TOKEN;
  if (!raw || !token || token.length < 32) throw Error('文档转换服务尚未配置，请稍后重试或联系店家');
  let url;
  try {
    url = new URL(raw);
    const localTest = process.env.MILO_LOCAL_CONVERTER === '1' && ['127.0.0.1', 'localhost'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(localTest && url.protocol === 'http:') || url.username || url.password || url.search || url.hash) throw Error();
  } catch (_) { throw Error('文档转换服务配置无效，请联系店家'); }
  return { url, token };
}

function tryResolveEndpoint() {
  try { return resolveEndpoint(); } catch (_) { return null; }
}

function convertViaSelfHosted(content, extension, timeoutMs) {
  let endpoint;
  try { endpoint = resolveEndpoint(); } catch (err) { return Promise.reject(err); }
  const { url, token } = endpoint;
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const request = (isHttps ? https : http).request(url, {
      method: 'POST', agent: isHttps ? httpsAgent : undefined,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream',
        'Content-Length': content.length, 'X-File-Extension': extension }
    }, res => {
      if (res.statusCode !== 200 || !/^application\/pdf\b/.test(res.headers['content-type'] || '')) {
        res.resume(); reject(Error(res.statusCode === 429 ? '文档转换繁忙，请稍后重试' : '文档转换失败，请稍后重试')); return;
      }
      const chunks = []; let size = 0;
      res.on('data', chunk => { size += chunk.length; if (size > MAX_BYTES) res.destroy(Error('转换后的 PDF 超过 20MB')); else chunks.push(chunk); });
      res.once('error', () => reject(Error('文档转换结果读取失败，请重试')));
      res.once('end', () => resolve(Buffer.concat(chunks)));
    });
    const timer = setTimeout(() => request.destroy(Error('文档转换超时，请稍后重试')), Math.max(1, timeoutMs));
    request.once('error', () => reject(Error('文档转换失败或超时，请稍后重试')));
    request.once('close', () => clearTimeout(timer));
    request.end(content);
  });
}

async function convert(content, name, timeoutMs) {
  const extension = String(name).split('.').pop().toLowerCase();
  if (!EXTENSIONS.has(extension)) throw Error('不支持此文件格式');

  const ciCfg = resolveTencentCiConfig();
  if (ciCfg) {
    const start = Date.now();
    const fallbackAvailable = !!tryResolveEndpoint();
    const ciBudget = fallbackAvailable
      ? Math.min(timeoutMs, Math.max(12000, timeoutMs - 14000))
      : timeoutMs;
    try {
      return await convertViaTencentCi(content, extension, ciBudget, ciCfg);
    } catch (err) {
      const code = (err && err.message) || 'CI_UNKNOWN';
      console.warn('[officeConverter] Tencent CI failed, fallback=' + fallbackAvailable + ', reason=' + code);
      const remaining = timeoutMs - (Date.now() - start);
      if (fallbackAvailable && remaining >= 6000) {
        return await convertViaSelfHosted(content, extension, remaining);
      }
      throw Error(code === 'CI_RESPONSE_TOO_LARGE' ? '转换后的 PDF 超过 20MB' : '文档转换失败或超时，请稍后重试');
    }
  }
  return convertViaSelfHosted(content, extension, timeoutMs);
}

function requestThumbnails(body, extraHeaders, timeoutMs, allowMiss) {
  let endpoint;
  try { endpoint = resolveEndpoint(); } catch (err) { return Promise.reject(err); }
  const { url, token } = endpoint;
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const request = (isHttps ? https : http).request(url, {
      method: 'POST',
      agent: isHttps ? httpsAgent : undefined,
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/pdf',
        'Content-Length': body.length,
        'X-Convert-Mode': 'thumbnails',
        ...extraHeaders
      }
    }, res => {
      if (allowMiss && (res.statusCode === 404 || res.statusCode === 400)) {
        res.resume();
        resolve(null);
        return;
      }
      if (res.statusCode !== 200 || !/^application\/json\b/.test(res.headers['content-type'] || '')) {
        res.resume();
        reject(Error(res.statusCode === 429 ? '缩略图服务繁忙，请稍后重试' : '缩略图服务暂不可用，可先直接全屏查看 PDF'));
        return;
      }
      const chunks = []; let size = 0;
      res.on('data', chunk => { size += chunk.length; if (size > MAX_THUMB_JSON_BYTES) res.destroy(Error('缩略图结果过大')); else chunks.push(chunk); });
      res.once('error', () => reject(Error('缩略图读取失败，请重试')));
      res.once('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!parsed || !Array.isArray(parsed.pages)) throw Error();
          resolve(parsed);
        } catch (_) { reject(Error('缩略图响应无效')); }
      });
    });
    const timer = setTimeout(() => request.destroy(Error('缩略图生成超时，可先直接全屏查看 PDF')), Math.max(1, timeoutMs));
    request.once('error', () => reject(Error('缩略图服务暂不可用，可先直接全屏查看 PDF')));
    request.once('close', () => clearTimeout(timer));
    request.end(body);
  });
}

function renderThumbnailsBySha256(sha256, { startPage = 1, endPage = 12, width = 260, timeoutMs = 12000 } = {}) {
  if (!/^[a-f0-9]{64}$/.test(sha256 || '')) return Promise.resolve(null);
  return requestThumbnails(Buffer.alloc(0), {
    'X-Pdf-Sha256': sha256,
    'X-Page-Start': String(startPage),
    'X-Page-End': String(endPage),
    'X-Thumb-Width': String(width)
  }, timeoutMs, true);
}

function renderThumbnails(pdfContent, { startPage = 1, endPage = 12, width = 260, timeoutMs = 30000 } = {}) {
  if (!Buffer.isBuffer(pdfContent) || !pdfContent.length || pdfContent.length > MAX_BYTES) return Promise.reject(Error('PDF 文件无效或超过 20MB'));
  return requestThumbnails(pdfContent, {
    'X-Page-Start': String(startPage),
    'X-Page-End': String(endPage),
    'X-Thumb-Width': String(width)
  }, timeoutMs, false);
}

function requestColorDetect(body, extraHeaders, timeoutMs, allowMiss) {
  let endpoint;
  try { endpoint = resolveEndpoint(); } catch (err) { return Promise.reject(err); }
  const { url, token } = endpoint;
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const request = (isHttps ? https : http).request(url, {
      method: 'POST',
      agent: isHttps ? httpsAgent : undefined,
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/pdf',
        'Content-Length': body.length,
        'X-Convert-Mode': 'detect-color',
        ...extraHeaders
      }
    }, res => {
      if (allowMiss && (res.statusCode === 404 || res.statusCode === 400)) {
        res.resume();
        resolve(null);
        return;
      }
      if (res.statusCode !== 200 || !/^application\/json\b/.test(res.headers['content-type'] || '')) {
        res.resume();
        reject(Error(res.statusCode === 429 ? '彩页检测繁忙，请稍后重试' : '彩页检测暂不可用'));
        return;
      }
      const chunks = []; let size = 0;
      res.on('data', chunk => { size += chunk.length; if (size > MAX_COLOR_DETECT_JSON_BYTES) res.destroy(Error('彩页检测结果过大')); else chunks.push(chunk); });
      res.once('error', () => reject(Error('彩页检测读取失败')));
      res.once('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!parsed || !Array.isArray(parsed.colorPages)) throw Error();
          resolve(parsed);
        } catch (_) { reject(Error('彩页检测响应无效')); }
      });
    });
    const timer = setTimeout(() => request.destroy(Error('彩页检测超时')), Math.max(1, timeoutMs));
    request.once('error', () => reject(Error('彩页检测暂不可用')));
    request.once('close', () => clearTimeout(timer));
    request.end(body);
  });
}

function detectColorPagesBySha256(sha256, { totalPages = 0, maxPages = 50, timeoutMs = 5500 } = {}) {
  if (!/^[a-f0-9]{64}$/.test(sha256 || '')) return Promise.resolve(null);
  return requestColorDetect(Buffer.alloc(0), {
    'X-Pdf-Sha256': sha256,
    'X-Total-Pages': String(totalPages || 0),
    'X-Max-Color-Pages': String(maxPages)
  }, timeoutMs, true);
}

function detectColorPages(pdfContent, { totalPages = 0, maxPages = 50, timeoutMs = 7000 } = {}) {
  if (!Buffer.isBuffer(pdfContent) || !pdfContent.length || pdfContent.length > MAX_BYTES) return Promise.reject(Error('PDF 文件无效或超过 20MB'));
  return requestColorDetect(pdfContent, {
    'X-Total-Pages': String(totalPages || 0),
    'X-Max-Color-Pages': String(maxPages)
  }, timeoutMs, false);
}

module.exports = {
  convert,
  renderThumbnails,
  renderThumbnailsBySha256,
  detectColorPages,
  detectColorPagesBySha256,
  isTencentCiEnabled,
  buildCosAuthorization,
  EXTENSIONS
};
