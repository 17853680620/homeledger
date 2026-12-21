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

/* ---------------------------------- 列表 ---------------------------------- */

router.get('/subscriptions', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  const sums = subs.overview(ledgerId);
  res.render('subscriptions', {
    title: '订阅扣费', activeNav: 'subscriptions',
    sums, presetGroups: PRESET_GROUPS, today: todayStr(),
    // 积压清单：扣费日已过但还没记账的订阅（口径与 lib/subscriptions.runDue 一致）
    backlog: subs.backlog(ledgerId), catchupMax: subs.MAX_CATCHUP,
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
    backlog: subs.backlog(ledgerId), catchupMax: subs.MAX_CATCHUP,
    form: fd.txFormData(ledgerId, req.session.userId),
    edit: subs.decorate(row),
    history: subs.chargesOf(ledgerId, row.id),
  });
});

/* ---------------------------------- 新建 ---------------------------------- */

router.post('/subscriptions', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  try {
    const d = subs.createSubscription(ledgerId, req.body, req.session.userId);
    auth.audit(req, 'subscription.create', { entity: 'subscription', ledgerId, detail: d.name });
    res.flash('success', `订阅「${d.name}」已添加，下次扣费 ${d.next_charge_at}` + (d.auto_renew ? '（到期自动记账）' : '（仅提醒，不自动记账）'));
  } catch (e) {
    res.flash('error', e.message);
  }
  res.redirect('/subscriptions');
});

/* ---------------------------------- 更新 ---------------------------------- */

router.post('/subscriptions/:id', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const old = get('SELECT * FROM subscriptions WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!old) { res.flash('error', '订阅不存在'); return res.redirect('/subscriptions'); }
  const d = subs.buildSubscription(req.body, req.session.userId, ledgerId);
  if (!d.name || !d.amount_cents) { res.flash('error', '名称与金额不能为空'); return res.redirect(`/subscriptions/${id}/edit`); }
  if (d.auto_renew && !d.account_id) {
    res.flash('error', '开了「到期自动记账」就必须选扣费账户：没选的话，扣出来的流水不会改变任何账户余额');
    return res.redirect(`/subscriptions/${id}/edit`);
  }
  // 状态：显式提交了合法值就用它，没提交（或提交了非法值）就保留原值。
  // 原来一律走 buildSubscription 的缺省（不是 trial/active/paused 就当 active），只改个备注也会把
  // 「已暂停 / 已取消」的订阅悄悄改回生效、重新进扣费调度。编辑表单的 status 下拉已含「已取消」，
  // 已取消的订阅打开编辑页会提交 canceled；其它调用方不传 status 时这里兜住
  const status = ['trial', 'active', 'paused', 'canceled'].includes(req.body.status) ? req.body.status : old.status;
  run(
    `UPDATE subscriptions SET name=?, icon=?, plan=?, vendor_url=?, amount_cents=?, currency=?, cycle=?, cycle_n=?,
      anchor_month=?, anchor_day=?, account_id=?, category_id=?, auto_renew=?, trial_ends_on=?, next_charge_at=?,
      reminder_days=?, status=?, note=? WHERE id=? AND ledger_id=?`,
    d.name, d.icon, d.plan, d.vendor_url, d.amount_cents, d.currency, d.cycle, d.cycle_n,
    d.anchor_month, d.anchor_day, d.account_id, d.category_id, d.auto_renew, d.trial_ends_on, d.next_charge_at,
    d.reminder_days, status, d.note, id, ledgerId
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
  const today = todayStr();
  // 积压清单的「补记一期」会带上最早那期的计划扣费日：只认这个值。
  // 页面打开后后台可能已经自动补记过（next_charge_at 变了），再按旧日期补会重复扣一期，还会把扣费日改回过去
  const rawDate = String(req.body.date || '').trim();
  const due = String(sub.next_charge_at || '').slice(0, 10);
  let date = today;
  if (rawDate) {
    if (!subs.DAY_RE.test(rawDate) || rawDate !== due || due > today) {
      res.flash('error', '这条订阅的扣费日已经变了（后台可能已经自动补记），请刷新页面后重新操作');
      return res.redirect('/subscriptions');
    }
    date = rawDate;
  }
  let txnId;
  try {
    txnId = subs.charge(sub, req.session.userId, { date });
  } catch (e) {
    // 外币订阅无法折算入账：把原因说给用户听，不要让页面 500
    res.flash('error', e.message);
    return res.redirect('/subscriptions');
  }
  if (!txnId) { res.flash('error', '金额为 0，无法记账'); return res.redirect('/subscriptions'); }
  require('../db').recalcBalances(ledgerId);
  auth.audit(req, 'subscription.charge', { entity: 'subscription', entityId: sub.id, ledgerId, detail: String(sub.amount_cents) });
  if (rawDate) {
    // 补记一期：把还剩几期说清楚，别让剩下的积压悄悄消失
    const left = subs.dueDates(get('SELECT * FROM subscriptions WHERE id = ?', sub.id), today).length;
    res.flash('success', `已补记 ${date} 这一期（${u.money(sub.amount_cents, sub.currency)}）`
      + (left ? `，还剩 ${left} 期未处理` : '，积压已清空'));
  } else {
    res.flash('success', `已记一笔订阅扣费 ${u.money(sub.amount_cents)}，下次扣费日已顺延`);
  }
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
