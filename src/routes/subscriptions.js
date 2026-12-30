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
const { failFlash, failSystem } = require('../lib/route-fail');
const domainErrors = require('../lib/errors');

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

/**
 * 订阅编辑表单的整表乐观锁签名。**不含 next_charge_at** —— 后台调度器会自动推进扣费日，
 * 那一道由路由里的 expect_next 专门守（报错文案更准）；算进签名的话每次自动扣费都会让已打开的编辑页失效。
 */
const subSig = (row) => auth.signState('subscription', [
  row.id, row.name, row.icon, row.plan, row.vendor_url, row.amount_cents, row.currency, row.cycle, row.cycle_n,
  row.anchor_month, row.anchor_day, row.account_id, row.category_id, row.auto_renew,
  row.trial_ends_on, row.reminder_days, row.status, row.note,
]);

/** 校验失败时把提交上来的值原样回填：金额保留用户输入的原文（amount_raw），其余按表单字段名原样给 */
function echoSub(body) {
  return {
    icon: u.clip(body.icon, 8), name: u.clip(body.name, 60), plan: u.clip(body.plan, 60),
    amount_raw: u.clip(body.amount, 32) ?? '',
    amount_cents: u.parseAmountToCents(body.amount || '') || 0,
    currency: body.currency, cycle: body.cycle, cycle_n: body.cycle_n,
    anchor_day: body.anchor_day, anchor_month: body.anchor_month,
    account_id: body.account_id, category_id: body.category_id,
    reminder_days: body.reminder_days, next_charge_at: u.clip(body.next_charge_at, 32),
    trial_ends_on: u.clip(body.trial_ends_on, 32), vendor_url: u.clip(body.vendor_url, 200), note: u.clip(body.note, 200),
    auto_renew: body.auto_renew ? 1 : 0, status: body.status,
    // 同周期账单：隐藏域必须渲染提交上来的那份，不能渲染用户可改的 next_charge_at
    expect_next: u.clip(body.expect_next, 32) || '',
  };
}

/** 列表 / 编辑共用的渲染；校验失败时也走这里（原来 flash + 重定向，填好的十几项全丢） */
function renderSubsPage(req, res, { edit = null, draft = null, error = '', history = null, errorFields = '' } = {}) {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  res.render('subscriptions', {
    title: edit ? '编辑订阅' : '订阅扣费', activeNav: 'subscriptions',
    sums: subs.overview(ledgerId), presetGroups: PRESET_GROUPS, today: todayStr(),
    // 积压清单：扣费日已过但还没记账的订阅（口径与 lib/subscriptions.runDue 一致）
    backlog: subs.backlog(ledgerId), catchupMax: subs.MAX_CATCHUP,
    form: fd.txFormData(ledgerId),
    edit, draft, error, history, errorFields,
  });
}

/* ---------------------------------- 列表 ---------------------------------- */

router.get('/subscriptions', auth.requireLogin, (req, res) => {
  renderSubsPage(req, res);
});

/* --------------------------------- 编辑页 --------------------------------- */

router.get('/subscriptions/:id/edit', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const row = get('SELECT * FROM subscriptions WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (!row) { res.flash('error', '订阅不存在'); return res.redirect('/subscriptions'); }
  // 引用了已停用 / 已删除的账户或分类时，下拉里没有它：把当前值的名字一起给页面渲染成「（当前值）」兜底选项。
  // 不给的话浏览器会提交下拉里的第一个选项，保存后扣费账户被静默换掉（分类同理）。
  const accName = row.account_id ? (get('SELECT name FROM accounts WHERE id = ?', row.account_id) || {}).name : null;
  const catName = row.category_id ? (get('SELECT name FROM categories WHERE id = ?', row.category_id) || {}).name : null;
  renderSubsPage(req, res, {
    edit: { ...subs.decorate(row), account_name: accName || null, category_name: catName || null, sig: subSig(row) },
    history: subs.chargesOf(ledgerId, row.id),
  });
});

/* ---------------------------------- 新建 ---------------------------------- */

