// suoyin 纯逻辑层 + 页面交互 + 首页交接回归测试（npm run test:suoyin）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const JSZip = require('jszip');

const L = require('../../utils/suoyin/layout.js');
const D = require('../../utils/suoyin/docx.js');
const FI = require('../../utils/suoyin/file-import.js');
const { load, event } = require('../parallel-b/harness.cjs');

const ROOT = path.resolve(__dirname, '../..');
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const stripWs = (s) => String(s).replace(/\s+/g, '');

function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const resolver = L.createResolver();

function layoutJoin(text, cfg) {
  const r = L.layout(text, cfg, resolver);
  assert.equal(r.complete, true, 'layout 应完整排下（未截断）');
  return r.pages.flatMap((p) => p.cols.flat()).join('');
}

function assertLossless(original, cfg, tag) {
  const t = L.normalizeText(original);
  const joined = layoutJoin(t, cfg);
  assert.equal(L.countChars(joined), L.countChars(t), `${tag}: 非空白字符计数应相等`);
  assert.equal(stripWs(joined), stripWs(t), `${tag}: 去空白后应逐一相等`);
}

function lineWidthEm(line) {
  let w = 0;
  for (const ch of line) w += resolver(ch);
  return w;
}

/* ---------------------------------------------------------------- 无损性 */

test('无损性：中文 / 英文 / 混排（含 \\n、\\t）逐栏拼接与原文一致', () => {
  const cn = '一去二三里，烟村四五家。亭台六七座，八九十枝花。'.repeat(20);
  const en = 'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. '.repeat(15);
  const mixed = '第一章 概述\n\t要点 1：确认到账后才能开印（服务端强制）。\n' +
    '价目：黑白单面 ¥0.30/张、双面 ¥0.30/张；彩色 ¥0.40/张。\n' +
    'English mixed with 中文 and digits 0123456789, punct ".,;:!?" —— 破折号与省略号……\t制表符结尾';
  for (const [tag, text] of [['中文', cn], ['英文', en], ['混排', mixed]]) {
    assertLossless(text, { ...L.DEFAULT_CFG }, tag);
  }
  assertLossless('行一\r\n行二\u00a0行三', { ...L.DEFAULT_CFG }, 'CRLF/nbsp');
});

test('无损性：6 万字符大文本不丢字', () => {
  const unit = '缩印测试段落：中文English123，标点。，！？；：引号"双引号——……';
  const text = unit.repeat(Math.ceil(60000 / unit.length)).slice(0, 60000);
  assert.ok(text.length === 60000);
  const t = L.normalizeText(text);
  const joined = layoutJoin(t, { ...L.DEFAULT_CFG });
  assert.equal(L.countChars(joined), L.countChars(t), '非空白字符计数应相等（60000）');
  assert.equal(stripWs(joined), stripWs(t), '去空白后应逐一相等');
});

/* ---------------------------------------------------------------- 几何 */

test('geometry：默认配置各字段为有限正数，行/字容量为正整数', () => {
  const g = L.geometry({ ...L.DEFAULT_CFG });
  for (const key of ['marginPx', 'fsPx', 'lhPx', 'gapPx', 'colW', 'colH', 'contentW', 'perPage']) {
    assert.ok(Number.isFinite(g[key]) && g[key] > 0, `${key} 应为有限正数，得到 ${g[key]}`);
  }
  for (const key of ['maxLines', 'charsPerLine']) {
    assert.ok(Number.isInteger(g[key]) && g[key] >= 1, `${key} 应为 >=1 的整数`);
  }
});

test('geometry：LIMITS 极值组合（fs/lh/margin/cols/gap 各取两端）不抛异常且字段合法', () => {
  for (const fs of L.LIMITS.fs) {
    for (const lh of L.LIMITS.lh) {
      for (const margin of L.LIMITS.margin) {
        for (const cols of L.LIMITS.cols) {
          for (const gap of L.LIMITS.gap) {
            const cfg = L.normalizeCfg({ fs, lh, margin, cols, gap });
            const g = L.geometry(cfg);
            assert.ok(Number.isFinite(g.gapPx) && g.gapPx >= 0);
            for (const key of ['marginPx', 'fsPx', 'lhPx', 'colW', 'colH', 'contentW', 'perPage']) {
              assert.ok(Number.isFinite(g[key]) && g[key] > 0);
            }
          }
        }
      }
    }
  }
});

