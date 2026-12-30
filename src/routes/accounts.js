'use strict';
/** 账户 / 分类 / 标签管理 */
const express = require('express');
const { all, get, run, tx, todayStr, ACCOUNT_TYPE_MAP, txnEffects } = require('../db');
const auth = require('../lib/auth');
const txn = require('../lib/txn');
const fd = require('../lib/formdata');
const u = require('../lib/util');
const acc = require('../lib/accounts');
const { failFlash } = require('../lib/route-fail');

const router = express.Router();

/**
 * 账户编辑表单的乐观锁签名。编辑表单是**整表覆盖**（名称 / 初始余额 / 额度 / 账单日 / 还款日 / 计入净资产一起 POST），
 * 过期页面提交会把别人刚改的字段静默回滚 —— 初始余额一改，账户余额跟着回退，而提交的人只看到「账户已更新」。
 */
function accountSig(a) {
  return auth.signState('account', [a.id, a.name, a.type, a.icon, a.initial_cents, a.credit_limit, a.bill_day, a.due_day, a.include_in_net]);
}

/**
 * 按名字推断出的类型与当前类型不一致的账户（只看在用的）。
 * 账单导入和开放 API 以前建户时不会推断类型，存量账户要逐个手改；
 * 图标只在「当前图标就是旧类型的默认图标」时才跟着换——用户自己挑过的图标不动。
 */
function typeFixCandidates(ledgerId) {
  const rows = all('SELECT id, name, type, icon FROM accounts WHERE ledger_id = ? AND is_archived = 0', ledgerId);
  const out = [];
  for (const a of rows) {
    const to = u.inferAccountType(a.name);
    if (to === a.type) continue;
    const fromIcon = ACCOUNT_TYPE_MAP[a.type]?.icon;
    out.push({
      id: Number(a.id),
      name: a.name,
      from: a.type,
      to,
      fromLabel: ACCOUNT_TYPE_MAP[a.type]?.label || a.type,
      toLabel: ACCOUNT_TYPE_MAP[to]?.label || to,
      icon: a.icon === fromIcon ? (ACCOUNT_TYPE_MAP[to]?.icon || a.icon) : a.icon,
    });
  }
  return out;
}

/* ---------------------------------- 账户 ---------------------------------- */

/**
 * 校验失败时把提交上来的值原样回填：存在会话里，跳回列表页时渲染一次就清。
 * （账户的编辑表单是列表里的行内表单，400 重渲染要把整页渲染抽出来；会话草稿改动面小得多。）
 * 金额保留用户输入的原文 —— 归一后的分值再格式化会把「1,234.5」改成「1234.50」，写错的值也会被洗掉。
 */
function echoAcc(body) {
  const inet = [].concat(body.include_in_net === undefined ? [] : body.include_in_net).pop();
  return {
    name: u.clip(body.name, 60) ?? '',
    icon: u.clip(body.icon, 8) ?? '',
    type: u.clip(body.type, 32) ?? '',
    currency: u.clip(body.currency, 8) ?? '',
    initial_balance: u.clip(body.initial_balance, 32) ?? '',
    credit_limit: u.clip(body.credit_limit, 32) ?? '',
    bill_day: u.clip(body.bill_day, 8) ?? '',
    due_day: u.clip(body.due_day, 8) ?? '',
    note: u.clip(body.note, 200) ?? '',
    include_in_net: inet ? 1 : 0,
  };
}

