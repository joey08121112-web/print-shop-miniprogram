#!/usr/bin/env node
// ============================================================================
// 可信文件归属回归测试（P0-A：权限与可信文件归属 · 返修版）
//
// 覆盖验收矩阵与返修报告 A1–A5：
//   [1] createOrder：任何配置下裸 fileID（含他人已知 ID）均拒绝（A1）；
//       新流程订单引用服务端快照（order/ 目录），confirm 后对象被删 / 快照复制失败 /
//       多文件部分失败 / 处理超预算均整单拒绝、不留半成功订单（A3）；建单前失败回滚；建单提交结果未知时保留快照与占用，延后核验。
//   [2] parsePdfPreview：裸 fileID 通道整体移除（A1）；只认本人已确认 uploadId。
//   [3] fileLedger：签发路径含不可猜 token；confirm 校验路径/存在/归属/同桶（跨桶拒绝）；
//       confirm 全程 CAS——行被清理抢占成 deleting 时确认失败、不改状态、不假成功（A5）。
//   [4] cleanupStorage：只扫描新 fileUploads；旧 pendingFiles 不读不写，异常新行隔离（A2）；
//       可信行核对「fileID 路径 == 签发 cloudPath」且同桶，不符隔离；
//       未确认行保留 cloudPath 和身份，隔离待核验；不猜桶、不把网络错误当不存在（A4）；
//       bound 行补删 pending 原件；删除失败/返回缺条目按失败保留重试。
//   [5] updateOrder.getOrderFileUrl：非 admin 拒绝；文件不属于订单拒绝；admin 放行。
//
// 桩说明与局限（重要）：
//   - wx-server-sdk / pdf-lib 以内存桩注入（Module._load 拦截），执行的是真实 handler 分支。
//   - 数据库桩为**顺序执行**模拟：where().update() 按“当前存储快照 + 过滤条件”原子匹配
//     （模型假定真实单文档条件更新具备 CAS 语义）。第 6 组在真实 await 边界用闸门交错执行；
//     真实云端多实例并发、存储权限隔离需测试环境 A/B 实测（见《云端安全规则与部署清单.md》）。
//     本桩顺序通过**不等于**生产并发安全已验证。
//
// 运行：node test/fileOwnership.test.js
// ============================================================================
const path = require('path');
const assert = require('assert');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
let failures = 0;
function fail(msg) { failures++; console.error('  ❌ ' + msg); }
function pass(msg) { console.log('  ✅ ' + msg); }

// ----------------------------------------------------------------------------
// 桩：内存云环境
// ----------------------------------------------------------------------------
const ENV_ID = 'cloud1-xxxxxx';

function freshState() {
  return {
    // 桶段须以「环境ID.」开头，供 sameEnv 校验（模拟真实 fileID 形如 cloud://{envId}.xxx/path）
    envBucket: ENV_ID + '.stub-app',
    wxContext: { OPENID: 'userA', ENV: ENV_ID },
    collections: { users: [], orders: [], settings: [], fileUploads: [], pendingFiles: [], orderRequests: [] },
    files: new Map(),        // fileID -> { content }
    failDelete: new Set(),   // 模拟「删除失败」的 fileID
    noDeleteResult: new Set(), // 模拟 deleteFile 返回缺失条目的 fileID
    failDownload: new Set(), // 模拟下载失败的 fileID
    failUploadIf: null,      // predicate(cloudPath) → 上传抛错
    failOrderAdd: false,     // 模拟 orders.add 抛错（绑定回滚场景）
    pdfPages: 3,
    idSeq: { orders: 0, fileUploads: 0 },
  };
}
let CURRENT = freshState();
let transactionTail = Promise.resolve(), requestSeq = 0;

function newId(coll) {
  CURRENT.idSeq[coll] = (CURRENT.idSeq[coll] || 0) + 1;
  return coll + '-' + CURRENT.idSeq[coll];
}

function clone(o) {
  if (o instanceof Date) return new Date(o.getTime());
  if (Array.isArray(o)) return o.map(clone);
  if (o && typeof o === 'object') { const r = {}; for (const k in o) r[k] = clone(o[k]); return r; }
  return o;
}

// where 过滤器：等值 / lt / gte / in / neq（缺失字段按 Mongo 语义匹配 neq）/ exists / 点路径（数组任一匹配）
function matchField(node, segs, idx, v) {
  if (idx >= segs.length) return node === v;
  const cur = node == null ? undefined : node[segs[idx]];
  if (Array.isArray(cur)) return cur.some(el => matchField(el, segs, idx + 1, v));
  return matchField(cur, segs, idx + 1, v);
}
function matchDoc(doc, q) {
  return Object.keys(q).every(k => {
    const v = q[k];
    if (k.includes('.')) return matchField(doc, k.split('.'), 0, v);
    const actual = doc[k];
    if (v instanceof Date) return actual instanceof Date && actual.getTime() === v.getTime();
    if (v && typeof v === 'object' && v.__cmd === 'lt') return actual !== undefined && actual < v.val;
    if (v && typeof v === 'object' && v.__cmd === 'gte') return actual !== undefined && actual >= v.val;
    if (v && typeof v === 'object' && v.__cmd === 'in') return v.val.includes(actual);
    if (v && typeof v === 'object' && v.__cmd === 'neq') return actual !== v.val;
    if (v && typeof v === 'object' && v.__cmd === 'exists') return (actual !== undefined) === v.val;
    return actual === v;
  });
}

function makeDb() {
  const cmd = {
    lt: v => ({ __cmd: 'lt', val: v }),
    gte: v => ({ __cmd: 'gte', val: v }),
    in: a => ({ __cmd: 'in', val: a }),
    neq: v => ({ __cmd: 'neq', val: v }),
    exists: f => ({ __cmd: 'exists', val: f })
  };
  const serverDate = () => new Date(Date.now());
  const collOf = name => CURRENT.collections[name];
  return {
    command: cmd,
    serverDate,
    runTransaction: callback => {
      const work = transactionTail.then(async () => {
        const before = clone(CURRENT.collections); let result;
        try { result = await callback(makeDb()); } catch (e) { CURRENT.collections = before; throw e; }
        if (CURRENT.loseOrderAddResponse && CURRENT.collections.orders.length > before.orders.length) throw new Error('mock committed transaction response lost');
        return result;
      }); transactionTail = work.catch(() => {}); return work;
    },
    collection(name) {
      return {
        where(q) {
          const api = {
            async get() {
              const result = { data: collOf(name).filter(d => matchDoc(d, q)).map(clone) };
              if (CURRENT.afterQueryGet) await CURRENT.afterQueryGet(name, q, result);
              return result;
            },
            async count() {
              if (CURRENT.beforeQueryCount) await CURRENT.beforeQueryCount(name, q);
              return { total: collOf(name).filter(d => matchDoc(d, q)).length };
            },
            // 单文档条件更新（CAS 语义）：按调用时刻的存储快照匹配并写入
            async remove() {
              const rows = collOf(name), retained = rows.filter(d => !matchDoc(d, q));
              const removed = rows.length - retained.length;
              CURRENT.collections[name] = retained;
              return { stats: { removed } };
            },
            async update({ data }) {
              if (CURRENT.beforeQueryUpdate) await CURRENT.beforeQueryUpdate(name, q, data);
              let n = 0;
              for (const d of collOf(name)) {
                if (matchDoc(d, q)) { Object.assign(d, clone(data)); n++; }
              }
              return { stats: { updated: n } };
            },
            limit(n) {
              const origGet = api.get;
              api.get = async () => {
                const res = await origGet();
                return { data: res.data.slice(0, n) };
              };
              return api;
            }
          };
          return api;
        },
        doc(id) {
          const find = () => collOf(name).find(x => x._id === id);
          return {
            async get() {
              const d = find();
              if (!d) throw new Error('document not exists: ' + id);
              return { data: clone(d) };
            },
            async update({ data }) {
              if (CURRENT.beforeQueryUpdate && name === 'fileUploads' && data.state === 'binding') await CURRENT.beforeQueryUpdate(name, { _id: id }, data);
              const d = find();
              if (!d) return { stats: { updated: 0 } };
              Object.assign(d, clone(data));
              return { stats: { updated: 1 } };
            },
            async remove() {
              const i = collOf(name).findIndex(x => x._id === id);
              if (i >= 0) collOf(name).splice(i, 1);
              return { stats: { removed: i >= 0 ? 1 : 0 } };
            },
            async set({ data }) {
              if (name === 'orders' && CURRENT.failOrderAdd) throw new Error('mock: orders write failed');
              const d = find();
              if (d) Object.assign(d, clone(data), { _id: id });
              else collOf(name).push(Object.assign(clone(data), { _id: id }));
              return { _id: id };
            }
          };
        },
        async add({ data }) {
          if (name === 'orders' && CURRENT.failOrderAdd) throw new Error('mock: orders.add failed');
          const id = newId(name);
          collOf(name).push(Object.assign(clone(data), { _id: id }));
          if (name === 'orders' && CURRENT.loseOrderAddResponse) throw new Error('mock committed order response lost');
          return { _id: id };
        }
      };
    }
  };
}

