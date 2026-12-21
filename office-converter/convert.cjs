const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const EXTENSIONS = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx']);
const OOXML_EXTENSIONS = new Set(['docx', 'xlsx', 'pptx']);
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_THUMB_BATCH = 12;
const MIN_THUMB_WIDTH = 160;
const MAX_THUMB_WIDTH = 720;
const MAX_COLOR_DETECT_PAGES = 50;
const COLOR_DETECT_WIDTH = 120;
const COLOR_CHROMA_THRESHOLD = 32;
const COLOR_PAGE_RATIO_THRESHOLD = 0.012;

// WPS / Windows 打包的 OOXML(.docx/.xlsx/.pptx) 有时在 ZIP 目录名中写入反斜杠（如 word\media/），
// Linux 版 LibreOffice 会报 "source file could not be loaded"。在不改变字节长度与偏移的前提下，
// 将中央目录与本地文件头中的 ASCII/UTF-8 反斜杠原地规范为正斜杠。
function normalizeOoxmlZip(content) {
  if (!Buffer.isBuffer(content) || content.length < 22 || content.readUInt32LE(0) !== 0x04034b50) return content;
  const minPos = Math.max(0, content.length - 65557);
  let eocd = -1;
  for (let pos = content.length - 22; pos >= minPos; pos--) {
    if (content.readUInt32LE(pos) === 0x06054b50 && content.readUInt16LE(pos + 20) === content.length - (pos + 22)) {
      eocd = pos;
      break;
    }
  }
  if (eocd < 0) return content;
  const cdSize = content.readUInt32LE(eocd + 12);
  const cdOffset = content.readUInt32LE(eocd + 16);
  const cdEnd = cdOffset + cdSize;
  if (cdOffset > content.length || cdEnd > eocd) return content;

  const isPatchable = (buf, start, len, utf8Flag) => {
    let hasBackslash = false;
    let isAscii = true;
    for (let i = 0; i < len; i++) {
      const b = buf[start + i];
      if (b === 0x5c) hasBackslash = true;
      if (b >= 0x80) isAscii = false;
    }
    if (!hasBackslash) return false;
    if (isAscii || utf8Flag) return true;
    const slice = buf.subarray(start, start + len);
    return Buffer.from(slice.toString('utf8'), 'utf8').equals(slice);
  };

  let out = null;
  let p = cdOffset;
  while (p + 46 <= cdEnd) {
    if (content.readUInt32LE(p) !== 0x02014b50) return out || content;
    const flags = content.readUInt16LE(p + 8);
    const nameLen = content.readUInt16LE(p + 28);
    const extraLen = content.readUInt16LE(p + 30);
    const commentLen = content.readUInt16LE(p + 32);
    const localOffset = content.readUInt32LE(p + 42);
    const nameStart = p + 46;
    if (nameStart + nameLen > cdEnd) return out || content;
    if (isPatchable(content, nameStart, nameLen, (flags & 0x0800) !== 0)) {
      if (!out) out = Buffer.from(content);
      for (let i = 0; i < nameLen; i++) {
        if (out[nameStart + i] === 0x5c) out[nameStart + i] = 0x2f;
      }
      if (localOffset + 30 <= eocd && out.readUInt32LE(localOffset) === 0x04034b50) {
        const lNameLen = out.readUInt16LE(localOffset + 26);
        if (lNameLen === nameLen && localOffset + 30 + lNameLen <= eocd) {
          for (let i = 0; i < lNameLen; i++) {
            if (out[localOffset + 30 + i] === 0x5c) out[localOffset + 30 + i] = 0x2f;
          }
        }
      }
    }
    p = nameStart + nameLen + extraLen + commentLen;
  }
  return out || content;
}

function jpegDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 3 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    while (i < buf.length && buf[i] === 0xff) i++;
    if (i >= buf.length) break;
    const marker = buf[i++];
    if (marker === 0xd9 || marker === 0xda) break;
    if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) continue;
    if (i + 1 >= buf.length) break;
    const len = buf.readUInt16BE(i);
    if (len < 2 || i + len > buf.length) break;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb)) {
      if (len >= 7) return { width: buf.readUInt16BE(i + 5), height: buf.readUInt16BE(i + 3) };
    }
    i += len;
  }
  return null;
}

async function convert(content, extension, options = {}) {
  if (!Buffer.isBuffer(content) || !content.length || content.length > MAX_BYTES || !EXTENSIONS.has(extension))
    throw Error('不支持的文档或文件超过 20MB');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'milo-office-'));
  try {
    const input = path.join(dir, 'document.' + extension), output = path.join(dir, 'out');
    const profile = path.join(dir, 'profile');
    await fs.mkdir(output); await fs.mkdir(path.join(profile, 'user'), { recursive: true });
    // Per-job profile: no trusted macros or user configuration inherited.
    await fs.writeFile(path.join(profile, 'user/registrymodifications.xcu'),
      '<?xml version="1.0"?><oor:items xmlns:oor="http://openoffice.org/2001/registry"><item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item></oor:items>');
    // macOS headless LibreOffice may omit system CJK fallback fonts. Load a private
    // per-job font set; do not change the user's installed fonts or LibreOffice profile.
    const fonts = options.fontDir || process.env.OFFICE_FONTS_DIR || (process.platform === 'darwin' ? '/Library/Fonts' : '');
    if (fonts) {
      const target = path.join(profile, 'user/fonts'); await fs.mkdir(target, { recursive: true });
      const fontFiles = (await fs.readdir(fonts)).filter(file => /\.(ttf|otf|ttc)$/i.test(file));
      await Promise.all(fontFiles.map(file => {
        const src = path.join(fonts, file), dst = path.join(target, file);
        return fs.symlink(src, dst).catch(() => fs.copyFile(src, dst));
      }));
    }
    const payload = OOXML_EXTENSIONS.has(extension) ? normalizeOoxmlZip(content) : content;
    await fs.writeFile(input, payload, { mode: 0o600 });
    const filter = ['xls', 'xlsx'].includes(extension) ? 'calc_pdf_Export'
      : ['ppt', 'pptx'].includes(extension) ? 'impress_pdf_Export' : 'writer_pdf_Export';
    await new Promise((resolve, reject) => {
      const child = spawn(options.soffice || process.env.SOFFICE_PATH || 'soffice', [
        '-env:UserInstallation=' + pathToFileURL(profile).href,
        '--headless', '--nologo', '--nodefault', '--nofirststartwizard', '--norestore',
        '--convert-to', 'pdf:' + filter, '--outdir', output, input
      ], { shell: false, stdio: 'ignore', detached: process.platform !== 'win32' });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { if (process.platform === 'win32') child.kill('SIGKILL'); else process.kill(-child.pid, 'SIGKILL'); } catch (_) {}
      }, options.timeoutMs || 40000);
      child.once('error', () => { clearTimeout(timer); reject(Error('文档转换引擎不可用')); });
      child.once('close', code => { clearTimeout(timer); code === 0 && !timedOut ? resolve() : reject(Error(timedOut ? '文档转换超时' : '文档转换失败')); });
    });
    const file = path.join(output, 'document.pdf');
    const stat = await fs.stat(file);
    if (!stat.size || stat.size > MAX_BYTES) throw Error('转换结果为空或超过 20MB');
    const pdf = await fs.readFile(file);
    if (!pdf.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw Error('未生成有效 PDF');
    return pdf;
  } catch (_) { throw Error('文档转换失败或超时，请检查是否加密、损坏或内容过大后重试'); }
  finally { await fs.rm(dir, { recursive: true, force: true }); }
}