router.get('/accounts', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  // 校验失败留下的草稿：渲染一次就清（只给「刚失败的那一次提交」用）；带账本戳，切了账本不串
  const rawDraft = req.session?.accDraft || null;
  const rawEditDraft = req.session?.accEditDraft || null;
  const draft = rawDraft && Number(rawDraft.ledgerId) === ledgerId ? rawDraft : null;
  const editDraft = rawEditDraft && Number(rawEditDraft.ledgerId) === ledgerId ? rawEditDraft : null;
  if (req.session) { delete req.session.accDraft; delete req.session.accEditDraft; }
  const overview = txn.accountOverview(ledgerId);
  const archived = fd.archivedAccounts(ledgerId);
  // 最近 30 天各账户流水：交给余额引擎按实际余额变动算，转账的收款账户才会计入流入，
  // 也免得手写的类型清单与内核口径各说各话。
  // 先按（类型, 付款账户, 收款账户）聚合再算：txnEffects 只看这四个字段且是线性的（与账户明细页同一写法），
  // 行数从「笔数」降到「类型 × 账户组合数」——单月导入几万行的账本不会整段物化进 JS。
  const flowRows = all(
    // 含今天在内共 30 天：写 -30 day 会连今天一起算成 31 天，与卡片上的「近30天」差一天
    // 上界也要给：周期账单预记、订阅扣费日、导入的未来账都在库里，只写下界会把它们算进「近30天」，
    // 卡片上的流出 / 流入比实际多，用户拿这个数对账会差出一截
    `SELECT type, SUM(amount_base_cents) AS amt, account_id, to_account_id FROM transactions
     WHERE ledger_id = ? AND deleted_at IS NULL AND txn_date >= date(?, '-29 day') AND txn_date <= ?
     GROUP BY type, account_id, to_account_id`,
    ledgerId, todayStr(), todayStr()
  );
  const flowMap = new Map();
  for (const t of flowRows) {
    for (const e of txnEffects({
      type: t.type, amount_base_cents: Number(t.amt), account_id: t.account_id, to_account_id: t.to_account_id,
    })) {
      const cur = flowMap.get(e.accountId) || { out: 0, inflow: 0 };
      if (e.delta < 0) cur.out += Math.abs(e.delta);
      else if (e.delta > 0) cur.inflow += e.delta;
      flowMap.set(e.accountId, cur);
    }
  }
  const accounts = overview.accounts.map((a) => ({
    ...a,
    flow: flowMap.get(Number(a.id)) || { out: 0, inflow: 0 },
    typeLabel: ACCOUNT_TYPE_MAP[a.type]?.label || a.type,
    sig: accountSig(a),
  }));
  // 按类型分组
  const groups = {};
  for (const a of accounts) {
    (groups[a.type] = groups[a.type] || []).push(a);
  }
  // 全新账本：账户余额全是 0 且还没有任何流水 —— 提醒先填实际余额。
  // 不提醒的话，用户记下第一笔支出，净资产立刻变成负数，会以为记错了
  const noTxns = Number(get('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL', ledgerId)?.c || 0) === 0;
  const allZero = noTxns && accounts.length > 0 && accounts.every((a) => Number(a.balance_cents || 0) === 0);
  res.render('accounts', {
    title: '账户管理', activeNav: 'accounts',
    accounts, archived, groups, overview, allZero,
    typeFixes: typeFixCandidates(ledgerId),
    draft, editDraft,
  });
});

/** 一键按名称纠正账户类型：只改 type（与默认图标），余额 / 流水 / 计入净资产都不动 */
router.post('/accounts/fix-types', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  // 应用时重新算一遍候选：页面上的清单可能已经过时（用户刚手动改过某个账户）
  const fixes = typeFixCandidates(ledgerId);
  if (!fixes.length) {
    res.flash('success', '没有需要纠正的账户类型');
    return res.redirect('/accounts');
  }
  for (const f of fixes) {
    run('UPDATE accounts SET type = ?, icon = ? WHERE id = ? AND ledger_id = ?', f.to, f.icon, f.id, ledgerId);
  }
  auth.audit(req, 'account.type_fix', {
    ledgerId,
    detail: fixes.map((f) => `${f.name}：${f.fromLabel} → ${f.toLabel}`).join('；'),
  });
  res.flash('success', `已按名称纠正 ${fixes.length} 个账户的类型`);
  res.redirect('/accounts');
});

router.post('/accounts', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  try {
    const created = acc.createAccount(ledgerId, req.body);
    auth.audit(req, 'account.create', { entity: 'account', entityId: created.id, ledgerId, detail: created.name });
    res.flash('success', `账户「${created.name}」已创建`);
  } catch (e) {
    if (req.session) req.session.accDraft = { ...echoAcc(req.body), ledgerId };
    failFlash(req, res, '创建账户', e);
  }
  res.redirect('/accounts');
});

