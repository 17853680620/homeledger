'use strict';
/** 首页仪表盘 / 记账日历 / 搜索 / 通知中心 */
const express = require('express');
const { all, get, run, todayStr } = require('../db');
const auth = require('../lib/auth');
const txn = require('../lib/txn');
const fd = require('../lib/formdata');
const u = require('../lib/util');
const { budgetPeriodRange, budgetUsedInRange } = require('../lib/scheduler');

const router = express.Router();

/**
 * 月份参数必须真实存在：2026-13 / 2026-00 会被 \d{2} 放行，然后星期错位、
 * 热力图算出 NaN（viewBox="0 0 518 NaN"，整张图不渲染）。与报表页同一口径。
 */
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** 查询参数取第一个（重复参数 `?month=a&month=b` 原来被 String() 拼成 "a,b" 直接判非法）：与明细页同一口径。 */
const firstParam = (v) => (Array.isArray(v) ? String(v[0] ?? '') : String(v ?? ''));

/* -------------------------------- 首页仪表盘 ------------------------------- */

router.get('/', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) {
    return res.render('no-ledger', { title: '开始使用', activeNav: 'home' });
  }
  const ledgerId = Number(ledger.id);
  // 写法不对时要说出来：原来静默退回本月，用户以为看到的是自己选的那个月（合计全错）
  const rawMonth = firstParam(req.query.month);
  const monthOk = MONTH_RE.test(rawMonth);
  const month = monthOk ? rawMonth : monthOfToday();
  const range = { start: `${month}-01`, end: `${month}-31` };

  const cur = txn.summary(ledgerId, range.start, range.end);
  const prevMonth = u.addMonths(month, -1);
  // 环比要比「同期」：本月还没过完时拿整月和上月整月比，涨跌全是「少记了几天」造成的
  // （29 号看本月会显示「环比上月 ↓ 40%」，月初看又是「↑ 300%」）。残月时上月也只取到同一天号，
  // 上月天数不够就夹到月末。视图据此把文案换成「环比上月同期（1~N 日）」。
  const today = todayStr();
  const todayDay = Number(today.slice(8, 10));
  const prevPartial = month === today.slice(0, 7) && todayDay < u.daysInMonth(month);
  const prevEnd = prevPartial
    ? `${prevMonth}-${String(Math.min(todayDay, u.daysInMonth(prevMonth))).padStart(2, '0')}`
    : `${prevMonth}-31`;
  const prev = txn.summary(ledgerId, `${prevMonth}-01`, prevEnd);

  const trend = txn.monthlyTrend(ledgerId, 6);
  const cats = txn.categoryBreakdown(ledgerId, range.start, range.end, 'expense');
  const overview = txn.accountOverview(ledgerId);

  const budgets = all(
    `SELECT b.*, c.name AS category_name, c.icon AS category_icon, a.name AS account_name FROM budgets b
     LEFT JOIN categories c ON c.id = b.category_id LEFT JOIN accounts a ON a.id = b.account_id
     WHERE b.ledger_id = ? AND b.is_active = 1 ORDER BY b.id LIMIT 4`,
    ledgerId
  ).map((b) => {
    const r = budgetPeriodRange(b, new Date());
    const used = budgetUsedInRange(b, r.start, r.end);
    return { ...b, used, ratio: b.amount_cents > 0 ? (used / Number(b.amount_cents)) * 100 : 0, rangeLabel: r.label };
  });

  // 只要 8 行：走 listRecent，不跑 listTransactions 的 count + sum（那是整本账扫一遍，20 万行约 216ms）
  // 条数抽成常量并传给视图：列表里「最近 8 条」的口径标签要跟实际条数一致（首页没有分页，
  // 日合计标签不能写「跨页」）
  const RECENT_LIMIT = 8;
  const recent = txn.listRecent(ledgerId, RECENT_LIMIT);
  // 按日期分组：最近 8 笔常常跨好几天，原来模板把它们全挂在最新一天的标题下，用户会照着错的日期核对金额。
  // groupByDate 内部会补「关联了几张截图」，不用再单独调一次 attachCounts。
  const recentGroups = txn.groupByDate(recent);
  // 今日速览按全量口径取：原来拉 100 行在视图里累加，当天超过 100 笔（批量导入、开放 API 补记）时
  // 金额与笔数都少算，页面上也没有任何截断提示。listTransactions 的 sum / total 本身就是全量口径。
  const todayAgg = txn.listTransactions(ledgerId, { from: todayStr(), to: todayStr(), pageSize: 1 });
  const todayExpense = Number(todayAgg.sum?.expense || 0);
  const todayCount = Number(todayAgg.total || 0);

  const debts = all(
    "SELECT direction, COUNT(*) AS cnt, COALESCE(SUM(balance_cents),0) AS total FROM debts WHERE ledger_id = ? AND status = 'open' GROUP BY direction",
    ledgerId
  );
  const goals = all("SELECT * FROM goals WHERE ledger_id = ? AND status = 'active' ORDER BY id LIMIT 3", ledgerId);
  const upcoming = all(
    'SELECT * FROM recurring_rules WHERE ledger_id = ? AND is_active = 1 ORDER BY next_run_at LIMIT 4',
    ledgerId
  );
  // 「待报销」只认支出：收入被误标成待报销时不能算进合计（真正报销时内核也只报销支出）
  const pendingReimburse = get(
    `SELECT COUNT(*) AS c, COALESCE(SUM(amount_base_cents),0) AS s FROM transactions
     WHERE ledger_id = ? AND deleted_at IS NULL AND is_reimbursable = 1 AND reimbursed_at IS NULL
       AND type IN (${txn.EXPENSE_TYPES.map(() => '?').join(',')})`,
    ledgerId, ...txn.EXPENSE_TYPES
  );
  const aiReady = require('../lib/ai').isAiUsable();
  const subs = require('../lib/subscriptions').overview(ledgerId);

  res.render('dashboard', {
    title: '总览',
    activeNav: 'home',
    month, monthInvalid: !!rawMonth && !monthOk, rawMonth,
    monthLabel: u.monthLabel(month),
    cur, prev, prevMonth, prevPartial, prevEndDay: prevPartial ? todayDay : null,
    trend,
    // 全量交给视图：环形图与图例必须同一个分母，视图自己切前 8 个并补一个「其余 N 个分类」的桶
    cats,
    overview,
    budgets,
    recentLimit: RECENT_LIMIT,
    recent,
    recentGroups,
    todayExpense,
    todayCount,
    debts,
    goals,
    upcoming,
    pendingReimburse: { count: Number(pendingReimburse?.c || 0), sum: Number(pendingReimburse?.s || 0) },
    subs,
    aiReady,
    // 日均按「已过天数」算：当前月除以今天几号（3 号花 300 → 日均 100，不是 300/31=9.68），
    // 历史月仍是整月天数
    daysForAvg: month === todayStr().slice(0, 7)
      ? Math.max(1, Number(todayStr().slice(8, 10)))
      : u.daysInMonth(month),
    today: todayStr(),
  });
});

