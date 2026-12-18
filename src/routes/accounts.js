'use strict';
/** 账户 / 分类 / 标签管理 */
const express = require('express');
const { all, get, run, todayStr, ACCOUNT_TYPE_MAP, txnEffects } = require('../db');
const auth = require('../lib/auth');
const txn = require('../lib/txn');
const fd = require('../lib/formdata');
const u = require('../lib/util');
const acc = require('../lib/accounts');

const router = express.Router();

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

router.get('/accounts', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  const overview = txn.accountOverview(ledgerId);
  const archived = fd.archivedAccounts(ledgerId);
  // 最近 30 天各账户流水：交给余额引擎按实际余额变动算，转账的收款账户才会计入流入，
  // 也免得手写的类型清单与内核口径各说各话
  const flowRows = all(
    `SELECT type, amount_base_cents, account_id, to_account_id FROM transactions
     WHERE ledger_id = ? AND deleted_at IS NULL AND txn_date >= date(?, '-30 day')`,
    ledgerId, todayStr()
  );
  const flowMap = new Map();
  for (const t of flowRows) {
    for (const e of txnEffects(t)) {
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
  }));
  // 按类型分组
  const groups = {};
  for (const a of accounts) {
    (groups[a.type] = groups[a.type] || []).push(a);
  }
  const budgetsByAccount = all("SELECT * FROM budgets WHERE ledger_id = ? AND scope = 'account' AND is_active = 1", ledgerId);
  res.render('accounts', {
    title: '账户管理', activeNav: 'accounts',
    accounts, archived, groups, overview, budgetsByAccount,
    typeFixes: typeFixCandidates(ledgerId),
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
    auth.audit(req, 'account.create', { entity: 'account', entityId: created.id, ledgerId });
    res.flash('success', `账户「${created.name}」已创建`);
  } catch (e) {
    res.flash('error', e.message);
  }
  res.redirect('/accounts');
});

router.post('/accounts/:id', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  try {
    // 网页表单语义：表单总会带上额度 / 账单日 / 还款日 / 计入净资产，留空或没勾就是清掉
    acc.updateAccount(ledgerId, id, req.body);
    auth.audit(req, 'account.update', { entity: 'account', entityId: id, ledgerId });
    res.flash('success', '账户已更新');
  } catch (e) {
    res.flash('error', e.message);
  }
  res.redirect('/accounts');
});

router.post('/accounts/:id/archive', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const row = get('SELECT is_archived FROM accounts WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!row) { res.flash('error', '账户不存在'); return res.redirect('/accounts'); }
  const next = row.is_archived ? 0 : 1;
  acc.setArchived(ledgerId, id, !!next);
  auth.audit(req, 'account.archive', { entity: 'account', entityId: id, ledgerId, detail: next ? '停用' : '恢复' });
  res.flash('success', next ? '账户已停用（历史记录保留）' : '账户已恢复');
  res.redirect('/accounts');
});

router.post('/accounts/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const used = Number(get('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND (account_id = ? OR to_account_id = ?)', ledgerId, id, id)?.c || 0);
  if (used > 0) {
    res.flash('error', `该账户下有 ${used} 笔记录，无法删除。可改为「停用」。`);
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
    let payload = null;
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
  auth.audit(req, 'account.delete', { entity: 'account', entityId: id, ledgerId });
  res.flash('success', '账户已删除');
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
    res.flash('success', `已调整 ${u.signedMoney(r.delta)}，账面余额已对齐`);
  } catch (e) {
    // 内核会先校验再写入（金额越界、日期无效）：把原因说给用户听，不要让页面 500
    res.flash('error', e.message);
  }
  res.redirect('/accounts');
});

/** 账户明细 */
router.get('/accounts/:id', auth.requireLogin, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const acc = get('SELECT * FROM accounts WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (!acc) return res.status(404).render('error', { title: '账户不存在', message: '该账户可能已被删除。' });
  const f = {
    accountId: Number(acc.id),
    from: req.query.from || '',
    to: req.query.to || '',
    page: Number(req.query.page) || 1,
    pageSize: 40,
    sort: 'date_desc',
  };
  const result = txn.listTransactions(ledgerId, f);
  const form = fd.txFormData(ledgerId, req.session.userId);
  res.render('account-detail', {
    title: `账户 · ${acc.name}`, activeNav: 'accounts', acc, f, result,
    groups: txn.groupByDate(result.rows), form,
    typeLabel: ACCOUNT_TYPE_MAP[acc.type]?.label || acc.type,
  });
});

/* ---------------------------------- 分类 ---------------------------------- */

router.get('/categories', auth.requireLogin, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const expenseTree = fd.categoryTree(ledgerId, 'expense');
  const incomeTree = fd.categoryTree(ledgerId, 'income');
  // 每个分类的笔数与金额（近一年）
  const stats = all(
    `SELECT category_id, COUNT(*) AS cnt, COALESCE(SUM(amount_base_cents),0) AS total
     FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL AND txn_date >= date('now','-365 day')
     GROUP BY category_id`,
    ledgerId
  );
  const statMap = new Map(stats.map((s) => [Number(s.category_id), s]));
  const decorate = (node) => ({
    ...node,
    stat: statMap.get(Number(node.id)) || { cnt: 0, total: 0 },
    children: (node.children || []).map(decorate),
  });
  res.render('categories', {
    title: '分类管理', activeNav: 'categories',
    expenseTree: expenseTree.map(decorate),
    incomeTree: incomeTree.map(decorate),
  });
});

