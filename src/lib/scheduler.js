'use strict';
/**
 * 后台定时任务
 *  - 周期账单自动记账
 *  - 预算超支 / 额度预警
 *  - 借贷到期提醒
 *  - 信用卡 / 消费信贷的账单日与还款日提醒
 *  - 失效邀请码与会话清理
 * 每天执行一次 + 每 30 分钟兜底轮询
 */
const fs = require('node:fs');
const path = require('node:path');
const { all, get, run, tx, nowStr, todayStr, recalcBalances, TXN_TYPE_MAP, DATA_DIR } = require('../db');
const { notifyAll, ledgerWriterIds, notifyAdminIds } = require('./auth');
const { addDays, pad, fmtAmount, daysInMonth } = require('./util');
const txn = require('./txn');
const attach = require('./attachments');
const backupSweep = require('./backup-sweep');
const { notifyGoalDone } = require('./notify/goal-done');

/**
 * 让出事件循环一轮。整轮任务原来一口气跑完：积压多时（几十条规则 × 每条整本账重算，
 * 20 万行约 240ms/条）能连着堵几秒，期间 /healthz 与所有请求都挂着；步骤之间让一次，HTTP 就能插进来响应。
 */
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));

/**
 * 整轮是否正在跑。加了让出之后两轮可能交错（定时轮撞上手动触发、或上一轮跨过了下一个 30 分钟），
 * 必须互斥：同一批规则被两轮同时处理会重复入账。
 */
let roundRunning = false;

/** 周期账单积压时一次最多补几期：停机两年回来不能一次性补出几十笔把余额改乱 */
const CATCH_UP_MAX = 12;
/**
 * 跨轮补扣的时间窗：只补最近这么多天内的期数，更早的只推进执行日、不入账。
 * 单轮的 CATCH_UP_MAX 挡不住跨轮 —— 每 30 分钟一轮、每轮前进 12 期，停机两年的 daily 规则
 * 会在约 60 轮里把 730 期全补出来，与「不能一次性补出几十笔把余额改乱」的意图正相反。
 */
const MAX_CATCHUP_DAYS = 90;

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

/**
 * 只推进执行日、不动 last_run_at：被跳过的旧期数（超过 MAX_CATCHUP_DAYS）没有入账，
 * last_run_at 的语义是「上次入账的计划日」—— 写成跳过期的话，用户手里已经打开的「立即记一笔」
 * 表单会被 runSignature 判成「这条刚刚已经执行过」，尽管后台一分钱都没记。
 */
function advanceRuleWithoutPosting(rule) {
  run('UPDATE recurring_rules SET next_run_at = ? WHERE id = ?', advanceDate(rule.next_run_at, rule), rule.id);
}

/**
 * 还原宽限期内一律不清理（返回 true = 本轮别删）：还原后库里 attachments 回到备份时间点，
 * 之后上传 / 才挂到流水上的截图在库里要么没有行、要么 txn_id 回到 NULL，mtime / created_at 又是老的 ——
 * 不给宽限的话启动 3 秒那一轮就把它们删光（用户以为有 7 天）。
 * 「未关联截图」与「孤儿文件」两步共用这一份判据（原来只有后者看标记，前者会把还原后未关联的截图直接删掉）。
 * 标记读不出来（空文件 / 写了一半）时按「宽限仍在」处理：宁可暂停清理，也不能在还原刚完成时删图。
 */
function inRestoreGrace() {
  const graceFile = path.join(DATA_DIR, 'orphan-grace-until');
  try {
    if (!fs.existsSync(graceFile)) return false;
    const until = new Date(fs.readFileSync(graceFile, 'utf8').trim());
    if (Number.isFinite(until.getTime())) {
      if (until.getTime() > Date.now()) return true;
      try { fs.unlinkSync(graceFile); } catch { /* 删不掉就下一轮再试 */ }
      return false;
    }
    console.error('[scheduler] 还原宽限标记读不出来（内容不是日期）：本轮不清理截图，留着标记下一轮再试');
    return true;
  } catch (e) {
    console.error('[scheduler] 还原宽限标记读取失败：', e && e.message, '—— 本轮不清理截图');
    return true;
  }
}

/** 提醒类通知写不进去（DB 抖动）不能带走同轮后面的规则：只记日志 */
function safeNotify(userIds, payload, label) {
  try { return notifyAll(userIds, payload); } catch (e) {
    console.error(`[scheduler] ${label} 的通知写入失败：`, e && e.message);
    return 0;
  }
}

/**
 * 周期账单入账流水在 ai_json 里留下的归属标记：规则 id。
 * 「已入账次数」要按规则 id 精确统计（planning.js 的 /recurring），不能靠 note 模糊匹配——
 * 规则名互相包含（「房租」与「房租2」）会串号，明细自带备注时也对不上。
 * 选 ai_json 是因为它不会被编辑表单清掉（group_id 一编辑就被 saveSplits 清空，related_id 会被借贷 / 报销逻辑误读）。
 */
const ruleMarker = (ruleId) => JSON.stringify({ recurring_rule_id: Number(ruleId) });

/**
 * 把一条规则的明细写成流水（不推进执行日、不开事务）；返回入账笔数。
 * 币种一律取当前本位币：明细表单没有币种选择，payload 里那个值是创建时的本位币，之后改了站点本位币
 * 它就过期了 —— 配上 rate:1 会把旧币种金额当成新本位币记进账本，报表与净资产整体错一个汇率且没有提示。
 */