/* ---------------------------------------------------------------- 断行 */

test('断行：超长单词（2000 个字母）被硬断，不死循环、不丢字符', () => {
  const t0 = Date.now();
  const cfg = { ...L.DEFAULT_CFG };
  const geo = L.geometry(cfg);
  const lines = L.wrapLines('A'.repeat(2000), geo, resolver);
  assert.ok(Date.now() - t0 < 3000, '不应死循环（3 秒内完成）');
  assert.equal(lines.join('').length, 2000, '硬断后字符数不变');
  for (const line of lines) {
    if (line.length > 1) {
      assert.ok(lineWidthEm(line) * geo.fsPx <= geo.colW + 0.015 + 1e-9, '每行宽度不超容差');
    }
  }
});

test('断行：超长 URL + 中文混排可终止且无损', () => {
  const text = L.normalizeText('参考资料：https://example.com/very/long/path/' + 'a'.repeat(1500) +
    '?q=' + encodeURIComponent('查询') + '；以上是链接，后接中文结论：打印前必须确认到账。');
  assertLossless(text, { ...L.DEFAULT_CFG }, 'URL混排');
});

test('断行：全角/半角混排每行宽度不超列宽容差（现实配置）', () => {
  const mixed = '全角字符宽度为一整em，半角 ilI.,:;|! 很窄，mwMW 较宽，数字 09876 与大写 ABCDEFG 混在一起。' +
    'ＡＢＣ全角字母＋半角abc，行宽校验不应超限。';
  for (const cfg of [
    { ...L.DEFAULT_CFG },
    { ...L.DEFAULT_CFG, fs: 8, lh: 9.6, margin: 1, cols: 3, gap: 2 },
    { ...L.DEFAULT_CFG, fs: 3, lh: 3.5, margin: 2, cols: 12, gap: 1 },
  ]) {
    const geo = L.geometry(cfg);
    const lines = L.wrapLines(L.normalizeText(mixed), geo, resolver);
    for (const line of lines) {
      const px = lineWidthEm(line) * geo.fsPx;
      assert.ok(px <= geo.colW + 0.015 + 1e-9, `行宽 ${px.toFixed(3)} 超过列宽 ${geo.colW.toFixed(3)}`);
    }
  }
});

/* ---------------------------------------------------------------- autoFit */

test('autoFit：装得下时早停（字号不缩、单页装下）', () => {
  const text = L.normalizeText('短文本'.repeat(80));
  const base = { ...L.DEFAULT_CFG };
  const r = L.autoFit(text, base, resolver, 1);
  assert.equal(r.fitted, true);
  assert.equal(r.shrunk, false);
  assert.equal(r.cfg.fs, base.fs);
  assert.equal(r.pages.length, 1);
  assert.equal(stripWs(r.pages[0].cols.flat().join('')), stripWs(text));
});

test('autoFit：超一页一点 → 恰好缩到 4.5pt 且 fitted（半磅步进）', () => {
  const base = { ...L.DEFAULT_CFG };
  const cap5 = L.geometry(base).perPage;
  const cfg45 = L.normalizeCfg({ ...base, fs: 4.5, lh: Math.round((5.8 / 5) * 4.5 * 10) / 10 });
  const cap45 = L.geometry(cfg45).perPage;
  assert.ok(cap45 > cap5);
  const text = '印'.repeat(cap5 + 1);
  assert.ok(L.countChars(text) <= cap45);
  const r = L.autoFit(text, base, resolver, 1);
  assert.equal(r.fitted, true);
  assert.equal(r.shrunk, true);
  assert.equal(r.minLimited, false);
  assert.equal(r.cfg.fs, 4.5);
  assert.equal(r.pages.length, 1);
});

