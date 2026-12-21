const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');
const Core = require('../core');
const { PDFDocument } = require('pdf-lib');
const { createServer } = require('../serve.cjs');
let passed = 0;
async function check(name, test) { await test(); passed++; console.log('PASS ' + name); }
async function inspect(bytes, extension) {
  let result;
  const self = { postMessage: value => { result = value; } };
  const context = vm.createContext({ self, Uint8Array, ArrayBuffer, setTimeout, clearTimeout, importScripts() {} });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../vendor/pdf-lib.min.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../pdf-worker.js'), 'utf8'), context);
  await self.onmessage({ data: { extension, bytes: Uint8Array.from(bytes).buffer } });
  return result;
}
async function main() {
  await check('网页与现有项目逐字复用同一套计价规则', () => assert.equal(fs.readFileSync(path.join(__dirname, '../quote.js'), 'utf8'), fs.readFileSync(path.join(__dirname, '../../shared/quote.js'), 'utf8')));
  const file = { id: 'test', name: 'sample.pdf', pages: 5, copies: 1, color: false, doubleSided: true, printRange: '', status: 'ready' };
  await check('黑白双面奇数页按两张双面加一页单面计算', () => assert.equal(Core.summarize([file], 'pickup').totalPriceCents, 105));
  await check('份数、彩色、范围合并计算', () => assert.equal(Core.summarize([{ ...file, color: true, copies: 2, printRange: '1-3,3-5' }], 'pickup').totalPriceCents, 420));
  await check('每份文件独立起印，不把两份尾页拼成一张双面', () => assert.equal(Core.summarize([{ ...file, pages: 1 }, { ...file, pages: 1 }], 'pickup').totalPriceCents, 50));
  await check('满十元免配送，不满加一元', () => {
    assert.equal(Core.summarize([file], 'delivery').totalPriceCents, 205);
    assert.equal(Core.summarize([{ ...file, pages: 40, doubleSided: false }], 'delivery').deliveryFeeCents, 0);
  });
  await check('范围越界、非整数份数、未处理文件均阻止报价', () => {
    for (const patch of [{ printRange: '1-6' }, { copies: '1.5' }, { copies: '' }, { pages: null }, { status: 'failed' }, { status: 'processing' }]) assert.equal(Core.summarize([{ ...file, ...patch }], 'pickup').ready, false);
  });
  await check('文件类型、空文件、大小、文件数量校验', () => {
    for (const item of [{ name: 'bad.exe', size: 10 }, { name: 'blank.pdf', size: 0 }, { name: 'large.pdf', size: Core.MAX_BYTES + 1 }]) assert.throws(() => Core.validateFile(item, 0));
    assert.throws(() => Core.validateFile({ name: 'ok.pdf', size: 100 }, 20));
    Core.validateFile({ name: '文件.PDF', size: 100 }, 0);
  });
  const now = Date.parse('2026-10-28T21:59:00+08:00');
  const values = Core.slots(now);
  const details = { customerName: '测试同学', phone: '13800000000', pickupMode: 'pickup', pickupAt: values[0], address: '', remark: '' };
  await check('北京时间预约在未来七天的营业时段，午夜跨日正确', () => {
    assert.equal(values[0], '2026-10-28T22:00:00+08:00');
    assert.equal(values[1], '2026-10-29T08:00:00+08:00');
    assert(values.every(v => Date.parse(v) > now && Date.parse(v) <= now + 7 * 86400000));
    assert.equal(Core.validateDetails(details, now).pickupTimezone, 'Asia/Shanghai');
    assert.throws(() => Core.validateDetails({ ...details, pickupAt: '2026-10-28T08:00:00+08:00' }, now));
  });
  await check('称呼、电话、配送地址必须完整', () => {
    for (const patch of [{ customerName: '  ' }, { phone: '123' }, { pickupMode: 'delivery', address: '' }]) assert.throws(() => Core.validateDetails({ ...details, ...patch }, now));
  });
  const pdf = await PDFDocument.create(); for (let i = 0; i < 5; i++) pdf.addPage();
  const pdfBytes = await pdf.save();
  await check('实际解析五页 PDF 内容，保留可预览打印文件', async () => {
    const result = await inspect(pdfBytes, 'pdf');
    assert.equal(result.pages, 5); assert.equal((await PDFDocument.load(result.bytes)).getPageCount(), 5);
  });
  await check('图片生成一页 A4 PDF，不以扩展名虚构页数', async () => {
    const image = fs.readFileSync(path.join(__dirname, '../paper-mark.png'));
    const result = await inspect(image, 'png'); assert.equal(result.pages, 1);
    const doc = await PDFDocument.load(result.bytes);
    assert.equal(doc.getPage(0).getWidth(), 595.28);
    assert.equal(doc.getPage(0).getHeight(), 841.89);
    assert((await inspect(Buffer.from('not an image'), 'png')).error);
  });
  await check('损坏 PDF 和空白无页 PDF 不进入计价', async () => {
    assert((await inspect(Buffer.from('invalid pdf'), 'pdf')).error);
    const empty = await PDFDocument.create();
    assert((await inspect(await empty.save({ addDefaultPage: false }), 'pdf')).error);
  });
  await check('apiBase 配错时页面显示可见错误而非静默空壳', () => {
    const banner = { textContent: '', hidden: true };
    const sandbox = { URL, console, setTimeout, clearTimeout, location: { origin: 'https://shop.example' },
      document: { getElementById: id => id === 'globalError' ? banner : { textContent: '', hidden: true } } };
    vm.createContext(sandbox); sandbox.window = sandbox;
    sandbox.MILO_CONFIG = { apiBase: 'https://evil.example/api' };
    assert.doesNotThrow(() => vm.runInContext(fs.readFileSync(path.join(__dirname, '../service.js'), 'utf8'), sandbox), 'service 不应在加载期抛错');
    assert.equal(typeof sandbox.MiloService, 'object', '应正常导出 MiloService');
    assert(sandbox.MiloService.configError, '应记录配置错误供页面展示');
    sandbox.MiloWeb = {};
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8'), sandbox);
    assert.equal(banner.hidden, false, '应显示全局错误横幅');
    assert(banner.textContent.length > 0, '横幅应有可读提示');
  });
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const base = 'http://127.0.0.1:' + server.address().port;
    await check('预览只服务公开页面和资源，不暴露源码目录及配置文件', async () => {
      for (const target of ['/', '/app.js', '/core.js', '/local-retention.js', '/pdf-worker.js', '/vendor/pdf-lib.min.js', '/admin-preview.html', '/fonts/noto-serif-sc.woff2', '/fonts/lora.woff2']) assert.equal((await fetch(base + target)).status, 200);
      for (const target of ['/README.md', '/test/run.cjs', '/serve.cjs', '/.env', '/package.json', '/api/orders', '/%2e%2e%2fapp.js']) assert.equal((await fetch(base + target)).status, 404);
      assert.equal((await fetch(base + '/', { method: 'POST' })).status, 404);
      const head = await fetch(base + '/', { method: 'HEAD' }); assert.equal(head.status, 200); assert.equal(await head.text(), '');
    });
  } finally { server.close(); }
  const fixture = path.join(__dirname, 'sample-five-pages.pdf');
  fs.writeFileSync(fixture, pdfBytes);
  console.log(`${passed} checks passed. Synthetic browser fixture: ${fixture}`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