function insertRuleItems(rule, items, userId, date) {
  let n = 0;
  for (const p of items) {
    const type = Object.hasOwn(TXN_TYPE_MAP, p.type) ? p.type : 'expense';
    const amount = Math.abs(Math.round(Number(p.amount_cents) || 0));
    if (!amount || !Number.isFinite(amount)) continue;
    // 账户被停用 / 已删除：照记的话钱会从净资产里凭空消失（停用账户不进账户总览与净资产），宁可整条规则失败并通知
    for (const [id, what] of [[p.account_id, '扣款账户'], [p.to_account_id, '转入账户']]) {
      if (!id) continue;
      const a = get('SELECT name, is_archived FROM accounts WHERE id = ? AND ledger_id = ?', Number(id), Number(rule.ledger_id));
      if (!a) throw new Error(`${what}（#${id}）已不存在，请到周期账单里改一下这条规则的明细`);
      if (a.is_archived) throw new Error(`${what}「${a.name}」已停用，请到账户管理恢复它，或到周期账单里换一个账户`);
    }
    // 分类只影响报表归类、不影响钱：不存在 / 已归档 / 与收支类型不匹配一律落 null（钱照记），
    // 否则会记出编辑页改不动的流水（内核的 assertCategoryKind 会拒）
    const kind = txn.typeKind(type);
    let categoryId = null;
    if (p.category_id) {
      const c = get('SELECT id, kind, is_archived FROM categories WHERE id = ? AND (ledger_id IS NULL OR ledger_id = ?)', Number(p.category_id), Number(rule.ledger_id));
      if (c && !c.is_archived && (!kind || !c.kind || c.kind === kind)) categoryId = Number(c.id);
    }
    txn.insertTxnRow(rule.ledger_id, userId, {
      type, amount_cents: amount, currency: txn.baseCurrency(), rate: 1,
      account_id: p.account_id || null, to_account_id: p.to_account_id || null, category_id: categoryId,
      txn_date: date, note: p.note || rule.name, merchant: p.merchant || null,
      status: 'cleared', source: 'recurring', ai_json: ruleMarker(rule.id),
    });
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
 * 手动「立即记一笔」：以今天为交易日入账，执行日推进一期（积压的规则走 postRulePeriod，一次一期、不丢账）
 *
 * 下一期从**库里这一期**（rule.next_run_at）推进，不是从今天推进 —— 与 subscriptions.charge 同一口径。
 * 从今天推进的话，还没到期的规则（执行日 2027-03-15、今天 2026-12-29）会被改到今天之后的下一个周期
 * （2027-01-29）：执行日凭空提前、调度器按新日期多记几期用户从没排过的账；年付更会跳掉一期。
 * 今天到期（next_run_at = 今天）时两种算法结果相同。
 * @returns {{count:number, next:string}} 入账笔数与新的执行日
 */
function postRuleNow(rule, items, userId) {
  const today = todayStr();
  // 至少推进一期（把库里的这一期视为已记），再推进到今天之后（执行日是过去时不会被留在过去）
  let next = advanceDate(String(rule.next_run_at || today).slice(0, 10), rule);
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
      // 直接 setFullYear 会让 2/29 溢出到 3/1（2024-02-29 + 1 年 → 2025-03-01），规则从此每月漂移。
      // 锚点日取库里的 day_of_month（与 monthly 同一口径）：只用 d.getDate() 的话，2/29 的规则第一次推进被夹到 2/28
      // 之后就永远停在 28 号，闰年也回不去。老数据 day_of_month 为空时退回当前日号，行为不变。
      const day = Number(rule.day_of_month) || d.getDate();
      const target = new Date(d.getFullYear() + n, d.getMonth(), 1);
      const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
      return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(Math.min(day, last))}`;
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

/** 规则到 today 为止积压了哪些计划日期（只算日期、不写库）；上限 500 期，坏数据不至于把循环拖长 */
function duePeriods(rule, today) {
  const dates = [];
  for (let d = rule.next_run_at, guard = 0; d <= today && guard < 500; guard++) {
    dates.push(d);
    d = advanceDate(d, rule);
  }
  return dates;
}

async function runDueRecurring(today = todayStr(), errors = null) {
  // 已归档的账本不再自动记账；这里只取 id，循环里逐条重读（见下）
  const ids = all(
    `SELECT r.id FROM recurring_rules r
     JOIN ledgers l ON l.id = r.ledger_id
     WHERE r.is_active = 1 AND l.is_archived = 0 AND r.next_run_at <= ?`,
    today
  ).map((r) => Number(r.id));
  let created = 0;
  for (const id of ids) {
    // 每条规则之间让出事件循环：单条要入账 + 整本账重算（20 万行约 240ms），
    // 几十条同时到期时一口气跑完会把 /healthz 挂住
    await yieldToLoop();
    // 让出之后这条规则可能被停用 / 删除 / 改期、账本可能被归档：重读一次再处理
    //（事务内本来就会重读并在中途停下，这里只是别拿一条已经作废的规则去开事务）
    const rule = get(
      `SELECT r.*, l.owner_id AS ledger_owner_id FROM recurring_rules r
       JOIN ledgers l ON l.id = r.ledger_id
       WHERE r.id = ? AND r.is_active = 1 AND l.is_archived = 0 AND r.next_run_at <= ?`,
      id, today
    );
    if (!rule) continue;
    let payload;
    try { payload = JSON.parse(rule.payload); } catch { payload = null; }
    const items = ruleItems(payload);

    if (!rule.auto_post) {
      // 「仅提醒」模式：不入账，也不推进执行日（推进了就再也不会提醒）。
      // 键里必须带「逾期第几周」：执行日不推进，键若只带执行日就永远不变 —— 第一条提醒发出后
      // 之后的每一期都不再提醒（用户没看到就彻底断了；订阅侧因为扣费会推进 next_charge_at 才没这问题）。
      // 每 7 天最多重提一次，直到用户手动「立即记一笔」把执行日推进。
      const week = Math.floor(Math.max(0, daysBetween(rule.next_run_at, today)) / 7);
      const dedupeKey = `recurring:${rule.id}:${rule.next_run_at}:w${week}`;
      safeNotify(ledgerWriterIds(rule.ledger_id), {
        kind: 'recurring', ledgerId: rule.ledger_id,
        title: `周期账单待确认：${rule.name}`,
        body: `计划日期 ${rule.next_run_at} |${dedupeKey}`,
        link: '/recurring',
      });
      continue;
    }

    // 规则里没有可记的明细（payload 坏了 / 老格式）：原来静默推进执行日 —— 每一期都不入账、执行日照推、
    // 不写 errors、也不发通知，用户只看到「执行日一直在走、账没记」。改成与「没选账户」同一口径：
    // 不推进、每周最多提醒一次、进 errors（管理员点「立即执行」能点名）
    if (!items.length) {
      const week = Math.floor(Math.max(0, daysBetween(rule.next_run_at, today)) / 7);
      const dedupeKey = `recurring:noitems:${rule.id}:${rule.next_run_at}:w${week}`;
      safeNotify(ledgerWriterIds(rule.ledger_id), {
        kind: 'recurring', ledgerId: rule.ledger_id,
        title: `周期账单「${rule.name}」读不出明细，未自动记账`,
        body: `计划日期 ${rule.next_run_at}：这条规则的明细读不出来（可能是很早以前建的或被手工改过），请到周期账单里重新保存一次 |${dedupeKey}`,
        link: '/recurring',
      }, `周期账单「${rule.name}」读不出明细`);
      if (errors) errors.push({ step: '周期账单', message: `「${rule.name}」读不出明细，未自动记账` });
      continue;
    }
    // 明细没选账户（老规则是在「账户可留空」时建的）：不能生成无账户流水——
    // 钱会进收支、预算和报表，但任何账户余额都不动，而且不报错。
    // 转账明细缺转入账户、或两端是同一个账户，同样不能入账。
    // 不推进执行日：用户补上账户后下次轮询照常入账；同一执行日只提醒一次
    const broken = txn.findBrokenRuleItem(items);
    if (broken) {
      // 同上：规则没推进执行日，键带「逾期第几周」才会在用户补好账户之前每周重提一次
      const week = Math.floor(Math.max(0, daysBetween(rule.next_run_at, today)) / 7);
      const dedupeKey = `recurring:noaccount:${rule.id}:${rule.next_run_at}:w${week}`;
      safeNotify(ledgerWriterIds(rule.ledger_id), {
        kind: 'recurring', ledgerId: rule.ledger_id,
        title: `周期账单「${rule.name}」没选好账户，未自动记账`,
        body: `计划日期 ${rule.next_run_at}：请到周期账单里给每项明细选好账户（转账要选转出与转入两端） |${dedupeKey}`,
        link: '/recurring',
      });
      continue;
    }
    // 账本暂时没有可写成员：等有了再记。原来静默 continue —— 管理员点「立即执行」看到「周期账单 0 笔」，
    // 与「本来就没到期」无法区分
    const postAs = rulePostUser(rule, payload);
    if (!postAs) {
      const week = Math.floor(Math.max(0, daysBetween(rule.next_run_at, today)) / 7);
      const dedupeKey = `recurring:noactor:${rule.id}:${rule.next_run_at}:w${week}`;
      // 收件人用账本管理员：这条规则的前提就是「没有可写成员」，ledgerWriterIds 这时是空的
      safeNotify(notifyAdminIds(rule.ledger_id), {
        kind: 'recurring', ledgerId: rule.ledger_id,
        title: `周期账单「${rule.name}」没有可记账的成员，未自动记账`,
        body: `计划日期 ${rule.next_run_at}：这个账本现在没有可写成员（创建者被降级或移出），请到「成员权限」里恢复一个可写成员 |${dedupeKey}`,
        link: '/members',
      }, `周期账单「${rule.name}」没有可写成员`);
      if (errors) errors.push({ step: '周期账单', message: `「${rule.name}」没有可记账的成员，未自动记账` });
      continue;
    }

    // 积压多期时一次补齐（口径与手动「立即记一笔」一致），每期按它自己的计划日期入账。
    // 原来每次轮询只补一期：停机三个月回来要等三轮才追平，而手动点一次却会把积压全丢掉。
    // 补扣前先把积压期数与期间落进日志：余额一次跳变多期时，日志里得有据可查
    const backlog = duePeriods(rule, today);
    if (backlog.length > 1) {
      console.log(
        `[scheduler] 周期账单「${rule.name}」(#${rule.id}) 积压 ${backlog.length} 期` +
        `（${backlog[0]} ~ ${backlog[backlog.length - 1]}），本次最多补 ${Math.min(backlog.length, CATCH_UP_MAX)} 期`
      );
    }
    // 补扣与余额重算同生共死：分开的话重算失败会留下「流水已入库、执行日已推进、余额停在旧值」，
    // 而下一轮轮询不会再补（日期已经推走），用户只看到余额不对。postRule 自带 tx()，嵌套时是 SAVEPOINT。
    let posted;
    try {
      posted = tx(() => {
        let periods = 0;
        let n = 0;
        let skippedOld = 0;
        // 真正入账的首末计划日：有跳期（cutoff 之前的期数只推进不入账）时，
        // 通知里写 backlog[0] ~ backlog[periods-1] 会把「被跳过的那几期」说成已补入
        let postedFirst = null;
        let postedLast = null;
        let current = rule;
        // cutoff 之前的期数只推进执行日、不入账（见 MAX_CATCHUP_DAYS）
        const cutoff = addDays(today, -MAX_CATCHUP_DAYS);
        let guard = 0;
        for (; current.next_run_at <= today && periods < CATCH_UP_MAX && guard < 5000; guard++) {
          if (current.next_run_at < cutoff) {
            skippedOld++;
            advanceRuleWithoutPosting(current);
          } else {
            // postRule 会把执行日推进到下一期，所以要在调用前取这一期的计划日
            const planned = String(current.next_run_at).slice(0, 10);
            if (!postedFirst) postedFirst = planned;
            postedLast = planned;
            n += postRule(current, items, postAs);
            periods++;
          }
          const next = get('SELECT * FROM recurring_rules WHERE id = ?', rule.id);
          if (!next || !next.is_active) break;
          current = next;
        }
        // guard 触顶（积压超过 5000 期：周付约 96 年，多半是起始日填成了很久以前）时执行日还停在过去，
        // 这一轮只推进了一部分 —— 通知不能说「已推到最近 N 天内」
        //（单轮 12 期触顶那一档同理，见下面通知里对执行日的复查）
        const guardHit = guard >= 5000 && current.next_run_at <= today && periods < CATCH_UP_MAX;
        if (periods) recalcBalances(rule.ledger_id);
        return { n, periods, skippedOld, postedFirst, postedLast, guardHit };
      });
    } catch (e) {
      // 单条规则失败不能带走同轮其它规则：原来这里抛出去整个 runDueRecurring 就中断了，
      // 排在它后面的规则这一轮都不入账；这条坏规则每轮都失败的话，后面的规则就永远入不了账。
      const msg = String((e && e.message) || e).slice(0, 120);
      console.error(`[scheduler] 周期账单「${rule.name}」(#${rule.id}，账本 ${rule.ledger_id}) 入账失败：`, e && e.message);
      // 但失败不能只留在容器日志里：事务回滚 → next_run_at 不推进 → 每 30 分钟重试一次、永远重试，
      // 钱没进账、余额不动、报表少一块，家里没人知道（容器日志 20m×5 还会轮转掉）。
      // 两处都补：进 r.errors（管理员点「立即执行」能点名）+ 站内通知（去重键按执行日，同一执行日只提醒一次）
      if (errors) errors.push({ step: '周期账单', message: `「${rule.name}」入账失败：${msg}` });
      const dedupeKey = `recurring:failed:${rule.id}:${rule.next_run_at}`;
      // 通知写不进去（DB 抖动）也不能带走同轮后面的规则：用 safeNotify（只记日志），别让这里抛出
      safeNotify(ledgerWriterIds(rule.ledger_id), {
        kind: 'warn', ledgerId: rule.ledger_id,
        title: `周期账单「${rule.name}」自动记账失败`,
        body: `计划日期 ${rule.next_run_at}：${msg}。请到周期账单里检查这条规则的明细（账户 / 分类是否还在） |${dedupeKey}`,
        link: '/recurring',
      }, '周期账单入账失败');
      continue;
    }
    created += posted.n;
    const periods = posted.periods;
    if (posted.skippedOld > 0) {
      // 跳过的旧期数要说出来：钱没记、执行日却推走了，用户只看到余额少了一截
      const key = `recurring:skipold:${rule.id}:${today}`;
      // 执行日还停在过去 = 这一轮只推进了一部分：guard 触顶，或单轮 12 期触顶把剩下的留给后面几轮。
      // 后者原来只靠 posted.guardHit 判断（那一行的 periods < CATCH_UP_MAX 正好把这一档排除了），
      // 于是通知照样说「已推到最近 N 天内」—— 用户以为积压处理完了，实际后续轮次还会继续补扣、余额多次跳变。
      const behind = String((get('SELECT next_run_at AS n FROM recurring_rules WHERE id = ?', rule.id) || {}).n || '').slice(0, 10) <= today;
      safeNotify(ledgerWriterIds(rule.ledger_id), {
        kind: 'warn', ledgerId: rule.ledger_id,
        title: `周期账单「${rule.name}」有 ${posted.skippedOld} 期未补记`,
        body: `超过 ${MAX_CATCHUP_DAYS} 天的积压期数不再自动补记（避免一次性把余额改乱），`
          + (posted.guardHit || behind
            ? '积压太多，本轮只推进了一部分，后续轮次会继续处理'
            : `执行日已推到最近 ${MAX_CATCHUP_DAYS} 天内`)
          + `；需要补请到周期账单里手动处理 |${key}`,
        link: '/recurring',
      }, '周期账单跳过旧期');
    }
    if (periods > 1) {
      // 去重键沿用 recurring: 前缀（通知页按这个前缀剥掉末尾的键，不能写成 recurring-catchup: 否则会显示给用户）。
      // 键里带本批首末期间而不是 today：积压超过 CATCH_UP_MAX 时下一轮还会再补一批，
      // 按 today 去重会让后面几批静默入账，余额跳变无迹可寻
      const from = posted.postedFirst || backlog[0];
      const to = posted.postedLast || backlog[periods - 1];
      const dedupeKey = `recurring:catchup:${rule.id}:${from}~${to}`;
      safeNotify(ledgerWriterIds(rule.ledger_id), {
        kind: 'recurring', ledgerId: rule.ledger_id,
        title: `周期账单「${rule.name}」补扣了 ${periods} 期`,
        body: `积压的 ${from} ~ ${to} 共 ${periods} 期已按各自计划日期补入 |${dedupeKey}`,
        link: '/recurring',
      }, '周期账单补扣');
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
      // 用 setDate 而不是毫秒减法：有夏令时的时区里「减 86400000 毫秒」可能落到前一天或后一天
      const s = new Date(d.getFullYear(), d.getMonth(), d.getDate() - wd);
      const e = new Date(s.getFullYear(), s.getMonth(), s.getDate() + 6);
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
      // 否则恒为 null-null，历史上只会预警一次，之后各月都不再提醒
      const hasRange = !!(b.start_date && b.end_date);
      return {
        start: inverted ? e : s, end: inverted ? s : e,
        // 自定义周期要显示实际起止日：原来只写「自定义周期」，同屏的「已用 / 还剩 / 剩余每天可用」无从核对区间
        label: hasRange ? `${inverted ? e : s} ~ ${inverted ? s : e}` : month,
        // 起止日之间用 - 不用 _：去重是 notifications.body LIKE '%键%'，_ 在 LIKE 里是「任意单字符」通配符
        key: hasRange ? `${b.start_date}-${b.end_date}` : month,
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
    // 收入型预算达标是好事：原来与支出型走同一分支，标题写「预算超支」、级别 danger（红色）——
    // 用户会以为账错了。账单小结里已经按 trigger_type 修过同一个问题（digest.js 的 over: !income && used > amount），
    // 通知与预算页（budgets.ejs）这里一并对齐。
    const income = String(b.trigger_type) === 'income';
    const dedupeKey = `budget:${b.id}:${range.key}:${income ? 'income:' : ''}${level}`;
    const title = income
      ? (level === 'over' ? `收入目标已达成：${b.name}` : `收入目标接近达成：${b.name}`)
      : (level === 'over' ? `预算超支：${b.name}` : `预算预警：${b.name}`);
    const body = income
      ? `已入 ${fmtAmount(used)} / 目标 ${fmtAmount(amount)}（${ratio.toFixed(0)}%）|${dedupeKey}`
      : `已用 ${fmtAmount(used)} / ${fmtAmount(amount)}（${ratio.toFixed(0)}%）|${dedupeKey}`;
    if (notifyAll(ledgerWriterIds(b.ledger_id), { kind: income ? 'info' : (level === 'over' ? 'danger' : 'warn'), ledgerId: b.ledger_id, title, body, link: '/budgets' })) alerted++;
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
    const overdue = d.due_date < today;
    const dueToday = d.due_date === today;
    // 键里必须带状态：到期前发过「即将到期」之后，到期日一过就再也发不出「已逾期」了（同一个键已经存在）；
    // 到期当天单独一档（与账户还款日提醒 checkDueDays 的「今天还款」对齐）—— 当天是最关键的一次提醒，
    // 原来当天也说「即将到期」，用户以为还有时间，错过就变成「已逾期」
    const dedupeKey = dueToday
      ? `debt:${d.id}:${d.due_date}:today`
      : `debt:${d.id}:${d.due_date}:${overdue ? 'overdue' : 'soon'}`;
    const who = d.direction === 'receivable' ? `应收 ${d.counterparty}` : `应付 ${d.counterparty}`;
    if (notifyAll(ledgerWriterIds(d.ledger_id), {
      kind: overdue || dueToday ? 'danger' : 'warn',
      ledgerId: d.ledger_id,
      title: `${overdue ? '已逾期' : (dueToday ? '今天到期' : '即将到期')}：${who}`,
      body: `金额 ${fmtAmount(d.balance_cents)}，到期日 ${d.due_date} |${dedupeKey}`,
      link: '/debts',
    })) n++;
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
    const left = Math.max(0, Number(g.target_cents) - Number(g.saved_cents));
    // 已经存够了就别提醒「还差 0.00」（先判这个，别把键占掉）
    if (left <= 0) continue;
    // 目标日已过：单独一个键 + 「已过期」文案。原来和「临近」共用一个键 —— 到期前提醒过一次之后就永远静默，
    // 而且过期后还叫「临近」会误导
    const overdue = g.target_date < today;
    const dedupeKey = `goal:${g.id}:${g.target_date}:${overdue ? 'overdue' : 'soon'}`;
    if (notifyAll(ledgerWriterIds(g.ledger_id), {
      kind: overdue ? 'warn' : 'info', ledgerId: g.ledger_id,
      title: `${overdue ? '储蓄目标已过期' : '储蓄目标临近'}：${g.name}`,
      body: `还差 ${fmtAmount(left)}，目标日 ${g.target_date} |${dedupeKey}`,
      link: '/goals',
    })) n++;
  }
  // 目标达成通知的补发（改低目标金额 / 改删关联流水那两条路径写 status 的地方在内核，没法在那里发通知）：
  // 单独一个模块，done 且还没发过的发一条，与「存入」那条共用同一个去重键，不会重复
  n += notifyGoalDone();
  return n;
}

/* --------------------- 信用卡 / 消费信贷：账单日与还款日提醒 -------------------- */

/** 还款日提前几天提醒（含还款日当天） */
const DUE_AHEAD_DAYS = 3;
/** 账单日提醒窗口：账单日当天与前一天各算一次（当期只发一条） */
const BILL_AHEAD_DAYS = 1;

/**
 * today 当天或之后最近一次「几号」落在哪天。
 * 月内放不下（31 号遇 2 月）就收敛到当月最后一天，与 advanceDate / subscriptions.advance 同一口径。
 * @param {string} today YYYY-MM-DD
 * @param {number} day 1–31
 * @returns {string} YYYY-MM-DD
 */
function nextDayOfMonth(today, day) {
  const [y, m, d] = today.split('-').map(Number);
  const month = `${y}-${pad(m)}`;
  const inThis = Math.min(day, daysInMonth(month));
  if (inThis >= d) return `${month}-${pad(inThis)}`;
  const nextY = m === 12 ? y + 1 : y;
  const nextM = m === 12 ? 1 : m + 1;
  const nextMonth = `${nextY}-${pad(nextM)}`;
  return `${nextMonth}-${pad(Math.min(day, daysInMonth(nextMonth)))}`;
}

/** 两个 YYYY-MM-DD 相差几天（按 UTC 取整，不受夏令时拨钟影响） */
function daysBetween(from, to) {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000);
}