function monthOfToday() {
  return todayStr().slice(0, 7);
}

/* --------------------------------- 记账日历 -------------------------------- */

router.get('/calendar', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  // 写法不对时要说出来：原来静默退回本月，用户以为看到的是自己选的那个月（合计全错）
  const rawMonth = firstParam(req.query.month);
  const monthOk = MONTH_RE.test(rawMonth);
  const month = monthOk ? rawMonth : monthOfToday();
  const days = txn.dailyBreakdown(ledgerId, `${month}-01`, `${month}-31`);
  const dayMap = new Map(days.map((d) => [d.date, d]));
  const cells = [];
  const first = u.firstWeekday(month);
  const total = u.daysInMonth(month);
  for (let i = 0; i < first; i++) cells.push(null);
  for (let d = 1; d <= total; d++) {
    const date = `${month}-${u.pad(d)}`;
    const info = dayMap.get(date) || { expense: 0, income: 0, count: 0, date };
    cells.push({ ...info, day: d, date });
  }
  const monthSummary = txn.summary(ledgerId, `${month}-01`, `${month}-31`);
  const maxExpense = days.reduce((m, d) => Math.max(m, Number(d.expense) || 0), 1);
  // 没传 date 时取「所看月份」的一天：原来一律取今天，翻到别的月份时右侧「当天明细」还显示今天，
  // 点「＋ 补记」跳到记一笔页预填的也是今天 —— 想补记上个月的账，结果记到今天去了。
  // 传了 date 也必须是真实存在、且属于所看月份的一天：2026-02-30 会被格式正则放行、
  // JS 解析时静默进位到 3 月 2 日（标题写 2 月 30 日、星期却是 3 月 2 日的）；跨月的 date 会让右侧明细与左边日历对不上。
  const rawDate = firstParam(req.query.date);
  const dateOk = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) && txn.isValidDate(rawDate) && rawDate.startsWith(`${month}-`);
  const selected = dateOk ? rawDate : (month === monthOfToday() ? todayStr() : `${month}-01`);
  const dayList = txn.listTransactions(ledgerId, { from: selected, to: selected, pageSize: 100 });

  res.render('calendar', {
    title: '记账日历', activeNav: 'calendar', month, monthLabel: u.monthLabel(month),
    monthInvalid: !!rawMonth && !monthOk, rawMonth, dateInvalid: !!rawDate && !dateOk, rawDate,
    cells, days, monthSummary, maxExpense, selected,
    // 合计与总数取自查询结果（不受 100 条分页影响）：原来页面只按拿到的 100 行累加，
    // 某天超过 100 笔时右侧「支出 / 收入」会比左边日历格里的当日金额小，且没有任何截断提示
    selectedRows: dayList.rows, selectedSum: dayList.sum, selectedTotal: dayList.total,
    today: todayStr(), WEEKDAYS: u.WEEKDAYS,
  });
});

