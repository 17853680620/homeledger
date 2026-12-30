'use strict';
/** 交易：列表 / 记一笔 / 编辑 / 批量操作 / 报销 */
const express = require('express');
const { all, get, run, tx, todayStr, TXN_TYPE_MAP, nowStr } = require('../db');
const auth = require('../lib/auth');
const txn = require('../lib/txn');
const fd = require('../lib/formdata');
const u = require('../lib/util');
const att = require('../lib/attachments');
const { failFlash, logRouteFail } = require('../lib/route-fail');
const { bigInflight } = require('../lib/ratelimit');
const domainErrors = require('../lib/errors');

const router = express.Router();

/**
 * 金额写法非法时先拦下来并说清：内核只报「金额必须大于 0」/「分摊金额必须为正数」，
 * 用户看着自己填的「1.2.3」不知道问题在哪。
 */
function assertAmountWritable(data) {
  // 不提「千分位」也不举例：网页的金额框会把非数字字符直接剥掉，用户根本填不进逗号，
  // 看到「可带千分位」只会更困惑（后端解析器本身支持，但那是给脚本 / 开放 API 用的）
  if (data.amount_invalid) throw domainErrors.fieldError('金额写法不对：请填纯数字（不要带货币符号或单位）', 'amount');
  // 只有「余额调整」可以填负数：内核对其它类型一律取绝对值（-50 会被静默记成支出 50），
  // 而网页的金额框允许输入负号 —— 用户看到的是「我填了 -50」，账上却是支出 50，全程无提示。
  // 开放 API 的「非 adjust 一律取正」是既有对外契约，这里只在网页这一层拦。
  if (data.type !== 'adjust' && Number(data.amount_cents) < 0) {
    throw domainErrors.fieldError('金额不能为负数（只有「余额调整」可以填负数）', 'amount');
  }
  if (data.split_invalid && data.split_invalid.length) {
    throw domainErrors.fieldError(`第 ${data.split_invalid.join('、')} 行的分摊金额写法不对：请填纯数字（不要带货币符号或单位）`, 'splits');
  }
}

/** 从表单解析出标准记账号 */
function readForm(body) {
  const splits = [];
  const splitInvalid = [];
  const names = [].concat(body.split_name || []);
  const amounts = [].concat(body.split_amount || []);
  names.forEach((n, i) => {
    const name = String(n || '').trim();
    const raw = String(amounts[i] ?? '').trim();
    if (!name && !raw) return; // 整行留空：用户多留的一行空行，忽略
    // 填了一半（只有名字或只有金额）或金额写法非法：不能静默丢掉这一行，
    // 照原样交给内核的 assertSplits 报错，表单会把用户填的值带回来让他改
    // 只拦「写法非法」（解析不出数字）：能解析但超出安全整数范围的照原样交给内核报「金额无效」
    if (u.strictCents(raw) === null && raw !== '' && u.parseAmountToCents(raw) === 0) splitInvalid.push(i + 1);
    splits.push({ member_name: name.slice(0, 30), share_cents: u.parseAmountToCents(raw) });
  });
  const amountRaw = String(body.amount ?? '').trim();
  // 无 JS 兜底：<noscript> 里的下拉用 *_ns 字段名（JS 开着时那段不解析，不会出现这两个字段）。
  // 出现就以它为准 —— 否则没有 JS 的用户改不了类型、也选不了分类（隐藏域只会提交初始值）
  const hasNsCategory = Object.prototype.hasOwnProperty.call(body, 'category_id_ns');
  return {
    type: body.type_ns || body.type || 'expense',
    amount_cents: u.parseAmountToCents(amountRaw),
    // 写法非法时内核只会说「金额必须大于 0」，用户不知道自己写错了什么；
    // 路由在 try 里先按这两个标记拦下来，报错点名。空着没填不算写法非法，交给内核的必填校验
    amount_invalid: u.strictCents(amountRaw) === null && amountRaw !== '' && u.parseAmountToCents(amountRaw) === 0,
    split_invalid: splitInvalid,
    // 币种走 3–5 位字母白名单：乱传会原样写进 currency 列（开放 API 侧已经是这个口径）
    currency: /^[A-Za-z]{3,5}$/.test(String(body.currency || '').trim())
      ? String(body.currency).trim().toUpperCase()
      : txn.baseCurrency(),
    rate: body.rate ? Number(body.rate) : 1,
    account_id: body.account_id || null,
    to_account_id: body.to_account_id || null,
    category_id: hasNsCategory ? (body.category_id_ns || null) : (body.category_id || null),
    txn_date: body.txn_date || todayStr(),
    note: body.note || '',
    merchant: body.merchant || '',
    status: body.status || 'cleared',
    is_reimbursable: body.is_reimbursable ? 1 : 0,
    tags: body.tags || '',
    splits,
    // 网页表单没有 source 字段；只认 manual，防止手工请求把流水伪装成 import 之类、干扰导入去重
    source: 'manual',
    // 编辑页带回来的「打开页面时的内容签名」：内核据此做乐观锁，开放 API / MCP 不传就不校验
    expect_sig: String(body.expect_sig || ''),
  };
}

/**
 * 校验失败要重渲染表单：把用户**原样填的**金额 / 标签 / 分摊金额还回去。
 * readForm 只留解析后的分（写法非法时是 0），直接拿它回填会把「1.2.3」变成「0.00」、标签清空。
 * @returns {{t: {amount: string, tag_names: string}, splitRows: Array<{member_name: string, share_cents: number, share_raw: string}>}}
 */