test('autoFit：超小字号容量也装不下 → 落到 MIN_AUTO_FS 并标记 minLimited', () => {
  const base = { ...L.DEFAULT_CFG };
  const minCfg = L.normalizeCfg({ ...base, fs: L.MIN_AUTO_FS, lh: Math.round((5.8 / 5) * L.MIN_AUTO_FS * 10) / 10 });
  const capMin = L.geometry(minCfg).perPage;
  const text = '印'.repeat(capMin + 1);
  const t0 = Date.now();
  const r = L.autoFit(text, base, resolver, 1);
  assert.ok(Date.now() - t0 < 10000);
  assert.equal(r.fitted, false);
  assert.equal(r.minLimited, true);
  assert.equal(r.cfg.fs, L.MIN_AUTO_FS);
  assert.ok(r.pages.length >= 2);
  assert.equal(
    stripWs(r.pages.flatMap((p) => p.cols.flat()).join('')),
    stripWs(L.normalizeText(text))
  );
});

test('autoFit 回归：即使传入畸形 base（lh < fs），行距也绝不低于当前字号与 LIMITS.lh[0]', () => {
  const weirdBase = { ...L.DEFAULT_CFG, fs: 10, lh: 5.8 };
  const r = L.autoFit('测试文字'.repeat(2000), weirdBase, resolver, 1);
  assert.ok(r.cfg.lh >= r.cfg.fs, `lh=${r.cfg.lh} 应 >= fs=${r.cfg.fs}`);
  assert.ok(r.cfg.lh >= L.LIMITS.lh[0], `lh=${r.cfg.lh} 应 >= ${L.LIMITS.lh[0]}`);
});

/* ---------------------------------------------------------------- docx 生成 */

test('docx：buildDocx 返回 Uint8Array，6 个 part 齐全，按段落输出 <w:p> 不再使用软回车拉散短行', async () => {
  const text = '第一章 导论\n第二段 & < > " \' 特殊符号\t制表符后的内容\nΩ₁ 与 emoji 😀 与全角（）【】';
  const cfg = { ...L.DEFAULT_CFG };
  const bytes = D.buildDocx(text, cfg);
  assert.ok(bytes instanceof Uint8Array);
  assert.ok(bytes.length > 0);

  const zip = await JSZip.loadAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const names = Object.keys(zip.files).sort();
  assert.deepEqual(names, [
    '[Content_Types].xml',
    '_rels/.rels',
    'word/_rels/document.xml.rels',
    'word/document.xml',
    'word/settings.xml',
    'word/styles.xml',
  ].sort());

  const doc = await zip.file('word/document.xml').async('string');
  assert.ok(doc.includes('<w:cols w:num="6"'));
  assert.ok(doc.includes('w:lineRule="exact"'));
  assert.ok(doc.includes('<w:pgSz w:w="11906" w:h="16838"/>'));
  assert.equal(doc.includes('<w:br/>'), false, '段落间必须使用独立 <w:p>，不能用 <w:br/> 导致两端对齐拉散短行');
  assert.equal((doc.match(/<w:p>/g) || []).length, 3, '3 行文本应生成 3 个独立 <w:p> 段落');

  const settings = await zip.file('word/settings.xml').async('string');
  assert.ok(settings.includes('<w:doNotExpandShiftReturn/>'));

  const back = FI.extractDocxText(bytes);
  assert.equal(stripWs(back), stripWs(text));
});

test('docx：换行、空行与制表符经独立 <w:p> / <w:tab/> 往返后逐字（含空白）保留', () => {
  const text = '第一行\n第二行\t带制表符\n\n第三段';
  const bytes = D.buildDocx(text, { ...L.DEFAULT_CFG });
  const back = FI.extractDocxText(bytes);
  assert.equal(back, text);
});

test('docx 回归：buildDocx 传入 lh < fs 时自动兜底 lineTwips >= fs，避免导出切字文档', async () => {
  const bytes = D.buildDocx('字行不重叠测试', { ...L.DEFAULT_CFG, fs: 9, lh: 5.8 });
  const zip = await JSZip.loadAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const doc = await zip.file('word/document.xml').async('string');
  assert.ok(doc.includes('w:line="180"'), '9pt 字号时行距 twips 至少应为 9*20=180');
});

