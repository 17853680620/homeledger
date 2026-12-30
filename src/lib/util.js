'use strict';
/** 通用格式化 / 日期 / 金额辅助函数（服务端与模板共用） */
const crypto = require('node:crypto');
const dns = require('node:dns');
const fs = require('node:fs');

const CURRENCY_SYMBOL = {
  CNY: '¥', USD: '$', EUR: '€', HKD: 'HK$', JPY: '¥', GBP: '£',
  KRW: '₩', SGD: 'S$', AUD: 'A$', CAD: 'C$', TWD: 'NT$',
};

function currencySymbol(code) {
  return CURRENCY_SYMBOL[code] || (code ? code + ' ' : '¥');
}

/** 分 → 1,234.56 */
function fmtAmount(cents, decimals = 2) {
  const n = Number(cents || 0) / 100;
  const neg = n < 0;
  const s = Math.abs(n).toLocaleString('zh-CN', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return (neg ? '-' : '') + s;
}

/** 带币种符号 */
function money(cents, code = 'CNY') {
  return currencySymbol(code) + fmtAmount(cents);
}

/** 带正负号（用于收入/支出展示） */
function signedMoney(cents, code = 'CNY') {
  const n = Number(cents || 0);
  return (n > 0 ? '+' : n < 0 ? '-' : '') + currencySymbol(code) + fmtAmount(Math.abs(n));
}

/** 万元/亿 缩写，用于大额卡片；不到 1 万时退回带千分位的写法，和页面上其他金额保持同一格式 */
function compactMoney(cents, code = 'CNY') {
  const n = Math.abs(Number(cents || 0)) / 100;
  const s = currencySymbol(code);
  const sign = Number(cents) < 0 ? '-' : '';
  if (n >= 100000000) return `${sign}${s}${(n / 100000000).toFixed(2)}亿`;
  if (n >= 10000) return `${sign}${s}${(n / 10000).toFixed(2)}万`;
  return money(cents, code);
}

/** 剥掉排版符号后按数字结构校验：合法返回清洗后的字符串，非法返回 null */
function cleanAmount(input) {
  if (input === null || input === undefined) return null;
  // 币种符号与空白只剥两头（负号可能写在符号前面，如「-¥12.50」，所以要留着负号）：
  // 出现在中间就是写法有问题，不能当排版符号吞掉。
  // 只剥已知的排版符号：不能把「1e5」里的 e 一起删掉（那会变成 15 元且不报错）。
  // 全角数字 / 全角正负号 / 全角逗号 / 全角空格先折成半角（不用整体 NFKC：它会把「①」也变成 1）
  const halfWidth = (s) => s
    .replace(/[\uFF10-\uFF19]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/[\uFF0B\uFF0D\uFF0C]/g, (c) => ({ '\uFF0B': '+', '\uFF0D': '-', '\uFF0C': ',' }[c]))
    .replace(/\u3000/g, ' ');
  let cleaned = halfWidth(String(input)).trim()
    .replace(/^([+-]?)[\s¥￥$€£元圆块]+/, '$1')
    .replace(/[\s¥￥$€£元圆块]+$/, '');
  // 中间剩下的空白 / 符号与逗号（半角 / 全角）都只当千分位用，必须整体符合「三位一组」才剥掉。
  // 原来无条件剥：逗号「12,5」拼成 125、「1,234,56」拼成 123456；空白「12 5」拼成 125、「12 .5」拼成 12.5、
  // 「12$5」拼成 125 —— 金额静默放大 10–1000 倍且不报错（欧洲式小数点写法正是这么写的，用户以为在记 12.5 元）。
  if (/[\s¥￥$€£元圆块,，]/.test(cleaned)) {
    const grouped = cleaned.replace(/，/g, ',').replace(/[\s¥￥$€£元圆块]+/g, ',');
    if (!/^[+-]?\d{1,3}(,\d{3})+(\.\d*)?$/.test(grouped)) return null;
    cleaned = grouped.replace(/,/g, '');
  }
  // 前导 + 与科学计数法（Excel / WPS 另存大额时会出现 1E5、1.5E+05）也认：Number() 能精确解析，
  // 超限值由 safeCents / MAX_AMOUNT_CENTS 兜住（Infinity 会被 parseAmountToCents 判成 0 → 该行按无效丢弃）
  return /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(cleaned) ? cleaned : null;
}

/**
 * 布尔归一化：只认 true / 'true' / 1 / '1'。
 * 不能直接用 if (v)——REST 传字符串 "false" 会被当成真（代付卡被算进净资产、导入照样自动建户）。
 */
function isTrue(v) {
  return v === true || v === 'true' || v === 1 || v === '1';
}

/**
 * 给用户看的错误文案。数据库 / 系统错误的原文会带表名、列名、约束名（node:sqlite 不包装），
 * 不该出现在页面上；这类只给通用提示，原文由调用方记进日志。业务校验错误（用户能照着改的）原样返回。
 *
 * 判据除了 `code === 'ERR_SQLITE_ERROR'` 与消息里的 `SQLITE_`，还认 node:sqlite 的几种固定原文
 * （database is locked / database or disk is full / attempt to write a readonly database …）：
 * 有些路径抛出来的错误对象没有 code，只靠前两条会把原文漏给用户。业务文案不会出现这些字样。
 */
const DB_ERROR_TEXT = /SQLITE_|database is locked|database or disk is full|attempt to write a readonly database|disk I\/O error|database disk image is malformed/;

/**
 * 系统 / 编程错误（不是用户能照着改的业务校验错误）：数据库故障、语言级错误（TypeError 之类）、带系统错误码的异常。
 * 判据与 api-error.js 的 classifyApiError 同一口径 —— 400 回填分支要靠它决定「回填表单」还是「回 500」。
 */
function isSystemError(e) {
  if (!e) return false;
  if (e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError || e instanceof SyntaxError) return true;
  if (DB_ERROR_TEXT.test(String(e.message || '')) || /ERR_SQLITE/.test(String(e.code || ''))) return true;
  return typeof e.code === 'string' && /^(?:ERR_|E[A-Z]+$)/.test(e.code) && e.code !== 'ERR_SQLITE_ERROR';
}

/** 回填值截断：超长输入（请求体上限 4MB）会把会话行 / 页面撑大，字段本身也存不下这么长 */
const clip = (v, n = 200) => (v === undefined || v === null ? v : String(v).slice(0, n));

function userMessage(e, fallback = '操作失败，请稍后重试') {
  if (isSystemError(e)) return `${fallback}（详情已记入日志）`;
  const msg = String((e && e.message) || e || '');
  return msg || fallback;
}

/** "12.5" / "¥12.50" / "1,234" / "12.50元" → 分；写法非法时返回 0，交给上层报错 */
function parseAmountToCents(input) {
  const cleaned = cleanAmount(input);
  if (cleaned === null) return 0;
  const v = Number(cleaned);
  if (!Number.isFinite(v)) return 0;
  return Math.round(v * 100);
}

/**
 * 严格版金额解析：写法非法（"1.2.3"、纯符号、字母）或超出安全整数范围都返回 null。
 * parseAmountToCents 把非法写法当 0，在「0 是合法值」的字段上（初始余额、实际余额、已存金额）
 * 会把用户的错输入静默变成 0——改个账户名就把初始余额清零，账面余额跟着变。
 * @returns {number|null}
 */
function strictCents(input) {
  const cleaned = cleanAmount(input);
  if (cleaned === null) return null;
  const n = Math.round(Number(cleaned) * 100);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * 预算 / 借贷 / 目标 / 账户 / 订阅这些表是直接 INSERT 的，不经过记账内核的金额校验：
 * 负数与超大值（1e22 会被 SQLite 存成 REAL）会原样落库，报表口径跟着失真。
 * @param {*} input 与 parseAmountToCents 相同的写法（元）
 * @returns {number|null} 写法非法时与 parseAmountToCents 一样按 0 处理；数值超出安全整数范围返回 null
 */
function safeCents(input) {
  const n = parseAmountToCents(input);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * 这些金额最终都要落成流水（订阅扣费、目标存入、借贷核销），而记账内核的上限是 MAX_AMOUNT_CENTS（1e15 分）。
 * 录入时放行超限值的话，要到扣费或核销那一刻才抛「金额无效」—— 订阅每期都失败、台账永远核销不掉，
 * 用户无从知道是录入时填错了。所以这里直接按内核的上限拒。
 */
const MAX_PLAN_AMOUNT_CENTS = 1e15; // 与 src/lib/txn.js 的 MAX_AMOUNT_CENTS 保持一致

/** 同 safeCents，但要求大于 0 且不超内核上限（预算额度、目标金额、信用卡额度、订阅金额、借贷本金） */
function positiveCents(input) {
  const n = safeCents(input);
  return n !== null && n > 0 && n <= MAX_PLAN_AMOUNT_CENTS ? n : null;
}

const pad = (n) => String(n).padStart(2, '0');

function fmtDate(d) {
  if (!d) return '';
  return String(d).slice(0, 10);
}
function fmtDateTime(d) {
  return d ? String(d).slice(0, 16) : '';
}

/** 相对时间：今天 / 昨天 / 3天前 / 5月12日 */
function relDate(dateStr, today) {
  const d = fmtDate(dateStr);
  const t = today || new Date();
  const todayStr = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
  // 用 setDate 而不是毫秒减法：有夏令时的时区里「减 86400000 毫秒」可能落到前一天或后一天
  const y = new Date(t.getFullYear(), t.getMonth(), t.getDate() - 1);
  const yStr = `${y.getFullYear()}-${pad(y.getMonth() + 1)}-${pad(y.getDate())}`;
  const tm = new Date(t.getFullYear(), t.getMonth(), t.getDate() - 2);
  const tmStr = `${tm.getFullYear()}-${pad(tm.getMonth() + 1)}-${pad(tm.getDate())}`;
  if (d === todayStr) return '今天';
  if (d === yStr) return '昨天';
  if (d === tmStr) return '前天';
  const [yy, mm, dd] = d.split('-');
  if (yy === String(t.getFullYear())) return `${Number(mm)}月${Number(dd)}日`;
  return `${yy}年${Number(mm)}月${Number(dd)}日`;
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
function weekdayOf(dateStr) {
  const d = new Date(`${fmtDate(dateStr)}T00:00:00`);
  return WEEKDAYS[d.getDay()];
}

function addDays(dateStr, n) {
  const d = new Date(`${fmtDate(dateStr)}T00:00:00`);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function addMonths(monthStr, n) {
  const [y, m] = monthStr.split('-').map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}
const monthOf = (dateStr) => fmtDate(dateStr).slice(0, 7);
function monthStart(monthStr) { return `${monthStr}-01`; }
function monthEnd(monthStr) {
  const [y, m] = monthStr.split('-').map(Number);
  const last = new Date(y, m, 0).getDate();
  return `${monthStr}-${pad(last)}`;
}
function daysInMonth(monthStr) {
  const [y, m] = monthStr.split('-').map(Number);
  return new Date(y, m, 0).getDate();
}
function monthLabel(monthStr) {
  const [y, m] = monthStr.split('-');
  return `${y}年${Number(m)}月`;
}
function monthShort(monthStr) {
  return `${Number(monthStr.split('-')[1])}月`;
}
/** 最近 n 个月（含当月），升序 */
function lastMonths(n, ref = new Date()) {
  const base = `${ref.getFullYear()}-${pad(ref.getMonth() + 1)}`;
  const out = [];
  for (let i = n - 1; i >= 0; i--) out.push(addMonths(base, -i));
  return out;
}
/** 该月第一天是周几（0=周日） */
function firstWeekday(monthStr) {
  const d = new Date(`${monthStr}-01T00:00:00`);
  return d.getDay();
}

const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/** HTML 转义 */
function esc(s) {
  if (s === null || s === undefined) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 由字符串稳定生成一个颜色，用于成员/标签默认色 */
const PALETTE = ['#4f7cff', '#13c2c2', '#52c41a', '#fa8c16', '#eb2f96', '#722ed1', '#fa541c', '#1677ff', '#a0d911', '#f5222d'];
function colorFor(str) {
  if (!str) return PALETTE[0];
  let h = 0;
  for (let i = 0; i < String(str).length; i++) h = (h * 31 + String(str).charCodeAt(i)) % 99991;
  return PALETTE[h % PALETTE.length];
}

function initials(name) {
  if (!name) return '?';
  const s = String(name).trim();
  if (/[\u4e00-\u9fa5]/.test(s)) return s.slice(-2);
  return s.slice(0, 2).toUpperCase();
}

/**
 * 生成随机 id。CSRF 令牌、邀请码、附件文件名、重置后的初始密码都出自这里，
 * 必须用密码学安全的随机源，不能用 Math.random
 */
function uid(len = 16) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  // 256 不是 36 的整数倍：拒绝采样，避免排在前的字符出现概率略高
  const limit = 256 - (256 % chars.length);
  let s = '';
  while (s.length < len) {
    for (const b of crypto.randomBytes(len * 2)) {
      if (b >= limit) continue;
      s += chars[b % chars.length];
      if (s.length === len) break;
    }
  }
  return s;
}

/** 颜色值白名单：只接受 #RGB / #RRGGBB / #RRGGBBAA。颜色会被拼进 style 与 SVG 属性，不能放任意字符串 */
const COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
function safeColor(v, fallback = '#8c8c8c') {
  const s = String(v == null ? '' : v).trim();
  return COLOR_RE.test(s) ? s.toLowerCase() : fallback;
}

/** 图标：一个 emoji 或很短的文本，限制长度并排除 HTML 敏感字符（图标会原样输出或内联进脚本） */
function safeIcon(v, fallback = '🏷️') {
  const s = String(v == null ? '' : v).trim();
  if (!s || Array.from(s).length > 8 || /[<>"'&`\\]/.test(s)) return fallback;
  return s;
}

/** 外链地址：只放行 http(s)，防止 javascript: 等伪协议进入 href */
function safeUrl(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s || s.length > 2000 || !/^https?:\/\//i.test(s)) return null;
  try { return ['http:', 'https:'].includes(new URL(s).protocol) ? s : null; } catch { return null; }
}

/* ------------------------------ 出站地址闸门 ------------------------------ */

/**
 * 这个主机名/IP 是不是「云元数据 / 链路本地」——那类地址能读到实例凭据。
 * 管理员填错一个地址（或复制到扫描器给的链接）时，应用会把内网服务的响应回显到设置页 / 探测结果里。
 */
function isBlockedOutboundHost(host) {
  let h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  // IPv4-mapped IPv6（[::ffff:169.254.169.254] / [::ffff:a9fe:a9fe]）先归一化成 IPv4 再判：
  // 不归一化就整段绕过下面两条判据，而 fetch 会照常连到 169.254.169.254
  const mapped = /^::ffff:(.+)$/.exec(h);
  if (mapped) {
    const tail = mapped[1];
    if (/^[\d.]+$/.test(tail)) {
      h = tail;
    } else {
      const groups = tail.split(':');
      if (groups.length === 2 && groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) {
        const [hi, lo] = groups.map((g) => parseInt(g, 16));
        h = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
      }
    }
  }
  // 云厂商元数据端点的主机名
  if (h === 'metadata.google.internal' || h === 'metadata' || h === 'instance-data') return true;
  // IPv4 链路本地 169.254.0.0/16（含 169.254.169.254）
  if (/^169\.254\./.test(h)) return true;
  // IPv6 链路本地 fe80::/10 与 AWS 的 fd00:ec2::254
  if (/^fe[89ab][0-9a-f]:/.test(h) || h === 'fd00:ec2::254') return true;
  return false;
}

/**
 * 管理员填的出站地址（AI 接口 / 通知 webhook / 飞书 / 本地流式识别）过这一关。
 *
 * **不挡私网网段**（10/8、172.16/12、192.168/16、127/8、容器名）：这个应用本来就要连局域网里的
 * Ollama、sherpa-onnx、SMTP 中继，挡掉等于把功能关掉。要收紧就把下面这段的私网判断打开。
 *
 * @param {string} raw 管理员填的地址
 * @param {{allowWs?: boolean}} [o] allowWs：允许 ws:// / wss://（本地流式识别用）
 * @returns {Promise<string>} 归一化后的地址
 * @throws {Error} 地址不合法，或指向被挡的地址
 */
async function assertSafeOutboundUrl(raw, { allowWs = false } = {}) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) throw new Error('地址不能为空');
  if (s.length > 2000) throw new Error('地址过长');
  let url;
  try { url = new URL(s); } catch { throw new Error('地址不是合法的 URL'); }
  const schemes = allowWs ? ['http:', 'https:', 'ws:', 'wss:'] : ['http:', 'https:'];
  if (!schemes.includes(url.protocol)) throw new Error(`地址协议不对：只接受 ${schemes.join(' / ')}`);
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw new Error('地址缺少主机名');
  if (isBlockedOutboundHost(host)) throw new Error('这个地址指向云元数据 / 链路本地地址，不能用');
  // 域名再解析一遍：解析到被挡地址的域名同样拒（否则 attacker.com → 169.254.169.254 就绕过去了）。
  // 解析不了就放行 —— 填错域名会在真正请求时失败，不该在保存设置时拦人。
  if (!/^[\d.]+$/.test(host) && !host.includes(':')) {
    let addrs = [];
    try { addrs = await dns.promises.lookup(host, { all: true }); } catch { /* 解析失败：放行 */ }
    for (const a of addrs) {
      if (isBlockedOutboundHost(a.address)) {
        throw new Error(`域名 ${host} 解析到云元数据 / 链路本地地址（${a.address}），不能用`);
      }
    }
  }
  return url.toString();
}

/** SMTP 这类只填主机名的出站目标：同一个闸门，不校验协议 */
async function assertSafeOutboundHost(host) {
  const h = String(host == null ? '' : host).trim();
  if (!h) throw new Error('主机名不能为空');
  // 带端口的写法（metadata.google.internal:25）也要判：整串匹配不上元数据主机名，去掉端口再判一次
  const bare = h.replace(/:\d+$/, '');
  if (isBlockedOutboundHost(h) || isBlockedOutboundHost(bare)) {
    throw new Error('这个主机指向云元数据 / 链路本地地址，不能用');
  }
  if (!/^[\d.]+$/.test(h) && !h.includes(':')) {
    let addrs = [];
    try { addrs = await dns.promises.lookup(h, { all: true }); } catch { /* 解析失败：放行 */ }
    for (const a of addrs) {
      if (isBlockedOutboundHost(a.address)) {
        throw new Error(`主机 ${h} 解析到云元数据 / 链路本地地址（${a.address}），不能用`);
      }
    }
  }
  return h;
}

/**
 * 按账户名推断账户类型（账单导入自动建户、开放 API 建户共用）。
 * 顺序有讲究：先认具体产品再认泛称——「支付宝花呗」是消费信贷不是虚拟账户，
 * 「微信零钱通」是货币基金不是零钱，「网商银行数字人民币」不是储蓄卡。
 * 名字里没有明确信号时回退 other：宁可让用户自己改，也不要把「招商银行」猜成信用卡。
 * @param {string} name 账户名
 * @returns {string} db.js ACCOUNT_TYPES 里的 key
 */
function inferAccountType(name) {
  const s = String(name || '');
  // 亲情卡 / 因公付是别人的卡：账单导入按「代付账户」建成 other 且不计入净资产，
  // 这里也要认出来，否则会被「卡」字带成储蓄卡
  if (/亲情卡|因公付/.test(s)) return 'other';
  if (/花呗|白条|月付|分期|任性付|借呗|信用付|消费贷/.test(s)) return 'consumer_credit';
  if (/信用卡/.test(s)) return 'credit';
  if (/余额宝|零钱通|余利宝|理财通|货币基金/.test(s)) return 'money_market';
  if (/数字人民币|e-?cny/i.test(s)) return 'ecny';
  if (/社保|公积金|养老金/.test(s)) return 'social_security';
  if (/支付宝|微信|京东|云闪付|抖音|美团|钱包|零钱/.test(s)) return 'virtual';
  if (/信用/.test(s)) return 'credit';
  if (/储值|预付|购物卡|加油卡|交通卡/.test(s)) return 'prepaid';
  if (/基金|股票|证券|理财|投资/.test(s)) return 'investment';
  if (/房贷|车贷|贷款|借款/.test(s)) return 'loan';
  // 实物资产 / 应收 / 应付原来一条规则都没有 → 落到 other，而账户页的「一键纠正」会照着把
  // 「自住房产（南山）：实物资产 → 其他」「借给小明的钱：应收款 → 其他」改错。放在 loan 之后：
  // 「购车贷款」先命中 loan，不会被「车」带成实物资产
  if (/房产|住房|不动产|贵金属|黄金|金条|车位/.test(s)) return 'real_asset';
  if (/应收|借给|别人欠/.test(s)) return 'receivable';
  if (/应付|欠别人|欠款/.test(s)) return 'payable';
  if (/现金/.test(s)) return 'cash';
  // 裸「卡」字不能当储蓄卡：健身卡、医保卡、门禁卡都会被带成 debit，
  // 而「一键纠正」会照着改类型、把它们从总负债/总资产的归类里挪走。认不准就落到 other，不猜。
  if (/银行|储蓄卡|借记卡/.test(s)) return 'debit';
  return 'other';
}

/** 把数据安全地内联进 <script>：转义 < 等字符，防止内容里的 </script> 提前闭合脚本块 */
function jsonForScript(value) {
  return (JSON.stringify(value) ?? 'null')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** 汇率换算。负数（余额调整）要对称舍入：Math.round(-2.5) = -2 而 Math.round(2.5) = 3，
 *  同一笔金额的调增与调减会差 1 分、账面永远对不齐（+5 分与 −5 分按 0.5 折算原来是 +3 与 −2，合计 +1） */
function toBase(amountCents, rate) {
  const v = amountCents * (Number(rate) || 1);
  return v < 0 ? -Math.round(-v) : Math.round(v);
}

/* ---------------- 审计日志中文化 ---------------- */
const AUDIT_ACTIONS = {
  'login.success': '登录成功',
  'login.fail': '登录失败',
  'logout': '退出登录',
  'user.register': '新用户注册',
  'setup.done': '完成初始化',
  'user.password_change': '修改密码',
  'user.username_change': '修改用户名',
  'user.profile_change': '修改昵称 / 邮箱',
  'user.avatar_change': '修改头像',
  'user.avatar_clear': '清除头像',
  'user.hard_delete': '硬删用户（数据改记到管理员）',
  'settings.ai': '修改 AI 配置',
  'api.token.create': '创建 API 令牌',
  'api.token.revoke': '吊销 API 令牌',
  'api.token.revoke.miss': '吊销令牌（未命中）',
  'api.auth.failed': '开放 API 鉴权失败',
  'logout.failed': '登出失败',
  'api.txn.create': 'API 记账',
  'api.txn.batch': 'API 批量记账',
  'api.txn.update': 'API 修改账目',
  'api.txn.delete': 'API 删除账目',
  'attachment.attach': 'API 挂载账单截图',
  'api.ai.bill': 'API 智能记账',
  'admin.user_action': '管理用户账号',
  'account.create': '新增账户',
  'account.update': '修改账户',
  'account.delete': '删除账户',
  'account.adjust': '调整账户余额',
  'account.type_fix': '按名称纠正账户类型',
  'account.archive': '停用 / 恢复账户',
  'goal.create': '新建储蓄目标',
  'goal.update': '修改储蓄目标',
  'goal.deposit': '储蓄目标存入 / 取出',
  'goal.delete': '删除储蓄目标',
  'category.create': '新增分类',
  'category.update': '修改分类',
  'category.restore': '恢复已归档分类',
  'tag.update': '修改标签',
  'tag.create': '新增标签',
  'tag.delete': '删除标签',
  'category.delete': '删除分类',
  'txn.create': '记一笔账',
  'txn.update': '修改账目',
  'txn.attach': '补挂账单截图',
  'txn.delete': '删除账目',
  'txn.bulk_category': '批量改分类',
  'txn.bulk_tag': '批量加标签',
  'txn.bulk_delete': '批量删除',
  'txn.bulk_restore': '批量恢复',
  'txn.bulk_reimbursable': '批量标记待报销',
  'txn.bulk_reimburse': '批量报销入账',
  'txn.purge': '彻底删除',
  'txn.trash_empty': '清空回收站',
  'ai.confirm': 'AI 确认入库',
  'ai.chat': 'AI 助手对话',
  'attachment.delete': '删除附件',
  'ledger.create': '新建账本',
  'ledger.update': '修改账本信息',
  'ledger.archive': '归档 / 恢复账本',
  'ledger.delete': '删除账本',
  'ledger.join': '加入账本',
  'member.invite': '邀请成员',
  'scheduler.manual': '手动执行后台任务',
  'member.invite_revoke': '作废邀请链接',
  'member.update': '修改成员权限',
  'member.remove': '移除成员',
  'import.commit': '导入账单',
  'export.csv': '导出 CSV',
  'export.json': '导出 JSON',
  'settings.site': '修改站点设置',
  'settings.mcp': '修改 MCP 设置',
  'settings.notify': '修改通知推送设置',
  'notify.test': '发送通知测试',
  'notify.send': '手动发送账单小结',
  'backup.download': '下载数据库备份',
  'backup.restore_upload': '上传恢复备份',
  'backup.restore_abandon': '放弃挂起的还原',
  'backup.restored': '数据库被替换（还原 / 手工换库）',
  'budget.create': '新增预算',
  'budget.update': '修改预算',
  'budget.delete': '删除预算',
  'budget.toggle': '启用 / 停用预算',
  'recurring.create': '新增周期账单',
  'recurring.update': '修改周期账单',
  'recurring.toggle': '启用 / 停用周期账单',
  'recurring.run': '立即执行周期账单',
  'recurring.delete': '删除周期账单',
  'debt.settle': '结清借贷',
  'subscription.create': '新增订阅',
  'subscription.update': '修改订阅',
  'subscription.charge': '订阅扣费',
  'subscription.cancel': '取消订阅',
  'subscription.delete': '删除订阅',
  // 订阅扣费后余额重算失败（subscriptions.js 的 noteRecalcFailed 会写这条）：漏了标签审计页就显示英文动作名
  'subscription.recalc_failed': '订阅扣费后余额重算失败',
};
const AUDIT_ENTITIES = {
  user: '用户',
  tag: '标签',
  invite: '邀请链接',
  api_token: 'API 令牌',
  account: '账户',
  category: '分类',
  transaction: '账目',
  ledger: '账本',
  budget: '预算',
  recurring: '周期账单',
  debt: '借贷',
  goal: '储蓄目标',
  subscription: '订阅',
  attachment: '附件',
};
const AUDIT_USER_ACTIONS = {
  promote: '设为管理员',
  demote: '取消管理员',
  disable: '禁用用户',
  enable: '启用用户',
  reset: '重置密码',
  delete: '删除用户',
};
function auditAction(action) { return AUDIT_ACTIONS[action] || action || '—'; }
function auditTarget(entity, entityId) {
  if (!entity && !entityId) return '—';
  const name = AUDIT_ENTITIES[entity] || entity || '对象';
  return entityId ? `${name} #${entityId}` : name;
}
function auditDetail(a) {
  if (!a.detail) return '';
  if (a.action === 'admin.user_action') return AUDIT_USER_ACTIONS[a.detail] || a.detail;
  return a.detail;
}

/** 用户头像 URL：有自传头像用图片（带版本防缓存），否则 null（前端回退到首字母色块） */
function avatarUrl(u) {
  if (!u || !u.avatar_path) return null;
  return '/uploads/avatars/' + encodeURIComponent(u.avatar_path) + '?v=' + (Number(u.avatar_ver) || 0);
}

/**
 * 头像的底色与字色：保证白字压在底色上达 AA（4.5:1）。
 * 调色板里的青 / 绿 / 橙压白字只有 2.1–3.3:1，用户在设置里自选的颜色更没准头 ——
 * 底色太亮就同色相压暗到白字能读（只压亮度、不改色相），而不是一律白字。
 * @param {string} bg 形如 #rrggbb 的底色
 * @returns {{bg:string, fg:string}}
 */
function avatarInk(bg) {
  const m = /^#([0-9a-fA-F]{6})$/.exec(String(bg || ''));
  if (!m) return { bg: '#3563e9', fg: '#fff' };
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const lin = (c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  const lum = (k) => 0.2126 * lin(r * k) + 0.7152 * lin(g * k) + 0.0722 * lin(b * k);
  // 白字压它 ≥4.5 ⇔ 底色相对亮度 ≤ 0.1833
  let k = 1;
  while (k > 0.02 && lum(k) > 0.1833) k -= 0.01;
  const hex = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return { bg: `#${hex(r * k)}${hex(g * k)}${hex(b * k)}`, fg: '#fff' };
}

/** 头像的内联 style（底色已按对比度压过，字色固定白） */
function avatarStyle(bg) {
  const ink = avatarInk(bg);
  return `background:${ink.bg};color:${ink.fg}`;
}

/**
 * async 路由包装：Express 4 不捕获 handler 返回的 rejection，它会变成未处理 rejection，
 * 在 Node ≥ 22 的默认策略下直接终止进程（容器重启、在途请求全断）。包一层把错误转给错误中间件。
 */
function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

/** 文件字节数；读不到（不存在 / 没权限）当 0 —— 只用于展示占用空间，不该因为一个文件抛错 */
function safeSize(p) {
  try { return fs.statSync(p).size; } catch { return 0; }
}

/**
 * 环境变量当布尔读：白名单解析（true/1/yes/on）。
 * 不能写 `Boolean(process.env.X)` —— 那样 "false" / "0" 也会被当成 true。
 * 全仓只有这一处实现：db.js / server.js / admin.js 原来各写了一份，改一处漏两处。
 */
function envBool(name) {
  return ['true', '1', 'yes', 'on'].includes(String(process.env[name] || '').trim().toLowerCase());
}

/**
 * 数字型筛选参数（分类 / 账户 / 成员 / 标签的 id）：解析不出正整数就当没传，并记进 ignored 供页面提示。
 * 重复参数（?category_id=1&category_id=2）会被 Express 解析成数组，Number(['1','2']) 是 NaN；
 * 非数字（?category_id=abc）同样是 NaN。原来直接把 NaN 传给内核，`if (f.categoryId)` 对 NaN 为假 →
 * 筛选被静默丢掉，页面照样显示「找到 N 笔」，用户以为筛过了。
 * 数组取第一个（与关键词 / 日期区间用 first() 的口径一致），不记为忽略。
 */
function parseIdParam(v, ignored, label) {
  const raw = Array.isArray(v) ? v[0] : v;
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n <= 0) { if (ignored) ignored.push(label); return null; }
  return n;
}

/**
 * 分类筛选的字面量「未分类」：下拉里传 none，路由据此走 `category_id IS NULL`。
 * （parseIdParam 只认正整数，会把 none 当非法值丢掉并点名「已忽略」—— 所以命中 none 时不能走它）
 */
function isNoneParam(v) {
  const raw = Array.isArray(v) ? v[0] : v;
  return String(raw ?? '').trim().toLowerCase() === 'none';
}

/** 流水来源给用户看的中文（编辑页原来直接印 ai_chat / api_open_ai 这些英文枚举；搜索页的筛选下拉是另一份） */
const SOURCE_LABELS = {
  manual: '手动记账', ai_screenshot: 'AI 截图', ai_chat: 'AI 助手', import: '账单导入',
  recurring: '周期账单', subscription: '订阅扣费', api_open: '开放 API', api_open_ai: '开放 API · AI 识别',
};
function sourceLabel(source) {
  const s = String(source || '');
  return SOURCE_LABELS[s] || s || '—';
}

module.exports = {
  sourceLabel,
  currencySymbol, fmtAmount, money, signedMoney, compactMoney, parseAmountToCents, strictCents, safeCents, positiveCents, isTrue, userMessage, isSystemError, clip, asyncRoute, safeSize, envBool,
  parseIdParam, isNoneParam,
  pad, fmtDate, fmtDateTime, relDate, weekdayOf, WEEKDAYS,
  addDays, addMonths, monthOf, monthStart, monthEnd, daysInMonth, MAX_PLAN_AMOUNT_CENTS,
  monthLabel, monthShort, lastMonths, firstWeekday,
  pct, clamp, esc, colorFor, initials, uid, toBase,
  safeColor, safeIcon, safeUrl, inferAccountType, jsonForScript,
  isBlockedOutboundHost, assertSafeOutboundUrl, assertSafeOutboundHost,
  auditAction, auditTarget, auditDetail, avatarUrl,
  avatarInk, avatarStyle,
  PALETTE,
};
