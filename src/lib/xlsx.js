'use strict';
/**
 * 极简 xlsx 读取器：只做「取第一张工作表的单元格文本」，不引依赖。
 *
 * 微信「下载账单」给的就是 Excel（xlsx）；家账簿原本只认 CSV，这类文件会直接报「未找到有效表头」。
 * 这里解 ZIP + 读 sharedStrings + 读 sheet，
 * 产出与 CSV 解析器同构的二维数组，后续表头识别、状态过滤、入库逻辑完全复用。
 *
 * 不支持：加密文档、ZIP64、公式求值（公式单元格取缓存值 <v>）。
 */
const zlib = require('node:zlib');

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;

// 解压闸门：ZIP 的压缩比可以做到上千倍，一个几 MB 的 xlsx 能解出几十 GB 把进程撑爆。
// 真实账单（一年的微信流水）解压后也就几 MB，32MB/条目、64MB/合计绰绰有余。
const MAX_ENTRIES = 500;
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
// 列号闸门：解压闸门管的是字节数，管不到 r="ZZZZZZZZ1" 这种列号 —— 补空循环会按列号塞元素。
// Excel 2007+ 的列上限是 XFD（第 16384 列，0 起始是 16383）。
const MAX_COL_INDEX = 16384;
// 单表单元格总数闸门：MAX_COL_INDEX 是每格闸门，挡不住「140 万行 × 每行 r="XFD1"」——
// 每行都要补 16383 个空元素，累计几十亿次 push、约 170GB 指针数组，事件循环被独占直到 V8 OOM
// （单进程 = 全站不可用，几十 KB 的上传就能打出来；MAX_IMPORT_ROWS 的行数闸门在解析之后才查，拦不住）。
// 真实账单（一年微信流水约 2000 行 × 10 列）离这个上限差着几个数量级。
const MAX_TOTAL_CELLS = 2_000_000;

/** 读中央目录，只取元信息不解压（条目大小总是准的） */
function readDirectory(buf) {
  let eocd = -1;
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 xlsx（找不到 ZIP 结尾目录）');
  const count = buf.readUInt16LE(eocd + 10);
  if (count > MAX_ENTRIES) throw new Error(`xlsx 条目过多（${count} 个），请确认文件没坏`);
  let p = buf.readUInt32LE(eocd + 16);
  const list = [];
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== CEN_SIG) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('xlsx 过大（ZIP64 不支持）');
    }
    list.push({ name, method, compSize, uncompSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return list;
}

/**
 * 解出单个条目。中央目录里声明的解压后大小先过一道闸（便宜），
 * inflateRawSync 的 maxOutputLength 再兜一层（声明值可以撒谎）。
 * 只支持「不压缩」与 deflate：其它方式原来会原样当文本用，悄悄读出乱码。
 */
function inflate(buf, entry) {
  if (entry.uncompSize > MAX_ENTRY_BYTES) {
    throw new Error(`xlsx 条目过大（${entry.name}，解压后 ${Math.round(entry.uncompSize / 1048576)}MB，上限 ${MAX_ENTRY_BYTES / 1048576}MB）`);
  }
  if (entry.localOffset + 30 > buf.length) throw new Error('xlsx 已损坏（条目偏移越界）');
  const lNameLen = buf.readUInt16LE(entry.localOffset + 26);
  const lExtraLen = buf.readUInt16LE(entry.localOffset + 28);
  const start = entry.localOffset + 30 + lNameLen + lExtraLen;
  if (start + entry.compSize > buf.length) throw new Error('xlsx 已损坏（条目数据越界）');
  const raw = buf.slice(start, start + entry.compSize);
  if (entry.method === 0) return raw;
  if (entry.method !== 8) throw new Error(`xlsx 条目用了不支持的压缩方式：${entry.name}`);
  try {
    return zlib.inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES });
  } catch (e) {
    throw new Error(`xlsx 条目解压失败或超过 ${MAX_ENTRY_BYTES / 1048576}MB 上限：${entry.name}`, { cause: e });
  }
}

