'use strict';
/**
 * 后台定时任务
 *  - 周期账单自动记账
 *  - 预算超支 / 额度预警
 *  - 借贷到期提醒
 *  - 失效邀请码与会话清理
 * 每天执行一次 + 每 30 分钟兜底轮询
 */
const { all, get, run, tx, nowStr, todayStr, recalcBalances, TXN_TYPE_MAP } = require('../db');
const { notify, ledgerWriterIds, alreadyNotified } = require('./auth');
const { addDays, pad } = require('./util');
const txn = require('./txn');
const attach = require('./attachments');

/** 始终没有关联到交易的账单截图（识别失败、草稿留档等）保留多少天后清理 */
const ORPHAN_ATTACHMENT_DAYS = 30;
/** 开放 API 草稿模式显式要求留档（ai_status='kept'）的图片多留一阵，但一直没关联到交易也要清，否则会无限占盘 */
const KEPT_ATTACHMENT_DAYS = 90;
/** 周期账单积压时一次最多补几期：停机两年回来不能一次性补出几十笔把余额改乱 */
const CATCH_UP_MAX = 12;

/* ------------------------------ 周期账单自动记账 ----------------------------- */

/**
 * 解析周期规则的 payload。写入格式是 { items: [...], user_id }，兼容早期的纯数组 / 单个明细
 * @returns {object[]} 可记账的明细，解析不出时为空数组
 */
function ruleItems(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.items)) return payload.items;
  return [];
}

/** 周期账单的记账人：规则创建者优先（仍需是账本的可写成员），否则落到账本拥有者 */
function rulePostUser(rule, payload) {
  for (const id of [payload && payload.user_id, rule.ledger_owner_id]) {
    const m = id && get(
      "SELECT user_id FROM ledger_members WHERE ledger_id = ? AND user_id = ? AND role IN ('owner','admin','member')",
      rule.ledger_id, Number(id)
    );
    if (m) return Number(m.user_id);
  }
  return null;
}

/** 把执行日推进到下一个周期 */
function advanceRule(rule) {
  run('UPDATE recurring_rules SET last_run_at = ?, next_run_at = ? WHERE id = ?',
    rule.next_run_at, advanceDate(rule.next_run_at, rule), rule.id);
}

