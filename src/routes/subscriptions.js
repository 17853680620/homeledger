'use strict';
/**
 * 订阅扣费：列表 / 新建 / 编辑 / 暂停 / 取消 / 立即扣费 / 跳过本期 / 删除
 */
const express = require('express');
const { get, run, nowStr, todayStr } = require('../db');
const auth = require('../lib/auth');
const fd = require('../lib/formdata');
const u = require('../lib/util');
const subs = require('../lib/subscriptions');
const txn = require('../lib/txn');

const router = express.Router();

/**
 * 常用订阅服务快选（点一下自动带出名称 / 图标 / 计费周期）。
 * 按类别分组：40 多个按钮一长串排下来不好找；不在列表里的服务直接手填名称即可。
 */
const PRESET_GROUPS = [
  { title: '视频影音', items: [
    { name: '爱奇艺', icon: '📺', cycle: 'monthly' },
    { name: '腾讯视频', icon: '📺', cycle: 'monthly' },
    { name: '优酷', icon: '📺', cycle: 'monthly' },
    { name: '芒果TV', icon: '📺', cycle: 'monthly' },
    { name: 'B站大会员', icon: '📺', cycle: 'monthly' },
    { name: 'Netflix', icon: '🎬', cycle: 'monthly' },
    { name: 'YouTube Premium', icon: '▶️', cycle: 'monthly' },
    { name: 'Disney+', icon: '🎬', cycle: 'monthly' },
    { name: 'Spotify', icon: '🎵', cycle: 'monthly' },
    { name: '网易云音乐', icon: '🎵', cycle: 'monthly' },
    { name: 'QQ音乐', icon: '🎵', cycle: 'monthly' },
    { name: 'Apple Music', icon: '🎵', cycle: 'monthly' },
  ] },
  { title: '云盘与办公', items: [
    { name: 'iCloud+', icon: '☁️', cycle: 'monthly' },
    { name: '百度网盘', icon: '🗂️', cycle: 'yearly' },
    { name: '阿里云盘', icon: '☁️', cycle: 'monthly' },
    { name: 'Google One', icon: '☁️', cycle: 'monthly' },
    { name: 'Dropbox', icon: '☁️', cycle: 'monthly' },
    { name: '1Password', icon: '🔐', cycle: 'yearly' },
    { name: 'Notion', icon: '📝', cycle: 'monthly' },
    { name: 'WPS 会员', icon: '📄', cycle: 'yearly' },
    { name: 'Office 365', icon: '📄', cycle: 'yearly' },
    { name: 'Adobe 全家桶', icon: '🎨', cycle: 'yearly' },
  ] },
  { title: 'AI 工具', items: [
    { name: 'ChatGPT Plus', icon: '🤖', cycle: 'monthly' },
    { name: 'Claude Pro', icon: '🤖', cycle: 'monthly' },
    { name: 'Gemini Advanced', icon: '🤖', cycle: 'monthly' },
    { name: 'GitHub Copilot', icon: '🤖', cycle: 'monthly' },
    { name: 'Midjourney', icon: '🎨', cycle: 'monthly' },
    { name: '通义千问', icon: '🤖', cycle: 'monthly' },
  ] },
  { title: '游戏', items: [
    { name: 'PlayStation Plus', icon: '🎮', cycle: 'monthly' },
    { name: 'Xbox Game Pass', icon: '🎮', cycle: 'monthly' },
    { name: 'Nintendo Switch Online', icon: '🎮', cycle: 'yearly' },
  ] },
  { title: '生活会员', items: [
    { name: '京东 PLUS', icon: '🛒', cycle: 'yearly' },
    { name: '淘宝 88VIP', icon: '🛒', cycle: 'yearly' },
    { name: '美团神会员', icon: '🛵', cycle: 'monthly' },
    { name: '饿了么会员', icon: '🛵', cycle: 'monthly' },
    { name: 'Keep 会员', icon: '🏃', cycle: 'monthly' },
    { name: '喜马拉雅', icon: '🎧', cycle: 'monthly' },
    { name: '得到', icon: '📚', cycle: 'yearly' },
    { name: '知乎盐选', icon: '📚', cycle: 'monthly' },
    { name: 'Apple One', icon: '🍎', cycle: 'monthly' },
  ] },
  { title: '网站与服务器', items: [
    { name: '域名 / 服务器', icon: '🌐', cycle: 'yearly' },
    { name: '云服务器', icon: '🖥️', cycle: 'monthly' },
  ] },
];

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 表单 → 订阅字段 */
function readForm(body, userId, ledgerId) {
  const name = String(body.name || '').trim();
  // 负数与超大值不能落库：原来 Math.abs 会把 -9.99 悄悄记成 9.99，1e22 直接存成 REAL
  const amount = u.positiveCents(body.amount) ?? 0;
  const cycle = subs.cycleOf(body.cycle);
  const cycleN = Math.max(1, Math.min(12, Number(body.cycle_n) || 1));
  const anchorDay = Math.max(1, Math.min(31, Number(body.anchor_day) || Number(todayStr().slice(8, 10))));
  const anchorMonth = body.anchor_month ? Math.max(1, Math.min(12, Number(body.anchor_month))) : null;
  const trialEnds = DAY_RE.test(String(body.trial_ends_on || '')) ? body.trial_ends_on : null;
  const status = ['trial', 'active', 'paused'].includes(body.status) ? body.status : 'active';

  // 首次扣费日：填了就用，填的日期已过则按周期顺延；试用中且未填则默认试用结束日
  let next = DAY_RE.test(String(body.next_charge_at || '')) ? body.next_charge_at : '';
  if (!next && trialEnds) next = trialEnds;
  if (!next) next = todayStr();
  let guard = 0;
  while (next < todayStr() && guard++ < 500) next = subs.advance(next, { cycle, cycle_n: cycleN, anchor_day: anchorDay });

  return {
    name: name.slice(0, 40),
    icon: u.safeIcon(body.icon, '🧾'),
    plan: body.plan ? String(body.plan).slice(0, 40) : null,
    // 只放行 http(s)，避免 javascript: 之类的伪协议出现在「管理页」链接里
    vendor_url: u.safeUrl(body.vendor_url),
    amount_cents: amount,
    // 表单没选币种时按本位币：默认成外币的话，这条订阅一扣费就会被外币门禁拒绝
    currency: String(body.currency || txn.baseCurrency()).toUpperCase().slice(0, 8),
    cycle, cycle_n: cycleN,
    anchor_month: anchorMonth, anchor_day: anchorDay,
    // 扣费账户与分类只接受本账本（或系统内置）的，避免挂到别的账本数据上
    account_id: txn.pickAccount(ledgerId, body.account_id),
    category_id: txn.pickCategory(ledgerId, body.category_id),
    auto_renew: body.auto_renew ? 1 : 0,
    trial_ends_on: trialEnds,
    next_charge_at: next,
    reminder_days: Math.max(0, Math.min(60, Number(body.reminder_days ?? 3) || 0)),
    status,
    note: body.note ? String(body.note).slice(0, 200) : null,
    created_by_user_id: userId,
  };
}