/* ---------------------------------- 搜索 --------------------------------- */

router.get('/search', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  // 金额区间用严格解析：非法写法原来被 parseAmountToCents 变成 0，筛选被静默丢掉 ——
  // 用户以为「金额 ≥ abc」生效了，看到的其实是全量。非法就明说这一项被忽略。
  const minRaw = String(req.query.min || '').trim();
  const maxRaw = String(req.query.max || '').trim();
  const minCents = minRaw ? u.strictCents(minRaw) : null;
  const maxCents = maxRaw ? u.strictCents(maxRaw) : null;
  // 下限大于上限时整段丢掉并点名：原来只判「写法非法」，倒置的区间会静默返回 0 笔（两个框原样回显，
  // 用户看不出哪里不对）；日期区间倒置在下面有判据，金额区间这里补齐同一口径。
  const amountInverted = minCents !== null && maxCents !== null && minCents > maxCents;
  const invalidRange = [
    minRaw && minCents === null ? `下限「${minRaw}」` : null,
    maxRaw && maxCents === null ? `上限「${maxRaw}」` : null,
    amountInverted ? '金额区间（下限大于上限）' : null,
  ].filter(Boolean);
  // 重复的查询参数（?type=a&type=b）会被 Express 解析成数组，原样传下去 node:sqlite 绑定直接抛错（整页 500）：
  // 这几个字符串字段一律取第一个值（数字字段过 Number 后变成 NaN，不会参与绑定）
  const first = (v) => (Array.isArray(v) ? v[0] : v);
  const kwRaw = String(first(req.query.q) || '').trim();
  const fromRaw = String(first(req.query.from) || '').trim();
  const toRaw = String(first(req.query.to) || '').trim();
  // 关键词限长 100：不限的话 8KB 的关键词会让 count / 列表 / 合计三条 SQL 各做一次全表 LIKE，
  // 还会被回显进每一个分页链接（HTML 体积成倍膨胀）
  const keyword = kwRaw.slice(0, 100);
  // 日期必须真实存在：2026-02-30 会把 2/28 排除在外、起始日晚于结束日会静默返回空 ——
  // 与金额区间同一口径：非法就明说这一项被忽略，而不是给一个看着正常的空结果
  const dateOk = (v) => !v || txn.isValidDate(v);
  const invalidDates = [
    !dateOk(fromRaw) ? `起始日「${fromRaw}」` : null,
    !dateOk(toRaw) ? `结束日「${toRaw}」` : null,
    dateOk(fromRaw) && dateOk(toRaw) && fromRaw && toRaw && fromRaw > toRaw ? '起始日晚于结束日' : null,
  ].filter(Boolean);
  // 逐项判定：只有一项非法时只丢那一项。整段丢掉的话，横幅只点名非法那一项、另一项却也被静默丢了 ——
  // 用户以为起始日还在生效，实际是全时间范围（「找到 N 笔 / 支出 / 收入」全部偏大）。区间倒置时两项都丢。
  const rangeInverted = dateOk(fromRaw) && dateOk(toRaw) && fromRaw && toRaw && fromRaw > toRaw;
  const fromOk = dateOk(fromRaw) && !rangeInverted;
  const toOk = dateOk(toRaw) && !rangeInverted;
  // 解析不出的数字型筛选（?category_id=abc）要提示，不能静默丢掉
  const ignoredFilters = [];
  // 本页不支持的参数（明细页才有）：原来静默丢掉，页面照样显示「找到 N 笔」
  const unsupported = [];
  if (req.query.month) unsupported.push('月份');
  if (req.query.kind) unsupported.push('收支方向');
  if (req.query.status) unsupported.push('状态');
  const f = {
    keyword,
    type: first(req.query.type) || '',
    // 分类筛选支持字面量 none（未分类），与明细页同一口径（命中 none 时不走 parseIdParam，免得被点名「已忽略」）
    categoryId: u.isNoneParam(req.query.category_id) ? null : u.parseIdParam(req.query.category_id, ignoredFilters, '分类'),
    categoryNone: u.isNoneParam(req.query.category_id),
    accountId: u.parseIdParam(req.query.account_id, ignoredFilters, '账户'),
    memberId: u.parseIdParam(req.query.member_id, ignoredFilters, '成员'),
    tagId: u.parseIdParam(req.query.tag_id, ignoredFilters, '标签'),
    source: first(req.query.source) || '',
    // 报销筛选原来只在明细页有：搜索页传了也被忽略（f 里没这个键），页面照样显示「找到 N 笔」
    reimbursable: first(req.query.reimbursable) || '',
    from: fromOk ? fromRaw : '',
    to: toOk ? toRaw : '',
    minCents: amountInverted ? null : minCents,
    maxCents: amountInverted ? null : maxCents,
    sort: req.query.sort || 'date_desc',
    page: Number(req.query.page) || 1,
    pageSize: 30,
  };
  // 「有没有传筛选条件」必须按字段判断，不能按值去猜默认值：原来写成 v !== 1 && v !== 30 && v !== 'date_desc'，
  // 把 account_id=1 / category_id=1 / member_id=1 / tag_id=1 这些真实筛选也当成「没传」，
  // 结果页只剩「输入关键词或选择条件开始搜索」—— 生产里唯一的成员就是 id=1，按成员筛选必然空白。
  // page / pageSize 是分页不是筛选，不参与判定。
  const hasQuery = Boolean(
    f.keyword || f.type || f.categoryId !== null || f.accountId !== null || f.memberId !== null
    || f.tagId !== null || f.source || f.reimbursable || f.from || f.to || f.minCents !== null || f.maxCents !== null
    || f.sort !== 'date_desc'
  );
  const result = hasQuery || f.keyword ? txn.listTransactions(ledgerId, f) : { rows: [], total: 0, page: 1, pages: 1, sum: { income: 0, expense: 0 } };
  res.render('search', {
    title: '搜索筛选', activeNav: 'search', f, result, hasQuery, minRaw, maxRaw, invalidRange, ignoredFilters, unsupported,
    invalidDates, keywordTruncated: kwRaw.length > keyword.length,
    form: fd.txFormData(ledgerId),
    // 按金额排序时同一天的行会散开，按日分组会出现多个「同一天」的小计头（看着像重复入账）：
    // 与账单明细页同一写法，不分组（txn-list 对没有日期的分组不渲染日期头，每行自己带日期）
    groups: String(f.sort).startsWith('amount') ? txn.flatGroup(result.rows) : txn.groupByDate(result.rows),
  });
});