router.post('/accounts/:id', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  // 乐观锁：表单带着打开页面时的签名回来，对不上说明别处改过（两个标签页 / 两个成员）。
  // 不校验的话后写覆盖先写，先写的那次修改悄悄丢了 —— 而初始余额被回滚会让账户余额跟着回退。
  const before = get('SELECT * FROM accounts WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!before) { res.flash('error', '账户不存在'); return res.redirect('/accounts'); }
  // 与 updateTransaction 的乐观锁同一口径：表单带了签名才对，不带（脚本 / 开放 API 之外的调用）照常写
  if (req.body.expect_sig !== undefined && String(req.body.expect_sig) !== accountSig(before)) {
    res.flash('error', '这个账户刚被别人改过，你看到的表单已经过期：本次修改没有保存，请刷新页面后重新填写');
    return res.redirect('/accounts');
  }
  try {
    // 网页表单语义：表单总会带上额度 / 账单日 / 还款日 / 计入净资产，留空或没勾就是清掉
    acc.updateAccount(ledgerId, id, req.body);
    // 审计带名称与变更内容：原来只有「修改账户 #12」，改初始余额 / 计入净资产之后无法追责
    const after = get('SELECT * FROM accounts WHERE id = ? AND ledger_id = ?', id, ledgerId) || {};
    const changes = [];
    if (String(before.name) !== String(after.name)) changes.push(`名称「${before.name}」→「${after.name}」`);
    if (Number(before.initial_cents) !== Number(after.initial_cents)) changes.push('初始余额');
    if (Number(before.credit_limit || 0) !== Number(after.credit_limit || 0)) changes.push('额度');
    if (Number(before.include_in_net) !== Number(after.include_in_net)) changes.push('计入净资产');
    auth.audit(req, 'account.update', { entity: 'account', entityId: id, ledgerId, detail: changes.join('；') || '信息更新' });
    res.flash('success', '账户已更新');
  } catch (e) {
    // 签名冲突那条分支在上面自己跳走（那里**不能**留草稿：那道守卫的意思就是「刷新后重新填」）；
    // 这里是校验失败，留草稿并沿用提交上来的签名 —— 改对再点保存时别人若改过这一行，照样会被拒
    if (req.session) req.session.accEditDraft = { id, ledgerId, ...echoAcc(req.body), sig: String(req.body.expect_sig || '') };
    failFlash(req, res, '更新账户', e);
  }
  res.redirect('/accounts');
});

router.post('/accounts/:id/archive', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const row = get('SELECT is_archived FROM accounts WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!row) { res.flash('error', '账户不存在'); return res.redirect('/accounts'); }
  // 按表单表达的意图执行（幂等），不再「读后翻转」：两个标签页都点「停用」时，第二个请求原来会把账户**恢复**，
  // 而用户以为停用了（余额不再计入净资产、不能再记账），提示却是「账户已恢复」——没人会注意到
  // 表单显式表达意图（to=1 停用 / to=0 恢复）时按意图幂等执行；没传就保持旧的「读后翻转」——
  // 脚本与测试套件可能依赖翻转语义，而网页表单现在一律带 to
  const next = req.body.to === undefined ? (row.is_archived ? 0 : 1) : (String(req.body.to) === '0' ? 0 : 1);
  acc.setArchived(ledgerId, id, !!next);
  auth.audit(req, 'account.archive', { entity: 'account', entityId: id, ledgerId, detail: next ? '停用' : '恢复' });
  res.flash('success', next ? '账户已停用（历史记录保留）' : '账户已恢复');
  res.redirect('/accounts');
});

router.post('/accounts/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  // 先查存在性与归属：不存在的 id / 别的账本的 id 原来也会提示「账户已删除」并写一条假审计
  const row = get('SELECT name, is_archived FROM accounts WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!row) { res.flash('error', '账户不存在或已被删除'); return res.redirect('/accounts'); }
  // 只算未删除的流水：躺在回收站里的不算「在用」。否则删过流水的账户就永远删不掉了
  // （恢复它们时账户已不存在 → 列表显示「未指定账户」、余额不计入，用户可以改回去，删除时也会提示）
  // `(account_id = ? OR to_account_id = ?)` 用不上索引（planner 只能按账本扫）：拆成两条各自走
  // idx_txn_account / idx_txn_to_account 的子查询相加，第二段排掉 account_id 已是本账户的行（否则重复计数）。
  const countRef = (alive) => Number(get(
    `SELECT (
       (SELECT COUNT(*) FROM transactions WHERE ledger_id = ? AND deleted_at IS ${alive ? 'NULL' : 'NOT NULL'} AND account_id = ?)
       + (SELECT COUNT(*) FROM transactions WHERE ledger_id = ? AND deleted_at IS ${alive ? 'NULL' : 'NOT NULL'}
            AND to_account_id = ? AND (account_id IS NULL OR account_id <> ?))
     ) AS c`,
    ledgerId, id, ledgerId, id, id)?.c || 0);
  const used = countRef(true);
  const trashed = countRef(false);
  if (used > 0) {
    // 已停用的账户没有「可改为停用」这条路：提示要如实（它已经停用了）
    const archived = Number(get('SELECT is_archived AS a FROM accounts WHERE id = ? AND ledger_id = ?', id, ledgerId)?.a || 0) === 1;
    res.flash('error', archived
      ? `该账户下有 ${used} 笔记录，无法删除（历史流水要保留）。`
      : `该账户下有 ${used} 笔记录，无法删除。可改为「停用」。`);
    return res.redirect('/accounts');
  }
  // 流水之外还有订阅 / 周期账单 / 预算 / 借贷台账 / 储蓄目标引用这个账户：
  // 硬删之后它们照常产生流水，流水会挂在一个已不存在的账户上——钱进了报表，余额一分不动
  const refCount = (sql) => Number(get(sql, ledgerId, id)?.c || 0);
  let refs = refCount('SELECT COUNT(*) AS c FROM subscriptions WHERE ledger_id = ? AND account_id = ?')
    + refCount('SELECT COUNT(*) AS c FROM budgets WHERE ledger_id = ? AND account_id = ?')
    + refCount('SELECT COUNT(*) AS c FROM debts WHERE ledger_id = ? AND account_id = ?')
    + refCount('SELECT COUNT(*) AS c FROM goals WHERE ledger_id = ? AND account_id = ?');
  for (const r of all('SELECT payload FROM recurring_rules WHERE ledger_id = ?', ledgerId)) {
    let payload;
    try { payload = JSON.parse(r.payload); } catch { payload = null; }
    const items = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.items) ? payload.items : []);
    for (const it of items) {
      if (it && (Number(it.account_id) === id || Number(it.to_account_id) === id)) refs++;
    }
  }
  if (refs > 0) {
    res.flash('error', `该账户仍被订阅 / 周期账单 / 预算 / 借贷台账 / 储蓄目标引用（共 ${refs} 处），无法删除。请先解除引用，或改为「停用」。`);
    return res.redirect('/accounts');
  }
  run('DELETE FROM accounts WHERE id = ? AND ledger_id = ?', id, ledgerId);
  auth.audit(req, 'account.delete', { entity: 'account', entityId: id, ledgerId, detail: row.name });
  // 回收站里还有它的记录：删掉账户后恢复它们会变成「未指定账户」、余额不计入，如实说一声
  res.flash('success', trashed
    ? `账户已删除（回收站里还有 ${trashed} 笔它的记录，恢复后需要重新指定账户）`
    : '账户已删除');
  res.redirect('/accounts');
});

