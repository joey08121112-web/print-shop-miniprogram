// 移植自 suoyin-wx v1.0.0 utils/file-import.js 并修复 GBK 检测/解码与 mc:Fallback 去重（2026-12-19）。
'use strict';

/**
 * 缩印 · 微信文件导入（纯本地）
 * ---------------------------------------------------------------------------
 * 支持：
 *   - .docx / .docm：fflate 解 ZIP → 读取 word/document.xml → 顺序提取段落、制表符、换行
 *   - .txt / .md：UTF-8 / UTF-16 BOM / GB18030(GBK，运行环境支持时自动解码，否则明确提示)
 * 依赖的 fflate.js 为 MIT 许可（见 fflate.LICENSE.txt），只用于本地解压。
 */

const fflate = require('./fflate.js');

const ZIP_MAGIC = [0x50, 0x4b];

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (input && input.buffer instanceof ArrayBuffer) {
    return new Uint8Array(input.buffer, input.byteOffset || 0, input.byteLength);
  }
  throw new Error('文件数据格式不对，请重新选择文件。');
}

function fileExtension(fileName) {
  const base = String(fileName || '').split(/[\\/]/).pop().toLowerCase();
  const i = base.lastIndexOf('.');
  return i >= 0 ? base.slice(i + 1) : '';
}

function decodeUtf16(bytes, littleEndian) {
  let out = '';
  for (let i = 2; i + 1 < bytes.length; i += 2) {
    const code = littleEndian
      ? bytes[i] | (bytes[i + 1] << 8)
      : (bytes[i] << 8) | bytes[i + 1];
    out += String.fromCharCode(code);
  }
  return out;
}

/** 严格校验字节序列是否为合法 UTF-8（拦截 Windows 记事本 GBK/ANSI 静默乱码） */
function isValidUtf8(bytes) {
  let i = 0;
  const len = bytes.length;
  while (i < len) {
    const b0 = bytes[i];
    if (b0 <= 0x7f) {
      i += 1;
      continue;
    }
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= len || (bytes[i + 1] & 0xc0) !== 0x80) return false;
      i += 2;
      continue;
    }
    if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= len) return false;
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return false;
      if (b0 === 0xe0 && b1 < 0xa0) return false;
      if (b0 === 0xed && b1 >= 0xa0) return false;
      i += 3;
      continue;
    }
    if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= len) return false;
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return false;
      if (b0 === 0xf0 && b1 < 0x90) return false;
      if (b0 === 0xf4 && b1 >= 0x90) return false;
      i += 4;
      continue;
    }
    return false;
  }
  return true;
}

function decodeTextBytes(input) {
  const bytes = toBytes(input);
  if (bytes.length >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return decodeUtf16(bytes, true);
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return decodeUtf16(bytes, false);
  }
  const hasUtf8Bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const payload = hasUtf8Bom ? bytes.subarray(3) : bytes;

  if (isValidUtf8(payload)) {
    return fflate.strFromU8(payload);
  }

  // 非 UTF-8（常见为 Windows 记事本导出的 GBK / GB18030）：优先尝试系统 TextDecoder 解码
  if (typeof TextDecoder === 'function') {
    for (const enc of ['gb18030', 'gbk']) {
      try {
        const decoded = new TextDecoder(enc, { fatal: true }).decode(payload);
        if (decoded) return decoded;
      } catch (err) {
        // 当前运行环境不支持该编码，继续兜底
      }
    }
  }
  throw new Error('这个文本文件不是 UTF-8 编码（可能是 Windows 记事本的 GBK 编码），请先另存为 UTF-8 或用 Word / WPS 另存为 .docx 再导入。');
}

function decodeXmlEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (all, entity) => {
    if (entity.charAt(0) === '#') {
      const hex = entity.charAt(1) === 'x' || entity.charAt(1) === 'X';
      const code = parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
      try {
        return String.fromCodePoint(code);
      } catch (err) {
        return '';
      }
    }
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    return all;
  });
}

/**
 * 只抽 word/document.xml：先剥离 <mc:Fallback> 避免文本框/图形重复提取；
 * 段落边界的 </w:p> 记成换行，<w:tab/> 记成制表符，<w:br/> / <w:cr/> 记成换行。
 * 删除修订 w:delText、域代码 w:instrText 不在 w:t 中，自动忽略。
 */