/** 距离某天还有几天的口语说法 */
const whenText = (days) => (days === 0 ? '今天' : days === 1 ? '明天' : `${days} 天后`);

/**
 * 提醒文案里的金额。统一走 util.fmtAmount（不手写 toFixed）。
 * 币种用**站点本位币**而不是账户自己的 currency：账户余额与额度一律是本位币（内核按 amount_base_cents
 * 累加，accounts.currency 只是账户的标签），用账户币种会把「欠 ¥715」写成「欠 715.00（USD）」。
 */
const amountText = (cents) => `${fmtAmount(cents)}（${txn.baseCurrency()}）`;

/** 账户当前欠款（信用卡 / 消费信贷余额为负）与额度，凑成一句金额说明 */
function balanceParts(a) {
  const debt = Math.max(0, -Number(a.balance_cents || 0));
  const parts = [debt > 0 ? `当前欠款 ${amountText(debt)}` : '当前没有欠款'];
  if (Number(a.credit_limit) > 0) parts.push(`额度 ${amountText(a.credit_limit)}`);
  return parts.join('，');
}

/**
 * 还款日提醒：距离还款日 DUE_AHEAD_DAYS 天内（含当天）且当期没提醒过就发一条。
 * 去重键 = 账户 id + 这一期还款日所在的年-月（不是今天的月份）：1/30 提醒 2/2 的还款用的是 2 月的键，
 * 不会和 1 月那期串号，同一期无论轮询多少次只发一次。
 * @param {string} [today] YYYY-MM-DD，测试注入固定日期用
 * @returns {number} 本次发出的提醒条数
 */