/** 余额调整：生成一笔 adjust 交易，把账面余额拉平到实际值 */
router.post('/accounts/:id/adjust', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  try {
    const r = acc.adjustBalance(ledgerId, id, req.body, req.session.userId);
    if (r.delta === 0) { res.flash('info', '余额一致，无需调整'); return res.redirect('/accounts'); }
    auth.audit(req, 'account.adjust', { entity: 'account', entityId: id, ledgerId, detail: String(r.delta) });
    res.flash('success', `已调整 ${u.signedMoney(r.delta, txn.baseCurrency())}，账面余额已对齐`);
  } catch (e) {
    // 内核会先校验再写入（金额越界、日期无效）：把原因说给用户听，不要让页面 500
    failFlash(req, res, '调整账户余额', e);
  }
  res.redirect('/accounts');
});

/** 账户明细 */
router.get('/accounts/:id', auth.requireLogin, (req, res) => {
  if (!res.locals.ledger) return res.redirect('/'); // 无账本时回首页引导页，否则读 ledger.id 直接 500
  const ledgerId = Number(res.locals.ledger.id);
  const acc = get('SELECT * FROM accounts WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (!acc) return res.status(404).render('error', { title: '账户不存在', message: '该账户可能已被删除。' });
  // 重复的查询参数会被解析成数组、原样传下去 node:sqlite 绑定直接抛错（整页 500）；日期也要校验
  const first = (v) => (Array.isArray(v) ? v[0] : v);
  const badDates = [];
  const dateParam = (v, label) => {
    const s = String(first(v) ?? '').trim();
    if (!s) return '';
    if (!txn.isValidDate(s)) { badDates.push(label); return ''; }
    return s;
  };
  const f = {
    accountId: Number(acc.id),
    from: dateParam(req.query.from, '起始日期'),
    to: dateParam(req.query.to, '结束日期'),
    page: Number(first(req.query.page)) || 1,
    pageSize: 40,
    sort: 'date_desc',
  };
  if (f.from && f.to && f.from > f.to) { badDates.push('日期区间（起始日晚于结束日）'); f.from = ''; f.to = ''; }
  const result = txn.listTransactions(ledgerId, f);
  const form = fd.txFormData(ledgerId);
  // 筛选区间内这个账户的「流入 / 流出」：listTransactions 的 sum 只算收支（不含转账 / 借贷 / 投资 / 余额调整），
  // 只看那两数用户在这页对不上账（初始余额 + 收支 ≠ 当前余额）。这里按 txnEffects 的口径补一份余额变动。
  // `(account_id = ? OR to_account_id = ?)` 用不上索引（planner 只能按账本扫，20 万行 224ms）：
  // 拆成两条各自走 idx_txn_account / idx_txn_to_account 的查询再合并（实测 21.6ms）。
  // 第二段要排掉 account_id 已经是本账户的行 —— 否则同一条流水会被算两次。
  // 日期条件按需拼：写成 (? = '' OR txn_date >= ?) 时 planner 没法把它当索引范围用。
  const accIdNum = Number(acc.id);
  const dateCond = [];
  const dateParams = [];
  if (f.from) { dateCond.push('txn_date >= ?'); dateParams.push(f.from); }
  if (f.to) { dateCond.push('txn_date <= ?'); dateParams.push(f.to); }
  const dateSql = dateCond.length ? ` AND ${dateCond.join(' AND ')}` : '';
  const flowRows = all(
    `SELECT type, account_id, to_account_id, SUM(amount_base_cents) AS amt FROM transactions
     WHERE ledger_id = ? AND deleted_at IS NULL AND account_id = ?${dateSql}
     GROUP BY type, account_id, to_account_id
     UNION ALL
     SELECT type, account_id, to_account_id, SUM(amount_base_cents) AS amt FROM transactions
     WHERE ledger_id = ? AND deleted_at IS NULL AND to_account_id = ? AND (account_id IS NULL OR account_id <> ?)${dateSql}
     GROUP BY type, account_id, to_account_id`,
    ledgerId, accIdNum, ...dateParams,
    ledgerId, accIdNum, accIdNum, ...dateParams
  );
  let inflow = 0;
  let outflow = 0;
  for (const r of flowRows) {
    for (const e of txnEffects({ type: r.type, amount_base_cents: Number(r.amt), account_id: r.account_id, to_account_id: r.to_account_id })) {
      if (Number(e.accountId) !== Number(acc.id)) continue;
      if (e.delta > 0) inflow += e.delta; else outflow += -e.delta;
    }
  }
  res.render('account-detail', {
    title: `账户 · ${acc.name}`, activeNav: 'accounts', acc, f, result, flow: { inflow, outflow }, badDates,
    groups: txn.groupByDate(result.rows), form,
    typeLabel: ACCOUNT_TYPE_MAP[acc.type]?.label || acc.type,
  });
});

/* ---------------------------------- 分类 ---------------------------------- */

router.get('/categories', auth.requireLogin, (req, res) => {
  if (!res.locals.ledger) return res.redirect('/'); // 无账本时回首页引导页，否则读 ledger.id 直接 500
  const ledgerId = Number(res.locals.ledger.id);
  const expenseTree = fd.categoryTree(ledgerId, 'expense');
  const incomeTree = fd.categoryTree(ledgerId, 'income');
  // 每个分类的笔数与金额（近一年）。基准日传 todayStr() 而不是用 date('now')：
  // 后者是 UTC，UTC+8 的用户在凌晨 0–8 点打开这页时统计窗口会整体偏移一天，笔数与金额和页面别处对不上
  const stats = all(
    `SELECT category_id, COUNT(*) AS cnt, COALESCE(SUM(amount_base_cents),0) AS total
     FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL AND txn_date >= date(?, '-365 day') AND txn_date <= ?
     GROUP BY category_id`,
    ledgerId, todayStr(), todayStr()
  );
  const statMap = new Map(stats.map((s) => [Number(s.category_id), s]));
  const decorate = (node) => ({
    ...node,
    stat: statMap.get(Number(node.id)) || { cnt: 0, total: 0 },
    children: (node.children || []).map(decorate),
  });
  // 已归档的自建分类：删除时下面已有记录就改成归档，没有恢复入口的话它们就永久消失了
  const archived = all(
    'SELECT id, name, icon FROM categories WHERE ledger_id = ? AND is_archived = 1 ORDER BY kind, name',
    ledgerId
  );
  // 「系统内置了 N 个一级分类」只数内置的（ledger_id IS NULL）：原来把本账本自建的也数进去了
  const builtinTop = Number(get('SELECT COUNT(*) AS c FROM categories WHERE ledger_id IS NULL AND parent_id IS NULL AND is_archived = 0')?.c || 0);
  res.render('categories', {
    title: '分类管理', activeNav: 'categories',
    expenseTree: expenseTree.map(decorate),
    incomeTree: incomeTree.map(decorate),
    archived, builtinTop,
  });
});

router.post('/categories', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const name = String(req.body.name || '').trim();
  const kind = req.body.kind === 'income' ? 'income' : 'expense';
  if (!name) { res.flash('error', '请填写分类名称', 'name'); return res.redirect('/categories'); }
  const parentId = req.body.parent_id ? txn.pickCategory(ledgerId, req.body.parent_id) : null;
  // 上级分类必须是同收支类型的一级分类
  const parent = parentId ? get('SELECT kind, parent_id, color FROM categories WHERE id = ?', parentId) : null;
  if (parentId && (!parent || parent.parent_id || parent.kind !== kind)) {
    res.flash('error', '上级分类无效，请重新选择', 'parent_id'); return res.redirect('/categories');
  }
  const color = u.safeColor(req.body.color, parent ? parent.color : '#8c8c8c');
  run(
    'INSERT INTO categories (ledger_id, name, kind, parent_id, icon, color, is_system, sort_order) VALUES (?,?,?,?,?,?,0,?)',
    ledgerId, name.slice(0, 20), kind, parentId, u.safeIcon(req.body.icon), color, 999
  );
  auth.audit(req, 'category.create', { entity: 'category', ledgerId, detail: name });
  res.flash('success', `分类「${name}」已添加`);
  res.redirect('/categories');
});

