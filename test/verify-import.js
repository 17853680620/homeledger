'use strict';
/**
 * 回归（HTTP 端到端）：账单导入
 *
 * 需先在 8099 起隔离实例（run-all.js 会自动做）：
 *   PORT=8099 HOST=127.0.0.1 DATA_DIR=<repo>/data-verify ADMIN_USER=admin ADMIN_PASSWORD=*** node server.js
 *
 * 覆盖：
 *   · 正常行按账户 / 金额 / 日期入库，账户余额与流水一致，币种按本位币记
 *   · 金额 ≤ 0（负数 / 0 / 解析不出）与日期无法识别（2026-13-45、完全解析不出）的行不入库，
 *     preview 的 invalid 计数正确
 *   · 没有账户列的通用 CSV：不给默认账户 → 全部 failed、不产生 account_id 为空的流水；
 *     给了默认账户 → 落到默认账户；默认账户不属于本账本 → 视为没给
 *   · 状态为「已退款」的行按 skipped 跳过
 *   · 「不计收支」行（收/支列为 /）：不勾选 include_neutral 不导入；勾选但对方账户与付款账户
 *     相同时不导入（不产生自转账）；两边是不同账户时记成转账
 *   · 不计收支行的两端语义：还款落到具体卡、缺付款方式不凭空记出处、「已到账」不当账户名、
 *     提现用交易对方当目标账户、泛指的「银行卡」不落到通用账户、转入余额的方向
 *   · 理财收益发放按收入记进产品账户；亲情卡 / 因公付记成支出但账户是代付卡（不动本人账户、不计入净资产）；
 *     卡号尾号匹配（账单「招商银行(5537)」对上账户「招商银行储蓄卡(5537)」）
 *   · 同一文件导入两次 → 第二次全部按重复跳过
 *
 * 运行：node test/verify-import.js
 */
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { requireAdminPassword, check, summary, makeClient, openDb, one, many, DATA_DIR } = require('./lib/harness');
const zlib = require('node:zlib');

const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = requireAdminPassword();

/** 内联构造 CSV（UTF-8），以 dataURL 形式上传，和页面上传走同一条路 */
const dataUrl = (csv) => 'data:text/csv;base64,' + Buffer.from(csv, 'utf8').toString('base64');
const csv = (...lines) => lines.join('\n');

/**
 * 构造一个最小 xlsx（共享字符串表 + 单工作表），用来验证微信那种「文件名 .csv、内容其实是 Excel」的账单。
 * 单元格：字符串走共享字符串表，数字直接写 <v>，{ inline: true } 走 inlineStr。
 */
