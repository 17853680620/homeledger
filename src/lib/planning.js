'use strict';
/**
 * 预算 / 周期账单 / 借贷 / 储蓄目标的写入核心：网页端路由（routes/planning.js）
 * 与开放 API / MCP（routes/openapi.js）共用，校验与写入只此一份。
 * 失败一律抛错，消息就是给调用方看的说明。
 */
const { get, run, tx, nowStr, todayStr } = require('../db');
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
  // 填了日期就得是真实存在的日期（2026-13-45 这种不能落库：报表按区间查会直接查不到）
  const rawStart = String(body.start_date ?? '').trim();
  const rawEnd = String(body.end_date ?? '').trim();
  if ((rawStart && !txn.isValidDate(rawStart)) || (rawEnd && !txn.isValidDate(rawEnd))) {
    throw new Error('预算起止日期不对：请填真实存在的日期（YYYY-MM-DD）');
  }
  const startDate = rawStart || null;
  const endDate = rawEnd || null;
  // 「自定义区间」没有起止日就会退化成按月滚动，标签却写着「自定义周期」：要么填全，要么别选
  if (period === 'custom' && (!startDate || !endDate)) throw new Error('选了「自定义区间」就要填开始和结束日期');
  // 币种必须是代码：预算是直接 INSERT 的，不像流水那样过内核的外币门禁；
  // 不填按本位币（原来写死 CNY，本位币不是 CNY 的站点会记出对不上的额度）
  const currency = String(body.currency || txn.baseCurrency()).trim().toUpperCase();
  if (!/^[A-Z]{3,5}$/.test(currency)) throw new Error('币种须是 3–5 位字母的代码（如 CNY、USD）');
  const info = run(
    `INSERT INTO budgets (ledger_id, name, scope, category_id, account_id, period, amount_cents, currency,
      trigger_type, rollover, alert_pct, start_date, end_date, is_active, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)`,
    ledgerId, name.slice(0, 30), scope,
    categoryId,
    accountId,
    period,
    amount, currency,
    body.trigger_type === 'income' ? 'income' : 'expense',
    u.isTrue(body.rollover) ? 1 : 0,
    clampAlertPct(body.alert_pct),
    startDate, endDate, nowStr()
  );
  return { id: Number(info.lastInsertRowid), name };
}

/* -------------------------------- 周期账单 -------------------------------- */