function checkDueDays(today = todayStr()) {
  const accounts = all(
    `SELECT a.* FROM accounts a JOIN ledgers l ON l.id = a.ledger_id
     WHERE a.due_day IS NOT NULL AND a.is_archived = 0 AND l.is_archived = 0`
  );
  let n = 0;
  for (const a of accounts) {
    // 单个账户出错（比如脏数据）不能连带后面的账户都不提醒
    try {
      const day = Number(a.due_day);
      if (!Number.isInteger(day) || day < 1 || day > 31) continue;
      const dueDate = nextDayOfMonth(today, day);
      const days = daysBetween(today, dueDate);
      if (days < 0 || days > DUE_AHEAD_DAYS) continue;
      const dedupeKey = `card-due:${a.id}:${dueDate.slice(0, 7)}`;
      if (notifyAll(ledgerWriterIds(a.ledger_id), {
        kind: days === 0 ? 'danger' : 'warn', ledgerId: a.ledger_id,
        title: `${days === 0 ? '今天还款' : '还款日临近'}：${a.name}`,
        body: `${a.name} 还款日 ${dueDate}（${whenText(days)}），${balanceParts(a)} |${dedupeKey}`,
        link: '/accounts',
      })) n++;
    } catch (e) {
      console.error(`[scheduler] 还款日提醒失败（账户 #${a.id}）:`, e.message);
    }
  }
  return n;
}

