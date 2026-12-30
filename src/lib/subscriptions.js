'use strict';
/**
 * 订阅扣费
 *
 * 管理「某个软件 / 网站 / 会员每月（每年）自动扣费」这类**固定订阅支出**，
 * 与「周期账单」的分工：
 *   · 周期账单 → 房租、工资、房贷等任意固定收支（多明细、可自动记账）
 *   · 订阅扣费 → 只针对订阅制消费：有套餐、有试用期、有自动续费与取消截止日，
 *                关心「每月固定花掉多少钱」「下次什么时候扣」「哪些该退了」
 *
 * 能力：
 *   1. 计费周期推进（每周 / 每月 / 每季 / 每半年 / 每年，支持「每 N 期」）
 *   2. 月均与年化成本（月付 × 12、年付 ÷ 12 摊平，便于横向比较）
 *   3. 到期自动记账（生成 source='subscription' 的交易并回写 subscription_id）
 *   4. 试用转正（试用到期当天自动转「生效中」）
 *   5. 提醒：扣费前 N 天 / 试用即将结束
 *
 * 所有金额单位为「分」。
 */
const { all, get, run, tx, nowStr, todayStr, recalcBalances } = require('../db');
const { notifyAll, ledgerWriterIds, audit } = require('./auth');
const u = require('./util');
const txn = require('./txn');
const { notFound, fieldError } = require('./errors');

/** 计费周期 → 月数（weekly 单独算） */
const CYCLE_MONTHS = { monthly: 1, quarterly: 3, half_yearly: 6, yearly: 12 };
const CYCLE_LABEL = { weekly: '每周', monthly: '每月', quarterly: '每季', half_yearly: '每半年', yearly: '每年' };
const CYCLE_UNIT = { weekly: '周', monthly: '月', quarterly: '季', half_yearly: '半年', yearly: '年' };
const STATUS_LABEL = { trial: '试用中', active: '生效中', paused: '已暂停', canceled: '已取消' };
/** 状态 → 视图 chip 配色（对应 .chip 的变体类） */
const STATUS_KIND = { trial: 'primary', active: 'income', paused: 'warn', canceled: '' };
/** 单次补记上限：NAS 停机久了不至于一次性生成几十笔 */
const MAX_CATCHUP = 6;
/** 积压期数的统一封顶：dueDates / chargesInMonth 与 runDue 的跳期循环必须同一口径，
 *  否则页面说「已过期 500 期」、后台却按 2000 期去跳 */
const MAX_BACKLOG_PERIODS = 2000;

// 白名单按「自己的键」判：CYCLE_MONTHS 是普通对象，cycle=constructor 会取到原型上的函数，
// 乘出来是 NaN → advance() 写出 NaN-NaN-NaN，这条订阅的 next_charge_at 从此永久卡死
const cycleOf = (v) => (Object.hasOwn(CYCLE_MONTHS, v) || v === 'weekly' ? v : 'monthly');
/** 币种：与账户同一口径（3–5 位字母），非法就报错，不写库 */
function parseSubCurrency(value) {
  const cur = String(value || '').trim().toUpperCase();
  if (!cur) return txn.baseCurrency();
  if (!/^[A-Z]{3,5}$/.test(cur)) throw fieldError('币种须是 3–5 位字母的代码（如 CNY、USD）', 'currency');
  return cur;
}
const cycleLabel = (cycle, n = 1) => {
  const c = cycleOf(cycle);
  const times = Math.max(1, Number(n) || 1);
  if (times === 1) return CYCLE_LABEL[c];
  return `每 ${times} ${CYCLE_UNIT[c]}`;
};
const statusLabel = (s) => STATUS_LABEL[s] || '生效中';

/* --------------------------------- 日期计算 -------------------------------- */

function lastDayOf(year, month /* 1-12 */) {
  return new Date(year, month, 0).getDate();
}

/**
 * 按订阅周期推进一个扣费日
 * @param {string} dateStr YYYY-MM-DD
 * @param {object} sub 含 cycle / cycle_n / anchor_day
 * @returns {string} 下一次扣费日
 */
function advance(dateStr, sub = {}) {
  const cycle = cycleOf(sub.cycle);
  const n = Math.max(1, Number(sub.cycle_n) || 1);
  const base = new Date(`${String(dateStr).slice(0, 10)}T00:00:00`);
  if (Number.isNaN(base.getTime())) return String(dateStr).slice(0, 10);

  if (cycle === 'weekly') {
    base.setDate(base.getDate() + 7 * n);
    return `${base.getFullYear()}-${u.pad(base.getMonth() + 1)}-${u.pad(base.getDate())}`;
  }
  const months = CYCLE_MONTHS[cycle] * n;
  const anchorDay = Number(sub.anchor_day) || base.getDate();
  const year = base.getFullYear();
  const monthIdx = base.getMonth() + months;
  let targetYear = year + Math.floor(monthIdx / 12);
  let targetMonth = (monthIdx % 12) + 1; // 1-12
  // 年付且填了「年付月份」：扣费月份跟着锚点走，不跟着基准日走。
  // 基准日不是扣费日时（历史 bug：立即扣费按「今天」推进），月份会永久漂到基准日所在的月，
  // 与页面显示的「年付月份」和到期提醒对不上。
  if (cycle === 'yearly' && Number(sub.anchor_month)) {
    const am = Math.max(1, Math.min(12, Number(sub.anchor_month)));
    targetYear = year + (base.getMonth() + 1 >= am ? 1 : 0) + (n - 1);
    targetMonth = am;
  }
  const day = Math.min(anchorDay, lastDayOf(targetYear, targetMonth));
  return `${targetYear}-${u.pad(targetMonth)}-${u.pad(day)}`;
}

/**
 * 从 next_charge_at 起逐期推进到 today 为止的每一个计划扣费日（只算日期、不写库）。
 * 口径与 runDue 的补扣循环一致：next_charge_at <= today 就算到期，所以「今天扣费」也算一期。
 * @param {object} sub 订阅行（含 cycle / cycle_n / anchor_day）
 * @param {string} today YYYY-MM-DD
 * @returns {string[]} 每一期的计划扣费日，最早的一期在最前
 */
/**
 * 某条订阅在这个月里还要扣几期：从 next_charge_at 起逐期往后推，只数落在 month 里的计划日
 * （含已经到期但还没扣的）。与 dueDates 同一套推进口径，坏数据用 500 期封顶。
 */
function chargesInMonth(sub, month) {
  let d = String(sub.next_charge_at || '').slice(0, 10);
  let n = 0;
  for (let guard = 0; d && d.slice(0, 7) <= month && guard < MAX_BACKLOG_PERIODS; guard++) {
    if (d.slice(0, 7) === month) n++;
    d = advance(d, sub);
  }
  return n;
}

