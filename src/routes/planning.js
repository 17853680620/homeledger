'use strict';
/** 预算 / 周期账单 / 借贷台账 / 储蓄目标 */
const express = require('express');
const { all, get, run, nowStr, todayStr } = require('../db');
const auth = require('../lib/auth');
const txn = require('../lib/txn');
const fd = require('../lib/formdata');
const u = require('../lib/util');
const sch = require('../lib/scheduler');

const router = express.Router();

/* ---------------------------------- 预算 ---------------------------------- */

router.get('/budgets', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  const budgets = all(
    `SELECT b.*, c.name AS category_name, c.icon AS category_icon, a.name AS account_name
     FROM budgets b LEFT JOIN categories c ON c.id = b.category_id LEFT JOIN accounts a ON a.id = b.account_id
     WHERE b.ledger_id = ? ORDER BY b.is_active DESC, b.id`,
    ledgerId
  ).map((b) => {
    const range = sch.budgetPeriodRange(b, new Date());
    const used = sch.budgetUsedInRange(b, range.start, range.end);
    const amount = Number(b.amount_cents);
    return {
      ...b, used, rangeLabel: range.label,
      ratio: amount > 0 ? (used / amount) * 100 : 0,
      remain: amount - used,
      dailyAllowance: Math.max(0, Math.round((amount - used) / Math.max(1, remainingDays(b, range)))),
      scopeLabel: b.scope === 'overall' ? '总预算' : b.scope === 'category' ? `分类 · ${b.category_name || '未指定'}` : `账户 · ${b.account_name || '未指定'}`,
      periodLabel: { monthly: '每月', yearly: '每年', weekly: '每周', custom: '自定义' }[b.period] || '每月',
    };
  });
  const month = todayStr().slice(0, 7);
  const overall = txn.summary(ledgerId, `${month}-01`, `${month}-31`);
  // 只加「每月」的总预算：把年/周/自定义周期的额度混加在一起，再和「本月总支出」并排显示没有意义
  const totalBudget = budgets
    .filter((b) => b.is_active && b.scope === 'overall' && b.period === 'monthly')
    .reduce((s, b) => s + Number(b.amount_cents), 0);
  res.render('budgets', {
    title: '预算管理', activeNav: 'budgets', budgets, form: fd.txFormData(ledgerId, req.session.userId),
    overall, totalBudget, month,
  });
});

function remainingDays(b, range) {
  const today = todayStr();
  if (today < range.start) return 30;
  if (today > range.end) return 1;
  const d1 = new Date(`${today}T00:00:00`);
  const d2 = new Date(`${range.end}T00:00:00`);
  return Math.max(1, Math.round((d2 - d1) / 86400000) + 1);
}

/**
 * 预算预警线：夹到 1–100（500 永不预警、负数恒预警）。
 * 没填或填的不是数字时用 fallback：新建按 80，编辑沿用原值（编辑表单把这一项清空不该把预警线重置掉）
 */
function clampAlertPct(v, fallback = 80) {
  if (v === undefined || v === null || String(v).trim() === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(1, Math.min(100, n)) : fallback;
}

router.post('/budgets', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const name = String(req.body.name || '').trim();
  // 负数与超大值不能落库：原来只判 !amount，-100 会被当成合法额度写进去
  const amount = u.positiveCents(req.body.amount);
  if (!name || !amount) { res.flash('error', '请填写预算名称与金额（金额须大于 0）'); return res.redirect('/budgets'); }
  const scope = ['overall', 'category', 'account'].includes(req.body.scope) ? req.body.scope : 'overall';
  // 只接受本账本（或系统内置）的分类与账户
  const categoryId = scope === 'category' ? txn.pickCategory(ledgerId, req.body.category_id) : null;
  const accountId = scope === 'account' ? txn.pickAccount(ledgerId, req.body.account_id) : null;
  // 选了「按分类 / 按账户」却没选具体对象：预算会静默变成总预算（已用金额按全部支出算），到点按总支出报警
  if ((scope === 'category' && !categoryId) || (scope === 'account' && !accountId)) {
    res.flash('error', scope === 'category' ? '选了「按分类」就要选一个分类' : '选了「按账户」就要选一个账户');
    return res.redirect('/budgets');
  }
  const period = ['monthly', 'yearly', 'weekly', 'custom'].includes(req.body.period) ? req.body.period : 'monthly';
  const startDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.start_date || '')) ? req.body.start_date : null;
  const endDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.end_date || '')) ? req.body.end_date : null;
  // 「自定义区间」没有起止日就会退化成按月滚动，标签却写着「自定义周期」：要么填全，要么别选
  if (period === 'custom' && (!startDate || !endDate)) {
    res.flash('error', '选了「自定义区间」就要填开始和结束日期');
    return res.redirect('/budgets');
  }
  run(
    `INSERT INTO budgets (ledger_id, name, scope, category_id, account_id, period, amount_cents, currency,
      trigger_type, rollover, alert_pct, start_date, end_date, is_active, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)`,
    ledgerId, name.slice(0, 30), scope,
    categoryId,
    accountId,
    period,
    amount, req.body.currency || 'CNY',
    req.body.trigger_type === 'income' ? 'income' : 'expense',
    req.body.rollover ? 1 : 0,
    clampAlertPct(req.body.alert_pct),
    startDate, endDate, nowStr()
  );
  auth.audit(req, 'budget.create', { entity: 'budget', ledgerId, detail: name });
  res.flash('success', `预算「${name}」已创建`);
  res.redirect('/budgets');
});