/* --------------------------------- 通知中心 -------------------------------- */

router.get('/notifications', auth.requireLogin, (req, res) => {
  // 「只看未读」：通知只增不减（带去重键的行不能删 —— 删了同一期会重新提醒，要真删得加一列「已归档」，
  // 属 schema 变更），已读的越积越多会把要处理的挤到后面去；有个只看未读的视图就够用了
  const onlyUnread = req.query.unread === '1';
  // 按时间倒序而不是「未读优先」：未读优先 + 硬截 200 条时，被挤出去的是最旧的已读通知，
  // 页面却写着「只显示最近 200 条」—— 用户以为按时间看得到，实际永远看不到
  const rows = all(
    `SELECT n.*, l.name AS ledger_name FROM notifications n LEFT JOIN ledgers l ON l.id = n.ledger_id
     WHERE n.user_id = ?${onlyUnread ? ' AND n.is_read = 0' : ''} ORDER BY n.id DESC LIMIT 200`,
    req.session.userId
  );
  // 列表硬截 200 条：把真实总数一起给页面，截断了要说清楚（否则「共 N 条」是假的，200 条以外的通知用户永远看不到）
  const total = Number(get('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ?', req.session.userId)?.c || 0);
  // 未读数按全表算：按当前这 200 条算会和侧栏角标（也是全表 COUNT）对不上
  const unread = Number(get('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND is_read = 0', req.session.userId)?.c || 0);
  res.render('notifications', { title: '通知中心', activeNav: 'notifications', rows, total, unread, onlyUnread });
});