/**
 * 这条订阅会不会被自动扣：仅提醒（auto_renew=0）、外币（没有汇率折算）、没选扣费账户、账户已停用都不会 ——
 * 与 backlog() 的 blocked 判据同一口径。「本月待扣」原来把这些也数进去，用户以为后台会扣。
 */
function canAutoCharge(sub) {
  if (!Number(sub.auto_renew)) return false;
  // 金额为 0 的订阅 charge() 什么都不写（没有钱可扣）：算成「会自动扣」的话，
  // 「本月待扣」与「即将扣费」提醒都在骗用户
  if (!(Math.abs(Number(sub.amount_cents) || 0) > 0)) return false;
  const base = String(txn.baseCurrency()).toUpperCase();
  if (String(sub.currency || base).toUpperCase() !== base) return false;
  if (!sub.account_id) return false;
  const acc = get('SELECT is_archived FROM accounts WHERE id = ? AND ledger_id = ?', Number(sub.account_id), Number(sub.ledger_id));
  return !!acc && !Number(acc.is_archived);
}

function dueDates(sub, today) {
  const dates = [];
  let d = String(sub.next_charge_at || '').slice(0, 10);
  // 坏数据（推进后日期不变）不至于把循环拖死：与 runDue 的跳期循环同一封顶
  for (let guard = 0; d && d <= today && guard < MAX_BACKLOG_PERIODS; guard++) {
    dates.push(d);
    d = advance(d, sub);
  }
  return dates;
}

/**
 * 首次扣费日：把「起始日 + 扣费锚点」归位到不早于今天的第一个扣费日
 *   · weekly → 直接取起始日
 *   · yearly → 用 anchor_month 指定扣费月份（缺省为起始日的月份）
 *   · 其余周期 → 从起始日所在月起，按 anchor_day 归一，必要时顺延一个周期
 */
/** 提醒里的金额：带千分位；外币补币种（原来这里手写 toFixed，大额没有千分位、外币看不出是元还是美元） */
function subAmountText(sub) {
  const cur = String(sub.currency || '').toUpperCase();
  const base = txn.baseCurrency();
  return u.fmtAmount(sub.amount_cents) + (cur && cur !== base ? ` ${cur}` : '');
}

function firstChargeDate({ cycle, anchor_month, anchor_day, startFrom = todayStr() }) {
  const c = cycleOf(cycle);
  const from = String(startFrom).slice(0, 10);
  const startDay = Number(from.slice(8, 10));
  const day = Math.max(1, Math.min(31, Number(anchor_day) || startDay));
  if (c === 'weekly') return from;

  // 顺延到「下一个锚点日」只走一个基础周期：cycle_n（「每 N 期」）是后续 advance() 的步长，
  // 首次扣费日不该因为它多跳。例：年付、每 2 期、锚点 3 月 15 日、今天 2026-12-28 ——
  // 正确是 2027-03-15，原来按 step = 12 × 2 顺延成了 2028-03-15，整整晚一年。
  const step = CYCLE_MONTHS[c];
  let year = Number(from.slice(0, 4));
  let month = Number(from.slice(5, 7));
  if (c === 'yearly' && Number(anchor_month)) month = Math.max(1, Math.min(12, Number(anchor_month)));

  const build = (y, m) => `${y}-${u.pad(m)}-${u.pad(Math.min(day, lastDayOf(y, m)))}`;
  let date = build(year, month);
  if (date < from) {
    const idx = (month - 1) + step;
    year += Math.floor(idx / 12);
    month = (idx % 12) + 1;
    date = build(year, month);
  }
  return date;
}

/** 距某日还有几天（负数为已过）；today 省略时按当天算 */
function daysUntil(dateStr, today = todayStr()) {
  const t = new Date(`${today}T00:00:00`);
  const d = new Date(`${String(dateStr).slice(0, 10)}T00:00:00`);
  if (Number.isNaN(d.getTime())) return null;
  return Math.round((d - t) / 86400000);
}

/* --------------------------------- 成本换算 -------------------------------- */

/** 折算成「每年要花多少」（分） */
function annualCents(sub) {
  const amount = Math.abs(Number(sub.amount_cents) || 0);
  const c = cycleOf(sub.cycle);
  const n = Math.max(1, Number(sub.cycle_n) || 1);
  if (c === 'weekly') return Math.round((amount * 52) / n);
  return Math.round((amount * 12) / (CYCLE_MONTHS[c] * n));
}

/** 折算成「每月要花多少」（分）——月付和年付摊平后可直接比较 */
function monthlyCents(sub) {
  return Math.round(annualCents(sub) / 12);
}

/* --------------------------------- 视图数据 -------------------------------- */

/** 单条订阅补齐展示字段 */
function decorate(sub, extras = {}) {
  const left = daysUntil(sub.next_charge_at);
  const monthEq = monthlyCents(sub);
  const trialLeft = sub.trial_ends_on ? daysUntil(sub.trial_ends_on) : null;
  return {
    ...sub,
    cycleLabel: cycleLabel(sub.cycle, sub.cycle_n),
    statusLabel: statusLabel(sub.status),
    statusKind: STATUS_KIND[sub.status] || 'info',
    monthly_cents: monthEq,
    annual_cents: annualCents(sub),
    // 相对月付的节省（年付一般更便宜，这里只做展示：正数表示比按月付费便宜）
    daysLeft: left,
    dueLabel: left === null ? '—' : left < 0 ? `已逾期 ${-left} 天` : left === 0 ? '今天扣费' : `${left} 天后`,
    trialLeft,
    trialDue: trialLeft !== null && trialLeft >= 0 && trialLeft <= 7,
    ...extras,
  };
}