/* ---------------------------------- 列表 ---------------------------------- */

router.get('/subscriptions', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  const sums = subs.overview(ledgerId);
  res.render('subscriptions', {
    title: '订阅扣费', activeNav: 'subscriptions',
    sums, presetGroups: PRESET_GROUPS, today: todayStr(),
    form: fd.txFormData(ledgerId, req.session.userId),
    edit: null,
  });
});

/* --------------------------------- 编辑页 --------------------------------- */

router.get('/subscriptions/:id/edit', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const row = get('SELECT * FROM subscriptions WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (!row) { res.flash('error', '订阅不存在'); return res.redirect('/subscriptions'); }
  const sums = subs.overview(ledgerId);
  res.render('subscriptions', {
    title: '编辑订阅', activeNav: 'subscriptions',
    sums, presetGroups: PRESET_GROUPS, today: todayStr(),
    form: fd.txFormData(ledgerId, req.session.userId),
    edit: subs.decorate(row),
    history: subs.chargesOf(ledgerId, row.id),
  });
});

/* ---------------------------------- 新建 ---------------------------------- */

router.post('/subscriptions', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const d = readForm(req.body, req.session.userId, ledgerId);
  if (!d.name) { res.flash('error', '请填写订阅名称'); return res.redirect('/subscriptions'); }
  if (!d.amount_cents) { res.flash('error', '请填写每期扣费金额'); return res.redirect('/subscriptions'); }
  // 开了自动续费就必须有扣费账户：自动扣费绕过内核直接写表，没账户会生成「无账户流水」——
  // 钱进了收支报表，任何账户余额都不动，而且不报错
  if (d.auto_renew && !d.account_id) {
    res.flash('error', '开了「到期自动记账」就必须选扣费账户：没选的话，扣出来的流水不会改变任何账户余额');
    return res.redirect('/subscriptions');
  }
  run(
    `INSERT INTO subscriptions (ledger_id, name, icon, plan, vendor_url, amount_cents, currency, cycle, cycle_n,
      anchor_month, anchor_day, account_id, category_id, auto_renew, trial_ends_on, next_charge_at,
      reminder_days, status, note, created_by_user_id, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ledgerId, d.name, d.icon, d.plan, d.vendor_url, d.amount_cents, d.currency, d.cycle, d.cycle_n,
    d.anchor_month, d.anchor_day, d.account_id, d.category_id, d.auto_renew, d.trial_ends_on, d.next_charge_at,
    d.reminder_days, d.status, d.note, d.created_by_user_id, nowStr()
  );
  auth.audit(req, 'subscription.create', { entity: 'subscription', ledgerId, detail: d.name });
  res.flash('success', `订阅「${d.name}」已添加，下次扣费 ${d.next_charge_at}` + (d.auto_renew ? '（到期自动记账）' : '（仅提醒，不自动记账）'));
  res.redirect('/subscriptions');
});

/* ---------------------------------- 更新 ---------------------------------- */

router.post('/subscriptions/:id', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const old = get('SELECT * FROM subscriptions WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!old) { res.flash('error', '订阅不存在'); return res.redirect('/subscriptions'); }
  const d = readForm(req.body, req.session.userId, ledgerId);
  if (!d.name || !d.amount_cents) { res.flash('error', '名称与金额不能为空'); return res.redirect(`/subscriptions/${id}/edit`); }
  if (d.auto_renew && !d.account_id) {
    res.flash('error', '开了「到期自动记账」就必须选扣费账户：没选的话，扣出来的流水不会改变任何账户余额');
    return res.redirect(`/subscriptions/${id}/edit`);
  }
  run(
    `UPDATE subscriptions SET name=?, icon=?, plan=?, vendor_url=?, amount_cents=?, currency=?, cycle=?, cycle_n=?,
      anchor_month=?, anchor_day=?, account_id=?, category_id=?, auto_renew=?, trial_ends_on=?, next_charge_at=?,
      reminder_days=?, status=?, note=? WHERE id=? AND ledger_id=?`,
    d.name, d.icon, d.plan, d.vendor_url, d.amount_cents, d.currency, d.cycle, d.cycle_n,
    d.anchor_month, d.anchor_day, d.account_id, d.category_id, d.auto_renew, d.trial_ends_on, d.next_charge_at,
    d.reminder_days, d.status, d.note, id, ledgerId
  );
  auth.audit(req, 'subscription.update', { entity: 'subscription', entityId: id, ledgerId, detail: d.name });
  res.flash('success', '订阅已更新');
  res.redirect('/subscriptions');
});

/* ------------------------------- 立即扣费一期 ------------------------------ */

router.post('/subscriptions/:id/charge', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const sub = get('SELECT * FROM subscriptions WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (!sub) { res.flash('error', '订阅不存在'); return res.redirect('/subscriptions'); }
  let txnId;
  try {
    txnId = subs.charge(sub, req.session.userId, { date: DAY_RE.test(String(req.body.date || '')) ? req.body.date : todayStr() });
  } catch (e) {
    // 外币订阅无法折算入账：把原因说给用户听，不要让页面 500
    res.flash('error', e.message);
    return res.redirect('/subscriptions');
  }
  if (!txnId) { res.flash('error', '金额为 0，无法记账'); return res.redirect('/subscriptions'); }
  require('../db').recalcBalances(ledgerId);
  auth.audit(req, 'subscription.charge', { entity: 'subscription', entityId: sub.id, ledgerId, detail: String(sub.amount_cents) });
  res.flash('success', `已记一笔订阅扣费 ${u.money(sub.amount_cents)}，下次扣费日已顺延`);
  res.redirect('/subscriptions');
});

/* -------------------------------- 跳过本期 --------------------------------- */

router.post('/subscriptions/:id/skip', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const sub = get('SELECT * FROM subscriptions WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (!sub) { res.flash('error', '订阅不存在'); return res.redirect('/subscriptions'); }
  const next = subs.advance(sub.next_charge_at, sub);
  run('UPDATE subscriptions SET next_charge_at = ? WHERE id = ?', next, sub.id);
  res.flash('success', `已跳过本期，下次扣费顺延至 ${next}`);
  res.redirect('/subscriptions');
});

/* ------------------------------ 暂停 / 恢复 -------------------------------- */

router.post('/subscriptions/:id/toggle', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const sub = get('SELECT * FROM subscriptions WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (!sub) { res.flash('error', '订阅不存在'); return res.redirect('/subscriptions'); }
  const today = todayStr();
  // 恢复时把已过期的扣费日顺延到未来：否则定时任务会一次性补扣最多 6 期
  let next = sub.next_charge_at;
  for (let guard = 0; next <= today && guard < 500; guard++) next = subs.advance(next, sub);
  // 试用期还没结束的订阅，恢复后仍是「试用中」，不能直接变成生效
  const back = sub.status === 'paused' || sub.status === 'canceled';
  const restored = back && sub.trial_ends_on && sub.trial_ends_on >= today ? 'trial' : 'active';
  run(
    'UPDATE subscriptions SET status = ?, next_charge_at = ?, canceled_at = ? WHERE id = ?',
    back ? restored : 'paused', back ? next : sub.next_charge_at, back ? null : sub.canceled_at, sub.id
  );
  res.flash('success', back
    ? `「${sub.name}」已恢复订阅，下次扣费 ${next}`
    : `「${sub.name}」已暂停，不再自动扣费`);
  res.redirect('/subscriptions');
});

/* --------------------------------- 取消订阅 -------------------------------- */

router.post('/subscriptions/:id/cancel', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const sub = get('SELECT * FROM subscriptions WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (!sub) { res.flash('error', '订阅不存在'); return res.redirect('/subscriptions'); }
  run("UPDATE subscriptions SET status = 'canceled', canceled_at = ? WHERE id = ?", nowStr(), sub.id);
  auth.audit(req, 'subscription.cancel', { entity: 'subscription', entityId: sub.id, ledgerId, detail: sub.name });
  res.flash('success', `「${sub.name}」已标记为取消，历史扣费记录保留`);
  res.redirect('/subscriptions');
});

/* ---------------------------------- 删除 ---------------------------------- */

router.post('/subscriptions/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const sub = get('SELECT * FROM subscriptions WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (!sub) { res.flash('error', '订阅不存在'); return res.redirect('/subscriptions'); }
  run('DELETE FROM subscriptions WHERE id = ? AND ledger_id = ?', sub.id, ledgerId);
  auth.audit(req, 'subscription.delete', { entity: 'subscription', entityId: sub.id, ledgerId, detail: sub.name });
  res.flash('success', '订阅已删除（已生成的流水不受影响）');
  res.redirect('/subscriptions');
});

module.exports = router;