router.post('/budgets/:id', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const b = get('SELECT * FROM budgets WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!b) { res.flash('error', '预算不存在'); return res.redirect('/budgets'); }
  // 没提交金额就沿用原值；提交了但不是正数（负数、0、超大值）直接报错，别把坏值写进去
  const amount = req.body.amount ? u.positiveCents(req.body.amount) : Number(b.amount_cents);
  if (!amount) { res.flash('error', '预算金额须大于 0'); return res.redirect('/budgets'); }
  const scope = ['overall', 'category', 'account'].includes(req.body.scope) ? req.body.scope : b.scope;
  const categoryId = scope === 'category' ? txn.pickCategory(ledgerId, req.body.category_id) : null;
  const accountId = scope === 'account' ? txn.pickAccount(ledgerId, req.body.account_id) : null;
  // 同创建：选了「按分类 / 按账户」却没选具体对象，预算会静默变成总预算
  if ((scope === 'category' && !categoryId) || (scope === 'account' && !accountId)) {
    res.flash('error', scope === 'category' ? '选了「按分类」就要选一个分类' : '选了「按账户」就要选一个账户');
    return res.redirect('/budgets');
  }
  const period = ['monthly', 'yearly', 'weekly', 'custom'].includes(req.body.period) ? req.body.period : b.period;
  const startDate = req.body.start_date === undefined ? b.start_date : (req.body.start_date || null);
  const endDate = req.body.end_date === undefined ? b.end_date : (req.body.end_date || null);
  if (period === 'custom' && (!startDate || !endDate)) {
    res.flash('error', '选了「自定义区间」就要填开始和结束日期');
    return res.redirect('/budgets');
  }
  run(
    `UPDATE budgets SET name=?, scope=?, category_id=?, account_id=?, period=?, amount_cents=?, trigger_type=?,
      rollover=?, alert_pct=?, start_date=?, end_date=?, is_active=? WHERE id=?`,
    String(req.body.name || b.name).slice(0, 30),
    scope,
    categoryId,
    accountId,
    period,
    amount,
    // 编辑表单不提交 trigger_type / rollover：缺失时保留原值，
    // 否则一次普通编辑就把收入型预算改成支出型、滚存静默清空
    req.body.trigger_type === 'income' ? 'income' : (req.body.trigger_type === 'expense' ? 'expense' : b.trigger_type),
    req.body.rollover === undefined ? Number(b.rollover) : (req.body.rollover ? 1 : 0),
    clampAlertPct(req.body.alert_pct, Number(b.alert_pct)),
    startDate,
    endDate,
    req.body.is_active ? 1 : 0, id
  );
  res.flash('success', '预算已更新');
  res.redirect('/budgets');
});

router.post('/budgets/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  run('DELETE FROM budgets WHERE id = ? AND ledger_id = ?', Number(req.params.id), Number(res.locals.ledger.id));
  res.flash('success', '预算已删除');
  res.redirect('/budgets');
});

