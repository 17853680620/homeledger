'use strict';
/**
 * 账户读写的核心逻辑：网页端路由（routes/accounts.js）与开放 API / MCP（routes/openapi.js）共用，
 * 校验与写入只此一份——两边各写一套规则的话，迟早一边改了另一边没改。
 * 失败一律抛错，消息就是给调用方看的说明。
 */
const { all, get, run, tx, nowStr, todayStr, ACCOUNT_TYPE_MAP, recalcBalances } = require('../db');
const u = require('./util');
const txn = require('./txn');
const { notFound, fieldError } = require('./errors');

/**
 * 账单日 / 还款日：只接受 1–31；传了非数字按未填处理，避免越界值把日期算到下个月去。
 * 越界值夹进 1–31 而不是报错是既定行为（回归用例按这个断言）；MCP 工具侧的 zod 严格 1–31，
 * 两个入口宽容度不同，属于已知差异。
 */
function clampDay(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(31, Math.max(1, n)) : null;
}

/**
 * 币种代码：与预算、站点本位币同一套规则（3–5 位字母）。
 * 没传用 fallback（建户用站点本位币，改户用原值）；传了就必须合法——
 * 原来 `slice(0,8)` 会把任意字符串截一截写进 currency 列，下游按币种做的判断从此对不上。
 */
function parseCurrency(value, fallback) {
  const cur = String(value || '').trim().toUpperCase();
  if (!cur) return String(fallback || '').toUpperCase();
  if (!/^[A-Z]{3,5}$/.test(cur)) throw fieldError('币种须是 3–5 位字母的代码（如 CNY、USD）', 'currency');
  return cur;
}

/**
 * 表单里「计入净资产」的值。网页新建表单在勾选框前放了一个同名隐藏域（没勾选的 checkbox 根本不提交，
 * 字段会整个消失 → 新建时落成默认的 1，用户取消勾选就失效了）；同名字段被解析成数组，取最后一个才是勾选框的值。
 */
function includeInNetOf(body) {
  return Array.isArray(body.include_in_net) ? body.include_in_net.at(-1) : body.include_in_net;
}

/**
 * 信用额度。0（数字或字符串）与留空一样当「没填 / 清掉」——
 * 原来数字 0 是 falsy 直接落 null、字符串 "0" 却是 truthy 会被判成「须大于 0」，同一个值两条路径两个结果。
 * 非 0 时区分「格式不对」与「须大于 0」，不再混成一句。
 * @returns {number|null} 额度（分）；没填 / 0 返回 null
 */
function parseCreditLimit(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s || Number(s) === 0) return null;
  const cents = u.strictCents(raw);
  if (cents === null) throw fieldError('信用额度格式不对：请填正数金额（可带千分位）', 'credit_limit');
  if (cents <= 0) throw fieldError('信用额度须大于 0', 'credit_limit');
  return cents;
}

/**
 * 账户名归一化：与「按名字解析账户」的口径一致 —— ai.resolveAccountId 与 importers.reactivateArchived
 * 都去掉全部空白后再比（账单写「招商 银行」也要能落到「招商银行」上）。
 */
const normAccountName = (s) => String(s || '').replace(/\s/g, '');

/** 找同名的账户（按归一化口径，忽略空白差异）；exceptId 用于改名时排除自己。 */
function findDupAccount(ledgerId, name, exceptId) {
  const target = normAccountName(name);
  if (!target) return null;
  // 在用的排前面：调用方（开放 API / MCP 的按名字解析）拿到的是「这一行」，遇到同名的一对
  // （一个在用、一个已停用 —— 只可能来自 1.5.42 之前没拦重名的存量数据）时不能先命中已停用的那个，
  // 否则在用的账户会被判成「已停用」挡回去
  return all('SELECT id, name, is_archived FROM accounts WHERE ledger_id = ? ORDER BY is_archived ASC, id ASC', ledgerId)
    .find((a) => Number(a.id) !== Number(exceptId || 0) && normAccountName(a.name) === target) || null;
}

/**
 * 新建账户。
 * @returns {{id: number, name: string}}
 */
