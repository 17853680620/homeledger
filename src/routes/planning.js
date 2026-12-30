'use strict';
/** 预算 / 周期账单 / 借贷台账 / 储蓄目标 */
const express = require('express');
const { all, get, run, tx, nowStr, todayStr, TXN_TYPE_MAP, recalcBalances } = require('../db');
const auth = require('../lib/auth');
const txn = require('../lib/txn');
const fd = require('../lib/formdata');
const u = require('../lib/util');
const sch = require('../lib/scheduler');
const planning = require('../lib/planning');
const { failFlash, failSystem } = require('../lib/route-fail');
const domainErrors = require('../lib/errors');

/**
 * 预算 / 储蓄目标编辑表单的乐观锁签名。两个表单都是**整表覆盖**：过期页面提交会把别人刚改的字段静默回滚，
 * 而提交的人只看到「已更新」。口径与 accounts.js 的 accountSig 一样：表单带 expect_sig，服务端比对不一致就拒。
 * 目标**不含** saved_cents —— 进度只能走「更新进度」（那里已有 expect_saved），编辑页不提交这个字段，
 * 把它算进签名的话存一笔钱就会让已打开的编辑页失效。
 */
/** 校验失败时把提交上来的值原样回填（存在会话里，跳回列表页时渲染一次就清；口径与账户第 163 批一致） */
function echoBudget(body) {
  const last = (k) => [].concat(body[k] === undefined ? [] : body[k]).pop();
  const str = (k, n = 200) => u.clip(body[k], n) ?? '';
  return {
    name: str('name', 60), amount: str('amount', 32), period: str('period', 16), alert_pct: str('alert_pct', 8),
    scope: str('scope', 16), trigger_type: str('trigger_type', 16),
    category_id: last('category_id'), account_id: last('account_id'), is_active: last('is_active'),
    start_date: str('start_date', 32), end_date: str('end_date', 32),
  };
}

// 只签编辑表单真的会覆盖的字段：currency / trigger_type / rollover 只有新建表单提交，编辑时内核按「没传就保留」处理，
// 签进去只会多一条误拒面（别的入口改过它们时，这个表单保存会被拒，而它本来就不会覆盖它们）。
const budgetSig = (b) => auth.signState('budget', [
  b.id, b.name, b.scope, b.category_id, b.account_id, b.period, b.amount_cents,
  b.alert_pct, b.start_date, b.end_date, b.is_active,
]);
// **不含 saved_cents 与 status**：进度只能走「更新进度」（那里已有 expect_saved），编辑表单不提交这两项，
// 而存入 / 删改关联流水会自动改它们 —— 签进去只会让已打开的编辑页被误拒。
const goalSig = (g) => auth.signState('goal', [
  g.id, g.name, g.icon, g.target_cents, g.account_id, g.target_date, g.note,
]);

/** 校验失败时把提交上来的值原样回填（原来 flash + 重定向，填好的名称 / 金额 / 账户 / 日期 / 备注全丢） */
function echoGoal(body) {
  return {
    icon: u.clip(body.icon, 8), name: u.clip(body.name, 60),
    target_amount_raw: u.clip(body.target_amount, 32) ?? '',
    target_cents: u.parseAmountToCents(body.target_amount || '') || 0,
    saved_amount_raw: u.clip(body.saved_amount, 32) ?? '',
    account_id: body.account_id, target_date: u.clip(body.target_date, 32), note: u.clip(body.note, 200),
  };
}

/**
 * 周期账单编辑表单的乐观锁签名。编辑是整表覆盖：另一个标签页改了名称 / 频率 / 明细时，后保存的会把先保存的
 * 静默改回去。**不含 next_run_at** —— 后台调度器会自动推进执行日，那一道由 updateRecurring 里的 expect_next
 * 专门守（它的报错文案更准）；算进签名的话每次自动记账都会让已打开的编辑页失效。
 */
const recurringSig = (r) => auth.signState('recurring', [
  r.id, r.name, r.frequency, r.interval_n, r.auto_post, r.payload,
]);

/**
 * 校验失败时把提交上来的值原样回填（原来 flash + 重定向：名称、频率、全部明细行全丢，用户要重填一遍）。
 * 明细按 item_* 数组重建；金额保留用户输入的**原文**（哪怕它写错了），交给视图优先显示。
 */
function echoRecurring(body) {
  const arr = (k) => [].concat(body[k] === undefined ? [] : body[k]);
  const types = arr('item_type');
  const amounts = arr('item_amount');
  const cats = arr('item_category_id');
  const accs = arr('item_account_id');
  const toAccs = arr('item_to_account_id');
  const notes = arr('item_note');
  // 条数封顶：内核只按 item_type 计数（最多 100 项），只重复 item_note 就能把这里撑到几万行，
  // 每行渲染时又展开全部分类 / 账户选项 → 响应体几百 MB、单进程直接 OOM
  const n = Math.min(Math.max(types.length, amounts.length, cats.length, accs.length, toAccs.length, notes.length, 1), 100);
  const items = [];
  for (let i = 0; i < n; i += 1) {
    items.push({
      type: types[i] || 'expense',
      amount_raw: u.clip(amounts[i], 32) ?? '',
      amount_cents: u.parseAmountToCents(amounts[i] || '') || 0,
      category_id: cats[i] || null,
      account_id: accs[i] || null,
      to_account_id: toAccs[i] || null,
      note: u.clip(notes[i], 200) || '',
    });
  }
  return {
    name: u.clip(body.name, 60) || '',
    frequency: String(body.frequency || 'monthly'),
    interval_n: Number(body.interval_n) || 1,
    next_run_at: u.clip(body.next_run_at, 32) || '',
    // 必须带回提交上来的那份：视图的隐藏域渲染它，不能渲染（用户可改的）next_run_at ——
    // 用户改了日期又撞上别的校验错误时，回填后的 expect_next 会变成新日期，守卫必然误判成「执行日已经变了」
    expect_next: u.clip(body.expect_next, 32) || '',
    auto_post: body.auto_post ? 1 : 0,
    items,
  };
}

