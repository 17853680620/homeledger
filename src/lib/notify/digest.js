'use strict';
/**
 * 账单小结的数据：汇总上一期的收支 / 分类 / 预算 / 即将到期 / 储蓄目标 / 净资产。
 * 只读数据库，不发消息；「期」怎么算在 period.js，渲染在 render.js，发送在 runner.js。
 */
const { all, get } = require('../../db');
const txn = require('../txn');
const sch = require('../scheduler');
const { fmtDate, periodRange, prevRange, periodLabel, isDue, isOverdue, lastSendDate } = require('./period');

/** 小结频率与预算周期一致时才比额度，否则拿月度额度去比一个季度就是误导 */
const BUDGET_PERIOD = { weekly: 'weekly', monthly: 'monthly', yearly: 'yearly' };

function budgetsFor(ledgerId, freq, range) {
  const period = BUDGET_PERIOD[freq];
  if (!period) return [];
  return all('SELECT * FROM budgets WHERE ledger_id = ? AND is_active = 1 AND period = ? ORDER BY id', ledgerId, period)
    .map((b) => {
      const amount = Number(b.amount_cents);
      const used = sch.budgetUsedInRange(b, range.start, range.end);
      // 收入型预算（统计对象 = 收入）不能按支出预算渲染：收入达标会被写成「已超支」
      const income = b.trigger_type === 'income';
      return {
        name: b.name, amount, used, income,
        pct: amount ? Math.round((used / amount) * 100) : 0,
        over: !income && used > amount,
      };
    });
}

/** 只画前 n 个分类时补一个「其余 N 个分类」的桶：否则用户把百分比加起来不到 100%，会怀疑分母算错了 */
function topWithRest(rows, n) {
  const list = rows || [];
  if (list.length <= n) return list;
  const rest = list.slice(n).reduce((a, c) => ({ total: a.total + Number(c.total || 0), cnt: a.cnt + Number(c.cnt || 0) }), { total: 0, cnt: 0 });
  return list.slice(0, n).concat([{ icon: '…', name: `其余 ${list.length - n} 个分类`, total: rest.total, cnt: rest.cnt, color: '#8c8c8c' }]);
}

function biggestExpense(ledgerId, range) {
  const row = get(
    `SELECT t.txn_date, t.merchant, t.note, t.amount_base_cents AS amount, c.name AS category
       FROM transactions t LEFT JOIN categories c ON c.id = t.category_id
      WHERE t.ledger_id = ? AND t.deleted_at IS NULL AND t.txn_date BETWEEN ? AND ?
        AND t.type IN (${txn.EXPENSE_TYPES.map(() => '?').join(',')})
      ORDER BY t.amount_base_cents DESC LIMIT 1`,
    ledgerId, range.start, range.end, ...txn.EXPENSE_TYPES
  );
  if (!row) return null;
  // 这条 SQL 绕过了 txn.decorate：微信导入的「/」占位符（商家为空、商品说明是「/」）会原样印进邮件正文
  const clean = (v) => (txn.isPlaceholderText(v) ? '' : v);
  return { ...row, merchant: clean(row.merchant), note: clean(row.note), amount: Number(row.amount) };
}

/**
 * 汇总一期账单。
 * @param {number} ledgerId
 * @param {'weekly'|'monthly'|'quarterly'|'yearly'} freq
 * @param {Date} [ref] 以哪天为「现在」（算「今天」「未来 14 天」用）
 * @param {Date} [periodRef] 算期号用哪天；补发时传「最近一个已过的发送日」，缺省同 ref
 */
