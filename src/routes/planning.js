'use strict';
/** 预算 / 周期账单 / 借贷台账 / 储蓄目标 */
const express = require('express');
const { all, get, run, tx, nowStr, todayStr, TXN_TYPE_MAP } = require('../db');
const auth = require('../lib/auth');
const txn = require('../lib/txn');
const fd = require('../lib/formdata');
const u = require('../lib/util');
const sch = require('../lib/scheduler');
const planning = require('../lib/planning');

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

router.post('/budgets', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  try {
    const created = planning.createBudget(ledgerId, req.body);
    auth.audit(req, 'budget.create', { entity: 'budget', ledgerId, detail: created.name });
    res.flash('success', `预算「${created.name}」已创建`);
  } catch (e) {
    res.flash('error', e.message);
  }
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
    planning.clampAlertPct(req.body.alert_pct, Number(b.alert_pct)),
    startDate,
    endDate,
    req.body.is_active ? 1 : 0, id
  );
  auth.audit(req, 'budget.update', { entity: 'budget', entityId: id, ledgerId, detail: String(req.body.name || b.name).slice(0, 30) });
  res.flash('success', '预算已更新');
  res.redirect('/budgets');
});

router.post('/budgets/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const b = get('SELECT name FROM budgets WHERE id = ? AND ledger_id = ?', id, ledgerId);
  run('DELETE FROM budgets WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (b) auth.audit(req, 'budget.delete', { entity: 'budget', entityId: id, ledgerId, detail: b.name });
  res.flash('success', '预算已删除');
  res.redirect('/budgets');
});

router.post('/budgets/:id/toggle', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const b = get('SELECT * FROM budgets WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (b) {
    run('UPDATE budgets SET is_active = ? WHERE id = ?', b.is_active ? 0 : 1, b.id);
    auth.audit(req, 'budget.toggle', { entity: 'budget', entityId: b.id, ledgerId, detail: b.is_active ? '停用' : '启用' });
  }
  res.redirect('/budgets');
});

/* -------------------------------- 周期账单 -------------------------------- */

/**
 * 规则到 today 为止积压了哪些计划执行日（只算日期、不写库）。
 * 与 scheduler.duePeriods 同一写法：scheduler.js 没有导出它，这里按同样的推进规则算一遍。
 * @returns {string[]} 每一期的计划执行日，最早的一期在最前
 */
function dueDates(rule, today) {
  const dates = [];
  let d = String(rule.next_run_at || '').slice(0, 10);
  for (let guard = 0; d && d <= today && guard < 500; guard++) {
    dates.push(d);
    d = sch.advanceDate(d, rule);
  }
  return dates;
}

/**
 * 补记一期：按这一期自己的计划日期入账，执行日只推进一个周期（与 scheduler.postRule 同一写法）。
 * scheduler.js 目前没有导出 postRule / insertRuleItems，只能照抄一份；导出后应改成复用，避免两处漂移。
 * @returns {{count:number, next:string}} 入账笔数与新的执行日
 */