router.post('/categories', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const name = String(req.body.name || '').trim();
  const kind = req.body.kind === 'income' ? 'income' : 'expense';
  if (!name) { res.flash('error', '请填写分类名称'); return res.redirect('/categories'); }
  const parentId = req.body.parent_id ? txn.pickCategory(ledgerId, req.body.parent_id) : null;
  // 上级分类必须是同收支类型的一级分类
  const parent = parentId ? get('SELECT kind, parent_id, color FROM categories WHERE id = ?', parentId) : null;
  if (parentId && (!parent || parent.parent_id || parent.kind !== kind)) {
    res.flash('error', '上级分类无效，请重新选择'); return res.redirect('/categories');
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

router.post('/categories/:id', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const c = get('SELECT * FROM categories WHERE id = ?', id);
  // 系统内置分类的 ledger_id 是 NULL、归所有账本共用：只要不是「本账本自建」就一律拒绝，
  // 否则任何账本的写成员都能改名/改色全站内置分类（删除路由用 Number(null) !== ledgerId 恰好拦住了）
  if (!c || c.ledger_id === null || Number(c.ledger_id) !== ledgerId) {
    res.flash('error', '系统内置分类不可修改（可新建自己的分类）');
    return res.redirect('/categories');
  }
  run('UPDATE categories SET name=?, icon=?, color=? WHERE id = ?',
    String(req.body.name || c.name).slice(0, 20), u.safeIcon(req.body.icon, c.icon), u.safeColor(req.body.color, c.color), id);
  res.flash('success', '分类已更新');
  res.redirect('/categories');
});

router.post('/categories/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const c = get('SELECT * FROM categories WHERE id = ?', id);
  if (!c || Number(c.ledger_id) !== ledgerId) {
    res.flash('error', '系统内置分类不可删除');
    return res.redirect('/categories');
  }
  // 子分类下有记录时同样不能删：连同子分类一起归档
  const childIds = all('SELECT id FROM categories WHERE parent_id = ?', id).map((r) => Number(r.id));
  const family = [id, ...childIds];
  const marks = family.map(() => '?').join(',');
  // 被预算引用时不能删：分类硬删后，预算查不到这个分类的流水，已用金额恒为 0、永远不预警
  const budgetRefs = Number(get(`SELECT COUNT(*) AS c FROM budgets WHERE ledger_id = ? AND category_id IN (${marks})`, ledgerId, ...family)?.c || 0);
  if (budgetRefs > 0) {
    res.flash('error', '该分类仍被预算引用，无法删除。请先修改或删除相关预算。');
    return res.redirect('/categories');
  }
  const used = Number(get(`SELECT COUNT(*) AS c FROM transactions WHERE category_id IN (${marks})`, ...family)?.c || 0);
  if (used > 0) {
    run(`UPDATE categories SET is_archived = 1 WHERE id IN (${marks})`, ...family);
    res.flash('success', '该分类或它的子分类下已有记录，已改为「归档」不再出现在选择列表');
  } else {
    run('DELETE FROM categories WHERE parent_id = ?', id);
    run('DELETE FROM categories WHERE id = ?', id);
    res.flash('success', '分类已删除');
  }
  res.redirect('/categories');
});

/* ---------------------------------- 标签 ---------------------------------- */

router.get('/tags', auth.requireLogin, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const tags = all(
    `SELECT t.*, (SELECT COUNT(*) FROM transaction_tags tt WHERE tt.tag_id = t.id) AS cnt,
       (SELECT COALESCE(SUM(x.amount_base_cents),0) FROM transaction_tags tt JOIN transactions x ON x.id = tt.transaction_id
         WHERE tt.tag_id = t.id AND x.deleted_at IS NULL) AS total
     FROM tags t WHERE t.ledger_id = ? ORDER BY cnt DESC, t.id`,
    ledgerId
  );
  res.render('tags', { title: '标签管理', activeNav: 'tags', tags });
});

router.post('/tags', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const name = String(req.body.name || '').trim();
  if (!name) { res.flash('error', '请填写标签名'); return res.redirect('/tags'); }
  if (get('SELECT id FROM tags WHERE ledger_id = ? AND name = ?', ledgerId, name)) {
    res.flash('error', '标签已存在'); return res.redirect('/tags');
  }
  run('INSERT INTO tags (ledger_id, name, color) VALUES (?,?,?)', ledgerId, name.slice(0, 20), u.safeColor(req.body.color, u.colorFor(name)));
  res.flash('success', '标签已创建');
  res.redirect('/tags');
});

router.post('/tags/:id', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  run('UPDATE tags SET name = ?, color = ? WHERE id = ? AND ledger_id = ?',
    String(req.body.name || '').slice(0, 20), u.safeColor(req.body.color, '#4f7cff'), id, ledgerId);
  res.flash('success', '标签已更新');
  res.redirect('/tags');
});

router.post('/tags/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  // 先确认标签属于当前账本：否则第一条 DELETE 会把别的账本里这个标签的流水关联一并清掉
  const tag = get('SELECT id FROM tags WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!tag) { res.flash('error', '标签不存在'); return res.redirect('/tags'); }
  run('DELETE FROM transaction_tags WHERE tag_id = ?', tag.id);
  run('DELETE FROM tags WHERE id = ? AND ledger_id = ?', tag.id, ledgerId);
  res.flash('success', '标签已删除');
  res.redirect('/tags');
});

module.exports = router;
