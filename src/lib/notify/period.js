'use strict';
/**
 * 小结的「期」怎么算：上一期的区间、期号、到点判断。
 * 纯函数，不碰数据库——日期算法最容易错，单独放一个文件方便直接测。
 */
const pad = (n) => String(n).padStart(2, '0');
const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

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
 * 发送日已经过了吗（补发用）：进程在发送日那天没起来，这一期就永久漏发了，digest_runs 里也没有记录。
 * 只补「本期」——periodRange(freq, now) 永远是上一期，历史各期不翻旧账：
 *   周报补到本周日为止，月报补到月底为止，季报补到发送月（1/4/7/10 月）月底为止，年报补到今年年底为止。
 * 已过设定时间才补：发送日当天还没到点不算漏。
 */
function isOverdue(freq, now, cfg) {
  const [hh, mm] = String(cfg.time || '08:00').split(':').map(Number);
  if (now.getHours() < hh || (now.getHours() === hh && now.getMinutes() < mm)) return false;
  const f = cfg.freq[freq];
  if (!f || !f.enabled) return false;
  if (freq === 'weekly') {
    const today = ((now.getDay() + 6) % 7) + 1; // 周一 = 1 … 周日 = 7
    // 发送日是周日（7）时，本周内没有「发送日之后」的补发窗口：周一到周六都还没到周日，
    // 等到下周 periodRange 已经换成新的一期，上一期就永久漏发了。所以周日单独判「今天不是周日」。
    return f.weekday === 7 ? today !== 7 : today > f.weekday;
  }
  if (freq === 'monthly') return now.getDate() > f.day;
  if (freq === 'quarterly') return [0, 3, 6, 9].includes(now.getMonth()) && now.getDate() > f.day;
  return now.getMonth() + 1 > f.month || (now.getMonth() + 1 === f.month && now.getDate() > f.day);
}

module.exports = { fmtDate, isoWeekKey, periodRange, prevRange, periodLabel, isDue, isOverdue };