function createAccount(ledgerId, body = {}) {
  const name = String(body.name || '').trim();
  if (!name) throw fieldError('请填写账户名称', 'name');
  // 同名账户不允许再建：按名字解析（开放 API / 智能体 / 账单导入）时同名会静默取第一个，
  // 钱可能记到用户没点名的那个账户上；停用的同名账户也算（导入遇到它会「恢复」而不是新建）。
  // 判重与解析同一口径（去掉全部空白再比）：原来这里是精确匹配，「招商 银行」与「招商银行」能同时建出来，
  // 而账单 / 智能体按名字解析时两者归一化后完全相同、只会落到先查到的那个 —— 钱记到用户没点名的账户上。
  const trimmed = name.slice(0, 30);
  const dup = findDupAccount(ledgerId, trimmed);
  if (dup) {
    throw fieldError(dup.is_archived
      ? `已经有一个叫「${dup.name}」的停用账户：请到账户管理恢复它，或换一个名字`
      : `已经有一个叫「${dup.name}」的账户了：请换一个名字，或直接用那个账户`, 'name');
  }
  // 白名单按「自己的键」判：ACCOUNT_TYPE_MAP 是普通对象，type=constructor 之类会取到原型上的值，
  // 非法账户类型会原样落库（界面上按类型分组、图标、统计都认不出它）。
  // 未知类型落成 cash 是网页表单的有意兜底（表单只有合法选项）；开放 API 侧要报错，见 openapi.js 的 assertOpenAccountType
  const type = Object.hasOwn(ACCOUNT_TYPE_MAP, body.type) ? body.type : 'cash';
  // 初始余额允许为负（信用卡欠款），但必须是能解析的数字：写法非法不能静默当 0；额度必须为正
  const rawInitial = String(body.initial_balance ?? '').trim();
  const initial = rawInitial ? u.strictCents(rawInitial) : 0;
  if (initial === null) throw fieldError('初始余额格式不对：请填数字（可带负号与千分位，如 -1,234.56）', 'initial_balance');
  // 初始余额原来没有上限（strictCents 只保证安全整数，约 9e15 分），而余额重算与净资产都用 JS 累加：
  // 单个账户接近 2^53 时一笔记账就会被舍入，两三个这样的账户相加即超界（差 1 分且不自愈）。与其它计划金额同一个上限。
  if (Math.abs(initial) > u.MAX_PLAN_AMOUNT_CENTS) {
    throw fieldError('初始余额超出上限（最多 10 万亿元），请核对是不是把卡号 / 订单号粘进来了', 'initial_balance');
  }
  const creditLimit = parseCreditLimit(body.credit_limit);
  const includeRaw = includeInNetOf(body);
  const info = run(
    `INSERT INTO accounts (ledger_id, name, type, icon, currency, initial_cents, balance_cents, credit_limit,
      bill_day, due_day, institution, card_no, note, include_in_net, sort_order, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ledgerId, name.slice(0, 30), type, u.safeIcon(body.icon, ACCOUNT_TYPE_MAP[type].icon),
    parseCurrency(body.currency, txn.baseCurrency()),
    initial, initial,
    creditLimit,
    body.bill_day ? clampDay(body.bill_day) : null,
    body.due_day ? clampDay(body.due_day) : null,
    body.institution ? String(body.institution).slice(0, 40) : null,
    body.card_no ? String(body.card_no).slice(-4) : null,
    body.note ? String(body.note).slice(0, 200) : null,
    includeRaw === undefined ? 1 : (u.isTrue(includeRaw) ? 1 : 0),
    Number(body.sort_order) || 50, nowStr()
  );
  return { id: Number(info.lastInsertRowid), name };
}

/**
 * 改账户。
 * @param {object} [o]
 * @param {boolean} [o.patch] true = 没传的字段保持原值（开放 API / MCP 的 PATCH 语义）；
 *   false = 网页表单语义：表单总会带上 credit_limit / bill_day / due_day / include_in_net，
 *   留空或没勾就是清掉——不能改成「没传就保留」，否则用户取消勾选「计入净资产」会失效
 * @returns {{id: number, name: string}}
 */
function updateAccount(ledgerId, id, body = {}, { patch = false } = {}) {
  const acc = get('SELECT * FROM accounts WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!acc) throw notFound('账户不存在');
  // 编辑表单总会带上初始余额：留空 = 0；填了但写法非法必须报错——原来 safeCents 把非法写法当 0，
  // 改个账户名就把初始余额清零，recalcBalances 之后账面余额跟着变
  const rawInitial = body.initial_balance === undefined ? null : String(body.initial_balance).trim();
  const initial = rawInitial === null ? Number(acc.initial_cents) : (rawInitial === '' ? 0 : u.strictCents(rawInitial));
  if (initial === null) throw fieldError('初始余额格式不对：请填数字（可带负号与千分位，如 -1,234.56）', 'initial_balance');
  if (Math.abs(initial) > u.MAX_PLAN_AMOUNT_CENTS) {
    throw fieldError('初始余额超出上限（最多 10 万亿元），请核对是不是把卡号 / 订单号粘进来了', 'initial_balance');
  }
  const creditLimit = body.credit_limit !== undefined
    ? parseCreditLimit(body.credit_limit)
    : (patch ? acc.credit_limit : null);
  // 编辑表单不含机构、卡号两个字段：没提交就保留原值，否则每次保存都会被清空
  const keepOrSet = (field, max) => (body[field] !== undefined ? (body[field] ? String(body[field]).slice(0, max) : null) : acc[field]);
  const cardNo = body.card_no !== undefined
    ? (body.card_no ? String(body.card_no).slice(-4) : null)
    : acc.card_no;
  const billDay = body.bill_day !== undefined
    ? (body.bill_day ? clampDay(body.bill_day) : null)
    : (patch ? acc.bill_day : null);
  const dueDay = body.due_day !== undefined
    ? (body.due_day ? clampDay(body.due_day) : null)
    : (patch ? acc.due_day : null);
  const includeRaw = includeInNetOf(body);
  const includeInNet = includeRaw !== undefined
    ? (u.isTrue(includeRaw) ? 1 : 0)
    : (patch ? acc.include_in_net : 0);
  // 与新建同一口径：去首尾空白、不能为空。原来的写法既不去空白（「  现金  」原样存进去），
  // 也会把「清空名称」静默变成「保持原名」——用户以为改了，实际没改
  const name = String(body.name ?? acc.name).trim().slice(0, 30);
  if (!name) throw fieldError('请填写账户名称', 'name');
  // 与新建同一口径：改名不能造出同名账户。开放 API / MCP / 导入都按名字解析账户，同名时静默取第一个，
  // 钱会记到用户没点名的那个账户上（createAccount 早就拦了，改名这条路原来没拦）。
  // 判重与解析同一口径（见 createAccount）：只改空白不算改名，不拦；改完与别的账户归一化后相同就拦
  if (normAccountName(name) !== normAccountName(acc.name)) {
    const dup = findDupAccount(ledgerId, name, id);
    if (dup) {
      throw fieldError(dup.is_archived
        ? `已经有一个叫「${dup.name}」的停用账户：请到账户管理恢复它，或换一个名字`
        : `已经有一个叫「${dup.name}」的账户了：请换一个名字，或直接用那个账户`, 'name');
    }
  }
  const currency = parseCurrency(body.currency, acc.currency);
  tx(() => {
    run(
      `UPDATE accounts SET name=?, type=?, icon=?, currency=?, initial_cents=?, credit_limit=?, bill_day=?, due_day=?,
        institution=?, card_no=?, note=?, include_in_net=?, sort_order=? WHERE id=?`,
      name,
      Object.hasOwn(ACCOUNT_TYPE_MAP, body.type) ? body.type : acc.type,
      u.safeIcon(body.icon, acc.icon),
      currency,
      initial,
      creditLimit,
      billDay,
      dueDay,
      keepOrSet('institution', 40),
      cardNo,
      keepOrSet('note', 200),
      includeInNet,
      Number(body.sort_order) || acc.sort_order,
      id
    );
    // 初始余额变了，账面余额要跟着重算。必须和 UPDATE 在同一个事务里：重算失败时一起回滚，
    // 否则会留下「流水与初始余额已改、余额停在旧值」的半截状态，用户只看到一个 500
    // （recalcBalances 自带的 tx 在外层事务内是并入关系，不会嵌套 BEGIN）
    recalcBalances(ledgerId);
  });
  return { id, name };
}

/**
 * 余额调整：把账面余额对齐到实际值，差额记一笔「余额调整」流水（可审计、不进收支统计）。
 * @returns {{delta: number, actual: number}} delta 为 0 表示余额本来就一致，什么都没记
 */
function adjustBalance(ledgerId, id, body = {}, userId) {
  const acc = get('SELECT * FROM accounts WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!acc) throw notFound('账户不存在');
  // 写法非法或留空都不能当成 0：原来 safeCents 把「1.2.3」和空串当 0，等于一键把账户余额清零
  const actual = u.strictCents(body.actual_balance);
  if (actual === null) throw fieldError('实际余额格式不对：请填数字（可带负号与千分位，如 -1,234.56）', 'actual_balance');
  // 差额带符号交给记账内核：负数即调减（内核对「余额调整」类型保留正负号）
  const delta = actual - Number(acc.balance_cents);
  if (delta === 0) return { delta: 0, actual };
  txn.createTransaction(ledgerId, userId, {
    type: 'adjust',
    amount_cents: delta,
    account_id: id,
    txn_date: body.adjust_date || todayStr(),
    note: `余额调整：${u.fmtAmount(acc.balance_cents)} → ${u.fmtAmount(actual)}${body.note ? ' · ' + body.note : ''}`,
    source: 'manual',
  });
  return { delta, actual };
}

/** 停用 / 恢复账户（历史记录保留） */
function setArchived(ledgerId, id, archived) {
  const acc = get('SELECT id FROM accounts WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!acc) throw notFound('账户不存在');
  run('UPDATE accounts SET is_archived = ? WHERE id = ? AND ledger_id = ?', archived ? 1 : 0, id, ledgerId);
  return { id: Number(id), is_archived: archived ? 1 : 0 };
}

module.exports = { clampDay, createAccount, updateAccount, adjustBalance, setArchived, parseCurrency, normAccountName, findDupAccount };
