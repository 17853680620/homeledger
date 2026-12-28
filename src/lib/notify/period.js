'use strict';
/**
 * 小结的「期」怎么算：上一期的区间、期号、到点判断。
 * 纯函数，不碰数据库——日期算法最容易错，单独放一个文件方便直接测。
 */
const pad = (n) => String(n).padStart(2, '0');
const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** 某年某月有多少天（本文件保持零依赖，不引 util） */
const daysIn = (y, m) => new Date(y, m + 1, 0).getDate();

/** ISO-8601 周序号：周一为一周开始，跨年周算进含周四的那一年 */
function isoWeekKey(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t - yearStart) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${pad(week)}`;
}

/**
 * 上一期的完整区间：周报 = 上一个周一到周日，月报 = 上个自然月，季报 = 上个季度，年报 = 去年。
 * @param {'weekly'|'monthly'|'quarterly'|'yearly'} freq
 * @param {Date} [ref] 以哪天为「现在」
 * @returns {{start:string, end:string, key:string}} key 是去重用的期号
 */
function periodRange(freq, ref = new Date()) {
  const y = ref.getFullYear();
  const m = ref.getMonth();
  const d = ref.getDate();
  if (freq === 'weekly') {
    const dow = (ref.getDay() + 6) % 7; // 周一 = 0
    const start = new Date(y, m, d - dow - 7);
    const end = new Date(y, m, d - dow - 1);
    return { start: fmtDate(start), end: fmtDate(end), key: isoWeekKey(end) };
  }
  if (freq === 'monthly') {
    const start = new Date(y, m - 1, 1);
    const end = new Date(y, m, 0);
    return { start: fmtDate(start), end: fmtDate(end), key: `${start.getFullYear()}-${pad(start.getMonth() + 1)}` };
  }
  if (freq === 'quarterly') {
    const q = Math.floor(m / 3); // 当前季度 0..3
    const start = new Date(y, (q - 1) * 3, 1); // 负数月份自动回退到上一年
    const end = new Date(y, q * 3, 0);
    return { start: fmtDate(start), end: fmtDate(end), key: `${start.getFullYear()}-Q${Math.floor(start.getMonth() / 3) + 1}` };
  }
  return { start: `${y - 1}-01-01`, end: `${y - 1}-12-31`, key: String(y - 1) };
}

/** 再上一期（做环比用） */
function prevRange(freq, range) {
  const [y, m, d] = range.start.split('-').map(Number);
  if (freq === 'weekly') return { start: fmtDate(new Date(y, m - 1, d - 7)), end: fmtDate(new Date(y, m - 1, d - 1)) };
  if (freq === 'monthly') return { start: fmtDate(new Date(y, m - 2, 1)), end: fmtDate(new Date(y, m - 1, 0)) };
  if (freq === 'quarterly') return { start: fmtDate(new Date(y, m - 4, 1)), end: fmtDate(new Date(y, m - 1, 0)) };
  return { start: `${y - 1}-01-01`, end: `${y - 1}-12-31` };
}

function periodLabel(freq, range) {
  const [y, m] = range.start.split('-').map(Number);
  if (freq === 'weekly') return `${range.start} ~ ${range.end}`;
  if (freq === 'monthly') return `${y}年${m}月`;
  if (freq === 'quarterly') return `${y}年第${Math.floor((m - 1) / 3) + 1}季度`;
  return `${y}年`;
}

/**
 * 到点了吗：当天是设定的日子，且已过设定时间（调度每 30 分钟跑一次，命中即可）。
 * @param {object} cfg getNotifyConfig() 的结果（用到 cfg.time 与 cfg.freq[freq]）
 */
function isDue(freq, now, cfg) {
  const [hh, mm] = String(cfg.time || '08:00').split(':').map(Number);
  if (now.getHours() < hh || (now.getHours() === hh && now.getMinutes() < mm)) return false;
  const f = cfg.freq[freq];
  if (!f || !f.enabled) return false;
  if (freq === 'weekly') return ((now.getDay() + 6) % 7) + 1 === f.weekday;
  if (freq === 'monthly') return now.getDate() === f.day;
  // 季报在每季度首月发（1/4/7/10 月），覆盖上一季度
  if (freq === 'quarterly') return [0, 3, 6, 9].includes(now.getMonth()) && now.getDate() === f.day;
  return now.getMonth() + 1 === f.month && now.getDate() === f.day;
}

/**
 * 最近一个已经过去的发送日（含今天）：补发时用它算「这一期覆盖哪段时间」。
 *
 * 为什么不能直接用今天：periodRange(freq, now) 永远是「上一期」，发送窗口刚过就换成了下一期 ——
 * 月报设在 28 号时发的 1 月小结，3 月 1 日回来时 periodRange 已经是 2 月，1 月那一期就永久丢了；
 * 非闰年 2 月更是连「28 号之后」的日子都没有，补发窗口是空的。
 * @param {'weekly'|'monthly'|'quarterly'|'yearly'} freq
 * @param {Date} now
 * @param {object} cfg getNotifyConfig() 的结果
 * @returns {Date|null} 该周期没启用时返回 null
 */
function lastSendDate(freq, now, cfg) {
  const f = cfg.freq[freq];
  if (!f || !f.enabled) return null;
  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();
  const today = new Date(y, m, d).getTime();
  // 发送日超过当月天数时夹到月末（与周期账单的 nextDayOfMonth 同一口径）
  const at = (year, month, day) => new Date(year, month, Math.min(day, daysIn(year, month)));
  if (freq === 'weekly') {
    const todayDow = ((now.getDay() + 6) % 7) + 1; // 周一 = 1 … 周日 = 7
    return new Date(y, m, d - ((todayDow - f.weekday + 7) % 7)); // 0 = 今天就是发送日
  }
  if (freq === 'monthly') {
    const thisMonth = at(y, m, f.day);
    return thisMonth.getTime() <= today ? thisMonth : at(y, m - 1, f.day);
  }
  if (freq === 'quarterly') {
    const q = Math.floor(m / 3) * 3; // 本季度首月（1 / 4 / 7 / 10 月）
    const thisQ = at(y, q, f.day);
    return thisQ.getTime() <= today ? thisQ : at(y, q - 3, f.day);
  }
  const thisY = at(y, f.month - 1, f.day);
  return thisY.getTime() <= today ? thisY : at(y - 1, f.month - 1, f.day);
}

/**
 * 该补发吗：最近一个发送日已经过去（今天就是发送日的不算漏，isDue 会发）且已过设定时间。
 *
 * 补发窗口因此是「上一个发送日之后、下一个发送日之前」，不再受「发送月 / 发送周」约束 ——
 * 原来月报设在 28 号时，非闰年 2 月没有 29 号，窗口是空的：进程在 28 号那天没起来，这一期就永久丢了。
 * 仍然只补「最近这一期」（历史各期不翻旧账）：停机两个月回来只补最近一个发送日对应的那一期。
 */
function isOverdue(freq, now, cfg) {
  const [hh, mm] = String(cfg.time || '08:00').split(':').map(Number);
  if (now.getHours() < hh || (now.getHours() === hh && now.getMinutes() < mm)) return false;
  const send = lastSendDate(freq, now, cfg);
  if (!send) return false;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return send.getTime() < today;
}

module.exports = { fmtDate, isoWeekKey, periodRange, prevRange, periodLabel, isDue, isOverdue, lastSendDate };