function echoForm(body, data) {
  const names = [].concat(body.split_name || []);
  const amounts = [].concat(body.split_amount || []);
  const splitRows = [];
  names.forEach((n, i) => {
    const name = String(n || '').trim();
    const raw = String(amounts[i] ?? '').trim();
    if (!name && !raw) return; // 与 readForm 同一口径：整行留空不算一行，索引才能和 data.splits 对上
    splitRows.push({ member_name: name, share_cents: data.splits[splitRows.length] ? data.splits[splitRows.length].share_cents : 0, share_raw: raw });
  });
  return {
    t: { amount: body.amount === undefined ? '' : String(body.amount), tag_names: String(body.tags || '') },
    splitRows,
  };
}

/* ---------------------------------- 列表 ---------------------------------- */

router.get('/', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  /** 月份筛选只认 YYYY-MM：非法值当没传并点名（否则 `${month}-01` ~ `${month}-31` 的区间恒空，页面显示「还没有记录」） */
  function monthParam(v, ignored) {
    const s = String(Array.isArray(v) ? v[0] : (v ?? '')).trim();
    if (!s) return '';
    if (/^\d{4}-(0[1-9]|1[0-2])$/.test(s)) return s;
    ignored.push('月份');
    return '';
  }
  // 解析不出的数字型筛选（?category_id=abc）要提示，不能静默丢掉
  const ignoredFilters = [];
  // 重复的查询参数（?type=a&type=b）Express 会解析成数组，原样传下去 node:sqlite 绑定直接抛错（整页 500）；
  // 字符串型筛选一律取第一个值（与搜索页、导出 CSV 同一口径）
  const first = (v) => (Array.isArray(v) ? v[0] : v);
  /** 起止日期要校验：2026-02-30 会静默把那一天排除、区间倒置会静默返回空 —— 与搜索页同一口径，非法就点名 */
  function dateParam(v, label, ignored) {
    const s = String(first(v) ?? '').trim();
    if (!s) return '';
    if (!txn.isValidDate(s)) { ignored.push(label); return ''; }
    return s;
  }
  /** 枚举型筛选：非法值点名提示（?type=foo 原来静默返回 0 笔、?kind=foo 静默当成不筛、?sort=foo 静默退回默认） */
  function enumParam(v, label, allowed, ignored) {
    const s = String(first(v) ?? '').trim();
    if (!s) return '';
    if (!allowed.includes(s)) { ignored.push(label); return ''; }
    return s;
  }
  // 关键词：trim 后限长 100，超长时把「被截断」交给页面提示（原来只有搜索页有这条提示）
  const kwRaw = String(first(req.query.q) || '').trim();
  const keyword = kwRaw.slice(0, 100);
  const keywordTruncated = kwRaw.length > keyword.length;
  let from = dateParam(req.query.from, '起始日期', ignoredFilters);
  let to = dateParam(req.query.to, '结束日期', ignoredFilters);
  if (from && to && from > to) { ignoredFilters.push('日期区间（起始日晚于结束日）'); from = ''; to = ''; }
  // 金额区间（搜索页并进来）：严格解析，非法写法点名「已忽略」（原来 parseAmountToCents 会把「abc」变成 0，
  // 用户以为「金额 ≥ abc」生效了、看到的其实是全量）；下限大于上限整段丢掉并点名
  const minRaw = String(first(req.query.min) ?? '').trim();
  const maxRaw = String(first(req.query.max) ?? '').trim();
  const minCents = minRaw ? u.strictCents(minRaw) : null;
  const maxCents = maxRaw ? u.strictCents(maxRaw) : null;
  const amountInverted = minCents !== null && maxCents !== null && minCents > maxCents;
  if (minRaw && minCents === null) ignoredFilters.push(`金额下限「${minRaw}」`);
  if (maxRaw && maxCents === null) ignoredFilters.push(`金额上限「${maxRaw}」`);
  if (amountInverted) ignoredFilters.push('金额区间（下限大于上限）');
  const f = {
    type: enumParam(req.query.type, '类型', Object.keys(TXN_TYPE_MAP), ignoredFilters),
    kind: enumParam(req.query.kind, '收支方向', ['expense', 'income'], ignoredFilters),
    // 分类筛选支持字面量 none（未分类）：首页环形图与报表都把「未分类」显示成一行，明细页原来没有入口能筛出来。
    // 命中 none 时不能走 parseIdParam —— 它只认正整数，会把 none 当非法值点名「已忽略」
    categoryId: u.isNoneParam(req.query.category_id) ? null : u.parseIdParam(req.query.category_id, ignoredFilters, '分类'),
    categoryNone: u.isNoneParam(req.query.category_id),
    accountId: u.parseIdParam(req.query.account_id, ignoredFilters, '账户'),
    memberId: u.parseIdParam(req.query.member_id, ignoredFilters, '成员'),
    tagId: u.parseIdParam(req.query.tag_id, ignoredFilters, '标签'),
    // 来源不做枚举校验：取值比下拉里的多，拦错会误伤
    source: first(req.query.source) || '',
    // 「待确认」筛选：取值只有两个，非法值点名说被忽略（与其它筛选同一口径）
    status: enumParam(req.query.status, '状态', ['cleared', 'pending'], ignoredFilters) || '',
    month: monthParam(req.query.month, ignoredFilters),
    from,
    to,
    // 金额区间按分传给内核（buildWhere 认 minCents / maxCents）；minRaw / maxRaw 只用于回显与翻页链接
    minCents: amountInverted ? null : minCents,
    maxCents: amountInverted ? null : maxCents,
    minRaw,
    maxRaw,
    // 关键词限长 100（不限的话长关键词会被回显进每一个翻页链接）；被截断时页面要明说
    keyword,
    reimbursable: enumParam(req.query.reimbursable, '报销状态', ['yes', 'done'], ignoredFilters),
    sort: enumParam(req.query.sort, '排序', ['date_desc', 'date_asc', 'amount_desc', 'amount_asc', 'deleted_desc'], ignoredFilters) || 'date_desc',
    page: Number(first(req.query.page)) || 1,
    pageSize: 40,
  };
  const result = txn.listTransactions(ledgerId, f);
  // 显式的日期区间优先于月份：筛选表单里的日期框现在可见了，点完「本月」再填一个区间时两个都会提交，
  // 交集常常是空的（用户以为「这段时间没有账」）。区间存在时把月份丢掉。
  if (from || to) f.month = '';
  const form = fd.txFormData(ledgerId);
  if (String(f.sort).startsWith('amount')) att.attachCounts(result.rows);
  // 标签名按 id 直接查：form.tags 只取使用次数前 100 个，标签多了以后被筛的那个可能不在里面，
  // 筛选条原来会显示成「#123」而不是标签名
  const tagName = f.tagId ? String(get('SELECT name FROM tags WHERE id = ? AND ledger_id = ?', f.tagId, ledgerId)?.name || '') : '';
  res.render('transactions', {
    title: '账单明细', activeNav: 'transactions',
    f, result, tagName,
    // 按金额排序时同一天的行会散开，按日分组会出现多个「同一天」的小计头（各带一个不同的本页合计，看着像重复入账）。
    // 这时不分组：整页一组（txn-list 对没有日期的分组不渲染日期头，每行自己带日期）。
    // groupByDate 里顺带做的 attachCounts（📎 标记）这里要补上，否则这一页的截图标记全消失。
    groups: String(f.sort).startsWith('amount') ? [{ date: '', items: result.rows, income: 0, expense: 0 }] : txn.groupByDate(result.rows),
    form, ignoredFilters, keywordTruncated,
  });
});