/** 列表页：按状态分组 + 统计 */
function overview(ledgerId) {
  const rows = all(
    `SELECT s.*, a.name AS account_name, c.name AS category_name, c.icon AS category_icon
     FROM subscriptions s
     LEFT JOIN accounts a ON a.id = s.account_id
     LEFT JOIN categories c ON c.id = s.category_id
     WHERE s.ledger_id = ?
     ORDER BY CASE s.status WHEN 'active' THEN 0 WHEN 'trial' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END,
              s.next_charge_at, s.id`,
    Number(ledgerId)
  );

  const items = rows.map((r) => decorate(r, { charge_count: Number(r.charge_count) || 0 }));

  const live = items.filter((s) => s.status === 'active' || s.status === 'trial');
  // 汇总只算本位币订阅：外币订阅没有汇率折算（FX_UNSUPPORTED 时根本不入账），直接相加会把
  // $15 和 ¥15 加成 30，而卡片上还没有任何币种提示。外币的条数单独给出来，模板据此提示。
  const baseCur = String(txn.baseCurrency()).toUpperCase();
  const baseLive = live.filter((s) => String(s.currency || baseCur).toUpperCase() === baseCur);
  const month = todayStr().slice(0, 7);
  // 本月已扣按流水算：原来只取每条订阅的 last_charge_at 落在本月 + 当前金额 ——
  // 每周 10 元的订阅一月扣 4 次只显示 10；中途改过金额的话显示的是新金额而不是实际扣掉的。
  // 扣费流水都是本位币（charge() 挡掉外币），所以这里不用再按币种过滤。
  const thisMonthCharged = Number(get(
    `SELECT COALESCE(SUM(amount_base_cents), 0) AS s FROM transactions
     WHERE ledger_id = ? AND deleted_at IS NULL AND source = 'subscription' AND txn_date BETWEEN ? AND ?`,
    Number(ledgerId), `${month}-01`, `${month}-31`
  )?.s || 0);

  const upcoming = live
    .filter((s) => s.daysLeft !== null && s.daysLeft <= 7)
    .sort((a, b) => a.daysLeft - b.daysLeft)[0] || null;

  return {
    items,
    live,
    active: items.filter((s) => s.status === 'active'),
    trials: items.filter((s) => s.status === 'trial'),
    paused: items.filter((s) => s.status === 'paused'),
    canceled: items.filter((s) => s.status === 'canceled'),
    monthlyTotal: baseLive.reduce((sum, s) => sum + Number(s.monthly_cents), 0),
    annualTotal: baseLive.reduce((sum, s) => sum + Number(s.annual_cents), 0),
    foreignLiveCount: live.length - baseLive.length,
    annualPaidCount: live.filter((s) => s.cycle === 'yearly' || s.cycle === 'half_yearly').length,
    // 本月还要扣多少期（未扣的）：按计划扣费日逐期数，不按订阅条数 ——
    // 原来只数「下次扣费日落在本月」的条数：每周扣的订阅一个月扣 4 次只算 1 笔，
    // 逾期的（下次扣费日还在上个月）一条都不算，和同页「已过期未处理」的期数对不上
    // 只算真会被自动扣的（仅提醒 / 外币 / 没账户 / 账户停用的排除掉，它们在「已过期未处理」清单里逐条点名）
    dueThisMonth: live.filter((s) => canAutoCharge(s)).reduce((sum, s) => sum + chargesInMonth(s, month), 0),
    thisMonthCharged,
    upcoming,
  };
}

/**
 * 积压清单：扣费日已经过了、却还没有记账的订阅。
 * 判定口径与 runDue 完全一致（status IN ('active','trial') + next_charge_at <= today + 账本未归档），
 * 差别只在不写库、不补扣——把「后台正在补什么」摆到页面上，让用户看得见、也能自己控制节奏。
 * @param {number} ledgerId
 * @param {string} [today] YYYY-MM-DD
 * @returns {object[]} 每项带期数、每期金额、后台会不会自动补记、补不了的原因
 */
function backlog(ledgerId, today = todayStr()) {
  const rows = all(
    `SELECT s.* FROM subscriptions s
     JOIN ledgers l ON l.id = s.ledger_id
     WHERE s.ledger_id = ? AND s.status IN ('active','trial') AND s.next_charge_at <= ? AND l.is_archived = 0
     ORDER BY s.next_charge_at, s.id`,
    Number(ledgerId), today
  );
  const base = txn.baseCurrency();
  return rows.map((sub) => {
    const dates = dueDates(sub, today);
    const currency = String(sub.currency || base).toUpperCase();
    // 与 charge() 抛出的四种拒绝原因一一对应：外币不能折算（FX_UNSUPPORTED）、没选扣费账户（NO_ACCOUNT）、
    // 扣费账户已停用（ACCOUNT_ARCHIVED）、金额为 0（ZERO_AMOUNT）。原来只判前两种：账户停用后清单还写着
    // 「后台会自动补记」，点「补记一期」才报错 —— 用户以为会补，实际一期都补不上。
    const acc = sub.account_id
      ? get('SELECT id, name, is_archived FROM accounts WHERE id = ? AND ledger_id = ?', Number(sub.account_id), Number(sub.ledger_id))
      : null;
    const blocked = currency !== base ? 'fx'
      : (!acc ? 'no_account'
        : (Number(acc.is_archived) ? 'archived'
          : (Math.abs(Number(sub.amount_cents) || 0) > 0 ? null : 'zero')));
    const autoRenew = !!Number(sub.auto_renew);
    return {
      id: Number(sub.id),
      name: sub.name,
      icon: sub.icon,
      plan: sub.plan,
      amount_cents: Number(sub.amount_cents) || 0,
      currency,
      cycleLabel: cycleLabel(sub.cycle, sub.cycle_n),
      statusLabel: statusLabel(sub.status),
      // 最早那期（补记一期就补它）与最后一期
      dueFrom: dates[0] || String(sub.next_charge_at || '').slice(0, 10),
      dueTo: dates[dates.length - 1] || String(sub.next_charge_at || '').slice(0, 10),
      periods: dates.length,
      autoRenew,
      blocked,
      canCharge: !blocked,
      blockedReason: blocked === 'fx'
        ? `外币订阅（${currency}）：订阅没有汇率字段，系统不会按 1:1 折算成本位币（${base}），后台自动补记会失败并提醒。请手动记一笔带汇率的流水，或把金额改成本位币后再补记。`
        : blocked === 'no_account'
          ? '没选扣费账户：后台自动补记会失败并提醒（扣出来的流水不会改变任何账户余额）。请先编辑订阅补上账户。'
          : blocked === 'archived'
            ? `扣费账户「${acc.name}」已停用：后台自动补记会失败并提醒。请到账户管理恢复该账户，或给订阅换一个扣费账户。`
            : blocked === 'zero'
              ? '金额为 0：没有钱可扣，后台不会自动补记（会提醒你一次）。请编辑订阅填上金额，或关掉「到期自动记账」改成仅提醒。'
              : '',
      // 后台会不会自己补：未开自动记账的只提醒；开了的按 MAX_CATCHUP 补，超出的期数会跳到下一次并提醒
      autoNote: blocked ? ''
        : autoRenew
          ? `后台会自动补记（一次最多补 ${MAX_CATCHUP} 期，超出的期数会跳到下一次并提醒）。`
          : '未开启「到期自动记账」：后台只提醒，不会自动补记。',
    };
  });
}