/**
 * 账单日提醒：账单日当天或前一天提醒一次，提醒去核对账单。
 * 去重键同样是账户 id + 这一期账单日所在的年-月。
 * @param {string} [today] YYYY-MM-DD，测试注入固定日期用
 * @returns {number} 本次发出的提醒条数
 */
function checkBillDays(today = todayStr()) {
  const accounts = all(
    `SELECT a.* FROM accounts a JOIN ledgers l ON l.id = a.ledger_id
     WHERE a.bill_day IS NOT NULL AND a.is_archived = 0 AND l.is_archived = 0`
  );
  let n = 0;
  for (const a of accounts) {
    try {
      const day = Number(a.bill_day);
      if (!Number.isInteger(day) || day < 1 || day > 31) continue;
      const billDate = nextDayOfMonth(today, day);
      const days = daysBetween(today, billDate);
      if (days < 0 || days > BILL_AHEAD_DAYS) continue;
      const dedupeKey = `card-bill:${a.id}:${billDate.slice(0, 7)}`;
      const tail = days === 0 ? '账单已出，记得核对' : '账单明天出，记得留意';
      if (notifyAll(ledgerWriterIds(a.ledger_id), {
        kind: 'info', ledgerId: a.ledger_id,
        title: `账单日提醒：${a.name}`,
        body: `${a.name} 账单日 ${billDate}（${whenText(days)}），${balanceParts(a)}，${tail} |${dedupeKey}`,
        link: '/accounts',
      })) n++;
    } catch (e) {
      console.error(`[scheduler] 账单日提醒失败（账户 #${a.id}）:`, e.message);
    }
  }
  return n;
}