const router = express.Router();

/**
 * 借贷台账里「系统自动汇总」这行备注是保留值：syncDebts 按它认自动行（没被流水支撑的一律删掉），
 * settleDebt 也按它分流。手工台账不能写这个值，否则会被当成自动行在下一笔流水写入时被删。
 * 与 lib/txn.js 的 syncDebts、lib/planning.js 的 settleDebt 用的是同一个字面量。
 */
const AUTO_DEBT_NOTE = '系统自动汇总';

/* ---------------------------------- 预算 ---------------------------------- */

router.get('/budgets', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  // 校验失败留下的草稿：渲染一次就清（只给「刚失败的那一次提交」用）
  // 草稿带账本戳：切了账本之后不能把 A 的草稿渲染进 B 的表单（更不能被提交进 B）
  const rawDraft = req.session?.budgetDraft || null;
  const rawEditDraft = req.session?.budgetEditDraft || null;
  const draft = rawDraft && Number(rawDraft.ledgerId) === ledgerId ? rawDraft : null;
  const editDraft = rawEditDraft && Number(rawEditDraft.ledgerId) === ledgerId ? rawEditDraft : null;
  if (req.session) { delete req.session.budgetDraft; delete req.session.budgetEditDraft; }
  const budgets = all(
    `SELECT b.*, c.name AS category_name, c.icon AS category_icon, a.name AS account_name
     FROM budgets b LEFT JOIN categories c ON c.id = b.category_id LEFT JOIN accounts a ON a.id = b.account_id
     WHERE b.ledger_id = ? ORDER BY b.is_active DESC, b.id`,
    ledgerId
  ).map((b) => {
    const range = sch.budgetPeriodRange(b, new Date());
    const used = sch.budgetUsedInRange(b, range.start, range.end);
    const amount = Number(b.amount_cents);
    const days = remainingDays(b, range);
    return {
      ...b, used, rangeLabel: range.label, rangeStart: range.start, rangeEnd: range.end, sig: budgetSig(b),
      ratio: amount > 0 ? (used / amount) * 100 : 0,
      remain: amount - used,
      // 区间已结束时为 null（视图显示「本周期已结束」而不是一个荒谬的「每天可用」）
      daysLeft: days,
      notStarted: todayStr() < range.start,
      dailyAllowance: days > 0 ? Math.max(0, Math.round((amount - used) / days)) : null,
      scopeLabel: b.scope === 'overall' ? '总预算' : b.scope === 'category' ? `分类 · ${b.category_name || '未指定'}` : `账户 · ${b.account_name || '未指定'}`,
      periodLabel: { monthly: '每月', yearly: '每年', weekly: '每周', custom: '自定义' }[b.period] || '每月',
    };
  });
  const month = todayStr().slice(0, 7);
  const overall = txn.summary(ledgerId, `${month}-01`, `${month}-31`);
  // 只加「每月」的总预算：把年/周/自定义周期的额度混加在一起，再和「本月总支出」并排显示没有意义
  // 收入型预算（每月收入目标）不能加进来：这张卡与「本月总支出」并排，混进去额度会凭空多出几万
  const totalBudget = budgets
    .filter((b) => b.is_active && b.scope === 'overall' && b.period === 'monthly' && b.trigger_type !== 'income')
    .reduce((s, b) => s + Number(b.amount_cents), 0);
  res.render('budgets', {
    title: '预算管理', activeNav: 'budgets', budgets, form: fd.txFormData(ledgerId),
    overall, totalBudget, month, draft, editDraft,
  });
});

function remainingDays(b, range) {
  const today = todayStr();
  // 区间已结束：返回 0，调用方据此不显示「剩余每天可用」（原来返回 1，把全部剩余额度显示成「每天可用」，
  // 用户照着这个数安排消费会严重误判）
  if (today > range.end) return 0;
  // 区间还没开始：按整个区间长度算（原来固定返回 30，一年期的自定义预算会被按 30 天摊）
  const from = today < range.start ? range.start : today;
  const d1 = new Date(`${from}T00:00:00`);
  // 区间终点可能是「这个月 31 号」的占位写法（SQL 用字符串比较没问题，但 2 月 / 30 天月份不存在 31 号）：
  // 直接喂给 new Date 会按日历进位（2026-02-31 → 03-03），剩余天数被多算、「剩余每天可用」被系统性算少。夹到当月最后一天。
  const endStr = txn.isValidDate(range.end) ? range.end : u.monthEnd(String(range.end).slice(0, 7));
  const d2 = new Date(`${endStr}T00:00:00`);
  return Math.max(1, Math.round((d2 - d1) / 86400000) + 1);
}

router.post('/budgets', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  try {
    const created = planning.createBudget(ledgerId, req.body);
    auth.audit(req, 'budget.create', { entity: 'budget', ledgerId, detail: created.name });
    res.flash('success', `预算「${created.name}」已创建`);
  } catch (e) {
    if (req.session) req.session.budgetDraft = { ...echoBudget(req.body), ledgerId };
    failFlash(req, res, '创建预算', e);
  }
  res.redirect('/budgets');
});