/** 单个订阅的历史扣费流水 */
function chargesOf(ledgerId, subId, limit = 12) {
  return all(
    `SELECT id, amount_base_cents, txn_date, note, status FROM transactions
     WHERE ledger_id = ? AND subscription_id = ? AND deleted_at IS NULL
     ORDER BY txn_date DESC, id DESC LIMIT ?`,
    Number(ledgerId), Number(subId), Number(limit)
  );
}

/* --------------------------------- 扣费记账 -------------------------------- */

/**
 * 余额重算失败留痕：流水与下次扣费日已经提交，账户余额却停在旧值。
 * 原来这里静默吞掉异常，账实不符没人知道。控制台 + 审计表各留一条，只记订阅 id / 账本 id /
 * 扣费日与原因，不带用户账本内容；不抛错，免得一次重算失败把整个调度任务打断。
 */
function noteRecalcFailed(sub, when, e) {
  const reason = String((e && e.message) || e || '未知错误').split('\n')[0].slice(0, 200);
  console.error(`[subscriptions] 订阅 ${sub.id}（账本 ${sub.ledger_id}，扣费日 ${when}）记账后余额重算失败：${reason}`);
  audit(null, 'subscription.recalc_failed', {
    entity: 'subscription', entityId: Number(sub.id), ledgerId: Number(sub.ledger_id),
    detail: `扣费日 ${when} 记账后余额重算失败：${reason}`,
  });
  // 只有控制台与审计表没人看得见：流水已入库、余额停在旧值，家里得有人知道（去重键按订阅 + 扣费日）
  try {
    notifyAll(ledgerWriterIds(sub.ledger_id), {
      kind: 'warn', ledgerId: Number(sub.ledger_id),
      title: `订阅「${sub.name}」记账后余额没重算成功`,
      body: `扣费日 ${when}：流水已入库，但账户余额停在旧值（${reason}）。下一次记账会自动重算；也可以到「账户」页核对。`,
      link: '/accounts',
      dedupeKey: `sub-recalc:${sub.id}:${when}`,
    });
  } catch (e) { console.error('[subscriptions] 重算失败的通知写入失败：', e && e.message); }
}

/**
 * 扣一笔订阅费用，生成交易
 * @returns {number|null} 交易 id；外币订阅抛 Error（订阅表没有汇率字段，不能按 1:1 猜着折算）
 */
function charge(sub, userId, { date = todayStr(), silent = false } = {}) {
  // 扣费日必须是真实日期：非法值写进 transactions.txn_date 会让报表口径分裂、日历上彻底消失
  if (!txn.isValidDate(date)) throw fieldError(`扣费日 ${date} 不是有效日期`, 'next_charge_at');
  const amount = Math.abs(Number(sub.amount_cents) || 0);
  if (!amount) return null;
  // 没选扣费账户：扣费是绕过内核直接写表的，account_id 为空会生成「无账户流水」——
  // 钱进了收支、预算和报表，任何账户余额都不动，而且不报错。宁可拒绝并提醒用户补账户
  const acc = sub.account_id
    ? get('SELECT id, name, is_archived FROM accounts WHERE id = ? AND ledger_id = ?', Number(sub.account_id), Number(sub.ledger_id))
    : null;
  if (!acc) {
    const err = new Error(`订阅「${sub.name}」没有选扣费账户，无法自动扣费`);
    err.code = 'NO_ACCOUNT';
    throw err;
  }
  // 账户被停用后仍然照扣：流水照写、账户余额照减，但停用账户不进账户总览与净资产，这笔钱会凭空消失
  if (acc.is_archived) {
    const err = new Error(`订阅「${sub.name}」的扣费账户「${acc.name}」已停用，已暂停自动扣费；请到账户管理恢复该账户，或给订阅换一个扣费账户`);
    err.code = 'ACCOUNT_ARCHIVED';
    throw err;
  }
  // 订阅表没有汇率字段：外币金额按 1:1 记成本位币会把 9.99 USD 记成 999 分，所以宁可拒绝入账
  const base = txn.baseCurrency();
  const cur = String(sub.currency || base).toUpperCase();
  if (cur !== base) {
    const err = new Error(`订阅「${sub.name}」是外币（${cur}），无法按本位币（${base}）自动折算入账。请用本位币登记金额，或手动记一笔带汇率的流水。`);
    err.code = 'FX_UNSUPPORTED'; // 调用方据此区分「外币不能折算」与其他失败（如数据库写入出错）
    throw err;
  }
  const label = sub.plan ? `${sub.name}（${sub.plan}）` : sub.name;
  // 没有可用的记账人：不猜「用户 1」（原来 `|| 1` 会把流水记到与这条订阅无关的人名下；
  // 补了外键之后，用户 1 不存在时这里会直接抛 SQLite 约束错，运维看不懂）。与上面两条拒绝同一口径。
  const actor = Number(userId) || Number(sub.created_by_user_id) || 0;
  if (!actor) {
    const err = new Error(`订阅「${sub.name}」找不到记账人（原创建者已不存在），无法自动扣费`);
    err.code = 'NO_ACTOR';
    throw err;
  }
  // 分类只影响报表归类、不影响钱：不存在 / 已归档 / 不是支出分类一律落 null（钱照扣），
  // 否则会记出编辑页改不动的流水（内核的 assertCategoryKind 会拒）
  let categoryId = null;
  if (sub.category_id) {
    const c = get('SELECT id, kind, is_archived FROM categories WHERE id = ? AND (ledger_id IS NULL OR ledger_id = ?)', Number(sub.category_id), Number(sub.ledger_id));
    if (c && !c.is_archived && (!c.kind || c.kind === 'expense')) categoryId = Number(c.id);
  }
  // 流水与下次扣费日必须同生共死：中间崩掉的话下次调度会按旧日期再扣一次
  const txnId = tx(() => {
    const rowId = txn.insertTxnRow(
      Number(sub.ledger_id),
      actor,
      {
        type: 'expense', amount_cents: amount, currency: cur, rate: 1,
        account_id: sub.account_id || null, category_id: categoryId,
        txn_date: date, note: `订阅扣费 · ${label}`, merchant: sub.name,
        status: 'cleared', source: 'subscription', subscription_id: Number(sub.id),
      }
    );
    // 下一期从**库里这一期**（sub.next_charge_at）推进，不是从入账日推进：
    // 按入账日推进的话，扣费日还没到的订阅（页面上的「立即扣费」，入账日是今天）推出来的还是同一期，
    // 调度器到点会再扣一次 —— 同一期扣两遍；年付还会把扣费月份带到入账日所在的月。
    // 调度器与「补记一期」两条路径的入账日本来就等于这一期，行为不变。
    // 乐观守卫：扣费日必须还是进来时那个，不一致就抛错回滚（流水与扣费日同生共死，不会连扣两期）。
    // 作用范围要说清：单进程 + 同步 DB 下 HTTP 请求本身是串行的，第二个请求会读到新值，
    // 所以它挡不住「用户点两次」—— 那是预期行为（点一次扣一期）。它防的是同一请求内的重入
    // （调度器循环里 charge 前后有别的写操作改了扣费日）以及未来异步化 / 多进程后的真并发。
    // 比对用原样值（sub 来自库里，调度器传的 cursor 也是库里的原值）。
    const nextDate = advance(String(sub.next_charge_at || date).slice(0, 10), sub);
    const moved = run(
      'UPDATE subscriptions SET last_charge_at = ?, next_charge_at = ?, charge_count = charge_count + 1'
      + ' WHERE id = ? AND next_charge_at = ?',
      date, nextDate, Number(sub.id), sub.next_charge_at
    ).changes;
    if (!moved) {
      const err = new Error(`订阅「${sub.name}」的扣费日已经变了（并发扣费或重复提交），本次未入账`);
      err.code = 'ALREADY_CHARGED';
      throw err;
    }
    return rowId;
  });
  if (!silent) {
    try { recalcBalances(Number(sub.ledger_id)); } catch (e) { noteRecalcFailed(sub, date, e); }
  }
  return txnId;
}