router.post('/notifications/read-all', auth.requireLogin, (req, res) => {
  run('UPDATE notifications SET is_read = 1 WHERE user_id = ?', req.session.userId);
  res.redirect('/notifications');
});

router.post('/notifications/:id/read', auth.requireLogin, (req, res) => {
  const id = Number(req.params.id);
  const n = get('SELECT link, ledger_id FROM notifications WHERE id = ? AND user_id = ?', id, req.session.userId);
  // 不存在 / 别人的通知原来静默无操作：点「标为已读」没有任何反馈，用户会以为按钮坏了
  if (!n) { res.flash('error', '这条通知不存在，或者已经被处理过'); return res.redirect('/notifications'); }
  run('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?', id, req.session.userId);
  // 「只标已读」：有链接的通知原来只有「查看」（标已读 + 跳走），想先留着当待办就做不到
  const stay = String(req.body.stay || '') === '1';
  // 通知带着账本（账单小结、预算预警、到期提醒都是某个账本的）：当前账本不是它就先切过去，
  // 否则点「查看」看到的是另一个账本的报表 —— 日期区间是小结的、数字却是别家的，用户会以为账对不上。
  // 只在仍是成员时切（被移出账本的人不能靠一条旧通知切回去）。
  if (!stay && n.ledger_id && Number(n.ledger_id) !== Number(req.session.ledgerId || 0)
    && auth.membership(req.session.userId, n.ledger_id)) {
    req.session.ledgerId = Number(n.ledger_id);
    const name = get('SELECT name FROM ledgers WHERE id = ?', n.ledger_id);
    if (name) res.flash('info', `已切换到账本「${name.name}」`);
  }
  // link 是库里的值（现在都是硬编码站内路径，但以后出现用户可控的 link 就是开放重定向）：只放行站内相对路径
  res.redirect(stay ? '/notifications' : (auth.safeNext(n.link) || '/notifications'));
});

module.exports = router;
