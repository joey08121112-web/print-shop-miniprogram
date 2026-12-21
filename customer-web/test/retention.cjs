const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { IDBFactory } = require('fake-indexeddb');
const Core = require('../core');
const Retention = require('../local-retention');
const now = Date.parse('2026-10-29T10:00:00+08:00');
const timestamp = hours => new Date(now - hours * 3600000).toISOString();
let passed = 0;
async function check(name, work) { await work(); passed++; console.log('PASS ' + name); }
function open(factory, name = 'retention-tests') {
  return new Promise((resolve, reject) => {
    const request = factory.open(name, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('orders', { keyPath: 'id' }).createIndex('requestId', 'requestId', { unique: true });
      request.result.createObjectStore('files', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result); request.onerror = reject;
  });
}
function seed(db, orders) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['orders', 'files'], 'readwrite');
    for (const order of orders) {
      tx.objectStore('orders').add(order);
      for (const file of order.files) tx.objectStore('files').add({ id: order.id + '/' + file.id,
        blob: new Blob(['synthetic test PDF']), uploadedAt: file.uploadedAt });
    }
    tx.oncomplete = resolve; tx.onabort = reject;
  });
}
function read(db, store, key) {
  return new Promise((resolve, reject) => {
    const request = db.transaction(store).objectStore(store).get(key);
    request.onsuccess = () => resolve(request.result); request.onerror = reject;
  });
}
function order(id, status, uploadedAt) {
  return { id, requestId: id, status, paymentStatus: 'confirmed', totalPriceCents: 105,
    customerName: '虚构测试同学', phone: '13800000000', createdAt: timestamp(1),
    receipts: [{ id: 'synthetic', amountCents: 105 }],
    files: [{ id: 'file', name: 'sample.pdf', pages: 5, copies: 1, color: false, doubleSided: true,
      printRange: '', uploadedAt }] };
}
async function main() {
  await check('上传成功后整 24 小时过期，不按午夜或订单创建时间', () => {
    const uploadedAt = '2026-10-28T23:50:00+08:00';
    assert.equal(Core.fileExpiresAt(uploadedAt), '2026-10-29T15:50:00.000Z');
    const expiry = Date.parse(Core.fileExpiresAt(uploadedAt));
    assert.equal(Core.fileExpired({ uploadedAt }, expiry - 1), false);
    assert.equal(Core.fileExpired({ uploadedAt }, expiry), true);
    assert.equal(Core.fileExpired({ uploadedAt, fileExpiresAt: '2099-01-01T00:00:00Z' }, expiry), true);
  });
  await check('修改规格、重新核价不会延长文件保存时间，过期文件不能报价', () => {
    const file = { id: 'file', name: 'sample.pdf', status: 'ready', pages: 5, copies: 1, color: false, doubleSided: true,
      printRange: '', uploadedAt: new Date(Date.now() - Core.FILE_RETENTION_MS - 1).toISOString() };
    assert.equal(Core.summarize([file], 'pickup').ready, false);
    assert.equal(Core.fileSpec(file).fileExpiresAt, Core.fileSpec({ ...file, copies: 2 }).fileExpiresAt);
  });
  await check('各种打印状态都按同一上传时间到期，文件删除但订单和收款记录保留', async () => {
    const db = await open(new IDBFactory());
    const originals = ['pending', 'processing', 'ready', 'delivered', 'cancelled'].map(status => order(status, status, timestamp(25)));
    await seed(db, originals);
    assert.equal((await Retention.cleanup(db, now)).expiredFiles, 5);
    for (const original of originals) {
      assert.equal(await read(db, 'files', original.id + '/file'), undefined);
      const saved = await read(db, 'orders', original.id);
      const { files, ...data } = saved, { files: oldFiles, ...oldData } = original;
      assert.deepEqual(data, oldData);
      assert.equal(files[0].storageStatus, 'expired');
      for (const [key, value] of Object.entries(oldFiles[0])) assert.deepEqual(files[0][key], value);
    }
    assert.equal((await Retention.cleanup(db, now)).expiredFiles, 0);
    db.close();
  });
  await check('同一订单的文件分别计时，23 小时文件保留、24 小时文件清理', async () => {
    const db = await open(new IDBFactory());
    const data = order('mixed', 'pending', timestamp(24));
    data.files.push({ ...data.files[0], id: 'newer', uploadedAt: timestamp(23) });
    await seed(db, [data]); await Retention.cleanup(db, now);
    assert.equal(await read(db, 'files', 'mixed/file'), undefined);
    assert((await read(db, 'files', 'mixed/newer')).blob);
    assert.equal((await read(db, 'orders', 'mixed')).files[1].storageStatus, undefined);
    db.close();
  });
  await check('旧本地体验记录按建单时间回退；日期不可确认时不猜测删除', async () => {
    const db = await open(new IDBFactory());
    const old = order('legacy', 'pending'); old.createdAt = timestamp(25);
    const invalid = order('invalid', 'pending'); invalid.createdAt = 'invalid';
    await seed(db, [old, invalid]); await Retention.cleanup(db, now);
    assert.equal(await read(db, 'files', 'legacy/file'), undefined);
    assert.equal((await read(db, 'orders', 'legacy')).files[0].retentionClock, 'legacyOrderCreatedAt');
    assert((await read(db, 'files', 'invalid/file')).blob);
    db.close();
  });
  await check('事务失败整体回滚，不把仍存在的文件标记成已删除', async () => {
    const db = await open(new IDBFactory());
    const original = order('rollback', 'processing', timestamp(25)); await seed(db, [original]);
    const wrapped = { transaction(...args) {
      const tx = db.transaction(...args), objectStore = tx.objectStore.bind(tx);
      tx.objectStore = name => {
        const store = objectStore(name);
        if (name === 'files') {
          const remove = store.delete.bind(store);
          store.delete = key => { const result = remove(key); result.addEventListener('success', () => tx.abort()); return result; };
        }
        return store;
      };
      return tx;
    } };
    await assert.rejects(Retention.cleanup(wrapped, now), /清理未完成/);
    assert((await read(db, 'files', 'rollback/file')).blob);
    assert.deepEqual(await read(db, 'orders', 'rollback'), original);
    db.close();
  });
  await check('实际文件读取入口先清理过期内容，订单查询仍返回金额和规格', async () => {
    const indexedDB = new IDBFactory(); const db = await open(indexedDB, 'milo-web-preview-v1');
    const original = order('read-expired', 'pending', new Date(Date.now() - 25 * 3600000).toISOString());
    await seed(db, [original]);
    const window = { MILO_CONFIG: { apiBase: '' } };
    const context = vm.createContext({ window, indexedDB, MiloWeb: Core, MiloLocalRetention: Retention });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../service.js'), 'utf8'), context);
    assert.equal(await window.MiloService.local.read('files', 'read-expired/file'), undefined);
    const history = await window.MiloService.local.list();
    assert.equal(history[0].totalPriceCents, 105);
    assert.equal(history[0].files[0].pages, 5);
    assert.equal(history[0].files[0].storageStatus, 'expired');
    db.close();
  });
  console.log(`${passed} retention checks passed. Isolated IndexedDB test data only; no cloud files touched.`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