/* --------------------------------- 回收站 --------------------------------- */

router.get('/trash', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  // 删除是软删，但界面上原来没有恢复入口：删错一笔只能去改数据库
  const result = txn.listTransactions(ledgerId, {
    deleted: 'only', sort: 'deleted_desc', page: Number(req.query.page) || 1, pageSize: 40,
  });
  // 侧栏有独立的「回收站」入口（原来只能从账单明细页右上角进），高亮要跟着它走
  res.render('trash', { title: '回收站', activeNav: 'trash', result });
});

/**
 * 清空回收站：把当前账本**全部**已软删的流水彻底删除（不只是当前页），走内核的 purgeTransactions，
 * 标签 / 分摊 / 附件（行与磁盘文件）、报销对的悬空引用、余额与借贷台账都一起处理。
 * 鉴权与 /transactions/bulk 同口径：登录 + 当前账本可写。
 */
router.post('/trash/empty', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  // 只取当前账本的回收站：别的账本里躺着的记录一条都不碰
  const ids = all('SELECT id FROM transactions WHERE ledger_id = ? AND deleted_at IS NOT NULL', ledgerId).map((r) => Number(r.id));
  const { n, attachments } = txn.purgeTransactions(ids, ledgerId);
  auth.audit(req, 'txn.trash_empty', { entity: 'transaction', ledgerId, detail: `清空回收站 ${n} 笔` });
  if (!n) {
    res.flash('error', '回收站已经是空的');
  } else {
    res.flash('success', `已清空回收站：彻底删除 ${n} 笔记录` + (attachments ? `（含 ${attachments} 张账单截图）` : ''));
  }
  res.redirect(auth.safeNext(req.body.back) || '/transactions/trash');
});

/* --------------------------------- 记一笔 --------------------------------- */

/**
 * 分类与收支类型不匹配（内核会拒）。存量错配记录在编辑页不能把看不见的旧分类继续藏在隐藏域里提交：
 * 那样用户只改个备注都会报错，又没法从界面上修。交给模板按「未选择」渲染，用户重新选一个即可。
 */
function categoryMismatch(ledgerId, type, categoryId) {
  if (!categoryId) return false;
  const kind = txn.typeKind(Object.hasOwn(TXN_TYPE_MAP, type) ? type : 'expense');
  if (!kind) return false;
  const c = get('SELECT kind FROM categories WHERE id = ? AND (ledger_id IS NULL OR ledger_id = ?)', Number(categoryId), ledgerId);
  return !!c && c.kind !== kind;
}

router.get('/new', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const type = Object.hasOwn(TXN_TYPE_MAP, req.query.type) ? req.query.type : 'expense';
  const form = fd.txFormData(ledgerId);
  // 默认账户：显式参数 > **上次用过的账户**（本账本、仍在用）> 第一个账户。
  // 原来永远回到第一个账户：连着记五六笔时每笔都要重新选账户，而多数人固定用一两个账户。
  const lastAccId = Number((req.session && req.session.lastTxnAccountId) || 0);
  const lastAcc = lastAccId ? form.accounts.find((a) => Number(a.id) === lastAccId) : null;
  const prefill = {
    type,
    amount: req.query.amount || '',
    txn_date: req.query.date || todayStr(),
    category_id: req.query.category_id || '',
    account_id: req.query.account_id || (lastAcc ? lastAcc.id : (form.accounts[0] ? form.accounts[0].id : '')),
    // AI 文字记账识别出转账时带着转入账户过来预选；转账必须两个账户都选好，否则内核会拦
    to_account_id: req.query.to_account_id || '',
    note: req.query.note || '',
    // 借贷台账的「先补记借出 / 借入」入口带着对方姓名过来：借贷类必须填商家，否则内核会拦（台账按对手方聚合）
    merchant: String(req.query.merchant || '').slice(0, 60),
    tags: '',
    is_reimbursable: 0,
    // AI 识别出外币时带着币种过来预选；不带（或乱传）就是本位币。否则「20 USD」会在这一步被静默记成 20 元本位币
    currency: /^[A-Za-z]{3,5}$/.test(String(req.query.currency || '').trim()) ? String(req.query.currency).trim().toUpperCase() : txn.baseCurrency(),
    rate: 1,
    status: 'cleared',
  };
  res.render('txn-form', {
    title: '记一笔', activeNav: 'new', mode: 'create', form, t: { ...prefill, categoryMismatch: categoryMismatch(ledgerId, prefill.type, prefill.category_id) },
    splitRows: [], splits: [], back: auth.safeNext(req.query.back || req.body.back) || '/transactions',
  });
});