/** 把一条规则的明细写成流水（不推进执行日、不开事务）；返回入账笔数 */
function insertRuleItems(rule, items, userId, date) {
  let n = 0;
  for (const p of items) {
    const type = TXN_TYPE_MAP[p.type] ? p.type : 'expense';
    const amount = Math.abs(Math.round(Number(p.amount_cents) || 0));
    if (!amount || !Number.isFinite(amount)) continue;
    run(
      `INSERT INTO transactions
       (ledger_id, type, amount_cents, currency, rate, amount_base_cents, account_id, to_account_id, category_id,
        user_id, txn_date, note, merchant, status, source, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      rule.ledger_id, type, amount, p.currency || txn.baseCurrency(), 1, amount,
      p.account_id || null, p.to_account_id || null, p.category_id || null,
      userId, date, p.note || rule.name, p.merchant || null, 'cleared', 'recurring', nowStr(), nowStr()
    );
    n++;
  }
  return n;
}

/** 定时任务：按计划日期入账，执行日推进一个周期；返回入账笔数 */
function postRule(rule, items, userId) {
  return tx(() => {
    const n = insertRuleItems(rule, items, userId, rule.next_run_at);
    advanceRule(rule);
    return n;
  });
}

/**
 * 手动「立即记一笔」：以今天为交易日入账，执行日直接顺延到今天之后的下一个周期
 * （规则可能积压了好几期，不应要求用户连点好几次才追上）
 * @returns {{count:number, next:string}} 入账笔数与新的执行日
 */
function postRuleNow(rule, items, userId) {
  const today = todayStr();
  let next = today;
  for (let guard = 0; next <= today && guard < 500; guard++) next = advanceDate(next, rule);
  const count = tx(() => {
    const n = insertRuleItems(rule, items, userId, today);
    run('UPDATE recurring_rules SET last_run_at = ?, next_run_at = ? WHERE id = ?', nowStr(), next, rule.id);
    return n;
  });
  return { count, next };
}

function advanceDate(dateStr, rule) {
  const d = new Date(`${dateStr}T00:00:00`);
  const n = Math.max(1, Number(rule.interval_n) || 1);
  switch (rule.frequency) {
    case 'daily':
      d.setDate(d.getDate() + n);
      break;
    case 'weekly':
      d.setDate(d.getDate() + 7 * n);
      break;
    case 'yearly': {
      // 目标年份 = 当前年 + n，月份不变，日夹到该月最后一天：
      // 直接 setFullYear 会让 2/29 溢出到 3/1（2024-02-29 + 1 年 → 2025-03-01），规则从此每月漂移
      const target = new Date(d.getFullYear() + n, d.getMonth(), 1);
      const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
      return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(Math.min(d.getDate(), last))}`;
    }
    case 'monthly':
    default: {
      // 先定位目标年月再定日：直接在原日期上 setMonth 会让 31 号溢出到下下个月（1/31 → 3/3），
      // 锚点 29/30/31 的月付规则会整月跳过（2、4、6、9、11 月）。与 subscriptions.advance 同一写法。
      const day = Number(rule.day_of_month) || d.getDate();
      const target = new Date(d.getFullYear(), d.getMonth() + n, 1);
      const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
      return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(Math.min(day, last))}`;
    }
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function runDueRecurring(today = todayStr()) {
  // 已归档的账本不再自动记账
  const rules = all(
    `SELECT r.*, l.owner_id AS ledger_owner_id FROM recurring_rules r
     JOIN ledgers l ON l.id = r.ledger_id
     WHERE r.is_active = 1 AND l.is_archived = 0 AND r.next_run_at <= ?`,
    today
  );
  let created = 0;
  for (const rule of rules) {
    let payload;
    try { payload = JSON.parse(rule.payload); } catch { payload = null; }
    const items = ruleItems(payload);

    if (!rule.auto_post) {
      // 「仅提醒」模式：不入账，也不推进执行日（推进了就再也不会提醒）；同一执行日只提醒一次
      const dedupeKey = `recurring:${rule.id}:${rule.next_run_at}`;
      if (alreadyNotified(dedupeKey)) continue;
      for (const uid of ledgerWriterIds(rule.ledger_id)) {
        notify(uid, {
          kind: 'recurring', ledgerId: rule.ledger_id,
          title: `周期账单待确认：${rule.name}`,
          body: `计划日期 ${rule.next_run_at} |${dedupeKey}`,
          link: '/recurring',
        });
      }
      continue;
    }

    // 规则里没有可记的明细：只推进执行日，避免每次轮询都被取出来
    if (!items.length) { advanceRule(rule); continue; }
    // 明细没选账户（老规则是在「账户可留空」时建的）：不能生成无账户流水——
    // 钱会进收支、预算和报表，但任何账户余额都不动，而且不报错。
    // 转账明细缺转入账户、或两端是同一个账户，同样不能入账。
    // 不推进执行日：用户补上账户后下次轮询照常入账；同一执行日只提醒一次
    const broken = items.find((p) => !p.account_id
      || (p.type === 'transfer' && (!p.to_account_id || Number(p.to_account_id) === Number(p.account_id))));
    if (broken) {
      const dedupeKey = `recurring:noaccount:${rule.id}:${rule.next_run_at}`;
      if (!alreadyNotified(dedupeKey)) {
        for (const uid of ledgerWriterIds(rule.ledger_id)) {
          notify(uid, {
            kind: 'recurring', ledgerId: rule.ledger_id,
            title: `周期账单「${rule.name}」没选好账户，未自动记账`,
            body: `计划日期 ${rule.next_run_at}：请到周期账单里给每项明细选好账户（转账要选转出与转入两端） |${dedupeKey}`,
            link: '/recurring',
          });
        }
      }
      continue;
    }
    // 账本暂时没有可写成员：等有了再记
    const postAs = rulePostUser(rule, payload);
    if (!postAs) continue;

    // 积压多期时一次补齐（口径与手动「立即记一笔」一致），每期按它自己的计划日期入账。
    // 原来每次轮询只补一期：停机三个月回来要等三轮才追平，而手动点一次却会把积压全丢掉。
    let periods = 0;
    let current = rule;
    while (current.next_run_at <= today && periods < CATCH_UP_MAX) {
      created += postRule(current, items, postAs);
      periods++;
      const next = get('SELECT * FROM recurring_rules WHERE id = ?', rule.id);
      if (!next || !next.is_active) break;
      current = next;
    }
    if (periods) recalcBalances(rule.ledger_id);
    if (periods > 1) {
      // 去重键沿用 recurring: 前缀（通知页按这个前缀剥掉末尾的键，不能写成 recurring-catchup: 否则会显示给用户）
      const dedupeKey = `recurring:catchup:${rule.id}:${today}`;
      if (!alreadyNotified(dedupeKey)) {
        for (const uid of ledgerWriterIds(rule.ledger_id)) {
          notify(uid, {
            kind: 'recurring', ledgerId: rule.ledger_id,
            title: `周期账单「${rule.name}」补扣了 ${periods} 期`,
            body: `未到期期间积压的 ${periods} 期已按各自计划日期补入 |${dedupeKey}`,
            link: '/recurring',
          });
        }
      }
    }
  }
  return created;
}

/* -------------------------------- 预算预警 -------------------------------- */

function budgetPeriodRange(b, ref = new Date()) {
  const month = `${ref.getFullYear()}-${pad(ref.getMonth() + 1)}`;
  switch (b.period) {
    case 'yearly':
      return { start: `${ref.getFullYear()}-01-01`, end: `${ref.getFullYear()}-12-31`, label: `${ref.getFullYear()}年`, key: String(ref.getFullYear()) };
    case 'weekly': {
      const d = new Date(ref);
      const wd = (d.getDay() + 6) % 7; // 周一为一周开始
      const s = new Date(d.getTime() - wd * 86400000);
      const e = new Date(s.getTime() + 6 * 86400000);
      const f = (x) => `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
      const monday = f(s);
      return { start: f(s), end: f(e), label: `${monday} 当周`, key: monday };
    }
    case 'custom': {
      // 起止日写反时交换（照 reports.js parseRange 的做法）：区间颠倒会让 BETWEEN 恒为空、预算永远不预警
      const s = b.start_date || `${month}-01`;
      const e = b.end_date || `${month}-31`;
      const inverted = b.start_date && b.end_date && s > e;
      // 没填起止日的「自定义」（老数据）实际就是按月滚动：去重键必须带上月份，
      // 否则恒为 null_null，历史上只会预警一次，之后各月都不再提醒
      const hasRange = !!(b.start_date && b.end_date);
      return {
        start: inverted ? e : s, end: inverted ? s : e,
        label: hasRange ? '自定义周期' : month,
        key: hasRange ? `${b.start_date}_${b.end_date}` : month,
      };
    }
    case 'monthly':
    default:
      return { start: `${month}-01`, end: `${month}-31`, label: `${month}`, key: month };
  }
}

