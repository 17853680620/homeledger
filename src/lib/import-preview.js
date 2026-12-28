'use strict';
/**
 * 账单导入预览拼装：把 parseBill 的解析结果变成示例行与汇总。
 * 网页端预览（admin.js）用这一份。
 */
const { TXN_TYPE_MAP, all } = require('../db');
const ai = require('./ai');
const fd = require('./formdata');
const importer = require('./importers');

/**
 * @param {number} ledgerId 账本 id：建议分类按该账本的分类解析
 * @param {object} parsed parseBill 的返回值（已确认没有 error）
 * @returns {{sample: object[], neutralSample: object[], noAccount: object[], noAccountCount: number, guessedAccountCount: number, stat: {income:number, expense:number, transfer:number, minDate:?string, maxDate:?string}}}
 */
function buildImportPreview(ledgerId, parsed, dupFlags = null) {
  const cats = fd.flatCategories(ledgerId);
  // 按「写法 → 结果」缓存分类与账户解析（与提交侧 importers.js 的 makeResolvers 同一口径）：
  // 原来预览每行都要重新查一遍（resolveCategoryId 会把本账本全部分类整份查出来物化），
  // 200 条示例 + 20 条中性行 × 每行 3 次 ≈ 660 次查询、十几万行物化，而一份账单里写法高度重复。
  const catCache = new Map();
  const resolveCat = (name, kind) => {
    const key = `${kind}|${name}`;
    if (!catCache.has(key)) catCache.set(key, ai.resolveCategoryId(ledgerId, name, kind));
    return catCache.get(key);
  };
  const accCache = new Map();
  const resolveAcc = (name) => {
    if (!accCache.has(name)) accCache.set(name, ai.resolveAccountId(ledgerId, name));
    return accCache.get(name);
  };
  const guessCat = (r) => {
    if (r.neutral) return '账户间转账（不计收支）';
    const kind = r.type === 'income' ? 'income' : 'expense';
    const direct = r.category_hint ? resolveCat(r.category_hint, kind) : null;
    if (direct) return cats.find((c) => Number(c.id) === Number(direct))?.path || r.category_hint;
    const kw = ai.classifyByKeywords(r.text);
    if (kw) {
      // 口径必须与 importers.js 的入库一致（分类不跨 kind）：预览显示收入分类、入库却落到支出兜底，就是所见非所得
      const cid = resolveCat(kw.category, kind);
      if (cid) return cats.find((c) => Number(c.id) === Number(cid))?.path || kw.category;
    }
    // 兜底也用与入库相同的解析（resolveCategoryId('其他支出') 命中的是父分类，写死「其他支出/其他」会对不上）
    const fb = resolveCat(kind === 'income' ? '其他收入' : '其他支出', kind);
    return (fb && cats.find((c) => Number(c.id) === Number(fb))?.path) || (kind === 'income' ? '其他收入' : '其他支出');
  };
  // 账单写的账户名在账本里对不上：预览必须标出来 —— 原来「账户」列照常显示账单里的名字，
  // 用户核对完点确认，这些行要么静默落到默认账户（打「猜的」标记）、要么整行失败，
  // 而失败文案还写着「账单没写付款账户」，与预览显示的账户名直接矛盾。
  // 与提交侧同口径：现役账户（ai.resolveAccountId）+ 提交时会被恢复的已停用同名账户
  // （importers.js 的 reactivateArchived）。但这里只读不写 —— 预览不能真的把停用账户恢复掉。
  // 口径不一致的后果：预览标了「账本里没有」，提交却悄悄恢复了停用账户并入账。
  const normName = (x) => String(x || '').replace(/\s/g, '');
  const archivedNames = new Set(all('SELECT name FROM accounts WHERE ledger_id = ? AND is_archived = 1', ledgerId).map((a) => normName(a.name)));
  const accountHit = new Map();
  const accountExists = (hint) => {
    if (!accountHit.has(hint)) {
      accountHit.set(hint, !!resolveAcc(hint) || archivedNames.has(normName(hint)));
    }
    return accountHit.get(hint);
  };
  // 页面与工具看到的每一行都带类型中文名、建议分类与建议账户
  const withGuess = (r) => {
    const base = {
      ...r,
      type_label: TXN_TYPE_MAP[r.type]?.label || r.type,
      guess_category: guessCat(r),
      guess_account: r.account_hint || '—',
      // 账单没写收/付款方式、账户是从说明文字里猜出来的：页面要标出来，不能当真实账户展示
      guess_account_guessed: !!r.account_guessed,
      account_missing: !!r.account_hint && !accountExists(r.account_hint),
    };
    if (!r.neutral) return base;
    // 两端账户按账单语义推（与 importers.js 的 importRecords 同一份 neutralSides），
    // 预览必须把「从哪到哪」和状态写出来，否则方向记反了用户在预览里看不见。
    const sides = importer.neutralSides(r);
    if (!sides) {
      return { ...base, guess_from_account: '—', guess_to_account: '—', guess_to_status: 'skip' };
    }
    // 与入库同一口径：解析不出的那一侧只有理财产品账户、付款侧的代付卡会被自动新建，其余一律跳过
    const canCreate = (name, isFrom) =>
      importer.isAutoCreatableAccount(name) || (isFrom && r.not_own && importer.isForeignPayAccount(name));
    const fromId = sides.from ? resolveAcc(sides.from) : null;
    const fromNew = !fromId && canCreate(sides.from, true);
    let toId = null;
    let toName = sides.to[0] || '—';
    let toNew = false;
    for (const cand of sides.to) {
      const id = resolveAcc(cand);
      if (id) { toId = id; toName = cand; break; }
      if (importer.isAutoCreatableAccount(cand)) { toNew = true; toName = cand; break; }
    }
    let status = 'matched';
    if (!fromId && !fromNew) status = 'no-from'; // 付款账户推不出：提交时若选了默认账户会兜底入库，否则不入库
    else if (!toId && !toNew) status = 'unresolved';
    else if (fromId && toId && Number(toId) === Number(fromId)) status = 'same';
    else if (fromNew || toNew) status = 'new';
    return { ...base, guess_from_account: sides.from || '—', guess_to_account: toName, guess_to_status: status };
  };

  const sample = parsed.records.slice(0, 200).map(withGuess);

  const stat = { income: 0, expense: 0, transfer: 0, minDate: null, maxDate: null };
  // 扣掉重复行之后的合计：预览的「支出 / 收入合计」原来把已经在库里的行也算进去，
  // 重复导入同一份账单时页面显示「支出 8000 / 共 120 条」而实际入库 0 笔 0 元（旁边只提示了笔数）。
  const statNew = dupFlags ? { income: 0, expense: 0 } : null;
  parsed.records.forEach((r, i) => {
    const isDup = dupFlags ? !!dupFlags[i] : false;
    if (r.type === 'income') {
      stat.income += r.amount_cents;
      if (statNew && !isDup) statNew.income += r.amount_cents;
    } else if (r.type === 'transfer') {
      stat.transfer += r.amount_cents;
    } else {
      stat.expense += r.amount_cents;
      if (statNew && !isDup) statNew.expense += r.amount_cents;
    }
    if (!stat.minDate || r.txn_date < stat.minDate) stat.minDate = r.txn_date;
    if (!stat.maxDate || r.txn_date > stat.maxDate) stat.maxDate = r.txn_date;
  });
  // 转账行都在 neutralRecords 里（records 只含收支），不累加的话页面上那张「转账合计」卡片恒为 0
  for (const r of (parsed.neutralRecords || [])) {
    if (r.type === 'transfer') stat.transfer += r.amount_cents;
  }

  const neutralSample = (parsed.neutralRecords || []).slice(0, 20).map(withGuess);

  // 账单里没写付款账户的行：预览里先列出来，用户可以照着订单号去 App 的账单详情里查真实付款方式
  const noAccountAll = parsed.records.filter((r) => !r.account_hint);
  // 付款账户是猜的行：导入时照样入库（不能丢行），但要告诉用户有多少笔需要核对
  const guessedAccountCount = parsed.records.filter((r) => r.account_guessed).length;

  // 账单里出现「已停用」账户：提交时会自动恢复它（importers.js 的 reactivateArchived），预览必须先说 ——
  // 否则用户核对完点确认，账户悄悄回到账户总览与净资产里
  const willReactivate = [...new Set(
    parsed.records.concat(parsed.neutralRecords || [])
      .map((r) => r.account_hint)
      .filter((h) => h && !resolveAcc(h) && archivedNames.has(normName(h)))
  )];

  return {
    sample, neutralSample, stat, statNew,
    noAccount: noAccountAll.slice(0, 200), noAccountCount: noAccountAll.length,
    guessedAccountCount,
    willReactivate,
  };
}

module.exports = { buildImportPreview };