router.post('/budgets/:id/toggle', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const b = get('SELECT * FROM budgets WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (b) run('UPDATE budgets SET is_active = ? WHERE id = ?', b.is_active ? 0 : 1, b.id);
  res.redirect('/budgets');
});

/* -------------------------------- 周期账单 -------------------------------- */

/**
 * 周期账单快选：点一下带出名称 / 频率 / 第一项的类型与分类。
 * 分类按路径在本账本里解析（解析不到就留空让用户自己选），账户必须由用户选——自动记账没有账户会生成无账户流水。
 */
const RECURRING_PRESETS = [
  { name: '房租', icon: '🏠', frequency: 'monthly', type: 'expense', category: '居住/房租' },
  { name: '房贷', icon: '🏦', frequency: 'monthly', type: 'expense', category: '居住/房贷' },
  { name: '物业费', icon: '🏢', frequency: 'monthly', type: 'expense', category: '居住/物业费' },
  { name: '水费', icon: '🚰', frequency: 'monthly', type: 'expense', category: '居住/水费' },
  { name: '电费', icon: '💡', frequency: 'monthly', type: 'expense', category: '居住/电费' },
  { name: '燃气费', icon: '🔥', frequency: 'monthly', type: 'expense', category: '居住/燃气费' },
  { name: '宽带费', icon: '📶', frequency: 'monthly', type: 'expense', category: '居住/宽带费' },
  { name: '手机话费', icon: '📱', frequency: 'monthly', type: 'expense', category: '通讯/手机话费' },
  { name: '家政保洁', icon: '🧹', frequency: 'monthly', type: 'expense', category: '居住/家政保洁' },
  { name: '健身卡', icon: '🏋️', frequency: 'monthly', type: 'expense', category: '运动健身/健身卡' },
  { name: '学费 / 培训费', icon: '🎓', frequency: 'monthly', type: 'expense', category: '教育/学费' },
  { name: '车险', icon: '🛡️', frequency: 'yearly', type: 'expense', category: '保险/车险' },
  { name: '保险费', icon: '🛡️', frequency: 'yearly', type: 'expense', category: '保险/重疾险' },
  { name: '工资', icon: '💰', frequency: 'monthly', type: 'income', category: '职业收入/工资' },
  { name: '养老金', icon: '🧓', frequency: 'monthly', type: 'income', category: '社会保障/养老金' },
  { name: '零花钱', icon: '👛', frequency: 'monthly', type: 'expense', category: '其他支出/其他' },
];

router.get('/recurring', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  const rules = all(
    `SELECT r.*, (SELECT COUNT(*) FROM transactions t WHERE t.ledger_id = r.ledger_id AND t.source = 'recurring'
       AND t.note LIKE '%' || r.name || '%') AS posted
     FROM recurring_rules r WHERE r.ledger_id = ? ORDER BY r.is_active DESC, r.next_run_at`,
    ledgerId
  ).map((r) => {
    let payload = null;
    try { payload = JSON.parse(r.payload); } catch { payload = null; }
    const items = sch.ruleItems(payload);
    const cats = fd.flatCategories(ledgerId);
    const accs = fd.accounts(ledgerId);
    const total = items.reduce((s, i) => s + Number(i.amount_cents || 0), 0);
    return {
      ...r, items, total,
      freqLabel: { daily: '每天', weekly: '每周', monthly: '每月', yearly: '每年' }[r.frequency] || '每月',
      itemLabels: items.map((i) => ({
        ...i,
        category_path: cats.find((c) => Number(c.id) === Number(i.category_id))?.path || '未分类',
        account_name: accs.find((a) => Number(a.id) === Number(i.account_id))?.name || '—',
        to_account_name: i.to_account_id ? (accs.find((a) => Number(a.id) === Number(i.to_account_id))?.name || '—') : '',
        type_label: require('../db').TXN_TYPE_MAP[i.type]?.label || i.type,
      })),
    };
  });
  const allCats = fd.flatCategories(ledgerId);
  const presets = RECURRING_PRESETS.map((p) => ({
    ...p,
    category_id: allCats.find((c) => c.path === p.category)?.id || '',
  }));
  res.render('recurring', {
    title: '周期账单', activeNav: 'recurring', rules, presets,
    form: fd.txFormData(ledgerId, req.session.userId), today: todayStr(),
  });
});