router.post('/', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const data = readForm(req.body);
  const wantsJson = req.body._json === '1' || (req.headers.accept || '').includes('application/json');
  // 表单是在哪个账本里打开的：另一个标签页切了账本后提交，账户 / 分类下拉里的选项全是另一个账本的。
  // 内核会拦下（assertAccounts），但报错只说「支出需要选择账户」，用户不知道自己明明选过
  const formLedger = Number(req.body.ledger_id || 0);
  if (formLedger && formLedger !== ledgerId) {
    const msg = '当前账本已经切换（这个表单是在另一个账本里打开的）：请切回原账本，或刷新页面重新填写';
    if (wantsJson) return res.status(409).json({ ok: false, code: 'ledger_switched', retryable: false, error: msg });
    res.flash('error', msg);
    return res.redirect(auth.safeNext(req.body.back) || '/transactions');
  }
  try {
    assertAmountWritable(data);
    const id = txn.createTransaction(ledgerId, req.session.userId, data);
    auth.audit(req, 'txn.create', { entity: 'transaction', entityId: id, ledgerId, detail: `${data.type} ${(data.amount_cents / 100).toFixed(2)}` });
    // 记住这次用的账户：下次打开「记一笔」默认选它（原来永远回到第一个账户，连着记时每笔都要重选）
    if (req.session && data.account_id) req.session.lastTxnAccountId = Number(data.account_id);
    if (wantsJson) return res.json({ ok: true, id, redirect: '/transactions' });
    // 「保存并再记一笔」：直接回到空白表单，带上刚用的账户 / 类型 / 日期
    if (req.body.again) {
      const qs = new URLSearchParams({
        account_id: String(data.account_id || ''), type: String(data.type || 'expense'), date: String(data.txn_date || todayStr()),
      });
      res.flash('success', '已记一笔 ✓，可以继续记下一笔');
      return res.redirect('/transactions/new?' + qs.toString());
    }
    res.flash('success', '已记一笔 ✓');
    res.redirect(auth.safeNext(req.body.back) || '/transactions');
  } catch (e) {
    // 数据库故障（锁 / 磁盘满 / 约束冲突）是服务端问题：原来原样把 e.message 回给用户（表名、列名、
    // "database is locked" 都漏出去），状态码也固定 400 —— 调用方会当成「参数错了、别重试」
    const FALLBACK = '保存失败，请稍后重试';
    const sys = u.isSystemError(e);
    // 系统 / 编程错误必须留痕：userMessage 会告诉用户「详情已记入日志」，而这里原来一行日志都不写
    if (sys) logRouteFail(req, res, '记一笔', e);
    const msg = u.userMessage(e, FALLBACK);
    if (wantsJson) {
      if (sys) return res.status(503).json({ ok: false, code: 'db_unavailable', retryable: true, error: '数据库暂时不可用，请稍后重试' });
      return res.status(400).json({ ok: false, error: msg });
    }
    // 系统 / 编程错误不回填表单（那不是用户能改的问题，让他对着表单反复重试没有意义），按 500 给通用文案
    if (sys) return res.status(500).render('error', { title: '出错了', message: '服务器内部错误，请稍后重试' });
    const form = fd.txFormData(ledgerId);
    const echo = echoForm(req.body, data);
    res.status(400).render('txn-form', {
      title: '记一笔', activeNav: 'new', mode: 'create', form,
      t: { ...data, ...echo.t, categoryMismatch: categoryMismatch(ledgerId, data.type, data.category_id) },
      splitRows: echo.splitRows, splits: [], back: auth.safeNext(req.query.back || req.body.back) || '/transactions', error: msg,
      errorFields: domainErrors.fieldOf(e),
    });
  }
});

/* ---------------------------------- 编辑 ---------------------------------- */

router.get('/:id/edit', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const t = txn.getTransaction(Number(req.params.id), ledgerId);
  if (!t) return res.status(404).render('error', { title: '记录不存在', message: '该笔记录可能已被删除。' });
  const form = fd.txFormData(ledgerId);
  res.render('txn-form', {
    title: '编辑记录', activeNav: 'transactions', mode: 'edit', form, t: { ...t, categoryMismatch: categoryMismatch(ledgerId, t.type, t.category_id) },
    splitRows: txn.splitsOf(t.id),
    images: att.listByTxn(t.id),
    // 本账本里未关联的截图：给「关联到这一笔」入口（原来它们只能重新上传，30 天后连文件被清掉）
    unlinked: att.listUnlinked(ledgerId, 12),
    // 乐观锁：保存时与库里的当前内容比对，不一致说明打开页面后别处改过
    sig: txn.contentSignature(t.id, ledgerId),
    back: auth.safeNext(req.query.back || req.body.back) || '/transactions',
  });
});