async function renderThumbnails(pdfContent, options = {}) {
  if (!Buffer.isBuffer(pdfContent) || pdfContent.length < 5 || pdfContent.length > MAX_BYTES || !pdfContent.subarray(0, 5).equals(Buffer.from('%PDF-')))
    throw Error('无效的 PDF 文件');
  const startPage = Math.max(1, Math.min(10000, Math.floor(Number(options.startPage) || 1)));
  const requestedEnd = Math.floor(Number(options.endPage) || (startPage + MAX_THUMB_BATCH - 1));
  const endPage = Math.max(startPage, Math.min(10000, startPage + MAX_THUMB_BATCH - 1, requestedEnd));
  const width = Math.max(MIN_THUMB_WIDTH, Math.min(MAX_THUMB_WIDTH, Math.floor(Number(options.width) || 320)));
  const quality = Math.max(50, Math.min(88, Math.floor(Number(options.quality) || 68)));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'milo-thumbs-'));
  try {
    const input = path.join(dir, 'document.pdf');
    const prefix = path.join(dir, 'page');
    await fs.writeFile(input, pdfContent, { mode: 0o600 });
    await new Promise((resolve, reject) => {
      const child = spawn(options.pdftoppm || process.env.PDFTOPPM_PATH || 'pdftoppm', [
        '-jpeg', '-jpegopt', `quality=${quality}`,
        '-scale-to-x', String(width), '-scale-to-y', '-1',
        '-f', String(startPage), '-l', String(endPage),
        input, prefix
      ], { shell: false, stdio: 'ignore', detached: process.platform !== 'win32' });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { if (process.platform === 'win32') child.kill('SIGKILL'); else process.kill(-child.pid, 'SIGKILL'); } catch (_) {}
      }, options.timeoutMs || 25000);
      child.once('error', () => { clearTimeout(timer); reject(Error('缩略图引擎不可用')); });
      child.once('close', code => { clearTimeout(timer); code === 0 && !timedOut ? resolve() : reject(Error(timedOut ? '缩略图渲染超时' : '缩略图渲染失败')); });
    });
    const entries = (await fs.readdir(dir))
      .map(name => {
        const m = name.match(/^page-(\d+)\.jpg$/i);
        return m ? { name, page: Number(m[1]) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.page - b.page);
    const pages = [];
    for (const entry of entries) {
      const bytes = await fs.readFile(path.join(dir, entry.name));
      if (!bytes.length || bytes.length > 2 * 1024 * 1024 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) continue;
      const dim = jpegDimensions(bytes);
      pages.push({
        page: entry.page,
        mime: 'image/jpeg',
        width: dim ? dim.width : width,
        height: dim ? dim.height : Math.round(width * 1.414),
        landscape: dim ? dim.width > dim.height : false,
        base64: bytes.toString('base64')
      });
    }
    if (!pages.length) throw Error('未生成有效页面预览');
    return { startPage, endPage, pages };
  } catch (err) {
    throw Error(err && /无效|超时|引擎/.test(err.message) ? err.message : '页面预览渲染失败');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function parsePpmP6(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 11 || buf[0] !== 0x50 || (buf[1] !== 0x36 && buf[1] !== 0x35)) return null;
  const format = buf[1] === 0x36 ? 'P6' : 'P5';
  let pos = 2;
  const tokens = [];
  const isWs = b => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
  while (tokens.length < 3 && pos < buf.length) {
    while (pos < buf.length && isWs(buf[pos])) pos++;
    if (pos < buf.length && buf[pos] === 0x23) {
      while (pos < buf.length && buf[pos] !== 0x0a) pos++;
      continue;
    }
    const start = pos;
    while (pos < buf.length && !isWs(buf[pos]) && buf[pos] !== 0x23) pos++;
    if (pos > start) tokens.push(buf.subarray(start, pos).toString('ascii'));
    else break;
  }
  if (tokens.length < 3 || pos >= buf.length || !isWs(buf[pos])) return null;
  const offset = pos + 1;
  const width = Number(tokens[0]), height = Number(tokens[1]), maxval = Number(tokens[2]);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || maxval !== 255) return null;
  const channels = format === 'P6' ? 3 : 1;
  if (buf.length < offset + width * height * channels) return null;
  return { format, width, height, offset, channels };
}