/* -------------------------------- 订阅扣费 --------------------------------- */

/**
 * 订阅扣费（到期自动记账）与提醒
 * 逻辑都在 lib/subscriptions.js，这里只做调度兜底与日志
 */
async function runSubscriptions(today = todayStr()) {
  const subs = require('./subscriptions');
  // 先提醒再扣费：扣费会把 next_charge_at 推到下期，reminder_days=0（「当天提醒」）的自动续费订阅
  // 就会因为 days 已经变成 30 而永远收不到提醒。提醒失败不能挡住扣费，所以各自兜底。
  let reminded = 0;
  try { reminded = subs.checkReminders(today); } catch (e) { console.error('[scheduler] 订阅提醒失败：', e.message); }
  await yieldToLoop();
  // runDue / checkReminders 内部仍是同步的（verify-subscriptions 直接同步调用它们，改成异步要动整套测试）：
  // 订阅扣费这一步内部还会一口气跑完，极端情况（20 万行 + 几十条同时到期）仍可能堵几秒，
  // 但已经小于 Docker HEALTHCHECK 的 15 秒超时，且不再与其它步骤连成一段
  const r = subs.runDue(today);
  return { charged: r.charged, renewed: r.renewed, notified: r.notified + reminded };
}

/* -------------------------------- 清理任务 -------------------------------- */

function cleanup() {
  // 每一步各自兜底并记日志：某一步出错（比如老库缺列）不能连带后面的清理一起不做。
  // 原来整段共用一个 try/catch 且静默吞掉，第一句失败就等于整个清理任务永久失效
  const step = (label, fn) => {
    try { fn(); } catch (e) { console.error(`[scheduler] 清理任务「${label}」失败:`, e.message); }
  };
  step('过期会话', () => run('DELETE FROM sessions WHERE expires_at < ?', Date.now()));
  // 陈旧匿名会话：老版本给匿名会话（登录页 / 爬虫 / 扫描）也写了 30 天 TTL 且 rolling 续期，
  // 线上实测攒了 16094 行 / 3.9MB（占主库 31%），且没有一个过期 —— 上面那条「过期会话」对它们完全无效。
  // 新代码匿名只给 2 小时且不续期（见 auth.js 的 ANON_SESSION_MS）；这条把「expires_at 远超 2 小时」
  // 的匿名行一次性收掉。判据用 user_id IS NULL + expires_at > 现在 + 2 小时：正常匿名会话不可能超过这个值。
  step('陈旧匿名会话', () => run('DELETE FROM sessions WHERE user_id IS NULL AND expires_at > ?', Date.now() + 2 * 60 * 60 * 1000));
  step('失效邀请码', () => run("DELETE FROM ledger_invites WHERE expires_at IS NOT NULL AND expires_at < ?", todayStr()));
  // 用户删掉的截图在 uploads/.trash 里留 30 天，之后清掉（误删可从 NAS 找回）
  step('回收站截图', () => {
    const n = attach.purgeTrash();
    if (n) console.log(`[scheduler] 清理回收站截图 ${n} 个（超过 ${attach.TRASH_KEEP_DAYS} 天）`);
  });
  // 备份临时副本与 pre-restore-*：原来只在进程启动时清一次，反复还原排障（同一个进程里）会线性吃掉数据卷
  step('备份临时文件', () => { backupSweep.sweepBackupTemps(); backupSweep.sweepPreRestoreBackups(); });
  // AI 记账的防重指纹（窗口 24 小时）：留 7 天足够覆盖「隔一天又发同一句」的误判，再久只会占地方
  step('AI 防重指纹', () => run('DELETE FROM ai_confirms WHERE created_at < ?', `${addDays(todayStr(), -7)} 00:00:00`));
  // 通知表：已读且超过 90 天、且**没有去重键**的删掉。未读的一条都不动（用户还没看）。
  // 带去重键的一律不删：alreadyNotified 靠这张表判断「同一期只提醒一次」，键长期不变的提醒
  //（未开自动记账的周期账单、长期逾期的借贷 / 目标）一旦被清掉，下一轮就会再发一遍。
  // 代价要说清：调度 / 订阅 / 小结写的通知**每一条都带键**，所以这一步实际上只删得掉历史遗留的
  // 无键行，调度产生的通知只增不减。量级很小（每条几十字节、每年几百行），真要按期清理得把去重状态
  // 搬到独立的轻量表（像 digest_runs 那样每期一行）。
  step('旧通知', () => run('DELETE FROM notifications WHERE is_read = 1 AND dedupe_key IS NULL AND created_at < ?', `${addDays(todayStr(), -90)} 00:00:00`));
  // 过期 / 已用过的 AI 草稿
  step('AI 草稿', () => run('DELETE FROM ai_drafts WHERE expires_at < ?', nowStr()));
  // 幂等键原来只在「带键的写」里顺手清：令牌停写之后旧行永久驻留，这里按同一个 24 小时窗口兜底清一次
  step('过期幂等键', () => run('DELETE FROM api_idempotency WHERE created_at < ?', nowStr(new Date(Date.now() - 24 * 3600 * 1000))));
  // 始终没有关联到交易的账单截图（识别失败、没点确认等）：到期后连同文件一起清理，避免越积越多。
  // 开放 API 草稿模式显式要求留档的（ai_status='kept'）多留一阵，但一直没关联上也要清
  step('未关联截图', () => {
    // 还原宽限期内不清理：备份时间点之前上传、之后才挂到流水上的截图，还原后 txn_id 回到 NULL、
    // created_at 却是老的 —— 原来这一步不看宽限标记，还原后 3 秒就把它们连文件一起删了
    if (inRestoreGrace()) return;
    const cutoff = `${addDays(todayStr(), -attach.ORPHAN_ATTACHMENT_DAYS)} 00:00:00`;
    const keptCutoff = `${addDays(todayStr(), -attach.KEPT_ATTACHMENT_DAYS)} 00:00:00`;
    const ORPHAN_CLEAN_BATCH = 300;
    // 一次最多清 ORPHAN_CLEAN_BATCH 行：还原后或积压几千张时，单轮几千次同步 unlink 会逼近 /healthz 的 15 秒超时；
    // 剩下的下一轮（30 分钟后）接着清
    for (const a of all(
      "SELECT id, ledger_id FROM attachments WHERE txn_id IS NULL AND ((ai_status != 'kept' AND created_at < ?) OR created_at < ?)"
      + ' ORDER BY created_at, id LIMIT ?', cutoff, keptCutoff, ORPHAN_CLEAN_BATCH)) {
      try { attach.removeById(a.ledger_id, a.id); } catch (e) { console.error('[scheduler] 清理未关联截图失败:', e.message); }
    }
  });
  // 磁盘上的孤儿文件（没有 attachments 行的截图）：写文件与写库之间进程被杀、unlink 失败、
  // 还原备份后库与磁盘不同步都会留下。它们不计入 2GB 配额，也没有任何任务回收 ——
  // 磁盘悄悄写满后 SQLite 写不进去，整个应用就不可用了。
  // 只删 7 天前修改过的（正在上传、刚写完还没提交的行不能碰）；头像目录不扫（它们记在 users.avatar_path）。
  step('孤儿文件', () => {
    const root = attach.uploadsRoot();
    if (!fs.existsSync(root)) return;
    // 还原宽限期（与「未关联截图」共用 inRestoreGrace）：标记由还原上传时写入（data/orphan-grace-until），
    // 过期后照常清理；读不出来时按「宽限仍在」处理
    if (inRestoreGrace()) return;
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    let removed = 0;
    // 一次取全量 rel_path 在内存里比对：原来逐个文件查一次库，1 万张截图就是 1 万次同步查询
    // （本机 1–3 秒、NAS 上更慢，全部在主线程；5 万张时单轮可能逼近 /healthz 的 15 秒超时）
    const known = new Set(all('SELECT rel_path FROM attachments').map((r) => String(r.rel_path)));
    // 只扫月份子目录（YYYYMM）并按轮转每轮最多 ORPHAN_SCAN_BATCH 个：截图攒到上万张、分布在几十个月份时，
    // 每轮只 stat 其中一小部分，不再每 30 分钟把整个 uploads 遍历一遍。目录少（≤ 批大小）时全量扫，
    // 小账本与回归用例不受轮转影响。
    const monthDirs = fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^\d{6}$/.test(e.name))
      .map((e) => e.name).sort();
    let targets = monthDirs;
    if (monthDirs.length > ORPHAN_SCAN_BATCH) {
      orphanScanCursor %= monthDirs.length;
      targets = [];
      for (let i = 0; i < ORPHAN_SCAN_BATCH; i++) targets.push(monthDirs[(orphanScanCursor + i) % monthDirs.length]);
      orphanScanCursor = (orphanScanCursor + ORPHAN_SCAN_BATCH) % monthDirs.length;
    }
    // 根目录下的散落文件（截图都按 YYYYMM 存，正常不会有，这里只是兜底）：
    // 只删符合截图命名（<时间戳>_<随机串>.<扩展名>）的 —— 判据只写「不在 attachments 表里」的话，
    // 等于对 uploads 根目录做无条件清空，管理员手工放的说明文件、第三方工具落的文件都会被删。
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isFile() || known.has(ent.name)) continue;
      if (!/^\d+_[0-9a-z]+\.(png|jpe?g|webp|gif|heic|bmp)$/i.test(ent.name)) continue;
      const abs = path.join(root, ent.name);
      try {
        if (fs.statSync(abs).mtimeMs >= cutoff) continue;
        fs.unlinkSync(abs);
        removed++;
      } catch { /* 删不掉就先留着，下一轮再试 */ }
    }
    const walk = (dir, prefix) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          // avatars 记在 users.avatar_path；.trash 是用户删掉、留待 purgeTrash 清理的截图，都不归孤儿清理管
          if (rel === 'avatars' || rel === attach.TRASH_DIR) continue;
          walk(path.join(dir, ent.name), rel);
          continue;
        }
        if (!ent.isFile()) continue;
        const abs = path.join(dir, ent.name);
        let st;
        try { st = fs.statSync(abs); } catch { continue; }
        if (st.mtimeMs >= cutoff) continue;
        if (known.has(rel)) continue;
        try { fs.unlinkSync(abs); removed++; } catch { /* 删不掉就先留着，下一轮再试 */ }
      }
    };
    for (const name of targets) walk(path.join(root, name), name);
    if (removed) console.log(`[scheduler] 清理孤儿文件 ${removed} 个（没有 attachments 行且超过 7 天；本轮扫了 ${targets.length}/${monthDirs.length} 个月份目录）`);
  });
}

