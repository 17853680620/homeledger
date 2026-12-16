'use strict';
/**
 * 极简 xlsx 读取器：只做「取第一张工作表的单元格文本」，不引依赖。
 *
 * 微信「下载账单」给的是 Excel（xlsx），文件名却常写成 .csv；家账簿原本只认 CSV，
 * 这类文件会直接报「未找到有效表头」。这里解 ZIP + 读 sharedStrings + 读 sheet，
 * 产出与 CSV 解析器同构的二维数组，后续表头识别、状态过滤、入库逻辑完全复用。
 *
 * 不支持：加密文档、ZIP64、公式求值（公式单元格取缓存值 <v>）。
 */
const zlib = require('node:zlib');

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;

/** 解出 ZIP 里全部条目（走中央目录，条目大小总是准的） */
function unzip(buf) {
  let eocd = -1;
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 xlsx（找不到 ZIP 结尾目录）');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== CEN_SIG) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    if (compSize === 0xffffffff || localOffset === 0xffffffff) throw new Error('xlsx 过大（ZIP64 不支持）');
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.slice(start, start + compSize);
    try {
      out[name] = method === 8 ? zlib.inflateRawSync(raw) : raw;
    } catch (e) {
      throw new Error(`xlsx 条目解压失败：${name}`);
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function decodeXml(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** sharedStrings.xml → 字符串数组（富文本会被拆成多段 <t>，要拼起来） */
function parseSharedStrings(xml) {
  const out = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRe.exec(xml))) {
    let text = '';
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let t;
    while ((t = tRe.exec(m[1]))) text += decodeXml(t[1]);
    out.push(text);
  }
  return out;
}

/** 列字母 → 0 起始列号（A=0、AA=26） */
function colIndex(ref) {
  let n = 0;
  for (const ch of ref) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function parseSheet(xml, shared) {
  const rows = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml))) {
    const cells = [];
    // 单元格可能是自闭合 <c r="A1"/>（空），也可能是 <c ...>…</c>
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = cellRe.exec(rm[1]))) {
      const attrs = cm[1] || '';
      const inner = cm[2] || '';
      const ref = (attrs.match(/\sr="([A-Z]+)\d+"/) || [])[1];
      const type = (attrs.match(/\st="([^"]+)"/) || [])[1];
      let value = '';
      if (type === 's') {
        const v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        value = v === undefined ? '' : (shared[Number(v)] ?? '');
      } else if (type === 'inlineStr') {
        const t = inner.match(/<t\b[^>]*>([\s\S]*?)<\/t>/);
        value = t ? decodeXml(t[1]) : '';
      } else {
        const v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        value = v === undefined ? '' : decodeXml(v);
      }
      const col = ref ? colIndex(ref) : cells.length;
      while (cells.length < col) cells.push(''); // 稀疏单元格补空，保持列对齐
      cells[col] = value;
    }
    rows.push(cells);
  }
  return rows;
}

/** Excel 日期序列值 → 'YYYY-MM-DD HH:mm:ss'（UTC 换算，避免本地时区偏移） */
function serialToText(n) {
  const d = new Date(Math.round((n - 25569) * 86400 * 1000));
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

function isXlsx(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length > 4
    && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
}

/**
 * 读第一张工作表。
 * @param {Buffer} buffer xlsx 文件内容
 * @returns {string[][]} 行数组，每行是按列对齐的文本
 */
function readFirstSheet(buffer) {
  const entries = unzip(buffer);
  const sheetName = entries['xl/worksheets/sheet1.xml']
    ? 'xl/worksheets/sheet1.xml'
    : Object.keys(entries).filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort()[0];
  if (!sheetName) throw new Error('xlsx 里找不到工作表');
  const shared = entries['xl/sharedStrings.xml'] ? parseSharedStrings(entries['xl/sharedStrings.xml'].toString('utf8')) : [];
  return parseSheet(entries[sheetName].toString('utf8'), shared);
}

module.exports = { isXlsx, readFirstSheet, serialToText };