/**
 * 预算已用金额。收支口径与报表一致（见 txn.INCOME_TYPES / EXPENSE_TYPES）：
 * 转账、借贷、投资买卖不计入，否则同一页上「本月支出」和预算进度会两个数字对不上
 */
function budgetUsedInRange(b, start, end) {
  const types = b.trigger_type === 'income' ? txn.INCOME_TYPES : txn.EXPENSE_TYPES;
  const params = [b.ledger_id, start, end, ...types];
  let sql = `SELECT COALESCE(SUM(amount_base_cents),0) AS s FROM transactions
             WHERE ledger_id = ? AND deleted_at IS NULL AND txn_date BETWEEN ? AND ?
               AND type IN (${types.map(() => '?').join(',')})`;
  if (b.scope === 'category' && b.category_id) {
    sql += ' AND (category_id = ? OR category_id IN (SELECT id FROM categories WHERE parent_id = ?))';
    params.push(b.category_id, b.category_id);
  }
  if (b.scope === 'account' && b.account_id) {
    sql += ' AND account_id = ?';
    params.push(b.account_id);
  }
  return Number(get(sql, ...params)?.s || 0);
}

function checkBudgets() {
  // 已归档账本不再预警（口径与周期账单、订阅扣费一致）
  const budgets = all(
    'SELECT b.* FROM budgets b JOIN ledgers l ON l.id = b.ledger_id WHERE b.is_active = 1 AND l.is_archived = 0'
  );
  const ref = new Date();
  let alerted = 0;
  for (const b of budgets) {
    const range = budgetPeriodRange(b, ref);
    const used = budgetUsedInRange(b, range.start, range.end);
    const amount = Number(b.amount_cents) || 0;
    if (amount <= 0) continue;
    const ratio = (used / amount) * 100;
    const alertAt = Number(b.alert_pct) || 80;
    let level = null;
    if (ratio >= 100) level = 'over';
    else if (ratio >= alertAt) level = 'warn';
    if (!level) continue;
    const dedupeKey = `budget:${b.id}:${range.key}:${level}`;
    if (alreadyNotified(dedupeKey)) continue;
    const title = level === 'over'
      ? `预算超支：${b.name}`
      : `预算预警：${b.name}`;
    const body = `已用 ${(used / 100).toFixed(2)} / ${(amount / 100).toFixed(2)}（${ratio.toFixed(0)}%）|${dedupeKey}`;
    for (const uid of ledgerWriterIds(b.ledger_id)) {
      notify(uid, { kind: level === 'over' ? 'danger' : 'warn', ledgerId: b.ledger_id, title, body, link: '/budgets' });
    }
    alerted++;
  }
  return alerted;
}