/**
 * 孤儿文件清理的月份目录轮转：每轮最多扫 ORPHAN_SCAN_BATCH 个月份目录（见 cleanup 的「孤儿文件」）。
 * 截图按 YYYYMM 落盘，攒到上万张时全量遍历要 1–3 秒且全在主线程；轮转后每轮只碰一小部分。
 */
const ORPHAN_SCAN_BATCH = 6;
let orphanScanCursor = 0;

/* --------------------------------- 调度入口 -------------------------------- */

/**
 * 装配根注入的附加任务（目前是账单小结）。放这里而不是在 scheduler 里 require，
 * 是因为小结要反过来用 scheduler 的预算区间函数，直接 require 会成环。
 */
let extraJobs = [];

/**
 * 跑一整轮。步骤之间会让出事件循环（见 yieldToLoop），所以整轮是异步的。
 * @param {{skipIfRunning?: boolean}} [opts] skipIfRunning：上一轮还没跑完时直接返回 null（定时路径用，
 *   积压多时一轮可能跨过下一个 30 分钟）；否则抛错（手动触发要让人知道「已经在跑了」）
 */
async function runDaily({ skipIfRunning = false } = {}) {
  if (roundRunning) {
    if (skipIfRunning) return null;
    throw new Error('已有一轮后台任务在跑，请稍后再试');
  }
  roundRunning = true;
  try {
    const r = { recurring: 0, budgets: 0, debts: 0, goals: 0, dueDays: 0, billDays: 0, subscriptions: { charged: 0, renewed: 0, notified: 0 }, errors: [] };
    // 每一步失败都记进 r.errors：只 console.error 的话，管理员点「立即执行」看到「周期账单 0 笔」，
    // 与「本来就没有到期的」完全无法区分（runDaily 每步都 catch、永不 reject，路由里的 fail 是死代码）
    const note = (step, e) => {
      console.error(`[scheduler] ${step}失败:`, e && e.message);
      r.errors.push({ step, message: String((e && e.message) || e).slice(0, 120) });
    };
    // 传 r.errors：单条规则入账失败要能点名（否则「立即执行」只显示「周期账单 0 笔」，与「本来就没有到期的」无法区分）
    try { r.recurring = await runDueRecurring(todayStr(), r.errors); } catch (e) { note('周期账单', e); }
    await yieldToLoop();
    try { r.subscriptions = await runSubscriptions(); } catch (e) { note('订阅扣费', e); }
    await yieldToLoop();
    try { r.budgets = checkBudgets(); } catch (e) { note('预算检查', e); }
    await yieldToLoop();
    try { r.debts = checkDebts(); } catch (e) { note('借贷检查', e); }
    await yieldToLoop();
    try { r.goals = checkGoals(); } catch (e) { note('目标检查', e); }
    await yieldToLoop();
    // 账单日 / 还款日各占一步：某一步挂了（比如老库缺列）不影响另一条提醒
    try { r.dueDays = checkDueDays(); } catch (e) { note('还款日提醒', e); }
    await yieldToLoop();
    try { r.billDays = checkBillDays(); } catch (e) { note('账单日提醒', e); }
    await yieldToLoop();
    try { cleanup(); } catch (e) { note('清理', e); }
    // 附加任务是异步的（要发网络请求）：不 await，失败只记日志，不拖住主调度
    for (const job of extraJobs) {
      try {
        const out = job();
        if (out && typeof out.then === 'function') out.catch((e) => console.error('[scheduler] 附加任务失败:', e.message));
      } catch (e) { console.error('[scheduler] 附加任务失败:', e.message); }
    }
    return r;
  } finally {
    roundRunning = false;
  }
}