router.post('/recurring', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const name = String(req.body.name || '').trim();
  if (!name) { res.flash('error', '请填写账单名称'); return res.redirect('/recurring'); }
  const types = [].concat(req.body.item_type || []);
  const amounts = [].concat(req.body.item_amount || []);
  const cats = [].concat(req.body.item_category_id || []);
  const accs = [].concat(req.body.item_account_id || []);
  const toAccs = [].concat(req.body.item_to_account_id || []);
  const notes = [].concat(req.body.item_note || []);
  const items = [];
  types.forEach((t, i) => {
    // 明细金额必须为正：负数会原样存进 payload，到期自动记账时被内核取绝对值，方向就反了
    const amt = u.positiveCents(amounts[i]);
    if (!amt) return;
    const type = ['expense', 'income', 'transfer'].includes(t) ? t : 'expense';
    items.push({
      type, amount_cents: amt,
      // 只接受本账本（或系统内置）的账户与分类，避免规则挂到别的账本的数据上
      // 转账不挂分类：内核同样这么要求，而自动记账是直接写表的，得自己守住
      category_id: type === 'transfer' ? null : txn.pickCategory(ledgerId, cats[i]),
      account_id: txn.pickAccount(ledgerId, accs[i]),
      to_account_id: type === 'transfer' ? txn.pickAccount(ledgerId, toAccs[i]) : null,
      note: String(notes[i] || name).slice(0, 200),
      // 表单没有币种选择：明细默认就是本位币
      currency: txn.baseCurrency(),
    });
  });
  if (!items.length) { res.flash('error', '请至少填写一项金额'); return res.redirect('/recurring'); }
  // 每项明细必须有账户：自动记账是绕过内核直接写表的，没选账户就会生成「无账户流水」——
  // 钱进了收支、预算和报表，任何账户余额却一分不动，而且不报错。
  // 转账还要有转入账户且两端不能是同一个账户（同一个账户的转账等于凭空记一笔）
  const badItem = items.find((it) => !it.account_id
    || (it.type === 'transfer' && (!it.to_account_id || Number(it.to_account_id) === Number(it.account_id))));
  if (badItem) {
    res.flash('error', badItem.type === 'transfer'
      ? '转账明细要同时选转出与转入账户，且不能是同一个账户'
      : '每一项明细都要选账户：没选账户的话，自动记出来的流水不会改变任何账户余额');
    return res.redirect('/recurring');
  }

  const frequency = ['daily', 'weekly', 'monthly', 'yearly'].includes(req.body.frequency) ? req.body.frequency : 'monthly';
  // 夹住区间：interval_n 过大（如 1000000）会把下次执行日推到几万年外、规则永久停摆；
  // day_of_month 非法（如 -5）会写出 2026-02--5 这种坏日期
  const intervalN = Math.max(1, Math.min(365, Number(req.body.interval_n) || 1));
  const dayOfMonth = req.body.day_of_month
    ? Math.max(1, Math.min(31, Number(req.body.day_of_month) || 1))
    : null;
  // 只接受真实日期：'abc' 这类值会原样入库，之后 advanceDate 算出 NaN-NaN-NaN，规则永久静默失效
  let next = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.next_run_at || '').trim())
    ? String(req.body.next_run_at).trim()
    : todayStr();
  // 若首次执行日已过，自动推到下一个周期
  let guard = 0;
  while (next < todayStr() && guard++ < 400) next = sch.advanceDate(next, { frequency, interval_n: intervalN, day_of_month: dayOfMonth });

  run(
    `INSERT INTO recurring_rules (ledger_id, name, payload, frequency, interval_n, day_of_month, next_run_at,
      auto_post, is_active, created_at) VALUES (?,?,?,?,?,?,?,?,1,?)`,
    ledgerId, name.slice(0, 40), JSON.stringify({ items, user_id: req.session.userId }),
    frequency, intervalN,
    dayOfMonth === null ? Number(next.slice(8, 10)) : dayOfMonth,
    next, req.body.auto_post ? 1 : 0, nowStr()
  );
  auth.audit(req, 'recurring.create', { entity: 'recurring', ledgerId, detail: name });
  res.flash('success', `周期账单「${name}」已创建，下次执行 ${next}`);
  res.redirect('/recurring');
});

