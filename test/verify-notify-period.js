'use strict';
/**
 * 回归（纯单测，不需要服务）：账单小结的「补发」判据与期号
 *
 * 背景：补发原来按「今天」算期号（periodRange(freq, now) 永远是上一期），而发送窗口刚过就换成了下一期 ——
 * 月报设在 28 号时发的 1 月小结，3 月 1 日回来时 periodRange 已经是 2 月，1 月那一期永久丢；
 * 非闰年 2 月更是连「28 号之后」的日子都没有，补发窗口是空的。
 * 现在按「最近一个已过的发送日」算期号：lastSendDate + isOverdue。
 * 关键不变量：补发用的期号必须与「发送日当天 isDue」算出来的期号一致。
 */
const { check, summary } = require('./lib/harness');
const P = require('../src/lib/notify/period');

const TITLE = '账单小结的补发判据与期号';

/** 本地时间的某天某点（月从 1 开始，避免 0 基月份写错） */
const at = (y, m, d, hh = 9, mm = 0) => new Date(y, m - 1, d, hh, mm);
const ymd = (dt) => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
const cfg = (over = {}) => ({
  time: '08:00',
  freq: {
    weekly: { enabled: true, weekday: 1 },
    monthly: { enabled: true, day: 28 },
    quarterly: { enabled: true, day: 1 },
    yearly: { enabled: true, month: 12, day: 28 },
    ...over,
  },
});

/* ---------- ① 月报 28 号：非闰年 2 月的补发窗口原来为空 ---------- */
{
  const c = cfg();
  const sendDay = at(2027, 2, 28);
  const dayAfter = at(2027, 3, 1);
  check('2/28 发送日当天：isDue 为真、isOverdue 为假（当天由 isDue 发）',
    P.isDue('monthly', sendDay, c) === true && P.isOverdue('monthly', sendDay, c) === false, '');
  check('3/1（进程 2/28 没起来）：isOverdue 为真，且期号仍是 1 月那一期',
    P.isOverdue('monthly', dayAfter, c) === true
    && P.periodRange('monthly', P.lastSendDate('monthly', dayAfter, c)).key === '2027-01',
    JSON.stringify({ send: ymd(P.lastSendDate('monthly', dayAfter, c)) }));
  check('3/27（下一个发送日之前）：仍然是 1 月那一期（发过就跳过，没发过就补）',
    P.periodRange('monthly', P.lastSendDate('monthly', at(2027, 3, 27), c)).key === '2027-01', '');
  check('3/28 新的发送日：isDue 为真，期号换成 2 月',
    P.isDue('monthly', at(2027, 3, 28), c) === true
    && P.periodRange('monthly', P.lastSendDate('monthly', at(2027, 3, 28), c)).key === '2027-02', '');
}

/* ---------- ② 关键不变量：补发的期号 = 发送日当天 isDue 的期号 ---------- */
{
  const c = cfg();
  const cases = [
    ['monthly', at(2027, 3, 1)],
    ['monthly', at(2027, 12, 30)],
    ['weekly', at(2027, 3, 3)],
    ['weekly', at(2027, 3, 7)],
    ['quarterly', at(2027, 2, 5)],
    ['yearly', at(2027, 1, 5)],
  ];
  const bad = [];
  for (const [freq, now] of cases) {
    const send = P.lastSendDate(freq, now, c);
    if (!send) { bad.push(`${freq} ${ymd(now)} 没有发送日`); continue; }
    // lastSendDate 返回的是当天 0 点；isDue 要过了发送时间才算，所以按同一天的 09:00 复核
    const sendAtTime = new Date(send.getFullYear(), send.getMonth(), send.getDate(), 9, 0);
    if (!P.isDue(freq, sendAtTime, c)) bad.push(`${freq} ${ymd(now)} 的发送日 ${ymd(send)} 到点后不被 isDue 认`);
    // 补发用的期号（按 lastSendDate）与「发送日当天到点时」的期号必须是同一个
    const dueKey = P.periodRange(freq, sendAtTime).key;
    const lateKey = P.periodRange(freq, send).key;
    if (dueKey !== lateKey) bad.push(`${freq} ${ymd(now)}: ${dueKey} ≠ ${lateKey}`);
  }
  check('补发期号与「发送日当天 isDue」的期号一致（6 个组合）', bad.length === 0, bad.join('；'));
}

/* ---------- ③ 周报：发送日之后 / 当天 / 之前 ---------- */
{
  const c = cfg({ weekly: { enabled: true, weekday: 1 } }); // 周一发
  check('周一发送：周三的最近发送日是本周一、期号是上一周',
    ymd(P.lastSendDate('weekly', at(2027, 3, 3), c)) === '2027-03-01'
    && P.isOverdue('weekly', at(2027, 3, 3), c) === true, '');
  check('周一发送：周一当天 isDue、周日（下一个发送日之前）仍算逾期',
    P.isDue('weekly', at(2027, 3, 1), c) === true && P.isOverdue('weekly', at(2027, 3, 7), c) === true, '');
  const sun = cfg({ weekly: { enabled: true, weekday: 7 } }); // 周日发
  check('周日发送：周一的最近发送日是昨天（周日），逾期为真（原来靠特判才不丢）',
    ymd(P.lastSendDate('weekly', at(2027, 3, 1), sun)) === '2027-02-28'
    && P.isOverdue('weekly', at(2027, 3, 1), sun) === true
    && P.isDue('weekly', at(2027, 3, 1), sun) === false, '');
}

/* ---------- ④ 季报 / 年报 ---------- */
{
  const c = cfg();
  check('季报（每季度首月 1 号）：2 月的最近发送日是 1 月 1 日、期号是上一季度',
    ymd(P.lastSendDate('quarterly', at(2027, 2, 5), c)) === '2027-01-01'
    && P.periodRange('quarterly', P.lastSendDate('quarterly', at(2027, 2, 5), c)).key === '2026-Q4', '');
  check('年报（12 月 28 号）：1 月的最近发送日是去年 12 月 28 日、期号是去年',
    ymd(P.lastSendDate('yearly', at(2027, 1, 5), c)) === '2026-12-28'
    && P.periodRange('yearly', P.lastSendDate('yearly', at(2027, 1, 5), c)).key === '2025', '');
}

/* ---------- ⑤ 边界：发送时间之前 / 没启用 / 月末夹取 / 只补本期 ---------- */
{
  const c = cfg();
  check('发送时间之前（07:00）不算逾期', P.isOverdue('monthly', at(2027, 3, 1, 7, 0), c) === false, '');
  const off = cfg({ monthly: { enabled: false, day: 28 } });
  check('没启用的周期：没有发送日、也不逾期',
    P.lastSendDate('monthly', at(2027, 3, 1), off) === null && P.isOverdue('monthly', at(2027, 3, 1), off) === false, '');
  const big = cfg({ monthly: { enabled: true, day: 31 } });
  check('发送日超过当月天数时夹到月末（2 月 31 号 → 2 月 28 号）',
    ymd(P.lastSendDate('monthly', at(2027, 3, 1), big)) === '2027-02-28', ymd(P.lastSendDate('monthly', at(2027, 3, 1), big)));
  // 停机两个月：只补最近一个发送日对应的那一期，历史各期不翻旧账
  const long = at(2027, 3, 20);
  check('停机两个月回来：最近发送日只有 2 月 28 日这一个（1 月那一期不补）',
    ymd(P.lastSendDate('monthly', long, c)) === '2027-02-28'
    && P.periodRange('monthly', P.lastSendDate('monthly', long, c)).key === '2027-01', '');
}

process.exitCode = summary(TITLE);