router.post('/budgets/:id', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  // 整表覆盖：两个标签页同时编辑同一条预算时，后保存的会把先保存的字段静默改回去
  if (req.body.expect_sig !== undefined) {
    const before = get('SELECT * FROM budgets WHERE id = ? AND ledger_id = ?', id, ledgerId);
    if (before && String(req.body.expect_sig) !== budgetSig(before)) {
      res.flash('error', '这条预算在别处被改过（另一个标签页，或刚保存过一次）：请刷新页面后重新修改');
      return res.redirect('/budgets');
    }
  }
  try {
    // 表单的「状态」下拉选「停用」时不提交值：显式补成 0/1，lib 里 undefined 是「保持原值」
    const updated = planning.updateBudget(ledgerId, id, { ...req.body, is_active: req.body.is_active ? 1 : 0 });
    auth.audit(req, 'budget.update', { entity: 'budget', entityId: id, ledgerId, detail: updated.name });
    res.flash('success', '预算已更新');
  } catch (e) {
    // 签名冲突那条分支在上面自己跳走（那里**不能**留草稿：那道守卫的意思就是「刷新后重新填」）；
    // 这里是校验失败，留草稿并沿用提交上来的签名
    // 草稿要连名字一起存：视图的「（当前值）」选项拿草稿里的 id 当值，文字却用库里那一行的名字 ——
    // 草稿带着已归档分类 / 一级分类 / 已停用账户的 id 时，两边会配成「提交的 id + 另一行的名字」，
    // 用户以为选的是自己那个分类，保存后预算挂到了另一个分类上（与储蓄目标页同一套做法）
    const lastOf = (k) => [].concat(req.body[k] === undefined ? [] : req.body[k]).pop();
    const dCatId = Number(lastOf('category_id') || 0);
    const dAccId = Number(lastOf('account_id') || 0);
    if (req.session) {
      req.session.budgetEditDraft = { id, ledgerId, ...echoBudget(req.body), sig: String(req.body.expect_sig || ''),
        category_name: dCatId ? (get('SELECT name FROM categories WHERE id = ? AND (ledger_id IS NULL OR ledger_id = ?)', dCatId, ledgerId) || {}).name : null,
        account_name: dAccId ? (get('SELECT name FROM accounts WHERE id = ? AND ledger_id = ?', dAccId, ledgerId) || {}).name : null };
    }
    failFlash(req, res, '更新预算', e);
  }
  res.redirect('/budgets');
});