/* ---------------------------------------------------------------- file-import */

test('file-import：.txt UTF-8 提取正确', () => {
  const src = '中文第一行\nEnglish second line\t带制表符';
  const r = FI.extractFileText('notes.txt', Buffer.from(src, 'utf8'));
  assert.deepEqual(r, { text: src, format: 'text' });
});

test('file-import：.txt UTF-16 BOM（LE/BE）提取正确，BOM 被剥掉', () => {
  const src = '中文第一行\nsecond 😀 ok';
  const le = FI.extractFileText('a.txt', Buffer.from('\ufeff' + src, 'utf16le'));
  assert.equal(le.text, src);
  const be = Buffer.from('\ufeff' + src, 'utf16le').swap16();
  const rbe = FI.extractFileText('a.txt', be);
  assert.equal(rbe.text, src);
});

test('file-import 回归：GBK 编码 .txt 能自动解码（或明确报错，绝不静默输出乱码）', () => {
  // GBK 编码的「中文测试」: D6 D0 CE C4 B2 E2 CA D4
  const gbkBytes = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]);
  assert.equal(FI.isValidUtf8(gbkBytes), false);
  const r = FI.extractFileText('gbk-notes.txt', gbkBytes);
  assert.equal(r.text, '中文测试');
  assert.equal(r.text.includes('\ufffd'), false);
});

test('file-import：.md 提取正确', () => {
  const src = '# 标题\n- 项目一\n- 项目二';
  const r = FI.extractFileText('README.md', Buffer.from(src, 'utf8'));
  assert.deepEqual(r, { text: src, format: 'text' });
});

test('file-import：.docx 提取段落 / 制表符 / 软换行 / 表格单元格，忽略删除修订与 mc:Fallback 重复内容', async () => {
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>' +
    '<w:p><w:r><w:t>第一段 &amp; &lt;标签&gt; &quot;引号&quot;</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>tab前</w:t></w:r><w:tab/><w:r><w:t>tab后</w:t><w:br/><w:t>软换行</w:t></w:r></w:p>' +
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>单元格A</w:t></w:r></w:p></w:tc>' +
    '<w:tc><w:p><w:r><w:t>单元格B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
    '<w:p><mc:AlternateContent><mc:Choice><w:r><w:t>文本框内容</w:t></w:r></mc:Choice><mc:Fallback><w:r><w:t>文本框内容</w:t></w:r></mc:Fallback></mc:AlternateContent></w:p>' +
    '<w:p><w:del><w:r><w:delText>被删除不出现</w:delText></w:r></w:del><w:r><w:t>保留</w:t></w:r></w:p>' +
    '</w:body></w:document>';
  const zip = new JSZip();
  zip.file('word/document.xml', xml);
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'STORE' });
  const r = FI.extractFileText('试卷.docx', bytes);
  assert.equal(r.format, 'docx');
  assert.equal(r.text, '第一段 & <标签> "引号"\ntab前\ttab后\n软换行\n单元格A\n单元格B\n文本框内容\n保留');
});

test('file-import：.doc / .pdf / 未知后缀给明确报错文案', () => {
  assert.throws(() => FI.extractFileText('老文档.doc', Buffer.from('x')),
    (e) => e.message.includes('.doc') && e.message.includes('另存为'));
  assert.throws(() => FI.extractFileText('扫描件.pdf', Buffer.from('%PDF-1.4')),
    (e) => e.message.includes('.docx'));
  assert.throws(() => FI.extractFileText('图片.png', Buffer.from('x')),
    (e) => e.message.includes('.docx / .txt / .md'));
});

test('file-import：导出的 docx 也能被 extractFileText 识别（按文件名分流）', () => {
  const text = '导出再导入验证\n第二行\t制表符';
  const bytes = D.buildDocx(text, { ...L.DEFAULT_CFG });
  const r = FI.extractFileText('讲义.docx', bytes);
  assert.equal(r.format, 'docx');
  assert.equal(stripWs(r.text), stripWs(text));
});