const sdkStub = {
  init() {},
  DYNAMIC_CURRENT_ENV: Symbol('dynamic_env'),
  getWXContext() { return CURRENT.wxContext; },
  database() { return makeDb(); },
  async downloadFile({ fileID }) {
    if (CURRENT.failDownload.has(fileID)) throw new Error('mock download failure: ' + fileID);
    const f = CURRENT.files.get(fileID);
    if (!f) throw new Error('downloadFile: file not exist ' + fileID);
    return { fileContent: Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content) };
  },
  async uploadFile({ cloudPath, fileContent }) {
    if (CURRENT.failUploadIf && CURRENT.failUploadIf(cloudPath)) {
      throw new Error('mock upload failure: ' + cloudPath);
    }
    const id = `cloud://${CURRENT.envBucket}/${cloudPath}`;
    CURRENT.files.set(id, { content: fileContent });
    return { fileID: id };
  },
  async deleteFile({ fileList }) {
    return {
      fileList: (fileList || []).map(id => {
        if (CURRENT.noDeleteResult.has(id)) return undefined; // 模拟返回缺失条目
        if (CURRENT.failDelete.has(id)) return { fileID: id, status: -1, errMsg: 'mock delete failure' };
        CURRENT.files.delete(id);
        return { fileID: id, status: 0, errMsg: 'ok' };
      })
    };
  },
  async getTempFileURL({ fileList }) {
    return {
      fileList: (fileList || []).map(id => CURRENT.files.has(id)
        ? { fileID: id, status: 0, tempFileURL: 'https://tmp.example/' + encodeURIComponent(id), errMsg: 'ok' }
        : { fileID: id, status: -1, errMsg: 'file not exist' })
    };
  },
  openapi: { subscribeMessage: { send: async () => ({ errCode: 0 }) } }
};
const pdfStub = { PDFDocument: { load: async () => ({ getPageCount: () => CURRENT.pdfPages }) } };

// 拦截 require('wx-server-sdk') / require('pdf-lib')，让真实 handler 跑在桩上
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'wx-server-sdk') return sdkStub;
  if (request === 'pdf-lib') return pdfStub;
  if (request === './printPdf' && parent.filename.includes('cloudfunctions')) return {
    VERSION:1, MAX_BYTES:20*1024*1024,
    inspect:async bytes=>({pages:CURRENT.pdfPages,sha256:require('crypto').createHash('sha256').update(bytes).digest('hex')})
  };
  return origLoad.call(this, request, parent, isMain);
};

function loadHandler(rel) {
  const p = path.join(ROOT, rel);
  delete require.cache[require.resolve(p)];
  const loaded = require(p);
  if (!rel.includes('createOrder')) return loaded;
  return { main: (event, context) => loaded.main({ requestId: 'asset_request_' + ++requestSeq, pickupAt: new Date(Date.now() + 86400000 + 8 * 3600000).toISOString().slice(0, 10) + 'T10:00:00+08:00', pickupTimezone: 'Asia/Shanghai', ...event }, context) };
}

// 便捷工具 ---------------------------------------------------------------
const pathOf = id => String(id).replace(/^cloud:\/\//, '').split('/').slice(1).join('/');
const DAY = 24 * 60 * 60 * 1000;

// 注意必须 await fn()：被测 handler 的检查点可能在首个 await 之后，
// 且部分常量（如快照预算）在模块加载时读取环境变量，load 需发生在 withEnv 作用域内
async function withEnv(key, val, fn) {
  const prev = process.env[key];
  if (val === undefined) delete process.env[key]; else process.env[key] = val;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env[key]; else process.env[key] = prev;
  }
}

// 以「顾客 A + 新流程」完整走一次：reserve → upload → confirm，返回 {uploadId, fileID, row, cloudPath}
// 默认内容是带 PDF 魔数的合成字节（页数由 pdf-lib 桩返回 CURRENT.pdfPages）；docx 用 docxBytes()。
const PDF_STUB_BYTES = Buffer.from('%PDF-1.4\n%PDFBYTES');
async function docxBytes(pages = 3) {
  const zip = new (require('jszip'))();
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('docProps/app.xml', `<?xml version="1.0"?><Properties><Pages>${pages}</Pages></Properties>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}
async function trustedUpload(fileLedger, fileName, content) {
  const resv = await fileLedger.main({ action: 'reserve', fileName });
  assert.strictEqual(resv.code, 0, 'reserve 应成功: ' + JSON.stringify(resv));
  const up = await sdkStub.uploadFile({ cloudPath: resv.cloudPath, fileContent: content || PDF_STUB_BYTES });
  const cnf = await fileLedger.main({ action: 'confirm', uploadId: resv.uploadId, fileID: up.fileID });
  assert.strictEqual(cnf.code, 0, 'confirm 应成功: ' + JSON.stringify(cnf));
  const row = CURRENT.collections.fileUploads.find(r => r._id === resv.uploadId);
  // Isolate ownership/rollback tests from conversion. Real engines have a separate suite.
  const printPdfPath='print-files/prepared/ownership/'+resv.uploadId+'.pdf';
  const printPdfFileID=`cloud://${CURRENT.envBucket}/${printPdfPath}`;
  Object.assign(row,{printPdfPath,printPdfFileID,printPdfSha256:require('crypto').createHash('sha256').update(PDF_STUB_BYTES).digest('hex'),
    printPdfPages:CURRENT.pdfPages,printPdfVersion:1,printPdfName:fileName.replace(/\.[^.]+$/,'.pdf')});
  CURRENT.files.set(printPdfFileID,{content:PDF_STUB_BYTES});
  return { printPdfFileID, uploadId: resv.uploadId, fileID: up.fileID, cloudPath: resv.cloudPath, row };
}

function baseFile(extra) {
  return Object.assign({
    id: 'f1', name: 'a.pdf', copies: 1, color: false,
    doubleSided: false, isEstimated: true, pages: null, printRange: ''
  }, extra, { printPdfSha256: CURRENT.collections.fileUploads.find(r=>r._id===extra?.uploadId)?.printPdfSha256 || '' });
}

// 桩里造一个「已存在的文件」（默认在当前环境桶；可传完整 fileID）
function seedFile(fileID, content) {
  CURRENT.files.set(fileID, { content: content || 'SEEDED' });
  return fileID;
}
const fid = cloudPath => `cloud://${CURRENT.envBucket}/${cloudPath}`;

async function run(name, fn) {
  CURRENT = freshState();
  try {
    await fn();
    pass(name);
  } catch (e) {
    fail(name + ' — ' + (e && e.message));
  }
}
function must(cond, msg) { if (!cond) throw new Error(msg); }
const orderFiles = () => CURRENT.collections.orders.flatMap(o => (o.files || []).map(f => f.fileID));

// ============================================================================
console.log('[1] createOrder 文件归属与快照固化（A1/A3）');
// ============================================================================

(async () => {

await run('1.1 A 用 B 的已知 pending fileID（无 uploadId）被拒（默认配置）', async () => {
  CURRENT.wxContext.OPENID = 'userA';
  const bFile = seedFile(fid('print-files/pending/b_of_B.pdf'), 'B-FILE');
  const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
  const res = await createOrder.main({ files: [baseFile({ fileID: bFile })], pickupMode: 'pickup' });
  must(res.code !== 0, '应拒绝，实际: ' + JSON.stringify(res));
  must(CURRENT.collections.orders.length === 0, '不应产生订单');
  must(CURRENT.files.get(bFile).content === 'B-FILE', 'B 的文件不得被读取/搬移');
});

await run('1.2 设 LEGACY_FILEID_ACCEPT=1 也不能绕过（无兼容开关）', async () => {
  const bFile = seedFile(fid('print-files/pending/b_of_B.pdf'), 'B-FILE');
  const res = await withEnv('LEGACY_FILEID_ACCEPT', '1', async () => {
    const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
    return createOrder.main({ files: [baseFile({ fileID: bFile })], pickupMode: 'pickup' });
  });
  must(res.code !== 0, '任何环境变量取值下都应拒绝，实际: ' + JSON.stringify(res));
});

await run('1.3 设 LEGACY_FILEID_ACCEPT=0 同样拒绝', async () => {
  const bFile = seedFile(fid('print-files/pending/b_of_B.pdf'), 'B-FILE');
  const res = await withEnv('LEGACY_FILEID_ACCEPT', '0', async () => {
    const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
    return createOrder.main({ files: [baseFile({ fileID: bFile })], pickupMode: 'pickup' });
  });
  must(res.code !== 0, '应拒绝，实际: ' + JSON.stringify(res));
});

await run('1.4 空标识（无 fileID 无 uploadId）被拒', async () => {
  const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
  const res = await createOrder.main({ files: [baseFile({ fileID: '' })], pickupMode: 'pickup' });
  must(res.code !== 0, '应拒绝，实际: ' + JSON.stringify(res));
  must(CURRENT.collections.orders.length === 0, '不应产生订单');
});

await run('1.5 本人合法 pending 裸 fileID 也被拒（旧通道整体移除，需重新上传）', async () => {
  const own = seedFile(fid('print-files/pending/old_abc.pdf'), 'OWN');
  const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
  const res = await createOrder.main({ files: [baseFile({ fileID: own })], pickupMode: 'pickup' });
  must(res.code !== 0, '应拒绝（无可信归属验证通道），实际: ' + JSON.stringify(res));
});

await run('1.6 新流程成功：订单引用 order/ 快照，台账 bound，pending 原件删除', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  CURRENT.pdfPages = 5;
  const t = await trustedUpload(fileLedger, 'a.pdf');
  const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
  const res = await createOrder.main({
    files: [baseFile({ uploadId: t.uploadId, fileID: t.fileID })], pickupMode: 'pickup'
  });
  must(res.code === 0, '新流程下单应成功，实际: ' + JSON.stringify(res));
  must(res.quoteStatus === 'approved' && res.pricePending === false && res.totalPrice === 1.5, 'PDF 识别页数后建单即自动定价，实际: ' + JSON.stringify(res));
  must(res.estimatedTotalCents === 150, 'PDF 5 页应为 150 分（黑白单面 5 张 × ¥0.30）');
  const order = CURRENT.collections.orders[0];
  must(order.quoteApprovedBy === 'auto' && order.totalPriceCents === 150, '订单落库为自动报价');
  must(order.files[0].fileID !== t.fileID, '订单不得引用顾客可改删的 pending 原件');
  must(order.files[0].fileID.includes('/order/'), '订单应引用 order/ 快照');
  must(PDF_STUB_BYTES.equals(CURRENT.files.get(order.files[0].fileID).content), '快照内容=原件内容');
  must(order.files[0].trusted === true, '台账路径应标记 trusted=true');
  must(order.files[0].uploadId === t.uploadId, '订单应记录 uploadId 溯源');
  const rowAfter = CURRENT.collections.fileUploads.find(r => r._id === t.uploadId);
  must(rowAfter.state === 'bound' && rowAfter.orderId === order._id, '台账应绑定到订单，实际 state=' + rowAfter.state);
  must(rowAfter.snapshotFileID === order.files[0].fileID, '台账应记录快照 fileID');
  must(!CURRENT.files.has(t.fileID), 'pending 原件应在建单后删除');
});

await run('1.7 不能用他人的 uploadId 下单', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  CURRENT.wxContext.OPENID = 'userB';
  const t = await trustedUpload(fileLedger, 'b.pdf');
  CURRENT.wxContext.OPENID = 'userA';
  const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
  const res = await createOrder.main({
    files: [baseFile({ uploadId: t.uploadId, fileID: t.fileID })], pickupMode: 'pickup'
  });
  must(res.code !== 0, '应拒绝他人 uploadId，实际: ' + JSON.stringify(res));
  must(CURRENT.collections.orders.length === 0, '不应产生订单');
});

await run('1.8 未 confirm（state=reserved）的 uploadId 不能下单', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const resv = await fileLedger.main({ action: 'reserve', fileName: 'a.pdf' });
  const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
  const res = await createOrder.main({
    files: [baseFile({ uploadId: resv.uploadId })], pickupMode: 'pickup'
  });
  must(res.code !== 0, '应拒绝未确认上传，实际: ' + JSON.stringify(res));
});

