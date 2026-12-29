'use strict';
/**
 * 账单导入 / 导出
 *  - 支付宝账单 CSV（GBK 编码，含表头说明行）
 *  - 微信支付账单 CSV（UTF-8）与 Excel（.xlsx，微信「下载账单」实际给的就是它）
 *  - 通用 CSV（按表头智能匹配）
 * 自动识别编码、自动映射分类与账户、自动去重
 */
const { all, run, tx, nowStr, recalcBalances, isFatalSqliteError, ACCOUNT_TYPE_MAP } = require('../db');
const { safeCents, inferAccountType } = require('./util');
const { classifyByKeywords, guessAccountName, resolveCategoryId, resolveAccountId } = require('./ai');
const txn = require('./txn');
const xlsx = require('./xlsx');

/* ------------------------------- 编码与 CSV ------------------------------- */

/** 支付宝导出为 GBK，微信为 UTF-8：先按 UTF-8 解，出现替换字符则按 GBK 重解 */
/** 解码结果里替换字符多到一定程度就当文件损坏（一个两个可能只是备注里的脏字符） */
function isBrokenText(text) {
  const s = String(text);
  const bad = (s.match(/\uFFFD/g) || []).length;
  return bad > Math.max(2, Math.floor(s.length / 2000));
}

function decodeBuffer(buf) {
  const tryDecode = (enc) => {
    try { return new TextDecoder(enc, { fatal: false }).decode(buf); } catch { return null; }
  };
  const utf8 = tryDecode('utf-8');
  // 出现替换字符才回退 GBK —— 但「一个坏字节 / 备注里一个 U+FFFD」不该让整份 UTF-8 文件按 GBK 重解（中文全变乱码，
  // 表头是 ASCII 的文件更糟：照样导入，把乱码商家 / 备注静默写进库）。真正的 GBK 文件按 UTF-8 解会出现大量替换字符：
  // 按绝对数与比例双阈值判断。
  if (utf8) {
    const bad = (utf8.match(/\uFFFD/g) || []).length;
    if (bad === 0 || bad <= Math.max(2, Math.floor(utf8.length / 2000))) {
      return { text: utf8.replace(/^\uFEFF/, ''), encoding: 'utf-8', hasReplacement: /\uFFFD/.test(utf8) };
    }
  }
  const gbk = tryDecode('gbk') || tryDecode('gb18030');
  if (gbk) {
    const text = gbk.replace(/^\uFEFF/, '');
    // GBK 解码本身不报错（fatal:false），坏字节直接变成替换字符：数量一多就是文件损坏，
    // 静默入库会把乱码商家 / 备注写进账。交给 parseBill 报错中止，而不是当正常文件处理。
    return { text, encoding: 'gbk', broken: isBrokenText(text), hasReplacement: /\uFFFD/.test(text) };
  }
  const fallback = utf8 || '';
  return { text: fallback, encoding: 'utf-8', broken: isBrokenText(fallback), hasReplacement: /\uFFFD/.test(fallback) };
}

/**
 * 整段文本跑的状态机（不是「先按行切再逐行解析」）：
 * · 引号包裹的字段里允许换行（RFC4180），按行切会把一条记录劈成两行；
 * · 字段中间出现的直引号（商品说明「12" 披萨」）照原样收 —— 只有字段开头的引号才算包裹，
 *   否则 quoted 会一直保持到行尾，把后面所有逗号吞进同一个单元格（列错位，金额 / 日期取到别的格）。
 */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cur = '';
  let quoted = false;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cur += '"'; i++; } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') {
      // 字段开头（允许前导空白）的引号才算包裹：`, "1,234.00"` 这种写法原来把引号当字面量、
      // 金额被逗号劈成两格（列错位，可能静默记成另一个金额）
      if (cur === '' || /^\s+$/.test(cur)) { cur = ''; quoted = true; } else cur += ch;
    } else if (ch === ',') { row.push(cur); cur = ''; }
    else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else if (ch === '\r') { /* \r\n 或单独 \r 都不作为内容 */ }
    else cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  // 只滤掉空行；「全空的逗号行」留给 body 过滤去处理 —— 那边会把它们算进 dropped，用户能看到文件里少了几行
  return rows.map((r) => r.map((c) => c.trim())).filter((r) => !(r.length === 1 && r[0] === ''));
}

const HEADER_KEYS = ['交易时间', '交易分类', '交易类型', '金额', '收/支', '收/付款方式', '支付方式', '日期', '时间', 'amount', 'date'];

function isHeaderRow(cells) {
  const joined = cells.join(',');
  // 页面写的是「通用 CSV（含日期 / 金额 / 备注列即可）」= 3 列：原来要求 ≥4 列，文档承诺的最小格式根本导不进去
  return HEADER_KEYS.some((k) => joined.includes(k)) && cells.length >= 3;
}

/**
 * 表头名 → 索引（支持模糊）。
 * exclude：模糊轮里要排除的表头。例：账户候选不能绑到「账户余额」——那一列是余额不是账户名，
 * 绑上去会按每个余额值自动建一个垃圾账户（实测银行流水式表头就是这么建的）。
 */
function headerIndex(header, candidates, exclude) {
  for (const c of candidates) {
    const i = header.findIndex((h) => h === c);
    if (i >= 0) return i;
  }
  for (const c of candidates) {
    const i = header.findIndex((h) => h && h.includes(c) && !(exclude && exclude.test(h)));
    if (i >= 0) return i;
  }
  return -1;
}

function detectSource(headerLine, fullText) {
  const h = headerLine.join(',');
  if (h.includes('交易分类') || /支付宝/.test(fullText.slice(0, 2000))) return 'alipay';
  if (h.includes('交易类型') || h.includes('当前状态') || /微信/.test(fullText.slice(0, 2000))) return 'wechat';
  return 'generic';
}

/* ------------------------------- 单条规范化 ------------------------------- */

/**
 * 状态过滤按平台分三套——两个平台的退款语义完全相反，用同一套规则必然有一边出错。
 *
 * · 微信：退款是「原支付 + 退款行」成对出现，两行都是真实资金往来。
 *   全额退款两行都跳过净 0 没问题，但部分退款（已退款(¥X) + 已退款¥X）两行都跳过会把净支出整个丢掉，
 *   「对方已退还」的转账同样只有支出那行会被导入。所以微信只跳过「钱没动」的状态。
 * · 支付宝：退款是「原支付交易关闭 + 一行不计收支的退款行」。交易关闭 = 支付没完成，钱没动 → 跳过；
 *   退款行若能配到同额的交易关闭 → 两行都不入库；配不到（原件在账单范围外或金额不同）→ 钱确实退回来了，按收入记。
 * · 通用 CSV：认不出平台约定，退款类一律跳过（与历史行为一致）。
 */
const NO_MONEY_STATUS = /已关闭|交易关闭|失败|已撤销|已取消|待付款|待收货|银行处理中/;
const REFUND_STATUS = /退款成功|已全额退款|已退款|对方已退还/;
const SKIP_STATUS_GENERIC = /已关闭|交易关闭|已退款|全额退款|退款成功|失败|已撤销|已取消|待付款|待收货|银行处理中|已退回/;
const CLOSED_STATUS = /交易关闭/;

/**
 * 取「收/付款方式」里的主支付工具。
 * 支付宝会把主卡和优惠 / 副卡用 & 串在一起（「招商银行信用卡(8207)&第一笔立减」）：
 * 整串当账户名，导入一次就会自动建出十来个近似账户；只取主工具既能匹配到已有账户，新建时也不会污染账户列表。
 * 「/」是「支付方式未知」，按没有账户处理，交给 guessAccountName 从文字里猜。
 * 整串本身就是优惠名（数字人民币立减、服务费减免、网商银行福利金抵扣…）时同样不是账户：
 * 真实账单里这类行有几十笔，当账户名会直接建出一堆垃圾账户。
 */