test('file-import：辅助函数（fileExtension / documentXmlToText，含实体解码）行为正确', () => {
  assert.equal(FI.fileExtension('a/b/c.DOCX'), 'docx');
  assert.equal(FI.fileExtension('无后缀'), '');
  assert.equal(
    FI.documentXmlToText('<w:t>&amp;&lt;&gt;&quot;&apos;&#x4e2d;&#25991;</w:t>'),
    '&<>"\'中文'
  );
  assert.equal(FI.documentXmlToText('<w:t>&#x110000;</w:t>'), '');
  assert.equal(FI.documentXmlToText('<w:p><w:t>甲</w:t></w:p><w:p><w:tab/><w:t>乙</w:t></w:p>'), '甲\n\t乙\n');
});

/* ---------------------------------------------------------------- 页面交互与底栏集成回归 */

test('页面回归：放大编辑同步最新输入、调大字号自动抬高行距、清空与底栏隐藏正常', () => {
  const tabs = { data: { hidden: false }, updateTabBar() {}, setData(d) { Object.assign(this.data, d); } };
  const { instance: p } = load('pages/suoyin/suoyin.js', {
    getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844 }),
    createSelectorQuery: () => {
      const q = { in() { return q; }, select() { return q; }, fields() { return q; }, boundingClientRect() { return q; }, exec(cb) { if (cb) cb([]); } };
      return q;
    },
    nextTick: (cb) => cb && cb(),
  });
  p.getTabBar = () => tabs;
  p.onLoad();
  p.onShow();

  // Bug 3 回归：输入后点「放大编辑」必须带入最新文字，且改完关闭同步回主框
  p.onInput({ detail: { value: '刚粘贴的马原重点' } });
  assert.equal(p.data.hasRawText, true);
  p.onOpenEditor();
  assert.equal(p.data.editorOpen, true);
  assert.equal(p.data.text, '刚粘贴的马原重点', '放大编辑必须同步最新 rawText');
  assert.equal(tabs.data.hidden, true, '打开放大编辑时底栏应隐藏');

  p.onInput({ detail: { value: '放大框里改完的重点' } });
  p.onCloseEditor();
  assert.equal(p.data.editorOpen, false);
  assert.equal(p.data.text, '放大框里改完的重点', '关闭放大编辑后主输入框必须同步');
  assert.equal(tabs.data.hidden, false, '关闭放大编辑后底栏应恢复');

  // Bug 4 回归：把字号调大到 8pt 时，行距自动抬高不小于字号；再点行距-不能低于字号
  for (let i = 0; i < 6; i += 1) {
    p.onStepTap(event({ key: 'fs', dir: 'plus' }));
  }
  assert.equal(p.base.fs, 8);
  assert.ok(p.base.lh >= 8, `字号 8pt 时行距应自动抬高 >= 8，实际 ${p.base.lh}`);
  for (let i = 0; i < 30; i += 1) {
    p.onStepTap(event({ key: 'lh', dir: 'minus' }));
  }
  assert.equal(p.base.lh, 8, '行距下限不得低于当前字号');
  assert.equal(p.data.lhAtMin, true);

  // Bug 6 回归：清空短文本直接清空
  p.onClearText();
  assert.equal(p.data.text, '');
  assert.equal(p.data.hasRawText, false);
  assert.equal(p.data.charCount, '0');
  p.onUnload();
});

test('样式与底栏静态回归：无未定义 --milo-bg、弹窗层级高于底栏、点空白处关闭有效、Dock 含缩印且 5 项适配', () => {
  const wxss = fs.readFileSync(path.join(ROOT, 'pages/suoyin/suoyin.wxss'), 'utf8');
  assert.equal(wxss.includes('var(--milo-bg)'), false, '禁止使用未定义的 --milo-bg');
  assert.ok(wxss.includes('var(--milo-background)'), '应使用标准变量 --milo-background');
  assert.match(wxss, /\.sy-fullmask[\s\S]*z-index:\s*1800/, '全屏弹窗层级应高于 fixed-bar(800) 与 tab-bar(999)');

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/suoyin/suoyin.wxml'), 'utf8');
  assert.ok(wxml.includes('class="milo with-tabs suoyin"'), '缩印页作为底栏 Tab 必须带 with-tabs');
  assert.ok(wxml.includes('<view class="sy-fullbody">'), '全屏预览空白容器不得 catchtap 拦死点击关闭');
  assert.ok(wxml.includes('纸面 {{fsLabel}} pt'), '全屏提示应动态显示当前字号');

  const appJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  assert.deepEqual(appJson.tabBar.list.map((t) => t.text), ['打印', '缩印', '记录', '我的']);
  assert.ok(fs.existsSync(path.join(ROOT, 'images/ui/tab-suoyin.png')), '底栏缩印图标应存在');

  const dockCss = fs.readFileSync(path.join(ROOT, 'components/milo-ui/dock.wxss'), 'utf8');
  assert.match(dockCss, /\.tab-dock\.is-five/);
  assert.equal(/transition|animation/.test(dockCss), false);
});