router.post('/budgets/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const deleted = planning.deleteBudget(ledgerId, id);
  if (deleted) auth.audit(req, 'budget.delete', { entity: 'budget', entityId: id, ledgerId, detail: deleted.name });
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
 * 入账本身复用 scheduler.insertRuleItems —— 原来这里照抄了一份，改一处漏一处就会让两条路径
 * 写出不同形状的流水，而「已入账次数」是按 ai_json 里的规则 id 精确统计的，漂移会直接让计数对不上。
 * @returns {{count:number, next:string}} 入账笔数与新的执行日
 */
function postRulePeriod(rule, items, userId) {
  const date = String(rule.next_run_at).slice(0, 10);
  const next = sch.advanceDate(date, rule);
  const count = tx(() => {
    const n = sch.insertRuleItems(rule, items, userId, date);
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
      const broken = txn.findBrokenRuleItem(r.items);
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

/**
 * 规则「已入账 N 笔」的口径，页面展示与防重放校验共用这一处。
 * scheduler.js 入账时在 ai_json 里写了 {"recurring_rule_id": id}。
 * 早先按 note LIKE '%规则名%' 统计，规则名互相包含（「房租」与「房租2」）会串号，软删的流水也会被计入。
 * 老流水没有标记，只能按 note 精确等于规则名兜底（明细自带备注的老流水无法归属，会少算）。
 *
 * 按规则 id 与「老流水按 note」各聚合一次，再在 JS 里拼回每条规则：原来用相关子查询，
 * 每条规则都把本账本全部 source='recurring' 的行扫一遍 —— 20 条规则 × 2 万条流水实测约 377ms，
 * 50 条规则 × 5 万条按线性外推约 2.4 秒。
 */
function postedCounts(ledgerId) {
  const byRule = new Map();
  const byNote = new Map();
  for (const row of all(
    `SELECT CASE WHEN json_valid(t.ai_json) THEN json_extract(t.ai_json, '$.recurring_rule_id') END AS rid, COUNT(*) AS c
       FROM transactions t
      WHERE t.ledger_id = ? AND t.source = 'recurring' AND t.deleted_at IS NULL
      GROUP BY rid`, ledgerId,
  )) if (row.rid !== null && row.rid !== undefined) byRule.set(Number(row.rid), Number(row.c));
  for (const row of all(
    `SELECT t.note AS name, COUNT(*) AS c FROM transactions t
      WHERE t.ledger_id = ? AND t.source = 'recurring' AND t.deleted_at IS NULL AND t.ai_json IS NULL
      GROUP BY t.note`, ledgerId,
  )) if (row.name !== null && row.name !== undefined) byNote.set(String(row.name), Number(row.c));
  return { byRule, byNote };
}

function postedOf(counts, rule) {
  return (counts.byRule.get(Number(rule.id)) || 0) + (counts.byNote.get(String(rule.name)) || 0);
}

/**
 * 「立即记一笔」的一次性签名：覆盖规则 id、执行日、上次执行时间与已入账笔数。
 * 执行过一次后这几项至少变一个 → 同一份签名第二次提交（双击 / 反代重试 / 别的标签页的旧页面）对不上，被拦下。
 * 不带签名的请求（脚本、老页面）照常放行，不影响兼容性。
 */
function runSignature(rule) {
  return auth.signState('recurring.run', [
    rule.id, String(rule.next_run_at || '').slice(0, 10), rule.last_run_at || '', Number(rule.posted || 0),
  ]);
}

/**
 * 给「下拉里没有的」账户 / 分类补名称：明细引用的可能是已归档的账户 / 分类，或一级分类
 * （表单只列二级分类）。视图据此渲染「（当前值）」选项 —— 没有它浏览器会回落到第一项（空值），
 * 保存时账户被拒（只说「每一项明细都要选账户」，看不出原本是哪个）、**分类被静默清空**。
 * 补上之后：已归档的会拿到「X 已停用 / 已归档」这种说得清的报错，一级分类则原样保留。
 */
function withCurrentLabels(ledgerId, items, optionCatIds, activeAccIds) {
  return (items || []).map((it) => {
    const out = { ...it };
    const cid = Number(it.category_id || 0);
    if (cid && !optionCatIds.has(cid)) {
      const c = get(
        `SELECT c.name, c.is_archived, p.name AS parent_name FROM categories c
         LEFT JOIN categories p ON p.id = c.parent_id WHERE c.id = ? AND (c.ledger_id IS NULL OR c.ledger_id = ?)`,
        cid, ledgerId
      );
      out.category_label = c
        ? `${c.parent_name ? `${c.parent_name}/` : ''}${c.name}${c.is_archived ? '（已归档）' : ''}`
        : null;
    }
    const accLabel = (id) => {
      const aid = Number(id || 0);
      if (!aid || activeAccIds.has(aid)) return null;
      const a = get('SELECT name, is_archived FROM accounts WHERE id = ? AND ledger_id = ?', aid, ledgerId);
      return a ? `${a.name}${a.is_archived ? '（已停用）' : ''}` : null;
    };
    const accountLabel = accLabel(it.account_id);
    if (accountLabel) out.account_label = accountLabel;
    const toAccountLabel = accLabel(it.to_account_id);
    if (toAccountLabel) out.to_account_label = toAccountLabel;
    return out;
  });
}

/** 列表 + 新建/编辑共用的表单；edit 非空时是编辑模式（预填这条规则） */
function renderRecurringPage(req, res, edit = null, error = '', draft = null, errorFields = '') {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  // 分类与账户在循环外各取一次：逐条规则重查一遍 flatCategories 会把约 250 条系统分类物化 N 次
  const cats = fd.flatCategories(ledgerId);
  const accs = fd.accounts(ledgerId);
  const counts = postedCounts(ledgerId);
  // 视图真正提供的选项：二级分类 + 在用账户。落在这两个集合之外的 id 都要补「（当前值）」
  const optionCatIds = new Set(cats.filter((c) => c.parent_id).map((c) => Number(c.id)));
  const activeAccIds = new Set(accs.map((a) => Number(a.id)));
  const withLabels = (o) => (o && Array.isArray(o.items)
    ? { ...o, items: withCurrentLabels(ledgerId, o.items, optionCatIds, activeAccIds) }
    : o);
  const rules = all(
    `SELECT r.* FROM recurring_rules r WHERE r.ledger_id = ? ORDER BY r.is_active DESC, r.next_run_at`,
    ledgerId
  ).map((r) => {
    let payload;
    try { payload = JSON.parse(r.payload); } catch { payload = null; }
    const items = sch.ruleItems(payload);
    const total = items.reduce((s, i) => s + Number(i.amount_cents || 0), 0);
    return {
      ...r, items, total,
      posted: postedOf(counts, r),
      runSig: runSignature({ ...r, posted: postedOf(counts, r) }),
      freqLabel: { daily: '每天', weekly: '每周', monthly: '每月', yearly: '每年' }[r.frequency] || '每月',
      itemLabels: items.map((i) => ({
        ...i,
        category_path: cats.find((c) => Number(c.id) === Number(i.category_id))?.path || '未分类',
        account_name: accs.find((a) => Number(a.id) === Number(i.account_id))?.name || '—',
        to_account_name: i.to_account_id ? (accs.find((a) => Number(a.id) === Number(i.to_account_id))?.name || '—') : '',
        type_label: TXN_TYPE_MAP[i.type]?.label || i.type,
      })),
    };
  });
  const presets = RECURRING_PRESETS.map((p) => ({
    ...p,
    category_id: cats.find((c) => c.path === p.category)?.id || '',
  }));
  // 已归档账本不再自动记账（与 scheduler.runDueRecurring 的口径一致）：归档了就不列积压
  const today = todayStr();
  const backlog = Number(ledger.is_archived) ? [] : buildBacklog(rules, today);
  res.render('recurring', {
    title: edit ? '编辑周期账单' : '周期账单', activeNav: 'recurring', rules, presets, backlog,
    form: fd.txFormData(ledgerId), today, edit: withLabels(edit), error, draft: withLabels(draft), errorFields,
  });
}

router.get('/recurring', auth.requireLogin, (req, res) => renderRecurringPage(req, res, null));

/** 编辑：与新建共用同一个表单（预填值），提交到 POST /recurring/:id */
router.get('/recurring/:id/edit', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const row = get('SELECT * FROM recurring_rules WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (!row) { res.flash('error', '周期账单不存在'); return res.redirect('/recurring'); }
  let payload;
  try { payload = JSON.parse(row.payload); } catch { payload = null; }
  renderRecurringPage(req, res, { ...row, items: sch.ruleItems(payload), sig: recurringSig(row) });
});

// 编辑保存：以前只能「删除后重新创建」，会丢掉「已入账 N 笔」的归属（按规则 id 统计）和执行日连续性
// 校验失败是 400 原地重渲染，地址栏会停在 POST 路径上；手输 / 收藏 / 分享这个地址会 404
router.get('/recurring/:id', auth.requireLogin, (req, res) => res.redirect(`/recurring/${req.params.id}/edit`));

router.post('/recurring/:id', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const before = get('SELECT * FROM recurring_rules WHERE id = ? AND ledger_id = ?', id, ledgerId);
  // 整表覆盖：另一个标签页改了名称 / 频率 / 明细时，后保存的会把先保存的静默改回去
  if (before && req.body.expect_sig !== undefined && String(req.body.expect_sig) !== recurringSig(before)) {
    res.flash('error', '这条周期账单在别处被改过（另一个标签页，或刚保存过一次）：请刷新页面后重新修改');
    return res.redirect('/recurring');
  }
  // 页面打开后调度器可能已经自动记过一期并推进了执行日：表单里的执行日是旧的，原样写回去会把已经记过的那一期
  // **再记一遍**（与订阅的 expect_next 同一道防线）。这道守卫必须放在路由里、失败就跳回编辑页 ——
  // 落进下面「校验失败原样回填」的分支就麻烦了：回填出来的 expect_next 是提交上来的旧值，
  // 用户改对别的字段后再保存必然再被拒（表单怎么改都存不进去，只能手动刷新）。
  // 内核 updateRecurring 里那道守卫留着，给开放 API / MCP 走同一道防线。
  const expectNext = String(req.body.expect_next || '').trim().slice(0, 10);
  if (before && expectNext && expectNext !== String(before.next_run_at || '').slice(0, 10)) {
    res.flash('error', '这条周期账单的执行日已经变了（后台刚自动记过一期），请刷新页面后再保存');
    return res.redirect(`/recurring/${id}/edit`);
  }
  try {
    const updated = planning.updateRecurring(ledgerId, id, req.body, req.session.userId);
    auth.audit(req, 'recurring.update', { entity: 'recurring', entityId: id, ledgerId, detail: updated.name });
    res.flash('success', `周期账单「${updated.name}」已更新，下次执行 ${updated.next}`);
    return res.redirect('/recurring');
  } catch (e) {
    // 校验失败原样回填（不 flash + 重定向）：签名保留**提交上来的**那份，改完再点保存不会被误判成「别处改过」
    if (failSystem(req, res, '更新周期账单', e)) return;
    res.status(400);
    return renderRecurringPage(req, res,
      { ...echoRecurring(req.body), id, sig: String(req.body.expect_sig || '') || undefined },
      u.userMessage(e, '更新周期账单失败，请稍后重试'), null, domainErrors.fieldOf(e));
  }
});

router.post('/recurring', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  // 网页端必须显式填「下次执行日」：内核对空值默认今天，而表单原来也预填今天 ——
  // 点一下「房租」快选、填个金额就创建，30 分钟内就被自动记一笔（订阅页已经为同一个坑改过）。
  // 开放 API 仍允许省略：那边 auto_post 被强制关掉，省略时只是今天起提醒，不会立刻入账。
  if (!String(req.body.next_run_at || '').trim()) {
    res.status(400);
    return renderRecurringPage(req, res, null, '请填写「下次执行日」：那是第一次自动记账的日期', echoRecurring(req.body), 'next_run_at');
  }
  try {
    const created = planning.createRecurring(ledgerId, req.body, req.session.userId);
    auth.audit(req, 'recurring.create', { entity: 'recurring', ledgerId, detail: created.name });
    res.flash('success', `周期账单「${created.name}」已创建，下次执行 ${created.next}`);
    return res.redirect('/recurring');
  } catch (e) {
    // 同上：新建失败也把填好的名称 / 频率 / 明细行原样留在表单里
    if (failSystem(req, res, '创建周期账单', e)) return;
    res.status(400);
    return renderRecurringPage(req, res, null, u.userMessage(e, '创建周期账单失败，请稍后重试'), echoRecurring(req.body), domainErrors.fieldOf(e));
  }
});

router.post('/recurring/:id/toggle', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const r = get('SELECT * FROM recurring_rules WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (r) {
    // 按表单表达的意图执行（幂等），不再「读后翻转」：双击 / 两个标签页都点「暂停」时，第二个请求原来会把规则
    // **恢复**成启用（自动记账重新生效），而用户以为停用了。没传 to 的调用（脚本 / 测试）保持翻转语义。
    const next = req.body.to === undefined ? (r.is_active ? 0 : 1) : (String(req.body.to) === '0' ? 0 : 1);
    run('UPDATE recurring_rules SET is_active = ? WHERE id = ?', next, r.id);
    // 恢复时把已过期的执行日顺延到未来：暂停期间执行日冻结在暂停那一刻，恢复后调度器会把 90 天内、
    // 单轮最多 12 期一次性补进账户（周付约 3 个月的扣款），而暂停期间根本没发生这些消费。
    // 与订阅恢复（routes/subscriptions.js 的 toggle）同一口径：顺延、不补记。
    // 只在「从停用变成启用」时做：对已经启用的规则再点一次 to=1 不能改它的执行日。
    if (next === 1 && !r.is_active) {
      const today = todayStr();
      let d = String(r.next_run_at || '').slice(0, 10);
      if (d && d < today) {
        for (let guard = 0; d < today && guard < 5000; guard++) d = sch.advanceDate(d, r);
        run('UPDATE recurring_rules SET next_run_at = ? WHERE id = ?', d, r.id);
        res.flash('success', `「${r.name}」已恢复；暂停期间到期的期数不会补记，下次执行日顺延到 ${d}`);
      }
    }
    auth.audit(req, 'recurring.toggle', { entity: 'recurring', entityId: r.id, ledgerId, detail: `${r.name} ${next ? '启用' : '停用'}` });
  }
  res.redirect('/recurring');
});

router.post('/recurring/:id/run', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const r = get('SELECT * FROM recurring_rules WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (!r) { res.flash('error', '规则不存在'); return res.redirect('/recurring'); }
  let payload;
  try { payload = JSON.parse(r.payload); } catch { payload = null; }
  const items = sch.ruleItems(payload);
  if (!items.length) { res.flash('error', '这条规则没有可记账的明细，请删除后重新创建'); return res.redirect('/recurring'); }
  // 老规则可能是在「账户可留空」时建的：没账户的明细不能入账（会生成无账户流水，余额一分不动）；
  // 转账明细缺转入账户或两端相同同样不能入账
  const broken = txn.findBrokenRuleItem(items);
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
    // 入账与余额重算放同一个事务：分开的话重算失败会留下「流水已入库、执行日已推进、余额停在旧值」，
    // 而重试会被上面的 rawPeriod !== due 挡住，用户只能等下一轮调度或手工改库。
    // postRulePeriod / recalcBalances 内部各自有 tx()，嵌套时是 SAVEPOINT（db.js 的 tx 支持嵌套）。
    const done = tx(() => {
      const d = postRulePeriod(r, items, req.session.userId);
      recalcBalances(ledgerId);
      return d;
    });
    auth.audit(req, 'recurring.run', { entity: 'recurring', entityId: r.id, ledgerId, detail: `${r.name} 补记 ${due} 一期 ${done.count} 笔` });
    // 还剩几期要说清楚：不然剩下的积压会在下一次后台轮询里悄悄补上
    const left = dueDates({ ...r, next_run_at: done.next }, today).length;
    res.flash('success', done.count
      ? `已补记 ${due} 这一期 ${done.count} 笔` + (left ? `，还剩 ${left} 期未处理` : '，积压已清空')
      : '明细金额为 0，没有入账');
    return res.redirect('/recurring');
  }
  // 规则已经积压（执行日早于今天）：不能「记一笔今天 + 执行日顺延到今天之后」——
  // 那会把中间积压的几期静默丢掉（用户只看到「已立即记账 1 笔」，实际少记了 4 期）。
  // 积压时按最早一期补记（与「补记一期」同一口径），一次一期、不丢账。
  const todayNow = todayStr();
  const dueNow = String(r.next_run_at || '').slice(0, 10);
  const backlogged = !!dueNow && dueNow < todayNow;
  // 防重放：表单带着渲染时算好的一次性签名（覆盖执行日 / 上次执行时间 / 已入账笔数）。
  // 执行过一次后签名必然对不上 → 双击、反代重试、别的标签页的旧页面都会被拦下。
  // （早先试过比对执行日，挡不住：未到期的规则顺延后执行日不变。）
  // 没带签名的请求（脚本 / 老页面）照常放行。
  const runSig = String(req.body.run_sig || '').trim();
  if (runSig) {
    const posted = postedOf(postedCounts(ledgerId), r);
    if (!auth.sameToken(runSig, runSignature({ ...r, posted }))) {
      res.flash('error', '这条周期账单刚刚已经执行过（可能是重复提交），请刷新页面后再操作');
      return res.redirect('/recurring');
    }
  }
  // 立即记账与余额重算同生共死；入账失败要给出提示而不是 500。
  // 重复提交被乐观守卫拦下时同样给出提示而不是 500
  let done;
  try {
    done = tx(() => {
      const d = backlogged ? postRulePeriod(r, items, req.session.userId) : sch.postRuleNow(r, items, req.session.userId);
      recalcBalances(ledgerId);
      return d;
    });
  } catch (e) {
    failFlash(req, res, '周期账单立即记账', e, '立即记账失败，请刷新页面后重试');
    return res.redirect('/recurring');
  }
  auth.audit(req, 'recurring.run', {
    entity: 'recurring', entityId: r.id, ledgerId,
    detail: backlogged ? `${r.name} 积压补记 ${dueNow} 一期 ${done.count} 笔` : `${r.name} 立即记账 ${done.count} 笔`,
  });
  if (backlogged) {
    const left = dueDates({ ...r, next_run_at: done.next }, todayNow).length;
    res.flash('success', done.count
      ? `这条规则有积压：已按最早一期（计划日期 ${dueNow}）补记 ${done.count} 笔` + (left ? `，还剩 ${left} 期未处理` : '，积压已清空')
      : '明细金额为 0，没有入账');
  } else {
    res.flash('success', done.count ? `已立即记账 ${done.count} 笔，下次执行 ${done.next}` : '明细金额为 0，没有入账');
  }
  res.redirect('/recurring');
});