function buildDigest(ledgerId, freq, ref = new Date(), periodRef = ref) {
  const ledger = get('SELECT id, name FROM ledgers WHERE id = ?', ledgerId);
  if (!ledger) throw new Error('账本不存在');
  const range = periodRange(freq, periodRef);
  const prev = prevRange(freq, range);
  const today = fmtDate(ref);
  const horizon = fmtDate(new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() + 14));
  const goals = all(
    "SELECT name, icon, target_cents, saved_cents FROM goals WHERE ledger_id = ? AND status = 'active' ORDER BY id LIMIT 6",
    ledgerId
  ).map((g) => {
    const target = Number(g.target_cents);
    const saved = Number(g.saved_cents);
    return { name: g.name, icon: g.icon, target, saved, pct: target ? Math.round((saved / target) * 100) : 0 };
  });
  return {
    freq,
    key: range.key,
    start: range.start,
    end: range.end,
    today,
    label: periodLabel(freq, range),
    ledger: { id: Number(ledger.id), name: ledger.name },
    currency: txn.baseCurrency(),
    summary: txn.summary(ledgerId, range.start, range.end),
    prev: { ...prev, ...txn.summary(ledgerId, prev.start, prev.end) },
    expenseTop: topWithRest(txn.categoryBreakdown(ledgerId, range.start, range.end, 'expense'), 5),
    incomeTop: topWithRest(txn.categoryBreakdown(ledgerId, range.start, range.end, 'income'), 3),
    biggest: biggestExpense(ledgerId, range),
    budgets: budgetsFor(ledgerId, freq, range),
    // 「近期到期」要含逾期：同轮调度里到期的那笔已经被自动入账并把日期推进了，只查 today..horizon 的话
    // 当天到期的那笔永远看不到（下次扣费是下个月），逾期的也看不见。
    // 先列**未来 14 天内**到期的（升序）再列逾期的：原来一条查询纯按日期升序取 8 条，
    // 积压 10 条逾期时真正即将到期的那 2 条永远被挤掉，而正文写的是「各只列最近到期的 8 项」。
    recurring: (() => {
      const upcoming = all(
        `SELECT name, next_run_at FROM recurring_rules
          WHERE ledger_id = ? AND is_active = 1 AND next_run_at > ? AND next_run_at <= ? ORDER BY next_run_at LIMIT 8`,
        ledgerId, today, horizon
      );
      const overdue = all(
        `SELECT name, next_run_at FROM recurring_rules
          WHERE ledger_id = ? AND is_active = 1 AND next_run_at <= ? ORDER BY next_run_at LIMIT 8`,
        ledgerId, today
      );
      return upcoming.concat(overdue).slice(0, 8);
    })(),
    subscriptions: (() => {
      const upcoming = all(
        `SELECT name, plan, next_charge_at, amount_cents, currency FROM subscriptions
          WHERE ledger_id = ? AND status IN ('active','trial') AND next_charge_at > ? AND next_charge_at <= ?
          ORDER BY next_charge_at LIMIT 8`,
        ledgerId, today, horizon
      );
      const overdue = all(
        `SELECT name, plan, next_charge_at, amount_cents, currency FROM subscriptions
          WHERE ledger_id = ? AND status IN ('active','trial') AND next_charge_at <= ?
          ORDER BY next_charge_at LIMIT 8`,
        ledgerId, today
      );
      return upcoming.concat(overdue).slice(0, 8);
    })(),
    // 各只列 8 条：积压超过 8 项时用户只看到最旧的 8 个，正文要说出「另有 N 项未列出」
    recurringTotal: Number(get(
      'SELECT COUNT(*) AS c FROM recurring_rules WHERE ledger_id = ? AND is_active = 1 AND next_run_at <= ?', ledgerId, horizon
    )?.c || 0),
    subscriptionsTotal: Number(get(
      "SELECT COUNT(*) AS c FROM subscriptions WHERE ledger_id = ? AND status IN ('active','trial') AND next_charge_at <= ?", ledgerId, horizon
    )?.c || 0),
    goals,
    accounts: txn.accountOverview(ledgerId),
  };
}

module.exports = { buildDigest, periodRange, prevRange, periodLabel, isDue, isOverdue, lastSendDate, fmtDate };