function decodeXml(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * 在 xml 里从 from 起找下一个 `<tag …>…</tag>`（或自闭合 `<tag …/>`），找不到返回 null。
 * @returns {{attrs:string, inner:string, next:number}|null}
 *
 * 用 indexOf 推进而不是正则 exec：正则的「贪婪 + 惰性」组合（`<row\b[^>]*>([\s\S]*?)<\/row>`）在遇到
 * 大量未闭合的 <row> 时是 O(n²) —— 每个 `<row` 位置都要从那里一路扫到文末找 `</row>`。
 * 一份只含 `<row>` 重复的构造 xlsx（解压后正好卡在 32MB 闸门内）就能把单进程挂死：解析是同步的、
 * 跑在主线程的导入串行锁里，全站页面 / 开放 API / healthz 一起无响应。
 */
function nextTag(xml, tag, from) {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let s = xml.indexOf(open, from);
  while (s >= 0) {
    // 标签名边界：<row 后面必须是 > 或 / 或空白（否则 <rowx> 也算）
    const c = xml[s + open.length];
    if (c === '>' || c === '/' || c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      const gt = xml.indexOf('>', s);
      if (gt < 0) return null;
      const attrs = xml.slice(s + open.length, gt);
      if (attrs.endsWith('/')) return { attrs: attrs.slice(0, -1), inner: '', next: gt + 1 };
      const e = xml.indexOf(close, gt);
      if (e < 0) return null; // 未闭合：整个文档里都没有，直接结束（线性）
      return { attrs, inner: xml.slice(gt + 1, e), next: e + close.length };
    }
    s = xml.indexOf(open, s + open.length);
  }
  return null;
}

/** sharedStrings.xml → 字符串数组（富文本会被拆成多段 <t>，要拼起来） */
function parseSharedStrings(xml) {
  const out = [];
  for (let p = 0; ;) {
    const si = nextTag(xml, 'si', p);
    if (!si) break;
    p = si.next;
    let text = '';
    for (let q = 0; ;) {
      const t = nextTag(si.inner, 't', q);
      if (!t) break;
      q = t.next;
      text += decodeXml(t.inner);
    }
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
  let totalCells = 0;
  for (let p = 0; ;) {
    const row = nextTag(xml, 'row', p);
    if (!row) break;
    p = row.next;
    const cells = [];
    // 单元格可能是自闭合 <c r="A1"/>（空），也可能是 <c ...>…</c>
    for (let q = 0; ;) {
      const cell = nextTag(row.inner, 'c', q);
      if (!cell) break;
      q = cell.next;
      const attrs = cell.attrs;
      const inner = cell.inner;
      const ref = (attrs.match(/\sr="([A-Z]+)\d+"/) || [])[1];
      const type = (attrs.match(/\st="([^"]+)"/) || [])[1];
      let value;
      if (type === 's') {
        const v = nextTag(inner, 'v', 0);
        value = v ? (shared[Number(v.inner)] ?? '') : '';
      } else if (type === 'inlineStr') {
        const t = nextTag(inner, 't', 0);
        value = t ? decodeXml(t.inner) : '';
      } else {
        const v = nextTag(inner, 'v', 0);
        value = v ? decodeXml(v.inner) : '';
      }
      const col = ref ? colIndex(ref) : cells.length;
      // 列号来自文件里的 r="A1"，不可信：一个 r="ZZZZZZZZ1" 就是 2e11，下面的补空循环会把单线程进程撑爆。
      // Excel 2007+ 的列上限是 XFD（第 16384 列），超过直接拒。
      if (col >= MAX_COL_INDEX) throw new Error(`xlsx 列号越界（${ref}）`);
      const before = cells.length;
      while (cells.length < col) cells.push(''); // 稀疏单元格补空，保持列对齐
      // 每格闸门挡不住「海量行 × 每行一个靠后的列号」：这里按累计单元格数再拦一道
      totalCells += cells.length - before + 1;
      if (totalCells > MAX_TOTAL_CELLS) {
        throw new Error(`xlsx 单元格总数超过 ${MAX_TOTAL_CELLS}（稀疏列补空会撑爆内存），请删掉空白列后重试`);
      }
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
  const dir = readDirectory(buffer);
  const byName = new Map(dir.map((e) => [e.name, e]));
  const sheetName = byName.has('xl/worksheets/sheet1.xml')
    ? 'xl/worksheets/sheet1.xml'
    : dir.map((e) => e.name).filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort()[0];
  if (!sheetName) throw new Error('xlsx 里找不到工作表');
  // 只解真正要用的两个条目：样式、图片、其余工作表一概不解
  const entries = {};
  let total = 0;
  for (const name of [sheetName, 'xl/sharedStrings.xml']) {
    if (!byName.has(name)) continue;
    const data = inflate(buffer, byName.get(name));
    total += data.length;
    if (total > MAX_TOTAL_BYTES) throw new Error(`xlsx 解压后超过 ${MAX_TOTAL_BYTES / 1048576}MB 上限，请拆成多个文件再导入`);
    entries[name] = data;
  }
  const shared = entries['xl/sharedStrings.xml'] ? parseSharedStrings(entries['xl/sharedStrings.xml'].toString('utf8')) : [];
  return parseSheet(entries[sheetName].toString('utf8'), shared);
}

module.exports = { isXlsx, readFirstSheet, serialToText };