test('首页交接回归：即使首页选过「彩色作品」，缩印交接仍默认黑白双面并加入打印队列', () => {
  const uploaded = [];
  const { instance: home, app } = load('pages/home/home.js', {
    cloud: { callFunction: async () => ({ result: { open: true } }) },
  });
  home._uploadAndDetect = (f) => { uploaded.push(f); };
  home.setData({ selectedPreset: 'color' });
  app.globalData.suoyinHandoff = {
    filePath: '/usr/suoyin-1.docx',
    fileName: '缩印_20261219-0010.docx',
    size: 4096,
  };
  home.onShow();
  assert.equal(app.globalData.suoyinHandoff, null, '交接消费后必须清空防止重复加入');
  assert.equal(home.data.files.length, 1);
  assert.equal(home.data.files[0].name, '缩印_20261219-0010.docx');
  assert.equal(home.data.files[0].color, false, '缩印纯黑文档默认黑白');
  assert.equal(home.data.files[0].doubleSided, true, '缩印文档默认双面');
  assert.equal(uploaded.length, 1);
});

test('导出文件回归：调用 shareFileMessage 转发 docx，取消时不弹窗，失败或不支持时回退 openDocument', () => {
  const flush = (timers) => {
    for (const [id, cb] of [...timers.entries()]) {
      timers.delete(id);
      cb();
    }
  };
  const makePage = (overrides) => {
    const written = [];
    const { instance: p, app, timers } = load('pages/suoyin/suoyin.js', {
      env: { USER_DATA_PATH: '/usr' },
      getFileSystemManager: () => ({
        readdirSync: () => [],
        writeFile: ({ filePath, data, success }) => { written.push({ filePath, size: data.byteLength }); success(); },
        statSync: (fp) => ({ size: written.find((x) => x.filePath === fp)?.size || 0 }),
      }),
      ...overrides,
    });
    p.onLoad();
    p.normalizedText = '导出测试正文';
    p.layoutInfo = { cfg: { ...L.DEFAULT_CFG } };
    p.pages = [{ cols: [['导出测试正文']] }];
    p.dirty = false;
    p.flushIfDirty = () => {};
    return { p, app, timers, written };
  };

  // 1) 正常转发
  const shared = [];
  const opened1 = [];
  const c1 = makePage({
    shareFileMessage: (opts) => { shared.push(opts); opts.success(); },
    openDocument: (opts) => { opened1.push(opts); opts.success(); },
  });
  c1.p.onExportTap();
  flush(c1.timers);
  assert.equal(shared.length, 1);
  assert.match(shared[0].fileName, /^缩印_\d{8}-\d{4}\.docx$/);
  assert.ok(shared[0].filePath.endsWith('.docx'));
  assert.ok(c1.written[0].size > 100, '应生成非空 docx 字节');
  assert.equal(opened1.length, 0);
  assert.equal(c1.p.data.exporting, false);

  // 2) 用户取消不触发回退
  const opened2 = [];
  const c2 = makePage({
    shareFileMessage: (opts) => { opts.fail({ errMsg: 'shareFileMessage:fail cancel' }); },
    openDocument: (opts) => { opened2.push(opts); opts.success(); },
  });
  c2.p.onExportTap();
  flush(c2.timers);
  assert.equal(opened2.length, 0, '用户取消不得误弹 openDocument');
  assert.equal(c2.p.data.exporting, false);

  // 3) 转发失败回退 openDocument({ fileType: 'docx', showMenu: true })
  const opened3 = [];
  const c3 = makePage({
    shareFileMessage: (opts) => { opts.fail({ errMsg: 'shareFileMessage:fail not supported' }); },
    openDocument: (opts) => { opened3.push(opts); opts.success(); },
  });
  c3.p.onExportTap();
  flush(c3.timers);
  assert.equal(opened3.length, 1);
  assert.equal(opened3[0].fileType, 'docx');
  assert.equal(opened3[0].showMenu, true);
  assert.equal(c3.p.data.exporting, false);

  // 4) 去打印交接保持原逻辑
  let switched = '';
  const c4 = makePage({ switchTab: (opts) => { switched = opts.url; } });
  c4.p.onPrintTap();
  flush(c4.timers);
  assert.equal(switched, '/pages/home/home');
  assert.ok(c4.app.globalData.suoyinHandoff && c4.app.globalData.suoyinHandoff.fileName.endsWith('.docx'));
  assert.equal(c4.p.data.printing, false);
});

