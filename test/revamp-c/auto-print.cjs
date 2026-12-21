const assert = require('node:assert/strict');
const { client, readLimited, MAX_BYTES } = require('../../print-helper/auto-print.cjs');
(async () => {
  let failed = 0;
  const test = async (n, f) => { try { await f(); console.log('PASS', n); } catch (e) { failed++; console.error('FAIL', n, e.message); } };
  await test('下载声明体积超上限立即拒绝，不缓冲 body', async () => {
    const config = { server: 'https://shop.example', token: 'x'.repeat(43) };
    let buffered = false;
    const api = client(config, async () => ({ ok: true, headers: { get: k => k === 'content-length' ? String(MAX_BYTES + 1) : null },
      body: { getReader() { buffered = true; throw Error('不应读取 body'); } },
      arrayBuffer() { buffered = true; return Promise.resolve(new ArrayBuffer(0)); } }));
    await assert.rejects(api('/api/printer/jobs/j/files/u'), /体积上限/);
    assert.equal(buffered, false, '超限时不应缓冲文件内容');
  });
  await test('流式读取累计超上限即中断', async () => {
    const chunks = [Buffer.alloc(8), Buffer.alloc(8)]; let i = 0;
    const res = { headers: { get: () => null }, body: { getReader() { return { read: async () => i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }, cancel: async () => {} }; } } };
    await assert.rejects(readLimited(res, 10), /体积上限/);
  });
  await test('正常小文件完整读回', async () => {
    const data = Buffer.from('%PDF-1.4 test');
    const res = { headers: { get: () => String(data.length) }, body: { getReader() { let done = false; return { read: async () => done ? { done: true } : (done = true, { done: false, value: data }), cancel: async () => {} }; } } };
    assert.deepEqual(await readLimited(res, 100), data);
  });
  console.log(failed ? `${failed} failed` : 'auto-print download cap OK');
  process.exitCode = failed ? 1 : 0;
})();