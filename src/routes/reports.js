'use strict';
/** 报表与图表 */
const express = require('express');
const { get, todayStr } = require('../db');
const auth = require('../lib/auth');
const txn = require('../lib/txn');
const u = require('../lib/util');

const router = express.Router();

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseRange(q, ledgerId) {
  const today = todayStr();
  const curMonth = today.slice(0, 7);
  const preset = q.preset || 'month';
  if (preset === 'year') {
    const y = /^\d{4}$/.test(String(q.year || '')) ? q.year : today.slice(0, 4);
    return { start: `${y}-01-01`, end: `${y}-12-31`, label: `${y}年`, preset, key: y };
  }
  // 自定义区间：格式对还不够，日期必须真实存在 —— 2026-02-30 这类会被 DAY_RE 放行，
  // 然后区间静默少一天，用户看到的合计与明细对不上（isValidDate 与记账内核同一口径）
  if (preset === 'custom' && DAY_RE.test(String(q.from || '')) && DAY_RE.test(String(q.to || ''))
    && txn.isValidDate(String(q.from)) && txn.isValidDate(String(q.to))) {
    const from = q.from <= q.to ? q.from : q.to;
    const to = q.from <= q.to ? q.to : q.from;
    return { start: from, end: to, label: `${from} ~ ${to}`, preset, key: `${from}_${to}` };
  }
  if (preset === 'quarter') {
    const m = Number(curMonth.slice(5, 7));
    const qn = Math.floor((m - 1) / 3);
    const startM = qn * 3 + 1;
    const y = curMonth.slice(0, 4);
    return {
      start: `${y}-${u.pad(startM)}-01`,
      // 季末不能写死 -31：6/9 月没有 31 号，报表页把假日期填进 <input type="date"> 会被浏览器清成空
      end: u.monthEnd(`${y}-${u.pad(startM + 2)}`),
      label: `${y}年 第${qn + 1} 季度`, preset, key: `${y}Q${qn + 1}`,
    };
  }
  if (preset === 'all') {
    // 起止取「当前账本」最早与最晚的一笔交易；账本里还没有记录时退回本月。
    // 结束日原来写死今天：只记了未来日期（周期账单预记、订阅扣费日）时，未来流水被整段排除，
    // 报表合计与账户余额（含未来流水）对不上；最早一笔晚于今天时区间还会倒置成空，整页显示 0。
    const row = get('SELECT MIN(txn_date) AS lo, MAX(txn_date) AS hi FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL', ledgerId);
    const start = row?.lo || `${curMonth}-01`;
    const end = row?.hi && row.hi > today ? row.hi : today;
    return { start, end, label: '全部时间', preset, key: 'all' };
  }
  // 月份必须真实存在：2026-13 会被 \d{2} 放行，然后标签写「2026年13月」、区间查不到任何数据
  const rawMonth = String(q.month || '');
  const monthOk = /^\d{4}-(0[1-9]|1[0-2])$/.test(rawMonth);
  const month = monthOk ? rawMonth : curMonth;
  // 月末不能写死 -31（2/4/6/9/11 月没有 31 号），与季度同一口径
  // 写法不对时要说出来：原来静默退回本月，用户以为看到的是自己选的那个月（合计全错）
  return {
    start: `${month}-01`, end: u.monthEnd(month), label: u.monthLabel(month), preset: 'month', key: month, month,
    monthInvalid: !!rawMonth && !monthOk,
    // 选了「自定义」但起止日没填全或不是真实存在的日期：上面的 custom 分支没接住，会落到这里。
    // 原来静默退回本月、高亮跳回「本月」，而表单里还留着用户填的日期 —— 与月份写法非法同一类问题
    rangeInvalid: preset === 'custom',
  };
}