/**
 * 到期订阅自动扣费（供定时任务调用）
 * @returns {{charged:number, renewed:number, notified:number}}
 */
function runDue(today = todayStr()) {
  // 已归档账本不再自动扣费（与周期账单 scheduler.js 的口径一致）；JOIN 同时挡掉账本已被删除的孤儿订阅
  const due = all(
    `SELECT s.* FROM subscriptions s
     JOIN ledgers l ON l.id = s.ledger_id
     WHERE s.status IN ('active','trial') AND s.next_charge_at <= ? AND l.is_archived = 0
     ORDER BY s.next_charge_at, s.id`,
    today
  );
  const stat = { charged: 0, renewed: 0, notified: 0 };
  // 试用已结束、但下次扣费日还在未来的订阅（年付 / 试用结束日早于扣费日）永远不在上面的 due 集合里，
  // 循环里的转正永远轮不到它们 → 一直停在「试用中」（列表与汇总长期按试用统计，试用结束提醒过期后也不再发）。
  // 这里单独转正一批；条件带 next_charge_at > today，与 due 集合不重叠，renewed 不会重复计。
  try {
    const moved = run(
      `UPDATE subscriptions SET status = 'active'
        WHERE status = 'trial' AND trial_ends_on IS NOT NULL AND trial_ends_on < ? AND next_charge_at > ?
          AND ledger_id IN (SELECT id FROM ledgers WHERE is_archived = 0)`,
      today, today
    );
    if (moved && moved.changes) stat.renewed += Number(moved.changes);
  } catch (e) {
    console.error('[scheduler] 试用转正（未到扣费日的）写库失败：', e && e.message);
  }
  for (const sub of due) {
    // 试用转正独立于扣费：原来绑在「本轮至少扣成功一期」上，外币 / 没选扣费账户 / 账户已停用的订阅
    // 每轮都被 charge 拒绝，永远停在 trial —— 列表与汇总一直按「试用中」统计，「每月固定支出」长期少算。
    // 放在循环最前面：扣费失败的分支会 continue，绑在后面就永远走不到。
    if (sub.status === 'trial' && sub.trial_ends_on && String(sub.trial_ends_on).slice(0, 10) < today) {
      try {
        run("UPDATE subscriptions SET status = 'active' WHERE id = ? AND status = 'trial'", sub.id);
        stat.renewed++;
      } catch (e) {
        console.error(`[scheduler] 订阅「${sub.name}」试用转正写库失败：`, e && e.message);
      }
    }
    if (!sub.auto_renew) {
      // 未开启自动续费：只提醒，等用户自己决定。扣费日不推进，所以键里要带「逾期第几周」——
      // 否则第一条提醒发出之后就永远静默（与「仅提醒」的周期账单同一口径，见 scheduler.js 的 w${week}）。
      const overdueDays = Math.max(0, -(daysUntil(sub.next_charge_at, today) ?? 0));
      const key = `sub-hold:${sub.id}:${sub.next_charge_at}:w${Math.floor(overdueDays / 7)}`;
      try {
        stat.notified += notifyAll(ledgerWriterIds(sub.ledger_id), {
          kind: 'warn', ledgerId: sub.ledger_id,
          title: `订阅到期待确认：${sub.name}`,
          body: `计划扣费 ${sub.next_charge_at}，金额 ${subAmountText(sub)} |${key}`,
          link: '/subscriptions',
        });
      } catch (e) {
        // 单条订阅的提醒失败不能带走本轮后面的订阅（原来这里抛出去整个 runDue 就中断了）
        console.error(`[scheduler] 订阅「${sub.name}」到期待确认提醒失败：`, e && e.message);
      }
      continue;
    }

    let cursor = sub.next_charge_at;
    let guard = 0;
    let charged = false;
    let chargedN = 0;
    try {
      // 整条订阅的补扣放进同一个事务，末尾重算一次余额：流水、扣费日与余额同生共死。
      // 原来每期各自提交、余额在循环结束后才重算（循环里还是 silent）：进程被杀或重算失败时
      // 余额长期停在旧值，而账户总览读 balance_cents、净资产走势按流水重算 —— 同一页两个数字对不上，
      // 也没有任何自愈路径。这是全库唯一一处「流水入库与余额重算不同生共死」的写路径。
      tx(() => {
        while (cursor <= today && guard < MAX_CATCHUP) {
          const txnId = charge({ ...sub, next_charge_at: cursor }, sub.created_by_user_id, { date: cursor, silent: true });
          if (!txnId) {
            // 金额为 0：charge 什么都没写。原来的写法照样计数并推进扣费日 ——
            // 用户被告知「已扣 N 期」，库里一笔流水都没有，被跳过的期间也静默消失
            const err = new Error(`订阅「${sub.name}」金额为 0，无法自动扣费；请编辑订阅填上金额，或关掉「到期自动记账」改成仅提醒`);
            err.code = 'ZERO_AMOUNT';
            throw err;
          }
          stat.charged++;
          charged = true;
          chargedN++;
          cursor = advance(cursor, sub);
          guard++;
        }
        if (charged) recalcBalances(Number(sub.ledger_id));
      });
    } catch (e) {
      // 扣不了不能连累整个调度任务：不产生流水、不推进扣费日，只提醒一次让用户手动处理。
      // 只有外币才说「是外币」；其他失败（多为数据库写入出错）如实记日志，不能拿外币措辞糊弄过去
      const isFx = !!e && e.code === 'FX_UNSUPPORTED';
      const noAcc = !!e && e.code === 'NO_ACCOUNT';
      const archived = !!e && e.code === 'ACCOUNT_ARCHIVED';
      const zero = !!e && e.code === 'ZERO_AMOUNT';
      if (!isFx && !noAcc && !archived && !zero) console.error(`[scheduler] 订阅「${sub.name}」自动扣费失败:`, e && e.message);
      // 整批已回滚（见上面那个 tx）：不再有「前面几期已入账、余额要补算」的中间态。
      // stat.charged / chargedN 也要跟着退回去，否则本轮统计会虚高
      if (charged) { stat.charged -= chargedN; charged = false; chargedN = 0; }
      // 键用「失败的那一期」（cursor）而不是进循环前的 sub.next_charge_at：补记中途失败时前几期已经入账，
      // 下一轮读到的 next_charge_at 已经推进，键跟着变 → 同一条「自动扣费失败」会按 30 分钟反复通知
      const key = `${isFx ? 'sub-fx' : noAcc ? 'sub-noacc' : archived ? 'sub-archived' : zero ? 'sub-zero' : 'sub-fail'}:${sub.id}:${cursor}`;
      const base = txn.baseCurrency();
      const cur = String(sub.currency || base).toUpperCase();
      // 通知写不进去（DB 抖动：alreadyNotified 的查询会抛）不能带走同轮后面的订阅 —— 只记日志
      try {
        stat.notified += notifyAll(ledgerWriterIds(sub.ledger_id), {
          kind: 'warn', ledgerId: sub.ledger_id,
          title: `订阅待处理：${sub.name}`,
          body: isFx
            ? `该订阅是外币（${cur}），系统不会自动折算入账，请手动处理 |${key}`
            : noAcc
              ? `这条订阅没有选扣费账户，没有自动扣费：请编辑订阅补上账户 |${key}`
              : archived
                ? `扣费账户已停用，没有自动扣费：请到账户管理恢复该账户，或给订阅换一个扣费账户 |${key}`
                : zero
                  ? `这条订阅金额为 0，没有自动扣费：请编辑订阅填上金额，或关掉「到期自动记账」改成仅提醒 |${key}`
                  : `自动扣费失败，请手动处理 |${key}`,
          link: '/subscriptions',
        });
      } catch (ne) {
        console.error(`[scheduler] 订阅「${sub.name}」的失败通知写入失败：`, ne && ne.message);
      }
      continue;
    }
    // 停机过久：最多补记 MAX_CATCHUP 期，其余直接推到未来，避免补记一大堆。
    // 被跳过的期间必须留痕：钱没扣、扣费日却跳过去了，用户只看到余额跳变，不知道少扣了哪几期
    let skippedFrom = null;
    if (cursor <= today) {
      skippedFrom = cursor;
      // 独立计数器：原来与扣费循环共用 guard，扣费用掉几次之后跳期提前触顶，
      // 会把一个仍在过去的日期写回库里（通知却说「下次扣费已推到 X」）
      for (let hop = 0; cursor <= today && hop < MAX_BACKLOG_PERIODS; hop++) cursor = advance(cursor, sub);
      if (cursor <= today) {
        // 积压超过 MAX_BACKLOG_PERIODS 期（周付约 38 年）：不能把过去日期写回去，否则下一轮又从头扫同一段
        console.error(`[scheduler] 订阅「${sub.name}」积压超过 ${MAX_BACKLOG_PERIODS} 期，跳期没有推完（停在 ${cursor}）`);
        cursor = u.addDays(today, 1);
      }
    }
    // 试用转正已在循环开头独立处理（不能被扣费失败挡住）；这里只负责把 status 带进下一次写库
    let status = sub.status;
    if (sub.trial_ends_on && cursor > sub.trial_ends_on) status = 'active';
    if (charged) {
      // 收尾写库失败不能带走本轮后面的订阅（原来整段在 try 之外，抛出去整个 runDue 就中断了）：
      // 这条已经扣过费，跳过它继续下一条。
      // 余额不用在这里再算一遍：上面的 tx() 在扣费循环结束时就重算过（重算失败会连同扣费一起回滚，
      // 走 catch 分支、charged 置回 false，根本到不了这里），而这里只改订阅的扣费日、不碰流水。
      try {
        run('UPDATE subscriptions SET next_charge_at = ?, status = ? WHERE id = ?', cursor, status, sub.id);
      } catch (e) {
        console.error(`[scheduler] 订阅「${sub.name}」扣费后更新扣费日失败：`, e && e.message);
        continue;
      }
    }
    if (skippedFrom) {
      // 去重键按「被跳过的期间范围」算而不是按今天：积压跨天再补扣时，同一批期间不会重复提醒，
      // 也不会因为今天的键已存在就把后面批次的提醒静默吞掉（周期账单侧踩过这个坑）
      const key = `sub-catchup:${sub.id}:${skippedFrom}~${cursor}`;
      try {
        stat.notified += notifyAll(ledgerWriterIds(sub.ledger_id), {
          kind: 'warn', ledgerId: sub.ledger_id,
          title: `订阅补扣有跳期：${sub.name}`,
          body: `已补记 ${chargedN} 期；${skippedFrom} 起的其余到期期数未补记，下次扣费已推到 ${cursor}，请核对是否需要手动补记 |${key}`,
          link: '/subscriptions',
        });
      } catch (e) {
        // 通知失败同样不能带走后面的订阅
        console.error(`[scheduler] 订阅「${sub.name}」跳期通知失败：`, e && e.message);
      }
    }
  }
  return stat;
}