function documentXmlToText(xml) {
  const cleaned = String(xml || '').replace(/<mc:Fallback\b[^>]*>[\s\S]*?<\/mc:Fallback>/g, '');
  const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:(tab|br|cr)(?:\s[^>]*)?\/>|<\/w:p>|<w:p(?:\s[^>]*)?>/g;
  let out = '';
  let m;
  while ((m = tokenRe.exec(cleaned))) {
    if (m[1] !== undefined) {
      out += decodeXmlEntities(m[1]);
    } else if (m[2]) {
      out += m[2] === 'tab' ? '\t' : '\n';
    } else if (m[0] === '</w:p>') {
      out += '\n';
    }
  }
  return out;
}

function tidyExtractedText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '')
    .trim();
}

function extractDocxText(input) {
  const bytes = toBytes(input);
  if (bytes.length < 4 || bytes[0] !== ZIP_MAGIC[0] || bytes[1] !== ZIP_MAGIC[1]) {
    throw new Error('这个文件不是有效的 .docx（可能是旧版 .doc 改了后缀）。请用 Word / WPS 另存为 .docx 再导入。');
  }

  let files;
  try {
    files = fflate.unzipSync(bytes, {
      filter: (file) => String(file.name || '').replace(/^\/+/, '').toLowerCase() === 'word/document.xml',
    });
  } catch (err) {
    throw new Error('这个 .docx 没能解开，可能已损坏、加密，或不是真正的 Word 文档。');
  }

  const docKey = files ? Object.keys(files).find((k) => k.replace(/^\/+/, '').toLowerCase() === 'word/document.xml') : null;
  const xmlBytes = docKey && files[docKey];
  if (!xmlBytes || !xmlBytes.length) {
    throw new Error('这个文件里没有 Word 正文（word/document.xml），请确认它是 .docx 文档。');
  }

  let xml;
  try {
    xml = fflate.strFromU8(xmlBytes);
  } catch (err) {
    throw new Error('Word 正文解码失败，请重试或另存一份 .docx。');
  }

  const text = tidyExtractedText(documentXmlToText(xml));
  if (!text) {
    throw new Error('文档里没有提取到文字，可能是图片扫描件、空文档，或文字都在页眉页脚里。');
  }
  return text;
}

/**
 * @param {string} fileName 例如 "期末复习.docx"
 * @param {Uint8Array|ArrayBuffer} input 文件原始字节
 * @returns {{text:string, format:'docx'|'text'}}
 */
function extractFileText(fileName, input) {
  const bytes = toBytes(input);
  const ext = fileExtension(fileName);
  const isZip = bytes.length >= 4 &&
    bytes[0] === ZIP_MAGIC[0] && bytes[1] === ZIP_MAGIC[1] &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07);

  if (ext === 'docx' || ext === 'docm' || (ext === '' && isZip)) {
    return { text: extractDocxText(bytes), format: 'docx' };
  }

  if (ext === 'txt' || ext === 'md' || ext === 'markdown' || ext === 'text') {
    const text = String(decodeTextBytes(bytes) || '').replace(/^\ufeff/, '');
    if (!text.trim()) {
      throw new Error('这个文本文件里没有可用文字。');
    }
    return { text: text.replace(/\r\n?/g, '\n'), format: 'text' };
  }

  if (ext === 'doc') {
    throw new Error('旧版 .doc 是二进制格式。请先在 Word / WPS 里另存为 .docx，再导入。');
  }

  if (ext === 'pdf') {
    throw new Error('本地版直接读取 .docx / .txt / .md；PDF 请先用 WPS / Word 转成 .docx 再导入。');
  }

  if (isZip) {
    // 有些 .wps 或没后缀的文件其实是 OOXML 容器
    return { text: extractDocxText(bytes), format: 'docx' };
  }

  throw new Error('目前支持从微信导入 .docx / .txt / .md 文件。');
}

module.exports = {
  extractFileText,
  extractDocxText,
  documentXmlToText,
  decodeTextBytes,
  isValidUtf8,
  fileExtension,
};