function postRulePeriod(rule, items, userId) {
  const date = String(rule.next_run_at).slice(0, 10);
  const next = sch.advanceDate(date, rule);
  const count = tx(() => {
    let n = 0;
    for (const p of items) {
      const type = TXN_TYPE_MAP[p.type] ? p.type : 'expense';
      const amount = Math.abs(Math.round(Number(p.amount_cents) || 0));
      if (!amount || !Number.isFinite(amount)) continue;
      run(
        `INSERT INTO transactions
         (ledger_id, type, amount_cents, currency, rate, amount_base_cents, account_id, to_account_id, category_id,
          user_id, txn_date, note, merchant, status, source, ai_json, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        rule.ledger_id, type, amount, p.currency || txn.baseCurrency(), 1, amount,
        p.account_id || null, p.to_account_id || null, p.category_id || null,
        userId, date, p.note || rule.name, p.merchant || null, 'cleared', 'recurring',
        // 与 scheduler.ruleMarker 同一标记：本页「已入账次数」按规则 id 精确统计
        JSON.stringify({ recurring_rule_id: Number(rule.id) }), nowStr(), nowStr()
      );
      n++;
    }
    run('UPDATE recurring_rules SET last_run_at = ?, next_run_at = ? WHERE id = ?', date, next, rule.id);
    return n;
  });
  return { count, next };
}

/**
 * 积压清单：执行日已过、却还没有记账的规则（口径与 scheduler.runDueRecurring 一致：
 * is_active = 1 + next_run_at <= today + 账本未归档）。不写库、不补扣，只把「后台正在补什么」摆出来。
 * @returns {object[]} 每项带期数、每期金额、后台会不会自动补记、补不了的原因
 */
function buildBacklog(rules, today) {
  return rules
    .filter((r) => Number(r.is_active) === 1 && String(r.next_run_at || '').slice(0, 10) <= today)
    .map((r) => {
      const dates = dueDates(r, today);
      const broken = r.items.find((it) => !it.account_id
        || (it.type === 'transfer' && (!it.to_account_id || Number(it.to_account_id) === Number(it.account_id))));
      const blocked = !r.items.length ? 'no_items' : (broken ? 'broken_item' : null);
      const autoPost = !!Number(r.auto_post);
      return {
        id: Number(r.id),
        name: r.name,
        amount: Number(r.total) || 0,
        dueFrom: dates[0] || String(r.next_run_at || '').slice(0, 10),
        dueTo: dates[dates.length - 1] || String(r.next_run_at || '').slice(0, 10),
        periods: dates.length,
        autoPost,
        blocked,
        canPost: !blocked,
        blockedReason: blocked === 'no_items'
          ? '这条规则没有可记账的明细：后台只会把执行日往后推，不会补记。请删除后重新创建。'
          : blocked === 'broken_item'
            ? (broken.type === 'transfer'
              ? '有转账明细缺转入账户（或两端是同一个账户）：后台不会补记。请删除后重新创建并选好两端账户。'
              : '有明细没选账户：后台不会补记（会生成不改任何账户余额的流水）。请删除后重新创建并选上账户。')
            : '',
        autoNote: blocked ? ''
          : autoPost
            ? '后台会自动补记积压的期数（超出单次上限的会被跳过并提醒）。'
            : '未开启「自动记账」：后台只提醒，不会自动补记。',
      };
    });
}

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
    // 已入账次数按规则 id 精确统计：scheduler.js 入账时在 ai_json 里写了 {"recurring_rule_id": id}。
    // 早先按 note LIKE '%规则名%' 统计，规则名互相包含（「房租」与「房租2」）会串号，软删的流水也会被计入。
    // 老流水没有标记，只能按 note 精确等于规则名兜底（明细自带备注的老流水无法归属，会少算）。
    `SELECT r.*, (SELECT COUNT(*) FROM transactions t WHERE t.ledger_id = r.ledger_id AND t.source = 'recurring'
       AND t.deleted_at IS NULL
       AND ((CASE WHEN json_valid(t.ai_json) THEN json_extract(t.ai_json, '$.recurring_rule_id') END) = r.id
            OR (t.ai_json IS NULL AND t.note = r.name))) AS posted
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
  // 已归档账本不再自动记账（与 scheduler.runDueRecurring 的口径一致）：归档了就不列积压
  const today = todayStr();
  const backlog = Number(ledger.is_archived) ? [] : buildBacklog(rules, today);
  res.render('recurring', {
    title: '周期账单', activeNav: 'recurring', rules, presets, backlog,
    form: fd.txFormData(ledgerId, req.session.userId), today,
  });
});

router.post('/recurring', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  try {
    const created = planning.createRecurring(ledgerId, req.body, req.session.userId);
    auth.audit(req, 'recurring.create', { entity: 'recurring', ledgerId, detail: created.name });
    res.flash('success', `周期账单「${created.name}」已创建，下次执行 ${created.next}`);
  } catch (e) {
    res.flash('error', e.message);
  }
  res.redirect('/recurring');
});

router.post('/recurring/:id/toggle', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const r = get('SELECT * FROM recurring_rules WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (r) {
    run('UPDATE recurring_rules SET is_active = ? WHERE id = ?', r.is_active ? 0 : 1, r.id);
    auth.audit(req, 'recurring.toggle', { entity: 'recurring', entityId: r.id, ledgerId, detail: `${r.name} ${r.is_active ? '停用' : '启用'}` });
  }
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
  // 积压清单的「补记一期」：带上最早那期的计划执行日，按这一期自己的日期入账、只推进一个周期。
  // 只认「当前最早那期」：页面打开后后台可能已经自动补记过（next_run_at 变了），按旧日期补会重复入账并把执行日改回过去
  const rawPeriod = String(req.body.period || '').trim();
  if (rawPeriod) {
    const today = todayStr();
    const due = String(r.next_run_at || '').slice(0, 10);
    if (!Number(r.is_active) || !txn.isValidDate(rawPeriod) || rawPeriod !== due || due > today) {
      res.flash('error', '这条周期账单的积压已经变了（后台可能已经自动补记），请刷新页面后重新操作');
      return res.redirect('/recurring');
    }
    const done = postRulePeriod(r, items, req.session.userId);
    require('../db').recalcBalances(ledgerId);
    auth.audit(req, 'recurring.run', { entity: 'recurring', entityId: r.id, ledgerId, detail: `${r.name} 补记 ${due} 一期 ${done.count} 笔` });
    // 还剩几期要说清楚：不然剩下的积压会在下一次后台轮询里悄悄补上
    const left = dueDates({ ...r, next_run_at: done.next }, today).length;
    res.flash('success', done.count
      ? `已补记 ${due} 这一期 ${done.count} 笔` + (left ? `，还剩 ${left} 期未处理` : '，积压已清空')
      : '明细金额为 0，没有入账');
    return res.redirect('/recurring');
  }
  const done = sch.postRuleNow(r, items, req.session.userId);
  require('../db').recalcBalances(ledgerId);
  auth.audit(req, 'recurring.run', { entity: 'recurring', entityId: r.id, ledgerId, detail: `${r.name} 立即记账 ${done.count} 笔` });
  res.flash('success', done.count ? `已立即记账 ${done.count} 笔，下次执行 ${done.next}` : '明细金额为 0，没有入账');
  res.redirect('/recurring');
});

router.post('/recurring/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const r = get('SELECT name FROM recurring_rules WHERE id = ? AND ledger_id = ?', id, ledgerId);
  run('DELETE FROM recurring_rules WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (r) auth.audit(req, 'recurring.delete', { entity: 'recurring', entityId: id, ledgerId, detail: r.name });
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
  try {
    const r = planning.settleDebt(ledgerId, id, req.body, req.session.userId);
    auth.audit(req, 'debt.settle', { entity: 'debt', entityId: id, ledgerId, detail: String(r.amount) });
    res.flash('success', `已${r.direction === 'receivable' ? '收款' : '还款'} ${u.money(r.amount)}`);
  } catch (e) {
    // 内核会先校验再写入（日期无效、借贷缺商家等）：把原因说给用户听，不要让页面 500
    res.flash('error', e.message);
  }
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
  try {
    const created = planning.createGoal(ledgerId, req.body);
    auth.audit(req, 'goal.create', { entity: 'goal', ledgerId, detail: created.name });
    res.flash('success', `储蓄目标「${created.name}」已创建`);
  } catch (e) {
    res.flash('error', e.message);
  }
  res.redirect('/goals');
});

router.post('/goals/:id/deposit', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  try {
    const r = planning.depositGoal(ledgerId, Number(req.params.id), req.body, req.session.userId);
    auth.audit(req, 'goal.deposit', { entity: 'goal', entityId: Number(req.params.id), ledgerId, detail: `${r.name} 已存 ${r.saved}` });
    // 只在「刚达成」时通知：已达成的目标再存一笔不该重复发「目标已达成」
    if (r.justDone) {
      for (const uid of auth.ledgerWriterIds(ledgerId)) {
        auth.notify(uid, { kind: 'success', ledgerId, title: `🎉 储蓄目标达成：${r.name}`, link: '/goals' });
      }
    }
    res.flash('success', r.status === 'done' ? '目标已达成 🎉' : '进度已更新');
  } catch (e) {
    // 内核会先校验再写入（缺账户等）：把原因说给用户听，不要让页面 500
    res.flash('error', e.message);
  }
  res.redirect('/goals');
});

router.post('/goals/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const g = get('SELECT name FROM goals WHERE id = ? AND ledger_id = ?', id, ledgerId);
  run('DELETE FROM goals WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (g) auth.audit(req, 'goal.delete', { entity: 'goal', entityId: id, ledgerId, detail: g.name });
  res.flash('success', '目标已删除');
  res.redirect('/goals');
});

module.exports = router;