const DISCOUNT_METHOD = /立减|抵扣|减免|红包/;
function primaryAccount(text) {
  const first = String(text || '').split('&').map((s) => s.trim()).find(Boolean) || '';
  if (first === '/' || DISCOUNT_METHOD.test(first)) return '';
  return first;
}

/**
 * 本系统导出的 CSV 用的是这些中文标签（「类型」列写的是 type_label）。
 * 导入时先按标签精确还原方向：下面的关键词判定只认「收入 / 支出」，
 * 导出的「转账」「借出」「投资买入」「余额调整」全都会被默认记成支出 —— 收支方向与报表口径整体错。
 */
// 还原成**精确类型**而不是只按方向归类：指纹里带 type，导出再导入回同一账本时
// 「退款 / 利息收入 / 报销入账 / 手续费」原来会被归成 income / expense，与库里的 refund / interest /
// reimburse / fee 对不上 → 整批重复入账，预览还显示「0 笔重复」（收支方向与报表口径不变，只是类型更准）
const EXPORT_TYPE_LABELS = {
  支出: 'expense', 手续费: 'fee',
  收入: 'income', 利息收入: 'interest', 退款: 'refund', 报销入账: 'reimburse',
};
/** 导出里「不计收支」的类型：按中性记录处理（默认不入库），绝不能记成支出 */
const EXPORT_NEUTRAL_LABELS = new Set(['转账', '借出', '借入', '收回借款', '偿还借款', '投资买入', '投资卖出', '余额调整']);

/**
 * 指纹里的商家口径：导入侧商家为空时用备注兜底，而库里手工记的行商家是 NULL、文字在备注里 ——
 * 两边必须同一个口径，否则「导出 CSV 再导入同一账本」时这类行永远对不上指纹、整批重复入账（预览还显示 0 笔重复）。
 */
const fpMerchant = (merchant, note) => {
  // 占位符（微信的「/」、备注开头的「/ ·」）两边都当空：导出时 decorate 会把它们抹掉，库里存的却是原值 ——
  // 口径不一致时「导出再导入回同一账本」这类行永远对不上指纹、整批重复入账（预览还显示 0 笔重复）
  const m = txn.isPlaceholderText(merchant) ? '' : String(merchant || '');
  const n = txn.isPlaceholderText(note) ? '' : String(note || '');
  return (m || n).slice(0, 60);
};

function normalizeRow({ date, direction, amountText, merchant, desc, categoryText, kindText, accountText, status, orderNo, dateOrder }) {
  // 用 safeCents：超出安全整数范围的金额（列错位把长数字串当金额、或者账单里离谱的天文数字）
  // 不能落库——node:sqlite 会把它存成 REAL，SUM 与余额重算从此变浮点，净资产和报表整体失真
  const amountCents = safeCents(amountText);
  const dir = String(direction || '').trim();
  let type = 'expense';
  let neutral = false;
  // 本系统导出的 CSV：先按标签精确还原（见 EXPORT_TYPE_LABELS / EXPORT_NEUTRAL_LABELS）
  if (Object.hasOwn(EXPORT_TYPE_LABELS, dir)) type = EXPORT_TYPE_LABELS[dir];
  else if (EXPORT_NEUTRAL_LABELS.has(dir)) { type = 'transfer'; neutral = true; }
  // 微信账单用「/」表示不计收支；支付宝写「不计收支」
  else if (dir === '/' || /不计/.test(dir)) {
    // 转账 / 提现 / 充值 等「不计收支」记录：默认不导入（成对记录只导一半会破坏余额）
    type = 'transfer';
    neutral = true;
  } else if (/收入|收/.test(dir)) type = 'income';
  else if (/支出|支/.test(dir)) type = 'expense';
  // text 只放分类 / 说明 / 对方（给关键词分类用）；交易类型单独存 kind_hint：
  // 微信的「转入零钱通-来自零钱」这类语义全在交易类型里，混进 text 会干扰关键词分类
  const text = `${categoryText || ''} ${desc || ''} ${merchant || ''}`;
  // 收/付款方式里写的是真账户；方式为空或只写了优惠名时，才从文字里猜一个。
  // 猜出来的账户不能当「钱从哪来」的依据（不计收支行会因此凭空多出一个付款账户）
  const realAccount = primaryAccount(accountText);
  const guessedAccount = realAccount ? null : guessAccountName(text);
  return {
    skip: false,
    neutral,
    type,
    amount_cents: amountCents,
    txn_date: normalizeDate(date, dateOrder),
    merchant: fpMerchant(merchant, desc) || null,
    // 状态列是我们自己导出时的枚举（cleared / pending）时不拼进备注：导出再导入一次后备注会变成「餐饮/午餐 · 午饭 · cleared」
    note: [categoryText, desc, /^(cleared|pending)$/i.test(String(status || '').trim()) ? '' : status]
      .filter(Boolean).join(' · ').slice(0, 200) || null,
    category_hint: categoryText || null,
    kind_hint: kindText || null,
    text,
    account_hint: realAccount || guessedAccount || null,
    account_guessed: !realAccount && !!guessedAccount,
    order_no: orderNo || null,
  };
}

/** 年在前（2026-03-04 / 2026年3月4日 / 2026.03.04）与年在后（03/04/2026）两种写法 */
const YEAR_FIRST_RE = /(20\d{2})[-/年.](\d{1,2})[-/月.](\d{1,2})/;
const YEAR_LAST_RE = /(\d{1,2})[-/.](\d{1,2})[-/.](20\d{2}|\d{2})/;
/** 紧凑写法 20260304：银行流水里很常见，原来整份文件会因为日期全不认而被丢 */
const COMPACT_RE = /^(\d{4})(\d{2})(\d{2})$/;

/**
 * 把账单里的日期文本规范成 YYYY-MM-DD。
 * 解析不出、月不在 1–12、或日不在该月范围内（按 new Date(y, m, 0) 取当月天数，闰年自然正确）时返回 null：
 * 猜成「今天」会让脏日期静默进库，调用方必须按「无法识别」处理。
 * @param {string} v 日期文本
 * @param {'mdy'|'dmy'} [yearLastOrder] 年在后的写法（03/04/2026）按哪种口径：默认月/日/年。
 *   单行看不出是月/日还是日/月，口径必须由整份文件统一决定（见 parseBill 的 dateOrder），不能各行各猜。
 */