/**
 * 分类操作前的归属校验：不存在 / 系统内置 / 别的账本，三种情况分别给不同的提示。
 * 原来三种都报「系统内置分类不可删除」—— 对着别的账本的分类或已不存在的 id 说这句话是误导。
 * @param {string} verb 提示里的动词（删除 / 修改 / 恢复）
 * @returns {object|null} 通过校验时返回分类行
 */
function categoryGuard(res, id, ledgerId, verb) {
  const c = get('SELECT * FROM categories WHERE id = ?', id);
  if (!c) { res.flash('error', '分类不存在'); return null; }
  if (c.ledger_id == null) { res.flash('error', `系统内置分类不可${verb}`); return null; }
  if (Number(c.ledger_id) !== ledgerId) { res.flash('error', '不能操作别的账本的分类'); return null; }
  return c;
}

/**
 * 分类改名 / 改图标与颜色。
 * 没有这个入口时，建错名字的分类只能删了重建：下面已有流水的话「删除」会变成归档，等于废掉。
 * 系统内置分类不可改（与删除 / 恢复同一口径）。
 */
router.get('/categories/:id/edit', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const c = categoryGuard(res, Number(req.params.id), ledgerId, '修改');
  if (!c) return res.redirect('/categories');
  res.render('category-edit', { title: '编辑分类', activeNav: 'categories', c });
});