await run('1.9 台账已被清理抢占（state=deleting）时下单被拒（绑定/清理互斥）', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const t = await trustedUpload(fileLedger, 'a.pdf');
  CURRENT.collections.fileUploads.find(r => r._id === t.uploadId).state = 'deleting';
  const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
  const res = await createOrder.main({
    files: [baseFile({ uploadId: t.uploadId, fileID: t.fileID })], pickupMode: 'pickup'
  });
  must(res.code !== 0, '应拒绝（互斥），实际: ' + JSON.stringify(res));
  must(CURRENT.collections.orders.length === 0, '不应产生订单');
});

await run('1.10 超长 uploadId（截断后无此记录）被拒', async () => {
  const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
  const res = await createOrder.main({
    files: [baseFile({ uploadId: 'x'.repeat(100) })], pickupMode: 'pickup'
  });
  must(res.code !== 0, '应拒绝，实际: ' + JSON.stringify(res));
});

await run('1.11 建单写入抛错：保留快照和占用，保护窗口后无引用才回收', async () => {
  const t = await trustedUpload(loadHandler('cloudfunctions/fileLedger/index.js'), 'a.docx', await docxBytes());
  CURRENT.failOrderAdd = true;
  const result = await loadHandler('cloudfunctions/createOrder/index.js').main({
    files: [baseFile({ uploadId: t.uploadId, name: 'a.docx', pages: 1 })], pickupMode: 'pickup'
  });
  must(result.code !== 0 && CURRENT.collections.orders.length === 0, '此桩确实未建单');
  const row = CURRENT.collections.fileUploads.find(r => r._id === t.uploadId);
  must(row.state === 'binding' && row.lastError && CURRENT.files.has(row.snapshotFileID), '写入结果未知时不立即回滚材料或释放占用');
  row.updatedAt = new Date(Date.now() - 30 * 60000);
  await loadHandler('cloudfunctions/cleanupStorage/index.js').main({});
  must(!CURRENT.files.has(row.snapshotFileID) && !CURRENT.collections.fileUploads.some(r => r._id === t.uploadId), '窗口后确认无引用才回收');
});

await run('1.12 不存在的 uploadId（未知记录）被拒', async () => {
  const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
  const res = await createOrder.main({
    files: [baseFile({ uploadId: 'fileUploads-999' })], pickupMode: 'pickup'
  });
  must(res.code !== 0, '应拒绝未知 uploadId，实际: ' + JSON.stringify(res));
});

await run('1.13 A3：confirm 后对象被删 → 整单拒绝，不留假成功订单', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const t = await trustedUpload(fileLedger, 'a.pdf');
  CURRENT.files.delete(t.printPdfFileID); // 最终打印PDF丢失，不能建单
  const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
  const res = await createOrder.main({
    files: [baseFile({ uploadId: t.uploadId, fileID: t.fileID })], pickupMode: 'pickup'
  });
  must(res.code !== 0, '应拒绝（文件已不存在），实际: ' + JSON.stringify(res));
  must(CURRENT.collections.orders.length === 0, '不应产生引用不存在文件的订单');
  const row = CURRENT.collections.fileUploads.find(r => r._id === t.uploadId);
  must(row.state === 'uploaded', '台账应保持 uploaded 可重试，实际 ' + row.state);
});

await run('1.14 A3：快照复制失败 → 整单拒绝，已生成的前序快照回滚', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const t1 = await trustedUpload(fileLedger, 'a.pdf', 'A1');
  const t2 = await trustedUpload(fileLedger, 'b.pdf', 'B1');
  let n = 0;
  CURRENT.failUploadIf = p => { if (p.includes('/order/')) { n++; return n === 2; } return false; }; // 第 2 个快照失败
  const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
  const res = await createOrder.main({
    files: [baseFile({ uploadId: t1.uploadId }), baseFile({ id: 'f2', name: 'b.pdf', uploadId: t2.uploadId })],
    pickupMode: 'pickup'
  });
  must(res.code !== 0, '应拒绝（快照失败），实际: ' + JSON.stringify(res));
  must(CURRENT.collections.orders.length === 0, '不应产生半成功订单');
  const leftovers = [...CURRENT.files.keys()].filter(id => pathOf(id).startsWith('print-files/order/'));
  must(leftovers.length === 0, '前序快照应被回滚，残留: ' + leftovers.join(','));
  for (const t of [t1, t2]) {
    const row = CURRENT.collections.fileUploads.find(r => r._id === t.uploadId);
    must(row.state === 'uploaded', '台账应可重试');
  }
});

await run('1.15 A3：多文件其一原件不可读 → 整单拒绝，快照回滚', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const t1 = await trustedUpload(fileLedger, 'a.pdf', 'A1');
  const t2 = await trustedUpload(fileLedger, 'b.pdf', 'B1');
  CURRENT.failDownload.add(t2.printPdfFileID); // 第二个文件下载失败
  const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
  const res = await createOrder.main({
    files: [baseFile({ uploadId: t1.uploadId }), baseFile({ id: 'f2', name: 'b.pdf', uploadId: t2.uploadId })],
    pickupMode: 'pickup'
  });
  must(res.code !== 0, '应拒绝，实际: ' + JSON.stringify(res));
  must(CURRENT.collections.orders.length === 0, '不应产生半成功订单');
  const leftovers = [...CURRENT.files.keys()].filter(id => pathOf(id).startsWith('print-files/order/'));
  must(leftovers.length === 0, '前序快照应被回滚，残留: ' + leftovers.join(','));
});

await run('1.16 A3：快照处理超预算 → 拒单（不降级为引用原件）', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const t1 = await trustedUpload(fileLedger, 'a.pdf', 'A1');
  const t2 = await trustedUpload(fileLedger, 'b.pdf', 'B1');
  const realNow = Date.now;
  let tick = realNow();
  Date.now = () => (tick += 6); // 每次调用前进 6ms：2 次后 elapsed=12ms > 10ms 预算，确定性触发拒单
  try {
    const res = await withEnv('SNAPSHOT_BUDGET_MS', '10', async () => {
      const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
      return createOrder.main({
        files: [baseFile({ uploadId: t1.uploadId }), baseFile({ id: 'f2', name: 'b.pdf', uploadId: t2.uploadId })],
        pickupMode: 'pickup'
      });
    });
    must(res.code !== 0, '超预算应拒单，实际: ' + JSON.stringify(res));
  } finally { Date.now = realNow; }
  must(CURRENT.collections.orders.length === 0, '不应产生订单');
  const leftovers = [...CURRENT.files.keys()].filter(id => pathOf(id).startsWith('print-files/order/'));
  must(leftovers.length === 0, '快照应被回滚: ' + leftovers.join(','));
});

await run('1.17 A3：顾客事后向原 pending 路径重传，不影响订单快照', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const t = await trustedUpload(fileLedger, 'a.pdf', PDF_STUB_BYTES);
  const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
  const res = await createOrder.main({
    files: [baseFile({ uploadId: t.uploadId })], pickupMode: 'pickup'
  });
  must(res.code === 0, '下单应成功');
  const order = CURRENT.collections.orders[0];
  // 顾客用旧客户端逻辑向同一 pending 路径重新上传（覆盖）
  await sdkStub.uploadFile({ cloudPath: t.cloudPath, fileContent: 'TAMPERED' });
  must(PDF_STUB_BYTES.equals(CURRENT.files.get(order.files[0].fileID).content), '订单快照内容不得被顾客覆盖影响');
  must(pathOf(order.files[0].fileID).startsWith('print-files/order/'), '订单引用的是服务端快照');
});