router.get('/reports', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  const range = parseRange(req.query, ledgerId);
  const kind = req.query.kind === 'income' ? 'income' : 'expense';

  const sum = txn.summary(ledgerId, range.start, range.end);
  const cats = txn.categoryBreakdown(ledgerId, range.start, range.end, kind);
  // 重复参数（?top_id=1&top_id=2）会被 Express 解析成数组，Number(数组) 是 NaN、node:sqlite 绑成 NULL，
  // 结果子分类整块空白且没有任何提示；非法值一律按「没传」处理。
  // 「未分类」那一行的 top_id 是 -1（COALESCE(pc.id, c.id, -1)），而 parseIdParam 只认正整数 ——
  // 不特判的话点它等于不筛选，卡片标题写着「下钻：未分类」、内容却是全部分类的排行。
  const rawTopId = Array.isArray(req.query.top_id) ? req.query.top_id[0] : req.query.top_id;
  const topIdParam = String(rawTopId ?? '').trim() === '-1' ? -1 : u.parseIdParam(req.query.top_id);
  const subcats = txn.subcategoryBreakdown(ledgerId, range.start, range.end, kind, topIdParam);
  const trend = txn.monthlyTrend(ledgerId, 12);
  const days = txn.dailyBreakdown(ledgerId, range.start, range.end);
  // 区间超过两年时走势按月降采样：按天画几千个点，单页 SVG 会到几十万字节、浏览器渲染卡顿。
  // 只降走势图的横轴；星期分布、最高单日、记账天数仍按天算（它们要的是真实的日粒度）。
  const spanDays = Math.round(
    (new Date(`${range.end}T00:00:00`).getTime() - new Date(`${range.start}T00:00:00`).getTime()) / 86400000,
  );
  const chartByMonth = spanDays > 730;
  // 走势图必须按时间等距：dailyBreakdown 只返回有流水的天，横轴按下标排的话「10 天空档」和
  // 「1 天空档」画得一样宽，斜率与断档都失真（真正没记账的日子直接消失，看起来像天天在花钱）。
  // 这里只给**图表用**的那份补齐，days 原样留给星期分布 / 最高单日 / 记账天数（它们要真实日粒度）。
  let chartDays;
  if (chartByMonth) {
    const byMonth = new Map();
    for (const d of days) {
      const m = d.date.slice(0, 7);
      const cur = byMonth.get(m) || { date: m, expense: 0, income: 0, count: 0 };
      cur.expense += d.expense;
      cur.income += d.income;
      cur.count += d.count;
      byMonth.set(m, cur);
    }
    const padded = [];
    for (let m = range.start.slice(0, 7); m <= range.end.slice(0, 7); m = u.addMonths(m, 1)) {
      padded.push(byMonth.get(m) || { date: m, expense: 0, income: 0, count: 0 });
    }
    chartDays = padded;
  } else {
    const byDate = new Map(days.map((d) => [d.date, d]));
    const padded = [];
    for (let d = range.start; d <= range.end; d = u.addDays(d, 1)) {
      padded.push(byDate.get(d) || { date: d, expense: 0, income: 0, count: 0 });
    }
    chartDays = padded;
  }
  const members = txn.memberBreakdown(ledgerId, range.start, range.end);
  const netWorth = txn.netWorthTrend(ledgerId, 12);
  const overview = txn.accountOverview(ledgerId);

  // 同期对比
  let compare = null;
  if (range.preset === 'month' && range.month) {
    const prevMonth = u.addMonths(range.month, -1);
    const lastYearMonth = `${Number(range.month.slice(0, 4)) - 1}-${range.month.slice(5, 7)}`;
    // 选的是本月且还没过完：整月对整月比出来的涨跌全是「少记了几天」造成的。
    // 对比区间收窄到同一天号（上月 / 去年同月天数不够就夹到月末），并在表下写明。
    const today = todayStr();
    const dayNo = Number(today.slice(8, 10));
    const partial = range.month === today.slice(0, 7) && dayNo < u.daysInMonth(range.month);
    const sliceEnd = (m) => (partial
      ? `${m}-${String(Math.min(dayNo, u.daysInMonth(m))).padStart(2, '0')}`
      : u.monthEnd(m));
    const prev = txn.summary(ledgerId, `${prevMonth}-01`, sliceEnd(prevMonth));
    const lastYear = txn.summary(ledgerId, `${lastYearMonth}-01`, sliceEnd(lastYearMonth));
    compare = {
      partial, dayNo,
      prevMonth: { label: u.monthLabel(prevMonth), ...prev },
      lastYear: { label: u.monthLabel(lastYearMonth), ...lastYear },
    };
  }

  // 星期分布
  const weekday = new Array(7).fill(0);
  for (const d of days) {
    const wd = new Date(`${d.date}T00:00:00`).getDay();
    weekday[wd] += d.expense;
  }

  // 消费笔数 & 均值（口径与报表的「支出」一致，见 txn.EXPENSE_TYPES）
  const expenseCount = get(
    `SELECT COUNT(*) AS c, COALESCE(AVG(amount_base_cents),0) AS avg FROM transactions
     WHERE ledger_id = ? AND deleted_at IS NULL AND txn_date BETWEEN ? AND ?
       AND type IN (${txn.EXPENSE_TYPES.map(() => '?').join(',')})`,
    ledgerId, range.start, range.end, ...txn.EXPENSE_TYPES
  );
  const maxDay = days.reduce((a, b) => (b.expense > (a?.expense || 0) ? b : a), null);

  // 记账天数
  // 「笔均支出」下面的天数要与笔数同口径：笔数只算支出，天数原来算所有类型（只有转账的那天也计入），两个数对不上
  const activeDays = days.filter((d) => d.expense > 0).length;

  res.render('reports', {
    title: '报表分析', activeNav: 'reports',
    range, kind, sum, cats, subcats, trend, chartDays, chartByMonth, members, netWorth, overview,
    compare, weekday, expenseCount, maxDay, activeDays,
    top: req.query.top || null,
    topId: req.query.top_id || '',
    today: todayStr(),
  });
});

module.exports = router;