router.post('/categories/:id/edit', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const c = categoryGuard(res, id, ledgerId, '修改');
  if (!c) return res.redirect('/categories');
  // 先截断再判空：与新建同一口径
  const name = String(req.body.name || '').trim().slice(0, 20);
  if (!name) { res.flash('error', '请填写分类名称', 'name'); return res.redirect(`/categories/${id}/edit`); }
  const icon = u.safeIcon(req.body.icon, c.icon);
  const color = u.safeColor(req.body.color, c.color);
  run('UPDATE categories SET name = ?, icon = ?, color = ? WHERE id = ? AND ledger_id = ?', name, icon, color, id, ledgerId);
  auth.audit(req, 'category.update', { entity: 'category', entityId: id, ledgerId, detail: `${c.name} → ${name}` });
  res.flash('success', `分类已更新为「${name}」`);
  res.redirect('/categories');
});

router.post('/categories/:id/restore', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  // 恢复沿用原文案「只能恢复本账本自己建的分类」：三种情况（不存在 / 内置 / 别的账本）用这句话都还算准确，
  // 而且回归用例按这句话断言；删除与修改用 categoryGuard 分开说
  const c = get('SELECT * FROM categories WHERE id = ?', id);
  if (!c || Number(c.ledger_id) !== ledgerId) {
    res.flash('error', '只能恢复本账本自己建的分类');
    return res.redirect('/categories');
  }
  // 归档是「删除时下面已有记录」的兜底，删除时整族一起归档，恢复也整族一起恢复：
  // 只恢复一级分类的话，二级分类还藏着，用户会以为子分类被删了
  const family = [id, ...all('SELECT id FROM categories WHERE parent_id = ?', id).map((r) => Number(r.id))];
  // 从二级分类发起恢复时，父分类还在归档：分类树只把「父分类未归档」的子分类挂出来，
  // 只恢复子分类的话它仍然哪儿都选不到，用户会以为恢复失败
  let parentId = Number(c.parent_id) || 0;
  for (let guard = 0; parentId && guard < 10; guard++) {
    const p = get('SELECT id, parent_id, ledger_id FROM categories WHERE id = ?', parentId);
    if (!p || Number(p.ledger_id) !== ledgerId) break;
    family.push(Number(p.id));
    parentId = Number(p.parent_id) || 0;
  }
  const marks = family.map(() => '?').join(',');
  run(`UPDATE categories SET is_archived = 0 WHERE id IN (${marks})`, ...family);
  auth.audit(req, 'category.restore', { entity: 'category', ledgerId, detail: c.name });
  res.flash('success', `分类「${c.name}」已恢复，重新出现在选择列表`);
  res.redirect('/categories');
});