function analyzePpmColor(buf, chromaThreshold = COLOR_CHROMA_THRESHOLD, ratioThreshold = COLOR_PAGE_RATIO_THRESHOLD) {
  const ppm = parsePpmP6(buf);
  if (!ppm) return { colorful: false, ratio: 0, colorPixels: 0, totalPixels: 0 };
  const total = ppm.width * ppm.height;
  if (ppm.format === 'P5') return { colorful: false, ratio: 0, colorPixels: 0, totalPixels: total };
  let colorPixels = 0;
  const end = ppm.offset + total * 3;
  for (let i = ppm.offset; i < end; i += 3) {
    const r = buf[i], g = buf[i + 1], b = buf[i + 2];
    const max = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const min = r < g ? (r < b ? r : b) : (g < b ? g : b);
    if (max - min >= chromaThreshold) colorPixels++;
  }
  const ratio = total > 0 ? colorPixels / total : 0;
  return { colorful: total > 0 && ratio >= ratioThreshold, ratio, colorPixels, totalPixels: total };
}

async function detectColorPages(pdfContent, options = {}) {
  if (!Buffer.isBuffer(pdfContent) || pdfContent.length < 5 || pdfContent.length > MAX_BYTES || !pdfContent.subarray(0, 5).equals(Buffer.from('%PDF-')))
    throw Error('无效的 PDF 文件');
  const maxPages = Math.max(1, Math.min(100, Math.floor(Number(options.maxPages) || MAX_COLOR_DETECT_PAGES)));
  const totalPages = Math.floor(Number(options.totalPages) || 0);
  if (totalPages > maxPages) {
    return { colorPages: [], scannedPages: 0, skipped: true, reason: 'too_many_pages' };
  }
  const width = Math.max(60, Math.min(240, Math.floor(Number(options.width) || COLOR_DETECT_WIDTH)));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'milo-color-'));
  try {
    const input = path.join(dir, 'document.pdf');
    const prefix = path.join(dir, 'page');
    await fs.writeFile(input, pdfContent, { mode: 0o600 });
    await new Promise((resolve, reject) => {
      const child = spawn(options.pdftoppm || process.env.PDFTOPPM_PATH || 'pdftoppm', [
        '-scale-to-x', String(width), '-scale-to-y', '-1',
        '-f', '1', '-l', String(maxPages),
        input, prefix
      ], { shell: false, stdio: 'ignore', detached: process.platform !== 'win32' });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { if (process.platform === 'win32') child.kill('SIGKILL'); else process.kill(-child.pid, 'SIGKILL'); } catch (_) {}
      }, options.timeoutMs || 12000);
      child.once('error', () => { clearTimeout(timer); reject(Error('彩页检测引擎不可用')); });
      child.once('close', code => { clearTimeout(timer); code === 0 && !timedOut ? resolve() : reject(Error(timedOut ? '彩页检测超时' : '彩页检测失败')); });
    });
    const entries = (await fs.readdir(dir))
      .map(name => {
        const m = name.match(/^page-(\d+)\.(?:ppm|pgm)$/i);
        return m ? { name, page: Number(m[1]) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.page - b.page);
    const colorPages = [];
    for (const entry of entries) {
      const bytes = await fs.readFile(path.join(dir, entry.name));
      if (analyzePpmColor(bytes).colorful) colorPages.push(entry.page);
    }
    return { colorPages, scannedPages: entries.length, skipped: false, reason: '' };
  } catch (err) {
    throw Error(err && /无效|超时|引擎/.test(err.message) ? err.message : '彩页检测失败');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

module.exports = { convert, renderThumbnails, detectColorPages, parsePpmP6, analyzePpmColor, normalizeOoxmlZip, jpegDimensions, EXTENSIONS, MAX_BYTES, MAX_THUMB_BATCH, MAX_COLOR_DETECT_PAGES };