/** 扣费前 / 试用到期提醒（每天最多各一条） */
function checkReminders(today = todayStr()) {
  const items = all(
    `SELECT s.* FROM subscriptions s
     JOIN ledgers l ON l.id = s.ledger_id
     WHERE s.status IN ('active','trial') AND l.is_archived = 0`
  );
  let n = 0;
  for (const sub of items) {
    const days = daysUntil(sub.next_charge_at, today);
    const ahead = Math.max(0, Number(sub.reminder_days) || 0);
    // 没开自动续费的订阅不会自动扣费：到期那天 runDue 会发「到期待确认」，
    // 这里再发一条「即将扣费」就是两条互相矛盾的提醒（一条说将扣费、一条说不会扣）
    // 用 canAutoCharge 而不是只看 auto_renew：外币 / 没选扣费账户 / 账户已停用的订阅到了点 charge() 会抛错，
    // 先发一条「将扣」再发一条「不会自动折算入账」是两条互相矛盾的提醒（页面「本月待扣」也已经按同一判据过滤）
    if (canAutoCharge(sub) && days !== null && days >= 0 && days <= ahead) {
      const key = `sub:${sub.id}:${sub.next_charge_at}`;
      n += notifyAll(ledgerWriterIds(sub.ledger_id), {
        kind: 'info', ledgerId: sub.ledger_id,
        title: `订阅即将扣费：${sub.name}`,
        body: `${days === 0 ? '今天' : days + ' 天后'}（${sub.next_charge_at}）将扣 ${subAmountText(sub)} |${key}`,
        link: '/subscriptions',
      });
    }
    if (sub.trial_ends_on) {
      const tDays = daysUntil(sub.trial_ends_on, today);
      if (tDays !== null && tDays >= 0 && tDays <= 3) {
        const key = `subtrial:${sub.id}:${sub.trial_ends_on}`;
        // 不会自动扣的订阅不能承诺「之后将按 X 扣费」：与上面「即将扣费」同一条门禁（canAutoCharge），
        // 否则用户被告知会扣、实际不会（仅提醒 / 外币 / 没选账户 / 账户已停用），到期才发现要手动处理
        const auto = canAutoCharge(sub);
        n += notifyAll(ledgerWriterIds(sub.ledger_id), {
          kind: 'warn', ledgerId: sub.ledger_id,
          title: `试用即将结束：${sub.name}`,
          body: (auto
            ? `${tDays === 0 ? '今天' : tDays + ' 天后'}结束试用，之后将按 ${subAmountText(sub)} ${cycleLabel(sub.cycle, sub.cycle_n)}扣费，不想续就先去取消`
            : `${tDays === 0 ? '今天' : tDays + ' 天后'}结束试用；这条订阅不会自动扣费（未开自动续费 / 外币 / 没选扣费账户 / 账户已停用），到期请手动记一笔`)
            + ` |${key}`,
          link: '/subscriptions',
        });
      }
    }
  }
  return n;
}