await run('1.18 回归：非 PDF（docx）转换后的 PDF 自动计价成单', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const t = await trustedUpload(fileLedger, 'a.docx', await docxBytes());
  const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
  const res = await createOrder.main({
    files: [baseFile({ name: 'a.docx', uploadId: t.uploadId })], pickupMode: 'pickup'
  });
  must(res.code === 0 && res.pricePending === false && res.totalPrice === 0.9, 'docx 应按最终 PDF 3 页自动定价成单，实际: ' + JSON.stringify(res));
  const order = CURRENT.collections.orders[0];
  must(order.files[0].fileID.includes('/order/'), 'docx 也应引用服务端快照');
  must(order.files[0].detectedPages === 3 && order.files[0].pages === 3, '最终PDF页数必须有可信锚点');
});

// ============================================================================
console.log('[2] parsePdfPreview 归属校验（A1：裸 fileID 通道移除）');
// ============================================================================

await run('2.1 本人合法 pending 裸 fileID 被拒（无任何兼容通道）', async () => {
  const own = seedFile(fid('print-files/pending/old_abc.pdf'));
  const fn = loadHandler('cloudfunctions/parsePdfPreview/index.js');
  const res = await fn.main({ fileID: own });
  must(res.code !== 0, '裸 fileID 应被拒，实际: ' + JSON.stringify(res));
});

await run('2.2 他人（B）的已知 fileID 被拒', async () => {
  const bFile = seedFile(fid('print-files/pending/b_of_B.pdf'));
  const fn = loadHandler('cloudfunctions/parsePdfPreview/index.js');
  const res = await fn.main({ fileID: bFile });
  must(res.code !== 0, '应拒绝，实际: ' + JSON.stringify(res));
});

await run('2.3 新契约：本人 uploadId 正常解析', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  CURRENT.pdfPages = 7;
  const t = await trustedUpload(fileLedger, 'a.pdf');
  const fn = loadHandler('cloudfunctions/parsePdfPreview/index.js');
  const res = await fn.main({ uploadId: t.uploadId });
  must(res.code === 0 && res.pages === 7, '应返回 7 页，实际: ' + JSON.stringify(res));
});

await run('2.4 他人 uploadId 被拒', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  CURRENT.wxContext.OPENID = 'userB';
  const t = await trustedUpload(fileLedger, 'b.pdf');
  CURRENT.wxContext.OPENID = 'userA';
  const fn = loadHandler('cloudfunctions/parsePdfPreview/index.js');
  const res = await fn.main({ uploadId: t.uploadId });
  must(res.code !== 0, '应拒绝他人 uploadId，实际: ' + JSON.stringify(res));
});

await run('2.5 未确认（reserved）的 uploadId 被拒', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const resv = await fileLedger.main({ action: 'reserve', fileName: 'a.pdf' });
  const fn = loadHandler('cloudfunctions/parsePdfPreview/index.js');
  const res = await fn.main({ uploadId: resv.uploadId });
  must(res.code !== 0, '应拒绝未确认上传，实际: ' + JSON.stringify(res));
});

await run('2.6 设 LEGACY_FILEID_ACCEPT=1 时裸 fileID 仍被拒', async () => {
  const own = seedFile(fid('print-files/pending/old_abc.pdf'));
  const res = await withEnv('LEGACY_FILEID_ACCEPT', '1', async () => {
    const fn = loadHandler('cloudfunctions/parsePdfPreview/index.js');
    return fn.main({ fileID: own });
  });
  must(res.code !== 0, '应拒绝，实际: ' + JSON.stringify(res));
});

// ============================================================================
console.log('[3] fileLedger 可信上传台账（A5/A6）');
// ============================================================================

await run('3.1 reserve：路径在 pending 目录下、含不可猜 token、行绑定本人', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const res = await fileLedger.main({ action: 'reserve', fileName: '课件 v2.pdf' });
  must(res.code === 0 && res.uploadId && res.cloudPath, 'reserve 返回异常: ' + JSON.stringify(res));
  must(res.cloudPath.startsWith('print-files/pending/'), 'cloudPath 应在 pending 目录: ' + res.cloudPath);
  const row = CURRENT.collections.fileUploads.find(r => r._id === res.uploadId);
  must(row && row._openid === 'userA' && row.state === 'reserved', '台账行应绑定本人且 state=reserved');
  must(/[0-9a-f]{16,}/.test(res.cloudPath.split('/').pop()), 'cloudPath 应含随机 token: ' + res.cloudPath);
});

await run('3.2 confirm：fileID 路径与签发路径不匹配被拒', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const resv = await fileLedger.main({ action: 'reserve', fileName: 'a.pdf' });
  const other = seedFile(fid('print-files/pending/otherpath.pdf'));
  const res = await fileLedger.main({ action: 'confirm', uploadId: resv.uploadId, fileID: other });
  must(res.code !== 0, '路径不匹配应拒绝，实际: ' + JSON.stringify(res));
  const row = CURRENT.collections.fileUploads.find(r => r._id === resv.uploadId);
  must(row.state === 'reserved' && !row.fileID, '拒绝后台账不应被写入 fileID');
});

await run('3.3 confirm：文件不存在被拒', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const resv = await fileLedger.main({ action: 'reserve', fileName: 'a.pdf' });
  const res = await fileLedger.main({
    action: 'confirm', uploadId: resv.uploadId,
    fileID: fid(resv.cloudPath) // 路径对但没上传
  });
  must(res.code !== 0, '文件不存在应拒绝，实际: ' + JSON.stringify(res));
});

await run('3.4 confirm：他人 uploadId 被拒', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  CURRENT.wxContext.OPENID = 'userB';
  const resv = await fileLedger.main({ action: 'reserve', fileName: 'b.pdf' });
  CURRENT.wxContext.OPENID = 'userA';
  const res = await fileLedger.main({
    action: 'confirm', uploadId: resv.uploadId,
    fileID: fid(resv.cloudPath)
  });
  must(res.code !== 0, '应拒绝他人 uploadId，实际: ' + JSON.stringify(res));
});

await run('3.5 confirm：重复确认同一 fileID 幂等成功', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const t = await trustedUpload(fileLedger, 'a.pdf');
  const again = await fileLedger.main({ action: 'confirm', uploadId: t.uploadId, fileID: t.fileID });
  must(again.code === 0, '幂等确认应成功，实际: ' + JSON.stringify(again));
});

await run('3.6 confirm：超长 fileID 被拒', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const resv = await fileLedger.main({ action: 'reserve', fileName: 'a.pdf' });
  const res = await fileLedger.main({
    action: 'confirm', uploadId: resv.uploadId,
    fileID: 'cloud://' + 'x'.repeat(250)
  });
  must(res.code !== 0, '超长应拒绝，实际: ' + JSON.stringify(res));
});

await run('3.7 reserve：近 7 天未绑定行超上限被拒；过期行不占额度', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  for (let i = 0; i < 99; i++) {
    CURRENT.collections.fileUploads.push({ _id: 'pf' + i, _openid: 'userA', state: 'reserved', createdAt: new Date() });
  }
  // 一条 8 天前的过期行：不应占用额度
  CURRENT.collections.fileUploads.push({ _id: 'pf-old', _openid: 'userA', state: 'reserved', createdAt: new Date(Date.now() - 8 * DAY) });
  const ok = await fileLedger.main({ action: 'reserve', fileName: 'ok.pdf' });
  must(ok.code === 0, '99 活跃 + 1 过期 → 第 101 次应成功，实际: ' + JSON.stringify(ok));
  const res = await fileLedger.main({ action: 'reserve', fileName: 'over.pdf' });
  must(res.code !== 0, '活跃满 100 后应拒绝，实际: ' + JSON.stringify(res));
});

await run('3.8 confirm：跨桶 fileID（路径相同、桶不同）被拒', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const resv = await fileLedger.main({ action: 'reserve', fileName: 'a.pdf' });
  const foreign = seedFile(`cloud://other-env.fake-app/${resv.cloudPath}`, 'FOREIGN'); // 同路径、异桶
  const res = await fileLedger.main({ action: 'confirm', uploadId: resv.uploadId, fileID: foreign });
  must(res.code !== 0, '跨桶应拒绝，实际: ' + JSON.stringify(res));
  const row = CURRENT.collections.fileUploads.find(r => r._id === resv.uploadId);
  must(row.state === 'reserved' && !row.fileID, '拒绝后不得落账');
});

await run('3.9 A5：清理已抢占（deleting）→ confirm 失败且不改状态', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const resv = await fileLedger.main({ action: 'reserve', fileName: 'a.pdf' });
  const up = await sdkStub.uploadFile({ cloudPath: resv.cloudPath, fileContent: 'PDF' });
  // 模拟：confirm 读取 reserved 后、写库前，cleanup 把行抢成 deleting（受控交错的方向一）
  CURRENT.collections.fileUploads.find(r => r._id === resv.uploadId).state = 'deleting';
  const res = await fileLedger.main({ action: 'confirm', uploadId: resv.uploadId, fileID: up.fileID });
  must(res.code !== 0, '行已 deleting 时 confirm 必须失败，实际: ' + JSON.stringify(res));
  const row = CURRENT.collections.fileUploads.find(r => r._id === resv.uploadId);
  must(row.state === 'deleting', '不得把 deleting 改回 uploaded，实际 ' + row.state);
});

await run('3.10 A5 反向：confirm 成功后 cleanup 正常回收（无假成功/无丢台账）', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const t = await trustedUpload(fileLedger, 'a.pdf');
  CURRENT.collections.fileUploads.find(r => r._id === t.uploadId).createdAt = new Date(Date.now() - 9 * DAY);
  const cleanup = loadHandler('cloudfunctions/cleanupStorage/index.js');
  const res = await cleanup.main({});
  must(res.code === 0, 'cleanup 应成功: ' + JSON.stringify(res));
  must(!CURRENT.files.has(t.fileID), '过期未引用对象应被删除');
  must(!CURRENT.collections.fileUploads.some(r => r._id === t.uploadId), '台账行应被清除');
});

