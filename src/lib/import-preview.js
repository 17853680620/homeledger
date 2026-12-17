'use strict';
/**
 * 账单导入预览拼装：把 parseBill 的解析结果变成示例行与汇总。
 * 网页端预览（admin.js）用这一份。
 */
const { TXN_TYPE_MAP } = require('../db');
const ai = require('./ai');
const fd = require('./formdata');

/** 与 importers.js 的 NEUTRAL_FALLBACK_ACCOUNT 保持一致：猜不出对方账户时用的兜底名 */
const NEUTRAL_FALLBACK_ACCOUNT = '外部往来账户';

/**
 * @param {number} ledgerId 账本 id：建议分类按该账本的分类解析
 * @param {object} parsed parseBill 的返回值（已确认没有 error）
 * @returns {{sample: object[], neutralSample: object[], stat: {income:number, expense:number, transfer:number, minDate:?string, maxDate:?string}}}
 */
function buildImportPreview(ledgerId, parsed) {
  const cats = fd.flatCategories(ledgerId);
  const guessCat = (r) => {
    if (r.neutral) return '账户间转账（不计收支）';
    const kind = r.type === 'income' ? 'income' : 'expense';
    const direct = r.category_hint ? ai.resolveCategoryId(ledgerId, r.category_hint, kind) : null;
    if (direct) return cats.find((c) => Number(c.id) === Number(direct))?.path || r.category_hint;
    const kw = ai.classifyByKeywords(r.text);
    if (kw) {
      // 口径必须与 importers.js 的入库一致（分类不跨 kind）：预览显示收入分类、入库却落到支出兜底，就是所见非所得
      const cid = ai.resolveCategoryId(ledgerId, kw.category, kind);
      if (cid) return cats.find((c) => Number(c.id) === Number(cid))?.path || kw.category;
    }
    // 兜底也用与入库相同的解析（resolveCategoryId('其他支出') 命中的是父分类，写死「其他支出/其他」会对不上）
    const fb = ai.resolveCategoryId(ledgerId, kind === 'income' ? '其他收入' : '其他支出', kind);
    return (fb && cats.find((c) => Number(c.id) === Number(fb))?.path) || (kind === 'income' ? '其他收入' : '其他支出');
  };
  // 页面与工具看到的每一行都带类型中文名、建议分类与建议账户
  const withGuess = (r) => {
    const base = {
      ...r,
      type_label: TXN_TYPE_MAP[r.type]?.label || r.type,
      guess_category: guessCat(r),
      guess_account: r.account_hint || '—',
    };
    if (!r.neutral) return base;
    // 对方账户是猜的：预览里必须写出来并标明状态，否则猜错会把钱搬进错误账户而用户看不见。
    // 口径与 importers.js 的 importRecords 一致。
    const cpName = ai.guessAccountName(r.text) || NEUTRAL_FALLBACK_ACCOUNT;
    const fromId = r.account_hint ? ai.resolveAccountId(ledgerId, r.account_hint) : null;
    const toId = ai.resolveAccountId(ledgerId, cpName);
    let status = 'matched'; // 命中已有账户
    if (!toId) status = 'new'; // 没有同名账户：开自动创建会新建，不开则这条记为失败
    else if (fromId && Number(toId) === Number(fromId)) status = 'same'; // 与付款账户相同：入库时会跳过，否则钱凭空消失
    return { ...base, guess_to_account: cpName, guess_to_status: status };
  };

  const sample = parsed.records.slice(0, 200).map(withGuess);

  const stat = { income: 0, expense: 0, transfer: 0, minDate: null, maxDate: null };
  for (const r of parsed.records) {
    if (r.type === 'income') stat.income += r.amount_cents;
    else if (r.type === 'transfer') stat.transfer += r.amount_cents;
    else stat.expense += r.amount_cents;
    if (!stat.minDate || r.txn_date < stat.minDate) stat.minDate = r.txn_date;
    if (!stat.maxDate || r.txn_date > stat.maxDate) stat.maxDate = r.txn_date;
  }

  const neutralSample = (parsed.neutralRecords || []).slice(0, 20).map(withGuess);

  return { sample, neutralSample, stat };
}

module.exports = { buildImportPreview };
