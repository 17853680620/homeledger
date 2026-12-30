'use strict';
/**
 * 预算 / 周期账单 / 借贷 / 储蓄目标的写入核心：网页端路由（routes/planning.js）
 * 与开放 API / MCP（routes/openapi.js）共用，校验与写入只此一份。
 * 失败一律抛错，消息就是给调用方看的说明。
 */
const { get, run, tx, nowStr, todayStr } = require('../db');
const u = require('./util');
const txn = require('./txn');
const sch = require('./scheduler');
const { notFound, fieldError } = require('./errors');

/**
 * 预算预警线：夹到 1–100（500 永不预警、负数恒预警）。
 * 没填或填的不是数字时用 fallback：新建按 80，编辑沿用原值。
 */
function clampAlertPct(v, fallback = 80) {
  if (v === undefined || v === null || String(v).trim() === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(1, Math.min(100, n)) : fallback;
}

/* ---------------------------------- 预算 ---------------------------------- */

/**
 * 新建预算。
 * @returns {{id: number, name: string}}
 */
function createBudget(ledgerId, body = {}) {
  const name = String(body.name || '').trim();
  // 负数与超大值不能落库：原来只判 !amount，-100 会被当成合法额度写进去
  const amount = u.positiveCents(body.amount);
  if (!name || !amount) throw fieldError('请填写预算名称与金额（金额须大于 0）', 'name,amount');
  const scope = ['overall', 'category', 'account'].includes(body.scope) ? body.scope : 'overall';
  // 只接受本账本（或系统内置）的分类与账户
  const categoryId = scope === 'category' ? txn.pickCategory(ledgerId, body.category_id) : null;
  const accountId = scope === 'account' ? txn.pickAccount(ledgerId, body.account_id) : null;
  // 选了「按分类 / 按账户」却没选具体对象：预算会静默变成总预算（已用金额按全部支出算），到点按总支出报警
  if ((scope === 'category' && !categoryId) || (scope === 'account' && !accountId)) {
    throw fieldError(scope === 'category' ? '选了「按分类」就要选一个分类' : '选了「按账户」就要选一个账户', scope === 'category' ? 'category_id' : 'account_id');
  }
  const triggerType = body.trigger_type === 'income' ? 'income' : 'expense';
  // 按分类的预算，分类的收支方向必须与预算一致：收入型预算挂了支出分类的话，内核不会让任何收入流水挂到
  // 支出分类上，这条预算的已用恒为 0、永远不预警，界面上还看不出问题（原来下拉里也只有支出分类可选）
  if (scope === 'category' && categoryId) {
    const cat = get('SELECT kind FROM categories WHERE id = ?', categoryId);
    if (cat && cat.kind !== triggerType) {
      throw fieldError(triggerType === 'income' ? '收入型预算要选收入分类' : '支出型预算要选支出分类', 'category_id');
    }
  }
  const period = ['monthly', 'yearly', 'weekly', 'custom'].includes(body.period) ? body.period : 'monthly';
  // 填了日期就得是真实存在的日期（2026-13-45 这种不能落库：报表按区间查会直接查不到）
  const rawStart = String(body.start_date ?? '').trim();
  const rawEnd = String(body.end_date ?? '').trim();
  if ((rawStart && !txn.isValidDate(rawStart)) || (rawEnd && !txn.isValidDate(rawEnd))) {
    throw fieldError('预算起止日期不对：请填真实存在的日期（YYYY-MM-DD）', 'start_date,end_date');
  }
  const startDate = rawStart || null;
  const endDate = rawEnd || null;
  // 「自定义区间」没有起止日就会退化成按月滚动，标签却写着「自定义周期」：要么填全，要么别选
  if (period === 'custom' && (!startDate || !endDate)) throw fieldError('选了「自定义区间」就要填开始和结束日期', 'start_date,end_date');
  // 币种必须是代码：预算是直接 INSERT 的，不像流水那样过内核的外币门禁；
  // 不填按本位币（原来写死 CNY，本位币不是 CNY 的站点会记出对不上的额度）
  const currency = String(body.currency || txn.baseCurrency()).trim().toUpperCase();
  if (!/^[A-Z]{3,5}$/.test(currency)) throw fieldError('币种须是 3–5 位字母的代码（如 CNY、USD）', 'currency');
  // 只认本位币：已用金额一律按 amount_base_cents 累计，页面与账单小结也按本位币符号显示，
  // 给外币额度等于拿两种单位相减，进度条与 80% 预警线完全失真。
  // 开放 API 侧原来自己拦过一遍（openapi.js 的 createOpenBudgetOnce），这里下沉到内核，网页路由与 MCP 共用一份判据。
  if (currency !== txn.baseCurrency()) {
    throw fieldError(`预算币种只能是本位币（${txn.baseCurrency()}）：已用金额按本位币累计，外币额度会让预警线失真`, 'currency');
  }
  // rollover（滚存）建表时就有，但全库从来没读过它：写入与 MCP 工具里的字段都已摘掉，
  // 免得智能体以为「设了就会滚存」。列本身保留（删列要迁移，老数据也不动）。
  const info = run(
    `INSERT INTO budgets (ledger_id, name, scope, category_id, account_id, period, amount_cents, currency,
      trigger_type, alert_pct, start_date, end_date, is_active, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1,?)`,
    ledgerId, name.slice(0, 30), scope,
    categoryId,
    accountId,
    period,
    amount, currency,
    triggerType,
    clampAlertPct(body.alert_pct),
    startDate, endDate, nowStr()
  );
  return { id: Number(info.lastInsertRowid), name };
}

/**
 * 改预算（PATCH 语义：没传的字段沿用原值）。
 * 网页表单的「状态」下拉选「停用」时不提交值，由路由在调用前显式补成 0；
 * 开放 API / MCP 不传就是保持原值。
 * @returns {{id: number, name: string}}
 */
function updateBudget(ledgerId, id, body = {}) {
  const b = get('SELECT * FROM budgets WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!b) throw notFound('预算不存在');
  // 没提交金额就沿用原值；提交了但不是正数（负数、0、超大值）直接报错，别把坏值写进去
  const amount = body.amount ? u.positiveCents(body.amount) : Number(b.amount_cents);
  if (!amount) throw fieldError('预算金额须大于 0', 'amount');
  const scope = ['overall', 'category', 'account'].includes(body.scope) ? body.scope : b.scope;
  // 范围没变就沿用原对象：只改金额不该因为没重传 category_id / account_id 被判成「没选分类 / 账户」
  const categoryId = scope === 'category'
    ? (body.category_id === undefined ? b.category_id : txn.pickCategory(ledgerId, body.category_id))
    : null;
  const accountId = scope === 'account'
    ? (body.account_id === undefined ? b.account_id : txn.pickAccount(ledgerId, body.account_id))
    : null;
  // 同创建：选了「按分类 / 按账户」却没选具体对象，预算会静默变成总预算
  if ((scope === 'category' && !categoryId) || (scope === 'account' && !accountId)) {
    throw fieldError(scope === 'category' ? '选了「按分类」就要选一个分类' : '选了「按账户」就要选一个账户', scope === 'category' ? 'category_id' : 'account_id');
  }
  // 编辑表单不提交 trigger_type：缺失时保留原值，否则一次普通编辑就把收入型预算改成支出型
  const triggerType = body.trigger_type === 'income' ? 'income' : (body.trigger_type === 'expense' ? 'expense' : b.trigger_type);
  // 同创建：按分类的预算，分类的收支方向必须与预算一致（收入型挂支出分类 → 已用恒为 0、永不预警）
  if (scope === 'category' && categoryId) {
    const cat = get('SELECT kind FROM categories WHERE id = ?', categoryId);
    if (cat && cat.kind !== triggerType) {
      throw fieldError(triggerType === 'income' ? '收入型预算要选收入分类' : '支出型预算要选支出分类', 'category_id');
    }
  }
  const period = ['monthly', 'yearly', 'weekly', 'custom'].includes(body.period) ? body.period : b.period;
  const startDate = body.start_date === undefined ? b.start_date : (body.start_date || null);
  const endDate = body.end_date === undefined ? b.end_date : (body.end_date || null);
  // 编辑与创建同一口径：这次提交的日期必须真实存在（'2026-13-45' 会让 budgetPeriodRange 的区间查询永不命中，
  // 已用金额恒为 0、永远不预警）。只校验本次提交的：没传就沿用原值，老数据里的坏日期不该让普通编辑改不动
  for (const raw of [body.start_date, body.end_date]) {
    if (raw !== undefined && raw && !txn.isValidDate(raw)) throw fieldError('预算起止日期不对：请填真实存在的日期（YYYY-MM-DD）', 'start_date,end_date');
  }
  if (period === 'custom' && (!startDate || !endDate)) throw fieldError('选了「自定义区间」就要填开始和结束日期', 'start_date,end_date');
  const name = String(body.name || b.name).slice(0, 30);
  run(
    `UPDATE budgets SET name=?, scope=?, category_id=?, account_id=?, period=?, amount_cents=?, trigger_type=?,
      alert_pct=?, start_date=?, end_date=?, is_active=? WHERE id=? AND ledger_id=?`,
    name, scope, categoryId, accountId, period, amount,
    triggerType,
    clampAlertPct(body.alert_pct, Number(b.alert_pct)),
    startDate, endDate,
    body.is_active === undefined ? Number(b.is_active) : (body.is_active ? 1 : 0),
    b.id, ledgerId
  );
  return { id: Number(b.id), name };
}

/**
 * 删预算。查不到返回 null（网页端重复提交仍提示「预算已删除」），开放 API / MCP 由调用方转成 404。
 * @returns {{id: number, name: string}|null}
 */
function deleteBudget(ledgerId, id) {
  const b = get('SELECT name FROM budgets WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!b) return null;
  run('DELETE FROM budgets WHERE id = ? AND ledger_id = ?', id, ledgerId);
  return { id: Number(id), name: b.name };
}

/* -------------------------------- 周期账单 -------------------------------- */

/** 一个周期账单最多的明细条数：到期自动记账会按明细条数一次性写流水，不能没有上限 */
const MAX_RECURRING_ITEMS = 100;

/**
 * 明细校验（新建与编辑共用）：明细里的账户 / 分类只接受本账本的；每项明细必须有账户，
 * 转账还要有转入账户且两端不能是同一个（自动记账是直接写表的，得自己守住）。
 * @param {string} fallbackNote 明细没写备注时用的名字
 * @returns {object[]} 可直接写进 payload 的明细
 */
function buildRecurringItems(ledgerId, body, fallbackNote) {
  const types = [].concat(body.item_type || []);
  const amounts = [].concat(body.item_amount || []);
  const cats = [].concat(body.item_category_id || []);
  const accs = [].concat(body.item_account_id || []);
  const toAccs = [].concat(body.item_to_account_id || []);
  const notes = [].concat(body.item_note || []);
  if (types.length > MAX_RECURRING_ITEMS) {
    throw new Error(`一个周期账单最多 ${MAX_RECURRING_ITEMS} 项明细（这次传了 ${types.length} 项）`);
  }
  const items = [];
  // 整行留空 = 网页表单多留的一行空行，忽略；填了别的东西但金额非法 → 报错，
  // 不能静默丢掉（规则少一项照样创建，智能体从返回值里看不出来）
  const blank = (i) => [amounts[i], accs[i], cats[i], toAccs[i], notes[i]]
    .every((v) => !String(v ?? '').trim());
  types.forEach((t, i) => {
    // 明细金额必须为正：负数会原样存进 payload，到期自动记账时被内核取绝对值，方向就反了
    const amt = u.positiveCents(amounts[i]);
    if (!amt) {
      if (blank(i)) return;
      throw fieldError(`第 ${i + 1} 项明细的金额无效（必须是大于 0 的数字）`, 'item_amount');
    }
    const type = ['expense', 'income', 'transfer'].includes(t) ? t : 'expense';
    items.push({
      type, amount_cents: amt,
      category_id: type === 'transfer' ? null : txn.pickCategory(ledgerId, cats[i]),
      account_id: txn.pickAccount(ledgerId, accs[i]),
      to_account_id: type === 'transfer' ? txn.pickAccount(ledgerId, toAccs[i]) : null,
      note: String(notes[i] || fallbackNote).slice(0, 200),
      // 表单没有币种选择：明细默认就是本位币
      currency: txn.baseCurrency(),
    });
  });
  if (!items.length) throw fieldError('请至少填写一项金额', 'item_amount');
  const badItem = txn.findBrokenRuleItem(items);
  if (badItem) {
    throw fieldError(badItem.type === 'transfer'
      ? '转账明细要同时选转出与转入账户，且不能是同一个账户'
      : '每一项明细都要选账户：没选账户的话，自动记出来的流水不会改变任何账户余额',
    badItem.type === 'transfer' ? 'item_account_id,item_to_account_id' : 'item_account_id');
  }
  return items;
}

/**
 * 新建周期账单。
 * @returns {{id: number, name: string, next: string}}
 */
function createRecurring(ledgerId, body = {}, userId) {
  const name = String(body.name || '').trim();
  if (!name) throw fieldError('请填写账单名称', 'name');
  const items = buildRecurringItems(ledgerId, body, name);

  const frequency = ['daily', 'weekly', 'monthly', 'yearly'].includes(body.frequency) ? body.frequency : 'monthly';
  // 夹住区间：interval_n 过大（如 1000000）会把下次执行日推到几万年外、规则永久停摆；
  // day_of_month 非法（如 -5）会写出 2026-02--5 这种坏日期
  const intervalN = Math.max(1, Math.min(365, Number(body.interval_n) || 1));
  const dayOfMonth = body.day_of_month
    ? Math.max(1, Math.min(31, Number(body.day_of_month) || 1))
    : null;
  // 只接受真实存在的日期：'abc' 会原样入库、2026-02-30 这类会让 advanceDate 算出 NaN-NaN-NaN，规则永久静默失效
  const rawNext = String(body.next_run_at ?? '').trim();
  if (rawNext && !txn.isValidDate(rawNext)) throw fieldError('首次执行日不对：请填真实存在的日期（YYYY-MM-DD）', 'next_run_at');
  let next = rawNext || todayStr();
  // 若首次执行日已过，自动推到下一个周期
  let guard = 0;
  while (next < todayStr() && guard++ < 5000) next = sch.advanceDate(next, { frequency, interval_n: intervalN, day_of_month: dayOfMonth });
  // 推了 5000 期还在过去（按天 / 按周的规则填了十几年前）：这样的规则一创建就是积压状态，
  // 调度器会把 90 天内、单轮最多 12 期一次性补进账户（按天就是 12 笔），用户完全没有预期。
  // 原来守卫只有 400 期 —— 按天填两年前就会落进这个坑。直接拒绝，让用户填一个合理的第一期。
  if (next < todayStr()) {
    throw fieldError('首次执行日太久远了：按这个周期推算仍然落在过去，规则一创建就会进入补扣（最多一次补 12 期）。请填今天或之后的日期', 'next_run_at');
  }

  const info = run(
    `INSERT INTO recurring_rules (ledger_id, name, payload, frequency, interval_n, day_of_month, next_run_at,
      auto_post, is_active, created_at) VALUES (?,?,?,?,?,?,?,?,1,?)`,
    ledgerId, name.slice(0, 40), JSON.stringify({ items, user_id: userId }),
    frequency, intervalN,
    dayOfMonth === null ? Number(next.slice(8, 10)) : dayOfMonth,
    next, body.auto_post ? 1 : 0, nowStr()
  );
  return { id: Number(info.lastInsertRowid), name, next };
}

/**
 * 改周期账单（PATCH 语义：没传的字段沿用原值；没传明细就整体保留原明细）。
 * 自动记账（auto_post）只在网页端开启，这里不传就保持原值。
 * @returns {{id: number, name: string, next: string}}
 */
function updateRecurring(ledgerId, id, body = {}, userId) {
  const old = get('SELECT * FROM recurring_rules WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!old) throw notFound('周期账单不存在');
  // 编辑页带着打开时的执行日（expect_next）：期间调度器可能已经自动记过一期并把执行日推进了，
  // 表单里那个旧值写回去会把已经记过的那一期**再记一遍**（与订阅的 expect_next 同一道防线）。
  const expectNext = body.expect_next === undefined || body.expect_next === '' ? null : String(body.expect_next).slice(0, 10);
  if (expectNext && expectNext !== String(old.next_run_at || '').slice(0, 10)) {
    throw new Error('这条周期账单的执行日已经变了（后台刚自动记过一期），请刷新页面后再保存');
  }
  let payload;
  try { payload = JSON.parse(old.payload); } catch { payload = null; }
  const name = String(body.name === undefined ? old.name : body.name || '').trim();
  if (!name) throw fieldError('请填写账单名称', 'name');
  // 没传明细就原样保留（老规则可能是在「账户可留空」时建的，不重新过一遍校验）
  const items = body.item_type === undefined ? sch.ruleItems(payload) : buildRecurringItems(ledgerId, body, name);
  const frequency = body.frequency === undefined ? old.frequency : body.frequency;
  if (!['daily', 'weekly', 'monthly', 'yearly'].includes(frequency)) {
    throw fieldError('频率不对：只能是 daily / weekly / monthly / yearly', 'frequency');
  }
  const intervalN = body.interval_n === undefined
    ? Math.max(1, Number(old.interval_n) || 1)
    : Math.max(1, Math.min(365, Number(body.interval_n) || 1));
  // 显式提交的执行日只校验、不顺延：过去的日期是积压（网页端可补记），推走等于把没记的期数悄悄吞掉
  // 没传就**不写这一列**：写回读到的旧值会把调度器刚推进的日期盖回去，同一期被自动记账两次
  const keepNext = body.next_run_at === undefined;
  let next = String(old.next_run_at || '').slice(0, 10) || todayStr();
  if (!keepNext) {
    const rawNext = String(body.next_run_at ?? '').trim();
    if (!txn.isValidDate(rawNext)) throw fieldError('下次执行日不对：请填真实存在的日期（YYYY-MM-DD）', 'next_run_at');
    next = rawNext;
  }
  // 显式改了执行日、但没传锚点日：按新的执行日重算。否则下一次推进会跳回旧日号 ——
  // 用户把执行日从 31 号改成 15 号，15 号入账后推进又回到 30/31，表单上「每月几号按下次执行日算」成了假话。
  // 频率变成月付 / 年付时同样要重算：周付规则（创建于 1 号、day_of_month 存的是 1）改成月付而执行日不动时，
  // 原来沿用旧日号 —— 下一期记完后执行日从 29 号跳回 1 号，账单周期错位。
  const nextChanged = !keepNext && next !== String(old.next_run_at || '').slice(0, 10);
  const freqChanged = frequency !== old.frequency;
  const dayOfMonth = body.day_of_month === undefined
    ? (nextChanged && (frequency === 'monthly' || frequency === 'yearly')
        ? Math.max(1, Math.min(31, Number(next.slice(8, 10)) || 1))
        : (freqChanged && (frequency === 'monthly' || frequency === 'yearly')
            ? Math.max(1, Math.min(31, Number(next.slice(8, 10)) || 1))
            : (old.day_of_month == null ? null : Number(old.day_of_month))))
    : (body.day_of_month ? Math.max(1, Math.min(31, Number(body.day_of_month) || 1)) : null);
  run(
    `UPDATE recurring_rules SET name=?, payload=?, frequency=?, interval_n=?, day_of_month=?,
     next_run_at = CASE WHEN ? = 1 THEN next_run_at ELSE ? END, auto_post=?
     WHERE id=? AND ledger_id=?`,
    name.slice(0, 40),
    JSON.stringify({ items, user_id: payload && payload.user_id != null ? payload.user_id : userId }),
    frequency, intervalN, dayOfMonth, keepNext ? 1 : 0, next,
    body.auto_post === undefined ? Number(old.auto_post) : (body.auto_post ? 1 : 0),
    old.id, ledgerId
  );
  // 返回库里真正的那一期：没写这一列时调度器可能已经把它推进了
  const cur = get('SELECT next_run_at FROM recurring_rules WHERE id = ? AND ledger_id = ?', old.id, ledgerId);
  return { id: Number(old.id), name, next: cur ? String(cur.next_run_at || '').slice(0, 10) : next };
}

/**
 * 删周期账单。查不到返回 null（网页端重复提交仍提示「周期账单已删除」），开放 API / MCP 由调用方转成 404。
 * @returns {{id: number, name: string}|null}
 */
function deleteRecurring(ledgerId, id) {
  const r = get('SELECT name FROM recurring_rules WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!r) return null;
  run('DELETE FROM recurring_rules WHERE id = ? AND ledger_id = ?', id, ledgerId);
  return { id: Number(id), name: r.name };
}

/* -------------------------------- 借贷核销 -------------------------------- */

/**
 * 收 / 还款：核销台账 + 生成流水。
 * 留空 = 按未结余额全额核销；填了却解析不出来或填了 0/负数必须报错；超额也报错（不能静默截断）。
 * @returns {{id: number, amount: number, balance: number, direction: string, counterparty: string}}
 */
function settleDebt(ledgerId, id, body = {}, userId) {
  const d = get('SELECT * FROM debts WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!d) throw notFound('台账不存在');
  // 留空 = 按未结余额全额核销；填了却解析不出来（输入框的 pattern 放行「1.2.3」「¥」这类写法）
  // 或填了 0/负数，必须报错——原来 parseAmountToCents 返回 0 时会静默当成「全额」，
  // 粘个「1.2.3」就把整笔债一次性结清了
  const rawAmount = String(body.amount ?? '').trim();
  const input = rawAmount ? u.parseAmountToCents(rawAmount) : null;
  if (input !== null && input <= 0) throw fieldError('金额格式不对：请填大于 0 的数字（留空则按未结余额全额核销）', 'amount');
  const balance = Number(d.balance_cents);
  // 超额不能静默截断：原来 Math.min(input, balance) 会把多收的钱直接吞掉，账实不符且无处可查
  if (input !== null && input > balance) {
    throw fieldError(`金额超过未结余额 ${u.money(balance, txn.baseCurrency())}，请核对后再核销；多收的部分请另记一笔流水`, 'amount');
  }
  // 双击 / 后退重提：表单带上打开页面时的未结余额，与库里不一致就说明已经核销过（或被别的操作改过）。
  // 不拦的话两次都读到同一个余额、各记一笔流水，台账却只减一次 —— 账户多收一笔、台账却显示已结清。
  const expectBalance = body.expect_balance === undefined || body.expect_balance === '' ? null : Number(body.expect_balance);
  if (expectBalance !== null && Number.isFinite(expectBalance) && expectBalance !== balance) {
    throw new Error('这条台账的余额已经变了（可能刚核销过一次），请刷新页面后再操作');
  }
  const amount = input === null ? balance : input;
  if (!amount) throw fieldError('金额无效', 'amount');

  // 流水与台账核销必须同生共死：原来先写流水再改台账，中间抛错会留下「流水在、台账没核销」
  return tx(() => {
    // 内核会先校验再写入（日期无效、借贷缺商家等）：失败原样抛出，调用方负责告诉用户
    txn.createTransaction(ledgerId, userId, {
      type: d.direction === 'receivable' ? 'repay_receive' : 'repay_pay',
      amount_cents: amount,
      account_id: body.account_id || d.account_id,
      txn_date: body.date || todayStr(),
      merchant: d.counterparty,
      note: (d.direction === 'receivable' ? '收回借款 · ' : '偿还借款 · ') + d.counterparty,
      source: 'manual',
      // 手工台账由下面自己核销：带上 related_id，内核的 syncDebts 才会跳过这笔还款，
      // 否则手工台账与自动汇总台账并存时，同一笔还款会被核销两次、应收合计少减一倍
      related_id: d.note !== '系统自动汇总' ? d.id : null,
    });
    // 优先核销手工台账
    const newBalance = Math.max(0, Number(d.balance_cents) - amount);
    if (d.note !== '系统自动汇总') {
      // 乐观守卫：余额必须还是进来时那个，不一致就整笔回滚（流水与台账同生共死）
      const moved = run(
        'UPDATE debts SET balance_cents = ?, status = ? WHERE id = ? AND balance_cents = ?',
        newBalance, newBalance <= 0 ? 'closed' : 'open', id, balance,
      ).changes;
      if (!moved) throw new Error('这条台账的余额已经变了（并发核销或重复提交），本次未入账');
    } else {
      txn.syncDebts(ledgerId);
    }
    return { id: Number(id), amount, balance: newBalance, direction: d.direction, counterparty: d.counterparty };
  });
}

/* -------------------------------- 储蓄目标 -------------------------------- */

/**
 * 新建储蓄目标。
 * @returns {{id: number, name: string}}
 */
function createGoal(ledgerId, body = {}) {
  const name = String(body.name || '').trim();
  const target = u.positiveCents(body.target_amount);
  if (!name || !target) throw fieldError('请填写目标名称与目标金额（金额须大于 0）', 'name,target_amount');
  // 已存金额允许留空（=0），但填了就得是能解析的非负数字：写法非法不能静默当 0
  const rawSaved = String(body.saved_amount ?? '').trim();
  const saved = rawSaved ? u.strictCents(rawSaved) : 0;
  if (saved === null || saved < 0) throw fieldError('已存金额格式不对：请填不小于 0 的数字', 'saved_amount');
  // 图标走清洗（与账户 / 分类 / 订阅同一套）；目标日期必须是真日期：这张表是直接 INSERT 的，没有内核校验
  const icon = u.safeIcon(body.icon, '🎯');
  const targetDate = String(body.target_date ?? '').trim();
  if (targetDate && !txn.isValidDate(targetDate)) throw fieldError('目标日期不对：请填真实存在的日期（YYYY-MM-DD）', 'target_date');
  const info = run(
    'INSERT INTO goals (ledger_id, name, icon, target_cents, saved_cents, account_id, target_date, status, note, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    ledgerId, name.slice(0, 30), icon, target, saved,
    txn.pickAccount(ledgerId, body.account_id), targetDate || null,
    // 建的时候就已存 ≥ 目标：直接标达成。原来写死 'active'，这种目标永远停在「进行中」，
    // 「🎉 达成」提醒也永远不会触发，只有再编辑一次才会重算
    saved >= target ? 'done' : 'active',
    body.note ? String(body.note).slice(0, 200) : null, nowStr()
  );
  return { id: Number(info.lastInsertRowid), name };
}

/**
 * 改储蓄目标（PATCH 语义：没传的字段沿用原值）。已存金额只能走 depositGoal（它会一并记流水）。
 * 目标金额变了就按新目标重算是否达成，否则「已存 ≥ 目标」的目标会一直停在「进行中」。
 * @returns {{id: number, name: string}}
 */
function updateGoal(ledgerId, id, body = {}) {
  const g = get('SELECT * FROM goals WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!g) throw notFound('目标不存在');
  const name = String(body.name === undefined ? g.name : body.name || '').trim();
  const target = body.target_amount === undefined ? Number(g.target_cents) : u.positiveCents(body.target_amount);
  if (!name || !target) throw fieldError('请填写目标名称与目标金额（金额须大于 0）', 'name,target_amount');
  const targetDate = body.target_date === undefined
    ? (g.target_date || null)
    : (String(body.target_date ?? '').trim() || null);
  // 只校验本次提交的日期：没传就沿用原值
  if (body.target_date !== undefined && targetDate && !txn.isValidDate(targetDate)) {
    throw fieldError('目标日期不对：请填真实存在的日期（YYYY-MM-DD）', 'target_date');
  }
  const status = Number(g.saved_cents) >= target ? 'done' : 'active';
  run(
    'UPDATE goals SET name=?, icon=?, target_cents=?, account_id=?, target_date=?, status=?, note=? WHERE id=? AND ledger_id=?',
    name.slice(0, 30),
    u.safeIcon(body.icon === undefined ? g.icon : body.icon, '🎯'),
    target,
    body.account_id === undefined ? g.account_id : txn.pickAccount(ledgerId, body.account_id),
    targetDate, status,
    body.note === undefined ? g.note : (body.note ? String(body.note).slice(0, 200) : null),
    g.id, ledgerId
  );
  return { id: Number(g.id), name };
}

/**
 * 删储蓄目标。查不到返回 null（网页端重复提交仍提示「目标已删除」），开放 API / MCP 由调用方转成 404。
 * @returns {{id: number, name: string}|null}
 */
function deleteGoal(ledgerId, id) {
  const g = get('SELECT name FROM goals WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!g) return null;
  tx(() => {
    // transactions.goal_id 没有外键（这张表只有 user_id 与 subscription_id 两条）：不摘掉的话删完目标，
    // 那些「存入并生成流水」的存款会一直指着一个不存在的目标。口径与 subscription_id 的 SET NULL 一样
    run('UPDATE transactions SET goal_id = NULL WHERE goal_id = ? AND ledger_id = ?', id, ledgerId);
    run('DELETE FROM goals WHERE id = ? AND ledger_id = ?', id, ledgerId);
  });
  return { id: Number(id), name: g.name };
}

/**
 * 存入 / 取出（取出填负数）。流水与进度放在同一个事务里：任何一边写失败都整体回滚，两边不会对不上。
 * @returns {{id: number, name: string, saved: number, status: string, justDone: boolean}} justDone = 这次刚达成
 */
function depositGoal(ledgerId, id, body = {}, userId) {
  const g = get('SELECT * FROM goals WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!g) throw notFound('目标不存在');
  // 存入为正、取出为负：只拦非法值（0、NaN、超出整数范围），负数是合法语义。
  // 表单显式给了方向就按方向取绝对值（网页上的「存入 / 取出」下拉 —— 手机数字键盘没有负号，
  // 要用户填负数取钱等于做不到）；没给就沿用原行为，开放 API / 老页面不受影响
  const raw = u.safeCents(body.amount);
  const dir = body.direction === 'out' ? -1 : (body.direction === 'in' ? 1 : null);
  const delta = dir === null ? raw : Math.abs(Number(raw) || 0) * dir;
  if (!delta) throw fieldError(dir === null ? '请填写金额（取出请填负数）' : '请填写大于 0 的金额', 'amount');
  const current = Number(g.saved_cents);
  // 取出不能超过已存：原来直接 Math.max(0, …) 夹住，超出的部分被静默吞掉，
  // 勾了「生成流水」时还会按全额记一笔支出，进度和流水就对不上了
  if (delta < 0 && -delta > current) {
    throw fieldError(`取出金额不能超过已存金额（当前已存 ${u.money(current, txn.baseCurrency())}）`, 'amount');
  }
  // 双击 / 后退重提：表单带上打开页面时的已存金额，与库里不一致就说明已经存过一次。
  // 不拦的话两次都读到同一个已存金额、各记一笔流水，进度却只加一次 —— 账户多出一笔、进度不对。
  const expectSaved = body.expect_saved === undefined || body.expect_saved === '' ? null : Number(body.expect_saved);
  if (expectSaved !== null && Number.isFinite(expectSaved) && expectSaved !== current) {
    throw new Error('这个目标的已存金额已经变了（可能刚存过一次），请刷新页面后再操作');
  }
  // 流水与目标进度必须同生共死：任何一边写失败都要整体回滚，否则进度和流水对不上
  return tx(() => {
    if (body.create_txn) {
      // 内核会先校验再写入（缺账户等）：失败原样抛出，调用方负责告诉用户
      const txnId = txn.createTransaction(ledgerId, userId, {
        type: delta > 0 ? 'expense' : 'income',
        amount_cents: Math.abs(delta),
        account_id: body.account_id || g.account_id || null,
        txn_date: todayStr(),
        note: `储蓄目标「${g.name}」${delta > 0 ? '存入' : '取出'}`,
        source: 'manual',
      });
      // 记下这笔流水属于哪个目标：它被删 / 改 / 恢复时进度要跟着回退 / 补回（见 txn.js 的 adjustGoalProgress）。
      // goal_id 只在这里由服务端写，不接受客户端传值 —— 否则谁都能把自己的流水挂到别人的目标上。
      run('UPDATE transactions SET goal_id = ? WHERE id = ? AND ledger_id = ?', g.id, txnId, ledgerId);
    }
    const saved = current + delta;
    const status = saved >= Number(g.target_cents) ? 'done' : 'active';
    // 乐观守卫：已存金额必须还是进来时那个，不一致就整笔回滚
    const moved = run('UPDATE goals SET saved_cents = ?, status = ? WHERE id = ? AND saved_cents = ?', saved, status, g.id, current).changes;
    if (!moved) throw new Error('这个目标的已存金额已经变了（并发存入或重复提交），本次未入账');
    return { id: Number(g.id), name: g.name, saved, status, justDone: status === 'done' && g.status !== 'done' };
  });
}

module.exports = {
  clampAlertPct, createBudget, updateBudget, deleteBudget,
  createRecurring, updateRecurring, deleteRecurring,
  settleDebt, createGoal, updateGoal, deleteGoal, depositGoal,
};