await run('3.11 reserve：超长文件名截短后保留扩展名，不再被类型检查误拒', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  // 现场（2026-12-16）：多位同学「学号+姓名」拼接的 85 字符 PDF 名——小程序按完整名放行，
  // 台账却因截到 80 字符丢了 .pdf 而拒绝，顾客看到「请选择支持的文件」。此处用同等形状的化名复现。
  const longPdf = '202600000001同学甲 202600000002同学乙 202600000003同学丙 202600 00004同学丁 202600000005同学戊.pdf';
  must(longPdf.length > 80, '用例本身应是超长文件名');
  const res = await fileLedger.main({ action: 'reserve', fileName: longPdf });
  must(res.code === 0 && res.uploadId, '超长 PDF 名应可登记，实际: ' + JSON.stringify(res));
  const row = CURRENT.collections.fileUploads.find(r => r._id === res.uploadId);
  must(row.fileName.length <= 80 && row.fileName.endsWith('.pdf'), '台账文件名应 ≤80 且保留 .pdf，实际: ' + row.fileName);
  must(longPdf.startsWith(row.fileName.slice(0, -4)), '截短只去尾部，须保留原名开头');
  must(/^print-files\/pending\/[0-9a-f]{24}\.pdf$/.test(res.cloudPath), '签发路径须为随机 token + 扩展名，不含原文件名: ' + res.cloudPath);
  // Office 文件同理：parsePdfPreview 靠台账扩展名决定走转换，丢了 .docx 会在下一步失败
  const longDocx = await fileLedger.main({ action: 'reserve', fileName: longPdf.replace(/\.pdf$/, '.DOCX') });
  must(longDocx.code === 0, '超长 DOCX 名应可登记，实际: ' + JSON.stringify(longDocx));
  const docxRow = CURRENT.collections.fileUploads.find(r => r._id === longDocx.uploadId);
  must(docxRow.fileName.length <= 80 && docxRow.fileName.endsWith('.DOCX'), '扩展名原样保留（不改大小写），实际: ' + docxRow.fileName);
  // 不支持的类型仍被拒：修复没有放宽类型检查
  const bad = await fileLedger.main({ action: 'reserve', fileName: 'x'.repeat(90) + '.exe' });
  must(bad.code !== 0 && !CURRENT.collections.fileUploads.some(r => r.fileName.endsWith('.exe')), '超长的不支持类型仍应拒绝，实际: ' + JSON.stringify(bad));
});