/* -------------------------------- 表单解析 -------------------------------- */

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 表单 → 订阅字段（网页端与开放 API / MCP 共用） */
function buildSubscription(body, userId, ledgerId) {
  const name = String(body.name || '').trim();
  // 负数与超大值不能落库：原来 Math.abs 会把 -9.99 悄悄记成 9.99，1e22 直接存成 REAL
  const amount = u.positiveCents(body.amount) ?? 0;
  const cycle = cycleOf(body.cycle);
  const cycleN = Math.max(1, Math.min(12, Number(body.cycle_n) || 1));
  const anchorDay = Math.max(1, Math.min(31, Number(body.anchor_day) || Number(todayStr().slice(8, 10))));
  // 年付月份：非数字会被 Math.max/min 保持成 NaN，node:sqlite 把 NaN 绑成 NULL ——
  // 订阅照建但「年付月份」被静默丢掉，firstChargeDate 不走锚点分支、advance() 也不认锚点月，
  // 扣费月份跟着基准日漂。填了就要是 1–12 的整数，否则直接报错。
  let anchorMonth = null;
  if (body.anchor_month) {
    const n = Number(body.anchor_month);
    if (!Number.isInteger(n) || n < 1 || n > 12) throw fieldError('年付月份要填 1–12 的整数', 'anchor_month');
    anchorMonth = n;
  }
  // 试用结束日 / 首次扣费日：格式对但日期不真实（2026-02-30、2026-13-45）必须报错 ——
  // 原来只验格式（^\d{4}-\d{2}-\d{2}$），这类值会原样落库：报表口径当场分裂（strftime 归到 3 月、
  // 字符串区间归到 2 月）、日历上彻底消失，advance() 还会静默跳过一整期；月份越界的值更会让订阅
  // 永久卡在「未来」永不扣费也不提醒。格式本身不对时按「没填」处理（与原来一致），不因笔误拒绝整份表单。
  const realDay = (v, field) => {
    const s = String(v == null ? '' : v).trim();
    if (!s || !DAY_RE.test(s)) return null;
    if (!txn.isValidDate(s)) throw new Error(`${field}不是真实存在的日期（${s}），请填 2026-01-31 这样的日期`);
    return s;
  };
  const trialEnds = realDay(body.trial_ends_on, '试用结束日');
  const status = ['trial', 'active', 'paused'].includes(body.status) ? body.status : 'active';

  // 首次扣费日：填了就用，填的日期已过则按周期顺延；试用中且未填则默认试用结束日
  let next = realDay(body.next_charge_at, '首次扣费日') || '';
  if (!next && trialEnds) next = trialEnds;
  if (!next) {
    // 一律按锚点日归位（weekly 直接取今天）：原来只有「年付 + 填了年付月份」走 firstChargeDate，
    // 其余周期直接取今天 —— 用户只把「扣费日」填成 15 时，订阅会在创建当天就被自动扣一期，首期被压成十几天。
    // 没填扣费日的订阅 anchor_day 为空，firstChargeDate 会退回起始日的日号，行为与原来一致。
    next = firstChargeDate({ cycle, anchor_month: anchorMonth, anchor_day: anchorDay, startFrom: todayStr() });
    // 「留空」推算出来的首次扣费日正好是今天时再推一期：表单帮助写的是「不会在创建当天就扣一期」，
    // 而「扣费日」预填的就是今天的日号 → firstChargeDate 直接返回今天，30 分钟内就被自动扣一期。
    // 真想今天就扣的用户可以显式填「下次扣费日 = 今天」（那条路径原样保留，不受影响）。
    if (next === todayStr()) {
      next = advance(next, { cycle, cycle_n: cycleN, anchor_day: anchorDay, anchor_month: anchorMonth });
    }
  }
  let guard = 0;
  while (next < todayStr() && guard++ < 500) next = advance(next, { cycle, cycle_n: cycleN, anchor_day: anchorDay, anchor_month: anchorMonth });

  return {
    name: name.slice(0, 40),
    icon: u.safeIcon(body.icon, '🧾'),
    plan: body.plan ? String(body.plan).slice(0, 40) : null,
    // 只放行 http(s)，避免 javascript: 之类的伪协议出现在「管理页」链接里
    vendor_url: u.safeUrl(body.vendor_url),
    amount_cents: amount,
    // 表单没选币种时按本位币：默认成外币的话，这条订阅一扣费就会被外币门禁拒绝。
    // 币种与账户同一口径（3–5 位字母）：原来 slice(0,8) 会把「人民币」这类垃圾原样写进 currency 列，
    // 之后 charge() 判成外币、这条订阅永久无法自动扣费，积压清单里一直挂着
    currency: parseSubCurrency(body.currency || txn.baseCurrency()),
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

/** 新建订阅。失败抛错，消息就是给调用方看的说明。 */
function createSubscription(ledgerId, body, userId) {
  const d = buildSubscription(body, userId, ledgerId);
  if (!d.name) throw fieldError('请填写订阅名称', 'name');
  if (!d.amount_cents) throw fieldError('请填写每期扣费金额', 'amount');
  // 开了自动续费就必须有扣费账户：自动扣费绕过内核直接写表，没账户会生成「无账户流水」——
  // 钱进了收支报表，任何账户余额都不动，而且不报错
  if (d.auto_renew && !d.account_id) {
    throw fieldError('开了「到期自动记账」就必须选扣费账户：没选的话，扣出来的流水不会改变任何账户余额', 'account_id');
  }
  const info = run(
    `INSERT INTO subscriptions (ledger_id, name, icon, plan, vendor_url, amount_cents, currency, cycle, cycle_n,
      anchor_month, anchor_day, account_id, category_id, auto_renew, trial_ends_on, next_charge_at,
      reminder_days, status, note, created_by_user_id, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ledgerId, d.name, d.icon, d.plan, d.vendor_url, d.amount_cents, d.currency, d.cycle, d.cycle_n,
    d.anchor_month, d.anchor_day, d.account_id, d.category_id, d.auto_renew, d.trial_ends_on, d.next_charge_at,
    d.reminder_days, d.status, d.note, d.created_by_user_id, nowStr()
  );
  return { id: Number(info.lastInsertRowid), ...d };
}

/**
 * 改订阅（PATCH 语义：没传的字段沿用原值）。失败抛错，消息就是给调用方看的说明。
 * 先把旧行映射回 buildSubscription 认的字段再叠加本次传入的：直接把 body 交给它会把没传的字段
 * 填成缺省（周期重置成按月、状态改回生效），「只改金额」就变成了一次静默重置。
 * 状态沿用网页端规则：提交了合法值才改，否则保留原值（buildSubscription 只认前三个）。
 * @returns {object} 与 createSubscription 同形（id + buildSubscription 的字段）
 */
function updateSubscription(ledgerId, id, body = {}, userId) {
  const old = get('SELECT * FROM subscriptions WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!old) throw notFound('订阅不存在');
  // 显式传了 undefined 的键不该盖掉旧值（{...base, ...body} 会把 undefined 一起铺上去）
  const patch = Object.fromEntries(Object.entries(body || {}).filter(([, v]) => v !== undefined));
  const merged = {
    name: old.name, icon: old.icon, plan: old.plan, vendor_url: old.vendor_url,
    amount: (Number(old.amount_cents) / 100).toFixed(2),
    currency: old.currency, cycle: old.cycle, cycle_n: old.cycle_n,
    anchor_month: old.anchor_month, anchor_day: old.anchor_day,
    account_id: old.account_id, category_id: old.category_id,
    auto_renew: old.auto_renew, trial_ends_on: old.trial_ends_on,
    next_charge_at: old.next_charge_at, reminder_days: old.reminder_days, note: old.note,
    ...patch,
  };
  const d = buildSubscription(merged, userId, ledgerId);
  if (!d.name || !d.amount_cents) throw fieldError('名称与金额不能为空', 'name,amount');
  if (d.auto_renew && !d.account_id) {
    throw fieldError('开了「到期自动记账」就必须选扣费账户：没选的话，扣出来的流水不会改变任何账户余额', 'account_id');
  }
  const status = ['trial', 'active', 'paused', 'canceled'].includes(patch.status) ? patch.status : old.status;
  // 没传下次扣费日、或传回来的值与库里一样，就**不写这一列**：buildSubscription 会把过去的扣费日顺延到未来
  // （写了就把积压的期数推走），而「读旧值 + 全列 UPDATE」会把调度器刚推进的日期盖回去 ——
  // 抢占守卫（WHERE next_charge_at = 读到的那期）下一轮就会再匹配一次，同一期被扣两次。
  // 网页表单每次保存都会把扣费日原样提交回来，所以「值没变」必须按没传来处理。
  const keepNext = patch.next_charge_at === undefined
    || String(patch.next_charge_at).slice(0, 10) === String(old.next_charge_at || '').slice(0, 10);
  const nextChargeAt = keepNext ? old.next_charge_at : d.next_charge_at;
  run(
    `UPDATE subscriptions SET name=?, icon=?, plan=?, vendor_url=?, amount_cents=?, currency=?, cycle=?, cycle_n=?,
      anchor_month=?, anchor_day=?, account_id=?, category_id=?, auto_renew=?, trial_ends_on=?,
      next_charge_at = CASE WHEN ? = 1 THEN next_charge_at ELSE ? END,
      reminder_days=?, status=?, note=? WHERE id=? AND ledger_id=?`,
    d.name, d.icon, d.plan, d.vendor_url, d.amount_cents, d.currency, d.cycle, d.cycle_n,
    d.anchor_month, d.anchor_day, d.account_id, d.category_id, d.auto_renew, d.trial_ends_on,
    keepNext ? 1 : 0, nextChargeAt,
    d.reminder_days, status, d.note, id, ledgerId
  );
  // 返回库里真正的那一期：没写这一列时调度器可能已经把它推进了
  const cur = get('SELECT next_charge_at FROM subscriptions WHERE id = ? AND ledger_id = ?', id, ledgerId);
  return { id: Number(id), ...d, next_charge_at: cur ? cur.next_charge_at : nextChargeAt, status };
}

/**
 * 删订阅（已生成的流水不受影响）。查不到返回 null，开放 API / MCP 由调用方转成 404。
 * @returns {{id: number, name: string}|null}
 */
function deleteSubscription(ledgerId, id) {
  const sub = get('SELECT id, name FROM subscriptions WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!sub) return null;
  run('DELETE FROM subscriptions WHERE id = ? AND ledger_id = ?', sub.id, ledgerId);
  return { id: Number(sub.id), name: sub.name };
}

module.exports = {
  CYCLE_MONTHS, CYCLE_LABEL, CYCLE_UNIT, STATUS_LABEL, MAX_CATCHUP,
  cycleOf, cycleLabel, statusLabel,
  DAY_RE, buildSubscription, createSubscription, updateSubscription, deleteSubscription,
  advance, firstChargeDate, daysUntil, lastDayOf, dueDates,
  annualCents, monthlyCents,
  decorate, overview, backlog, chargesOf,
  charge, runDue, checkReminders,
};