router.post('/subscriptions', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  try {
    const d = subs.createSubscription(ledgerId, req.body, req.session.userId);
    auth.audit(req, 'subscription.create', { entity: 'subscription', ledgerId, detail: d.name });
    // 外币订阅永远不会自动扣费（内核要求真实汇率，订阅表没有汇率字段）：成功提示不能承诺「到期自动记账」，
    // 否则用户以为配好了，等到期才发现只有一条提醒（积压清单里才有解释）
    const isFx = String(d.currency || '').toUpperCase() !== String(txn.baseCurrency()).toUpperCase();
    res.flash('success', `订阅「${d.name}」已添加，下次扣费 ${d.next_charge_at}` + (isFx
      ? '（外币：不会自动记账，到期只提醒，请手动记一笔带汇率的流水）'
      : (d.auto_renew ? '（到期自动记账）' : '（仅提醒，不自动记账）')));
    return res.redirect('/subscriptions');
  } catch (e) {
    if (failSystem(req, res, '创建订阅', e)) return;
    res.status(400);
    return renderSubsPage(req, res, { draft: echoSub(req.body), error: u.userMessage(e, '创建订阅失败，请稍后重试'), errorFields: domainErrors.fieldOf(e) });
  }
});

/* ---------------------------------- 更新 ---------------------------------- */

router.get('/subscriptions/:id', auth.requireLogin, (req, res) => res.redirect(`/subscriptions/${req.params.id}/edit`));

router.post('/subscriptions/:id', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const cur = get('SELECT * FROM subscriptions WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!cur) {
    res.flash('error', '订阅不存在');
    return res.redirect('/subscriptions');
  }
  // 整表覆盖：另一个标签页改了名称 / 金额 / 周期时，后保存的会把先保存的静默改回去
  if (req.body.expect_sig !== undefined && String(req.body.expect_sig) !== subSig(cur)) {
    res.flash('error', '这条订阅在别处被改过（另一个标签页，或刚保存过一次）：请刷新页面后重新修改');
    return res.redirect(`/subscriptions/${id}/edit`);
  }
  // 页面打开后调度器可能已经自动扣过一期：表单里的扣费日是旧的，原样写回去会把刚扣的那期盖掉（下一轮再扣一次）
  const expectNext = String(req.body.expect_next || '').trim().slice(0, 10);
  if (expectNext && expectNext !== String(cur.next_charge_at || '').slice(0, 10)) {
    res.flash('error', '这条订阅的扣费日已经变了（后台刚自动扣过一期），请刷新页面后再保存');
    return res.redirect(`/subscriptions/${id}/edit`);
  }
  try {
    // 勾选框不勾就不提交：显式补成 0，lib 里 undefined 是「保持原值」
    const d = subs.updateSubscription(ledgerId, id, { ...req.body, auto_renew: req.body.auto_renew ? 1 : 0 }, req.session.userId);
    auth.audit(req, 'subscription.update', { entity: 'subscription', entityId: id, ledgerId, detail: d.name });
    res.flash('success', '订阅已更新');
    return res.redirect('/subscriptions');
  } catch (e) {
    // 校验失败原样回填（不 flash + 重定向）：签名保留**提交上来的**那份，改完再点保存不会被误判成「别处改过」
    if (failSystem(req, res, '更新订阅', e)) return;
    res.status(400);
    // 名字查询必须收口到本账本（分类还要放行内置的 ledger_id IS NULL）
    const accName = req.body.account_id
      ? (get('SELECT name FROM accounts WHERE id = ? AND ledger_id = ?', Number(req.body.account_id), ledgerId) || {}).name : null;
    const catName = req.body.category_id
      ? (get('SELECT name FROM categories WHERE id = ? AND (ledger_id IS NULL OR ledger_id = ?)', Number(req.body.category_id), ledgerId) || {}).name : null;
    return renderSubsPage(req, res, {
      edit: {
        ...echoSub(req.body), id, account_name: accName || null, category_name: catName || null,
        sig: String(req.body.expect_sig || '') || undefined,
      },
      error: u.userMessage(e, '更新订阅失败，请稍后重试'), errorFields: domainErrors.fieldOf(e),
      history: subs.chargesOf(ledgerId, id),
    });
  }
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
  // 「立即扣费」原来没有任何防重入：网络重放、后退重提、两个标签页各点一次，都会连扣两期。
  // 页面带上打开时的扣费日，提交时与库里不一致就说明状态已经变了，直接拒绝。
  const expectNext = String(req.body.expect_next || '').trim().slice(0, 10);
  if (expectNext && expectNext !== due) {
    res.flash('error', '这条订阅的扣费日已经变了（可能刚扣过一次，或后台已自动补记），请刷新页面后再操作');
    return res.redirect('/subscriptions');
  }
  let date = today;
  // 卡片上的「立即扣费一期」不带日期：已过期的订阅要按**最早那期**补记（与积压清单的「补记一期」同一路径）。
  // 原来一律按今天入账、扣费日却从库里那期推进 —— 扣费日仍停在过去，调度器会把剩下的期数照扣，
  // 同一期变成「今天一笔 + 计划日一笔」，而 flash 还说「下次扣费日已顺延」。
  const overdue = !rawDate && !!due && due < today;
  if (rawDate) {
    if (!subs.DAY_RE.test(rawDate) || rawDate !== due || due > today) {
      res.flash('error', '这条订阅的扣费日已经变了（后台可能已经自动补记），请刷新页面后重新操作');
      return res.redirect('/subscriptions');
    }
    date = rawDate;
  } else if (overdue) {
    date = due;
  }
  let txnId;
  try {
    txnId = subs.charge(sub, req.session.userId, { date });
  } catch (e) {
    // 外币订阅无法折算入账：把原因说给用户听，不要让页面 500
    failFlash(req, res, '订阅立即扣费', e);
    return res.redirect('/subscriptions');
  }
  if (!txnId) { res.flash('error', '金额为 0，无法记账'); return res.redirect('/subscriptions'); }
  // 余额重算已经在 subs.charge 里做过（失败只留痕不抛错）：这里再裸调一次既是第二遍整账全表重扫，
  // 又会在流水已入库之后把整个请求打成 500
  auth.audit(req, 'subscription.charge', { entity: 'subscription', entityId: sub.id, ledgerId, detail: String(sub.amount_cents) });
  if (rawDate || overdue) {
    // 补记一期：把还剩几期说清楚，别让剩下的积压悄悄消失
    const left = subs.dueDates(get('SELECT * FROM subscriptions WHERE id = ?', sub.id), today).length;
    res.flash('success', `已补记 ${date} 这一期（${u.money(sub.amount_cents, sub.currency)}）`
      + (left ? `，还剩 ${left} 期未处理` : '，积压已清空'));
  } else {
    // 自动扣费只对本位币订阅生效（外币订阅不自动扣），所以这里的金额就是本位币
    res.flash('success', `已记一笔订阅扣费 ${u.money(sub.amount_cents, txn.baseCurrency())}，下次扣费日已顺延`);
  }
  res.redirect('/subscriptions');
});