router.post('/categories/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const c = categoryGuard(res, id, ledgerId, '删除');
  if (!c) return res.redirect('/categories');
  // 子分类下有记录时同样不能删：连同子分类一起归档
  const childIds = all('SELECT id FROM categories WHERE parent_id = ?', id).map((r) => Number(r.id));
  const family = [id, ...childIds];
  const marks = family.map(() => '?').join(',');
  // 被预算引用时不能删：分类硬删后，预算查不到这个分类的流水，已用金额恒为 0、永远不预警
  const budgetRefs = Number(get(`SELECT COUNT(*) AS c FROM budgets WHERE ledger_id = ? AND category_id IN (${marks})`, ledgerId, ...family)?.c || 0);
  // 被周期账单的明细引用时同样不能删：到期照样入账，流水会挂在一个已不存在的分类上（报表归到「未分类」，规则页也显示未分类）
  let ruleRefs = 0;
  for (const r of all('SELECT payload FROM recurring_rules WHERE ledger_id = ?', ledgerId)) {
    let payload;
    try { payload = JSON.parse(r.payload); } catch { payload = null; }
    const items = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.items) ? payload.items : []);
    for (const it of items) if (it && family.includes(Number(it.category_id))) ruleRefs++;
  }
  if (budgetRefs > 0 || ruleRefs > 0) {
    res.flash('error', budgetRefs > 0
      ? '该分类仍被预算引用，无法删除。请先修改或删除相关预算。'
      : `该分类仍被周期账单引用（共 ${ruleRefs} 处），无法删除。请先到周期账单里改掉分类。`);
    return res.redirect('/categories');
  }
  const used = Number(get(`SELECT COUNT(*) AS c FROM transactions WHERE category_id IN (${marks}) AND deleted_at IS NULL`, ...family)?.c || 0);
  const trashed = Number(get(`SELECT COUNT(*) AS c FROM transactions WHERE category_id IN (${marks}) AND deleted_at IS NOT NULL`, ...family)?.c || 0);
  if (used > 0) {
    run(`UPDATE categories SET is_archived = 1 WHERE id IN (${marks})`, ...family);
    res.flash('success', '该分类或它的子分类下已有记录，已改为「归档」不再出现在选择列表');
  } else {
    // 订阅引用着这个分类时页面守卫不拦（它只查预算与流水），硬删分类会留下悬空的 subscriptions.category_id；
    // 这条引用现在是 RESTRICT 外键，数据库会把删除直接挡下来。改成先解除引用：
    // 悬空与 NULL 对上层完全等价（扣费写流水时 pickCategory 会把它当没有分类），对外行为不变。
    // 三条语句同生共死：中途失败（SQLITE_BUSY / 磁盘满）会留下「订阅的分类已被清空、分类却还在」的半截状态，
    // 而用户只看到 500，不知道订阅的分类已经永久丢了
    tx(() => {
      run(`UPDATE subscriptions SET category_id = NULL WHERE category_id IN (${marks})`, ...family);
      run('DELETE FROM categories WHERE parent_id = ?', id);
      run('DELETE FROM categories WHERE id = ?', id);
    });
    // 回收站里还有它的记录：删掉分类后恢复它们会变成「未分类」，如实说一声
    res.flash('success', trashed
      ? `分类已删除（回收站里还有 ${trashed} 笔它的记录，恢复后会变成未分类）`
      : '分类已删除');
  }
  // 删除 / 归档分类是破坏性操作：原来没有任何审计，事后无法回答「谁删的」
  auth.audit(req, 'category.delete', { entity: 'category', entityId: id, ledgerId, detail: used > 0 ? `${c.name}（已有记录，改为归档）` : c.name });
  res.redirect('/categories');
});

/* ---------------------------------- 标签 ---------------------------------- */