/* -------------------------------- 借贷到期 -------------------------------- */

function checkDebts() {
  const today = todayStr();
  const soon = all(
    `SELECT d.* FROM debts d JOIN ledgers l ON l.id = d.ledger_id
     WHERE d.status = 'open' AND d.due_date IS NOT NULL AND d.due_date <= date(?, '+3 day') AND l.is_archived = 0`,
    today
  );
  let n = 0;
  for (const d of soon) {
    const dedupeKey = `debt:${d.id}:${d.due_date}`;
    if (alreadyNotified(dedupeKey)) continue;
    const overdue = d.due_date < today;
    const who = d.direction === 'receivable' ? `应收 ${d.counterparty}` : `应付 ${d.counterparty}`;
    for (const uid of ledgerWriterIds(d.ledger_id)) {
      notify(uid, {
        kind: overdue ? 'danger' : 'warn',
        ledgerId: d.ledger_id,
        title: `${overdue ? '已逾期' : '即将到期'}：${who}`,
        body: `金额 ${(d.balance_cents / 100).toFixed(2)}，到期日 ${d.due_date} |${dedupeKey}`,
        link: '/debts',
      });
    }
    n++;
  }
  return n;
}

/* ------------------------------- 储蓄目标提醒 ------------------------------ */

function checkGoals() {
  const today = todayStr();
  const goals = all(
    `SELECT g.* FROM goals g JOIN ledgers l ON l.id = g.ledger_id
     WHERE g.status = 'active' AND g.target_date IS NOT NULL AND g.target_date <= date(?, '+7 day') AND l.is_archived = 0`,
    today
  );
  let n = 0;
  for (const g of goals) {
    const dedupeKey = `goal:${g.id}:${g.target_date}`;
    if (alreadyNotified(dedupeKey)) continue;
    const left = Math.max(0, Number(g.target_cents) - Number(g.saved_cents));
    for (const uid of ledgerWriterIds(g.ledger_id)) {
      notify(uid, {
        kind: 'info', ledgerId: g.ledger_id,
        title: `储蓄目标临近：${g.name}`,
        body: `还差 ${(left / 100).toFixed(2)}，目标日 ${g.target_date} |${dedupeKey}`,
        link: '/goals',
      });
    }
    n++;
  }
  return n;
}

/* -------------------------------- 订阅扣费 --------------------------------- */

/**
 * 订阅扣费（到期自动记账）与提醒
 * 逻辑都在 lib/subscriptions.js，这里只做调度兜底与日志
 */
function runSubscriptions(today = todayStr()) {
  const subs = require('./subscriptions');
  const r = subs.runDue(today);
  const reminded = subs.checkReminders(today);
  return { charged: r.charged, renewed: r.renewed, notified: r.notified + reminded };
}