await run('3.12 reserve：文件名含 +/#/& 时台账名清洗，签发路径不含原名', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const samples = [
    '实验五 前端综合应用：基于HTML5+CSS3+JS的某网站的设计与实现.docx',
    '255170108013+孙若涵.docx',
    '第四个实验报告模板+.docx',
    'a+b#c&d.pdf',
    '+.docx',
    'HTML5+CSS3+JS_'.repeat(8) + '.pdf'
  ];
  for (const name of samples) {
    const t = await trustedUpload(fileLedger, name);
    must(!/[+#&]/.test(t.cloudPath), `cloudPath 不得含 +/#/&，实际: ${t.cloudPath}`);
    must(!/[+#&]/.test(t.row.fileName), `台账 fileName 不得含 +/#/&，实际: ${t.row.fileName}`);
    must(t.row.fileName.length <= 80, `台账 fileName 须 ≤80，实际: ${t.row.fileName.length}`);
    must(/^print-files\/pending\/[0-9a-f]{24}\.(pdf|docx)$/i.test(t.cloudPath), `签发路径须为随机 token + 扩展名，实际: ${t.cloudPath}`);
  }
});

await run('3.13 reserve：文件名含单引号时签发路径仍只有 token + 扩展名（2026-12-19 线上 4/4 卡在 reserved）', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const samples = [
    '期末综合实验-报告模板(1)(1).docxq\'q.pdf',
    "it's a report.docx"
  ];
  for (const name of samples) {
    const t = await trustedUpload(fileLedger, name);
    must(/^print-files\/pending\/[0-9a-f]{24}\.(pdf|docx)$/i.test(t.cloudPath), `签发路径须为随机 token + 扩展名，实际: ${t.cloudPath}`);
    must(!/['+#&]/.test(t.cloudPath), `cloudPath 不得含 '/+/#/&，实际: ${t.cloudPath}`);
    must(t.row.fileName.length <= 80, `台账 fileName 须 ≤80，实际: ${t.row.fileName.length}`);
  }
});

// ============================================================================
console.log('[4] cleanupStorage 可信清理（A2/A4）');
// ============================================================================

function seedLegacyRow(fileID, ageDays) {
  CURRENT.collections.fileUploads.push({
    _id: 'legacy-' + Math.random().toString(36).slice(2, 8),
    _openid: 'userA',
    fileID,
    createdAt: new Date(Date.now() - ageDays * DAY)
  });
}
function seedTrustedRow(fileID, state, ageDays, updatedAgoMs, cloudPath) {
  CURRENT.collections.fileUploads.push({
    _id: 'tr-' + Math.random().toString(36).slice(2, 8),
    _openid: 'userA',
    state, fileID: fileID || '',
    cloudPath: cloudPath !== undefined ? cloudPath : (fileID ? pathOf(fileID) : 'print-files/pending/x-' + Math.random().toString(36).slice(2, 8) + '.pdf'),
    createdAt: new Date(Date.now() - ageDays * DAY),
    updatedAt: new Date(Date.now() - (updatedAgoMs != null ? updatedAgoMs : ageDays * DAY))
  });
  return CURRENT.collections.fileUploads[CURRENT.collections.fileUploads.length - 1];
}

await run('4.1 伪造旧台账（头像路径）：不删文件，行被隔离', async () => {
  const avatar = seedFile(fid('avatars/userA_1.png'), 'AVATAR');
  seedLegacyRow(avatar, 8);
  const fn = loadHandler('cloudfunctions/cleanupStorage/index.js');
  const res = await fn.main({});
  must(res.code === 0, '执行应成功: ' + JSON.stringify(res));
  must(CURRENT.files.has(avatar), '头像文件绝不能被删除');
  const q = CURRENT.collections.fileUploads[0];
  must(q && q.state === 'quarantined', '旧行应被隔离而非删除/放行');
  must(res.quarantined >= 1, '应计入 quarantined');
});

await run('4.2 伪造旧台账指向他人未入单 pending 文件：不删文件，隔离', async () => {
  const victim = seedFile(fid('print-files/pending/b_of_B.pdf'), 'B-FILE');
  seedLegacyRow(victim, 8);
  const fn = loadHandler('cloudfunctions/cleanupStorage/index.js');
  await fn.main({});
  must(CURRENT.files.has(victim), '他人文件绝不能被伪造台账删除');
  must(CURRENT.collections.fileUploads[0].state === 'quarantined', '应隔离');
});

await run('4.3 旧台账指向本人历史 pending：同样不删（无法核验归属），隔离', async () => {
  const own = seedFile(fid('print-files/pending/old_abc.pdf'), 'OWN');
  seedLegacyRow(own, 8);
  const fn = loadHandler('cloudfunctions/cleanupStorage/index.js');
  await fn.main({});
  must(CURRENT.files.has(own), '不可信来源不得触发删除');
  must(CURRENT.collections.fileUploads[0].state === 'quarantined', '应隔离');
});

await run('4.4 bound 行：保护快照并核对原件删除结果', async () => {
  // 4.4a 原件仍在（下单时删除失败的兜底）
  const orig1 = seedFile(fid('print-files/pending/a-1.pdf'), 'A');
  const snap1 = seedFile(fid('print-files/order/a-1.pdf'), 'A');
  seedTrustedRow(orig1, 'bound', 9, null, pathOf(orig1));
  // 4.4b 原件已删（正常下单流程后的状态）
  const snap2 = seedFile(fid('print-files/order/b-1.pdf'), 'B');
  const row2 = seedTrustedRow(fid('print-files/pending/b-1.pdf'), 'bound', 9, null, 'print-files/pending/b-1.pdf');
  CURRENT.files.delete(fid('print-files/pending/b-1.pdf')); // 原件不存在
  const fn = loadHandler('cloudfunctions/cleanupStorage/index.js');
  const res = await fn.main({});
  must(!CURRENT.files.has(orig1), '仍存在的原件应被补删');
  must(CURRENT.files.has(snap1) && CURRENT.files.has(snap2), '快照绝不能删');
  must(CURRENT.collections.fileUploads.length === 0, '两行都应清除，实际剩 ' + CURRENT.collections.fileUploads.length);
});

await run('4.5 可信行 uploaded 过期未引用 → 删除', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const t = await trustedUpload(fileLedger, 'a.pdf');
  CURRENT.collections.fileUploads.find(r => r._id === t.uploadId).createdAt = new Date(Date.now() - 9 * DAY);
  const fn = loadHandler('cloudfunctions/cleanupStorage/index.js');
  const res = await fn.main({});
  must(!CURRENT.files.has(t.fileID), '过期未引用的可信文件应被删除');
  must(CURRENT.collections.fileUploads.length === 0, '台账行应被清除');
  must(res.cleaned === 1, '应计入 cleaned，实际 ' + res.cleaned);
});

await run('4.5a 保留期 24 小时：满 25 小时未引用即删，23 小时保留', async () => {
  const oldFile = seedFile(fid('print-files/pending/over24.pdf'));
  seedTrustedRow(oldFile, 'uploaded', 25 / 24);
  const freshFile = seedFile(fid('print-files/pending/under24.pdf'));
  const freshRow = seedTrustedRow(freshFile, 'uploaded', 23 / 24);
  const fn = loadHandler('cloudfunctions/cleanupStorage/index.js');
  const res = await fn.main({});
  must(res.code === 0, 'cleanup 应成功: ' + JSON.stringify(res));
  must(!CURRENT.files.has(oldFile), '上传满 24 小时的未引用文件应被删除');
  must(CURRENT.files.has(freshFile), '未满 24 小时的文件应保留');
  must(CURRENT.collections.fileUploads.some(r => r._id === freshRow._id), '未满期台账行应保留');
});

await run('4.6 可信行 binding 且在保护窗口内 → 本轮跳过（下单进行中）', async () => {
  const f = seedFile(fid('print-files/pending/binding_fresh.pdf'));
  const row = seedTrustedRow(f, 'binding', 9, 60 * 1000);
  const fn = loadHandler('cloudfunctions/cleanupStorage/index.js');
  const res = await fn.main({});
  must(CURRENT.files.has(f), '保护窗口内的 binding 文件不能删');
  must(CURRENT.collections.fileUploads.some(r => r._id === row._id), 'binding 行应保留');
});

await run('4.7 可信行 binding 陈旧：未引用 → 删；被引用 → 释放', async () => {
  const f1 = seedFile(fid('print-files/pending/stale1.pdf'));
  seedTrustedRow(f1, 'binding', 9, 30 * 60 * 1000);
  const f2 = seedFile(fid('print-files/pending/stale2.pdf'));
  seedTrustedRow(f2, 'binding', 9, 30 * 60 * 1000);
  CURRENT.collections.orders.push({ _id: 'o2', _openid: 'userA', status: 'pending', files: [{ id: 'f1', fileID: f2 }] });
  const fn = loadHandler('cloudfunctions/cleanupStorage/index.js');
  await fn.main({});
  must(!CURRENT.files.has(f1), '陈旧未引用 binding 应被删除');
  must(CURRENT.files.has(f2), '陈旧但被订单引用的 binding 文件不能删');
});

await run('4.8 删除失败/返回缺条目 → 保留行与重试信息，下轮重试成功', async () => {
  const f = seedFile(fid('print-files/pending/retry.pdf'));
  const row = seedTrustedRow(f, 'uploaded', 9);
  CURRENT.failDelete.add(f); // 第一轮删除失败
  const fn = loadHandler('cloudfunctions/cleanupStorage/index.js');
  const res1 = await fn.main({});
  must(res1.failed === 1, '应计入 failed，实际 ' + res1.failed);
  must(CURRENT.files.has(f), '删除失败时不能误删（桩中失败即不删）');
  let kept = CURRENT.collections.fileUploads.find(r => r._id === row._id);
  must(kept && kept.state === 'deleting' && kept.lastError, '失败行应保留 state=deleting + lastError');
  // 第二轮：返回缺失条目（不能当成功）
  CURRENT.failDelete.clear();
  CURRENT.noDeleteResult.add(f);
  const res2 = await fn.main({});
  must(res2.failed === 1, '缺条目应按失败计，实际 ' + res2.failed);
  must(CURRENT.collections.fileUploads.some(r => r._id === row._id), '缺条目时不得清台账');
  // 第三轮：正常成功
  CURRENT.noDeleteResult.clear();
  const res3 = await fn.main({});
  must(!CURRENT.files.has(f), '第三轮应删除成功');
  must(!CURRENT.collections.fileUploads.some(r => r._id === row._id), '成功后清行');
});

await run('4.9 互斥全链路：cleanup 处理后，createOrder 拒绝该 uploadId', async () => {
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const t = await trustedUpload(fileLedger, 'a.pdf');
  CURRENT.collections.fileUploads.find(r => r._id === t.uploadId).createdAt = new Date(Date.now() - 9 * DAY);
  const cleanup = loadHandler('cloudfunctions/cleanupStorage/index.js');
  await cleanup.main({}); // 文件删除、行清除
  const createOrder = loadHandler('cloudfunctions/createOrder/index.js');
  const res = await createOrder.main({
    files: [baseFile({ uploadId: t.uploadId, fileID: t.fileID })], pickupMode: 'pickup'
  });
  must(res.code !== 0, '清理后下单应被拒，实际: ' + JSON.stringify(res));
  must(CURRENT.collections.orders.length === 0, '不应产生引用已删文件的订单');
});

await run('4.10 A4：未确认对象不猜测删除，保留恢复路径并隔离', async () => {
  const fn = loadHandler('cloudfunctions/cleanupStorage/index.js');
  // a) 未确认记录：无论是否曾上传，都保留路径待核验
  const neverRow = seedTrustedRow('', 'reserved', 9);
  // b) 上传后 confirm 中断：即使存在其他已确认对象，也不能借其桶猜测删除
  const fileLedger = loadHandler('cloudfunctions/fileLedger/index.js');
  const confirmed = await trustedUpload(fileLedger, 'ref.pdf', 'REF');
  CURRENT.collections.fileUploads.find(r => r._id === confirmed.uploadId).createdAt = new Date(Date.now() - 9 * DAY);
  const brokenCloudPath = 'print-files/pending/broken-' + Math.random().toString(36).slice(2, 8) + '.pdf';
  await sdkStub.uploadFile({ cloudPath: brokenCloudPath, fileContent: 'UPLOADED-NOT-CONFIRMED' });
  const brokenRow = seedTrustedRow('', 'reserved', 9, null, brokenCloudPath);
  const res = await fn.main({});
  must(CURRENT.collections.fileUploads.some(r => r._id === neverRow._id && r.state === 'quarantined'), '未确认对象是否存在时保留路径待核验');
  must(CURRENT.files.has(fid(brokenCloudPath)), '未确认对象不得猜测删除');
  must(CURRENT.collections.fileUploads.some(r => r._id === brokenRow._id && r.cloudPath === brokenCloudPath), '恢复元数据必须保留');
  must(res.pendingReview === 2 && res.cleaned === 1, '两条未确认记录待核验，参照行正常回收');
});

await run('4.10b A4：无桶参照时保留行与元数据，不当作无对象丢弃', async () => {
  seedTrustedRow('', 'reserved', 9); // 系统里没有任何已确认行（无 fileID 行）
  const fn = loadHandler('cloudfunctions/cleanupStorage/index.js');
  const res = await fn.main({});
  must(res.pendingReview === 1, '应计入 pendingReview，实际 ' + res.pendingReview);
  must(CURRENT.collections.fileUploads.length === 1, '行与恢复元数据必须保留');
  must(CURRENT.collections.fileUploads[0].lastError, '应记录原因');
});

await run('4.11 可信行 fileID 桶不符（跨环境）→ 隔离不删', async () => {
  const foreign = seedFile(`cloud://other-env.fake-app/print-files/pending/x.pdf`, 'FOREIGN');
  seedTrustedRow(foreign, 'uploaded', 9, null, 'print-files/pending/x.pdf');
  const fn = loadHandler('cloudfunctions/cleanupStorage/index.js');
  const res = await fn.main({});
  must(CURRENT.files.has(foreign), '跨桶对象不得删除');
  must(CURRENT.collections.fileUploads[0].state === 'quarantined', '应隔离');
});

await run('4.12 可信行 fileID 路径 ≠ 签发 cloudPath → 隔离不删', async () => {
  const real = seedFile(fid('print-files/pending/real-1.pdf'), 'R');
  // 行的 cloudPath 与 fileID 路径不一致（正常流程不可能出现；出现即数据异常/被篡改）
  seedTrustedRow(real, 'uploaded', 9, null, 'print-files/pending/issued-other.pdf');
  const fn = loadHandler('cloudfunctions/cleanupStorage/index.js');
  await fn.main({});
  must(CURRENT.files.has(real), '不一致时不得删除对象');
  must(CURRENT.collections.fileUploads[0].state === 'quarantined', '应隔离');
});

await run('4.13 quarantined 行不再被扫描处理', async () => {
  const f = seedFile(fid('print-files/pending/q.pdf'), 'Q');
  seedTrustedRow(f, 'quarantined', 9);
  const fn = loadHandler('cloudfunctions/cleanupStorage/index.js');
  const res1 = await fn.main({});
  must(res1.scanned === 0, '隔离行应被扫描排除，实际 scanned=' + res1.scanned);
  must(CURRENT.files.has(f) && CURRENT.collections.fileUploads.length === 1, '隔离行与对象保持原样');
});

// ============================================================================
console.log('[5] updateOrder.getOrderFileUrl（老板查看订单文件入口）');
// ============================================================================

function seedOrderWithFile(f) {
  CURRENT.collections.orders.push({
    _id: 'ord1', _openid: 'userA', status: 'pending',
    files: [{ id: 'f1', name: 'a.pdf', fileID: f }]
  });
  CURRENT.collections.users.push({ _id: 'u1', _openid: 'boss', role: 'admin' });
  CURRENT.collections.users.push({ _id: 'u2', _openid: 'userA', role: 'user' });
}

await run('5.1 普通顾客调用被拒（无权限）', async () => {
  const f = seedFile(fid('print-files/order/xx.pdf'), 'F');
  seedOrderWithFile(f);
  CURRENT.wxContext.OPENID = 'userA';
  const fn = loadHandler('cloudfunctions/updateOrder/index.js');
  const res = await fn.main({ orderId: 'ord1', action: 'getOrderFileUrl', data: { fileID: f } });
  must(res.code !== 0, '顾客应无权限，实际: ' + JSON.stringify(res));
});

await run('5.2 admin + 文件不属于该订单 → 拒绝', async () => {
  const f = seedFile(fid('print-files/order/xx.pdf'), 'F');
  const other = seedFile(fid('avatars/other.png'), 'AV');
  seedOrderWithFile(f);
  CURRENT.wxContext.OPENID = 'boss';
  const fn = loadHandler('cloudfunctions/updateOrder/index.js');
  const res = await fn.main({ orderId: 'ord1', action: 'getOrderFileUrl', data: { fileID: other } });
  must(res.code !== 0, '不属于订单的文件应拒绝，实际: ' + JSON.stringify(res));
});

await run('5.3 admin + 订单内文件 → 返回限时链接', async () => {
  const f = seedFile(fid('print-files/order/xx.pdf'), 'F');
  seedOrderWithFile(f);
  CURRENT.wxContext.OPENID = 'boss';
  const fn = loadHandler('cloudfunctions/updateOrder/index.js');
  const res = await fn.main({ orderId: 'ord1', action: 'getOrderFileUrl', data: { fileID: f } });
  must(res.code === 0 && res.url, 'admin 应拿到链接，实际: ' + JSON.stringify(res));
});


// 接手验收：在真实 await 边界上交错，不把预置状态当成并发验证。
console.log('[6] 接手回归：竞争、断点与清理边界');
function gate() {
  let open;
  const promise = new Promise(resolve => { open = resolve; });
  return { promise, open };
}

await run('6.1 同一上传同时下单：失败请求不能删除成功订单的快照', async () => {
  const t = await trustedUpload(loadHandler('cloudfunctions/fileLedger/index.js'), 'race.docx', await docxBytes());
  const handler = loadHandler('cloudfunctions/createOrder/index.js');
  const original = sdkStub.downloadFile;
  const entered = gate(), release = gate();
  let first = true;
  sdkStub.downloadFile = async args => {
    const result = await original(args);
    if (args.fileID === t.printPdfFileID && first) { first = false; entered.open(); await release.promise; }
    return result;
  };
  const event = { files: [baseFile({ name: 'race.docx', uploadId: t.uploadId, pages: 1 })], pickupMode: 'pickup' };
  let a, b;
  try {
    const pending = handler.main(event);
    await entered.promise;
    try { b = await handler.main(event); } finally { release.open(); }
    a = await pending;
  } finally { release.open(); sdkStub.downloadFile = original; }
  must([a, b].filter(r => r.code === 0).length === 1, '必须恰有一个请求成功');
  must(CURRENT.collections.orders.length === 1, '必须只创建一单');
  must(CURRENT.collections.orders.every(o => o.files.every(f => CURRENT.files.has(f.fileID))), '失败请求不得删掉成功订单的材料');
});

await run('6.2 未确认文件探测网络失败：保留恢复台账与对象', async () => {
  const ledger = loadHandler('cloudfunctions/fileLedger/index.js');
  await trustedUpload(ledger, 'hint.pdf');
  const slot = await ledger.main({ action: 'reserve', fileName: 'network.pdf' });
  const up = await sdkStub.uploadFile({ cloudPath: slot.cloudPath, fileContent: 'KEEP' });
  CURRENT.collections.fileUploads.find(r => r._id === slot.uploadId).createdAt = new Date(Date.now() - 9 * DAY);
  const original = sdkStub.getTempFileURL;
  sdkStub.getTempFileURL = async () => { throw new Error('mock network outage'); };
  try { await loadHandler('cloudfunctions/cleanupStorage/index.js').main({}); }
  finally { sdkStub.getTempFileURL = original; }
  must(CURRENT.files.has(up.fileID), '不能误删对象');
  must(CURRENT.collections.fileUploads.some(r => r._id === slot.uploadId), '探测失败不能当作不存在并丢台账');
});

await run('6.3 bound 记录指向仍被历史订单引用的 pending：绝不能补删', async () => {
  const f = seedFile(fid('print-files/pending/historical.pdf'), 'KEEP');
  seedTrustedRow(f, 'bound', 9);
  CURRENT.collections.orders.push({ _id: 'historical-order', _openid: 'userA', files: [{ fileID: f }] });
  await loadHandler('cloudfunctions/cleanupStorage/index.js').main({});
  must(CURRENT.files.has(f), 'bound 分支也必须保护现存订单引用');
});

await run('6.4 cleanup 读到 reserved 后 confirm 成功：清理不得按旧快照删文件', async () => {
  const ledger = loadHandler('cloudfunctions/fileLedger/index.js');
  await trustedUpload(ledger, 'hint.pdf');
  const slot = await ledger.main({ action: 'reserve', fileName: 'confirm-race.pdf' });
  const up = await sdkStub.uploadFile({ cloudPath: slot.cloudPath, fileContent: 'KEEP' });
  CURRENT.collections.fileUploads.find(r => r._id === slot.uploadId).createdAt = new Date(Date.now() - 9 * DAY);
  const entered = gate(), release = gate();
  CURRENT.afterQueryGet = async (name, query) => {
    if (name === 'fileUploads' && query.createdAt) { CURRENT.afterQueryGet = null; entered.open(); await release.promise; }
  };
  const cleaning = loadHandler('cloudfunctions/cleanupStorage/index.js').main({});
  await entered.promise;
  let result;
  try { result = await ledger.main({ action: 'confirm', uploadId: slot.uploadId, fileID: up.fileID }); }
  finally { release.open(); }
  await cleaning;
  must(result.code === 0, 'confirm 应在清理抢占前成功');
  must(CURRENT.files.has(up.fileID), 'CAS 失败的清理不得继续删对象');
  must(CURRENT.collections.fileUploads.some(r => r._id === slot.uploadId && r.state === 'uploaded'), '不得删除已改变状态的台账');
});

await run('6.5 最后一个快照操作耗尽预算也要拒单', async () => {
  const t = await trustedUpload(loadHandler('cloudfunctions/fileLedger/index.js'), 'slow.docx');
  const realNow = Date.now, original = sdkStub.uploadFile;
  let tick = realNow();
  Date.now = () => tick;
  const budget = require('../shared/fileProcessing').snapshotBudget(process.env.SNAPSHOT_BUDGET_MS);
  sdkStub.uploadFile = async args => { const result = await original(args); if (args.cloudPath.startsWith('print-files/order/')) tick += budget + 1; return result; };
  let result;
  try {
    result = await loadHandler('cloudfunctions/createOrder/index.js').main({ files: [baseFile({ uploadId: t.uploadId, name: 'slow.docx', pages: 1 })], pickupMode: 'pickup' });
  } finally { Date.now = realNow; sdkStub.uploadFile = original; }
  must(result.code !== 0 && CURRENT.collections.orders.length === 0, '最后一次 await 超预算也不能假成功');
});

await run('6.6 第二份文件抢占抛错：回滚第一份占用并保留重试能力', async () => {
  const ledger = loadHandler('cloudfunctions/fileLedger/index.js');
  const t1 = await trustedUpload(ledger, 'a.docx'), t2 = await trustedUpload(ledger, 'b.docx');
  let claimFailed = false;
  CURRENT.beforeQueryUpdate = async (name, q, data) => {
    if (name === 'fileUploads' && q._id === t2.uploadId && data.state === 'binding') { claimFailed = true; throw new Error('mock claim outage'); }
  };
  const result = await loadHandler('cloudfunctions/createOrder/index.js').main({ files: [baseFile({ uploadId: t1.uploadId, name: 'a.docx', pages: 1 }), baseFile({ uploadId: t2.uploadId, id: 'f2', name: 'b.docx', pages: 1 })], pickupMode: 'pickup' });
  must(claimFailed && result.code !== 0, '必须真正到达第二份文件的抢占失败');
  must(CURRENT.collections.fileUploads.every(r => r.state === 'uploaded'), '第一份文件不能卡在 binding');
  must([...CURRENT.files.keys()].every(id => !pathOf(id).startsWith('print-files/order/')), '抢占失败不能留下无台账快照');
});

await run('6.7 bound 的异目录对象也必须隔离，不能跳过路径核验', async () => {
  const f = seedFile(fid('avatars/private.png'), 'AVATAR');
  seedTrustedRow(f, 'bound', 9);
  await loadHandler('cloudfunctions/cleanupStorage/index.js').main({});
  must(CURRENT.files.has(f), 'bound 不能绕过目录及签发来源检查');
});

await run('6.8 未确认旧格式 cloudPath 不得用于删除任何对象', async () => {
  const ledger = loadHandler('cloudfunctions/fileLedger/index.js');
  await trustedUpload(ledger, 'hint.pdf');
  const f = seedFile(fid('avatars/victim.png'), 'AVATAR');
  CURRENT.collections.fileUploads.push({ _id: 'legacy-path', _openid: 'userA', cloudPath: pathOf(f), fileID: '', createdAt: new Date(Date.now() - 9 * DAY) });
  await loadHandler('cloudfunctions/cleanupStorage/index.js').main({});
  must(CURRENT.files.has(f), '旧行即使只有 cloudPath 也不可触发删除');
});


await run('6.9 旧集合即使伪造完整 state/cloudPath 也不能冒充可信资产', async () => {
  const f = seedFile(fid('print-files/pending/b-private.pdf'), 'B-PRIVATE');
  CURRENT.collections.pendingFiles.push({ _id: 'legacy-forged-all-fields', _openid: 'userA', state: 'uploaded', cloudPath: pathOf(f), fileID: f, createdAt: new Date(Date.now() - 9 * DAY) });
  const result = await loadHandler('cloudfunctions/createOrder/index.js').main({ files: [baseFile({ uploadId: 'legacy-forged-all-fields', name: 'b-private.docx', pages: 1 })], pickupMode: 'pickup' });
  must(result.code !== 0, '旧集合可任填的字段不构成服务端来源证明');
  await loadHandler('cloudfunctions/cleanupStorage/index.js').main({});
  must(CURRENT.files.has(f), '旧集合不可信记录不得触发对象删除');
});


await run('6.10 confirm 在下载 await 期间遇清理隔离：不能返回假成功', async () => {
  const ledger = loadHandler('cloudfunctions/fileLedger/index.js');
  const slot = await ledger.main({ action: 'reserve', fileName: 'paused.pdf' });
  const up = await sdkStub.uploadFile({ cloudPath: slot.cloudPath, fileContent: 'KEEP' });
  CURRENT.collections.fileUploads.find(r => r._id === slot.uploadId).createdAt = new Date(Date.now() - 9 * DAY);
  const original = sdkStub.downloadFile, entered = gate(), release = gate();
  sdkStub.downloadFile = async args => { const result = await original(args); entered.open(); await release.promise; return result; };
  let result;
  try {
    const confirming = ledger.main({ action: 'confirm', uploadId: slot.uploadId, fileID: up.fileID });
    await entered.promise;
    try { await loadHandler('cloudfunctions/cleanupStorage/index.js').main({}); } finally { release.open(); }
    result = await confirming;
  } finally { release.open(); sdkStub.downloadFile = original; }
  must(result.code !== 0, '不能根据旧 reserved 快照返回成功');
  must(CURRENT.collections.fileUploads.some(r => r._id === slot.uploadId && r.state === 'quarantined'), '保留隔离信息');
  must(CURRENT.files.has(up.fileID), '不丢实际上传对象');
});

await run('6.11 即使 SDK 能签出 URL，未实际上传的对象也不能 confirm', async () => {
  const ledger = loadHandler('cloudfunctions/fileLedger/index.js');
  const slot = await ledger.main({ action: 'reserve', fileName: 'absent.pdf' });
  const original = sdkStub.getTempFileURL;
  sdkStub.getTempFileURL = async ({ fileList }) => ({ fileList: fileList.map(fileID => ({ fileID, status: 0, tempFileURL: 'https://tmp.example/signed-but-missing' })) });
  let result;
  try { result = await ledger.main({ action: 'confirm', uploadId: slot.uploadId, fileID: fid(slot.cloudPath) }); }
  finally { sdkStub.getTempFileURL = original; }
  must(result.code !== 0, '签发 URL 不能替代实际可读性');
});

await run('6.12 回滚删除失败：快照有台账可追踪，保护窗口后可回收', async () => {
  const ledger = loadHandler('cloudfunctions/fileLedger/index.js');
  const a = await trustedUpload(ledger, 'a.docx', await docxBytes()), b = await trustedUpload(ledger, 'b.docx', await docxBytes());
  const original = sdkStub.uploadFile;
  let uploaded = 0;
  sdkStub.uploadFile = async args => {
    if (args.cloudPath.startsWith('print-files/order/')) {
      if (++uploaded === 2) throw new Error('mock second snapshot failure');
      const result = await original(args); CURRENT.failDelete.add(result.fileID); return result;
    }
    return original(args);
  };
  let result;
  try {
    result = await loadHandler('cloudfunctions/createOrder/index.js').main({ files: [baseFile({ uploadId: a.uploadId, name: 'a.docx', pages: 1 }), baseFile({ uploadId: b.uploadId, id: 'f2', name: 'b.docx', pages: 1 })], pickupMode: 'pickup' });
  } finally { sdkStub.uploadFile = original; }
  must(uploaded === 2, '必须实际尝试第二份快照并触发失败');
  must(result.code !== 0 && CURRENT.collections.orders.length === 0, '不创建半成功订单');
  const kept = CURRENT.collections.fileUploads.find(r => r._id === a.uploadId);
  must(kept.state === 'binding' && kept.snapshotFileID && CURRENT.files.has(kept.snapshotFileID), '回滚未确认的快照定位必须保留');
  kept.updatedAt = new Date(Date.now() - 30 * 60000);
  const snapshot = kept.snapshotFileID;
  CURRENT.failDelete.clear();
  await loadHandler('cloudfunctions/cleanupStorage/index.js').main({});
  must(!CURRENT.files.has(snapshot) && !CURRENT.collections.fileUploads.some(r => r._id === a.uploadId), '陈旧 binding 不能因创建未满 7 天而失去恢复');
});

await run('6.13 订单已提交但返回丢失：不能回滚或清掉订单材料', async () => {
  const t = await trustedUpload(loadHandler('cloudfunctions/fileLedger/index.js'), 'lost.docx', await docxBytes());
  CURRENT.loseOrderAddResponse = true;
  await loadHandler('cloudfunctions/createOrder/index.js').main({ files: [baseFile({ uploadId: t.uploadId, name: 'lost.docx', pages: 1 })], pickupMode: 'pickup' });
  must(CURRENT.collections.orders.length === 1, '桩已真实提交一单');
  const snapshot = CURRENT.collections.orders[0].files[0].fileID;
  must(CURRENT.files.has(snapshot), '未知提交结果不能触发材料回滚');
  const row = CURRENT.collections.fileUploads.find(r => r._id === t.uploadId);
  must(row && row.state === 'binding', '未知提交结果不能释放上传位再次下单');
  row.updatedAt = new Date(Date.now() - 30 * 60000);
  await loadHandler('cloudfunctions/cleanupStorage/index.js').main({});
  must(CURRENT.files.has(snapshot), '陈旧 binding 恢复仍保护已提交订单');
});

await run('6.14 无法查询订单引用：保留对象和失败重试信息', async () => {
  const t = await trustedUpload(loadHandler('cloudfunctions/fileLedger/index.js'), 'query.docx');
  CURRENT.collections.fileUploads.find(r => r._id === t.uploadId).createdAt = new Date(Date.now() - 9 * DAY);
  CURRENT.beforeQueryCount = async name => { if (name === 'orders') throw new Error('mock order query outage'); };
  const result = await loadHandler('cloudfunctions/cleanupStorage/index.js').main({});
  must(result.code === 0 && result.failed === 1, '本条回收失败应记录，不虚报删除');
  must(CURRENT.files.has(t.fileID), '无法证明无引用时不得删除');
  must(CURRENT.collections.fileUploads.some(r => r._id === t.uploadId && r.lastError), '失败台账保留');
});

await run('6.15 两个清理实例交错：同一对象只由取得清理权的实例处理', async () => {
  const t = await trustedUpload(loadHandler('cloudfunctions/fileLedger/index.js'), 'two-cleaners.docx');
  CURRENT.collections.fileUploads.find(r => r._id === t.uploadId).createdAt = new Date(Date.now() - 9 * DAY);
  const entered = gate(), release = gate();
  CURRENT.beforeQueryCount = async name => {
    if (name === 'orders') { CURRENT.beforeQueryCount = null; entered.open(); await release.promise; }
  };
  const original = sdkStub.deleteFile;
  let deletions = 0;
  sdkStub.deleteFile = async args => { if (args.fileList.includes(t.fileID)) deletions++; return original(args); };
  try {
    const handler = loadHandler('cloudfunctions/cleanupStorage/index.js');
    const first = handler.main({}); await entered.promise;
    try { await handler.main({}); } finally { release.open(); }
    await first;
  } finally { release.open(); sdkStub.deleteFile = original; }
  must(deletions === 1, '不能在另一个实例持有清理权时重复处理');
});

await run('6.16 删除响应对象不匹配：不清除当前台账', async () => {
  const t = await trustedUpload(loadHandler('cloudfunctions/fileLedger/index.js'), 'wrong-result.docx');
  CURRENT.collections.fileUploads.find(r => r._id === t.uploadId).createdAt = new Date(Date.now() - 9 * DAY);
  const original = sdkStub.deleteFile;
  sdkStub.deleteFile = async () => ({ fileList: [{ fileID: 'cloud://unrelated/object', status: 0 }] });
  let result;
  try { result = await loadHandler('cloudfunctions/cleanupStorage/index.js').main({}); }
  finally { sdkStub.deleteFile = original; }
  must(result.failed === 1 && CURRENT.collections.fileUploads.some(r => r._id === t.uploadId), '别的对象成功不证明本对象已删');
});

await run('6.17 已确认文件被删除后，重复 confirm 也不能假成功', async () => {
  const ledger = loadHandler('cloudfunctions/fileLedger/index.js');
  const t = await trustedUpload(ledger, 'reconfirm.pdf');
  CURRENT.files.delete(t.fileID);
  const result = await ledger.main({ action: 'confirm', uploadId: t.uploadId, fileID: t.fileID });
  must(result.code !== 0, '幂等分支也需要实际可读');
});


await run('6.18 同毫秒重复确认先胜出：旧扫描不能只凭相同 updatedAt 继续删除', async () => {
  const realNow = Date.now, tick = realNow();
  Date.now = () => tick;
  try {
    const ledger = loadHandler('cloudfunctions/fileLedger/index.js');
    const t = await trustedUpload(ledger, 'same-millisecond.pdf');
    CURRENT.collections.fileUploads.find(r => r._id === t.uploadId).createdAt = new Date(tick - 9 * DAY);
    const entered = gate(), release = gate();
    CURRENT.afterQueryGet = async (name, query) => {
      if (name === 'fileUploads' && query.createdAt) { CURRENT.afterQueryGet = null; entered.open(); await release.promise; }
    };
    const cleaning = loadHandler('cloudfunctions/cleanupStorage/index.js').main({});
    await entered.promise;
    let result;
    try { result = await ledger.main({ action: 'confirm', uploadId: t.uploadId, fileID: t.fileID }); }
    finally { release.open(); }
    await cleaning;
    must(result.code === 0 && CURRENT.files.has(t.fileID), '确认状态版本不能只依赖毫秒时间戳');
  } finally { Date.now = realNow; }
});

// ============================================================================
console.log('');
if (failures === 0) {
  console.log('ALL OK — 可信文件归属回归全部通过');
  process.exit(0);
} else {
  console.error(`FAILED — ${failures} 项未通过`);
  process.exit(1);
}
})().catch(err => { console.error(err); process.exit(1); });