router.get('/tags', auth.requireLogin, (req, res) => {
  if (!res.locals.ledger) return res.redirect('/'); // 无账本时回首页引导页，否则读 ledger.id 直接 500
  const ledgerId = Number(res.locals.ledger.id);
  // 金额按收支分开算：原来不分类型把绝对值加在一起，同一个标签既挂在收入又挂在支出上时那个数没有意义
  const incomePh = txn.INCOME_TYPES.map(() => '?').join(',');
  const expensePh = txn.EXPENSE_TYPES.map(() => '?').join(',');
  const tags = all(
    `SELECT t.*, (SELECT COUNT(*) FROM transaction_tags tt JOIN transactions x ON x.id = tt.transaction_id
         WHERE tt.tag_id = t.id AND x.deleted_at IS NULL) AS cnt,
       (SELECT COALESCE(SUM(x.amount_base_cents),0) FROM transaction_tags tt JOIN transactions x ON x.id = tt.transaction_id
         WHERE tt.tag_id = t.id AND x.deleted_at IS NULL AND x.type IN (${incomePh})) AS income,
       (SELECT COALESCE(SUM(x.amount_base_cents),0) FROM transaction_tags tt JOIN transactions x ON x.id = tt.transaction_id
         WHERE tt.tag_id = t.id AND x.deleted_at IS NULL AND x.type IN (${expensePh})) AS expense
     FROM tags t WHERE t.ledger_id = ? ORDER BY cnt DESC, t.id`,
    ...txn.INCOME_TYPES, ...txn.EXPENSE_TYPES, ledgerId
  );
  // 删除确认框（模板里）要如实说范围：DELETE 会连回收站里的关联一起清掉（恢复后标签不会回来）
  res.render('tags', { title: '标签管理', activeNav: 'tags', tags });
});

/** 标签改名 / 改色：名字不能含空格与逗号（记账时按它们切分），也不能与本账本已有标签重名 */
router.get('/tags/:id/edit', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const tag = get('SELECT * FROM tags WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (!tag) { res.flash('error', '标签不存在'); return res.redirect('/tags'); }
  res.render('tag-edit', { title: '编辑标签', activeNav: 'tags', tag });
});

router.post('/tags/:id/edit', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const tag = get('SELECT * FROM tags WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!tag) { res.flash('error', '标签不存在'); return res.redirect('/tags'); }
  const name = String(req.body.name || '').trim().slice(0, 20);
  if (!name) { res.flash('error', '请填写标签名', 'name'); return res.redirect(`/tags/${id}/edit`); }
  if (/[,，\s]/.test(name)) { res.flash('error', '标签名不能含空格或逗号（记账时按空格 / 逗号分隔多个标签）', 'name'); return res.redirect(`/tags/${id}/edit`); }
  const dup = get('SELECT id FROM tags WHERE ledger_id = ? AND name = ? AND id <> ?', ledgerId, name, id);
  if (dup) { res.flash('error', '标签已存在', 'name'); return res.redirect(`/tags/${id}/edit`); }
  const color = u.safeColor(req.body.color, tag.color);
  run('UPDATE tags SET name = ?, color = ? WHERE id = ? AND ledger_id = ?', name, color, id, ledgerId);
  auth.audit(req, 'tag.update', { entity: 'tag', entityId: id, ledgerId, detail: `${tag.name} → ${name}` });
  res.flash('success', `标签已更新为「${name}」`);
  res.redirect('/tags');
});

router.post('/tags', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  // 先截断再查重：查重用完整名字、落库用前 20 字，两个前 20 字相同的不同名字会查重通过、INSERT 撞 UNIQUE 整页 500
  const name = String(req.body.name || '').trim().slice(0, 20);
  if (!name) { res.flash('error', '请填写标签名', 'name'); return res.redirect('/tags'); }
  // 记账时标签按空格 / 逗号切分（applyTags），含空格或逗号的名字永远挂不上任何流水
  if (/[,，\s]/.test(name)) { res.flash('error', '标签名不能含空格或逗号（记账时按空格 / 逗号分隔多个标签）', 'name'); return res.redirect('/tags'); }
  if (get('SELECT id FROM tags WHERE ledger_id = ? AND name = ?', ledgerId, name)) {
    res.flash('error', '标签已存在', 'name'); return res.redirect('/tags');
  }
  const created = run('INSERT INTO tags (ledger_id, name, color) VALUES (?,?,?)', ledgerId, name, u.safeColor(req.body.color, u.colorFor(name)));
  auth.audit(req, 'tag.create', { entity: 'tag', entityId: Number(created.lastInsertRowid), ledgerId, detail: name });
  res.flash('success', '标签已创建');
  res.redirect('/tags');
});

router.post('/tags/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  // 先确认标签属于当前账本：否则第一条 DELETE 会把别的账本里这个标签的流水关联一并清掉
  const tag = get('SELECT id, name FROM tags WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!tag) { res.flash('error', '标签不存在'); return res.redirect('/tags'); }
  run('DELETE FROM transaction_tags WHERE tag_id = ?', tag.id);
  run('DELETE FROM tags WHERE id = ? AND ledger_id = ?', tag.id, ledgerId);
  // 删标签会把它从所有流水上摘掉：原来没有审计，事后无法回答「谁删的」
  auth.audit(req, 'tag.delete', { entity: 'tag', entityId: id, ledgerId, detail: tag.name });
  res.flash('success', '标签已删除');
  res.redirect('/tags');
});

module.exports = router;