/** 一个周期账单最多的明细条数：到期自动记账会按明细条数一次性写流水，不能没有上限 */
const MAX_RECURRING_ITEMS = 100;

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
  if (types.length > MAX_RECURRING_ITEMS) {
    throw new Error(`一个周期账单最多 ${MAX_RECURRING_ITEMS} 项明细（这次传了 ${types.length} 项）`);
  }
  const items = [];
  // 整行留空 = 网页表单多留的一行空行，忽略；填了别的东西但金额非法 → 报错，
  // 不能静默丢掉（规则少一项照样创建，智能体从返回值里看不出来）
  const blank = (i) => [amounts[i], accs[i], cats[i], toAccs[i], notes[i]]
    .every((v) => !String(v ?? '').trim());
  types.forEach((t, i) => {
    // 明细金额必须为正：负数会原样存进 payload，到期自动记账时被内核取绝对值，方向就反了
    const amt = u.positiveCents(amounts[i]);
    if (!amt) {
      if (blank(i)) return;
      throw new Error(`第 ${i + 1} 项明细的金额无效（必须是大于 0 的数字）`);
    }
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
  // 只接受真实存在的日期：'abc' 会原样入库、2026-02-30 这类会让 advanceDate 算出 NaN-NaN-NaN，规则永久静默失效
  const rawNext = String(body.next_run_at ?? '').trim();
  if (rawNext && !txn.isValidDate(rawNext)) throw new Error('首次执行日不对：请填真实存在的日期（YYYY-MM-DD）');
  let next = rawNext || todayStr();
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

/* -------------------------------- 借贷核销 -------------------------------- */

/**
 * 收 / 还款：核销台账 + 生成流水。
 * 留空 = 按未结余额全额核销；填了却解析不出来或填了 0/负数必须报错；超额也报错（不能静默截断）。
 * @returns {{id: number, amount: number, balance: number, direction: string, counterparty: string}}
 */
function settleDebt(ledgerId, id, body = {}, userId) {
  const d = get('SELECT * FROM debts WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!d) throw new Error('台账不存在');
  // 留空 = 按未结余额全额核销；填了却解析不出来（输入框的 pattern 放行「1.2.3」「¥」这类写法）
  // 或填了 0/负数，必须报错——原来 parseAmountToCents 返回 0 时会静默当成「全额」，
  // 粘个「1.2.3」就把整笔债一次性结清了
  const rawAmount = String(body.amount ?? '').trim();
  const input = rawAmount ? u.parseAmountToCents(rawAmount) : null;
  if (input !== null && input <= 0) throw new Error('金额格式不对：请填大于 0 的数字（留空则按未结余额全额核销）');
  const balance = Number(d.balance_cents);
  // 超额不能静默截断：原来 Math.min(input, balance) 会把多收的钱直接吞掉，账实不符且无处可查
  if (input !== null && input > balance) {
    throw new Error(`金额超过未结余额 ${u.money(balance)}，请核对后再核销；多收的部分请另记一笔流水`);
  }
  const amount = input === null ? balance : input;
  if (!amount) throw new Error('金额无效');

  // 流水与台账核销必须同生共死：原来先写流水再改台账，中间抛错会留下「流水在、台账没核销」
  return tx(() => {
    // 内核会先校验再写入（日期无效、借贷缺商家等）：失败原样抛出，调用方负责告诉用户
    txn.createTransaction(ledgerId, userId, {
      type: d.direction === 'receivable' ? 'repay_receive' : 'repay_pay',
      amount_cents: amount,
      account_id: body.account_id || d.account_id,
      txn_date: body.date || todayStr(),
      merchant: d.counterparty,
      note: (d.direction === 'receivable' ? '收回借款 · ' : '偿还借款 · ') + d.counterparty,
      source: 'manual',
      // 手工台账由下面自己核销：带上 related_id，内核的 syncDebts 才会跳过这笔还款，
      // 否则手工台账与自动汇总台账并存时，同一笔还款会被核销两次、应收合计少减一倍
      related_id: d.note !== '系统自动汇总' ? d.id : null,
    });
    // 优先核销手工台账
    const newBalance = Math.max(0, Number(d.balance_cents) - amount);
    if (d.note !== '系统自动汇总') {
      run('UPDATE debts SET balance_cents = ?, status = ? WHERE id = ?', newBalance, newBalance <= 0 ? 'closed' : 'open', id);
    } else {
      txn.syncDebts(ledgerId);
    }
    return { id: Number(id), amount, balance: newBalance, direction: d.direction, counterparty: d.counterparty };
  });
}

/* -------------------------------- 储蓄目标 -------------------------------- */

/**
 * 新建储蓄目标。
 * @returns {{id: number, name: string}}
 */
function createGoal(ledgerId, body = {}) {
  const name = String(body.name || '').trim();
  const target = u.positiveCents(body.target_amount);
  if (!name || !target) throw new Error('请填写目标名称与目标金额（金额须大于 0）');
  // 已存金额允许留空（=0），但填了就得是能解析的非负数字：写法非法不能静默当 0
  const rawSaved = String(body.saved_amount ?? '').trim();
  const saved = rawSaved ? u.strictCents(rawSaved) : 0;
  if (saved === null || saved < 0) throw new Error('已存金额格式不对：请填不小于 0 的数字');
  // 图标走清洗（与账户 / 分类 / 订阅同一套）；目标日期必须是真日期：这张表是直接 INSERT 的，没有内核校验
  const icon = u.safeIcon(body.icon, '🎯');
  const targetDate = String(body.target_date ?? '').trim();
  if (targetDate && !txn.isValidDate(targetDate)) throw new Error('目标日期不对：请填真实存在的日期（YYYY-MM-DD）');
  const info = run(
    'INSERT INTO goals (ledger_id, name, icon, target_cents, saved_cents, account_id, target_date, status, note, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    ledgerId, name.slice(0, 30), icon, target, saved,
    txn.pickAccount(ledgerId, body.account_id), targetDate || null, 'active',
    body.note ? String(body.note).slice(0, 200) : null, nowStr()
  );
  return { id: Number(info.lastInsertRowid), name };
}

/**
 * 存入 / 取出（取出填负数）。流水与进度放在同一个事务里：任何一边写失败都整体回滚，两边不会对不上。
 * @returns {{id: number, name: string, saved: number, status: string, justDone: boolean}} justDone = 这次刚达成
 */
function depositGoal(ledgerId, id, body = {}, userId) {
  const g = get('SELECT * FROM goals WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!g) throw new Error('目标不存在');
  // 存入为正、取出为负：只拦非法值（0、NaN、超出整数范围），负数是合法语义
  const delta = u.safeCents(body.amount);
  if (!delta) throw new Error('请填写金额（取出请填负数）');
  const current = Number(g.saved_cents);
  // 取出不能超过已存：原来直接 Math.max(0, …) 夹住，超出的部分被静默吞掉，
  // 勾了「生成流水」时还会按全额记一笔支出，进度和流水就对不上了
  if (delta < 0 && -delta > current) {
    throw new Error(`取出金额不能超过已存金额（当前已存 ${u.money(current)}）`);
  }
  // 流水与目标进度必须同生共死：任何一边写失败都要整体回滚，否则进度和流水对不上
  return tx(() => {
    if (body.create_txn) {
      // 内核会先校验再写入（缺账户等）：失败原样抛出，调用方负责告诉用户
      txn.createTransaction(ledgerId, userId, {
        type: delta > 0 ? 'expense' : 'income',
        amount_cents: Math.abs(delta),
        account_id: body.account_id || g.account_id || null,
        txn_date: todayStr(),
        note: `储蓄目标「${g.name}」${delta > 0 ? '存入' : '取出'}`,
        source: 'manual',
      });
    }
    const saved = current + delta;
    const status = saved >= Number(g.target_cents) ? 'done' : 'active';
    run('UPDATE goals SET saved_cents = ?, status = ? WHERE id = ?', saved, status, g.id);
    return { id: Number(g.id), name: g.name, saved, status, justDone: status === 'done' && g.status !== 'done' };
  });
}

module.exports = { clampAlertPct, createBudget, createRecurring, settleDebt, createGoal, depositGoal };
