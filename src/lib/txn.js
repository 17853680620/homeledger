'use strict';
/** 记账服务层：交易查询、写入、统计聚合 */
const { all, get, run, tx, nowStr, todayStr, TXN_TYPE_MAP, recalcBalances, getSetting, isFatalSqliteError } = require('../db');
const { lastMonths, toBase, uid, strictCents, fmtAmount, colorFor } = require('./util');
const { notFound, invalid, fieldError } = require('./errors');
const attach = require('./attachments');
const crypto = require('node:crypto');

/** 入库金额上限（分）：防止 Infinity 或超出整数范围的数值写进库 */
const MAX_AMOUNT_CENTS = 1e15;

/**
 * 解析入账金额（分）。除「余额调整」外一律取正；余额调整用正负表示调增 / 调减，
 * 取了绝对值就会把「下调」记成「上调」
 */
function parseAmount(type, value) {
  const n = Math.round(Number(value) || 0);
  if (!Number.isFinite(n) || Math.abs(n) > MAX_AMOUNT_CENTS) throw new Error('金额无效');
  return type === 'adjust' ? n : Math.abs(n);
}

/** 汇率：必须是有限的正数，否则按 1 处理（Infinity 会被 SQLite 存成实数） */
function parseRate(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

/** 折算本位币金额，越界视为非法 */
function baseAmount(amount, rate) {
  const base = toBase(amount, rate);
  // 上限与入账金额同一个（MAX_AMOUNT_CENTS）：只判安全整数的话，1e15 分 × 汇率 9 = 9e15 仍然「安全」，
  // 两行相加就超 2^53、JS 侧读回来丢精度，余额与流水合计差 1 分且不自愈
  if (!Number.isSafeInteger(base) || Math.abs(base) > MAX_AMOUNT_CENTS) throw new Error('折算金额无效');
  // 汇率极小（如 0.0000001）会把非零金额四舍五入成 0，而 0 是安全整数、校验放行：
  // 库里留着金额不为 0 的一行，报表与账户余额却都按 0 算，这笔钱就凭空消失了
  if (amount !== 0 && base === 0) throw fieldError('汇率过小：折算成本位币后金额为 0，请核对汇率', 'rate');
  return base;
}

/** 本位币（大写）。缺省币种与外币门禁都以站点设置为准，不能写死 CNY */
function baseCurrency() {
  return String(getSetting('site.currency', 'CNY')).toUpperCase();
}

/**
 * 外币门禁：币种与本位币不同，就必须带真实汇率（有限、正数、且不等于 1）。
 * 内核缺省把非法汇率按 1 折算，网页表单的汇率框默认值又是 1，不拦就会把「35 美元」静默记成「35 元」。
 * @returns {string} 归一化（大写）后的币种
 */
function assertCurrencyRate(currency, rate) {
  const cur = String(currency || '').trim().toUpperCase();
  const base = baseCurrency();
  if (cur === base) return cur;
  const n = Number(rate);
  if (!Number.isFinite(n) || n <= 0 || n === 1) {
    throw fieldError(`外币记账请填写实际汇率 rate（${cur} → ${base}），不能为 1`, 'rate');
  }
  return cur;
}

/** 计入「收入」统计的类型 */
const INCOME_TYPES = ['income', 'interest', 'refund', 'reimburse'];
/** 计入「支出」统计的类型（转账、借贷、投资不计入，避免虚增） */
const EXPENSE_TYPES = ['expense', 'fee'];

/** 交易类型 → 分类应有的 kind；转账 / 借贷 / 投资 / 余额调整不限制分类，返回 null */
function typeKind(type) {
  if (INCOME_TYPES.includes(type)) return 'income';
  if (EXPENSE_TYPES.includes(type)) return 'expense';
  return null;
}

/**
 * 「可以报销」只对支出有意义：批量报销、总览待报销、批量标记三处都只认支出，
 * 给收入 / 转账打上标记会让这笔永远处理不掉（明细页筛得出来、别处都不算）。
 * 非支出类型一律落 0（表单按类型隐藏勾选框，隐藏了也照样会提交）。
 */
function reimbursableOf(type, flag) {
  return EXPENSE_TYPES.includes(type) && flag ? 1 : 0;
}

const TXN_SELECT = `
SELECT t.*,
  c.name AS category_name, c.icon AS category_icon, c.color AS category_color,
  pc.name AS category_parent,
  a.name AS account_name, a.icon AS account_icon, a.type AS account_type,
  ta.name AS to_account_name, ta.icon AS to_account_icon,
  u.display_name AS member_name, u.avatar_color AS member_color,
  (SELECT GROUP_CONCAT(tg.name, ' ') FROM transaction_tags tt JOIN tags tg ON tg.id = tt.tag_id WHERE tt.transaction_id = t.id) AS tag_names
FROM transactions t
LEFT JOIN categories c ON c.id = t.category_id
LEFT JOIN categories pc ON pc.id = c.parent_id
LEFT JOIN accounts a ON a.id = t.account_id
LEFT JOIN accounts ta ON ta.id = t.to_account_id
LEFT JOIN users u ON u.id = t.user_id
`;

/**
 * 微信账单没有商家时，商品列写的是「/」占位符，备注也以「/ · 」开头。
 * 展示层（列表 / 日历 / 导出 / 编辑页）把这类占位当空处理，库里原值不动，导入去重也不受影响。
 */
function isPlaceholderText(s) {
  const v = String(s || '').trim();
  return v === '/' || /^\/\s*·/.test(v);
}

function decorate(t) {
  if (!t) return t;
  t.type_label = TXN_TYPE_MAP[t.type]?.label || t.type;
  t.type_icon = TXN_TYPE_MAP[t.type]?.icon || '•';
  t.type_color = TXN_TYPE_MAP[t.type]?.color || '#8c8c8c';
  t.flow = TXN_TYPE_MAP[t.type]?.flow || 'out';
  t.category_path = t.category_parent ? `${t.category_parent}/${t.category_name}` : (t.category_name || '未分类');
  t.is_income = INCOME_TYPES.includes(t.type);
  t.is_expense = EXPENSE_TYPES.includes(t.type);
  if (isPlaceholderText(t.merchant)) t.merchant = '';
  if (isPlaceholderText(t.note)) t.note = '';
  return t;
}

/* -------------------------------- 查询构建 -------------------------------- */

function buildWhere(ledgerId, f = {}) {
  // 默认只看未删除的；回收站显式传 deleted:'only' 才看已软删的（其他调用方不受影响）
  const where = ['t.ledger_id = ?', f.deleted === 'only' ? 't.deleted_at IS NOT NULL' : 't.deleted_at IS NULL'];
  const params = [ledgerId];

  if (f.type) {
    where.push('t.type = ?');
    params.push(f.type);
  } else if (f.kind === 'expense') {
    where.push(`t.type IN (${EXPENSE_TYPES.map(() => '?').join(',')})`);
    params.push(...EXPENSE_TYPES);
  } else if (f.kind === 'income') {
    where.push(`t.type IN (${INCOME_TYPES.map(() => '?').join(',')})`);
    params.push(...INCOME_TYPES);
  }

  if (f.categoryId) {
    where.push('(t.category_id = ? OR t.category_id IN (SELECT id FROM categories WHERE parent_id = ?))');
    params.push(f.categoryId, f.categoryId);
  }
  // 未分类（category_id 为 NULL）：首页环形图与报表都把它当一等公民显示，明细 / 搜索 / 导出原来没有任何入口能筛出来
  if (f.categoryNone) { where.push('t.category_id IS NULL'); }
  if (f.accountId) {
    where.push('(t.account_id = ? OR t.to_account_id = ?)');
    params.push(f.accountId, f.accountId);
  }
  if (f.memberId) { where.push('t.user_id = ?'); params.push(f.memberId); }
  // 待确认 / 已确认：标了「待确认」的流水原来除了翻列表没有任何办法找出来
  if (f.status) { where.push('t.status = ?'); params.push(f.status); }
  if (f.source) { where.push('t.source = ?'); params.push(f.source); }
  if (f.tagId) {
    where.push('EXISTS (SELECT 1 FROM transaction_tags tt WHERE tt.transaction_id = t.id AND tt.tag_id = ?)');
    params.push(f.tagId);
  }
  if (f.month) {
    // 用范围而不是 strftime('%Y-%m', …)：后者是函数调用，idx_txn_ledger_date(ledger_id, txn_date) 用不上，
    // 列表页的 count / 列表 / 合计三条 SQL 会一起退化成全表扫。字符串比较对 'YYYY-MM-DD' 成立。
    where.push('t.txn_date >= ? AND t.txn_date <= ?');
    params.push(`${f.month}-01`, `${f.month}-31`);
  }
  if (f.from) { where.push('t.txn_date >= ?'); params.push(f.from); }
  if (f.to) { where.push('t.txn_date <= ?'); params.push(f.to); }
  // 用 isFinite 而不是真值判断：max=0（「金额 ≤ 0」）以前会被当成没填，结果把全部流水都返回了
  if (Number.isFinite(f.minCents)) { where.push('t.amount_base_cents >= ?'); params.push(f.minCents); }
  if (Number.isFinite(f.maxCents)) { where.push('t.amount_base_cents <= ?'); params.push(f.maxCents); }
  if (f.keyword) {
    // 关键词里的 % 与 _ 要转义（连同反斜杠本身），否则搜「50%」会匹配所有含 50 的备注、
    // 「a_b」会匹配「axb」，搜「%」还会让三条 SQL 一起退化成全表扫 —— 结果错，不是注入（值是绑定的）
    const kw = `%${String(f.keyword).replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    const parts = [
      "t.note LIKE ? ESCAPE '\\'", "t.merchant LIKE ? ESCAPE '\\'", "c.name LIKE ? ESCAPE '\\'",
      "pc.name LIKE ? ESCAPE '\\'", "a.name LIKE ? ESCAPE '\\'",
      // 转入账户也要能搜到：按账户**筛选**是两侧都算（下面 f.accountId 那段），搜「招商银行」却只搜付款侧 ——
      // 转进招商银行的转账就搜不到，用户会以为这笔丢了
      "ta.name LIKE ? ESCAPE '\\'",
    ];
    const ps = [kw, kw, kw, kw, kw, kw];
    // 金额按「元」精确匹配。原先是 CAST(amount_base_cents AS TEXT) LIKE —— 拿「分」的十进制串做子串匹配：
    // 搜 100 会命中 1.00 / 10.00 / 100.00 / 110.00 一整屏，搜 35.20 反而一条都搜不到（库里是 3520）。
    // 关键词本身是合法金额写法时才参与金额匹配，否则只搜文本。
    const cents = strictCents(f.keyword);
    // 外币按面值也要能搜到：只比 amount_base_cents 的话，10 美元（折合 71.5 元）搜「10」永远搜不到，
    // 只能搜「71.5」。本位币行两者相等，OR 不改变结果。
    if (cents !== null) { parts.push('(t.amount_base_cents = ? OR t.amount_cents = ?)'); ps.push(cents, cents); }
    where.push(`(${parts.join(' OR ')})`);
    params.push(...ps);
  }
  // 报销筛选与总览 / 批量报销同口径只认支出：内核已经不让人给别的类型打标记，
  // 这里再卡一次类型是为了存量数据（改口径之前记进去的收入 / 转账）不再出现在待报销里
  if (f.reimbursable === 'yes' || f.reimbursable === 'done') {
    where.push(`t.is_reimbursable = 1 AND t.type IN (${EXPENSE_TYPES.map(() => '?').join(',')})`
      + (f.reimbursable === 'yes' ? ' AND t.reimbursed_at IS NULL' : ' AND t.reimbursed_at IS NOT NULL'));
    params.push(...EXPENSE_TYPES);
  }
  return { sql: where.join(' AND '), params };
}

/**
 * 给一批交易补分摊信息（原地修改）：split_count 与 split_summary（「小明 30.00、小红 20.00」）。
 * 分摊行本来只有编辑页能看见 —— 记完 AA 在列表里无从核对；这里一次查询补上（避免 N+1）。
 */
function attachSplits(rows) {
  const ids = (rows || []).map((t) => t && t.id).filter((v) => v != null);
  if (!ids.length) return rows;
  const list = all(
    `SELECT transaction_id, member_name, share_cents FROM splits WHERE transaction_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`,
    ...ids,
  );
  const byTxn = new Map();
  for (const s of list) {
    const k = Number(s.transaction_id);
    if (!byTxn.has(k)) byTxn.set(k, []);
    byTxn.get(k).push(s);
  }
  for (const t of rows) {
    const items = byTxn.get(Number(t.id)) || [];
    t.split_count = items.length;
    // 分摊金额是原币（列表合计用 amount_base_cents）：外币行不带币种会被当成人民币读
    const cur = t.currency && String(t.currency).toUpperCase() !== baseCurrency() ? ` ${String(t.currency).toUpperCase()}` : '';
    // 分摊合计小于这笔金额是允许的（只拦超额），但列表里原来看不出差额：账上扣了 100、只分摊了 50，
    // 日后按分摊明细收钱会少收。合计与差额一起显示出来。
    const shareTotal = items.reduce((sum, s) => sum + Number(s.share_cents), 0);
    const unallocated = Number(t.amount_cents) - shareTotal;
    t.split_summary = items.map((s) => `${s.member_name} ${fmtAmount(Number(s.share_cents))}${cur}`).join('、')
      + (unallocated > 0 ? `（未分摊 ${fmtAmount(unallocated)}${cur}）` : '');
  }
  return rows;
}

/**
 * 周期账单明细里「不能入账」的那一项，找不到返回 undefined：
 *   · 没选账户 —— 会生成无账户流水：钱进收支、预算和报表，但任何账户余额都不动，而且不报错；
 *   · 转账缺转入账户，或两端是同一个账户。
 * 判定只此一份：创建校验、调度补扣、积压清单、立即记账四处原来各写一遍（字符级相同），
 * 放这里是因为 planning.js 依赖 scheduler.js，反过来再 require 会成环。
 */
function findBrokenRuleItem(items) {
  return (items || []).find((it) => !it.account_id
    || (it.type === 'transfer' && (!it.to_account_id || Number(it.to_account_id) === Number(it.account_id))));
}

function listTransactions(ledgerId, f = {}) {
  const { sql, params } = buildWhere(ledgerId, f);
  const pageSize = Math.min(Math.max(Number(f.pageSize) || 30, 1), 200);
  // 取整并夹上限：page=1e308 / 1.5 会让 OFFSET 变成非整数，SQLite 直接 datatype mismatch（500）
  const pageRaw = Math.min(Math.max(Math.trunc(Number(f.page)) || 1, 1), 1e6);
  // 总数与合计一次扫出来：带关键词时这两条 SQL 各要过一遍全表 LIKE（备注 / 商家 / 分类 / 父分类 / 账户五个列），
  // 合并后少扫一遍；顺带保证 total 与 sum 出自同一次扫描（并发写入时不会一个看到新行、一个没看到）。
  // 没有关键词时聚合根本用不到分类 / 账户表：去掉这三个 LEFT JOIN 才能走覆盖索引
  // transactions(ledger_id, deleted_at, type, amount_base_cents) —— 带 JOIN 时覆盖索引失效
  //（实测 20 万行：带 JOIN 240ms，去掉 JOIN 且有覆盖索引 51ms；只去掉 JOIN 不加索引不提速）。
  const aggFrom = f.keyword
    ? 'transactions t LEFT JOIN categories c ON c.id = t.category_id LEFT JOIN accounts a ON a.id = t.account_id LEFT JOIN categories pc ON pc.id = c.parent_id LEFT JOIN accounts ta ON ta.id = t.to_account_id'
    : 'transactions t';
  const aggTypes = [...INCOME_TYPES, ...EXPENSE_TYPES];
  const aggSelect = (where) => `SELECT
       COUNT(*) AS c,
       COALESCE(SUM(CASE WHEN t.type IN (${INCOME_TYPES.map(() => '?').join(',')}) THEN t.amount_base_cents ELSE 0 END),0) AS income,
       COALESCE(SUM(CASE WHEN t.type IN (${EXPENSE_TYPES.map(() => '?').join(',')}) THEN t.amount_base_cents ELSE 0 END),0) AS expense
     FROM ${aggFrom} WHERE ${where}`;
  let agg;
  if (f.accountId) {
    // 按账户筛选时 `(t.account_id = ? OR t.to_account_id = ?)` 用不上 idx_txn_account / idx_txn_to_account
    //（planner 只能按账本扫，20 万行约 184ms）：聚合拆成两条各自走索引的子查询相加
    //（与 accounts.js 的账户明细页同一手法）。第二段要排掉 account_id 已是本账户的行 ——
    // 否则两端同账户的脏数据会被算两次。列表那条仍用原 OR：带 LIMIT，本来就快。
    const { sql: sqlNoAcc, params: paramsNoAcc } = buildWhere(ledgerId, { ...f, accountId: null });
    const acc = Number(f.accountId);
    agg = get(
      `SELECT SUM(c) AS c, SUM(income) AS income, SUM(expense) AS expense FROM (
         ${aggSelect(`${sqlNoAcc} AND t.account_id = ?`)}
         UNION ALL
         ${aggSelect(`${sqlNoAcc} AND t.to_account_id = ? AND (t.account_id IS NULL OR t.account_id <> ?)`)}
       )`,
      ...aggTypes, ...paramsNoAcc, acc,
      ...aggTypes, ...paramsNoAcc, acc, acc
    );
  } else {
    agg = get(aggSelect(sql), ...aggTypes, ...params);
  }
  const total = Number(agg?.c || 0);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  // 页码夹到实际页数：越界的页码原来会落到空页，而空态文案写的是「还没有记录」（total 明明 > 0），
  // 翻页器在只有一页时又不渲染，用户除了改 URL 没有出路
  const page = Math.min(pageRaw, pages);

  const sortMap = {
    date_desc: 't.txn_date DESC, t.id DESC',
    date_asc: 't.txn_date ASC, t.id ASC',
    // 金额相同的行之间要有确定的先后：只按金额排的话 SQLite 不保证稳定，
    // 查询计划一变或两页之间有行被改，就会同一笔在两页各出现一次、或某一笔被跳过（按金额对账时合计对不上）
    amount_desc: 't.amount_base_cents DESC, t.id DESC',
    amount_asc: 't.amount_base_cents ASC, t.id ASC',
    // 回收站：最近删的排前面
    deleted_desc: 't.deleted_at DESC, t.id DESC',
  };
  // 白名单按「自己的键」判：sortMap 是普通对象，sort=constructor / toString 之类会取到原型上的函数，
  // 拼进 ORDER BY 直接把 SQL 打成语法错（500）
  const order = Object.hasOwn(sortMap, f.sort) ? sortMap[f.sort] : sortMap.date_desc;
  const rows = attachSplits(all(
    `${TXN_SELECT} WHERE ${sql} ORDER BY ${order} LIMIT ? OFFSET ?`,
    ...params, pageSize, (page - 1) * pageSize
  ).map(decorate));

  return {
    rows, total, page, pageSize,
    pages,
    sum: { income: Number(agg?.income || 0), expense: Number(agg?.expense || 0) },
  };
}

/**
 * 最近 N 笔（默认按日期倒序），**不跑总数与合计的聚合**。
 * 首页只要几行展示，而 listTransactions 的 count + sum 是整本账扫一遍（20 万行约 216ms）——
 * 只要行的时候不该为聚合买单，所以单独给一个只取行的入口，口径与 listTransactions 默认一致
 *（本账本、未删除、按 txn_date DESC, id DESC）。
 */
function listRecent(ledgerId, limit = 8) {
  const n = Math.min(Math.max(Math.trunc(Number(limit)) || 8, 1), 200);
  return attachSplits(all(
    `${TXN_SELECT} WHERE t.ledger_id = ? AND t.deleted_at IS NULL ORDER BY t.txn_date DESC, t.id DESC LIMIT ?`,
    ledgerId, n
  ).map(decorate));
}

function groupByDate(rows) {
  const groups = [];
  let cur = null;
  for (const r of rows) {
    if (!cur || cur.date !== r.txn_date) {
      cur = { date: r.txn_date, items: [], income: 0, expense: 0 };
      groups.push(cur);
    }
    cur.items.push(r);
    if (INCOME_TYPES.includes(r.type)) cur.income += Number(r.amount_base_cents);
    if (EXPENSE_TYPES.includes(r.type)) cur.expense += Number(r.amount_base_cents);
  }
  // 给每笔带上「关联了几张账单截图」，列表页据此显示 📎 标记（一次查询，避免 N+1）
  attach.attachCounts(rows);
  return groups;
}

/**
 * 不按日分组的整页一组（按金额排序时用：同一天的行会散开，按日分组会出现多个「同一天」的小计头，
 * 看着像重复入账）。groupByDate 里顺带做的 attachCounts 这里也要补上 ——
 * 否则这一页所有行的 📎 标记全消失，用户以为截图没挂上。视图对没有日期的分组不渲染日期头，每行自己带日期。
 */
function flatGroup(rows) {
  attach.attachCounts(rows);
  return [{ date: '', items: rows, income: 0, expense: 0 }];
}

function getTransaction(id, ledgerId) {
  const t = get(`${TXN_SELECT} WHERE t.id = ? AND t.ledger_id = ? AND t.deleted_at IS NULL`, id, ledgerId);
  return decorate(t);
}

/* -------------------------------- 写入逻辑 -------------------------------- */

/**
 * 解析账户。已停用（归档）的账户不能再记账：归档账户不进账户总览与净资产，记进去的钱会从净资产里凭空消失，
 * 而且界面上没有任何提示。编辑存量流水时允许保留它原本就在用的归档账户（allowArchived）。
 */
function pickAccount(ledgerId, id, { allowArchived = false } = {}) {
  if (!id) return null;
  const a = get('SELECT id, name, is_archived FROM accounts WHERE id = ? AND ledger_id = ?', Number(id), ledgerId);
  if (a && a.is_archived && !allowArchived) {
    throw invalid(`账户「${a.name}」已停用，不能再记账；请先到账户管理恢复它，或换一个账户`, 'account_id');
  }
  return a ? Number(a.id) : null;
}
function pickCategory(ledgerId, id, { allowArchived = false } = {}) {
  if (!id) return null;
  const c = get('SELECT id, name, is_archived FROM categories WHERE id = ? AND (ledger_id IS NULL OR ledger_id = ?)', Number(id), ledgerId);
  if (c && c.is_archived && !allowArchived) {
    throw invalid(`分类「${c.name}」已归档，不能再用；请先到分类管理恢复它，或换一个分类`, 'category_id');
  }
  return c ? Number(c.id) : null;
}

/**
 * 账户组合校验（创建与编辑共用）。
 * 每种类型都会影响账户余额：单边类型缺账户 → 报表记了钱、余额不动；
 * 转账/投资缺一边或两边相同 → 凭空多钱或少钱（见 db.js txnEffects）。
 */
const NEED_ACCOUNT = ['expense', 'income', 'lend', 'borrow', 'repay_pay', 'repay_receive', 'fee', 'interest', 'refund', 'reimburse', 'adjust'];
const NEED_PAIR = ['transfer', 'invest_buy', 'invest_sell'];

function assertAccounts(type, accountId, toAccountId) {
  if (NEED_PAIR.includes(type)) {
    if (!accountId || !toAccountId) {
      throw fieldError(type === 'transfer' ? '转账需要选择转出与转入账户' : '投资交易需要选择资金账户与投资账户', 'account_id,to_account_id');
    }
    if (accountId === toAccountId) throw fieldError('转出与转入账户不能相同', 'to_account_id');
    return;
  }
  if (NEED_ACCOUNT.includes(type) && !accountId) throw fieldError('请选择账户', 'account_id');
}

/** 是否是真实存在的日期（YYYY-MM-DD）：2026-13-45、2026-02-30 这类不存在的日期一律不合法 */
function isValidDate(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const day = Number(m[3]);
  if (mo < 1 || mo > 12) return false;
  const last = new Date(y, mo, 0).getDate(); // 该月天数（闰年 2 月 = 29）
  return day >= 1 && day <= last;
}

/**
 * 解析记账日期：为空 → 用缺省值（创建用今天、编辑沿用原值）；
 * 非空但不合法 → 抛错。格式不对就静默换成今天的话，余额扣了、所有月份报表却都查不到这笔
 */
function resolveTxnDate(value, fallback) {
  const s = String(value == null ? '' : value).trim();
  if (!s) return fallback;
  if (!isValidDate(s)) throw fieldError('日期无效，请填写真实存在的日期（YYYY-MM-DD）', 'txn_date');
  return s;
}

/** 借贷类必须填对方名称：台账按「对手方」聚合，缺名字的流水永远对不上账 */
const DEBT_TYPES = ['lend', 'borrow', 'repay_receive', 'repay_pay'];
function normalizeMerchant(type, merchant) {
  const m = String(merchant || '').trim();
  if (DEBT_TYPES.includes(type) && !m) throw fieldError('借贷类记录必须填写对方名称（商家），否则台账无法对应', 'merchant');
  return m ? m.slice(0, 60) : null;
}

/**
 * 收 / 还款必须对得上同一对手方、同一方向的借出 / 借入 —— 台账是从流水推出来的（见 syncDebts）。
 * 没有对应本金时这笔还款会被 syncDebts 直接丢掉：钱已经动了（账户余额变了），借贷台账却一分不减；
 * 方向记反时更糟 —— 钱往相反方向流，台账也不动，账实两头都对不上，而且界面零提示。
 * related_id 非空的是「核销手工台账」产生的流水：本金在那条台账行上，不看流水。
 * @param {number} ledgerId
 * @param {string} type repay_receive / repay_pay（其它类型直接放行）
 * @param {string} merchant 归一化后的对手方
 * @param {number|null} relatedId 手工台账 id（有就放行）
 */
function assertRepayHasPrincipal(ledgerId, type, merchant, relatedId) {
  if (type !== 'repay_receive' && type !== 'repay_pay') return;
  if (relatedId) return;
  const principalType = type === 'repay_receive' ? 'lend' : 'borrow';
  const cp = String(merchant || '').trim();
  const has = (t) => !!get(
    `SELECT 1 AS ok FROM transactions
     WHERE ledger_id = ? AND deleted_at IS NULL AND type = ? AND TRIM(COALESCE(merchant, '')) = ?
     LIMIT 1`,
    ledgerId, t, cp
  );
  if (has(principalType)) return;
  const need = principalType === 'lend' ? '借出记录（他欠你的钱）' : '借入记录（你欠他的钱）';
  const other = principalType === 'lend' ? '偿还借款（你欠他）' : '收回借款（他欠你）';
  const reversed = has(principalType === 'lend' ? 'borrow' : 'lend');
  throw invalid(
    reversed
      ? `没有找到「${cp}」的${need}，但有反方向的记录：方向记反了，请改记「${other}」`
      : `没有找到「${cp}」的${need}：记进去后借贷台账不会有任何变化（钱动了、账不减）。`
        + '如果是以前借的、账上没有记录，请到「借贷台账」手工建一条台账再核销；否则请改记一笔普通的收入 / 支出。'
        + '（同一批提交时请把借出 / 借入排在收 / 还款之前）',
  );
}

/** AA 分摊校验：每笔必须是正整数、必须有成员名，合计不能超过这笔的金额（负数与超额都必须拦下） */
function assertSplits(amountCents, splits) {
  if (!Array.isArray(splits) || !splits.length) return;
  let total = 0;
  splits.forEach((s, i) => {
    const share = Number(s && s.share_cents);
    // 只填了金额没填成员：原来会静默存成「成员」，界面上看不出这笔是谁的
    if (!String((s && s.member_name) || '').trim()) throw fieldError(`AA 分摊第 ${i + 1} 行没填成员名称`, 'splits');
    // 报错要点名是哪一行、错在哪：原来单行与合计超额共用一句「金额必须为正数，且合计不能超过…」，
    // 用户每行都是正数时看到这句话完全不知道问题在合计
    if (!Number.isInteger(share) || share <= 0) throw fieldError(`AA 分摊第 ${i + 1} 行的金额必须是大于 0 的数字`, 'splits');
    total += share;
  });
  if (total > amountCents) throw fieldError('AA 分摊的合计超过了这一笔的金额', 'splits');
}

/** 收支类型与分类 kind 必须匹配；转账 / 借贷 / 投资 / 余额调整不限制分类 */
function assertCategoryKind(type, categoryId) {
  const kind = typeKind(type);
  if (!kind || !categoryId) return;
  const c = get('SELECT kind FROM categories WHERE id = ?', categoryId);
  if (c && c.kind !== kind) {
    throw fieldError(kind === 'income' ? '收入类记录不能选支出分类' : '支出类记录不能选收入分类', 'category_id');
  }
}

/**
 * 落库一笔流水的唯一 SQL 入口：内核、账单导入、订阅扣费、周期账单自动记账、补记一期
 * 五个写路径各自校验完自己的字段后都走这里 —— 列清单只此一份，以后加列不用改五处。
 * 没传的列按 NULL / 缺省落库（各写路径原本就不写那些列），created_at / updated_at 一律由这里填。
 * @param {object} row 只传本路径校验过的字段：type / amount_cents / currency / rate / account_id /
 *   to_account_id / category_id / txn_date / note / merchant / status / is_reimbursable / related_id /
 *   group_id / source / ai_json / subscription_id
 * @returns {number} 新流水 id
 */
function insertTxnRow(ledgerId, userId, row) {
  // 落库前的最后一道类型闸门：表单 / 导入 / 周期账单 / 订阅扣费 / 开放 API 五个写路径共用这一个入口。
  // 上游任何一处漏了白名单，非法 type 都会原样写进库 —— txnEffects 的 default 分支按「支出」扣余额，
  // 收支报表却按 INCOME_TYPES / EXPENSE_TYPES 过滤不算它，余额与报表从此对不上，界面上也筛不出来。
  // 白名单按「自己的键」判：TXN_TYPE_MAP 是普通对象，type=constructor 之类会取到原型上的值。
  if (!Object.hasOwn(TXN_TYPE_MAP, row.type)) {
    throw new Error(`未知的交易类型「${String(row.type)}」`);
  }
  const amount = Number(row.amount_cents);
  // 金额必须是安全整数且不超内核上限：导入路径的解析上限（2^53）比 parseAmount 的 MAX_AMOUNT_CENTS 宽，
  // 超限值落库后，某账户的 SUM 一旦超过 2^53 就会在 JS 侧被舍入 —— 余额与流水合计从此差 1 分且不再自愈。
  if (!Number.isSafeInteger(amount) || Math.abs(amount) > MAX_AMOUNT_CENTS) {
    throw new Error('金额无效');
  }
  const rate = row.rate === undefined || row.rate === null ? 1 : Number(row.rate);
  const now = nowStr();
  const info = run(
    `INSERT INTO transactions
     (ledger_id, type, amount_cents, currency, rate, amount_base_cents, account_id, to_account_id, category_id,
      user_id, txn_date, note, merchant, status, is_reimbursable, related_id, group_id, source, ai_json,
      subscription_id, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    Number(ledgerId), row.type, amount, row.currency, rate, baseAmount(amount, rate),
    row.account_id ?? null, row.to_account_id ?? null, row.category_id ?? null,
    Number(userId), row.txn_date, row.note ?? null, row.merchant ?? null,
    row.status === 'pending' ? 'pending' : 'cleared',
    row.is_reimbursable ? 1 : 0,
    row.related_id == null ? null : Number(row.related_id),
    row.group_id ?? null,
    row.source || 'manual',
    row.ai_json ?? null,
    row.subscription_id == null ? null : Number(row.subscription_id),
    now, now
  );
  return Number(info.lastInsertRowid);
}

/**
 * 校验 + 写入一笔交易（不重算余额与借贷台账）：单笔与批量写入共用这一份逻辑
 * @param {object} d 表单数据
 * @returns {number} 新流水 id
 */
function insertTransaction(ledgerId, userId, d) {
  // 类型缺失才默认支出（网页表单与开放 API 都会显式传）；传了但不认识的类型必须报错：
  // 原来一律回落成支出，typo 的类型会静默记成支出，而 insertTxnRow 的类型闸门根本看不到它
  const type = d.type === undefined || d.type === null || d.type === '' ? 'expense' : d.type;
  if (!Object.hasOwn(TXN_TYPE_MAP, type)) throw invalid(`未知的交易类型「${String(d.type)}」`, 'type');
  const amount = parseAmount(type, d.amount_cents);
  if (!amount) throw fieldError(type === 'adjust' ? '调整金额不能为 0' : '金额必须大于 0', 'amount');
  const currency = assertCurrencyRate(d.currency || baseCurrency(), d.rate);
  // 本位币不折算：表单里残留的汇率（先选 USD 填了 7.15 又改回 CNY）会把金额放大 7.15 倍且不报错，
  // 所以本位币一律按 1 落库，外币才用传入的汇率
  const rate = currency === baseCurrency() ? 1 : parseRate(d.rate);
  const accountId = pickAccount(ledgerId, d.account_id);
  // 只有转账 / 投资交易才有「转入账户」：单边类型带上它（表单里那个下拉只是被隐藏，值照样提交）
  // 会让流水挂一个不参与余额的账户 —— 按账户筛选会命中它、导出的「转入账户」列也会填上，
  // 之后改成转账还会凭空多出一边。成对类型之外一律落 null。
  const toAccountId = NEED_PAIR.includes(type) ? pickAccount(ledgerId, d.to_account_id) : null;
  assertAccounts(type, accountId, toAccountId);
  const categoryId = pickCategory(ledgerId, d.category_id);
  assertCategoryKind(type, categoryId);
  const txnDate = resolveTxnDate(d.txn_date, todayStr());
  const merchant = normalizeMerchant(type, d.merchant);
  assertRepayHasPrincipal(ledgerId, type, merchant, d.related_id);
  // 分摊必须在任何写入之前校验：插入后再抛错会留下半成品流水
  assertSplits(amount, d.splits);

  const id = insertTxnRow(ledgerId, userId, {
    type, amount_cents: amount, currency, rate,
    account_id: accountId, to_account_id: toAccountId, category_id: categoryId,
    txn_date: txnDate,
    note: d.note ? String(d.note).slice(0, 300) : null,
    merchant,
    status: d.status === 'pending' ? 'pending' : 'cleared',
    is_reimbursable: reimbursableOf(type, d.is_reimbursable),
    related_id: d.related_id,
    // 不传 group_id：分账组号只由 saveSplits 生成，不接受客户端传值（见 saveSplits 的说明）
    source: d.source || 'manual',
    ai_json: d.ai_json || null,
  });
  applyTags(id, ledgerId, d.tags);
  if (d.splits && d.splits.length) saveSplits(ledgerId, id, null, d.splits);
  return id;
}

/**
 * 写入一笔交易并重算余额与借贷台账
 * @param {object} d 表单数据
 */
function createTransaction(ledgerId, userId, d) {
  // 插入、余额重算、借贷台账同步必须同生共死：原来三步各自提交，中途抛错会留下
  // 「流水在、余额或借贷台账停在旧值」，调用方看到的却是失败。批量路径（createTransactions）一直是这么包的
  return tx(() => {
    const id = insertTransaction(ledgerId, userId, d);
    recalcBalances(ledgerId);
    syncDebts(ledgerId);
    return id;
  });
}

/**
 * 批量写入：逐笔做与 createTransaction 完全相同的校验与写入，单笔失败只跳过该笔；
 * 全部写完后只重算一次余额与台账（300 笔逐笔整账重算会阻塞十几秒）
 * @param {Array<object>} list 每项与 createTransaction 的 d 同形
 * @returns {{ids: number[], errors: Array<{index: number, message: string}>}}
 */
function createTransactions(ledgerId, userId, list) {
  const ids = [];
  const errors = [];
  // 整批放进一个事务：插入与余额 / 台账重算要么都成、要么都不成。
  // 原来逐笔各自提交，重算抛错时流水已经落库，而调用方（幂等键还没记）按「可重试」再来一遍就是整批翻倍
  return tx(() => {
    (list || []).forEach((d, index) => {
      try {
        // 逐笔套一层事务（内层是 SAVEPOINT）：insertTransaction 在 INSERT 之后还要写标签与分摊，
        // 中途抛错时这一笔必须整体回滚 —— 否则行已落库却被记进 errors，调用方按「失败」重试就是重复入账
        ids.push(tx(() => insertTransaction(ledgerId, userId, d)));
      } catch (e) {
        // 致命 SQLite 错误（磁盘满 / 损坏 / IO）会让 SQLite 自动回滚整个事务，之后同一个 tx() 里的语句
        // 退化成自动提交 —— 表现是「这批失败」，库里却留下半份流水。必须整批上抛（导入路径同一口径）。
        if (isFatalSqliteError(e)) throw e;
        errors.push({ index, message: e.message });
      }
    });
    recalcBalances(ledgerId);
    syncDebts(ledgerId);
    return { ids, errors };
  });
}

/**
 * 一笔记录（含标签与分摊）的内容签名。编辑页带着它提交，保存时与库里的当前值比对：
 * 不一致说明打开页面之后别处改过（两个标签页同时编辑同一笔），后写不该悄悄覆盖先写。
 * 用内容签名而不是 updated_at：updated_at 只到秒，同一秒内的两次保存分不出来。
 * @returns {string} 16 位十六进制；记录不存在返回空串
 */
function contentSignature(id, ledgerId) {
  const t = get('SELECT * FROM transactions WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!t) return '';
  const tags = all(
    'SELECT tg.name AS name FROM transaction_tags tt JOIN tags tg ON tg.id = tt.tag_id WHERE tt.transaction_id = ? ORDER BY tg.name',
    id
  ).map((r) => r.name);
  const splits = all('SELECT member_name, share_cents FROM splits WHERE transaction_id = ? ORDER BY id', id)
    .map((r) => `${r.member_name}:${r.share_cents}`);
  const row = [
    t.type, t.amount_cents, t.currency, t.rate, t.account_id, t.to_account_id, t.category_id,
    t.txn_date, t.note, t.merchant, t.status, t.is_reimbursable, t.deleted_at, t.reimbursed_at,
  ].map((v) => String(v ?? '')).join('\u0001');
  return crypto.createHash('sha256').update([row, tags.join(','), splits.join(',')].join('\u0002')).digest('hex').slice(0, 16);
}

function updateTransaction(id, ledgerId, d) {
  const old = get('SELECT * FROM transactions WHERE id = ? AND ledger_id = ? AND deleted_at IS NULL', id, ledgerId);
  if (!old) throw notFound('记录不存在');
  // 乐观锁：编辑页带着「打开页面时的内容签名」回来，对不上说明别处改过（两个标签页同时编辑同一笔）。
  // 不校验的话后写覆盖先写，先写的那次修改悄悄丢了，界面上没有任何提示。
  // 开放 API / MCP 不传这个字段，行为不变。
  if (d.expect_sig && d.expect_sig !== contentSignature(id, ledgerId)) {
    throw invalid('这笔记录已被别处修改，本次修改没有保存；请刷新页面后重新编辑');
  }
  // 同 insertTransaction：传了不认识的类型必须报错（原来回落成旧类型，改类型时 typo 会静默不生效）
  const type = d.type === undefined || d.type === null || d.type === '' ? old.type : d.type;
  if (!Object.hasOwn(TXN_TYPE_MAP, type)) throw invalid(`未知的交易类型「${String(d.type)}」`, 'type');
  const amount = parseAmount(type, d.amount_cents);
  if (!amount) throw fieldError(type === 'adjust' ? '调整金额不能为 0' : '金额必须大于 0', 'amount');
  const currency = assertCurrencyRate(d.currency || old.currency, d.rate);
  // 同 insertTransaction：本位币不折算，残留汇率一律按 1
  const rate = currency === baseCurrency() ? 1 : parseRate(d.rate);
  const base = baseAmount(amount, rate);
  // 编辑允许保留这笔原本就在用的已停用账户 / 已归档分类：存量流水不该因此改不动；换成别的停用项一律拒绝
  const sameAsOld = (v, oldV) => v != null && oldV != null && Number(v) === Number(oldV);
  const accountId = pickAccount(ledgerId, d.account_id, { allowArchived: sameAsOld(d.account_id, old.account_id) });
  // 同 insertTransaction：单边类型一律丢掉 to_account_id（把转账改成支出时尤其重要，
  // 否则旧的转入账户会留在支出行上）
  const toAccountId = NEED_PAIR.includes(type)
    ? pickAccount(ledgerId, d.to_account_id, { allowArchived: sameAsOld(d.to_account_id, old.to_account_id) })
    : null;
  assertAccounts(type, accountId, toAccountId);
  const categoryId = pickCategory(ledgerId, d.category_id, { allowArchived: sameAsOld(d.category_id, old.category_id) });
  assertCategoryKind(type, categoryId);
  const txnDate = resolveTxnDate(d.txn_date, old.txn_date);
  const merchant = normalizeMerchant(type, d.merchant);
  // 改类型 / 改对手方会把一笔变成「孤儿还款」，同样要拦；只改备注、金额等不改变「是不是孤儿」的事实 ——
  // 存量孤儿（本金被删掉之后留下的）不该因此改不动
  if (type !== old.type || merchant !== (old.merchant || null)) {
    assertRepayHasPrincipal(ledgerId, type, merchant, old.related_id);
  }
  // 手工台账的核销流水（related_id 指向 debts）不能改类型：repay_receive ↔ repay_pay 翻转时台账余额不动，
  // 而钱的方向反了（净差两倍金额），自动台账与净资产都察觉不到。
  if (old.related_id && type !== old.type) {
    throw invalid('这笔是手工台账的核销流水，不能改类型；要改请先删除它，再按需要的方向重新核销');
  }
  assertSplits(amount, d.splits);
  // 报销入账是报销流程生成的收入：改掉它的类型，删除 / 恢复时的报销回退（只认 type='reimburse'）就再也找不到它，
  // 它报销过的支出会永远停在「已报销」且引用悬空。反向同理：手工把普通记录改成报销入账不会关联任何支出。
  if ((old.type === 'reimburse') !== (type === 'reimburse')) {
    throw invalid(old.type === 'reimburse'
      ? '报销入账是报销流程生成的，不能改成其它类型；要撤销请删除这笔，删除后它报销过的支出会回到待报销'
      : '不能手工把记录改成「报销入账」：请到账单明细勾选要报销的支出，用「报销入账」生成');
  }
  const isReimbursable = reimbursableOf(type, d.is_reimbursable);
  // 已报销的支出取消「可以报销」会让它从待报销 / 已报销两个筛选里同时消失，报销状态静默隐形
  if (old.reimbursed_at && !isReimbursable) {
    throw invalid('这笔已经报销入账，不能取消「可以报销」；要撤销请先删除对应的报销入账记录');
  }
  // 从第一次写入起全部同生共死：改流水、换标签、改分摊、回滚手工台账、余额与借贷台账重算。
  // 原来这些各自提交，中途抛错会留下「流水改了、余额或台账停在旧值」
  return tx(() => {
    run(
      `UPDATE transactions SET type=?, amount_cents=?, currency=?, rate=?, amount_base_cents=?, account_id=?,
         to_account_id=?, category_id=?, txn_date=?, note=?, merchant=?, status=?, is_reimbursable=?,
         updated_at=? WHERE id=?`,
      type, amount, currency, rate, base,
      accountId, toAccountId,
      categoryId,
      txnDate,
      d.note ? String(d.note).slice(0, 300) : null,
      merchant,
      d.status === 'pending' ? 'pending' : 'cleared',
      isReimbursable,
      nowStr(), id
    );
    applyTags(id, ledgerId, d.tags, true);
    if (d.splits && d.splits.length) saveSplits(ledgerId, id, old.group_id, d.splits);
    // 表单把分摊人全删了（splits 为空数组）：旧分摊要真的清掉，否则下次打开编辑页又出现
    else if (Array.isArray(d.splits) && old.group_id) {
      run('DELETE FROM splits WHERE group_id = ? AND ledger_id = ? AND transaction_id = ?', old.group_id, ledgerId, id);
      run('UPDATE transactions SET group_id = NULL WHERE id = ? AND ledger_id = ?', id, ledgerId);
    }
    // 核销手工台账的还款流水被改：金额变了按差额回滚台账余额，类型不再是还款就整笔回滚
    // 核销手工台账的还款流水被改（金额 / 类型）：台账余额按流水重算（见 recomputeManualDebt）
    if ((old.type === 'repay_receive' || old.type === 'repay_pay') && old.related_id) {
      recomputeManualDebt(ledgerId, old.related_id);
    }
    // 储蓄目标的存款流水被改：按差额回退 / 补回进度（类型不再是支出 / 收入就整笔回退）
    if (old.goal_id) {
      const before = goalDeltaOf(old);
      const after = goalDeltaOf({ type, amount_base_cents: base });
      if (before !== after) adjustGoalProgress(old.goal_id, after - before);
    }
    recalcBalances(ledgerId);
    syncDebts(ledgerId);
    return id;
  });
}

/**
 * 储蓄目标的进度与它「生成流水」的那笔存款是双向绑定的：流水被删 / 改 / 恢复时进度要跟着回退或补回，
 * 否则目标显示已存 1000、账户里的钱却已经不在了（原来只有单向：存入时加进度）。
 * @param {object} t 流水行（需要 type / amount_base_cents）
 * @returns {number} 这笔流水对目标进度的贡献（分）：存入（支出型）为正，取出（收入型）为负，其它类型为 0
 */
function goalDeltaOf(t) {
  if (!t) return 0;
  const amount = Number(t.amount_base_cents) || 0;
  if (t.type === 'expense') return amount;
  if (t.type === 'income') return -amount;
  return 0;
}

/**
 * 按差额调整目标进度；目标已删就什么都不做（流水留着）。
 * @param {number|null} goalId
 * @param {number} delta 进度的增减（分）
 */
function adjustGoalProgress(goalId, delta) {
  if (!goalId || !delta) return;
  const g = get('SELECT id, saved_cents, target_cents FROM goals WHERE id = ?', Number(goalId));
  if (!g) return;
  const saved = Math.max(0, Number(g.saved_cents) + Number(delta));
  run('UPDATE goals SET saved_cents = ?, status = ? WHERE id = ?', saved, saved >= Number(g.target_cents) ? 'done' : 'active', g.id);
}

/**
 * 手工借贷台账的余额不是由流水推导的（核销时直接改 balance_cents），所以那笔核销流水
 * 被删 / 改 / 恢复时必须把台账余额同步回去，否则台账显示已核销、账户里的钱却已经回来了。
 * @param {object} t 流水行（需要 type / related_id / amount_base_cents）
 * @param {number} delta 台账余额的增减（分）：删掉还款 = 加回去，恢复 = 再减掉，改金额 = 按差额
 */
/**
 * 手工借贷台账的余额按「本金 − 这条台账下未删除的收 / 还款流水合计」重算（不再用增量 + 夹取）。
 * 增量 + 夹到 [0, 本金] 的写法一旦夹过就丢了信息：把核销流水的金额改到超余额（余额被夹到 0）之后再改回来，
 * 增量全错（本金 1000、核销 600、把 600 改成 1200 再改回 900，台账会显示还欠 300，实际应为 100）。
 * 按流水重算对任意顺序的编辑 / 删除 / 恢复都幂等。
 */
function recomputeManualDebt(ledgerId, debtId) {
  const d = get('SELECT id, principal_cents FROM debts WHERE id = ? AND ledger_id = ?', debtId, ledgerId);
  if (!d) return;
  const paid = Number(get(
    `SELECT COALESCE(SUM(amount_base_cents), 0) AS s FROM transactions
     WHERE ledger_id = ? AND related_id = ? AND type IN ('repay_receive', 'repay_pay') AND deleted_at IS NULL`,
    ledgerId, debtId
  )?.s || 0);
  const next = Math.max(0, Math.min(Number(d.principal_cents), Number(d.principal_cents) - paid));
  run('UPDATE debts SET balance_cents = ?, status = ? WHERE id = ? AND ledger_id = ?', next, next <= 0 ? 'closed' : 'open', d.id, ledgerId);
}

/** 只打软删标记、不重算余额；返回这次是否真的删了一笔（已删过或不存在返回 false） */
function markDeleted(id, ledgerId) {
  const t = get('SELECT id, type, merchant, txn_date, deleted_at, related_id, goal_id, amount_base_cents FROM transactions WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!t || t.deleted_at) return false;
  // 借出 / 借入被删：同对手方的收 / 还款会变成孤儿 —— 借贷台账按剩余流水重建（syncDebts），本金一没整条台账就消失，
  // 那些收 / 还款既不进台账也不进净资产；之后想从回收站恢复它们还会因找不到本金被拒（永远恢复不了）。
  // 与「有核销流水的台账不能删」同一类守卫：先处理收 / 还款，再删本金。
  // （只拦自动台账的收 / 还款：related_id 非空的是手工台账的核销流水，那条台账还在，不会变孤儿。）
  if (t.type === 'lend' || t.type === 'borrow') {
    const repayType = t.type === 'lend' ? 'repay_receive' : 'repay_pay';
    const cp = String(t.merchant || '').trim();
    const repays = Number(get(
      `SELECT COUNT(*) AS c FROM transactions
        WHERE ledger_id = ? AND deleted_at IS NULL AND type = ? AND related_id IS NULL
          AND TRIM(COALESCE(merchant, '')) = ?`,
      ledgerId, repayType, cp
    )?.c || 0);
    if (repays > 0) {
      throw invalid(`这笔「${t.type === 'lend' ? '借出' : '借入'}」（${cp || '未填对方'}，${t.txn_date}）下面还有 ${repays} 笔`
        + `${t.type === 'lend' ? '收回' : '偿还'}：删掉后借贷台账整条会消失，这些流水既不进台账也不进净资产，之后也无法从回收站恢复。`
        + '请先处理它们（改类型或删除）再删这笔');
    }
  }
  run('UPDATE transactions SET deleted_at = ?, updated_at = ? WHERE id = ?', nowStr(), nowStr(), id);
  // 报销入账被删：它报销过的支出回到待报销（related_id 保留，恢复时按它重新标记）
  // 相关支出的报销状态变了也要动 updated_at：变更轮询按 updated_at 找改动，漏了智能体就看不到「这笔又回到待报销」
  if (t.type === 'reimburse') {
    // 只认支出类：related_id 还可能是指向 debts 的手工核销（id 与流水 id 各占一套号），撞车时不能误清。
    // restoreTransactions 与 purgeRows 都带这道过滤，这里原来漏了 —— 会把一条无关流水的 reimbursed_at
    // 清掉并刷新 updated_at，变更轮询因此多报一条「已修改」
    const expensePh = EXPENSE_TYPES.map(() => '?').join(',');
    run(
      `UPDATE transactions SET reimbursed_at = NULL, updated_at = ? WHERE ledger_id = ? AND related_id = ?`
      + ` AND deleted_at IS NULL AND type IN (${expensePh})`,
      nowStr(), ledgerId, id, ...EXPENSE_TYPES
    );
    // 躺在回收站里的支出也要清（原来只清未删除的）：否则「支出已报销 → 软删支出 → 软删报销入账 → 只恢复支出」
    // 这条路径下来，支出回到未删除状态却还标着「已报销」，而报销入账还在回收站里 —— 收入不在账上，结余少算。
    // 回收站里的行不刷 updated_at：变更轮询不该把用户已删的账当成「刚改过」推给智能体。
    run(
      `UPDATE transactions SET reimbursed_at = NULL WHERE ledger_id = ? AND related_id = ?`
      + ` AND deleted_at IS NOT NULL AND type IN (${expensePh})`,
      ledgerId, id, ...EXPENSE_TYPES
    );
  }
  // 核销手工台账的还款流水被删：台账余额按剩下的流水重算
  if (t.related_id && (t.type === 'repay_receive' || t.type === 'repay_pay')) recomputeManualDebt(ledgerId, t.related_id);
  // 储蓄目标的存款流水被删：进度回退（否则目标还显示已存，账户里的钱却已经不在了）
  adjustGoalProgress(t.goal_id, -goalDeltaOf(t));
  return true;
}

function softDelete(id, ledgerId) {
  // 打标记、余额重算、借贷台账同步同生共死：与 createTransaction / updateTransaction 同一口径。
  // 批量路径 bulkDelete 自己包了 tx（先全部打标记、最后只重算一次），单笔这里也得包，否则中途抛错会留下
  // 「流水已删、余额或台账停在旧值」
  return tx(() => {
    if (!markDeleted(id, ledgerId)) return false;
    // 分摊明细随交易留着：这里硬删的话，「恢复」后 AA 分摊就永久丢了（列表与报表都不读已删交易的分摊）
    recalcBalances(ledgerId);
    syncDebts(ledgerId);
    return true;
  });
}

function bulkDelete(ids, ledgerId) {
  let n = 0;
  tx(() => {
    // 逐笔走 softDelete 会让 N 笔删除变成 N 次整本账重算 + N 次台账重建：先全部打标记，最后只重算一次
    for (const id of ids) if (markDeleted(Number(id), ledgerId)) n++;
    if (n) {
      recalcBalances(ledgerId);
      syncDebts(ledgerId);
    }
  });
  return n;
}

/**
 * 恢复软删的流水（只动本账本、只动确实处于已删除状态的）。
 * 被恢复的报销入账要把它报销过的支出重新标为已报销，否则原支出永远停在待报销
 * @param {Array<number>} ids
 * @returns {{n:number, dangling:number, archived:number, skipped:Array<{id:number, merchant:string|null, message:string}>}} 实际恢复的条数；
 *   dangling = 其中账户或分类已被删掉的条数；archived = 其中账户或分类已停用（不进总览与净资产）的条数；
 *   skipped = 没能恢复、仍留在回收站里的收 / 还款（本金不在本批里）—— 逐笔带原因，其余的照常恢复
 */
function restoreTransactions(ids, ledgerId) {
  let n = 0;
  let dangling = 0;
  let archived = 0;
  tx(() => {
    const restoredReimburses = [];
    const restoredRepays = [];
    for (const raw of ids || []) {
      const id = Number(raw);
      const t = get('SELECT id, type, merchant, related_id, goal_id, amount_base_cents, account_id, to_account_id, category_id FROM transactions WHERE id = ? AND ledger_id = ? AND deleted_at IS NOT NULL', id, ledgerId);
      if (!t) continue;
      // 恢复也要动 updated_at：否则变更轮询看不到「已删除 → 又回来了」
      run('UPDATE transactions SET deleted_at = NULL, updated_at = ? WHERE id = ? AND ledger_id = ?', nowStr(), id, ledgerId);
      // 报销入账的重标放到本批全部恢复之后再做（见循环后）：重标 SQL 只认未删除的支出，
      // 同批里「先恢复报销入账、后恢复它报销的那笔支出」时，在循环里重标会被跳过
      if (t.type === 'reimburse') restoredReimburses.push(id);
      // 恢复的是核销手工台账的还款流水：台账余额按流水重算
      if (t.related_id && (t.type === 'repay_receive' || t.type === 'repay_pay')) recomputeManualDebt(ledgerId, t.related_id);
      // 恢复出来的收 / 还款要过本金校验（与写入路径同一道闸门）：只恢复还款、不恢复本金的话，
      // 钱进了账户而借贷台账与净资产里查不到任何记录 —— 正是 assertRepayHasPrincipal 要防的「钱动了、账不减」。
      if ((t.type === 'repay_receive' || t.type === 'repay_pay') && !t.related_id) restoredRepays.push(t);
      // 恢复的是储蓄目标的存款流水：进度补回去（删的时候回退过）
      adjustGoalProgress(t.goal_id, goalDeltaOf(t));
      // 账户 / 分类在它躺在回收站期间被删了（删除守卫现在只统计未删除的流水，所以这是可能的）：
      // 恢复后是空引用 —— 列表显示「未指定账户」、余额不计入，但不崩、用户也能改回去。
      // 不阻断恢复（阻断就永远恢复不了了），如实数出来交给调用方提示。
      // 已停用的账户 / 分类另外计数：钱进了收支与报表，账户却不在总览与净资产里
      //（记一笔会被闸门拦住、恢复却是放行的），不说一声用户无从发现。
      const accA = t.account_id ? get('SELECT is_archived FROM accounts WHERE id = ?', t.account_id) : null;
      const accB = t.to_account_id ? get('SELECT is_archived FROM accounts WHERE id = ?', t.to_account_id) : null;
      const cat = t.category_id ? get('SELECT is_archived FROM categories WHERE id = ?', t.category_id) : null;
      if ((t.account_id && !accA) || (t.to_account_id && !accB) || (t.category_id && !cat)) dangling++;
      else if (Number(accA?.is_archived) || Number(accB?.is_archived) || Number(cat?.is_archived)) archived++;
      n++;
    }
    // 收 / 还款的本金校验放在全部恢复之后：同批里「先恢复还款、后恢复本金」也要能过。
    // （整批一个事务：一笔校验失败就全部回滚 —— 网页端在调用前先用 partitionRestorable 把恢复不了的挑出去，
    //   剩下的一笔都过不了才会走到这里抛错。）
    for (const t of restoredRepays) {
      try {
        assertRepayHasPrincipal(ledgerId, t.type, t.merchant, t.related_id);
      } catch (e) {
        // 写入路径的文案说的是「记进去 / 同一批提交」，在回收站里对不上语境：这里点名要一起恢复哪一笔
        throw invalid(`恢复失败：${e.message}（请把对应的借出 / 借入那笔一起勾上恢复）`);
      }
    }
    // 重标已报销：此时本批要恢复的支出都已回到未删除状态，结果与传入顺序无关。
    // 不再要求 deleted_at IS NULL：报销入账被单独恢复、它报销的那笔支出还在回收站时也要标上 ——
    // 否则那笔支出单独恢复后停在「待报销」，而报销收入已经在账上，用户可以再报销一次，同一笔翻倍入账。
    for (const id of restoredReimburses) {
      run(
        `UPDATE transactions SET reimbursed_at = ?, updated_at = ? WHERE ledger_id = ? AND related_id = ?
           AND reimbursed_at IS NULL AND type IN (${EXPENSE_TYPES.map(() => '?').join(',')})`,
        nowStr(), nowStr(), ledgerId, id, ...EXPENSE_TYPES
      );
    }
    // 必须重算：软删时余额与借贷台账已按「已删除」重算过，只把 deleted_at 清空会让余额与流水对不上
    recalcBalances(ledgerId);
    syncDebts(ledgerId);
  });
  return { n, dangling, archived };
}

/**
 * 回收站批量恢复**前**挑出「本批里找不到本金」的收 / 还款：restoreTransactions 是整批一个事务，
 * 一笔校验失败就全部回滚 —— 用户勾了 5 笔、提示只点名其中 1 笔，回列表一看 5 笔全还在回收站。
 * 这里按笔判定：能恢复的照常恢复，恢复不了的留在回收站并逐笔给出原因。
 * 同批里带着本金一起恢复的算「能恢复」（此时本金还没回到未删除状态，直接跑校验会误判）。
 * @param {Array<number|string>} ids
 * @returns {{restorable: number[], skipped: Array<{id:number, merchant:string|null, message:string}>}}
 */
function partitionRestorable(ids, ledgerId) {
  const list = (ids || []).map(Number);
  const principals = new Set();
  for (const id of list) {
    const t = get('SELECT type, merchant FROM transactions WHERE id = ? AND ledger_id = ? AND deleted_at IS NOT NULL', id, ledgerId);
    if (t && (t.type === 'lend' || t.type === 'borrow')) principals.add(`${t.type}|${String(t.merchant || '').trim()}`);
  }
  const restorable = [];
  const skipped = [];
  for (const id of list) {
    const t = get('SELECT id, type, merchant, related_id FROM transactions WHERE id = ? AND ledger_id = ? AND deleted_at IS NOT NULL', id, ledgerId);
    // 不存在 / 不在回收站 / 不是自动台账的收还款：原样交给内核（保持原行为）
    if (!t || !((t.type === 'repay_receive' || t.type === 'repay_pay') && !t.related_id)) { restorable.push(id); continue; }
    const need = t.type === 'repay_receive' ? 'lend' : 'borrow';
    if (principals.has(`${need}|${String(t.merchant || '').trim()}`)) { restorable.push(id); continue; }
    try {
      assertRepayHasPrincipal(ledgerId, t.type, t.merchant, t.related_id);
      restorable.push(id);
    } catch (e) {
      skipped.push({
        id, merchant: t.merchant || null,
        message: `恢复失败：${e.message}（请把对应的借出 / 借入那笔一起勾上恢复）`,
      });
    }
  }
  return { restorable, skipped };
}

/**
 * 硬删时分批处理的数量：清空回收站一次能传进来几千个 id，一条 SQL 里塞几千个 IN (?,?,…) 占位符
 * 会让 SQL 文本暴涨，而 db.js 的预编译缓存是按 SQL 文本做键的（上限 500 条），大文本会把缓存挤掉
 */
const PURGE_CHUNK = 200;

/** 把数组切成每段 size 个的小段 */
function chunkOf(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * 硬删一批**已确认属于本账本回收站**的流水行：断引用 → 摘附件 → 删标签与分摊 → 最后删流水行。
 * 附件的磁盘文件**不在这里删**（见 purgeTransactions：事务提交后才删，否则回滚会留下「行还在、文件没了」）。
 * @param {Array<{id:number, type:string}>} rows 已查出来的待删行
 * @returns {string[]} 一并摘掉的账单截图相对路径
 */
function purgeRows(ledgerId, rows) {
  const rowIds = rows.map((r) => Number(r.id));
  const rowPh = rowIds.map(() => '?').join(',');
  // 报销入账被彻底删掉：它报销过的支出回到待报销并断掉 related_id。
  // 只认支出类：related_id 还可能是指向 debts 的手工核销（id 与流水 id 各占一套号），撞车时不能误清
  for (const r of rows) {
    if (r.type !== 'reimburse') continue;
    run(
      `UPDATE transactions SET reimbursed_at = NULL, related_id = NULL, updated_at = ?
         WHERE ledger_id = ? AND related_id = ? AND type IN (${EXPENSE_TYPES.map(() => '?').join(',')})`,
      nowStr(), ledgerId, r.id, ...EXPENSE_TYPES
    );
  }
  // 附件：事务内只删行并收集路径（按账本过滤，不跨账本），文件提交后再删
  const files = attach.detachByTxnIds(ledgerId, rowIds);
  run(`DELETE FROM transaction_tags WHERE transaction_id IN (${rowPh})`, ...rowIds);
  // 分摊明细按 transaction_id 删：saveSplits 保证一组明细只属于一笔流水，
  // 按 group_id 删反而可能把同组里别的流水的明细一起删掉
  run(`DELETE FROM splits WHERE transaction_id IN (${rowPh})`, ...rowIds);
  run(`DELETE FROM transactions WHERE ledger_id = ? AND deleted_at IS NOT NULL AND id IN (${rowPh})`, ledgerId, ...rowIds);
  return files;
}

/**
 * 彻底删除（硬删）一批**已经在回收站里**的流水，连同挂在它身上的标签、分摊明细、附件（库里的行与磁盘上的文件）。
 *
 * 只动本账本、且确实处于已软删状态的行，其余（别的账本、还没进回收站、已不存在）一律跳过，
 * 所以重复 purge 同一批 id 是幂等的，不会报错也不会误删活着的流水。
 *
 * 为什么硬删时**不**再回退一次报销状态与手工台账余额：软删（markDeleted）时这两件事已经做完了
 * （报销入账被删 → 它报销过的支出回到待报销；核销手工台账的还款被删 → 台账余额加回去），
 * 这里再回退一次就是双倍回退——同一笔还款回退两次，手工台账余额会被顶回本金，账面与实际核销对不上。
 * 硬删阶段要补的只有「断引用」：被删的报销入账如果还被支出用 related_id 指着，那些支出要回到待报销
 * 并清掉 related_id（软删只清了未删除的那些，躺在回收站里的支出还指着它），否则留下指向不存在行的悬空引用。
 *
 * @param {Array<number>} ids 要彻底删除的流水 id（去重、非法值丢弃）
 * @param {number} ledgerId 只处理这个账本
 * @returns {{n:number, attachments:number, skipped:number}} n = 真正删掉的流水数；attachments = 一并删掉的账单截图数；skipped = 不在回收站 / 不属于本账本 / 已不存在的 id 数
 */
function purgeTransactions(ids, ledgerId) {
  const wanted = [...new Set((ids || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  let n = 0;
  const files = [];
  // 整批同生共死：删流水、删从属数据、断引用、重算余额与台账要么都成、要么都不成
  tx(() => {
    for (const chunk of chunkOf(wanted, PURGE_CHUNK)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = all(
        `SELECT id, type FROM transactions WHERE ledger_id = ? AND deleted_at IS NOT NULL AND id IN (${ph})`,
        ledgerId, ...chunk
      );
      if (!rows.length) continue;
      files.push(...purgeRows(ledgerId, rows));
      n += rows.length;
    }
    if (n) {
      // 余额与自动借贷台账都是按流水推出来的：硬删之后必须重算，保证与剩下的流水一致
      recalcBalances(ledgerId);
      syncDebts(ledgerId);
    }
  });
  // 事务已提交才删磁盘文件：反过来（先删文件）的话，回滚会留下「行还在、文件没了」
  for (const rel of files) attach.unlinkRel(rel);
  return { n, attachments: files.length, skipped: wanted.length - n };
}

/** 报销：把若干笔尚未报销过的支出标记为已报销，并生成一笔报销入账（已报销过的不再重复入账） */
function markReimbursed(ids, ledgerId, userId, accountId) {
  const rows = all(
    `SELECT * FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL AND reimbursed_at IS NULL
       AND type IN (${EXPENSE_TYPES.map(() => '?').join(',')}) AND id IN (${ids.map(() => '?').join(',')})`,
    ledgerId, ...EXPENSE_TYPES, ...ids
  );
  const total = rows.reduce((a, b) => a + Number(b.amount_base_cents), 0);
  if (!rows.length || !total) throw new Error('没有可报销的记录（只能报销尚未报销过的支出）');
  return tx(() => {
    const txnId = createTransaction(ledgerId, userId, {
      type: 'reimburse',
      amount_cents: total,
      account_id: accountId,
      category_id: null,
      txn_date: todayStr(),
      note: `报销 ${rows.length} 笔，合计 ${(total / 100).toFixed(2)}`,
      source: 'manual',
    });
    for (const r of rows) {
      // 顺带置 is_reimbursable = 1：批量条在任意列表视图都有「报销入账」，勾几笔普通支出就能报销。
      // 不置的话这些行报销过了却不显示「已报销」、也不进「已报销」筛选，账上多了一笔报销收入而界面零痕迹。
      run('UPDATE transactions SET reimbursed_at = ?, related_id = ?, is_reimbursable = 1, updated_at = ? WHERE id = ?', nowStr(), txnId, nowStr(), r.id);
    }
    return { txnId, total, count: rows.length };
  });
}

/* ---------------------------------- 标签 ---------------------------------- */

function applyTags(txnId, ledgerId, tagsInput, replace = false) {
  // 流水必须属于当前账本：否则「批量打标签」能把标签挂到别的账本的流水上
  // 回收站里的行也不行：批量分支勾选后另一标签页把那一笔删掉再提交，标签会挂到已删的行上并刷新 updated_at，
  // 开放 API 的 /changes 会把这笔用户已删的账当「刚改过」推给智能体（其余批量分支都带 deleted_at IS NULL）
  if (!get('SELECT 1 AS ok FROM transactions WHERE id = ? AND ledger_id = ? AND deleted_at IS NULL', txnId, ledgerId)) return false;
  // 名字长度与「标签管理」页同口径（20 字）；append（新建 / 批量加标签）一次最多 8 个。
  // replace（编辑页整表替换）不能按 8 截断：库里有 9 个以上标签时，编辑往返会把第 9 个及以后的静默丢掉。
  const names = String(tagsInput || '')
    .split(/[,，\s]+/)
    .map((s) => s.trim().slice(0, 20))
    .filter(Boolean)
    .slice(0, replace ? 50 : 8);
  let changed = false;
  if (replace) changed = run('DELETE FROM transaction_tags WHERE transaction_id = ?', txnId).changes > 0;
  for (const name of names) {
    let tag = get('SELECT * FROM tags WHERE ledger_id = ? AND name = ?', ledgerId, name);
    if (!tag) {
      const info = run('INSERT INTO tags (ledger_id, name, color) VALUES (?,?,?)', ledgerId, name, colorFor(name));
      tag = { id: info.lastInsertRowid };
    }
    // INSERT OR IGNORE 已经忽略重复主键，不需要再包一层 try/catch：
    // 原来那个 catch 把真实的数据库错误（锁超时、磁盘满）吞掉，调用方还提示「已为 N 笔添加标签」
    if (run('INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) VALUES (?,?)', txnId, tag.id).changes > 0) changed = true;
  }
  // 标签真的变了才动 updated_at：变更轮询按 updated_at 找改动，漏了智能体就看不到「这笔刚被打上标签」
  if (changed) run('UPDATE transactions SET updated_at = ? WHERE id = ? AND ledger_id = ?', nowStr(), txnId, ledgerId);
  return changed;
}

/* ---------------------------------- 分账 ---------------------------------- */

function saveSplits(ledgerId, txnId, groupId, splits) {
  // 它被导出、可能被直接调用：这里再校验一次，避免负数或超额分摊绕过写入路径
  const txn = get('SELECT amount_cents FROM transactions WHERE id = ? AND ledger_id = ?', txnId, ledgerId);
  if (!txn) throw notFound('记录不存在');
  assertSplits(Number(txn.amount_cents), splits);
  // 只沿用「本账本 + 本交易」已有的分账组：否则下面的 DELETE 会把别的账本里同名的组删掉
  const own = groupId
    ? get('SELECT 1 AS ok FROM splits WHERE group_id = ? AND ledger_id = ? AND transaction_id = ? LIMIT 1', groupId, ledgerId, txnId)
    : null;
  const gid = own ? groupId : `sp_${Date.now()}_${uid(4)}`;
  run('DELETE FROM splits WHERE group_id = ?', gid);
  for (const s of splits) {
    run(
      `INSERT INTO splits (group_id, transaction_id, ledger_id, user_id, member_name, share_cents, created_at)
       VALUES (?,?,?,?,?,?,?)`,
      gid, txnId, ledgerId, s.user_id || null, String(s.member_name || '成员').slice(0, 30), Number(s.share_cents), nowStr()
    );
  }
  // 分账明细变了要动 updated_at：变更轮询按它找改动，漏了智能体就看不到「这笔刚被重新分摊」
  run('UPDATE transactions SET group_id = ?, updated_at = ? WHERE id = ?', gid, nowStr(), txnId);
  return gid;
}

function splitsOf(txnId) {
  return all('SELECT * FROM splits WHERE transaction_id = ? ORDER BY id', txnId);
}

/* ------------------------------- 借贷台账同步 ------------------------------ */

/**
 * 根据借贷类交易自动维护 debts 台账：
 * 借出 → 生成应收；借入 → 生成应付。同一 (方向, 对手方) 未结清的台账自动累加。
 * 自动台账原地更新而不是 DELETE + 重建：否则每记一笔无关流水台账 id 就变，「核销」表单随时报「台账不存在」。
 */
function syncDebts(ledgerId) {
  // 本金与还款一次查出来（原来两条 SQL 各扫一遍整本未删除流水）：每笔流水的增 / 改 / 删 / 恢复 /
  // 彻底删除都会走到这里，20 万行下两条变一条能省一半。还款侧仍在 JS 里按 related_id 过滤，
  // 口径与原来一样（related_id 非空的是「核销手工台账」产生的流水，不该再减同名的自动台账）。
  const rows = [];
  const repays = [];
  for (const t of all(
    `SELECT * FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL
       AND type IN ('lend','borrow','repay_receive','repay_pay')`,
    ledgerId
  )) {
    if (t.type === 'lend' || t.type === 'borrow') rows.push(t);
    else if (t.related_id == null) repays.push(t);
  }
  // 已结清台账不重建，简单策略：按 对手方+方向 聚合未结清
  const map = new Map();
  for (const t of rows) {
    // 对手方统一 trim：还款时商家多一个空格，应收就不会减少、还款金额凭空消失
    const counterparty = String(t.merchant || '').trim() || '未指定';
    const key = `${t.type}|${counterparty}`;
    // 台账的 account_id 跟着流水的账户走，而流水躺在回收站里时账户是可以被硬删的（账户删除守卫只算未删除的流水），
    // 恢复后 account_id 就悬空了；debts.account_id 是 RESTRICT 外键，悬空值会让这里的写入直接失败。
    // 过一遍 pickAccount：悬空与 NULL 对上层完全等价（LEFT JOIN 与 pickAccount 都当它没有账户），不改变对外行为。
    // 必须 allowArchived：syncDebts 在每一笔流水的增 / 改 / 删 / 恢复 / 彻底删除里都会跑，
    // 而「停用账户」这道闸门是给记账用的 —— 账本里只要有一笔借贷流水挂在已停用的账户上，
    // 不放行就会让整本账本的任何流水写操作都抛「账户「X」已停用，不能再记账」（指错对象、回收站也清不掉）。
    const cur = map.get(key) || { direction: t.type === 'lend' ? 'receivable' : 'payable', counterparty, principal: 0, account_id: pickAccount(ledgerId, t.account_id, { allowArchived: true }), earliest: t.txn_date };
    cur.principal += Number(t.amount_base_cents);
    if (t.txn_date < cur.earliest) cur.earliest = t.txn_date;
    map.set(key, cur);
  }
  // 还款金额（见上面：related_id 非空的已经在取数时滤掉）
  const repay = new Map();
  for (const t of repays) {
    const counterparty = String(t.merchant || '').trim() || '未指定';
    const key = `${t.type === 'repay_receive' ? 'lend' : 'borrow'}|${counterparty}`;
    repay.set(key, (repay.get(key) || 0) + Number(t.amount_base_cents));
  }
  // 现有自动行（note 标记）按 id 升序：同 (方向, 对手方) 有多行时沿用 id 最小的
  const existing = all("SELECT * FROM debts WHERE ledger_id = ? AND note = '系统自动汇总' ORDER BY id", ledgerId);
  const kept = new Set();
  for (const [key, v] of map) {
    const paid = repay.get(key) || 0;
    const balance = Math.max(0, v.principal - paid);
    const status = balance <= 0 ? 'closed' : 'open';
    const row = existing.find((r) => !kept.has(Number(r.id)) && r.direction === v.direction && r.counterparty === v.counterparty);
    if (row) {
      kept.add(Number(row.id));
      run(
        'UPDATE debts SET principal_cents = ?, balance_cents = ?, account_id = ?, status = ? WHERE id = ? AND ledger_id = ?',
        v.principal, balance, v.account_id, status, row.id, ledgerId
      );
    } else {
      const info = run(
        `INSERT INTO debts (ledger_id, direction, counterparty, principal_cents, balance_cents, account_id, status, note, created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        ledgerId, v.direction, v.counterparty, v.principal, balance, v.account_id, status, '系统自动汇总', nowStr()
      );
      kept.add(Number(info.lastInsertRowid));
    }
  }
  // 本账本里不再有流水支撑的自动行
  for (const r of existing) {
    if (!kept.has(Number(r.id))) run('DELETE FROM debts WHERE id = ? AND ledger_id = ?', r.id, ledgerId);
  }
}

/* --------------------------------- 统计聚合 -------------------------------- */

/** 区间收支合计。count 是收支笔数（转账 / 借贷 / 投资 / 余额调整不算），expenseCount 只算支出 */
function summary(ledgerId, start, end) {
  const row = get(
    `SELECT
      COALESCE(SUM(CASE WHEN type IN (${INCOME_TYPES.map(() => '?').join(',')}) THEN amount_base_cents ELSE 0 END),0) AS income,
      COALESCE(SUM(CASE WHEN type IN (${EXPENSE_TYPES.map(() => '?').join(',')}) THEN amount_base_cents ELSE 0 END),0) AS expense,
      COALESCE(SUM(CASE WHEN type IN (${INCOME_TYPES.map(() => '?').join(',')}) OR type IN (${EXPENSE_TYPES.map(() => '?').join(',')}) THEN 1 ELSE 0 END),0) AS count,
      COALESCE(SUM(CASE WHEN type IN (${EXPENSE_TYPES.map(() => '?').join(',')}) THEN 1 ELSE 0 END),0) AS expense_count
     FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL AND txn_date BETWEEN ? AND ?`,
    ...INCOME_TYPES, ...EXPENSE_TYPES, ...INCOME_TYPES, ...EXPENSE_TYPES, ...EXPENSE_TYPES, ledgerId, start, end
  );
  const income = Number(row?.income || 0);
  const expense = Number(row?.expense || 0);
  return {
    income, expense, net: income - expense,
    count: Number(row?.count || 0),
    expenseCount: Number(row?.expense_count || 0),
  };
}

/**
 * 按一级分类聚合。
 * GROUP BY 用 id 不用名字：系统分类与自建分类同名（都叫「餐饮」）时，按名字会把两个分类合并成一行，
 * 而下钻（subcategoryBreakdown）按 c.id 分组会把它们拆开 —— 环形图与下钻明细的合计对不上。
 */
function categoryBreakdown(ledgerId, start, end, kind = 'expense') {
  const types = kind === 'income' ? INCOME_TYPES : EXPENSE_TYPES;
  const rows = all(
    `SELECT COALESCE(pc.id, c.id, -1) AS top_id,
            COALESCE(pc.name, c.name, '未分类') AS name,
            COALESCE(pc.icon, c.icon, '🏷️') AS icon,
            COALESCE(pc.color, c.color, '#8c8c8c') AS color,
            SUM(t.amount_base_cents) AS total, COUNT(*) AS cnt
     FROM transactions t
     LEFT JOIN categories c ON c.id = t.category_id
     LEFT JOIN categories pc ON pc.id = c.parent_id
     WHERE t.ledger_id = ? AND t.deleted_at IS NULL AND t.txn_date BETWEEN ? AND ?
       AND t.type IN (${types.map(() => '?').join(',')})
     GROUP BY COALESCE(pc.id, c.id, -1)
     ORDER BY total DESC`,
    ledgerId, start, end, ...types
  );
  return rows.map((r) => ({ ...r, total: Number(r.total), cnt: Number(r.cnt) }));
}

/**
 * 按二级分类聚合（用于下钻）。
 * 过滤用一级分类的 **id**（与 categoryBreakdown 的分组键一致）：按名字过滤的话，
 * 系统分类与自建分类同名（都叫「餐饮」）时两个扇区会下钻到同一份明细，合计与扇区对不上。
 */
function subcategoryBreakdown(ledgerId, start, end, kind = 'expense', topId = null) {
  const types = kind === 'income' ? INCOME_TYPES : EXPENSE_TYPES;
  // parent 只给「真的一级分类」用：挂在一级分类上的流水（不细分）pc.name 为 NULL，
  // 原来 COALESCE 成「未分类」会显示成「未分类/餐饮」，没选分类的显示成「未分类/null」——
  // 与同一页环形图（categoryBreakdown）的名字对不上。空值交给展示层处理。
  let sql = `SELECT c.name AS name, c.icon AS icon, c.color AS color, pc.name AS parent,
              SUM(t.amount_base_cents) AS total, COUNT(*) AS cnt
       FROM transactions t
       LEFT JOIN categories c ON c.id = t.category_id
       LEFT JOIN categories pc ON pc.id = c.parent_id
       WHERE t.ledger_id = ? AND t.deleted_at IS NULL AND t.txn_date BETWEEN ? AND ?
         AND t.type IN (${types.map(() => '?').join(',')})`;
  const params = [ledgerId, start, end, ...types];
  if (topId !== null && topId !== undefined && topId !== '') { sql += ' AND COALESCE(pc.id, c.id, -1) = ?'; params.push(Number(topId)); }
  sql += ' GROUP BY c.id ORDER BY total DESC';
  return all(sql, ...params).map((r) => ({ ...r, total: Number(r.total), cnt: Number(r.cnt) }));
}

/** 最近 n 个月收支趋势 */
function monthlyTrend(ledgerId, months = 6, ref = new Date()) {
  const list = lastMonths(months, ref);
  const from = `${list[0]}-01`;
  const to = `${list[list.length - 1]}-31`;
  const rows = all(
    `SELECT strftime('%Y-%m', txn_date) AS m,
      COALESCE(SUM(CASE WHEN type IN (${INCOME_TYPES.map(() => '?').join(',')}) THEN amount_base_cents ELSE 0 END),0) AS income,
      COALESCE(SUM(CASE WHEN type IN (${EXPENSE_TYPES.map(() => '?').join(',')}) THEN amount_base_cents ELSE 0 END),0) AS expense
     FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL AND txn_date BETWEEN ? AND ?
     GROUP BY m`,
    ...INCOME_TYPES, ...EXPENSE_TYPES, ledgerId, from, to
  );
  const map = new Map(rows.map((r) => [r.m, r]));
  return list.map((m) => {
    const r = map.get(m) || { income: 0, expense: 0 };
    return { month: m, income: Number(r.income), expense: Number(r.expense) };
  });
}

/**
 * 按成员聚合。两个笔数口径不同，别混用：
 *   · expense_cnt 只算支出 —— 报表「N 笔 · 支出 X」那一行要与金额同一集合（否则转账 / 借贷 / 投资 / 余额调整
 *     也被算进「笔数」，用户拿 N 去核对明细怎么也对不上）；
 *   · cnt 是全部未删除流水 —— 成员页「本月 N 笔」说的是这个人这个月记了多少笔，含转账与借贷。
 */
function memberBreakdown(ledgerId, start, end) {
  return all(
    `SELECT u.id, COALESCE(u.display_name, '已注销用户') AS name, COALESCE(u.avatar_color, '#9aa0a6') AS color,
       COALESCE(SUM(CASE WHEN t.type IN (${EXPENSE_TYPES.map(() => '?').join(',')}) THEN t.amount_base_cents ELSE 0 END),0) AS expense,
       COALESCE(SUM(CASE WHEN t.type IN (${INCOME_TYPES.map(() => '?').join(',')}) THEN t.amount_base_cents ELSE 0 END),0) AS income,
       COALESCE(SUM(CASE WHEN t.type IN (${EXPENSE_TYPES.map(() => '?').join(',')}) THEN 1 ELSE 0 END),0) AS expense_cnt,
       COUNT(*) AS cnt
     FROM transactions t LEFT JOIN users u ON u.id = t.user_id
     WHERE t.ledger_id = ? AND t.deleted_at IS NULL AND t.txn_date BETWEEN ? AND ?
     GROUP BY u.id ORDER BY expense DESC`,
    ...EXPENSE_TYPES, ...INCOME_TYPES, ...EXPENSE_TYPES, ledgerId, start, end
  ).map((r) => ({ ...r, expense: Number(r.expense), income: Number(r.income), cnt: Number(r.cnt), expense_cnt: Number(r.expense_cnt) }));
}

/** 每日聚合（日历/趋势） */
function dailyBreakdown(ledgerId, start, end) {
  return all(
    `SELECT txn_date AS date,
      COALESCE(SUM(CASE WHEN type IN (${EXPENSE_TYPES.map(() => '?').join(',')}) THEN amount_base_cents ELSE 0 END),0) AS expense,
      COALESCE(SUM(CASE WHEN type IN (${INCOME_TYPES.map(() => '?').join(',')}) THEN amount_base_cents ELSE 0 END),0) AS income,
      COUNT(*) AS count
     FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL AND txn_date BETWEEN ? AND ?
     GROUP BY txn_date ORDER BY txn_date`,
    ...EXPENSE_TYPES, ...INCOME_TYPES, ledgerId, start, end
  ).map((r) => ({ date: r.date, expense: Number(r.expense), income: Number(r.income), count: Number(r.count) }));
}

/**
 * 借贷净额（应收 / 应付），按流水累计到 endDate。
 * 口径与 syncDebts 一致：逐（方向, 对手方）算「借出 − 收回」「借入 − 偿还」，各自不小于 0。
 * 只统计流水能支撑的那部分（related_id 为空的还款才抵扣），手工台账不参与：
 * 手工台账没有对应流水、账户余额没动，把它计进净资产会重复计算。
 */
function debtNetAt(ledgerId, endDate = '9999-12-31') {
  return debtNetFrom(
    all(
      `SELECT type, merchant, amount_base_cents, related_id, txn_date FROM transactions
       WHERE ledger_id = ? AND deleted_at IS NULL AND txn_date <= ?
         AND type IN ('lend','borrow','repay_receive','repay_pay')`,
      ledgerId, endDate
    ),
    endDate
  );
}

/**
 * 借贷净额（应收 / 应付），按给定的一批借贷流水累计到 endDate（行里要带 txn_date）。
 * 单独拆出来是为了让净资产曲线一次查完所有借贷流水、再按月切分，
 * 而不是每个月份各扫一遍全表（12 个月就是 12 次全表扫）。
 */
function debtNetFrom(rows, endDate = '9999-12-31') {
  const principal = new Map();
  const paid = new Map();
  for (const t of rows) {
    // 传入的行可能覆盖到 endDate 之后（净资产曲线就是这种用法），这里按日期切
    if (String(t.txn_date || '') > endDate) continue;
    const cp = String(t.merchant || '').trim() || '未指定';
    const amount = Number(t.amount_base_cents) || 0;
    if (t.type === 'lend' || t.type === 'borrow') {
      const key = `${t.type}|${cp}`;
      principal.set(key, (principal.get(key) || 0) + amount);
    } else if (t.related_id == null) {
      const key = `${t.type === 'repay_receive' ? 'lend' : 'borrow'}|${cp}`;
      paid.set(key, (paid.get(key) || 0) + amount);
    }
  }
  let receivable = 0;
  let payable = 0;
  for (const [key, p] of principal) {
    const balance = Math.max(0, p - (paid.get(key) || 0));
    if (key.startsWith('lend|')) receivable += balance;
    else payable += balance;
  }
  return { receivable, payable };
}

/**
 * 账户概览。三个数必须同一集合、同一口径，否则「总资产 − 总负债 ≠ 净资产」：
 *   · 都只算未归档且勾了「计入净资产」的账户（与 netWorthTrend 的曲线口径一致）
 *   · 按余额符号归类，不按账户类型猜：信用卡欠款是负余额 → 负债；溢缴款是正余额 → 资产
 *   · 应收 / 应付按 debtNetAt 计入：借出的钱只是换了形态，仍是资产；欠的仍是负债
 */
function accountOverview(ledgerId) {
  const accounts = all('SELECT * FROM accounts WHERE ledger_id = ? AND is_archived = 0 ORDER BY sort_order, id', ledgerId);
  let assets = 0, liabilities = 0, net = 0;
  for (const a of accounts) {
    if (!a.include_in_net) continue;
    const b = Number(a.balance_cents);
    net += b;
    if (b >= 0) assets += b;
    else liabilities -= b;
  }
  const { receivable, payable } = debtNetAt(ledgerId);
  assets += receivable;
  liabilities += payable;
  net += receivable - payable;
  return { accounts, assets, liabilities, net, receivable, payable };
}

/**
 * 各类流水对「计入净资产的账户」余额的影响，写成 SQL 片段。
 * 逐条对应 db.js 的 txnEffects —— 改那边必须同步改这里（两边各有一条静态自检守着）：
 *   · 支出 / 借出 / 偿还 / 手续费 / 转账 / 买入投资：付款账户 −a
 *   · 收入 / 借入 / 收回 / 报销入账 / 退款 / 利息 / 余额调整 / 卖出投资：收款账户 +a
 *   · 转账 / 买入投资：转入账户 +a；卖出投资：转入账户 −a
 *     （卖出没写转入账户时，txnEffects 把 −a 与 +a 都落在付款账户上、净额为 0，这里同样按 0 计）
 */
const NET_DELTA_ACCOUNT_SQL = `CASE
  WHEN t.type = 'invest_sell' THEN (CASE WHEN t.to_account_id IS NULL THEN 0 ELSE t.amount_base_cents END)
  WHEN t.type IN ('income','borrow','repay_receive','reimburse','refund','interest','adjust') THEN t.amount_base_cents
  ELSE -t.amount_base_cents END`;
const NET_DELTA_TO_SQL = `CASE
  WHEN t.type IN ('transfer','invest_buy') THEN t.amount_base_cents
  WHEN t.type = 'invest_sell' THEN -t.amount_base_cents
  ELSE 0 END`;

function netWorthTrend(ledgerId, months = 6) {
  const list = lastMonths(months);
  // 口径必须与 accountOverview().net 一致（未归档 + 勾了「计入净资产」+ 借贷净额），否则同一页上曲线末端和「当前净资产」对不上
  const accounts = all('SELECT id, initial_cents FROM accounts WHERE ledger_id = ? AND is_archived = 0 AND include_in_net = 1', ledgerId);
  const initial = accounts.reduce((s, a) => s + Number(a.initial_cents), 0);
  // 按天在 SQL 侧聚合：原来把整本流水读进内存、逐行调 txnEffects 累加，十万级流水时单次报表要几百毫秒 + 几十 MB。
  // 聚合后行数从「流水笔数」降到「有流水的天数」，内存与耗时都跟着降。
  // 只扫曲线覆盖的月份：更早的流水用一次 SUM 折进初值（口径与逐日聚合完全同一个表达式），
  // 否则不管选「本月」还是「全部」都要扫整本账（40 万行实测约 250ms）。
  const fromDate = `${list[0]}-01`;
  const NET_SUM_SQL = `SUM(CASE WHEN t.account_id IN (SELECT id FROM in_net) THEN ${NET_DELTA_ACCOUNT_SQL} ELSE 0 END)
       + SUM(CASE WHEN t.to_account_id IN (SELECT id FROM in_net) THEN ${NET_DELTA_TO_SQL} ELSE 0 END)`;
  const IN_NET_CTE = `WITH in_net AS (
       SELECT id FROM accounts WHERE ledger_id = ? AND is_archived = 0 AND include_in_net = 1
     )`;
  const days = all(
    `${IN_NET_CTE}
     SELECT t.txn_date AS d, ${NET_SUM_SQL} AS delta
     FROM transactions t
     WHERE t.ledger_id = ? AND t.deleted_at IS NULL AND t.txn_date >= ?
     GROUP BY t.txn_date ORDER BY t.txn_date`,
    ledgerId, ledgerId, fromDate
  );
  const before = get(
    `${IN_NET_CTE}
     SELECT ${NET_SUM_SQL} AS delta
     FROM transactions t
     WHERE t.ledger_id = ? AND t.deleted_at IS NULL AND t.txn_date < ?`,
    ledgerId, ledgerId, fromDate
  );
  // 借贷流水一次查完，按月切分（原来每个月调一次 debtNetAt = 12 次全表扫）。
  // 只有四类流水、行数远小于整本账；debtNetFrom 与 accountOverview / debtNetAt 共用同一份口径，不在这里另写一套 SQL。
  const debtRows = all(
    `SELECT type, merchant, amount_base_cents, related_id, txn_date FROM transactions
     WHERE ledger_id = ? AND deleted_at IS NULL AND type IN ('lend','borrow','repay_receive','repay_pay')`,
    ledgerId
  );
  const out = [];
  const lastMonth = list[list.length - 1];
  const currentMonth = todayStr().slice(0, 7);
  // 曲线起点之前的历史净额折进初值（与逐日聚合同口径），曲线各月的值不变
  let cum = initial + (Number(before && before.delta) || 0);
  let idx = 0;
  for (const m of list) {
    // 最后一个点要等于「当前净资产」：余额里已经算进未来日期的流水，曲线末端不能把它们漏掉
    const end = m === lastMonth && m === currentMonth ? '9999-12-31' : `${m}-31`;
    while (idx < days.length && days[idx].d <= end) {
      cum += Number(days[idx].delta) || 0;
      idx++;
    }
    const debt = debtNetFrom(debtRows, end);
    out.push({ month: m, value: cum + debt.receivable - debt.payable });
  }
  return out;
}

module.exports = {
  INCOME_TYPES, EXPENSE_TYPES, TXN_SELECT, decorate,
  pickAccount, pickCategory, buildWhere,
  listTransactions, listRecent, findBrokenRuleItem, groupByDate, getTransaction,
  // insertTxnRow：五个写路径共用的落库入口（列清单只此一份）
  insertTxnRow,
  createTransaction, createTransactions, updateTransaction, softDelete, bulkDelete, restoreTransactions, purgeTransactions, markReimbursed,
  baseCurrency, assertCurrencyRate, typeKind, isValidDate, chunkOf, contentSignature, isPlaceholderText,
  applyTags, saveSplits, splitsOf, partitionRestorable, flatGroup,
  summary, categoryBreakdown, subcategoryBreakdown, monthlyTrend, memberBreakdown,
  dailyBreakdown, accountOverview, netWorthTrend, syncDebts, debtNetAt,
};