/* -------------------------------- 跳过本期 --------------------------------- */

router.post('/subscriptions/:id/skip', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const sub = get('SELECT * FROM subscriptions WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (!sub) { res.flash('error', '订阅不存在'); return res.redirect('/subscriptions'); }
  const next = subs.advance(sub.next_charge_at, sub);
  // 乐观守卫：扣费日必须还是读到的那个，不一致就拒绝。作用范围同 charge：
  // 单进程同步 DB 下 HTTP 请求是串行的，用户点两次仍会跳两期（预期行为），
  // 它防的是同一请求内的重入与未来异步化 / 多进程后的真并发。
  const moved = run('UPDATE subscriptions SET next_charge_at = ? WHERE id = ? AND next_charge_at = ?', next, sub.id, sub.next_charge_at).changes;
  if (!moved) {
    res.flash('error', '这条订阅的扣费日刚被改过（可能双击或另一个标签页操作），请刷新后重试');
    return res.redirect('/subscriptions');
  }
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
  // 乐观守卫：状态与扣费日必须还是读到的那个，不一致就拒绝（作用范围同 skip / charge：
  // 单进程同步 DB 下 HTTP 请求串行，挡不住用户点两次，防的是同一请求内的重入与未来真并发）
  const moved = run(
    'UPDATE subscriptions SET status = ?, next_charge_at = ?, canceled_at = ? WHERE id = ? AND status = ? AND next_charge_at = ?',
    back ? restored : 'paused', back ? next : sub.next_charge_at, back ? null : sub.canceled_at, sub.id, sub.status, sub.next_charge_at
  ).changes;
  if (!moved) {
    res.flash('error', '这条订阅的状态刚被改过（可能双击或另一个标签页操作），请刷新后重试');
    return res.redirect('/subscriptions');
  }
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
  const deleted = subs.deleteSubscription(ledgerId, Number(req.params.id));
  if (!deleted) { res.flash('error', '订阅不存在'); return res.redirect('/subscriptions'); }
  auth.audit(req, 'subscription.delete', { entity: 'subscription', entityId: deleted.id, ledgerId, detail: deleted.name });
  res.flash('success', '订阅已删除（已生成的流水不受影响）');
  res.redirect('/subscriptions');
});

module.exports = router;