router.post('/recurring/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const deleted = planning.deleteRecurring(ledgerId, id);
  if (deleted) auth.audit(req, 'recurring.delete', { entity: 'recurring', entityId: id, ledgerId, detail: deleted.name });
  res.flash('success', '周期账单已删除');
  res.redirect('/recurring');
});

/* -------------------------------- 借贷台账 -------------------------------- */

router.get('/debts', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  // 按对方分组：同一个人既有应收又有应付（或手工 + 自动各一条）原来散在列表里各占一行，
  // 页面给不出「这个人一共欠我多少」。组内仍按到期日排；组头给条数与两个方向的合计
  const debts = all(
    `SELECT d.*, a.name AS account_name FROM debts d LEFT JOIN accounts a ON a.id = d.account_id
     WHERE d.ledger_id = ? ORDER BY d.status DESC, d.counterparty, COALESCE(d.due_date, '9999'), d.id LIMIT 300`,
    ledgerId
  );
  const debtGroups = [];
  for (const d of debts) {
    const last = debtGroups[debtGroups.length - 1];
    if (last && last.status === d.status && last.counterparty === d.counterparty) last.rows.push(d);
    else debtGroups.push({ status: d.status, counterparty: d.counterparty, rows: [d] });
  }
  for (const g of debtGroups) {
    const recv = g.rows.filter((r) => r.direction === 'receivable');
    const pay = g.rows.filter((r) => r.direction === 'payable');
    g.receivableCount = recv.length;
    g.payableCount = pay.length;
    // 已结清的行余额是 0：组头只在未结清时给金额，否则满屏「¥0.00」
    g.receivableCents = recv.reduce((s, r) => s + Number(r.balance_cents || 0), 0);
    g.payableCents = pay.reduce((s, r) => s + Number(r.balance_cents || 0), 0);
  }
  const open = debts.filter((d) => d.status === 'open');
  // 合计单独聚合（不带 LIMIT）：原来在截断后的 300 条里求和，未结清台账超过 300 条时合计会少算
  const totals = get(
    `SELECT
       COALESCE(SUM(CASE WHEN direction = 'receivable' THEN balance_cents ELSE 0 END), 0) AS receivable,
       COALESCE(SUM(CASE WHEN direction = 'payable' THEN balance_cents ELSE 0 END), 0) AS payable,
       COUNT(*) AS open_count
     FROM debts WHERE ledger_id = ? AND status = 'open'`,
    ledgerId
  );
  const receivable = Number(totals?.receivable || 0);
  const payable = Number(totals?.payable || 0);
  const openCount = Number(totals?.open_count || 0);
  // 首页与报表的「含应收 / 应付」只算有流水支撑的部分（debtNetAt），手工台账不计入 ——
  // 同一件事在三个页面是三个数，汇总卡上直接把两个口径都写出来
  const netSide = txn.debtNetAt(ledgerId);
  res.render('debts', {
    title: '借贷台账', activeNav: 'debts', debts, debtGroups, receivable, payable,
    netReceivable: Number(netSide?.receivable || 0), netPayable: Number(netSide?.payable || 0),
    // 列表截到 300 条时把未结清的总数给页面：合计是全量，列表只是前 300 条，要说清楚
    openCount, openListed: open.length,
    form: fd.txFormData(ledgerId),
  });
});