/* -------------------------------- 清理任务 -------------------------------- */

function cleanup() {
  try {
    run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
    run("DELETE FROM ledger_invites WHERE expires_at IS NOT NULL AND expires_at < ?", todayStr());
    // 过期 / 已用过的 AI 草稿
    run('DELETE FROM ai_drafts WHERE expires_at < ?', nowStr());
    // 始终没有关联到交易的账单截图（识别失败、没点确认等）：到期后连同文件一起清理，避免越积越多。
    // 开放 API 草稿模式显式要求留档的（ai_status='kept'）多留一阵，但一直没关联上也要清
    const cutoff = `${addDays(todayStr(), -ORPHAN_ATTACHMENT_DAYS)} 00:00:00`;
    const keptCutoff = `${addDays(todayStr(), -KEPT_ATTACHMENT_DAYS)} 00:00:00`;
    for (const a of all("SELECT id, ledger_id FROM attachments WHERE txn_id IS NULL AND ((ai_status != 'kept' AND created_at < ?) OR created_at < ?)", cutoff, keptCutoff)) {
      try { attach.removeById(a.ledger_id, a.id); } catch (e) { console.error('[scheduler] 清理未关联截图失败:', e.message); }
    }
  } catch { /* ignore */ }
}

/* --------------------------------- 调度入口 -------------------------------- */

/**
 * 装配根注入的附加任务（目前是账单小结）。放这里而不是在 scheduler 里 require，
 * 是因为小结要反过来用 scheduler 的预算区间函数，直接 require 会成环。
 */
let extraJobs = [];

function runDaily() {
  const r = { recurring: 0, budgets: 0, debts: 0, goals: 0, subscriptions: { charged: 0, renewed: 0, notified: 0 } };
  try { r.recurring = runDueRecurring(); } catch (e) { console.error('[scheduler] 周期账单失败:', e.message); }
  try { r.subscriptions = runSubscriptions(); } catch (e) { console.error('[scheduler] 订阅扣费失败:', e.message); }
  try { r.budgets = checkBudgets(); } catch (e) { console.error('[scheduler] 预算检查失败:', e.message); }
  try { r.debts = checkDebts(); } catch (e) { console.error('[scheduler] 借贷检查失败:', e.message); }
  try { r.goals = checkGoals(); } catch (e) { console.error('[scheduler] 目标检查失败:', e.message); }
  try { cleanup(); } catch { /* ignore */ }
  // 附加任务是异步的（要发网络请求）：不 await，失败只记日志，不拖住主调度
  for (const job of extraJobs) {
    try {
      const out = job();
      if (out && typeof out.then === 'function') out.catch((e) => console.error('[scheduler] 附加任务失败:', e.message));
    } catch (e) { console.error('[scheduler] 附加任务失败:', e.message); }
  }
  return r;
}

/**
 * @param {{extra?: Array<() => unknown>}} [opts] extra：每次调度额外跑的任务（由 server.js 装配）
 */
function initScheduler(opts = {}) {
  extraJobs = Array.isArray(opts.extra) ? opts.extra : [];
  // 启动时先跑一次（补上次停机期间漏掉的周期账单与订阅扣费）
  setTimeout(() => {
    const r = runDaily();
    const sub = r.subscriptions || {};
    if (r.recurring || r.budgets || r.debts || r.goals || sub.charged || sub.notified) {
      console.log(
        `[scheduler] 启动检查完成：周期账单 ${r.recurring} 笔 / 订阅扣费 ${sub.charged} 笔（转正 ${sub.renewed}）/ ` +
        `提醒 ${sub.notified} / 预算预警 ${r.budgets} / 借贷提醒 ${r.debts} / 目标提醒 ${r.goals}`
      );
    }
  }, 3000).unref?.();

  const timer = setInterval(() => {
    runDaily();
  }, 30 * 60 * 1000);
  timer.unref?.();
  return timer;
}

module.exports = { initScheduler, runDaily, runDueRecurring, runSubscriptions, checkBudgets, checkDebts, checkGoals, budgetPeriodRange, budgetUsedInRange, advanceDate, ruleItems, postRuleNow };