// id 只匹配数字：否则 /transactions/bulk 会先落到这条路由上（id='bulk'），批量操作永远不可达
router.post('/:id(\\d+)', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const data = readForm(req.body);
  // 同上：表单是在另一个账本里打开的（那个账本里多半根本没有这一笔）
  const formLedger = Number(req.body.ledger_id || 0);
  if (formLedger && formLedger !== ledgerId) {
    res.flash('error', '当前账本已经切换（这个表单是在另一个账本里打开的）：请切回原账本，或刷新页面重新填写');
    return res.redirect('/transactions');
  }
  try {
    assertAmountWritable(data);
    // 已报销的支出 / 报销入账那笔本身，改金额会让「已报销」与实际报销收入永久对不上：
    // 报销入账是独立一行（金额在报销时写死），改支出金额不会同步，反过来改报销入账也一样脱钩。
    // 只在网页这一层拦（开放 API 的 update_transaction 行为是对外契约，改它要青账同步）。
    const before = txn.getTransaction(id, ledgerId);
    if (before && Number(data.amount_cents) !== Number(before.amount_cents)
      && (before.reimbursed_at || before.type === 'reimburse')) {
      throw new Error(before.type === 'reimburse'
        ? '报销入账是报销流程生成的，不能直接改金额；要改请先删除这笔，删除后它报销过的支出会回到待报销'
        : '这笔已经报销入账，不能直接改金额（报销入账那笔的金额不会跟着变）；要改请先删除对应的报销入账记录');
    }
    txn.updateTransaction(id, ledgerId, data);
    auth.audit(req, 'txn.update', { entity: 'transaction', entityId: id, ledgerId });
    res.flash('success', '已保存修改');
    res.redirect(auth.safeNext(req.body.back) || '/transactions');
  } catch (e) {
    // 系统 / 编程错误：留痕 + 500 通用文案（原来回 400、还告诉用户「详情已记入日志」而实际没写日志）
    if (u.isSystemError(e)) {
      logRouteFail(req, res, '保存修改', e);
      return res.status(500).render('error', { title: '出错了', message: '服务器内部错误，请稍后重试' });
    }
    const t = txn.getTransaction(id, ledgerId);
    // 记录已被别处删掉：再渲染表单只会得到 action=/transactions/undefined 的假页面
    if (!t) return res.status(404).render('error', { title: '记录不存在', message: '该笔记录可能已被删除。' });
    const form = fd.txFormData(ledgerId);
    const echo = echoForm(req.body, data);
    // 校验失败重渲染时，分类标题不能显示库里的旧路径：用户改过分类的话栅格高亮的是新分类、
    // 标题却写着旧分类（更糟的是分类被清空后提交失败，栅格没有选中项、标题却写着旧分类）
    const stalePath = String(data.category_id || '') === String(t.category_id || '') ? t.category_path : '';
    res.status(400).render('txn-form', {
      title: '编辑记录', activeNav: 'transactions', mode: 'edit', form,
      t: { ...t, ...data, ...echo.t, category_path: stalePath, categoryMismatch: categoryMismatch(ledgerId, data.type, data.category_id) },
      splitRows: echo.splitRows, splits: data.splits, images: att.listByTxn(id),
      // 校验失败重渲染时保留**提交上来的**签名：冲突（已被别处修改）时若换成当前签名，用户看到提示后再点一次
      // 「保存修改」就会静默覆盖别处刚做的修改（表单里还是他自己那一版，界面上看不出别处改了什么）。
      // 保留旧签名 → 第二次提交继续被拒，只能刷新页面重新编辑。
      sig: String(req.body.expect_sig || '').trim() || txn.contentSignature(id, ledgerId),
      back: auth.safeNext(req.query.back || req.body.back) || '/transactions', error: u.userMessage(e, '保存失败，请稍后重试'),
      errorFields: domainErrors.fieldOf(e),
    });
  }
});

/**
 * 把本账本里「未关联的截图」挂到这一笔上（编辑页的「关联到这一笔」）。
 * 原来这些截图（AI 取消掉的草稿、部分入库失败剩下的）在界面上没有任何办法挂到已有记录上，
 * 只能重新上传一份，30 天后还会被连文件清掉。
 */
router.post('/:id(\\d+)/attachments/link', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const aid = Number(req.body.attachment_id || 0);
  const back = `/transactions/${id}/edit`;
  const t = txn.getTransaction(id, ledgerId);
  if (!t) { res.flash('error', '记录不存在或已被删除'); return res.redirect('/transactions'); }
  if (!aid) { res.flash('error', '没有选截图'); return res.redirect(back); }
  try {
    // linkImagesToTxns 只认「未关联或已经挂在同一笔」的图：别的流水上的截图不会被改挂
    const pairs = att.linkImagesToTxns({ ledgerId, imageIds: [aid], txnIds: [id] });
    if (!pairs.length) {
      res.flash('error', '这张截图没能挂上：它可能已经被挂到别的流水上，或不属于当前账本');
      return res.redirect(back);
    }
    auth.audit(req, 'txn.attach', { entity: 'transaction', entityId: id, ledgerId, detail: '关联已有的未关联截图' });
    res.flash('success', '已关联 1 张截图');
  } catch (e) {
    failFlash(req, res, '关联截图', e);
  }
  res.redirect(back);
});

/**
 * 给已有流水补挂账单截图。
 * 网页端原来没有任何入口（只有开放 API / MCP 的 attach_image）：AI 取消掉的草稿截图会一直挂在「未关联」里，
 * 30 天后被调度器连文件一起清掉；用户想给一笔已记的账补张小票也做不到。
 * 在途闸门 + 自己的 72MB 解析器：与 /api/ai/chat 同一套（大包体不能进全局 4MB 解析器）。
 * 上限按「一次最多 6 张 × 8MB 的 base64」取 —— 原来写 24MB，3 张原图就把整批顶成 413。
 */