/* ---------------------------------------------------------------- 模糊测试 */

const CJK = '中文缩印测试段落：校园宿舍自助打印，确认到账后才能开印，页数以最终PDF实际内容为准。';
const EN = 'the quick brown fox jumps over a lazy dog while printing pages quickly ';
const URLCHUNK = 'see https://example.com/a/very/long/path/segment?q=参数#锚点 ';
const EMOJI = '标题Ⓐ突出 Ω₁ ∑ π → ✔ 😀 （全角括号）【方头】——……· ';

function fuzzText(kind, rnd) {
  const n = 200 + Math.floor(rnd() * 2500);
  let s = '';
  switch (kind) {
    case 0:
      while (s.length < n) s += CJK.slice(0, 10 + Math.floor(rnd() * (CJK.length - 10)));
      break;
    case 1:
      while (s.length < n) s += EN.slice(0, 8 + Math.floor(rnd() * (EN.length - 8)));
      break;
    case 2:
      while (s.length < n) s += (rnd() < 0.5 ? CJK : EN).slice(0, 6 + Math.floor(rnd() * 20)) + Math.floor(rnd() * 1000);
      break;
    case 3:
      while (s.length < n) {
        s += CJK.slice(0, 5 + Math.floor(rnd() * 15));
        const r = rnd();
        s += r < 0.3 ? '\n' : r < 0.45 ? '\t' : r < 0.6 ? '   ' : r < 0.7 ? '\u00a0' : r < 0.8 ? '\n\n' : '，';
      }
      break;
    default:
      while (s.length < n) s += rnd() < 0.4 ? URLCHUNK : (rnd() < 0.5 ? EMOJI : 'X'.repeat(2 + Math.floor(rnd() * 60))) + ' ';
      break;
  }
  return s.slice(0, n);
}

test('模糊测试：300 组随机参数 × 5 类文本全部无损', () => {
  const rnd = mulberry32(20261217);
  for (let i = 0; i < 300; i += 1) {
    const cfg = L.normalizeCfg({
      fs: 3 + rnd() * 9,
      lh: 3 + rnd() * 17,
      margin: 0.2 + rnd() * 2.8,
      cols: 1 + Math.floor(rnd() * 12),
      gap: rnd() * 4,
    });
    const text = L.normalizeText(fuzzText(i % 5, rnd));
    const joined = layoutJoin(text, cfg);
    assert.equal(L.countChars(joined), L.countChars(text));
    assert.equal(stripWs(joined), stripWs(text));
  }
});

/* ---------------------------------------------------------------- 运行 */

(async () => {
  let passed = 0;
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed += 1;
      console.log('PASS', name);
    } catch (e) {
      failed += 1;
      console.error('FAIL', name, '\n', (e && e.stack) || e);
    }
  }
  console.log(`\nsuoyin 逻辑层与集成测试：共 ${tests.length} 条，通过 ${passed}，失败 ${failed}`);
  process.exitCode = failed ? 1 : 0;
})();