/**
 * 定时任务失败要有人知道：原来 r.errors 只在管理员手动点「立即执行」时看得到，
 * 定时路径把返回值直接丢掉 —— 失败只留在容器日志里（20m×5 轮转后无迹可寻），家里没人知道。
 * 按天去重：同一批失败每 30 分钟重试一次，一天只提醒一条。
 */
function notifySchedulerFailure(errors) {
  try {
    const list = (errors || []).slice(0, 5).map((e) => `${e.step}：${String(e.message || '').slice(0, 80)}`);
    if (!list.length) return;
    const key = `scheduler:failed:${todayStr()}`;
    notifyAll(notifyAdminIds(0), {
      kind: 'warn', ledgerId: null,
      title: '后台定时任务有步骤失败',
      body: `${list.join('；')}${errors.length > 5 ? ` 等 ${errors.length} 项` : ''}。详情见容器日志，或到设置页点「立即执行」查看 |${key}`,
      link: '/settings#admin',
    });
  } catch (e) {
    console.error('[scheduler] 失败通知发送失败：', e && e.message);
  }
}

/**
 * 手动触发用：把整轮任务推到下一个宏任务再跑，让响应先返回，不在请求里把事件循环堵住。
 * node:sqlite 是同步 API，每一步内部都在主线程；整轮在步骤之间让出事件循环（见 yieldToLoop）。
 * 定时触发本来就不在请求里，只有 /admin/run-scheduler 是在请求内调用的。
 * @param {{skipIfRunning?: boolean}} [opts] 透传给 runDaily
 * @returns {Promise<object|null>} 与 runDaily() 相同的执行结果；skipIfRunning 且上一轮还在跑时为 null
 */
function runDailyAsync(opts) {
  return new Promise((resolve, reject) => setImmediate(() => {
    runDaily(opts).then(resolve, reject);
  }));
}

/**
 * @param {{extra?: Array<() => unknown>}} [opts] extra：每次调度额外跑的任务（由 server.js 装配）
 */
function initScheduler(opts = {}) {
  extraJobs = Array.isArray(opts.extra) ? opts.extra : [];
  // 启动时先跑一次（补上次停机期间漏掉的周期账单与订阅扣费）
  setTimeout(() => {
    runDailyAsync({ skipIfRunning: true }).then((r) => {
      if (!r) return null; // 上一轮还在跑（启动时不该发生，保险起见）
      const sub = r.subscriptions || {};
      if (r.recurring || r.budgets || r.debts || r.goals || r.dueDays || r.billDays || sub.charged || sub.notified) {
        console.log(
          `[scheduler] 启动检查完成：周期账单 ${r.recurring} 笔 / 订阅扣费 ${sub.charged} 笔（转正 ${sub.renewed}）/ ` +
          `提醒 ${sub.notified} / 预算预警 ${r.budgets} / 借贷提醒 ${r.debts} / 目标提醒 ${r.goals} / ` +
          `还款日提醒 ${r.dueDays} / 账单日提醒 ${r.billDays}`
        );
      }
      return r;
    }).then((r) => {
      // 启动这一轮恰恰是积压最多、最容易失败的一轮（补扣多、清理量大）：步骤级失败也要通知管理员，
      // 原来只有定时轮调 notifySchedulerFailure，启动轮失败只进容器日志
      if (r && r.errors && r.errors.length) notifySchedulerFailure(r.errors);
    }).catch((e) => {
      console.error('[scheduler] 启动检查失败:', e.message);
      notifySchedulerFailure([{ step: '整体', message: e.message }]);
    });
  }, 3000).unref?.();

  const timer = setInterval(() => {
    // skipIfRunning：上一轮还没跑完（积压多时一轮可能跨过下一个 30 分钟）就跳过这一轮，不叠着跑
    runDailyAsync({ skipIfRunning: true })
      .then((r) => {
        if (!r) {
          // 跳过时留一行：原来静默返回 null —— 一轮跑超过 30 分钟（积压多）时周期账单与订阅扣费会一直停摆，
          // 而 /healthz 不看调度器、站内通知要登录才看得到，容器日志 20m×5 还会轮转掉，外部完全无感
          console.error('[scheduler] 上一轮还没跑完，本轮跳过（周期账单 / 订阅扣费这一轮不会补）');
          return;
        }
        if (r.errors && r.errors.length) notifySchedulerFailure(r.errors);
      })
      .catch((e) => {
        console.error('[scheduler] 定时任务失败:', e.message);
        notifySchedulerFailure([{ step: '整体', message: e.message }]);
      });
  }, 30 * 60 * 1000);
  timer.unref?.();
  return timer;
}

module.exports = { initScheduler, runDaily, runDailyAsync, runDueRecurring, runSubscriptions, checkBudgets, checkDebts, checkGoals, checkDueDays, checkBillDays, nextDayOfMonth, budgetPeriodRange, budgetUsedInRange, advanceDate, ruleItems, insertRuleItems, postRuleNow };