const attachJson = express.json({ limit: '72mb' });
router.post('/:id(\\d+)/attachments', auth.requireLogin, auth.requireLedgerWrite, bigInflight, attachJson, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const t = txn.getTransaction(id, ledgerId);
  if (!t) return res.status(404).json({ ok: false, error: '记录不存在或已被删除' });
  const list = (Array.isArray(req.body.images) ? req.body.images : []).slice(0, 6);
  if (!list.length) return res.status(400).json({ ok: false, error: '没有收到图片' });
  const saved = [];
  try {
    const ids = [];
    for (const img of list) {
      const dataUrl = typeof img === 'string' ? img : String((img && img.dataUrl) || '');
      const name = (img && typeof img === 'object' && img.name) ? String(img.name) : '';
      // 大小 / 类型 / 账本配额都在 saveDataUrlImage 里校验（魔数嗅探、8MB、账本总量上限）
      const r = att.saveDataUrlImage({ dataUrl, ledgerId, userId: Number(res.locals.user.id), name, kind: 'screenshot', aiStatus: 'pending' });
      saved.push(r);
      ids.push(r.id);
    }
    // 逐张关联 + 清孤儿 + 取列表 + 写审计放进同一个事务：中途抛错（SQLITE_BUSY / 磁盘抖动）时原来会留下
    // 「前几张已挂上、后几张没挂」的一半状态，响应却是 503 可重试 —— 用户重试会把同一批图再传一遍，
    // 同一笔流水上挂出重复的图，而已经挂上的那几张在审计里查不到来源。
    // 放进事务后要么全挂上、要么全不挂（回滚后 catch 里按 txn_id 为空把落盘的图连行带文件清掉）。
    const done = tx(() => {
      // linkImagesToTxns 的「图不能比流水多」守卫是给 AI 的「一图一笔」流程写的，
      // 这里多张图都挂同一笔，必须一张一张来 —— 一次传多张原来必然 409，还把刚落盘的文件全删了。
      const pairs = [];
      for (const aid of ids) {
        pairs.push(...att.linkImagesToTxns({ ledgerId, imageIds: [aid], txnIds: [id] }));
      }
      // 没挂上的（行不见了 / 已被挂到别的流水）当场删掉，别留「未关联」的孤儿等 30 天后被清理
      const linkedIds = new Set(pairs.map((p) => Number(p.image_id)));
      for (const s of saved) {
        if (linkedIds.has(Number(s.id))) continue;
        try { att.removeById(ledgerId, s.id, { trash: false }); } catch { /* 删不掉也不能盖掉原始错误 */ }
      }
      // 列表与审计放在最后：先写审计再取列表的话，取列表抛错会留下「补挂了 N 张」的假记录
      const images = att.listByTxn(id).map((img) => ({ ...img, created_text: u.fmtDateTime(img.created_at) }));
      if (pairs.length) auth.audit(req, 'txn.attach', { entity: 'transaction', entityId: id, ledgerId, detail: `补挂 ${pairs.length} 张账单截图` });
      return { pairs, images };
    });
    if (!done.pairs.length) {
      return res.status(409).json({ ok: false, error: '没有挂上：这笔记录可能刚被删除，请刷新后重试' });
    }
    return res.json({ ok: true, attached: done.pairs.length, images: done.images });
  } catch (e) {
    // 失败时只把**还没挂上**的图摘掉：已经挂到这笔流水上的不能删（否则审计说补挂了 N 张、库里一张不剩）——
    // 与 ai.js 的 rollbackImages 同一道守卫（只删 txn_id 为空的）。
    // 上面那段已经进了事务：事务内抛错时关联会被整体回滚，这里就是「一张都没挂上」的全清；
    // 事务提交之后才抛的错（比如响应写不出去）则一张都不会动。
    for (const s of saved) {
      try {
        const row = att.getById(ledgerId, s.id);
        if (row && row.txn_id == null) att.removeById(ledgerId, s.id, { trash: false });
      } catch { /* 删不掉也不能盖掉原始错误 */ }
    }
    // 数据库故障按 503 + 可重试回（与 POST /transactions 同一口径）：回 400 会被前端与脚本当成「参数错了、别重试」
    if (u.isSystemError(e)) {
      logRouteFail(req, res, '补挂截图', e);
      return res.status(503).json({ ok: false, code: 'db_unavailable', retryable: true, error: '数据库暂时不可用，请稍后重试' });
    }
    return res.status(400).json({ ok: false, error: u.userMessage(e, '上传失败，请稍后重试') });
  }
});

router.post('/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const ok = txn.softDelete(Number(req.params.id), ledgerId);
  auth.audit(req, 'txn.delete', { entity: 'transaction', entityId: Number(req.params.id), ledgerId });
  if (req.body._json === '1') return res.json({ ok, error: ok ? undefined : '记录不存在或已经被删除' });
  res.flash(ok ? 'success' : 'error', ok ? '已删除' : '记录不存在');
  res.redirect(auth.safeNext(req.body.back) || '/transactions');
});

/* --------------------------------- 批量操作 -------------------------------- */

/**
 * 批量操作：单笔的创建 / 修改 / 删除都写审计，批量没有的话最重的写操作反而留不下痕迹，
 * 所以每个分支成功后各写一条（只记笔数与动作，审计失败不影响主流程）。
 * 越权防护靠两点：内核函数一律带 ledgerId，路由自己的 SQL 一律带 AND ledger_id = ?。
 */