function buildXlsx(rows) {
  const strings = [];
  const index = new Map();
  const sIdx = (s) => { if (!index.has(s)) { index.set(s, strings.length); strings.push(s); } return index.get(s); };
  const colLetter = (n) => { let s = ''; n += 1; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const rowXml = rows.map((cells, ri) => {
    const cs = cells.map((cell, ci) => {
      // rawRef：伪造一个真实 Excel 不会产生的列号（r="ZZZZZZZZ1"），用来验证解析器的列号闸门
      const ref = (cell && cell.rawRef) || `${colLetter(ci)}${ri + 1}`;
      if (cell === null || cell === undefined || cell === '') return `<c r="${ref}"/>`;
      if (typeof cell === 'number') return `<c r="${ref}"><v>${cell}</v></c>`;
      if (typeof cell === 'object' && cell.inline) return `<c r="${ref}" t="inlineStr"><is><t>${esc(cell.text)}</t></is></c>`;
      return `<c r="${ref}" t="s"><v>${sIdx(String(cell))}</v></c>`;
    }).join('');
    return `<row r="${ri + 1}">${cs}</row>`;
  }).join('');
  const shared = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${
    strings.map((s) => `<si><t>${esc(s)}</t></si>`).join('')}</sst>`;
  const sheet = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`;

  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of [['xl/sharedStrings.xml', Buffer.from(shared, 'utf8')], ['xl/worksheets/sheet1.xml', Buffer.from(sheet, 'utf8')]]) {
    const nameBuf = Buffer.from(name, 'utf8');
    const comp = zlib.deflateRawSync(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(0, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    parts.push(lh, nameBuf, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(0, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([ch, nameBuf]));
    offset += lh.length + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(2, 8); eocd.writeUInt16LE(2, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, eocd]);
}
const xlsxDataUrl = (buf) => 'data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,' + buf.toString('base64');

(async () => {
  console.log('\n=== 账单导入（HTTP 端到端）===\n');
  const admin = makeClient();
  await admin.get('/login');
  const login = await admin.login(ADMIN_USER, ADMIN_PW);
  if (!check('管理员登录', login.status === 200 && login.text.includes('总览'), `HTTP ${login.status}`)) {
    process.exit(summary('账单导入'));
  }

  const db = openDb();
  const ledgerId = Number(one(db, 'SELECT id FROM ledgers ORDER BY id LIMIT 1').id);
  const ledgerCurrency = String(one(db, 'SELECT currency FROM ledgers WHERE id = ?', ledgerId).currency).toUpperCase();
  const accId = (name, lid = ledgerId) => Number(one(db, 'SELECT id FROM accounts WHERE ledger_id = ? AND name = ?', lid, name).id);
  const balanceOf = (id) => Number(one(db, 'SELECT balance_cents AS b FROM accounts WHERE id = ?', id).b);
  const cnt = (sql, ...p) => Number(one(db, sql, ...p).c);
  const importCnt = () => cnt("SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND source = 'import' AND deleted_at IS NULL", ledgerId);

  const preview = async (text, fileName = 'bill.csv') => {
    const r = await admin.postJson('/api/import/preview', { dataUrl: dataUrl(text), fileName });
    return r.json || {};
  };
  const commit = async (token, o = {}) => {
    const r = await admin.postJson('/api/import/commit', {
      token,
      auto_create_account: o.autoCreate !== false,
      include_neutral: !!o.includeNeutral,
      default_account_id: o.defaultAccountId == null ? null : o.defaultAccountId,
    });
    return r.json || {};
  };
  /** 上传 + 提交：返回 preview 与 commit 两份响应，便于分别断言 */
  const run = async (text, o = {}) => {
    const p = await preview(text, o.fileName);
    if (!p.ok) return { preview: p, commit: null };
    return { preview: p, commit: await commit(p.token, o) };
  };
  /** 二进制（xlsx）版本：同样走页面那条上传链路 */
  const runBuf = async (buf, o = {}) => {
    const r = await admin.postJson('/api/import/preview', { dataUrl: xlsxDataUrl(buf), fileName: o.fileName || 'bill.xlsx' });
    const p = r.json || {};
    if (!p.ok) return { preview: p, commit: null };
    return { preview: p, commit: await commit(p.token, o) };
  };

  /* ------------------------------ 正常行入库 ------------------------------ */
  const csvOk = csv(
    '日期,收/支,金额,交易对方,收/付款方式,状态',
    '2026-05-01,支出,100.00,星巴克咖啡,支付宝,支付成功',
    '2026-05-02,收入,5000.00,某某公司,银行卡,支付成功'
  );
  const ok = await run(csvOk);
  check('预览：正常行解析出 2 条', ok.preview.ok && ok.preview.count === 2, JSON.stringify({ count: ok.preview.count, error: ok.preview.error }));
  check('预览：invalid 与 skipped 均为 0', ok.preview.invalid === 0 && ok.preview.skipped === 0, `invalid=${ok.preview.invalid} skipped=${ok.preview.skipped}`);
  check('预览：返回可选默认账户列表（id + name）',
    Array.isArray(ok.preview.accounts) && ok.preview.accounts.length > 0
    && ok.preview.accounts.every((a) => Number.isInteger(a.id) && typeof a.name === 'string')
    && ok.preview.accounts.some((a) => Number(a.id) === accId('支付宝') && a.name === '支付宝'),
    JSON.stringify(ok.preview.accounts && ok.preview.accounts.slice(0, 3)));
  check('提交：2 条全部导入', ok.commit && ok.commit.ok && ok.commit.imported === 2 && ok.commit.failed === 0, JSON.stringify(ok.commit));

  const expenseRow = one(db, "SELECT * FROM transactions WHERE ledger_id = ? AND merchant = '星巴克咖啡'", ledgerId);
  const incomeRow = one(db, "SELECT * FROM transactions WHERE ledger_id = ? AND merchant = '某某公司'", ledgerId);
  check('支出行按日期 / 金额 / 账户入库',
    expenseRow && expenseRow.type === 'expense' && Number(expenseRow.amount_base_cents) === 10000
    && expenseRow.txn_date === '2026-05-01' && Number(expenseRow.account_id) === accId('支付宝'),
    JSON.stringify(expenseRow && { t: expenseRow.type, c: expenseRow.amount_base_cents, d: expenseRow.txn_date, a: expenseRow.account_id }));
  check('收入行按日期 / 金额 / 账户入库',
    incomeRow && incomeRow.type === 'income' && Number(incomeRow.amount_base_cents) === 500000
    && incomeRow.txn_date === '2026-05-02' && Number(incomeRow.account_id) === accId('银行卡'),
    JSON.stringify(incomeRow && { t: incomeRow.type, c: incomeRow.amount_base_cents, d: incomeRow.txn_date, a: incomeRow.account_id }));
  check('币种按本位币记（不写死 CNY）',
    expenseRow && incomeRow && String(expenseRow.currency).toUpperCase() === ledgerCurrency
    && String(incomeRow.currency).toUpperCase() === ledgerCurrency,
    `${expenseRow && expenseRow.currency} / 账本币种 ${ledgerCurrency}`);
  check('账户余额随流水变化（支付宝 -100.00、银行卡 +5000.00）',
    balanceOf(accId('支付宝')) === -10000 && balanceOf(accId('银行卡')) === 500000,
    `支付宝 ${balanceOf(accId('支付宝'))} / 银行卡 ${balanceOf(accId('银行卡'))}`);

  /** 账户余额 = 初始余额 + 流水净额（按本套件造出的三种类型核算） */
  const balanceMatchesLedger = () => {
    const rows = many(db, 'SELECT type, amount_base_cents, account_id, to_account_id FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL', ledgerId);
    const delta = new Map();
    const add = (id, v) => { if (id) delta.set(Number(id), (delta.get(Number(id)) || 0) + v); };
    for (const t of rows) {
      const a = Number(t.amount_base_cents);
      if (t.type === 'transfer') { add(t.account_id, -a); add(t.to_account_id, a); }
      else if (t.type === 'income') add(t.account_id, a);
      else add(t.account_id, -a);
    }
    return many(db, 'SELECT id, initial_cents, balance_cents FROM accounts WHERE ledger_id = ?', ledgerId)
      .every((acc) => Number(acc.balance_cents) === Number(acc.initial_cents) + (delta.get(Number(acc.id)) || 0));
  };
  check('余额与流水一致（全部账户）', balanceMatchesLedger());

  /* ------------------------- 金额 / 日期无法识别的行 ------------------------- */
  const csvDirty = csv(
    '日期,收/支,金额,交易对方,收/付款方式,状态',
    '2026-05-03,支出,-100.00,负数金额行,支付宝,支付成功',
    '2026-05-03,支出,0.00,零金额行,支付宝,支付成功',
    '2026-05-03,支出,abc,金额无法解析行,支付宝,支付成功',
    '2026-13-45,支出,20.00,非法日期行,支付宝,支付成功',
    '昨天,支出,30.00,日期无法解析行,支付宝,支付成功'
  );
  const before = importCnt();
  const dirty = await run(csvDirty);
  check('预览：5 条脏数据全部计入 invalid', dirty.preview.ok && dirty.preview.invalid === 5, `invalid=${dirty.preview.invalid}`);
  check('预览：脏数据不进 records，也不算按状态跳过', dirty.preview.count === 0 && dirty.preview.skipped === 0, `count=${dirty.preview.count} skipped=${dirty.preview.skipped}`);
  check('提交：脏数据一条都不导入', dirty.commit && dirty.commit.imported === 0 && dirty.commit.failed === 0, JSON.stringify(dirty.commit));
  check('库里没有新增流水（负数 / 0 / 非法日期都没进）', importCnt() === before, `${before} → ${importCnt()}`);
  check('库里没有非正金额的流水',
    cnt('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL AND amount_base_cents <= 0', ledgerId) === 0);
  check('没有把无法识别的日期记成今天',
    cnt("SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND merchant IN ('非法日期行','日期无法解析行')", ledgerId) === 0);

  /* ------------------------------ 状态处理 ------------------------------ */
  // 这份 CSV 因为收/付款方式写了「支付宝」被识别成支付宝来源：退款行配不到同额「交易关闭」，
  // 说明钱确实退回来了 → 按收入入库（与「退款不冲减原支出」口径一致）
  const csvStatus = csv(
    '日期,收/支,金额,交易对方,收/付款方式,状态',
    '2026-05-04,支出,88.00,已退款行,支付宝,已退款',
    '2026-05-04,支出,66.00,状态正常行,支付宝,支付成功'
  );
  const status = await run(csvStatus);
  check('预览：未配到交易关闭的退款行不跳过', status.preview.ok && status.preview.skipped === 0 && status.preview.count === 2, JSON.stringify({ s: status.preview.skipped, c: status.preview.count }));
  check('提交：两条都导入', status.commit && status.commit.imported === 2 && status.commit.skipped === 0, JSON.stringify(status.commit));
  const refundRow = one(db, "SELECT type FROM transactions WHERE ledger_id = ? AND merchant = '已退款行'", ledgerId);
  check('退款行按收入入库', refundRow && refundRow.type === 'income', JSON.stringify(refundRow));

  /* --------------------------- 没有账户列的通用 CSV --------------------------- */
  const csvNoAcc = csv(
    '日期,收/支,金额,交易对方,状态',
    '2026-06-01,支出,10.00,便利店甲,支付成功',
    '2026-06-02,支出,20.00,便利店乙,支付成功'
  );
  const noAcc = await run(csvNoAcc, { autoCreate: false });
  check('预览：没有账户列时照常解析出 2 条', noAcc.preview.ok && noAcc.preview.count === 2, `count=${noAcc.preview.count}`);
  check('不给默认账户：全部 failed、一条都不导入', noAcc.commit && noAcc.commit.imported === 0 && noAcc.commit.failed === 2, JSON.stringify(noAcc.commit));
  check('导入历史写明「未能匹配支付账户」',
    noAcc.commit && String(one(db, 'SELECT message FROM import_jobs WHERE id = ?', noAcc.commit.jobId).message || '').includes('2 条未能匹配支付账户，未导入'),
    noAcc.commit && String(one(db, 'SELECT message FROM import_jobs WHERE id = ?', noAcc.commit.jobId).message));
  check('没有产生 account_id 为空的流水',
    cnt('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL AND account_id IS NULL', ledgerId) === 0);

  // 没写付款账户的行：预览先单独列出来，导入失败时带上订单号返回——只报条数的话用户没法照着去账单详情里查
  const csvNoPay = csv(
    '交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号',
    '2026-06-05 10:00:00,信用借还,徽商银行,信用卡还款,不计收支,100.00,,还款成功,NP1',
    '2026-06-06 10:00:00,餐饮美食,某小店,午饭,支出,25.00,,支付成功,NP2'
  );
  const noPay = await run(csvNoPay, { autoCreate: false, includeNeutral: true });
  check('预览：没写付款账户的行单独列出（带订单号）',
    noPay.preview.ok && noPay.preview.noAccountCount === 1
      && noPay.preview.noAccount[0].order_no === 'NP2' && noPay.preview.noAccount[0].amount_cents === 2500,
    JSON.stringify(noPay.preview.noAccount));
  check('导入失败时返回失败明细（日期 / 金额 / 订单号 / 原因）',
    noPay.commit && noPay.commit.failed === 2 && (noPay.commit.failedRows || []).length === 2
      && noPay.commit.failedRows.every((r) => r.order_no && r.reason && r.txn_date),
    JSON.stringify(noPay.commit && noPay.commit.failedRows));

  const withDefault = await run(csvNoAcc, { autoCreate: false, defaultAccountId: accId('银行卡') });
  check('给了默认账户：2 条全部落到默认账户', withDefault.commit && withDefault.commit.imported === 2 && withDefault.commit.failed === 0, JSON.stringify(withDefault.commit));
  check('默认账户下的流水与余额正确',
    cnt("SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND merchant IN ('便利店甲','便利店乙') AND account_id = ?", ledgerId, accId('银行卡')) === 2
    && balanceOf(accId('银行卡')) === 500000 - 3000,
    `银行卡 ${balanceOf(accId('银行卡'))}`);
  // 兜底必须留痕：账户是默认账户顶上的，导入结果里要计数、流水上要打标，否则用户无从核对
  check('默认账户兜底的行被计数并写进导入结果',
    withDefault.commit && withDefault.commit.fallbackAccounts === 2
      && (withDefault.commit.warnings || []).some((w) => /默认账户兜底/.test(String(w))),
    JSON.stringify({ f: withDefault.commit && withDefault.commit.fallbackAccounts, w: withDefault.commit && withDefault.commit.warnings }));
  check('兜底行的流水带上 account_guessed 标记',
    cnt("SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND merchant IN ('便利店甲','便利店乙') AND json_extract(ai_json, '$.account_guessed') = 1", ledgerId) === 2,
    `打标行数 ${cnt("SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND merchant IN ('便利店甲','便利店乙') AND json_extract(ai_json, '$.account_guessed') = 1", ledgerId)}`);

  // 默认账户不属于本账本：新建一个账本取它的账户 id，再切回本账本提交
  const created = await admin.post('/ledgers', { name: '导入隔离账本', kind: 'personal' });
  const otherLedgerId = Number(one(db, 'SELECT id FROM ledgers ORDER BY id DESC LIMIT 1').id);
  const foreignAccId = Number(one(db, 'SELECT id FROM accounts WHERE ledger_id = ? ORDER BY id LIMIT 1', otherLedgerId).id);
  await admin.post('/ledgers/switch', { ledger_id: ledgerId, back: '/import' });
  check('测试用第二账本已创建', created.status === 200 && otherLedgerId !== ledgerId && foreignAccId > 0, `账本 ${otherLedgerId} 账户 ${foreignAccId}`);
  const csvForeign = csv(
    '日期,收/支,金额,交易对方,状态',
    '2026-06-03,支出,30.00,便利店丙,支付成功',
    '2026-06-04,支出,40.00,便利店丁,支付成功'
  );
  const foreign = await run(csvForeign, { autoCreate: false, defaultAccountId: foreignAccId });
  // 现在直接拒绝并说明：原来静默按「没给」处理，所有行 failed，用户看不出是参数问题（开放 API 侧早就拒非整数 / 查不到）
  check('默认账户属于别的账本：直接拒绝并说明原因（不再静默按「没给」处理）',
    foreign.commit && foreign.commit.ok === false && /不属于当前账本/.test(String(foreign.commit.error || '')), JSON.stringify(foreign.commit));
  check('没有流水挂到别的账本的账户上',
    cnt('SELECT COUNT(*) AS c FROM transactions WHERE account_id = ?', foreignAccId) === 0
    && cnt("SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND merchant IN ('便利店丙','便利店丁')", ledgerId) === 0);

  /* ------------------------------ 不计收支行 ------------------------------ */
  const csvNeutral = csv(
    '日期,收/支,金额,交易对方,商品说明,收/付款方式,状态',
    '2026-07-01,/,500.00,零钱提现,提现到银行卡,支付宝,支付成功'
  );
  const neutralOff = await run(csvNeutral, { autoCreate: false });
  check('预览：「不计收支」行单独计数、不进 records', neutralOff.preview.ok && neutralOff.preview.neutralCount === 1 && neutralOff.preview.count === 0, JSON.stringify({ n: neutralOff.preview.neutralCount, c: neutralOff.preview.count }));
  check('不勾选 include_neutral：不导入', neutralOff.commit && neutralOff.commit.imported === 0, JSON.stringify(neutralOff.commit));
  check('库里没有这条转账',
    cnt("SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND merchant = '零钱提现'", ledgerId) === 0);
  // 对方账户是猜的：预览必须把「猜成哪个账户」和状态写出来，否则猜错用户看不见
  const nRow = (neutralOff.preview.neutralSample || [])[0] || {};
  check('预览：标出猜出来的对方账户与状态',
    nRow.guess_to_account === '银行卡' && nRow.guess_to_status === 'matched',
    JSON.stringify({ to: nRow.guess_to_account, status: nRow.guess_to_status }));

  const neutralOn = await run(csvNeutral, { autoCreate: false, includeNeutral: true });
  check('勾选 include_neutral 且两边账户不同：记成转账', neutralOn.commit && neutralOn.commit.imported === 1 && neutralOn.commit.failed === 0, JSON.stringify(neutralOn.commit));
  const transfer = one(db, "SELECT * FROM transactions WHERE ledger_id = ? AND merchant = '零钱提现'", ledgerId);
  check('转账两边账户正确（支付宝 → 银行卡）',
    transfer && transfer.type === 'transfer' && Number(transfer.account_id) === accId('支付宝')
    && Number(transfer.to_account_id) === accId('银行卡'),
    JSON.stringify(transfer && { t: transfer.type, a: transfer.account_id, to: transfer.to_account_id }));

  // 理财产品转出：两端按账单语义推（产品账户 → 收/付款方式），不再靠文字猜
  const csvProduct = csv(
    '日期,收/支,金额,交易对方,商品说明,收/付款方式,状态',
    '2026-07-02,/,300.00,余额宝,余额宝-转出到支付宝,支付宝,支付成功'
  );
  const prod = await run(csvProduct, { includeNeutral: true });
  const prodRow = one(db, "SELECT * FROM transactions WHERE ledger_id = ? AND merchant = '余额宝'", ledgerId);
  check('理财转出：按语义记成「余额宝 → 支付宝」转账',
    prod.commit && prod.commit.imported === 1 && prodRow && prodRow.type === 'transfer'
      && Number(prodRow.to_account_id) === accId('支付宝'),
    JSON.stringify({ commit: prod.commit, row: prodRow && { a: prodRow.account_id, to: prodRow.to_account_id } }));

  // 两端推出来是同一个账户（X→X 两边抵消）时不能入库
  const csvSelf = csv(
    '日期,收/支,金额,交易对方,商品说明,收/付款方式,状态',
    '2026-07-03,/,200.00,支付宝提现,支付宝余额提现,支付宝,支付成功'
  );
  const self = await run(csvSelf, { includeNeutral: true });
  check('两端账户相同：不导入、记为失败', self.commit && self.commit.imported === 0 && self.commit.failed === 1, JSON.stringify(self.commit));
  check('库里没有自转账（转出账户 = 转入账户）',
    cnt('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL AND to_account_id IS NOT NULL AND to_account_id = account_id', ledgerId) === 0);
  check('余额与流水仍一致（全部账户）', balanceMatchesLedger());

  /* ------------------------------ 分类不跨收支类型 ------------------------------ */
  // 支出行文字里带「退款」：关键词表命中的是收入分类，但账单自带方向是支出 → 分类必须留在支出里
  const csvKind = csv(
    '日期,收/支,金额,交易对方,收/付款方式,状态',
    '2026-08-01,支出,20.00,滴滴退款,支付宝,支付成功'
  );
  const kindRun = await run(csvKind);
  const kindRow = one(db, "SELECT t.type, c.kind AS cat_kind FROM transactions t LEFT JOIN categories c ON c.id = t.category_id WHERE t.ledger_id = ? AND t.merchant = '滴滴退款'", ledgerId);
  check('支出行带「退款」字样：导入成功且分类仍是支出类',
    kindRun.commit && kindRun.commit.imported === 1 && kindRow && kindRow.type === 'expense' && kindRow.cat_kind === 'expense',
    JSON.stringify(kindRun.commit) + ' ' + JSON.stringify(kindRow));
  check('余额与流水仍一致（全部账户）', balanceMatchesLedger());
  const kindGuess = kindRun.preview.sample?.[0]?.guess_category || '';
  const kindPath = one(db, "SELECT CASE WHEN p.id IS NULL THEN c.name ELSE p.name || '/' || c.name END AS path FROM transactions t JOIN categories c ON c.id = t.category_id LEFT JOIN categories p ON p.id = c.parent_id WHERE t.ledger_id = ? AND t.merchant = '滴滴退款'", ledgerId)?.path;
  check('预览给出的建议分类与实际入库一致', !!kindGuess && kindGuess === kindPath, `预览 ${kindGuess} / 入库 ${kindPath}`);

  /* ------------------------------ Excel（xlsx）账单 ------------------------------ */
  // 微信「下载账单」给的就是 Excel；表头前还有几行说明
  const serial = Date.UTC(2026, 10, 14, 8, 0, 0) / 86400000 + 25569; // 2026-11-14 08:00 的 Excel 序列值
  const xlsxBuf = buildXlsx([
    ['微信支付账单明细'],
    ['起始时间：[2026-11-01 00:00:00] 终止时间：[2026-11-30 23:59:59]'],
    [],
    ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)', '支付方式', '当前状态', '交易单号', '商户单号', '备注'],
    ['2026-11-20 12:30:08', '商户消费', '老乡鸡', '午餐', '支出', '35.50', '零钱', '支付成功', 'X1', 'MX1', ''],
    [serial, '商户消费', '星巴克', '咖啡', '支出', 38, '零钱', '支付成功', 'X2', 'MX2', ''],
    ['2026-11-18 09:12:00', '商户消费', '滴滴出行', '快车', '支出', '23.80', '建设银行储蓄卡(1234)&红包', '支付成功', 'X3', 'MX3', ''],
    ['2026-11-15 18:00:00', '退款', '某商家', '退款-商品', '收入', '99.00', '零钱', '已退款', 'X4', 'MX4', ''],
  ]);
  const xl = await runBuf(xlsxBuf, { fileName: '微信支付账单流水文件.csv' });
  // 微信的退款行按新规则入库（成对出现，净额才对），不再跳过
  check('xlsx：能识别表头并给出预览', xl.preview.ok && xl.preview.count === 4, JSON.stringify({ count: xl.preview.count, error: xl.preview.error }));
  check('xlsx：退款行不跳过（微信规则）', xl.preview.ok && xl.preview.skipped === 0, `skipped=${xl.preview.skipped}`);
  check('xlsx：提交后 4 条入库', xl.commit && xl.commit.ok && xl.commit.imported === 4, JSON.stringify(xl.commit));
  const serialRow = one(db, "SELECT * FROM transactions WHERE ledger_id = ? AND merchant = '星巴克'", ledgerId);
  check('xlsx：日期序列值还原成正确日期',
    serialRow && serialRow.txn_date === '2026-11-14' && Number(serialRow.amount_base_cents) === 3800,
    JSON.stringify(serialRow && { d: serialRow.txn_date, c: serialRow.amount_base_cents }));

  // 列号闸门：一个 r="ZZZZZZZZ1" 的单元格就是 2e11 列，解析器按列号补空会把单线程进程撑爆。
  // 真实 Excel 的列上限是 XFD（16384），越界必须当场拒，而不是把整个服务拖死。
  const evilBuf = buildXlsx([
    ['交易时间', '金额(元)'],
    [{ rawRef: 'ZZZZZZZZ1', inline: true, text: 'x' }],
  ]);
  const evil = await runBuf(evilBuf, { fileName: 'evil.xlsx' });
  check('xlsx：列号越界被拒（不是把进程撑爆）',
    evil.preview && evil.preview.ok === false && /列号越界/.test(String(evil.preview.error || '')),
    JSON.stringify(evil.preview).slice(0, 200));
  const ampRow = one(db, "SELECT t.txn_date, a.name AS acc FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.ledger_id = ? AND t.merchant = '滴滴出行'", ledgerId);
  // 用「建设银行储蓄卡(1234)&红包」：这个串不会模糊命中账本里已有的账户，会真的新建一个
  check('xlsx：账户名只取主支付工具（去掉 & 优惠部分）',
    ampRow && ampRow.acc === '建设银行储蓄卡(1234)', JSON.stringify(ampRow));
  check('余额与流水仍一致（全部账户）', balanceMatchesLedger());

  /* ------------------------------ 重复导入 ------------------------------ */
  const beforeAgain = importCnt();
  const again = await run(csvOk);
  check('同一文件第二次导入：全部按重复跳过', again.commit && again.commit.imported === 0 && again.commit.skipped === 2, JSON.stringify(again.commit));
  check('重复导入没有新增流水', importCnt() === beforeAgain, `${beforeAgain} → ${importCnt()}`);

  /* ------------------------------ 退款语义（按平台） ------------------------------ */
  // 微信：退款是「原支付 + 退款行」成对出现，两行都是真实资金往来，必须都入库
  //   —— 全额退款两行净额 0；部分退款只跳两行会把净支出整个丢掉；「对方已退还」同理
  const csvWechatRefund = csv(
    '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号',
    '2026-06-01 10:00:00,商户消费,某店,商品,支出,100.00,微信钱包,已退款(¥30.00),WR1',
    '2026-06-02 10:00:00,商户消费-退款,某店,退款,收入,30.00,微信钱包,已退款¥30.00,WR2',
    '2026-06-03 10:00:00,转账,某人,转账,支出,50.00,微信钱包,对方已退还,WR3',
    '2026-06-04 10:00:00,转账-退款,某人,退款,收入,50.00,微信钱包,已全额退款,WR4'
  );
  const wxRefund = await run(csvWechatRefund, { autoCreate: false });
  check('微信：退款两行都入库（不跳过）',
    wxRefund.preview.ok && wxRefund.preview.count === 4 && wxRefund.preview.skipped === 0,
    JSON.stringify({ count: wxRefund.preview.count, skipped: wxRefund.preview.skipped, error: wxRefund.preview.error }));
  const wxRows = many(db, "SELECT type, amount_base_cents FROM transactions WHERE ledger_id = ? AND source = 'import' AND merchant IN ('某店','某人')", ledgerId);
  const wxExpense = wxRows.filter((r) => r.type === 'expense').reduce((s, r) => s + Number(r.amount_base_cents), 0);
  const wxIncome = wxRows.filter((r) => r.type === 'income').reduce((s, r) => s + Number(r.amount_base_cents), 0);
  check('微信：部分退款净额 = 支出 150 − 收入 80', wxExpense === 15000 && wxIncome === 8000, `支出 ${wxExpense} / 收入 ${wxIncome}`);

  // 支付宝：退款是「原支付交易关闭 + 一行不计收支的退款行」
  //   配到同额交易关闭 → 两行都不入库（钱没动）；配不到 → 钱确实退回来了，按收入记
  const csvAlipayRefund = csv(
    '交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号',
    '2026-07-01 10:00:00,服饰装扮,某店,商品,支出,200.00,支付宝,交易关闭,AR1',
    '2026-07-02 10:00:00,退款,某店,退款,不计收支,200.00,支付宝,退款成功,AR2',
    '2026-07-03 10:00:00,退款,另一店,退款,不计收支,88.00,支付宝,退款成功,AR3'
  );
  const alRefund = await run(csvAlipayRefund, { autoCreate: false });
  check('支付宝：配到交易关闭的退款两行都不入库',
    alRefund.preview.ok && alRefund.preview.skipped === 2 && alRefund.preview.count === 1,
    JSON.stringify({ count: alRefund.preview.count, skipped: alRefund.preview.skipped, error: alRefund.preview.error }));
  const alRefundRow = one(db, "SELECT type, amount_base_cents, txn_date FROM transactions WHERE ledger_id = ? AND source = 'import' AND txn_date = '2026-07-03'", ledgerId);
  check('支付宝：没配到交易关闭的退款按收入入库',
    alRefundRow && alRefundRow.type === 'income' && Number(alRefundRow.amount_base_cents) === 8800,
    JSON.stringify(alRefundRow));

  /* ------------------------------ 优惠名不是账户 ------------------------------ */
  // 「收/付款方式」整串是优惠名时不能当账户名，否则导入一次就建出一堆垃圾账户
  const csvDiscount = csv(
    '日期,收/支,金额,交易对方,收/付款方式,状态',
    '2026-08-01,支出,12.34,优惠测试店,数字人民币立减,支付成功',
    '2026-08-02,支出,56.78,优惠测试店,招商银行信用卡(8207)&碰一下立减,支付成功'
  );
  const disc = await run(csvDiscount, { autoCreate: true, defaultAccountId: accId('支付宝') });
  const discDefault = one(db, "SELECT account_id FROM transactions WHERE ledger_id = ? AND merchant = '优惠测试店' AND amount_cents = 1234", ledgerId);
  check('优惠名不当账户：纯优惠行落到默认账户、不新建垃圾账户',
    disc.commit && disc.commit.imported === 2 && (disc.commit.createdAccounts || []).length === 0
      && discDefault && Number(discDefault.account_id) === accId('支付宝')
      && cnt("SELECT COUNT(*) AS c FROM accounts WHERE ledger_id = ? AND name LIKE '%立减%'", ledgerId) === 0,
    JSON.stringify({ created: disc.commit.createdAccounts, acc: discDefault && discDefault.account_id }));

  /* ------------------------------ 账户解析：精确匹配优先 ------------------------------ */
  // 通用账户「信用卡」是「中国银行信用卡(4773)」的子串：按遍历顺序先命中就会把具体卡的流水全抢走
  await admin.post('/accounts', { name: '中国银行信用卡(4773)', type: 'credit' });
  const specificId = Number(one(db, "SELECT id FROM accounts WHERE ledger_id = ? AND name = '中国银行信用卡(4773)'", ledgerId).id);
  const genericId = accId('信用卡');
  const csvCard = csv(
    '日期,收/支,金额,交易对方,收/付款方式,状态',
    '2026-09-01,支出,66.00,具体卡测试,中国银行信用卡(4773),支付成功'
  );
  const cardRun = await run(csvCard, { autoCreate: false });
  const cardRow = one(db, "SELECT account_id FROM transactions WHERE ledger_id = ? AND merchant = '具体卡测试'", ledgerId);
  check('账户解析：精确匹配优先于通用账户',
    cardRun.commit && cardRun.commit.imported === 1 && cardRow && Number(cardRow.account_id) === specificId
      && specificId !== genericId,
    JSON.stringify({ row: cardRow && cardRow.account_id, specificId, genericId }));

  /* ------------------------------ 不计收支行的两端语义（回归） ------------------------------ */
  // 真实全年账单里踩到的坑：两端推错方向、凭空建垃圾账户、还款记到通用账户上
  await admin.post('/accounts', { name: '招商银行储蓄卡(5537)', type: 'debit' });

  // 1) 还款：欠款账户必须落到具体卡；收/付款方式为空或只写优惠名时不能从文字里猜一个出处
  const csvRepay = csv(
    '交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号',
    '2026-10-02 10:00:00,信用借还,中国银行,信用卡还款,不计收支,100.00,招商银行储蓄卡(5537),还款成功,R1',
    '2026-10-03 10:00:00,信用借还,徽商银行,信用卡还款,不计收支,200.00,,还款成功,R2',
    '2026-10-04 10:00:00,信用借还,徽商银行,信用卡还款,不计收支,300.00,服务费减免,还款成功,R3'
  );
  const repay = await run(csvRepay, { autoCreate: false, includeNeutral: true });
  const repayRow = one(db, "SELECT account_id, to_account_id FROM transactions WHERE ledger_id = ? AND txn_date = '2026-10-02'", ledgerId);
  check('还款：欠款账户落到具体卡，不被通用「信用卡」接走',
    repay.commit && repay.commit.imported === 1 && repay.commit.failed === 2
      && repayRow && Number(repayRow.account_id) === accId('招商银行储蓄卡(5537)')
      && Number(repayRow.to_account_id) === specificId,
    JSON.stringify({ commit: repay.commit, row: repayRow }));
  check('还款缺付款方式：不凭空记成从通用信用卡转出',
    cnt("SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND txn_date IN ('2026-10-03','2026-10-04')", ledgerId) === 0);

  // 2) 微信「零钱提现」：说明里的「提现已到账」是状态，当成目标账户会建出一个叫「账」的账户
  const csvWithdraw = csv(
    '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号',
    '2026-10-05 10:00:00,零钱提现,招商银行(5537),/,/,20.54,招商银行储蓄卡(5537),提现已到账,W1'
  );
  const wd = await run(csvWithdraw, { autoCreate: true, includeNeutral: true });
  const wdRow = one(db, "SELECT account_id, to_account_id FROM transactions WHERE ledger_id = ? AND txn_date = '2026-10-05'", ledgerId);
  check('微信零钱提现：「已到账」不当账户名，不新建垃圾账户',
    wd.commit && wd.commit.imported === 1 && (wd.commit.createdAccounts || []).length === 0
      && cnt("SELECT COUNT(*) AS c FROM accounts WHERE ledger_id = ? AND name = '账'", ledgerId) === 0,
    JSON.stringify(wd.commit));
  check('微信零钱提现：微信钱包 → 收/付款方式那张卡',
    wdRow && Number(wdRow.account_id) === accId('微信钱包') && Number(wdRow.to_account_id) === accId('招商银行储蓄卡(5537)'),
    JSON.stringify(wdRow));

  // 3) 理财收益发放是收入不是转账：记成转账会把钱从产品账户里搬出去，方向正好相反
  const csvYield = csv(
    '交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号',
    '2026-10-06 10:00:00,投资理财,万家日日薪货币A类,余额宝-2026.10.05-收益发放,不计收支,0.02,余额宝,交易成功,Y1'
  );
  const yld = await run(csvYield, { autoCreate: true });
  const yldRow = one(db, "SELECT type, account_id FROM transactions WHERE ledger_id = ? AND txn_date = '2026-10-06'", ledgerId);
  check('理财收益发放：按收入记进产品账户（不勾选不计收支也导入）',
    yld.commit && yld.commit.imported === 1 && yldRow && yldRow.type === 'income'
      && Number(yldRow.account_id) === accId('余额宝'),
    JSON.stringify({ commit: yld.commit, row: yldRow }));

  // 4) 提现-实时提现：交易对方就是那家银行，目标账户按储蓄卡解析
  const csvCashOut = csv(
    '交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号',
    '2026-10-07 10:00:00,账户存取,招商银行,提现-实时提现,不计收支,112.63,余额,交易成功,T1'
  );
  const co = await run(csvCashOut, { autoCreate: false, includeNeutral: true });
  const coRow = one(db, "SELECT account_id, to_account_id FROM transactions WHERE ledger_id = ? AND txn_date = '2026-10-07'", ledgerId);
  check('提现-实时提现：支付宝余额 → 交易对方那家银行的储蓄卡',
    co.commit && co.commit.imported === 1 && coRow && Number(coRow.account_id) === accId('支付宝')
      && Number(coRow.to_account_id) === accId('招商银行储蓄卡(5537)'),
    JSON.stringify({ commit: co.commit, row: coRow }));

  // 5) 理财转出到银行卡：「银行卡」只是泛指，真正收到钱的是收/付款方式里那张卡
  const csvToCard = csv(
    '交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号',
    '2026-10-08 10:00:00,投资理财,余额宝,余额宝-转出到银行卡,不计收支,500.00,招商银行储蓄卡(5537),交易成功,P1'
  );
  const tc = await run(csvToCard, { autoCreate: true, includeNeutral: true });
  const tcRow = one(db, "SELECT account_id, to_account_id FROM transactions WHERE ledger_id = ? AND txn_date = '2026-10-08'", ledgerId);
  check('理财转出到银行卡：泛指的「银行卡」不落到通用账户，记到收/付款方式那张卡',
    tc.commit && tc.commit.imported === 1
      && tcRow && Number(tcRow.account_id) === accId('余额宝')
      && Number(tcRow.to_account_id) === accId('招商银行储蓄卡(5537)'),
    JSON.stringify({ commit: tc.commit, row: tcRow }));

  // 6) 微信还款：对方已经写明卡种，不能再拼一个「信用卡」拼成对不上账户的怪名字
  const csvWxRepay = csv(
    '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号',
    '2026-10-09 10:00:00,信用卡还款,中国银行信用卡还款,/,/,57.10,招商银行储蓄卡(5537),支付成功,WR1'
  );
  const wxRepay = await run(csvWxRepay, { autoCreate: false, includeNeutral: true });
  const wxRepayRow = one(db, "SELECT account_id, to_account_id FROM transactions WHERE ledger_id = ? AND txn_date = '2026-10-09'", ledgerId);
  check('微信还款：对方已写明卡种时不再重复拼「信用卡」，欠款账户落到具体卡',
    wxRepay.commit && wxRepay.commit.imported === 1 && wxRepayRow
      && Number(wxRepayRow.account_id) === accId('招商银行储蓄卡(5537)')
      && Number(wxRepayRow.to_account_id) === specificId,
    JSON.stringify({ commit: wxRepay.commit, row: wxRepayRow }));
  check('余额与流水仍一致（全部账户）', balanceMatchesLedger());

  // 默认账户兜底的三条边界：只缺一侧才兜底、两端都推不出不兜底、兜底后同一账户不入库。
  // 这段行为 12-22 就在了，但测试里从没同时给过「默认账户 + 不计收支」，等于一直没被守住。
  const csvOneSide = csv(
    '交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号',
    '2026-11-20 10:00:00,投资理财,余额宝,余额宝-转出到银行卡,不计收支,300.00,,交易成功,FB1'
  );
  const fbOne = await run(csvOneSide, { autoCreate: false, includeNeutral: true, defaultAccountId: accId('支付宝') });
  // 按订单号取行：夹具里 2026-11-20 已经有别的流水，只按日期取会拿到别人的行
  const fbOneRow = one(db, "SELECT account_id, to_account_id, ai_json FROM transactions WHERE ledger_id = ? AND json_extract(ai_json, '$.order_no') = 'FB1'", ledgerId);
  check('只缺一侧：缺的那侧用默认账户兜底，另一侧仍按账单语义',
    fbOne.commit && fbOne.commit.imported === 1 && fbOne.commit.failed === 0 && fbOneRow
      && Number(fbOneRow.account_id) === accId('余额宝') && Number(fbOneRow.to_account_id) === accId('支付宝'),
    JSON.stringify({ commit: fbOne.commit, row: fbOneRow }));
  check('只缺一侧的兜底被计数并写进导入结果',
    fbOne.commit && fbOne.commit.fallbackAccounts === 1
      && (fbOne.commit.warnings || []).some((w) => /默认账户兜底/.test(String(w))),
    JSON.stringify({ f: fbOne.commit && fbOne.commit.fallbackAccounts, w: fbOne.commit && fbOne.commit.warnings }));

  // 打标要单独验：上一行的说明文字里有「余额宝」，解析层本来就会猜出账户、已经带 account_guessed，
  // 去掉兜底打标也看不出来。这一行说明文字里没有任何账户关键词，标记只能来自兜底本身。
  const csvNoKeyword = csv(
    '交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号',
    '2026-11-24 10:00:00,信用借还,中国银行,还款,不计收支,100.00,,还款成功,FB5'
  );
  const fbMark = await run(csvNoKeyword, { autoCreate: false, includeNeutral: true, defaultAccountId: accId('支付宝') });
  const fbMarkRow = one(db, "SELECT account_id, to_account_id, ai_json FROM transactions WHERE ledger_id = ? AND json_extract(ai_json, '$.order_no') = 'FB5'", ledgerId);
  check('兜底行必须打 account_guessed 标记（说明文字里没有账户关键词时也一样）',
    fbMark.commit && fbMark.commit.imported === 1 && fbMark.commit.fallbackAccounts === 1 && fbMarkRow
      && Number(fbMarkRow.account_id) === accId('支付宝') && Number(fbMarkRow.to_account_id) === specificId
      && JSON.parse(fbMarkRow.ai_json).account_guessed === true,
    JSON.stringify({ commit: fbMark.commit, row: fbMarkRow }));

  // 两端都推不出：给了默认账户也不能兜底（方向记反比不记更糟）。
  // 「推不出两端」这条直接返回；另一条走到底：付款方式为空、欠款账户候选也为空，两侧都是 null。
  const csvNoSides = csv(
    '交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号',
    '2026-11-21 10:00:00,其他,某人,转账,不计收支,100.00,,交易成功,FB2'
  );
  const fbNoSides = await run(csvNoSides, { autoCreate: false, includeNeutral: true, defaultAccountId: accId('支付宝') });
  check('推不出两端账户：默认账户不兜底、不计数',
    fbNoSides.commit && fbNoSides.commit.imported === 0 && fbNoSides.commit.failed === 1
      && fbNoSides.commit.fallbackAccounts === 0
      && (fbNoSides.commit.failedRows || []).some((r) => r.order_no === 'FB2'),
    JSON.stringify(fbNoSides.commit));

  const csvBothNull = csv(
    '交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号',
    '2026-11-23 10:00:00,信用借还,还款,信用卡还款,不计收支,100.00,,还款成功,FB4'
  );
  const fbBoth = await run(csvBothNull, { autoCreate: false, includeNeutral: true, defaultAccountId: accId('支付宝') });
  check('两侧都解析不出来：默认账户不兜底',
    fbBoth.commit && fbBoth.commit.imported === 0 && fbBoth.commit.failed === 1
      && fbBoth.commit.fallbackAccounts === 0
      && (fbBoth.commit.failedRows || []).some((r) => r.order_no === 'FB4' && /转出账户不明/.test(String(r.reason))),
    JSON.stringify(fbBoth.commit));

  // 兜底后两端变成同一账户：等于自己给自己转账，不能入库
  const csvSameAcc = csv(
    '交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号',
    '2026-11-22 10:00:00,投资理财,余额宝,余额宝-转出到银行卡,不计收支,200.00,,交易成功,FB3'
  );
  const fbSame = await run(csvSameAcc, { autoCreate: false, includeNeutral: true, defaultAccountId: accId('余额宝') });
  check('兜底后两端同一账户：不入库',
    fbSame.commit && fbSame.commit.imported === 0 && fbSame.commit.failed === 1
      && (fbSame.commit.failedRows || []).some((r) => /同一账户/.test(String(r.reason))),
    JSON.stringify(fbSame.commit));
  check('余额与流水仍一致（全部账户）', balanceMatchesLedger());

  /* ------------------------------ 代付卡 / 收益 / 尾号 / 转入 ------------------------------ */
  // 7) 亲情卡消费：钱不是本人出的，记成支出但账户是代付卡——本人账户余额一分不动、也不计入净资产
  const ownBefore = balanceOf(accId('支付宝')) + balanceOf(accId('微信钱包'));
  const csvForeignPay = csv(
    '交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号',
    '2026-11-01 10:00:00,服饰装扮,花作衣店,婚服,不计收支,1465.41,亲情卡(宝贝(吴慧兰)),交易成功,FP1'
  );
  const fp = await run(csvForeignPay, { autoCreate: true });
  const fpRow = one(db, "SELECT t.type, t.account_id, a.name AS acc, a.type AS atype, a.include_in_net FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.ledger_id = ? AND t.merchant = '花作衣店'", ledgerId);
  check('亲情卡消费：记成支出，账户是代付卡（other 类型、不计入净资产）',
    fp.commit && fp.commit.imported === 1 && fpRow && fpRow.type === 'expense'
      && fpRow.acc === '亲情卡(宝贝(吴慧兰))' && fpRow.atype === 'other' && Number(fpRow.include_in_net) === 0,
    JSON.stringify({ commit: fp.commit, row: fpRow }));
  check('亲情卡消费：本人账户余额一分未动',
    balanceOf(accId('支付宝')) + balanceOf(accId('微信钱包')) === ownBefore,
    `${ownBefore} → ${balanceOf(accId('支付宝')) + balanceOf(accId('微信钱包'))}`);

  // 8) 亲情卡还的信用卡款：记成「代付卡 → 具体卡」的转账，卡债照减
  const csvForeignRepay = csv(
    '交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号',
    '2026-11-02 10:00:00,信用借还,中国银行,信用卡还款,不计收支,1571.00,亲情卡(嗝咯(**兰)),还款成功,FR1'
  );
  const fr = await run(csvForeignRepay, { autoCreate: true, includeNeutral: true });
  const frRow = one(db, "SELECT account_id, to_account_id FROM transactions WHERE ledger_id = ? AND txn_date = '2026-11-02'", ledgerId);
  check('亲情卡还款：记成「代付卡 → 具体卡」的转账',
    fr.commit && fr.commit.imported === 1 && frRow
      && Number(frRow.account_id) === accId('亲情卡(嗝咯(**兰))')
      && Number(frRow.to_account_id) === specificId,
    JSON.stringify({ commit: fr.commit, row: frRow }));

  // 9) 卡号尾号匹配：账单写「招商银行(5537)」，账户叫「招商银行储蓄卡(5537)」
  const csvTail = csv(
    '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号',
    '2026-11-04 10:00:00,零钱通转出-到招商银行(5537),招商银行(5537),/,/,1.03,零钱通,资金已到账,TL1'
  );
  const tl = await run(csvTail, { autoCreate: true, includeNeutral: true });
  const tlRow = one(db, "SELECT account_id, to_account_id FROM transactions WHERE ledger_id = ? AND txn_date = '2026-11-04'", ledgerId);
  check('卡号尾号匹配：账单写「招商银行(5537)」对上「招商银行储蓄卡(5537)」',
    tl.commit && tl.commit.imported === 1 && tlRow && Number(tlRow.to_account_id) === accId('招商银行储蓄卡(5537)'),
    JSON.stringify({ commit: tl.commit, row: tlRow }));

  // 10) 转入余额：对方那家银行的储蓄卡 → 支付宝（收/付款方式为空时「余额」就是支付宝）
  await admin.post('/accounts', { name: '网商银行储蓄卡(7292)', type: 'debit' });
  const csvTopup = csv(
    '交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号',
    '2026-11-05 10:00:00,其他,余额转入,网商银行转入,不计收支,2.27,,交易成功,TU1'
  );
  const tu = await run(csvTopup, { autoCreate: false, includeNeutral: true });
  const tuRow = one(db, "SELECT account_id, to_account_id FROM transactions WHERE ledger_id = ? AND txn_date = '2026-11-05'", ledgerId);
  check('转入余额：对方银行的储蓄卡 → 支付宝',
    tu.commit && tu.commit.imported === 1 && tuRow
      && Number(tuRow.account_id) === accId('网商银行储蓄卡(7292)')
      && Number(tuRow.to_account_id) === accId('支付宝'),
    JSON.stringify({ commit: tu.commit, row: tuRow }));
  // 11) 账单里的别名写法：「账户余额(个人余额)」是支付宝余额、「花呗分期(12期)」是花呗的额度，
  //     都不能新建垃圾账户，也不能被「支付宝」把花呗的流水接走
  await admin.post('/accounts', { name: '花呗', type: 'credit' });
  const csvAlias = csv(
    '日期,收/支,金额,交易对方,收/付款方式,状态',
    '2026-11-06,收入,1.67,别名测试甲,账户余额(个人余额),交易成功',
    '2026-11-07,支出,88.00,别名测试乙,花呗分期(12期),交易成功'
  );
  const al = await run(csvAlias, { autoCreate: true });
  const aliasRows = many(db, "SELECT t.merchant, a.name AS acc FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.ledger_id = ? AND t.merchant IN ('别名测试甲','别名测试乙')", ledgerId);
  check('账单别名：账户余额(个人余额) → 支付宝、花呗分期(12期) → 花呗，不新建垃圾账户',
    al.commit && al.commit.imported === 2 && (al.commit.createdAccounts || []).length === 0
      && aliasRows.length === 2
      && aliasRows.find((r) => r.merchant === '别名测试甲')?.acc === '支付宝'
      && aliasRows.find((r) => r.merchant === '别名测试乙')?.acc === '花呗',
    JSON.stringify({ commit: al.commit, rows: aliasRows }));
  check('余额与流水仍一致（全部账户）', balanceMatchesLedger());

  // 12) 微信账单没有商家时交易对方 / 商品列写的是「/」占位符：列表里不该把它当商家显示
  const csvPlaceholder = csv(
    '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号',
    '2026-11-07 10:00:00,转入零钱通-来自零钱,/,/,/,1.00,零钱,支付成功,PH1'
  );
  const ph = await run(csvPlaceholder, { autoCreate: true, includeNeutral: true });
  const listHtml = (await admin.get('/transactions?from=2026-11-07&to=2026-11-07')).text || '';
  check('列表不把「/」占位符当商家 / 备注显示',
    ph.commit && ph.commit.imported === 1 && !listHtml.includes('class="note">/'),
    JSON.stringify({ commit: ph.commit, hasPlaceholder: listHtml.includes('class="note">/') }));

  // 13) 超大金额不能落库：node:sqlite 会把它存成 REAL，SUM 与余额重算从此变浮点，净资产和报表整体失真
  const csvHuge = csv(
    '日期,收/支,金额,交易对方,收/付款方式,状态',
    '2026-05-20,支出,99999999999999999999,超大金额行,支付宝,支付成功'
  );
  const huge = await run(csvHuge, { autoCreate: false });
  check('超大金额按「金额无效」处理，不落库',
    huge.preview.ok && huge.preview.count === 0 && huge.preview.invalid === 1
      && cnt("SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND merchant = '超大金额行'", ledgerId) === 0,
    JSON.stringify({ count: huge.preview.count, invalid: huge.preview.invalid }));
  check('余额与流水仍一致（全部账户）', balanceMatchesLedger());

  /* ------------------------------ 解析层丢行要有计数 ------------------------------ */
  // 列数 ≤2 或只剩分隔符的行原来被直接滤掉且完全不计数：现在要有 fileRows / dropped，并写进导入记录
  const csvDropped = csv(
    '日期,收/支,金额,交易对方,收/付款方式,状态',
    '2026-12-01,支出,10.00,丢行测试甲,支付宝,支付成功',
    ',,,,',
    '只有一列'
  );
  const droppedRun = await run(csvDropped);
  check('预览：解析层丢掉的行有计数（fileRows=3 / dropped=2）',
    droppedRun.preview.ok && droppedRun.preview.fileRows === 3 && droppedRun.preview.dropped === 2
      && droppedRun.preview.count === 1 && droppedRun.preview.invalid === 0 && droppedRun.preview.skipped === 0,
    JSON.stringify({ fileRows: droppedRun.preview.fileRows, dropped: droppedRun.preview.dropped, count: droppedRun.preview.count }));
  const droppedMsg = droppedRun.commit && droppedRun.commit.jobId
    ? String(one(db, 'SELECT message FROM import_jobs WHERE id = ?', droppedRun.commit.jobId).message || '')
    : '';
  check('提交：解析层的行数写进导入记录（格式丢弃 2 行）',
    !!droppedRun.commit && droppedRun.commit.ok && droppedRun.commit.imported === 1 && droppedMsg.includes('格式丢弃 2 行'),
    `${JSON.stringify(droppedRun.commit)} / ${droppedMsg}`);

  /* ------------------------------ 已删的导入行不被重导复活 ------------------------------ */
  // 用户删过某笔导入行后重导同一份文件：已软删的导入行也要算进重复指纹，否则等于把删掉的行再入库一遍
  const csvResurrect = csv(
    '日期,收/支,金额,交易对方,收/付款方式,状态',
    '2026-12-02,支出,11.00,复活测试甲,支付宝,支付成功'
  );
  const firstRun = await run(csvResurrect);
  const resurrectRow = one(db, "SELECT id FROM transactions WHERE ledger_id = ? AND merchant = '复活测试甲' ORDER BY id DESC LIMIT 1", ledgerId);
  await admin.post(`/transactions/${resurrectRow.id}/delete`, { _json: '1' });
  const inTrash = cnt('SELECT COUNT(*) AS c FROM transactions WHERE id = ? AND deleted_at IS NOT NULL', Number(resurrectRow.id)) === 1;
  const againRun = await run(csvResurrect);
  check('删过某笔导入行后重导同一份文件：已删的行不会再入库一遍',
    firstRun.commit && firstRun.commit.imported === 1 && inTrash
      && againRun.commit && againRun.commit.imported === 0 && againRun.commit.skipped === 1
      && cnt("SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND merchant = '复活测试甲' AND deleted_at IS NULL", ledgerId) === 0,
    JSON.stringify({ first: firstRun.commit, again: againRun.commit, inTrash }));
  check('余额与流水仍一致（全部账户）', balanceMatchesLedger());

  /* ------------------------------ 数据库故障时整批回滚 ------------------------------ */
  // 持写锁让服务端写不进去（busy_timeout=5000 后抛 SQLITE_BUSY）：导入是单个大事务里逐行 try/catch，
  // 原来致命错误被 catch 吞掉、继续写下一行 —— 而 SQLite 撞上这类错误已经自动回滚了事务，
  // 后面的语句退化成自动提交、末尾 COMMIT 直接抛 cannot commit。表现是「导入失败」，
  // 库里却留下半份流水、且没有导入记录。现在致命错误原样抛出，整批回滚。
  {
    const lockText = csv(
      '日期,收/支,金额,交易对方,收/付款方式,状态',
      '2026-12-26,支出,11.11,持锁回归甲,支付宝,支付成功',
      '2026-12-26,支出,22.22,持锁回归乙,支付宝,支付成功'
    );
    const p = await preview(lockText, 'lock.csv');
    check('（前置）持锁前预览拿到 token', !!(p && p.ok && p.token), JSON.stringify(p).slice(0, 120));
    if (p && p.ok && p.token) {
      const txnCnt = () => cnt('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ?', ledgerId);
      const jobCnt = () => cnt('SELECT COUNT(*) AS c FROM import_jobs WHERE ledger_id = ?', ledgerId);
      const before = { txns: txnCnt(), jobs: jobCnt() };
      // openDb 是只读连接：持锁要另开一个可写连接，用完立刻回滚并关掉，否则后面的用例全挂
      const wdb = new DatabaseSync(path.join(DATA_DIR, 'homeledger.db'));
      // 服务端此刻可能正持写锁：没有 busy_timeout 的话 BEGIN IMMEDIATE 立刻抛 SQLITE_BUSY，冒到顶层 → 整套红
      wdb.exec('PRAGMA busy_timeout = 5000');
      let res;
      try {
        wdb.exec('BEGIN IMMEDIATE');
        const r = await admin.postJson('/api/import/commit', {
          token: p.token, auto_create_account: true, include_neutral: false, default_account_id: null,
        });
        res = { status: r.status, json: r.json, text: r.text.slice(0, 200) };
      } finally {
        try { wdb.exec('ROLLBACK'); } catch { /* 事务已被 SQLite 自动回滚 */ }
        wdb.close();
      }
      check('数据库故障时导入如实报告失败（不是「成功导入 N 笔」）',
        !!res && (res.status >= 500 || (res.json && res.json.ok === false)),
        res ? `HTTP ${res.status} ${JSON.stringify(res.json).slice(0, 140)}` : '没有响应');
      check('数据库故障时整批回滚：库里没有半份流水',
        txnCnt() === before.txns
        && cnt("SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND merchant LIKE '持锁回归%'", ledgerId) === 0,
        `流水 ${before.txns} → ${txnCnt()}`);
      check('数据库故障时不留导入记录（这次导入在任何账上都查不到）',
        jobCnt() === before.jobs, `导入记录 ${before.jobs} → ${jobCnt()}`);
      check('回滚后余额与流水仍一致（全部账户）', balanceMatchesLedger());
    }
  }

  /* ---------------------- 列绑定与日期口径：错绑与缺列必须看得见（第二十一批） ---------------------- */
  {
    // 银行流水式：没有收/支列，金额拆成「收入金额 / 支出金额」两列，还带一列「账户余额」
    const bankCsv = csv(
      '交易日期,摘要,对方户名,收入金额,支出金额,账户余额',
      '2026-06-01,工资,绑定核对公司,5000.00,,10000.00',
      '2026-06-02,午餐,绑定核对餐厅,,25.00,9975.00'
    );
    const bank = await run(bankCsv, { defaultAccountId: accId('支付宝') });
    check('两列金额的银行流水：工资记成收入、午餐记成支出（原来收入被静默记成支出）',
      bank.preview.ok && bank.preview.count === 2
        && bank.preview.sample.some((r) => r.type === 'income' && r.amount_cents === 500000)
        && bank.preview.sample.some((r) => r.type === 'expense' && r.amount_cents === 2500),
      JSON.stringify((bank.preview.sample || []).map((r) => [r.txn_date, r.type, r.amount_cents])));
    check('预览给出列对应：金额取自两列、收/支由两列决定',
      !!bank.preview.binding && bank.preview.binding.splitAmounts === true
        && String(bank.preview.binding.amount).includes('收入金额') && String(bank.preview.binding.amount).includes('支出金额'),
      JSON.stringify(bank.preview.binding));
    check('「账户余额」没有被当成付款账户（原来会按余额值建出垃圾账户）',
      !!bank.preview.binding && bank.preview.binding.account === null
        && (bank.preview.warnings || []).some((w) => w.includes('账户余额')),
      JSON.stringify(bank.preview.warnings));
    check('提交后库里没有名字像余额的账户',
      bank.commit && bank.commit.ok === true
        && cnt("SELECT COUNT(*) AS c FROM accounts WHERE ledger_id = ? AND (name LIKE '%10000.00%' OR name LIKE '%9975.00%')", ledgerId) === 0,
      JSON.stringify(bank.commit && { imported: bank.commit.imported, failed: bank.commit.failed }));

    // 单金额列 + 没有收/支列：方向只能默认支出，必须明确告警
    const noDir = await preview(csv('日期,金额,备注', '2026-06-03,5000.00,绑定核对工资'));
    check('没有收/支列时预览告警「全部按支出记」',
      noDir.ok && (noDir.warnings || []).some((w) => w.includes('没找到「收/支」列')),
      JSON.stringify(noDir.warnings));

    // 欧式日期：整份文件统一按日/月/年（原来 03/04 记成 3 月 4 日、13/04 被丢弃）
    const dmy = await preview(csv('日期,金额,备注', '03/04/2026,100.00,绑定核对房租', '13/04/2026,50.00,绑定核对午餐'));
    check('欧式日期整份按日/月/年解析，两行都入库',
      dmy.ok && dmy.count === 2 && dmy.invalid === 0
        && (dmy.sample || []).map((r) => r.txn_date).join(',') === '2026-04-03,2026-04-13',
      JSON.stringify({ c: dmy.count, inv: dmy.invalid, d: (dmy.sample || []).map((r) => r.txn_date) }));
    check('欧式日期给出口径告警', (dmy.warnings || []).some((w) => w.includes('日/月/年')), JSON.stringify(dmy.warnings));

    // 两段都在 12 以内：两种写法都说得通 → 按月/日/年并告警
    const amb = await preview(csv('日期,金额,备注', '03/04/2026,100.00,绑定核对歧义'));
    check('歧义日期按月/日/年解析并告警',
      amb.ok && amb.sample[0].txn_date === '2026-03-04' && (amb.warnings || []).some((w) => w.includes('月/日/年')),
      JSON.stringify({ d: amb.sample && amb.sample[0].txn_date, w: amb.warnings }));

    // 明确的美式日期（有次段 > 12）：不告警
    const mdy = await preview(csv('日期,金额,备注', '03/25/2026,100.00,绑定核对美式'));
    check('明确的美式日期不告警', mdy.ok && mdy.sample[0].txn_date === '2026-03-25'
      && !(mdy.warnings || []).some((w) => w.includes('日期按')), JSON.stringify(mdy.warnings));

    // 同一列同时充当收/支列与交易类型列
    const dual = await preview(csv('日期,交易类型,金额,备注', '2026-06-05,商户消费,25.00,绑定核对双重'));
    check('同一列绑到两个字段时告警', dual.ok && (dual.warnings || []).some((w) => w.includes('同时被当成')),
      JSON.stringify(dual.warnings));

    // 回归：微信账单（有收/支列）不受影响，无告警、列对应正确
    const wx = await preview(csv(
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号',
      '2026-06-06 10:00:00,商户消费,绑定核对咖啡,拿铁,支出,38.00,零钱,支付成功,BIND0001'
    ));
    check('微信账单不受影响：无告警且列对应正确',
      wx.ok && (wx.warnings || []).length === 0
        && wx.binding.direction === '收/支' && wx.binding.amount === '金额(元)' && wx.binding.account === '支付方式',
      JSON.stringify({ w: wx.warnings, b: wx.binding }));
  }

  process.exit(summary('账单导入'));
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
