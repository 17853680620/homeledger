'use strict';
/**
 * 预算 / 周期账单 / 借贷 / 储蓄目标的写入核心：网页端路由（routes/planning.js）
 * 与开放 API / MCP（routes/openapi.js）共用，校验与写入只此一份。
 * 失败一律抛错，消息就是给调用方看的说明。
 */
const { run, nowStr, todayStr } = require('../db');
const u = require('./util');
const txn = require('./txn');
const sch = require('./scheduler');

/**
 * 预算预警线：夹到 1–100（500 永不预警、负数恒预警）。
 * 没填或填的不是数字时用 fallback：新建按 80，编辑沿用原值。
 */
function clampAlertPct(v, fallback = 80) {
  if (v === undefined || v === null || String(v).trim() === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(1, Math.min(100, n)) : fallback;
}

/* ---------------------------------- 预算 ---------------------------------- */

/**
 * 新建预算。
 * @returns {{id: number, name: string}}
 */
function createBudget(ledgerId, body = {}) {
  const name = String(body.name || '').trim();
  // 负数与超大值不能落库：原来只判 !amount，-100 会被当成合法额度写进去
  const amount = u.positiveCents(body.amount);
  if (!name || !amount) throw new Error('请填写预算名称与金额（金额须大于 0）');
  const scope = ['overall', 'category', 'account'].includes(body.scope) ? body.scope : 'overall';
  // 只接受本账本（或系统内置）的分类与账户
  const categoryId = scope === 'category' ? txn.pickCategory(ledgerId, body.category_id) : null;
  const accountId = scope === 'account' ? txn.pickAccount(ledgerId, body.account_id) : null;
  // 选了「按分类 / 按账户」却没选具体对象：预算会静默变成总预算（已用金额按全部支出算），到点按总支出报警
  if ((scope === 'category' && !categoryId) || (scope === 'account' && !accountId)) {
    throw new Error(scope === 'category' ? '选了「按分类」就要选一个分类' : '选了「按账户」就要选一个账户');
  }
  const period = ['monthly', 'yearly', 'weekly', 'custom'].includes(body.period) ? body.period : 'monthly';
  const startDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.start_date || '')) ? body.start_date : null;
  const endDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.end_date || '')) ? body.end_date : null;
  // 「自定义区间」没有起止日就会退化成按月滚动，标签却写着「自定义周期」：要么填全，要么别选
  if (period === 'custom' && (!startDate || !endDate)) throw new Error('选了「自定义区间」就要填开始和结束日期');
  const info = run(
    `INSERT INTO budgets (ledger_id, name, scope, category_id, account_id, period, amount_cents, currency,
      trigger_type, rollover, alert_pct, start_date, end_date, is_active, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)`,
    ledgerId, name.slice(0, 30), scope,
    categoryId,
    accountId,
    period,
    amount, body.currency || 'CNY',
    body.trigger_type === 'income' ? 'income' : 'expense',
    body.rollover ? 1 : 0,
    clampAlertPct(body.alert_pct),
    startDate, endDate, nowStr()
  );
  return { id: Number(info.lastInsertRowid), name };
}

/* -------------------------------- 周期账单 -------------------------------- */

/**
 * 新建周期账单。明细里的账户 / 分类只接受本账本的；每项明细必须有账户，
 * 转账还要有转入账户且两端不能是同一个（自动记账是直接写表的，得自己守住）。
 * @returns {{id: number, name: string, next: string}}
 */
function createRecurring(ledgerId, body = {}, userId) {
  const name = String(body.name || '').trim();
  if (!name) throw new Error('请填写账单名称');
  const types = [].concat(body.item_type || []);
  const amounts = [].concat(body.item_amount || []);
  const cats = [].concat(body.item_category_id || []);
  const accs = [].concat(body.item_account_id || []);
  const toAccs = [].concat(body.item_to_account_id || []);
  const notes = [].concat(body.item_note || []);
  const items = [];
  types.forEach((t, i) => {
    // 明细金额必须为正：负数会原样存进 payload，到期自动记账时被内核取绝对值，方向就反了
    const amt = u.positiveCents(amounts[i]);
    if (!amt) return;
    const type = ['expense', 'income', 'transfer'].includes(t) ? t : 'expense';
    items.push({
      type, amount_cents: amt,
      category_id: type === 'transfer' ? null : txn.pickCategory(ledgerId, cats[i]),
      account_id: txn.pickAccount(ledgerId, accs[i]),
      to_account_id: type === 'transfer' ? txn.pickAccount(ledgerId, toAccs[i]) : null,
      note: String(notes[i] || name).slice(0, 200),
      // 表单没有币种选择：明细默认就是本位币
      currency: txn.baseCurrency(),
    });
  });
  if (!items.length) throw new Error('请至少填写一项金额');
  const badItem = items.find((it) => !it.account_id
    || (it.type === 'transfer' && (!it.to_account_id || Number(it.to_account_id) === Number(it.account_id))));
  if (badItem) {
    throw new Error(badItem.type === 'transfer'
      ? '转账明细要同时选转出与转入账户，且不能是同一个账户'
      : '每一项明细都要选账户：没选账户的话，自动记出来的流水不会改变任何账户余额');
  }

  const frequency = ['daily', 'weekly', 'monthly', 'yearly'].includes(body.frequency) ? body.frequency : 'monthly';
  // 夹住区间：interval_n 过大（如 1000000）会把下次执行日推到几万年外、规则永久停摆；
  // day_of_month 非法（如 -5）会写出 2026-02--5 这种坏日期
  const intervalN = Math.max(1, Math.min(365, Number(body.interval_n) || 1));
  const dayOfMonth = body.day_of_month
    ? Math.max(1, Math.min(31, Number(body.day_of_month) || 1))
    : null;
  // 只接受真实日期：'abc' 这类值会原样入库，之后 advanceDate 算出 NaN-NaN-NaN，规则永久静默失效
  let next = /^\d{4}-\d{2}-\d{2}$/.test(String(body.next_run_at || '').trim())
    ? String(body.next_run_at).trim()
    : todayStr();
  // 若首次执行日已过，自动推到下一个周期
  let guard = 0;
  while (next < todayStr() && guard++ < 400) next = sch.advanceDate(next, { frequency, interval_n: intervalN, day_of_month: dayOfMonth });

  const info = run(
    `INSERT INTO recurring_rules (ledger_id, name, payload, frequency, interval_n, day_of_month, next_run_at,
      auto_post, is_active, created_at) VALUES (?,?,?,?,?,?,?,?,1,?)`,
    ledgerId, name.slice(0, 40), JSON.stringify({ items, user_id: userId }),
    frequency, intervalN,
    dayOfMonth === null ? Number(next.slice(8, 10)) : dayOfMonth,
    next, body.auto_post ? 1 : 0, nowStr()
  );
  return { id: Number(info.lastInsertRowid), name, next };
}

module.exports = { clampAlertPct, createBudget, createRecurring };