router.post('/bulk', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  let ids = [].concat(req.body.ids || []).map(Number).filter(Boolean);
  const action = req.body.action || '';
  if (!ids.length) {
    res.flash('error', '请先勾选记录');
    const backToList = auth.safeNext(req.body.back) || '/transactions';
    return res.redirect(backToList);
  }
  // 逐笔循环的分支（删除 / 恢复 / 标签 / 报销）没有分批：一次勾几万条会让事件循环被独占几十秒，
  // 期间所有请求（含 /healthz）全部挂住。给个上限，超出提示分批。
  if (ids.length > 2000) {
    res.flash('error', `一次最多处理 2000 笔（这次选了 ${ids.length} 笔），请分批操作`);
    return res.redirect(auth.safeNext(req.body.back) || '/transactions');
  }
  // 分批：ids 超过 SQLite 变量上限（32766）时 prepare 直接抛，整批操作 500（purge 走内核，本来就分批）
  const chunks = txn.chunkOf(ids, 200);
  switch (action) {
    case 'delete': {
      const n = txn.bulkDelete(ids, ledgerId);
      auth.audit(req, 'txn.bulk_delete', { entity: 'transaction', ledgerId, detail: `批量删除 ${n} 笔` });
      // 一笔都没删掉（重复提交 / 已在回收站）不能提示「已删除 0 笔」：与改分类、标记待报销同一口径
      if (n) res.flash('success', `已删除 ${n} 笔记录`);
      else res.flash('error', '没有一笔被删除：这些记录可能已经删过，或不属于当前账本');
      break;
    }
    case 'category': {
      const cid = req.body.category_id ? Number(req.body.category_id) : null;
      const c = cid ? get('SELECT id, kind, is_archived FROM categories WHERE id = ? AND (ledger_id IS NULL OR ledger_id = ?)', cid, ledgerId) : null;
      if (!c) { res.flash('error', '请选择要改成的分类'); break; }
      // 已归档的分类不能再用（与单笔记账的内核同一口径）：批量改过去之后，这些流水在编辑页会改不动
      if (c.is_archived) { res.flash('error', '这个分类已归档，不能再使用；请先到分类管理恢复它'); break; }
      // 收支类别必须对得上：把支出挂到收入分类下，收入构成里就会冒出「餐饮」这类支出分类
      // 类型不受限的（转账 / 借贷 / 投资 / 余额调整）typeKind 为 null，不计入不匹配
      // 预检查必须与下面 UPDATE 同一口径（deleted_at IS NULL）：把回收站里的行数进去，
      // 会让整批被误拒，而那笔根本不会被改 —— 用户只看到「类型不匹配」却无从绕过
      let mismatch = 0;
      for (const part of chunks) {
        const ph = part.map(() => '?').join(',');
        const picked = all(`SELECT type FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL AND id IN (${ph})`, ledgerId, ...part);
        mismatch += picked.filter((r) => { const k = txn.typeKind(r.type); return k && k !== c.kind; }).length;
      }
      if (mismatch) { res.flash('error', `所选分类与其中 ${mismatch} 笔记录的类型不匹配，未修改`); break; }
      let changed = 0;
      for (const part of chunks) {
        const ph = part.map(() => '?').join(',');
        // 加 deleted_at IS NULL：回收站里的流水不该被批量改分类并刷新 updated_at
        // （开放 API 的 /changes 轮询会把它当「刚改过」推给智能体）
        changed += run(
          `UPDATE transactions SET category_id = ?, updated_at = ? WHERE ledger_id = ? AND deleted_at IS NULL AND id IN (${ph})`,
          cid, nowStr(), ledgerId, ...part,
        ).changes;
      }
      auth.audit(req, 'txn.bulk_category', { entity: 'transaction', ledgerId, detail: `批量改分类 ${cid}，${changed} 笔` });
      // 按实际生效条数报：原来用 ids.length，一行都没改（都在回收站 / 不属于本账本）也提示「已修改 N 笔」
      if (changed) res.flash('success', `已修改 ${changed} 笔的分类`);
      else res.flash('error', '没有一笔被改分类：这些记录可能已进回收站，或不属于当前账本');
      break;
    }
    case 'tag': {
      const tag = String(req.body.tag || '').trim();
      if (!tag) { res.flash('error', '请输入标签名'); break; }
      // 按实际生效的条数报：原来用 ids.length，一笔都没加进去也提示「已为 N 笔添加标签」
      // 整批放进一个事务：applyTags 每笔要跑 4 条语句、各自自动提交，2000 笔就是几千次 fsync
      //（NAS 上按 1–5ms/次估是 4–20 秒主线程阻塞）；顺带让「加了一半」不会发生
      let tagged = 0;
      tx(() => { for (const id of ids) if (txn.applyTags(id, ledgerId, tag, false)) tagged++; });
      auth.audit(req, 'txn.bulk_tag', { entity: 'transaction', ledgerId, detail: `批量加标签「${tag}」，${tagged} 笔` });
      if (tagged) res.flash('success', `已为 ${tagged} 笔添加标签「${tag}」`);
      else res.flash('error', `没有一笔新增标签「${tag}」：这些流水可能已经带这个标签，或不属于当前账本`);
      break;
    }
    case 'reimburse': {
      try {
        const r = txn.markReimbursed(ids, ledgerId, req.session.userId, txn.pickAccount(ledgerId, req.body.account_id));
        auth.audit(req, 'txn.bulk_reimburse', { entity: 'transaction', entityId: r.txnId, ledgerId, detail: `批量报销 ${r.count} 笔，入账 ${(r.total / 100).toFixed(2)}` });
        res.flash('success', `已标记 ${r.count} 笔为已报销，生成入账 ${(r.total / 100).toFixed(2)}`);
      } catch (e) {
        failFlash(req, res, '批量报销入账', e);
      }
      break;
    }
    case 'reimbursable': {
      // 只标支出：收入也标成待报销的话，首页「待报销」合计会把收入算进去，而真正报销时又拒绝报销收入
      // 加 deleted_at IS NULL：回收站里的行不该被标待报销并刷新 updated_at
      // （开放 API 的 /changes 轮询会把它当「刚改过」推给智能体，智能体据此重新同步一笔用户已删的账）
      const expenseMarks = txn.EXPENSE_TYPES.map(() => '?').join(',');
      let n = 0;
      for (const part of chunks) {
        const ph = part.map(() => '?').join(',');
        // 只更新本来就是「不可报销」的行：changes 会把值没变的行也算上，
        // 在「待报销」筛选下全选本页再点一次，会提示「已标记 40 笔」而实际一笔都没变（与其它批量分支按实际生效条数报的口径不一致）
        n += run(
          `UPDATE transactions SET is_reimbursable = 1, updated_at = ? WHERE ledger_id = ? AND deleted_at IS NULL`
          + ` AND (is_reimbursable IS NULL OR is_reimbursable = 0) AND type IN (${expenseMarks}) AND id IN (${ph})`,
          nowStr(), ledgerId, ...txn.EXPENSE_TYPES, ...part
        ).changes;
      }
      auth.audit(req, 'txn.bulk_reimbursable', { entity: 'transaction', ledgerId, detail: `批量标记待报销 ${n} 笔` });
      // 按实际生效条数报：一笔都没标上（都是收入 / 已在回收站 / 不属于本账本）时不能提示「已标记 0 笔」
      if (n) res.flash('success', `已标记 ${n} 笔为待报销`);
      else res.flash('error', '没有一笔被标记：所选记录可能不是支出、已进回收站，或不属于当前账本');
      break;
    }
    case 'restore': {
      // 提前把「本批里找不到本金」的收 / 还款挑出去：内核是整批一个事务，一笔校验失败就全部回滚 ——
      // 用户勾 5 笔、提示只点名其中 1 笔，回列表一看 5 笔全还在回收站。能恢复的照常恢复，恢复不了的逐笔点名。
      const plan = txn.partitionRestorable(ids, ledgerId);
      const skipped = plan.skipped;
      ids = plan.restorable;
      // 走内核：恢复的同时重算余额与借贷台账，并处理「恢复报销入账时把原支出重新标为已报销」
      // 内核会因业务规则抛错（只恢复还款、没恢复本金）：不兜住就是 500 页面，用户不知道该补哪一笔
      try {
        const { n, dangling, archived } = txn.restoreTransactions(ids, ledgerId);
        auth.audit(req, 'txn.bulk_restore', { entity: 'transaction', ledgerId, detail: `批量恢复 ${n} 笔` });
        const skipNote = skipped.length
          ? `另有 ${skipped.length} 笔没能恢复（仍留在回收站）：${skipped.slice(0, 3).map((s) => s.message).join('；')}${skipped.length > 3 ? ' 等' : ''}`
          : '';
        // 一笔都没恢复（重复提交 / 已被别人恢复）不能提示「已恢复 0 笔」：与改分类、标记待报销同一口径
        if (!n) {
          res.flash('error', skipNote || '没有一笔被恢复：这些记录可能已经恢复过，或不属于当前账本');
          break;
        }
        // 账户 / 分类在回收期间被删掉的：恢复后是空引用，如实告诉用户去补一下（不阻断，否则永远恢复不了）；
        // 已停用的账户 / 分类也要点名：钱进了收支与报表，账户却不在总览与净资产里
        const notes = [
          dangling ? `其中 ${dangling} 笔的账户或分类已被删除` : '',
          archived ? `${archived} 笔的账户或分类已停用（不计入净资产）` : '',
        ].filter(Boolean).join('，');
        res.flash('success', `已恢复 ${n} 笔记录${notes ? `；${notes}，请到明细里补选` : ''}${skipNote ? `；${skipNote}` : ''}`);
      } catch (e) {
        failFlash(req, res, '批量恢复', e);
      }
      break;
    }
    case 'purge': {
      // 彻底删除只吃回收站里的行：内核按 ledgerId + deleted_at IS NOT NULL 过滤，
      // 重复提交同一批 id（网络重放 / 手抖点两次）不会报错，也不会误删活着的流水
      const { n, attachments, skipped } = txn.purgeTransactions(ids, ledgerId);
      auth.audit(req, 'txn.purge', { entity: 'transaction', ledgerId, detail: `彻底删除 ${n} 笔` });
      if (!n) { res.flash('error', '所选记录不在回收站里：只有已删除的记录才能彻底删除'); break; }
      res.flash('success', `已彻底删除 ${n} 笔记录`
        + (attachments ? `（含 ${attachments} 张账单截图）` : '')
        + (skipped ? `；另有 ${skipped} 笔不在回收站，已跳过` : ''));
      break;
    }
    default:
      res.flash('error', '未知操作');
  }
  // 删除 / 彻底删除 / 恢复之后列表变短：带着原页码回去可能落在空页上（还提示「还没有记录」），所以去掉页码。
  // 改分类 / 报销入账 / 标记待报销**保留页码**：它们常常不改变结果集（当前没有按分类 / 报销筛选时），
  // 原来一律回第 1 页，翻页批量处理时每次都要重新翻回去；真离开了结果集也不会落在空页
  //（listTransactions 会把越界页码夹到最后一页）。
  let backTo = auth.safeNext(req.body.back) || '/transactions';
  if (['delete', 'purge', 'restore', 'category', 'reimburse', 'reimbursable'].includes(action)) {
    try {
      const u = new URL(backTo, 'http://localhost');
      if (['delete', 'purge', 'restore'].includes(action)) u.searchParams.delete('page');
      backTo = u.pathname + u.search + u.hash;
    } catch { /* back 不是能解析的路径时原样回去 */ }
  }
  res.redirect(backTo);
});

module.exports = router;