function normalizeDate(v, yearLastOrder = 'mdy') {
  const s = String(v || '').trim();
  let y, mo, d;
  let m = s.match(YEAR_FIRST_RE);
  if (m) {
    [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  } else {
    m = s.match(YEAR_LAST_RE);
    if (!m) {
      // 紧凑写法（20260304）没有分隔符，两个正则都不认
      m = s.match(COMPACT_RE);
      if (!m) return null;
      [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    } else {
      const a = Number(m[1]);
      const b = Number(m[2]);
      let yy = Number(m[3]);
      // 两位年份按 POSIX 惯例补世纪：00–69 → 20xx，70–99 → 19xx
      if (m[3].length === 2) yy = yy <= 69 ? 2000 + yy : 1900 + yy;
      [y, mo, d] = yearLastOrder === 'dmy' ? [yy, b, a] : [yy, a, b];
    }
  }
  if (mo < 1 || mo > 12) return null;
  if (d < 1 || d > new Date(y, mo, 0).getDate()) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/* --------------------------------- 主解析器 -------------------------------- */

function parseBill(buffer) {
  let rows;
  let text;
  let encoding;
  let fromXlsx = false;
  if (xlsx.isXlsx(buffer)) {
    // 微信「下载账单」给的就是 Excel，按 xlsx 读第一张工作表
    try {
      rows = xlsx.readFirstSheet(buffer);
      fromXlsx = true;
      encoding = 'xlsx';
      text = rows.slice(0, 60).map((r) => r.join(',')).join('\n');
    } catch (e) {
      return { source: 'unknown', encoding: 'xlsx', header: [], records: [], totalLines: 0, error: `Excel 账单解析失败：${e.message}` };
    }
  } else {
    const decoded = decodeBuffer(buffer);
    if (decoded.broken) {
      return {
        source: 'unknown', encoding: decoded.encoding, header: [], records: [], totalLines: 0,
        error: '这份文件的编码看起来坏了（出现大量无法识别的字符）：请确认是支付宝 / 微信导出的原始文件，或用 Excel 另存为「UTF-8 CSV」后再导入',
      };
    }
    encoding = decoded.encoding;
    text = decoded.text;
    rows = parseCsv(text);
  }
  const headerIdx = rows.findIndex(isHeaderRow);
  if (headerIdx < 0) {
    // 表头认不出来时先看解码结果里有没有替换字符：有就说明文件编码坏了（GBK 解码不报错，坏字节会变成乱码或替换字符）——
    // 这时给「编码坏了」的提示比「未找到有效表头」准确得多，后者会让用户以为是文件格式不对。
    if (/\uFFFD/.test(String(text || ''))) {
      return {
        source: 'unknown', encoding, header: [], records: [], totalLines: rows.length,
        error: '这份文件的编码看起来坏了（出现无法识别的字符）：请确认是支付宝 / 微信导出的原始文件，或用 Excel 另存为「UTF-8 CSV」后再导入',
      };
    }
    return { source: 'unknown', encoding, header: [], records: [], totalLines: rows.length, error: '未找到有效表头，请确认为支付宝/微信导出的 CSV 或 Excel（.xlsx）账单' };
  }
  const header = rows[headerIdx];
  const source = detectSource(header, text);
  // 表头之后的每一行都要有账可查：列数 ≤2 或只剩分隔符 / 空白的行原来被直接滤掉且完全不计数，
  // 用户看到「导入 N 笔」却不知道文件里还有几行没进库。fileRows 是文件里的行数，dropped 是这一步丢掉的行数
  const rawBody = rows.slice(headerIdx + 1);
  const body = rawBody.filter((r) => r.length > 2 && r.join('').replace(/[-,\s]/g, '').length > 0);
  const dropped = rawBody.length - body.length;

  // 日期列逐个候选试：银行流水常把「交易日期」与「交易时间」分两列，先绑「交易时间」会让整份文件 0 条入库
  // （normalizeDate('14:23:05') 解析不出来）。先挑「能解析出日期」的第一个候选；全都解析不出来时保留第一个，
  // 错误信息才指得对。
  let iDate = -1;
  for (const cand of ['交易日期', '日期', 'date', '交易时间', '时间']) {
    const idx = headerIndex(header, [cand]);
    if (idx < 0) continue;
    if (iDate < 0) iDate = idx;
    if (body.slice(0, 20).some((r) => normalizeDate(String(r[idx] ?? '')))) { iDate = idx; break; }
  }
  if (fromXlsx && iDate >= 0) {
    // Excel 常把日期存成序列值（46340.85）；只对日期列还原，其他列的数字不能乱动
    for (const r of body) {
      const v = String(r[iDate] ?? '').trim();
      if (/^\d+(\.\d+)?$/.test(v)) {
        const n = Number(v);
        if (n > 20000 && n < 70000) r[iDate] = xlsx.serialToText(n);
      }
    }
  }
  const iDir = headerIndex(header, ['收/支', '收支', '类型', '方向']);
  const iAmount = headerIndex(header, ['金额(元)', '金额', 'amount']);
  const iMerchant = headerIndex(header, ['交易对方', '对方', 'merchant', '商家']);
  const iDesc = headerIndex(header, ['商品说明', '商品', '备注', '描述', '说明', 'note', 'detail']);
  const iCategory = headerIndex(header, ['交易分类', '分类', 'category']);
  // 微信没有「交易分类」，语义在「交易类型」列（转入零钱通-来自零钱 / 零钱提现 / 信用卡还款）
  const iKind = headerIndex(header, ['交易类型']);
  // 「账户余额」是余额不是账户名：绑上去会按每个余额值自动建一个垃圾账户（实测银行流水式表头就是这么建的）
  const iAccount = headerIndex(header, ['收/付款方式', '支付方式', '付款方式', '账户', 'account'], /余额/);
  const iStatus = headerIndex(header, ['当前状态', '交易状态', '状态', 'status']);
  const iOrder = headerIndex(header, ['交易订单号', '交易单号', '订单号', 'order']);
  // 银行流水常把金额拆成「收入金额 / 支出金额」两列且没有收/支列：方向由「哪一列有值」决定。
  // 只认一列的话，另一半的行金额为空被丢弃，剩下的行又没方向 —— 收入被静默记成支出。
  const iIncome = headerIndex(header, ['收入金额', '收入(元)', '贷方金额', '存入金额', '收入']);
  const iExpense = headerIndex(header, ['支出金额', '支出(元)', '借方金额', '支取金额', '支出']);
  const splitAmounts = iDir < 0 && iIncome >= 0 && iExpense >= 0 && iIncome !== iExpense;

  // 年在后的日期（03/04/2026）单行看不出是月/日还是日/月：先扫全表定一个口径 ——
  // 有一行首段 > 12 就是日/月/年，有一行次段 > 12 就是月/日/年；两者都有或都没有就按月/日/年，并在 warnings 里点名。
  // 逐行各自判断会造成「同一份文件一半记错月、一半被丢」的分裂口径。
  let firstGt12 = false;
  let secondGt12 = false;
  let yearLastRows = 0;
  if (iDate >= 0) {
    for (const r of body) {
      const cell = String(r[iDate] ?? '').trim();
      if (YEAR_FIRST_RE.test(cell)) continue;
      const m = cell.match(YEAR_LAST_RE);
      if (!m) continue;
      yearLastRows += 1;
      if (Number(m[1]) > 12) firstGt12 = true;
      if (Number(m[2]) > 12) secondGt12 = true;
    }
  }
  const dateOrder = firstGt12 && !secondGt12 ? 'dmy' : 'mdy';

  const records = [];
  const neutralRecords = []; // 提现 / 充值 / 余额宝转出等「不计收支」记录，默认不入库
  let skipped = 0;
  let invalid = 0;
  // 支付宝：判断退款行的原支付有没有真的完成。
  // 优先按交易订单号配对；退款行没有订单号时才退回「同金额」比较 ——
  // 只按金额配对会误伤：商家 A 有一笔 88.00 的交易关闭、商家 B 有一笔 88.00 的真实退款，
  // 后者会被当成「原支付没完成」直接跳过，钱真退回来了却没入库
  const closedRows = source === 'alipay' && iStatus >= 0
    ? body.filter((r) => CLOSED_STATUS.test(String(r[iStatus] || '')))
    : [];
  const closedOrders = new Set(closedRows
    .map((r) => (iOrder >= 0 ? String(r[iOrder] || '').trim() : ''))
    .filter(Boolean));
  // 「商家 + 金额」配对键：支付宝的退款行有自己的订单号（与原支付不同），所以订单号对不上是常态；
  // 只按金额配对会误伤 —— 商家 A 有一笔 88.00 交易关闭、商家 B 有一笔 88.00 真实退款，
  // 后者会被当成「原支付没完成」直接跳过，钱真退回来了却没入库
  const closedKeys = new Set(iMerchant >= 0 && iAmount >= 0
    ? closedRows.map((r) => `${String(r[iMerchant] ?? '').trim()}|${String(r[iAmount] ?? '').trim()}`)
    : []);
  const closedAmounts = new Set(iAmount >= 0 ? closedRows.map((r) => String(r[iAmount] ?? '').trim()) : []);
  // 配不到「交易关闭」原支付、按收入记的退款笔数：导入记录里要点名，让用户核对
  let refundUnpaired = 0;
  for (const r of body) {
    const status = iStatus >= 0 ? r[iStatus] : '';
    let amountText = iAmount >= 0 ? r[iAmount] : '';
    let direction = iDir >= 0 ? r[iDir] : '';
    if (splitAmounts) {
      // 两列金额：哪一列有值就是哪种方向（表头扫描阶段已确认没有收/支列）
      const inc = String(r[iIncome] ?? '').trim();
      const exp = String(r[iExpense] ?? '').trim();
      if (safeCents(inc) > 0) { direction = '收入'; amountText = inc; }
      else if (safeCents(exp) > 0) { direction = '支出'; amountText = exp; }
      else { direction = ''; amountText = ''; }
    }
    let forceIncome = false;
    if (status) {
      const s = String(status);
      if (source === 'wechat') {
        // 退款两行都入库：全额退款净额 0，部分退款才不丢净额
        if (NO_MONEY_STATUS.test(s)) { skipped++; continue; }
      } else if (source === 'alipay') {
        if (NO_MONEY_STATUS.test(s)) { skipped++; continue; }
        if (REFUND_STATUS.test(s)) {
          // 订单号对得上就认订单号；否则按「商家 + 金额」；没有商家列才退回纯金额
          const orderNo = iOrder >= 0 ? String(r[iOrder] || '').trim() : '';
          const merchantText = iMerchant >= 0 ? String(r[iMerchant] || '').trim() : '';
          const amtText = String(amountText).trim();
          const paired = (orderNo && closedOrders.has(orderNo))
            || (iMerchant >= 0 ? closedKeys.has(`${merchantText}|${amtText}`) : closedAmounts.has(amtText));
          if (paired) { skipped++; continue; } // 原支付没完成，两行都不入库
          refundUnpaired++;
          forceIncome = true; // 钱确实退回来了，按收入记（与「退款不冲减原支出」口径一致）
        }
      } else if (SKIP_STATUS_GENERIC.test(s)) { skipped++; continue; }
    }
    const norm = normalizeRow({
      date: iDate >= 0 ? r[iDate] : '',
      direction,
      amountText,
      merchant: iMerchant >= 0 ? r[iMerchant] : '',
      desc: iDesc >= 0 ? r[iDesc] : '',
      categoryText: iCategory >= 0 ? r[iCategory] : '',
      kindText: iKind >= 0 ? r[iKind] : '',
      accountText: iAccount >= 0 ? r[iAccount] : '',
      status,
      orderNo: iOrder >= 0 ? r[iOrder] : '',
      dateOrder,
    });
    if (forceIncome) {
      // 支付宝的退款行收/支写的是「不计收支」，但钱是退回来的：按收入入库才不丢这笔钱
      norm.neutral = false;
      norm.type = 'income';
    }
    if (norm.neutral) {
      const semantic = `${norm.kind_hint || ''} ${norm.category_hint || ''} ${norm.note || ''}`;
      if (YIELD_RE.test(semantic)) {
        // 理财收益发放是收入：钱真的变多了，记成转账会把钱从产品账户里搬出去
        norm.neutral = false;
        norm.type = 'income';
      } else if (NOT_OWN_RE.test(`${norm.account_hint || ''} ${semantic}`)) {
        // 亲情卡 / 因公付：钱不是本人账户出的，但消费是真实发生的——按支出入库，
        // 付款账户建成代付账户（不动本人任何账户余额）；信用卡还款仍留在不计收支里按转账记
        norm.not_own = true;
        if (!/还款/.test(norm.text || '')) { norm.neutral = false; norm.type = 'expense'; }
      }
    }
    // 金额 ≤ 0（负数 / 0 / 解析不出）与日期无法识别的行一律不入库：
    // 取绝对值可能把退款行记成支出，猜成今天会把脏日期写进流水，方向猜错比不导入更糟
    if (norm.skip || !(norm.amount_cents > 0) || !norm.txn_date) { invalid++; continue; }
    if (norm.neutral) neutralRecords.push(norm);
    else records.push(norm);
  }

  // 绑错列、缺列、日期口径这些问题在导入前用户看不出来（预览只显示解析后的结果），
  // 这里把能判断的都点出来，由预览页与开放 API 一起回给调用方。
  const warnings = [];
  if (records.length + neutralRecords.length > 0) {
    if (iDir < 0 && !splitAmounts) {
      warnings.push('没找到「收/支」列：所有行都按支出记。文件里有收入的话，请把表头改成「收/支」或补一列再导');
    }
    if (iDir >= 0 && iKind === iDir) {
      warnings.push(`「${header[iDir]}」同时被当成收/支列和交易类型列：收支方向可能判断错`);
    }
    if (!splitAmounts && iIncome >= 0 && iExpense >= 0 && (iAmount === iIncome || iAmount === iExpense)) {
      warnings.push(`文件有「${header[iIncome]}」和「${header[iExpense]}」两列金额，金额只取了「${header[iAmount]}」：另一列有值的行会被丢弃`);
    }
    if (iAccount < 0 && header.some((h) => /余额/.test(String(h)))) {
      warnings.push('「账户余额」是余额不是账户名，没有当成付款账户：这些行会按说明文字猜账户，或落到你选的默认账户');
    }
    if (yearLastRows > 0) {
      if (dateOrder === 'dmy') {
        warnings.push('日期按「日/月/年」解析（文件里有 25/03/2026 这类首段大于 12 的日期），整份文件统一按这个口径');
      } else if (firstGt12 && secondGt12) {
        warnings.push('文件里的日期两种写法混着出现（既有 25/03/2026 也有 03/25/2026）：统一按「月/日/年」解析，导入后请核对日期');
      } else if (!secondGt12) {
        warnings.push('日期按「月/日/年」解析（文件里的日期两段都在 12 以内，两种写法都说得通）。如果文件是「日/月/年」，请把日期改成 YYYY-MM-DD 再导');
      }
    }
  }
  // 每个字段取自哪一列：预览页要显示出来，绑错列时用户才看得出来
  const binding = {
    date: iDate >= 0 ? header[iDate] : null,
    direction: splitAmounts ? null : (iDir >= 0 ? header[iDir] : null),
    amount: splitAmounts ? `${header[iIncome]} / ${header[iExpense]}` : (iAmount >= 0 ? header[iAmount] : null),
    merchant: iMerchant >= 0 ? header[iMerchant] : null,
    account: iAccount >= 0 ? header[iAccount] : null,
    order: iOrder >= 0 ? header[iOrder] : null,
    splitAmounts,
    dateOrder,
  };
  return {
    source, encoding, header, binding, warnings,
    records, neutralRecords, totalLines: rows.length, fileRows: rawBody.length, dropped, skipped, invalid, refundUnpaired,
  };
}

/* --------------------------------- 执行导入 -------------------------------- */

/**
 * 解析缓存：ai.resolveCategoryId / resolveAccountId 每次调用都要把本账本的分类表（约 250 条）
 * 或账户表整份查出来物化成数组，逐行调用就是「行数 × 表大小」——2 万行约 8 万次全表查询，
 * 而且全程在导入事务里持着写锁。账单里同一种写法（交易分类、收/付款方式、关键词分类）会重复上千次，
 * 按「写法 → 结果」缓存后，查询次数只与不同写法的种数有关（通常几十种），与行数无关。
 * 匹配规则仍只有 ai.js 一份，这里不复制任何判定逻辑。
 * 账户表在导入过程中会被自动建户插入新行，所以建户后必须清空账户缓存：
 * 否则「解析不到」的老结果会让刚建出来的账户永远匹配不上。
 */
function makeResolvers(ledgerId) {
  const categoryCache = new Map();
  const accountCache = new Map();
  const reactivated = [];
  return {
    categoryId: (hint, kind) => {
      if (!hint) return null;
      const key = `${kind}|${hint}`;
      if (!categoryCache.has(key)) categoryCache.set(key, resolveCategoryId(ledgerId, hint, kind));
      return categoryCache.get(key);
    },
    accountId: (hint) => {
      if (!hint) return null;
      if (!accountCache.has(hint)) {
        let id = resolveAccountId(ledgerId, hint);
        if (!id) id = reactivateArchived(ledgerId, hint, reactivated);
        accountCache.set(hint, id);
      }
      return accountCache.get(hint);
    },
    /** 自动建户之后调用：账户表变了，旧的账户解析结果整体作废 */
    resetAccounts: () => accountCache.clear(),
    /** 本次导入里被恢复的停用账户名（写进导入记录，用户能核对） */
    reactivated,
  };
}

/**
 * 账单里出现「已停用的同名账户」：不能静默新建一个同名账户（历史被拆到两个同名账户上），
 * 也不能把流水记进停用账户（账户总览与净资产都不含停用账户，钱会凭空消失）。
 * 账单证明这个账户还在用 → 恢复它并返回 id；没有同名停用账户返回 null。
 * 名字按 resolveAccountId 同一口径去空白后精确比对，不做模糊匹配（免得恢复错账户）。
 */
function reactivateArchived(ledgerId, name, reactivated) {
  const norm = (s) => String(s || '').replace(/\s/g, '');
  const hint = norm(name);
  const row = all('SELECT id, name FROM accounts WHERE ledger_id = ? AND is_archived = 1', ledgerId)
    .find((a) => norm(a.name) === hint);
  if (!row) return null;
  run('UPDATE accounts SET is_archived = 0 WHERE id = ? AND ledger_id = ?', row.id, ledgerId);
  reactivated.push(row.name);
  return Number(row.id);
}

/**
 * 去重指纹：日期 + 金额 + 商家 + 订单号 + 收支方向。只用前三项会把「同日同额同商家」的两笔真实交易吞掉一笔；
 * 不带方向的话，没有订单号的通用 CSV 里同一天的同额支出和同额收入也会互相顶掉
 */
const fingerprint = (date, cents, merchant, orderNo, type) => `${date}|${cents}|${merchant || ''}|${orderNo || ''}|${type || ''}`;

/**
 * 一行记录的指纹。没有订单号的行按「同一份文件里第几次出现」编号（seenCounts 跨行累积）：
 * 否则「同日同额同商家」的第二笔真实交易会被当重复吞掉。序号按文件内容算，同一份文件重复导入时稳定，幂等仍成立。
 */
function rowFingerprint(rec, seenCounts) {
  const base = fingerprint(rec.txn_date, rec.amount_cents, rec.merchant, rec.order_no, rec.type);
  if (rec.order_no) return base;
  const n = seenCounts.get(base) || 0;
  seenCounts.set(base, n + 1);
  return `${base}#${n}`;
}

/**
 * 预载账本里已有导入行的指纹集合。预览与提交共用这一份口径：两边各算各的，
 * 就会出现「预览说 0 笔重复，提交却跳过了几笔」（或反过来），用户核对完才发现数字对不上。
 * 已软删的导入行也要算进来：用户删过某笔导入行后重导同一份文件，不带上它们就会把已删的行原样再入库一遍
 * （等于复活用户删掉的东西）。
 * 只取本次记录覆盖的日期区间：指纹里带日期，区间外的行不可能命中；全量预载在十万行时
 * 内存峰值上百 MB、耗时数秒，而且全程同步阻塞事件循环（/healthz 跟着卡）。
 */
function buildDupSet(ledgerId, list) {
  const set = new Set();
  // 没有记录可比：下面不带日期区间就是整本账全表扫描（十万行时内存上百 MB、全程同步阻塞 /healthz）
  if (!list || !list.length) return set;
  const dates = list.map((r) => r.txn_date).filter(Boolean).sort();
  const [minDate, maxDate] = dates.length ? [dates[0], dates[dates.length - 1]] : [null, null];
  // 不限 source：手工 / 周期账单 / 订阅 / 开放 API / AI 记的流水同样要参与去重 ——
  // 否则把「导出 CSV」再导入回同一账本时，这些行不在指纹集合里，会整批重复入库（金额翻倍），
  // 而预览还显示「0 笔重复」。
  for (const t of all(
    'SELECT txn_date, amount_base_cents, merchant, note, ai_json, type FROM transactions WHERE ledger_id = ?'
    + (minDate ? ' AND txn_date BETWEEN ? AND ?' : ''),
    ledgerId, ...(minDate ? [minDate, maxDate] : [])
  )) {
    let meta = null;
    try { meta = t.ai_json ? JSON.parse(t.ai_json) : null; } catch { /* 旧记录的 ai_json 不是 JSON */ }
    // 商家口径与导入侧一致（fpMerchant）：手工记的行商家是 NULL、文字在备注里
    const base = fingerprint(t.txn_date, t.amount_base_cents, fpMerchant(t.merchant, t.note), meta && meta.order_no, t.type);
    set.add(base);
    // 没有订单号的行：导入时指纹带「文件内第几次出现」（见 rowFingerprint），老记录按第一次出现算
    if (!(meta && meta.order_no)) set.add(`${base}#0`);
    // 导入时把原始指纹存进了 ai_json：用户事后改过金额 / 商家 / 日期也能对上，不会把同一行再导一遍
    if (meta && meta.import_fp) set.add(String(meta.import_fp));
  }
  return set;
}

/**
 * 预览用：这份记录里有多少条已经在库里（重复导入同一份文件时用）。
 * 指纹口径与 importRecords 逐字一致（同一份 buildDupSet + rowFingerprint）：预览说几笔，提交就跳几笔。
 * 只按 records 算：「不计收支」行是否入库用户还没选，页面上的「实际新增约 N 笔」也是拿 records 的条数减的。
 */
function duplicateFlags(ledgerId, records) {
  const list = records || [];
  const dupSet = buildDupSet(ledgerId, list);
  const seenCounts = new Map();
  return list.map((r) => dupSet.has(rowFingerprint(r, seenCounts)));
}

function estimateDuplicates(ledgerId, records) {
  return duplicateFlags(ledgerId, records).filter(Boolean).length;
}

/**
 * 单次导入最多自动新建多少个账户。脏数据（列错位、把「交易对手」当成付款方式）会让每行都建一个新账户，
 * 2 万行的闸门内最多能建 2 万个 —— 账户总览、净资产与每页的账户下拉全被垃圾账户灌满，只能逐个手工删。
 * 超限后不再新建，这些行按「没认出账户」走默认账户兜底（结果里会计数，用户能核对）。
 */
const MAX_AUTO_ACCOUNTS = 20;

function ensureAccount(ledgerId, name, createdList, resolvers) {
  if (!name) return null;
  const id = resolvers.accountId(name);
  if (id) return id;
  if (createdList.length >= MAX_AUTO_ACCOUNTS) { resolvers.accountCapped = true; return null; }
  const type = inferAccountType(name);
  const icon = ACCOUNT_TYPE_MAP[type]?.icon || '📦';
  const r = run(
    `INSERT INTO accounts (ledger_id, name, type, icon, currency, initial_cents, balance_cents, sort_order, note, created_at)
     VALUES (?,?,?,?,?,0,0,999,?,?)`,
    ledgerId, String(name).slice(0, 30), type, icon, txn.baseCurrency(), '由账单导入自动创建', nowStr()
  );
  createdList.push(name);
  resolvers.resetAccounts();
  return r.lastInsertRowid;
}

/**
 * 代付卡账户（亲情卡 / 因公付）：钱不是本人出的。账户只用来记「谁代付了多少」，
 * 类型归 other、不计入净资产，绝不动本人账户的余额。
 */
function ensureForeignAccount(ledgerId, name, createdList, resolvers) {
  if (!name) return null;
  const id = resolvers.accountId(name);
  if (id) return id;
  // 与 ensureAccount 同一道闸：原来这里没有上限，一份「每行付款方式都不同写法」的脏账单
  // 能一次自动建出上万个账户（上限是 MAX_IMPORT_ROWS），账户下拉与净资产全被垃圾账户灌满
  if (createdList.length >= MAX_AUTO_ACCOUNTS) { resolvers.accountCapped = true; return null; }
  const r = run(
    `INSERT INTO accounts (ledger_id, name, type, icon, currency, initial_cents, balance_cents, sort_order, note, include_in_net, created_at)
     VALUES (?,?,?,?,?,0,0,999,?,0,?)`,
    ledgerId, String(name).slice(0, 30), 'other', '🤝', txn.baseCurrency(), '他人代付（亲情卡 / 因公付），不计入净资产', nowStr()
  );
  createdList.push(name);
  resolvers.resetAccounts();
  return r.lastInsertRowid;
}

/** 理财产品 / 零钱账户名：这些行的两端一边是产品账户、一边是银行卡（长的排前面，否则「零钱」会先吃掉「零钱通」） */
const PRODUCT_RE = /余额宝|余利宝|零钱通|理财通|零钱/;
/** 不是本人账户付的钱（亲情卡 / 因公付）：不该动账本的账 */
const NOT_OWN_RE = /亲情卡|因公付/;
/** 理财收益发放是收入不是转账：记成转账会把钱从产品账户里搬出去，方向正好相反 */
const YIELD_RE = /收益发放|收益到账|分红/;
/** 「转出到银行卡」里的泛指词：真正收到钱的是收/付款方式里那张具体卡，不能拿通用账户顶 */
const GENERIC_DEST_RE = /^(银行卡|信用卡|现金)$/;
/** 交易对方是银行（提现 / 还款行的名字写法）：用来判断「对方」列写的是不是账户 */
const BANK_RE = /银行|农信|信用社|邮政/;

/**
 * 「不计收支」行的两端账户，必须按账单语义推——原来用 guessAccountName 从说明文字里猜，
 * 会把「支付宝转入到余利宝」猜成 支付宝→支付宝（方向反了），或者猜不出就落进「外部往来账户」。
 *
 *   · 转入 / 购买 / 来自：付款账户 → 产品账户（来源优先取「来自X」，其次收/付款方式）
 *   · 转出 / 提现 / 到：产品账户 → 目标账户（目标优先取「到X」，其次收/付款方式）
 *   · 还款：付款账户 → 欠款账户（交易对方是发卡行，落到「XX信用卡」或花呗上）
 *   · 提现到卡：付款账户 → 交易对方那家银行的储蓄卡
 *   · 转入 / 充值（没有产品账户）：对方那家银行的储蓄卡 → 支付宝余额
 *
 * 亲情卡 / 因公付的消费行与理财收益发放行已在 parseBill 里改成分类收支，不走这里；
 * 亲情卡还的信用卡款仍然走「还款」分支，付款侧是代付卡账户。
 *
 * 推不出两端就返回 null：宁可少记一笔，也不能把钱记成反方向。
 * @returns {{from:?string, to:string[]}|null}
 */
function neutralSides(rec) {
  // 付款账户只认账单「收/付款方式」里写的：方式为空或只写优惠名时从文字里猜出来的账户不能当出处，
  // 否则「信用卡还款」会凭空记成从通用「信用卡」账户转出
  const pay = rec.account_guessed ? null : (rec.account_hint || null);
  const text = `${rec.kind_hint || ''} ${rec.category_hint || ''} ${rec.note || ''}`;
  const product = (text.match(PRODUCT_RE) || [])[0] || null;
  const fromWord = (text.match(/来自\s*([^\s，,、-]+)/) || [])[1] || null;
  // 「已到账 / 资金已到账」是状态不是目标账户：照原样会把「账」当成账户名建出来
  const toWord = (text.match(/到(?!账|帐)\s*([^\s，,、-]+)/) || [])[1] || null;
  // 「转入到 X」里既有「转入」又有「到」：先判转入，否则会被当成转出
  if (product && /转入|购买|来自/.test(text)) return { from: fromWord || pay, to: [product] };
  if (product && /转出|提现|到/.test(text)) {
    // 「余额宝-转出到银行卡」的「银行卡」只是泛指，落到通用账户上等于钱凭空消失；
    // 真正收到钱的是收/付款方式里那张卡
    const dest = toWord && GENERIC_DEST_RE.test(toWord) ? null : toWord;
    return { from: product, to: [dest, pay].filter(Boolean) };
  }
  if (/还款/.test(text)) {
    // 欠款账户只解析不新建：账户名对不上时新建一个「XX信用卡」只会多一个垃圾账户。
    // 微信的对方已经写明卡种（「徽商银行信用卡还款」），再拼一个「信用卡」就成了对不上任何账户的怪名字
    const cp = String(rec.merchant || '').trim().replace(/还款$/, '');
    const card = /信用卡$/.test(cp) ? cp : `${cp}信用卡`;
    return { from: pay, to: cp ? [card, cp] : [] };
  }
  // 提现到卡：交易对方就是那家银行（支付宝「提现-实时提现」），目标账户按储蓄卡解析（只解析不新建）。
  // 对方不是银行时不走这条：说明文字里的「提现到银行卡」仍按原来的关键词兜底
  if (/提现/.test(text) && BANK_RE.test(String(rec.merchant || ''))) {
    const cp = String(rec.merchant || '').trim();
    return { from: pay, to: cp ? [`${cp}储蓄卡`, cp] : [] };
  }
  // 转入 / 充值：钱从对方那家银行进来，进的是支付宝余额（收/付款方式为空时，「余额」就是支付宝账户本身）
  if (/转入|充值/.test(text)) {
    const bank = (text.match(/([\u4e00-\u9fa5]{2,6}银行)/) || [])[1] || null;
    if (bank) return { from: `${bank}储蓄卡`, to: [pay, '余额'].filter(Boolean) };
  }
  // 普通转账 / 充值：对方账户从说明文字里找（只解析不新建——猜错名字宁可少记一笔）
  const guess = guessAccountName(`${rec.kind_hint || ''} ${rec.text || ''}`);
  if (guess) return { from: pay, to: [guess] };
  return null;
}

/**
 * 「不计收支」行的两端账户里，哪些名字允许在导入时自动新建。
 * 只有理财产品（余利宝 / 余额宝 / 零钱通…）：账单里必然出现、账本里可能还没建。
 * 银行卡、商家名、「账」这类从文字里抠出来的词建出来就是垃圾账户，宁可不导入。
 */
function isAutoCreatableAccount(name) {
  return PRODUCT_RE.test(String(name || ''));
}

/** 代付卡账户名（亲情卡 / 因公付）：钱不是本人出的，导入时按代付账户新建、不计入净资产 */
function isForeignPayAccount(name) {
  return NOT_OWN_RE.test(String(name || ''));
}

/**
 * 把解析结果写入数据库
 * @param {object} o
 * @param {boolean} [o.includeNeutral] 是否同时导入「不计收支」记录（提现 / 充值等），缺省为 true：
 *   账单里的每一行都要入库，用户不接受「默认跳过」，只有显式传 false 才不导
 * @param {object} [o.parseStats] 解析层的行数（fileRows / dropped / skipped / invalid）：写进导入记录与返回体，
 *   否则解析阶段丢掉的行不在任何账上
 * @returns {{imported:number, skipped:number, failed:number, createdAccounts:string[], reactivatedAccounts:string[], failedRows:object[], jobId:number}}
 */
function importRecords({
  ledgerId, userId, records, neutralRecords = [], includeNeutral = true,
  source, fileName, autoCreateAccount = true, defaultAccountId = null, parseStats = null,
}) {
  const createdAccounts = [];
  // 失败明细：用户要照着订单号去账单详情里查真实付款方式（导出文件里常没有这一列）
  const failedRows = [];
  const noteFailed = (rec, reason) => {
    if (failedRows.length < 200) {
      failedRows.push({
        txn_date: rec.txn_date, amount_cents: rec.amount_cents,
        merchant: rec.merchant || '', order_no: rec.order_no || '', reason,
      });
    }
  };
  let imported = 0, skipped = 0, failed = 0, accountFailed = 0, guessedAccounts = 0, fallbackAccounts = 0;
  const list = includeNeutral ? records.concat(neutralRecords) : records.slice();
  // 账单币种无法从 CSV 得知，一律按本位币记
  const currency = txn.baseCurrency();
  // 默认账户必须属于本账本：传进来的 id 可能是别的账本的账户
  const fallbackAccountId = txn.pickAccount(ledgerId, defaultAccountId);
  // 预载已有记录指纹，避免重复导入（与预览的「已经在账本里」同一份口径，见 buildDupSet）
  const dupSet = buildDupSet(ledgerId, list);
  // 没有订单号的行按「同一份文件里第几次出现」编号：否则「同日同额同商家」的第二笔真实交易会被当重复吞掉
  const seenCounts = new Map();

  // 解析层的行数（文件行数 / 解析阶段丢掉的行）：import_jobs.total 是解析后的条数，
  // 解析层丢的行不在账上；加列要动 db.js，所以只写进导入记录的说明与返回体
  const parse = parseStats ? {
    fileRows: Number(parseStats.fileRows) || 0,
    dropped: Number(parseStats.dropped) || 0,
    skipped: Number(parseStats.skipped) || 0,
    invalid: Number(parseStats.invalid) || 0,
    refundUnpaired: Number(parseStats.refundUnpaired) || 0,
  } : null;
  let warnings = [];
  let jobId = 0;
  // 分类 / 账户解析按「写法 → 结果」缓存：同一份账单里写法高度重复，缓存后不必逐行全表查
  const resolvers = makeResolvers(ledgerId);

  // 行内「这一行不入库」的信号：抛出它让外层的 SAVEPOINT 回滚这一行（这一行自动建的账户一起撤掉），
  // 计数与失败原因在抛出前已经记过了
  const ROW_SKIPPED = { rowSkipped: true };

  tx(() => {
    for (const rec of list) {
      try {
        // 逐行套一层事务（内层是 SAVEPOINT）：这一行自动建的账户与写入的流水同生共死 ——
        // 失败的行不留孤儿账户（原来一侧建了户、另一侧解析不出来，这一行失败却把账户留在账本里）
        tx(() => {
        const fp = rowFingerprint(rec, seenCounts);
        if (dupSet.has(fp)) { skipped++; return; }

        let categoryId = null;
        let toAccountId = null;
        let accountId;
        let accountGuessed = !!rec.account_guessed;

        if (rec.neutral) {
          // 提现 / 充值 / 还款 / 理财申购赎回：账户之间搬钱，不计入收支。
          // 两端按账单语义推（见 neutralSides）；只缺一侧时用默认账户兜底并打标，
          // 两端都推不出才不入库——方向记反比不记更糟。
          // 账户在这一步才解析：先给推不出的行建个账户再跳过，账本里就多出没用的账户
          const sides = neutralSides(rec);
          if (!sides) { accountFailed++; failed++; noteFailed(rec, '推不出两端账户'); throw ROW_SKIPPED; }
          const resolveSide = (name, isFrom) => {
            if (!name) return null;
            // 代付卡只可能出现在付款侧：按代付账户建，不碰本人账户
            if (isFrom && rec.not_own && isForeignPayAccount(name)) {
              return autoCreateAccount ? ensureForeignAccount(ledgerId, name, createdAccounts, resolvers) : resolvers.accountId(name);
            }
            return autoCreateAccount && isAutoCreatableAccount(name)
              ? ensureAccount(ledgerId, name, createdAccounts, resolvers)
              : resolvers.accountId(name);
          };
          let fromId = resolveSide(sides.from, true);
          let toId = null;
          for (const cand of sides.to) { toId = resolveSide(cand, false); if (toId) break; }
          // 只缺一侧且给了默认账户：用默认账户兜底并打 account_guessed 标记（原来缺一侧就整行丢掉，
          // 等于悄悄跳过账单里的一行）。两端都推不出、或兜底后变成同一账户，才是确实无法判定
          let fallbackUsed = false;
          if (fallbackAccountId && (!fromId !== !toId)) {
            if (!fromId) fromId = fallbackAccountId; else toId = fallbackAccountId;
            fallbackUsed = true;
          }
          if (!fromId || !toId || Number(fromId) === Number(toId)) {
            accountFailed++; failed++;
            noteFailed(rec, !fromId ? '转出账户不明' : !toId ? '转入账户对不上' : '两端是同一账户');
            throw ROW_SKIPPED;
          }
          if (fallbackUsed) { fallbackAccounts++; accountGuessed = true; }
          accountId = fromId;
          toAccountId = toId;
        } else {
          if (rec.not_own) {
            // 代付卡付的消费：记成支出，但账户只能是那张代付卡——不拿默认账户顶，本人账户余额一分不动
            accountId = autoCreateAccount
              ? ensureForeignAccount(ledgerId, rec.account_hint, createdAccounts, resolvers)
              : resolvers.accountId(rec.account_hint);
          } else {
            const resolvedId = autoCreateAccount
              ? ensureAccount(ledgerId, rec.account_hint, createdAccounts, resolvers)
              : resolvers.accountId(rec.account_hint);
            // 账单没写付款方式、也没从文字里猜出能对上的账户：不能丢行，用默认账户兜底 ——
            // 但必须打标计数（原来只有「不计收支」行兜底时才计数），否则这批流水进了账本却没有任何
            // 「账户是兜底的」信号，用户无从核对，余额也可能悄悄算错
            if (!resolvedId && fallbackAccountId) { fallbackAccounts++; accountGuessed = true; }
            accountId = resolvedId || fallbackAccountId;
          }
          // 账户为空的流水会进收支、预算与报表，却不改变任何账户余额（网页记账同样强制要求账户）
          if (!accountId) {
            accountFailed++; failed++;
            // 超限与「账单本来就没写付款方式」要说清：否则用户以为是账单的问题
            // 超限、写了但对不上、根本没写，三种原因要分开：原来一律写「账单没写付款账户」，
            // 而预览里这行明明显示着账户名，用户无从判断是账单的问题还是账户名对不上
            noteFailed(rec, resolvers.accountCapped && rec.account_hint
              ? `单次导入最多自动新建 ${MAX_AUTO_ACCOUNTS} 个账户，「${rec.account_hint}」没有建，这笔没入库`
              : rec.account_hint
                ? `账单写的付款账户「${rec.account_hint}」在账本里没有，这笔没入库`
                : '账单没写付款账户');
            throw ROW_SKIPPED;
          }
          // 账单没写收/付款方式、账户是从文字里猜的：照样入库（不能丢行），但要计数并留痕，让用户能核对
          if (rec.account_guessed) guessedAccounts++;
          // 方向按内核口径判（interest / refund / reimburse 也算收入）：导出再导入时这三类的类型已还原成精确类型，
          // 这里若还只认字面 income，它们的分类会被按支出方向解析、匹配不到原分类，最后落到「其他支出」——
          // 收支方向是收入、分类却挂在支出下面，分类报表与按分类的预算口径都跟原账本对不上
          const kind = txn.typeKind(rec.type) === 'income' ? 'income' : 'expense';
          const kw = classifyByKeywords(rec.text);
          if (rec.category_hint) categoryId = resolvers.categoryId(rec.category_hint, kind);
          // 分类不跨 kind：账单自带收支方向，支出行挂到收入分类下会让报表与分类对不上（导入是直接写库的，绕过了内核的 kind 校验）
          if (!categoryId && kw) categoryId = resolvers.categoryId(kw.category, kind);
          if (!categoryId) categoryId = resolvers.categoryId(kind === 'income' ? '其他收入' : '其他支出', kind);
        }

        txn.insertTxnRow(ledgerId, userId, {
          type: rec.type, amount_cents: rec.amount_cents, currency, rate: 1,
          account_id: accountId, to_account_id: toAccountId, category_id: categoryId,
          txn_date: rec.txn_date, note: rec.note, merchant: rec.merchant,
          status: 'cleared', source: 'import',
          ai_json: JSON.stringify({
            source, order_no: rec.order_no, neutral: !!rec.neutral, import_fp: fp, account_guessed: accountGuessed,
          }),
        });
        dupSet.add(fp);
        imported++;
        }); // 逐行 SAVEPOINT 到这里
      } catch (e) {
        // 致命错误不能吞：SQLite 撞上这几种结果码会自动回滚整个事务，之后同一个 tx() 里的语句退化成
        // 自动提交、末尾 COMMIT 直接抛 cannot commit —— 表现是「导入失败」，库里却留下半份流水、
        // 且没有导入记录。整批回滚才是对的。
        if (isFatalSqliteError(e)) throw e;
        if (e === ROW_SKIPPED) continue; // 计数与失败原因在抛出前已经记过，这一行整体回滚
        failed++;
        // 原来把异常整个吞掉，用户只看到「写入失败」，无从判断是数据库忙还是数据有问题。
        // 只取异常的第一行并截断：SQLite 的报错不含账本内容，但也不能把整段堆栈塞进返回体
        noteFailed(rec, `写入失败：${String((e && e.message) || e).split('\n')[0].slice(0, 120)}`);
      }
    }
    // 余额重算与导入记录必须和流水同生共死：原来重算在提交之后，抛错时用户看到「导入失败」
    // 而流水已经入库、且没有导入记录
    if (imported > 0) recalcBalances(ledgerId);

    const messages = [];
    if (createdAccounts.length) messages.push(`自动创建账户：${createdAccounts.join('、')}`);
    if (resolvers.reactivated.length) messages.push(`已恢复停用账户：${resolvers.reactivated.join('、')}`);
    if (accountFailed) messages.push(`${accountFailed} 条未能匹配支付账户，未导入`);
    if (guessedAccounts) messages.push(`${guessedAccounts} 条的付款账户是从说明文字里猜的，请核对`);
    if (fallbackAccounts) messages.push(`${fallbackAccounts} 条的账户用默认账户兜底（账单没写付款方式），请核对`);
    if (parse) {
      messages.push(`解析阶段：文件 ${parse.fileRows} 行，按状态跳过 ${parse.skipped} 行，格式丢弃 ${parse.dropped} 行，金额或日期无效 ${parse.invalid} 行`);
      // 退款按订单号配对之后，配不到「交易关闭」原支付的退款会按收入入库：必须点名，否则用户无从核对
      if (parse.refundUnpaired) messages.push(`有 ${parse.refundUnpaired} 笔退款没配到「交易关闭」的原支付，已按收入记，请核对`);
    }
    const job = run(
      `INSERT INTO import_jobs (ledger_id, user_id, source, file_name, total, imported, skipped, failed, status, message, failed_detail, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      ledgerId, userId, source, fileName, list.length, imported, skipped, failed, 'done',
      messages.length ? messages.join('；') : null,
      // 失败明细落库：原来只放进当次响应，页面刷新就丢（导入历史里只能看到「失败 N 条」，不知道是哪几行）
      failedRows.length ? JSON.stringify(failedRows) : null,
      nowStr()
    );
    jobId = job.lastInsertRowid;
    warnings = messages;
  });
  return {
    imported, skipped, failed, createdAccounts, reactivatedAccounts: resolvers.reactivated,
    failedRows, guessedAccounts, fallbackAccounts,
    parse, warnings, jobId,
  };
}

/* --------------------------------- 导出 ---------------------------------- */

/**
 * CSV 单元格转义。
 * 以 = + - @ 或制表符开头的内容在 Excel 里会被当成公式执行（CSV 注入），
 * 这类单元格前面加一个单引号；纯数字（金额、日期）保持原样，否则求和会失效
 */
function csvEscape(v) {
  const s = v === null || v === undefined ? '' : String(v);
  const risky = /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s);
  const out = risky ? `'${s}` : s;
  // 单独一个 \r 也要加引号：否则 Excel / WPS 会把它当换行把这一行拆成两行
  return /[",\n\r]/.test(out) ? `"${out.replace(/"/g, '""')}"` : out;
}

// 新列一律追加在末尾：已有的 14 列顺序不变，别人拿旧表头解析的脚本不受影响
// 订单号追加在末尾（前 14 列顺序不变，旧解析脚本不受影响）：导入侧按「订单号」列绑定，
// 导出再导入回同一账本时指纹才对得上（否则库里带订单号的行与 CSV 行的指纹永远不同）。
const EXPORT_HEADER = ['日期', '类型', '金额', '币种', '折算金额', '分类', '账户', '转入账户', '成员', '商家', '备注', '标签', '来源', '状态',
  '流水号', '汇率', '是否可报销', '报销时间', '分摊', '附件数', '订单号'];

/** 导入时存进 ai_json 的订单号（手工记的流水没有）；解析失败按空处理 */
function orderNoOf(t) {
  if (!t.ai_json) return '';
  try { return String((JSON.parse(t.ai_json) || {}).order_no || ''); } catch { return ''; }
}

/**
 * 导出用的行。分摊明细与附件数按**批**取（每批两次查询，不逐行查）：
 * 原来这两项不在导出里，导出后报销状态、AA 分摊、截图数量在 CSV 里无处可查。
 */
function exportRows(ledgerId, rows) {
  const ids = rows.map((t) => Number(t.id)).filter((n) => Number.isInteger(n) && n > 0);
  const splitMap = new Map();
  const attachMap = new Map();
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    for (const r of all(
      `SELECT transaction_id, member_name, share_cents FROM splits
       WHERE ledger_id = ? AND transaction_id IN (${ph}) ORDER BY id`,
      ledgerId, ...ids,
    )) {
      const list = splitMap.get(Number(r.transaction_id)) || [];
      list.push(`${r.member_name} ${(Number(r.share_cents) / 100).toFixed(2)}`);
      splitMap.set(Number(r.transaction_id), list);
    }
    for (const r of all(
      `SELECT txn_id, COUNT(*) AS c FROM attachments WHERE ledger_id = ? AND txn_id IN (${ph}) GROUP BY txn_id`,
      ledgerId, ...ids,
    )) attachMap.set(Number(r.txn_id), Number(r.c));
  }
  return rows.map((t) => [
    t.txn_date, t.type_label || t.type, (t.amount_cents / 100).toFixed(2), t.currency,
    (t.amount_base_cents / 100).toFixed(2), t.category_path || '', t.account_name || '',
    t.to_account_name || '', t.member_name || '', t.merchant || '', t.note || '',
    t.tag_names || '', t.source, t.status,
    t.id, t.rate ?? 1, t.is_reimbursable ? '是' : '否', t.reimbursed_at || '',
    (splitMap.get(Number(t.id)) || []).join('；'), attachMap.get(Number(t.id)) || 0,
    orderNoOf(t),
  ]);
}

module.exports = { parseBill, importRecords, estimateDuplicates, duplicateFlags, csvEscape, EXPORT_HEADER, exportRows, decodeBuffer, normalizeDate, neutralSides, isAutoCreatableAccount, isForeignPayAccount };