router.post('/recurring/:id/toggle', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const r = get('SELECT * FROM recurring_rules WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (r) run('UPDATE recurring_rules SET is_active = ? WHERE id = ?', r.is_active ? 0 : 1, r.id);
  res.redirect('/recurring');
});

router.post('/recurring/:id/run', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const r = get('SELECT * FROM recurring_rules WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (!r) { res.flash('error', '规则不存在'); return res.redirect('/recurring'); }
  let payload = null;
  try { payload = JSON.parse(r.payload); } catch { payload = null; }
  const items = sch.ruleItems(payload);
  if (!items.length) { res.flash('error', '这条规则没有可记账的明细，请删除后重新创建'); return res.redirect('/recurring'); }
  // 老规则可能是在「账户可留空」时建的：没账户的明细不能入账（会生成无账户流水，余额一分不动）；
  // 转账明细缺转入账户或两端相同同样不能入账
  const broken = items.find((it) => !it.account_id
    || (it.type === 'transfer' && (!it.to_account_id || Number(it.to_account_id) === Number(it.account_id))));
  if (broken) {
    res.flash('error', broken.type === 'transfer'
      ? '这条规则有转账明细缺转入账户（或两端是同一个账户），无法记账：请删除后重新创建'
      : '这条规则有明细没选账户，无法记账：请删除后重新创建并选上账户');
    return res.redirect('/recurring');
  }
  const done = sch.postRuleNow(r, items, req.session.userId);
  require('../db').recalcBalances(ledgerId);
  res.flash('success', done.count ? `已立即记账 ${done.count} 笔，下次执行 ${done.next}` : '明细金额为 0，没有入账');
  res.redirect('/recurring');
});

router.post('/recurring/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  run('DELETE FROM recurring_rules WHERE id = ? AND ledger_id = ?', Number(req.params.id), Number(res.locals.ledger.id));
  res.flash('success', '周期账单已删除');
  res.redirect('/recurring');
});

/* -------------------------------- 借贷台账 -------------------------------- */

router.get('/debts', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  const debts = all(
    `SELECT d.*, a.name AS account_name FROM debts d LEFT JOIN accounts a ON a.id = d.account_id
     WHERE d.ledger_id = ? ORDER BY d.status DESC, COALESCE(d.due_date, '9999') LIMIT 300`,
    ledgerId
  );
  const open = debts.filter((d) => d.status === 'open');
  const receivable = open.filter((d) => d.direction === 'receivable').reduce((s, d) => s + Number(d.balance_cents), 0);
  const payable = open.filter((d) => d.direction === 'payable').reduce((s, d) => s + Number(d.balance_cents), 0);
  res.render('debts', {
    title: '借贷台账', activeNav: 'debts', debts, receivable, payable,
    form: fd.txFormData(ledgerId, req.session.userId), today: todayStr(),
  });
});

