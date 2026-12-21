(function () {
  const config = window.MILO_CONFIG;
  const live = !!config.apiBase;
  let configError = '';
  if (live) {
    try {
      const url = new URL(config.apiBase, location.origin);
      if (url.origin !== location.origin || !['https:', 'http:'].includes(url.protocol)) configError = 'API 须由同源路径提供，请在服务器配置 /api 反向代理';
    } catch (_) { configError = 'API 地址配置无效，请检查 config.js 的 apiBase（须为同源路径，如 /api）'; }
  }
  let database;
  let session;
  async function liveSession() {
    if (!session) session = fetch(config.apiBase.replace(/\/$/, '') + '/session', { credentials: 'same-origin' })
      .then(async response => { if (!response.ok) throw Error('会话初始化失败，请刷新'); return response.json(); })
      .catch(error => { session = null; throw error; });
    return session;
  }
  function openDatabase() {
    if (!database) database = new Promise((resolve, reject) => {
      const request = indexedDB.open('milo-web-preview-v1', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore('orders', { keyPath: 'id' }).createIndex('requestId', 'requestId', { unique: true });
        db.createObjectStore('files', { keyPath: 'id' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => { database = null; reject(Error('浏览器本地存储不可用，请允许本站存储后重试')); };
    });
    return database;
  }
  async function read(store, key) {
    if (store === 'files') await cleanupLocal();
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const request = db.transaction(store).objectStore(store).get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(Error('读取本地记录失败'));
    });
  }
  async function list() {
    await cleanupLocal();
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const request = db.transaction('orders').objectStore('orders').getAll();
      request.onsuccess = () => resolve(request.result.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
      request.onerror = () => reject(Error('读取本地订单失败'));
    });
  }
  async function cleanupLocal() { return MiloLocalRetention.cleanup(await openDatabase()); }
  async function clearLocal() {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['orders', 'files'], 'readwrite');
      tx.objectStore('orders').clear(); tx.objectStore('files').clear();
      tx.oncomplete = resolve; tx.onabort = () => reject(Error('清除失败，请重试'));
    });
  }
  async function request(path, options = {}, onProgress) {
    const security = await liveSession();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 90000);
    try {
      const url = config.apiBase.replace(/\/$/, '') + path;
      const settings = {
        ...options, credentials: 'same-origin', signal: controller.signal,
        headers: { ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
          ...(options.method && options.method !== 'GET' ? { 'X-CSRF-Token': security.csrfToken } : {}), ...options.headers }
      };
      const response = onProgress ? await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        const abort = () => xhr.abort();
        const finish = () => controller.signal.removeEventListener('abort', abort);
        xhr.open(settings.method, url);
        for (const [key, value] of Object.entries(settings.headers)) xhr.setRequestHeader(key, value);
        xhr.upload.onprogress = event => onProgress({ stage: 'uploading', percent: event.lengthComputable ? Math.floor(event.loaded / event.total * 100) : null });
        xhr.upload.onload = () => onProgress({ stage: 'processing' });
        xhr.onload = () => { finish(); resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, json: async () => JSON.parse(xhr.responseText) }); };
        xhr.onerror = () => { finish(); reject(Error('网络连接中断，请检查网络后重试')); };
        xhr.onabort = () => { finish(); reject(Error('文件上传或处理超时，请检查网络后重试')); };
        controller.signal.addEventListener('abort', abort, { once: true });
        onProgress({ stage: 'uploading', percent: 0 });
        xhr.send(settings.body);
      }) : await fetch(url, settings);
      const data = await response.json();
      if (!response.ok) throw Object.assign(Error(data.message || '服务暂时不可用，请稍后重试'), { rejected: response.status >= 400 && response.status < 500 });
      return data;
    } finally { clearTimeout(timeout); }
  }
  async function prepareLocal(file, onProgress) {
    onProgress({ stage: 'reading' });
    const uploadedAt = new Date().toISOString();
    const extension = MiloWeb.extension(file.name);
    if (!['pdf', 'jpg', 'jpeg', 'png'].includes(extension)) {
      throw Error('Word、Excel、PPT 转换将在服务器接入后启用。本地体验请先使用 PDF 或图片');
    }
    return new Promise((resolve, reject) => {
      const worker = new Worker('pdf-worker.js');
      const timer = setTimeout(() => { worker.terminate(); reject(Error('文件读取超时，请压缩或重新导出后重试')); }, 15000);
      const finish = () => { clearTimeout(timer); worker.terminate(); };
      worker.onmessage = ({ data }) => {
        finish();
        if (data.error) return reject(Error(data.error));
        resolve({ pages: data.pages, uploadedAt, fileExpiresAt: MiloWeb.fileExpiresAt(uploadedAt),
          printBlob: new Blob([data.bytes], { type: 'application/pdf' }) });
      };
      worker.onerror = () => { finish(); reject(Error('文件处理未能启动，请刷新页面后重试')); };
      file.arrayBuffer().then(bytes => { onProgress({ stage: 'processing' }); worker.postMessage({ bytes, extension }, [bytes]); }).catch(error => { finish(); reject(error); });
    });
  }
  async function prepare(file, onProgress = () => {}) {
    if (!live) return prepareLocal(file, onProgress);
    onProgress({ stage: 'connecting' });
    const form = new FormData(); form.append('file', file);
    const upload = await request('/uploads', { method: 'POST', body: form }, onProgress);
    if (upload.state !== 'ready' || !upload.uploadId || !Number.isSafeInteger(upload.pages) || upload.pages < 1 || upload.pages > 10000) throw Error('文件尚未处理完成，请稍后重试');
    if (!MiloWeb.fileExpiresAt(upload.uploadedAt) || MiloWeb.fileExpired(upload)) throw Error('文件上传时间无效或文件已过期，请重新上传');
    const preview = new URL(upload.previewUrl, location.origin);
    if (preview.origin !== location.origin) throw Error('文件预览地址无效，请联系店家');
    return { pages: upload.pages, uploadId: upload.uploadId, previewUrl: preview.href,
      uploadedAt: upload.uploadedAt, fileExpiresAt: MiloWeb.fileExpiresAt(upload.uploadedAt) };
  }
  async function quote(body) {
    if (live) {
      const value = await request('/quotes', { method: 'POST', body: JSON.stringify(body) });
      if (value.pricing) PrintQuote.configurePricing(value.pricing);
      if (!value.quoteId || !Number.isSafeInteger(value.totalPriceCents) || value.totalPriceCents < 0 || value.totalPriceCents > PrintQuote.MAX_MONEY_CENTS || !Number.isSafeInteger(value.subtotalCents) || value.subtotalCents < 0 || !Number.isSafeInteger(value.deliveryFeeCents) || value.deliveryFeeCents < 0 || value.totalPriceCents !== value.subtotalCents + value.deliveryFeeCents || !(Date.parse(value.expiresAt) > Date.now())) throw Error('报价结果无效，请重新核对');
      return value;
    }
    const summary = MiloWeb.summarize(body.files.map(f => ({ ...f, status: 'ready' })), body.pickupMode);
    if (!summary.ready) throw Error(summary.error);
    return { ...summary, quoteId: 'local-' + crypto.randomUUID(), expiresAt: new Date(Date.now() + 10 * 60000).toISOString() };
  }
  async function findRequest(requestId) {
    if (live) return request('/orders/by-request/' + encodeURIComponent(requestId));
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const lookup = db.transaction('orders').objectStore('orders').index('requestId').get(requestId);
      lookup.onsuccess = () => resolve(lookup.result ? { state: 'succeeded', order: lookup.result } : { state: 'not_found' });
      lookup.onerror = () => reject(Error('查询失败，请保留下单请求再试'));
    });
  }
  async function create(body, files) {
    if (live) return request('/orders', { method: 'POST', body: JSON.stringify(body) });
    const summary = MiloWeb.summarize(files, body.pickupMode);
    if (!summary.ready) throw Error(summary.error);
    if (files.some(file => !MiloWeb.fileExpiresAt(file.uploadedAt))) throw Error('文件上传时间缺失，请重新选择文件');
    const details = MiloWeb.validateDetails(body);
    const db = await openDatabase();
    const order = { id: 'LOCAL-' + body.requestId, requestId: body.requestId, ...details,
      files: files.map(MiloWeb.fileSpec), ...summary, details: undefined,
      createdAt: new Date().toISOString(), status: 'pending', paymentStatus: 'unpaid', local: true };
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['orders', 'files'], 'readwrite');
      const orders = tx.objectStore('orders');
      let result = order;
      const previous = orders.index('requestId').get(body.requestId);
      previous.onsuccess = () => {
        if (previous.result) { result = previous.result; return; }
        orders.add(order);
        for (const file of files) tx.objectStore('files').put({ id: order.id + '/' + file.id, blob: file.printBlob, name: file.name,
          uploadedAt: file.uploadedAt, fileExpiresAt: MiloWeb.fileExpiresAt(file.uploadedAt) });
      };
      tx.oncomplete = () => resolve({ state: 'succeeded', order: result });
      tx.onabort = () => reject(Error('本地订单保存失败，请查询原请求后重试。可能是浏览器存储空间不足'));
    });
  }
  window.MiloService = { live, configError, prepare, quote, create, findRequest,
    shop: async () => { const shop = await request('/shop'); if (shop.pricing) PrintQuote.configurePricing(shop.pricing); return shop; },
    orders: () => request('/orders'),
    action: (orderId, body) => request('/orders/' + encodeURIComponent(orderId) + '/actions', { method: 'POST', body: JSON.stringify(body) }),
    local: { list, read, cleanup: cleanupLocal, clear: clearLocal } };
})();