router.post('/debts', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const counterparty = String(req.body.counterparty || '').trim();
  const amount = u.positiveCents(req.body.amount);
  const direction = req.body.direction === 'receivable' ? 'receivable' : 'payable';
  if (!counterparty || !amount) { res.flash('error', '请填写对方名称与金额（金额须大于 0）', 'counterparty,amount'); return res.redirect('/debts'); }
  const accountId = txn.pickAccount(ledgerId, req.body.account_id);

  if (req.body.create_txn) {
    // 勾了「同时生成账户流水」时只记流水、不写台账表，到期日没有地方存：原来静默丢掉，
    // 用户填了到期日却永远等不到提醒。宁可拒掉并说清怎么做（网页端还会把到期日输入框置灰）
    if (String(req.body.due_date || '').trim()) {
      res.flash('error', '勾选「同时生成账户流水」时不能登记到期日：请取消勾选（只登记台账）后再填到期日，或先清空到期日', 'due_date');
      return res.redirect('/debts');
    }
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
      failFlash(req, res, '新增借贷', e);
      return res.redirect('/debts');
    }
    res.flash('success', '已记一笔并同步到借贷台账');
    return res.redirect('/debts');
  }
  // 到期日与币种原来原样入库：非法日期让借贷到期提醒永久静默（checkDebts 的日期比较永远不成立），
  // 非法币种会原样拼进金额前缀。与内核同一口径：日期过 isValidDate，币种只认 3–5 位字母。
  const dueDate = req.body.due_date ? String(req.body.due_date).trim() : null;
  if (dueDate && !txn.isValidDate(dueDate)) {
    res.flash('error', '到期日不是有效日期，请按「年-月-日」的格式填写', 'due_date');
    return res.redirect('/debts');
  }
  const debtCurrency = String(req.body.currency || txn.baseCurrency()).trim().toUpperCase();
  if (!/^[A-Z]{3,5}$/.test(debtCurrency)) {
    res.flash('error', '币种只能是 3–5 位字母的代码', 'currency');
    return res.redirect('/debts');
  }
  // 手工台账只按本位币记：核销时生成的是本位币流水（没有汇率可折算），页面合计也按本位币。
  // 收了外币却按本位币入账，账面与实际差的不是一星半点 —— 直接拒绝，别静默记错。
  if (debtCurrency !== txn.baseCurrency()) {
    res.flash('error', `手工台账只支持本位币（${txn.baseCurrency()}）：外币台账核销时没法折算，请按本位币金额记`);
    return res.redirect('/debts');
  }
  // 「系统自动汇总」是 syncDebts 认自动行的保留备注：手工台账写了它会被当成自动行，
  // 没有流水支撑时在下一笔流水写入时被 syncDebts 直接删掉（用户没点删除、台账凭空消失）。
  const manualNote = req.body.note ? String(req.body.note).slice(0, 200) : null;
  if (manualNote === AUTO_DEBT_NOTE) {
    res.flash('error', `「${AUTO_DEBT_NOTE}」是系统保留的备注，请换一个写法`);
    return res.redirect('/debts');
  }
  run(
    `INSERT INTO debts (ledger_id, direction, counterparty, principal_cents, balance_cents, currency, account_id, due_date, status, note, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ledgerId, direction, counterparty.slice(0, 40), amount, amount, debtCurrency,
    accountId, dueDate, 'open',
    manualNote, nowStr()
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
    res.flash('success', `已${r.direction === 'receivable' ? '收款' : '还款'} ${u.money(r.amount, txn.baseCurrency())}`);
  } catch (e) {
    // 内核会先校验再写入（日期无效、借贷缺商家等）：把原因说给用户听，不要让页面 500
    failFlash(req, res, '核销借贷', e);
  }
  res.redirect('/debts');
});

router.post('/debts/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  // 有核销流水指着这条台账时不能删：删掉后那些流水的 related_id 永久悬空，既不进自动台账也不进净资产
  // （之后对同一个人再记一笔借出，台账会显示「还欠我」，而钱早已到账）。与账户 / 分类删除守卫同一写法。
  // ⚠️ 回收站里的核销流水也要算：原来只数未删除的，于是用户照着下面这句提示把流水删进回收站后，台账就能删掉，
  // 之后从回收站恢复那笔流水就成了「钱进了账户、哪本账都不认」的孤儿（恢复路径对 related_id 非空的还款跳过本金校验）。
  const refRow = get(
    "SELECT COUNT(*) AS c, SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS trashed"
    + " FROM transactions WHERE ledger_id = ? AND related_id = ? AND type IN ('repay_receive','repay_pay')",
    Number(res.locals.ledger.id), Number(req.params.id)
  ) || {};
  const refs = Number(refRow.c || 0);
  const trashed = Number(refRow.trashed || 0);
  if (refs > 0) {
    res.flash('error', `这条台账还有 ${refs} 笔核销流水，不能删除（删掉后这些流水既不进自动台账也不进净资产）。`
      + (trashed
        ? `其中 ${trashed} 笔在回收站里：请先到回收站把它们彻底删除，再删台账。`
        : '请先到账单明细把它们删掉或改掉类型。'));
    return res.redirect('/debts');
  }
  // note 为 NULL 的台账（手工建、没填备注）也要能删：SQL 里 `note != 'x'` 遇到 NULL 的结果是 NULL 而不是 true，
  // 原来的条件把这些行一并挡掉了 —— 表现是点「删除」没反应，却提示「已删除」。
  const removed = run(
    'DELETE FROM debts WHERE id = ? AND ledger_id = ? AND (note IS NULL OR note != ?)',
    Number(req.params.id), Number(res.locals.ledger.id), AUTO_DEBT_NOTE
  );
  // 影响 0 行也报成功会让用户以为删掉了：系统自动汇总的行由流水核销维护、不能单独删，跨账本或不存在的 id 同理
  if (removed.changes) res.flash('success', '台账已删除');
  else res.flash('error', '这条台账没有删掉：它可能已被删除或属于别的账本；系统自动汇总的记录由流水核销维护，不能单独删除');
  res.redirect('/debts');
});

/* -------------------------------- 储蓄目标 -------------------------------- */

/** 列表 + 新建/编辑共用的表单；edit 非空时是编辑模式（预填这个目标） */
function renderGoalsPage(req, res, edit = null, error = '', draft = null, errorFields = '') {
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
  res.render('goals', {
    title: edit ? '编辑储蓄目标' : '储蓄目标', activeNav: 'goals', goals, form: fd.txFormData(ledgerId), edit, error, draft, errorFields,
  });
}

router.get('/goals', auth.requireLogin, (req, res) => renderGoalsPage(req, res, null));

/** 编辑：与新建共用同一个表单（预填值），提交到 POST /goals/:id */
router.get('/goals/:id/edit', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const row = get('SELECT * FROM goals WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (!row) { res.flash('error', '储蓄目标不存在'); return res.redirect('/goals'); }
  // 引用了已停用 / 已删除的账户时下拉里没有它：把名字给页面渲染「（当前值）」兜底选项，否则保存后账户被静默换掉
  const accName = row.account_id ? (get('SELECT name FROM accounts WHERE id = ?', row.account_id) || {}).name : null;
  renderGoalsPage(req, res, { ...row, account_name: accName || null, sig: goalSig(row) });
});

// 编辑保存：以前只能删掉重建 —— 已存进度会跟着目标一起没，而 deposit 生成的流水还挂着
// 「储蓄目标「X」」的备注指向一个已不存在的目标
router.get('/goals/:id', auth.requireLogin, (req, res) => res.redirect(`/goals/${req.params.id}/edit`));

router.post('/goals/:id', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  // 整表覆盖：两个标签页同时编辑同一个目标时，后保存的会把先保存的字段静默改回去
  if (req.body.expect_sig !== undefined) {
    const before = get('SELECT * FROM goals WHERE id = ? AND ledger_id = ?', id, ledgerId);
    if (before && String(req.body.expect_sig) !== goalSig(before)) {
      res.flash('error', '这个储蓄目标在别处被改过（另一个标签页，或刚保存过一次）：请刷新页面后重新修改');
      return res.redirect('/goals');
    }
  }
  try {
    const updated = planning.updateGoal(ledgerId, id, req.body);
    auth.audit(req, 'goal.update', { entity: 'goal', entityId: id, ledgerId, detail: updated.name });
    res.flash('success', `储蓄目标「${updated.name}」已更新`);
    return res.redirect('/goals');
  } catch (e) {
    // 签名保留**提交上来的**那份：改完再点保存不会被误判成「别处改过」
    if (failSystem(req, res, '更新储蓄目标', e)) return;
    res.status(400);
    const cur = get('SELECT * FROM goals WHERE id = ? AND ledger_id = ?', id, ledgerId) || {};
    const accId = Number(req.body.account_id || 0);
    return renderGoalsPage(req, res, {
      ...echoGoal(req.body), id,
      saved_cents: cur.saved_cents,
      // 名字查询必须收口到本账本：提交上来的 account_id 可以是别的账本的，按 id 查会把那边的账户名渲染出来
      account_name: accId ? (get('SELECT name FROM accounts WHERE id = ? AND ledger_id = ?', accId, ledgerId) || {}).name : null,
      sig: String(req.body.expect_sig || '') || undefined,
    }, u.userMessage(e, '更新储蓄目标失败，请稍后重试'), null, domainErrors.fieldOf(e));
  }
});

router.post('/goals', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  try {
    const created = planning.createGoal(ledgerId, req.body);
    auth.audit(req, 'goal.create', { entity: 'goal', ledgerId, detail: created.name });
    res.flash('success', `储蓄目标「${created.name}」已创建`);
    return res.redirect('/goals');
  } catch (e) {
    if (failSystem(req, res, '创建储蓄目标', e)) return;
    res.status(400);
    return renderGoalsPage(req, res, null, u.userMessage(e, '创建储蓄目标失败，请稍后重试'), echoGoal(req.body), domainErrors.fieldOf(e));
  }
});

router.post('/goals/:id/deposit', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  try {
    const r = planning.depositGoal(ledgerId, Number(req.params.id), req.body, req.session.userId);
    auth.audit(req, 'goal.deposit', { entity: 'goal', entityId: Number(req.params.id), ledgerId, detail: `${r.name} 已存 ${r.saved}` });
    // 只在「刚达成」时通知：已达成的目标再存一笔不该重复发「目标已达成」。
    // 去重键与调度器的补发（scheduler.js 的 checkGoals：改低目标金额、改关联流水那两条路径写 status 的地方在内核，
    // 没法在那里发通知）共用，所以同一个人不会收到两条。
    if (r.justDone) {
      auth.notifyAll(auth.ledgerWriterIds(ledgerId), {
        kind: 'success', ledgerId, title: `🎉 储蓄目标达成：${r.name}`, link: '/goals',
        dedupeKey: `goal:done:${Number(req.params.id)}`,
      });
    }
    res.flash('success', r.status === 'done' ? '目标已达成 🎉' : '进度已更新');
  } catch (e) {
    // 内核会先校验再写入（缺账户等）：把原因说给用户听，不要让页面 500
    failFlash(req, res, '更新储蓄目标进度', e);
  }
  res.redirect('/goals');
});

router.post('/goals/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const deleted = planning.deleteGoal(ledgerId, id);
  if (deleted) auth.audit(req, 'goal.delete', { entity: 'goal', entityId: id, ledgerId, detail: deleted.name });
  res.flash('success', '目标已删除');
  res.redirect('/goals');
});

module.exports = router;