router.post('/debts', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const counterparty = String(req.body.counterparty || '').trim();
  const amount = u.positiveCents(req.body.amount);
  const direction = req.body.direction === 'receivable' ? 'receivable' : 'payable';
  if (!counterparty || !amount) { res.flash('error', '请填写对方名称与金额（金额须大于 0）'); return res.redirect('/debts'); }
  const accountId = txn.pickAccount(ledgerId, req.body.account_id);

  if (req.body.create_txn) {
    try {
      txn.createTransaction(ledgerId, req.session.userId, {
        type: direction === 'receivable' ? 'lend' : 'borrow',
        amount_cents: amount,
        account_id: accountId,
        txn_date: req.body.date || todayStr(),
        merchant: counterparty,
        note: req.body.note || (direction === 'receivable' ? '借出' : '借入'),
        source: 'manual',
      });
    } catch (e) {
      // 内核会先校验再写入（日期无效、借贷缺商家等）：把原因说给用户听，不要让页面 500
      res.flash('error', e.message);
      return res.redirect('/debts');
    }
    res.flash('success', '已记一笔并同步到借贷台账');
    return res.redirect('/debts');
  }
  run(
    `INSERT INTO debts (ledger_id, direction, counterparty, principal_cents, balance_cents, currency, account_id, due_date, status, note, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ledgerId, direction, counterparty.slice(0, 40), amount, amount, req.body.currency || 'CNY',
    accountId, req.body.due_date || null, 'open',
    req.body.note ? String(req.body.note).slice(0, 200) : null, nowStr()
  );
  res.flash('success', '已新增台账记录（未生成流水）');
  res.redirect('/debts');
});

/** 收/还款：核销台账 + 生成流水 */
router.post('/debts/:id/settle', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const d = get('SELECT * FROM debts WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!d) { res.flash('error', '台账不存在'); return res.redirect('/debts'); }
  // 留空 = 按未结余额全额核销；填了却解析不出来（输入框的 pattern 放行「1.2.3」「¥」这类写法）
  // 或填了 0/负数，必须报错——原来 parseAmountToCents 返回 0 时会静默当成「全额」，
  // 粘个「1.2.3」就把整笔债一次性结清了
  const rawAmount = String(req.body.amount ?? '').trim();
  const input = rawAmount ? u.parseAmountToCents(rawAmount) : null;
  if (input !== null && input <= 0) {
    res.flash('error', '金额格式不对：请填大于 0 的数字（留空则按未结余额全额核销）');
    return res.redirect('/debts');
  }
  const balance = Number(d.balance_cents);
  // 超额不能静默截断：原来 Math.min(input, balance) 会把多收的钱直接吞掉，账实不符且无处可查
  if (input !== null && input > balance) {
    res.flash('error', `金额超过未结余额 ${u.money(balance)}，请核对后再核销；多收的部分请另记一笔流水`);
    return res.redirect('/debts');
  }
  const amount = input === null ? balance : input;
  if (!amount) { res.flash('error', '金额无效'); return res.redirect('/debts'); }

  try {
    txn.createTransaction(ledgerId, req.session.userId, {
      type: d.direction === 'receivable' ? 'repay_receive' : 'repay_pay',
      amount_cents: amount,
      account_id: req.body.account_id || d.account_id,
      txn_date: req.body.date || todayStr(),
      merchant: d.counterparty,
      note: (d.direction === 'receivable' ? '收回借款 · ' : '偿还借款 · ') + d.counterparty,
      source: 'manual',
      // 手工台账由下面自己核销：带上 related_id，内核的 syncDebts 才会跳过这笔还款，
      // 否则手工台账与自动汇总台账并存时，同一笔还款会被核销两次、应收合计少减一倍
      related_id: d.note !== '系统自动汇总' ? d.id : null,
    });
  } catch (e) {
    // 内核会先校验再写入（日期无效、借贷缺商家等）：把原因说给用户听，不要让页面 500
    res.flash('error', e.message);
    return res.redirect('/debts');
  }
  // 优先核销手工台账
  const newBalance = Math.max(0, Number(d.balance_cents) - amount);
  if (d.note !== '系统自动汇总') {
    run('UPDATE debts SET balance_cents = ?, status = ? WHERE id = ?', newBalance, newBalance <= 0 ? 'closed' : 'open', id);
  } else {
    txn.syncDebts(ledgerId);
  }
  auth.audit(req, 'debt.settle', { entity: 'debt', entityId: id, ledgerId, detail: String(amount) });
  res.flash('success', `已${d.direction === 'receivable' ? '收款' : '还款'} ${u.money(amount)}`);
  res.redirect('/debts');
});

router.post('/debts/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  run('DELETE FROM debts WHERE id = ? AND ledger_id = ? AND note != ?', Number(req.params.id), Number(res.locals.ledger.id), '系统自动汇总');
  res.flash('success', '台账已删除');
  res.redirect('/debts');
});

/* -------------------------------- 储蓄目标 -------------------------------- */

router.get('/goals', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  const goals = all(
    `SELECT g.*, a.name AS account_name FROM goals g LEFT JOIN accounts a ON a.id = g.account_id
     WHERE g.ledger_id = ? ORDER BY CASE g.status WHEN 'active' THEN 0 ELSE 1 END, g.id`,
    ledgerId
  ).map((g) => {
    const target = Number(g.target_cents);
    const saved = Number(g.saved_cents);
    let daysLeft = null;
    if (g.target_date) daysLeft = Math.round((new Date(`${g.target_date}T00:00:00`) - new Date(`${todayStr()}T00:00:00`)) / 86400000);
    return {
      ...g, target, saved,
      pct: target > 0 ? Math.min(100, (saved / target) * 100) : 0,
      remain: Math.max(0, target - saved),
      daysLeft,
      needPerMonth: daysLeft && daysLeft > 0 ? Math.ceil((target - saved) / Math.max(1, daysLeft / 30)) : null,
    };
  });
  res.render('goals', { title: '储蓄目标', activeNav: 'goals', goals, form: fd.txFormData(ledgerId, req.session.userId) });
});

router.post('/goals', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const name = String(req.body.name || '').trim();
  const target = u.positiveCents(req.body.target_amount);
  if (!name || !target) { res.flash('error', '请填写目标名称与目标金额（金额须大于 0）'); return res.redirect('/goals'); }
  // 已存金额允许留空（=0），但填了就得是能解析的非负数字：写法非法不能静默当 0
  const rawSaved = String(req.body.saved_amount ?? '').trim();
  const saved = rawSaved ? u.strictCents(rawSaved) : 0;
  if (saved === null || saved < 0) { res.flash('error', '已存金额格式不对：请填不小于 0 的数字'); return res.redirect('/goals'); }
  run(
    'INSERT INTO goals (ledger_id, name, icon, target_cents, saved_cents, account_id, target_date, status, note, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    ledgerId, name.slice(0, 30), req.body.icon || '🎯', target, saved,
    txn.pickAccount(ledgerId, req.body.account_id), req.body.target_date || null, 'active',
    req.body.note ? String(req.body.note).slice(0, 200) : null, nowStr()
  );
  res.flash('success', `储蓄目标「${name}」已创建`);
  res.redirect('/goals');
});

router.post('/goals/:id/deposit', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const g = get('SELECT * FROM goals WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (!g) { res.flash('error', '目标不存在'); return res.redirect('/goals'); }
  // 存入为正、取出为负：只拦非法值（0、NaN、超出整数范围），负数是合法语义
  const delta = u.safeCents(req.body.amount);
  if (!delta) { res.flash('error', '请填写金额（取出请填负数）'); return res.redirect('/goals'); }
  const current = Number(g.saved_cents);
  // 取出不能超过已存：原来直接 Math.max(0, …) 夹住，超出的部分被静默吞掉，
  // 勾了「生成流水」时还会按全额记一笔支出，进度和流水就对不上了
  if (delta < 0 && -delta > current) {
    res.flash('error', `取出金额不能超过已存金额（当前已存 ${u.money(current)}）`);
    return res.redirect('/goals');
  }
  // 先建流水再建进度：反过来建流水失败时进度已经改了，用户只看到一句报错，两边对不上
  if (req.body.create_txn) {
    try {
      txn.createTransaction(ledgerId, req.session.userId, {
        type: delta > 0 ? 'expense' : 'income',
        amount_cents: Math.abs(delta),
        account_id: req.body.account_id || g.account_id || null,
        txn_date: todayStr(),
        note: `储蓄目标「${g.name}」${delta > 0 ? '存入' : '取出'}`,
        source: 'manual',
      });
    } catch (e) {
      // 内核会先校验再写入（缺账户等）：把原因说给用户听，不要让页面 500
      res.flash('error', e.message);
      return res.redirect('/goals');
    }
  }
  const saved = current + delta;
  const status = saved >= Number(g.target_cents) ? 'done' : 'active';
  run('UPDATE goals SET saved_cents = ?, status = ? WHERE id = ?', saved, status, g.id);
  // 只在「刚达成」时通知：已达成的目标再存一笔不该重复发「目标已达成」
  if (status === 'done' && g.status !== 'done') {
    for (const uid of auth.ledgerWriterIds(ledgerId)) {
      auth.notify(uid, { kind: 'success', ledgerId, title: `🎉 储蓄目标达成：${g.name}`, link: '/goals' });
    }
  }
  res.flash('success', status === 'done' ? '目标已达成 🎉' : '进度已更新');
  res.redirect('/goals');
});

router.post('/goals/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  run('DELETE FROM goals WHERE id = ? AND ledger_id = ?', Number(req.params.id), Number(res.locals.ledger.id));
  res.flash('success', '目标已删除');
  res.redirect('/goals');
});

module.exports = router;
