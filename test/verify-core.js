'use strict';
/**
 * 回归（HTTP 端到端）：记账内核与规划功能
 *
 * 需先在 8099 起隔离实例（run-all.js 会自动做）：
 *   PORT=8099 HOST=127.0.0.1 DATA_DIR=<repo>/data-verify ADMIN_USER=admin ADMIN_PASSWORD=*** node server.js
 *
 * 覆盖：
 *   · 批量删除、报销入账（事务嵌套修复）
 *   · 余额调整保留正负号（下调不再变成上调）
 *   · 周期账单：自动记账 / 手动立即记一笔 / 仅提醒
 *   · 报表「全部」区间、预算与报表的支出口径一致
 *   · 收入类交易的列表符号、删除分类时的子分类保护
 *   · 跨账本引用被拒、金额与汇率校验
 *   · 删除账本时清理订阅 / 令牌 / 截图文件
 *   · CSV 导出的公式注入转义与完整性
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const {
  requireAdminPassword, check, summary, makeClient, openDb, one, many, forceSetting, uploadFiles, localDate, DATA_DIR,
} = require('./lib/harness');

const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = requireAdminPassword();
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGA60e6kgAAAABJRU5ErkJggg==';

(async () => {
  console.log('\n=== 记账内核与规划功能（HTTP 端到端）===\n');
  const t0 = Date.now();
  const admin = makeClient();
  await admin.get('/login');
  const login = await admin.login(ADMIN_USER, ADMIN_PW);
  if (!check('管理员登录', login.status === 200 && login.text.includes('总览'), `HTTP ${login.status}`)) {
    process.exit(summary('记账内核与规划功能'));
  }
  // 启动后 3 秒会补跑一次定时任务：等它跑完，后续的条数断言才是确定的。
  // 原来固定 sleep 3500ms —— 启动轮有 8 个步骤、步骤之间会让出事件循环，CI 容器 IO 一忙就可能没跑完（竞态假红）。
  // 现在：先等到启动定时器该触发的时刻（套件起跑 4 秒后），再手动触发一次；
  // 报「已有一轮后台任务在跑」说明启动轮还没结束，等它结束再试（重试期间不会再起新的一轮）。
  await new Promise((r) => setTimeout(r, Math.max(0, 4000 - (Date.now() - t0))));
  for (let i = 0; i < 40; i++) {
    const r = await admin.post('/admin/run-scheduler', {});
    if (!/已有一轮/.test(r.text)) break;
    await new Promise((res) => setTimeout(res, 250));
  }

  const db = openDb();
  const today = localDate();
  const ledgerId = Number(one(db, 'SELECT id FROM ledgers ORDER BY id LIMIT 1').id);
  const acc = one(db, 'SELECT id, name, balance_cents FROM accounts WHERE ledger_id = ? ORDER BY id LIMIT 1', ledgerId);
  const accId = Number(acc.id);
  const cat = one(db, "SELECT c.id, c.name, p.name AS parent FROM categories c LEFT JOIN categories p ON p.id = c.parent_id WHERE c.is_system = 1 AND c.kind = 'expense' AND c.parent_id IS NOT NULL ORDER BY c.id LIMIT 1");
  const catId = Number(cat.id);
  const catPath = `${cat.parent}/${cat.name}`;
  // 收入类记录只能选收入分类（K3），夹具里的退款 / 收入要用它
  const incCatId = Number(one(db, "SELECT id FROM categories WHERE is_system = 1 AND kind = 'income' AND parent_id IS NOT NULL ORDER BY id LIMIT 1").id);
  const balance = () => Number(one(db, 'SELECT balance_cents AS b FROM accounts WHERE id = ?', accId).b);
  const count = (sql, ...p) => Number(one(db, sql, ...p).c);
  const createTxn = (form) => admin.req('POST', '/transactions', {
    form: { _csrf: admin.csrf, _json: '1', account_id: accId, category_id: catId, txn_date: today, ...form },
  });

  /* ------------------------------ 批量删除 ------------------------------ */
  const t1 = await createTxn({ type: 'expense', amount: '10.00', note: '批量删除A' });
  const t2 = await createTxn({ type: 'expense', amount: '20.00', note: '批量删除B' });
  check('创建两笔交易', t1.json && t1.json.ok && t2.json && t2.json.ok, JSON.stringify(t1.json));
  const del = await admin.post('/transactions/bulk', { action: 'delete', ids: [t1.json.id, t2.json.id], back: '/transactions' });
  check('批量删除成功（事务嵌套不再报错）', del.status === 200 && del.text.includes('已删除 2 笔记录'), `HTTP ${del.status}`);
  const left = many(db, 'SELECT id, deleted_at FROM transactions WHERE id IN (?, ?)', t1.json.id, t2.json.id);
  check('两笔均为软删除', left.length === 2 && left.every((r) => r.deleted_at));

  /* ------------------------------ 报销入账 ------------------------------ */
  const t3 = await createTxn({ type: 'expense', amount: '30.00', note: '报销测试', is_reimbursable: '1' });
  const rb = await admin.post('/transactions/bulk', { action: 'reimburse', ids: [t3.json.id], account_id: accId, back: '/transactions' });
  check('报销入账成功', rb.status === 200 && rb.text.includes('已标记 1 笔为已报销'), `HTTP ${rb.status}`);
  check('生成了报销入账流水', count("SELECT COUNT(*) AS c FROM transactions WHERE type = 'reimburse'") === 1);
  const rb2 = await admin.post('/transactions/bulk', { action: 'reimburse', ids: [t3.json.id], account_id: accId, back: '/transactions' });
  check('同一笔不能重复报销', rb2.text.includes('没有可报销的记录') && count("SELECT COUNT(*) AS c FROM transactions WHERE type = 'reimburse'") === 1);

  /* ------------------------------ 余额调整 ------------------------------ */
  const b0 = balance();
  await admin.post(`/accounts/${accId}/adjust`, { actual_balance: ((b0 - 10000) / 100).toFixed(2), note: '下调' });
  check('余额下调 100 元后账面同步减少', balance() === b0 - 10000, `${b0} → ${balance()}`);
  const adj = one(db, "SELECT amount_cents, amount_base_cents FROM transactions WHERE type = 'adjust' ORDER BY id DESC LIMIT 1");
  check('调整流水保留负号', Number(adj.amount_cents) === -10000 && Number(adj.amount_base_cents) === -10000, JSON.stringify(adj));
  const b1 = balance();
  await admin.post(`/accounts/${accId}/adjust`, { actual_balance: ((b1 + 5000) / 100).toFixed(2) });
  check('余额上调 50 元后账面同步增加', balance() === b1 + 5000, `${b1} → ${balance()}`);

  /* ---------------------- 单边流水不落 to_account_id ---------------------- */
  // 表单里「转入 / 投资账户」在单边类型下只是被隐藏，值照样会提交；内核必须丢掉它，
  // 否则流水会挂一个不参与余额的账户（按账户筛选会命中它、导出的「转入账户」列也会填上）
  {
    const t = await createTxn({ type: 'expense', amount: '11.11', note: '单边不带转入账户', to_account_id: accId });
    const row = t.json && t.json.ok ? one(db, 'SELECT to_account_id FROM transactions WHERE id = ?', t.json.id) : null;
    check('单边流水不落 to_account_id', !!row && row.to_account_id === null, JSON.stringify(row));
  }

  /* ---------------------- 外币按面值搜得到 ---------------------- */
  {
    const baseCur = String(one(db, "SELECT value AS v FROM settings WHERE key = 'site.currency'").v || 'CNY').toUpperCase();
    const fxCur = baseCur === 'USD' ? 'EUR' : 'USD';
    const fx = await createTxn({ type: 'expense', amount: '10.37', currency: fxCur, rate: '7.15', note: '外币面值搜索回归' });
    const row = fx.json && fx.json.ok ? one(db, 'SELECT amount_cents, amount_base_cents FROM transactions WHERE id = ?', fx.json.id) : null;
    check('外币流水按汇率折算（面值 10.37 → 折算 74.15）',
      !!row && Number(row.amount_cents) === 1037 && Number(row.amount_base_cents) === 7415, JSON.stringify(row));
    // 原来只比 amount_base_cents：搜面值 10.37 命中的是折算后的 74.15，这笔外币永远搜不到
    const s = await admin.get('/transactions?q=10.37');
    check('按面值搜得到外币流水', s.status === 200 && s.text.includes('外币面值搜索回归'), `HTTP ${s.status}`);
  }

  /* ------------------------------ 周期账单 ------------------------------ */
  const rec = await admin.post('/recurring', {
    name: '房租自动', item_type: 'expense', item_amount: '3500', item_category_id: catId, item_account_id: accId,
    frequency: 'monthly', next_run_at: today, auto_post: '1',
  });
  const ruleId = Number(one(db, "SELECT id FROM recurring_rules WHERE name = '房租自动'").id);
  check('创建自动周期账单', rec.status === 200 && !!ruleId, `HTTP ${rec.status}`);
  check('列表显示规则金额与明细', rec.text.includes('3,500.00') && rec.text.includes(`支出 · ${catPath} · ${acc.name}`));

  const balBefore = balance();
  await admin.post('/admin/run-scheduler', {});
  const posted = one(db, "SELECT amount_cents, txn_date FROM transactions WHERE source = 'recurring' ORDER BY id DESC LIMIT 1");
  check('定时任务按规则入账 1 笔', posted && Number(posted.amount_cents) === 350000 && posted.txn_date === today, JSON.stringify(posted));
  check('入账后余额同步减少', balance() === balBefore - 350000, `${balBefore} → ${balance()}`);
  const nextAuto = one(db, 'SELECT next_run_at AS n FROM recurring_rules WHERE id = ?', ruleId).n;
  check('执行日推进到下个周期', nextAuto > today, nextAuto);

  const run = await admin.post(`/recurring/${ruleId}/run`, {});
  check('手动「立即记一笔」入账', count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'recurring'") === 2 && run.text.includes('已立即记账 1 笔'));
  check('手动执行后执行日落在未来', one(db, 'SELECT next_run_at AS n FROM recurring_rules WHERE id = ?', ruleId).n > today);

  /* ------------------------------ 周期账单币种：一律按当前本位币 ------------------------------ */
  // 明细表单没有币种选择，payload 里的 currency 是创建时的本位币；之后改过站点本位币它就过期了，
  // 配上 rate:1 会把旧币种金额当成新本位币记进账本。这里把 payload 手工改成过期币种，验证入账不看它。
  {
    await admin.post('/recurring', {
      name: '币种回归', item_type: 'expense', item_amount: '12.34', item_category_id: catId, item_account_id: accId,
      frequency: 'monthly', next_run_at: today, auto_post: '1',
    });
    const curRuleId = Number(one(db, "SELECT id FROM recurring_rules WHERE name = '币种回归'").id);
    const baseCur = String(one(db, "SELECT value AS v FROM settings WHERE key = 'site.currency'").v || 'CNY').toUpperCase();
    const raw = JSON.parse(one(db, 'SELECT payload AS p FROM recurring_rules WHERE id = ?', curRuleId).p);
    (Array.isArray(raw) ? raw : (raw.items || [])).forEach((p) => { p.currency = 'USD'; });
    // openDb 是只读连接：改 payload 要另开一个可写连接，用完立刻关
    const wdb = new DatabaseSync(path.join(DATA_DIR, 'homeledger.db'));
    try { wdb.prepare('UPDATE recurring_rules SET payload = ? WHERE id = ?').run(JSON.stringify(raw), curRuleId); }
    finally { wdb.close(); }
    await admin.post(`/recurring/${curRuleId}/run`, {});
    const curRow = one(db, "SELECT currency, rate FROM transactions WHERE source = 'recurring' AND note LIKE '%币种回归%' ORDER BY id DESC LIMIT 1");
    check('周期账单入账按当前本位币，不沿用 payload 里过期的币种',
      !!curRow && String(curRow.currency).toUpperCase() === baseCur && Number(curRow.rate) === 1,
      curRow ? `${curRow.currency} / rate ${curRow.rate}（本位币 ${baseCur}）` : '没有入账');
  }

  /* ---------------------- 周期账单明细备注不丢 ---------------------- */
  // 表单原来没有 item_note：编辑一次就把每项备注冲成规则名（开放 API 建的备注直接丢）
  {
    await admin.post('/recurring', {
      name: '备注回归', item_type: 'expense', item_amount: '8.88', item_category_id: catId, item_account_id: accId,
      item_note: '每期水电', frequency: 'monthly', next_run_at: today, auto_post: '0',
    });
    const rRow = one(db, "SELECT id FROM recurring_rules WHERE name = '备注回归' ORDER BY id DESC LIMIT 1");
    check('（前置）备注回归规则建得出来', !!rRow, '');
    if (rRow) {
      const rid = Number(rRow.id);
      const note = () => {
        const p = JSON.parse(one(db, 'SELECT payload AS p FROM recurring_rules WHERE id = ?', rid).p);
        return (Array.isArray(p) ? p : (p.items || []))[0]?.note;
      };
      check('新建时明细备注写进 payload', note() === '每期水电', String(note()));
      const editPage = await admin.get(`/recurring/${rid}/edit`);
      check('编辑页带出明细备注', editPage.status === 200 && editPage.text.includes('name="item_note"') && editPage.text.includes('每期水电'),
        `HTTP ${editPage.status}`);
      await admin.post(`/recurring/${rid}`, {
        name: '备注回归', item_type: 'expense', item_amount: '8.88', item_category_id: catId, item_account_id: accId,
        item_note: '每期水电', frequency: 'monthly', next_run_at: today, auto_post: '0',
      });
      check('编辑后明细备注还在', note() === '每期水电', String(note()));
    }
  }

  /* ---------------------- 金额写法、类型白名单、搜索金额区间 ---------------------- */
  {
    // 「12 5」原来被拼成 125 元（中间的空白被当排版符号吞掉），现在必须被拒
    const spaced = await createTxn({ type: 'expense', amount: '12 5', note: '金额空白回归' });
    check('金额中间的空白不合法（「12 5」不能记成 125 元）',
      spaced.status === 400 && !!spaced.json && spaced.json.ok === false, `HTTP ${spaced.status} ${JSON.stringify(spaced.json)}`);
    const grouped = await createTxn({ type: 'expense', amount: '1 234.56', note: '空格千分位回归' });
    const gRow = grouped.json && grouped.json.ok ? one(db, 'SELECT amount_cents FROM transactions WHERE id = ?', grouped.json.id) : null;
    check('空格千分位仍然合法（1 234.56 = 1234.56 元）', !!gRow && Number(gRow.amount_cents) === 123456, JSON.stringify(grouped.json));
    // 不认识的类型不能静默记成支出
    const badType = await createTxn({ type: 'expensee', amount: '1.00', note: '未知类型回归' });
    check('不认识的类型报错而不是静默记成支出',
      badType.status === 400 && String((badType.json && badType.json.error) || '').includes('未知的交易类型'),
      `HTTP ${badType.status} ${JSON.stringify(badType.json)}`);
    // 明细页（搜索页已并入）：非法金额区间要明说被忽略；「≤ 0」要真的按 0 筛
    const s1 = await admin.get('/transactions?min=abc');
    check('非法的金额下限会明说被忽略（原来静默丢掉）', s1.status === 200 && s1.text.includes('金额下限「abc」'), `HTTP ${s1.status}`);
    const expectN = count('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL AND amount_base_cents <= 0', ledgerId);
    const s2 = await admin.get('/transactions?max=0');
    check('「金额 ≤ 0」真的按 0 筛（原来被当成没填，返回全部）',
      s2.status === 200 && s2.text.includes(`共 <b>${expectN}</b> 笔`), `HTTP ${s2.status}，期望 ${expectN} 笔`);
    // 重复的查询参数会被 Express 解析成数组，原样传给 node:sqlite 会抛错（整页 500）
    const s3 = await admin.get('/transactions?type=expense&type=income');
    check('重复的查询参数不炸（原来数组直接绑进 SQL，500）', s3.status === 200, `HTTP ${s3.status}`);
    const s4 = await admin.get('/transactions?from=2026-02-30');
    check('不存在的日期明说被忽略（原来静默把 2/28 排除在外）',
      s4.status === 200 && s4.text.includes('起始日期') && s4.text.includes('已忽略'), `HTTP ${s4.status}`);
    const s5 = await admin.get('/transactions?from=2026-12-01&to=2026-01-01');
    check('起始日晚于结束日明说被忽略（原来静默返回空）',
      s5.status === 200 && s5.text.includes('起始日晚于结束日'), `HTTP ${s5.status}`);
    const longKw = '关'.repeat(200);
    const s6 = await admin.get('/transactions?q=' + encodeURIComponent(longKw));
    check('超长关键词被截断并明说（原来 8KB 关键词会让三条 SQL 各做一次全表 LIKE）',
      s6.status === 200 && s6.text.includes('只按前 100 个字符搜索'), `HTTP ${s6.status}`);
    // 日历：13 月 / 00 月会被 \d{2} 放行，然后星期错位、热力图算出 NaN
    const cal13 = await admin.get('/calendar?month=2026-13');
    check('13 月被当成非法月份回落到本月（原来星期错位、热力图 NaN）',
      cal13.status === 200 && !cal13.text.includes('2026年13月') && !cal13.text.includes('NaN'), `HTTP ${cal13.status}`);
    const calBad = await admin.get('/calendar?month=2026-02&date=2026-02-30');
    check('不存在的选中日期回落到当月 1 号（原来静默进位到 3 月 2 日）',
      calBad.status === 200 && !calBad.text.includes('2月30日') && calBad.text.includes('date=2026-02-01'),
      `HTTP ${calBad.status}`);
  }

  /* ---------------------- 分摊在列表里看得见 ---------------------- */
  // 分摊行原来只有编辑页能看见：记完 AA 在列表里无从核对
  {
    const sp = await createTxn({
      type: 'expense', amount: '90.00', note: '分摊可见回归',
      split_name: ['小明', '小红'], split_amount: ['30.00', '60.00'],
    });
    check('带分摊的流水建得出来', !!sp.json && sp.json.ok === true, JSON.stringify(sp.json));
    const list = await admin.get(`/transactions?q=${encodeURIComponent('分摊可见回归')}`);
    check('列表里能看到分摊明细（原来只有编辑页能看见）',
      list.status === 200 && list.text.includes('分摊') && list.text.includes('小明') && list.text.includes('30.00'),
      `HTTP ${list.status}`);
  }

  /* ------------------------------ 借贷台账：到期日与币种要过校验 ------------------------------ */
  // 非法到期日原样入库的话，checkDebts 的日期比较永远不成立，借贷到期提醒就永久静默了
  {
    const debtCount = () => count('SELECT COUNT(*) AS c FROM debts WHERE ledger_id = ?', ledgerId);
    const before = debtCount();
    const badDate = await admin.post('/debts', { counterparty: '校验回归', amount: '10.00', direction: 'receivable', due_date: 'abc' });
    check('非法到期日被拒绝且不入库', badDate.status === 200 && debtCount() === before && badDate.text.includes('到期日不是有效日期'),
      `HTTP ${badDate.status} / 台账 ${before} → ${debtCount()}`);
    const badCur = await admin.post('/debts', { counterparty: '校验回归', amount: '10.00', direction: 'receivable', currency: 'x' });
    check('非法币种被拒绝且不入库', badCur.status === 200 && debtCount() === before && badCur.text.includes('币种只能是'),
      `HTTP ${badCur.status} / 台账 ${before} → ${debtCount()}`);
    // 外币手工台账：核销只能生成本位币流水（没有汇率可折算），页面合计也按本位币 —— 收了外币却按本位币入账会静默记错
    const usdDebt = await admin.post('/debts', { counterparty: '校验回归', amount: '10.00', direction: 'receivable', due_date: '2026-12-31', currency: 'usd' });
    check('外币手工台账被拒绝且不入库（原来按本位币入账，账面与实际对不上）',
      usdDebt.status === 200 && debtCount() === before && usdDebt.text.includes('只支持本位币'),
      `HTTP ${usdDebt.status} / 台账 ${before} → ${debtCount()}`);
    await admin.post('/debts', { counterparty: '校验回归', amount: '10.00', direction: 'receivable', due_date: '2026-12-31' });
    const okRow = one(db, "SELECT due_date, currency FROM debts WHERE counterparty = '校验回归' ORDER BY id DESC LIMIT 1");
    check('合法到期日照常入库（币种缺省为本位币）',
      !!okRow && okRow.due_date === '2026-12-31' && /^[A-Z]{3,5}$/.test(String(okRow.currency)),
      okRow ? `${okRow.due_date} / ${okRow.currency}` : '没入库');
  }

  /* ------------------------------ 规划类删除 / 开关：停用与删除后的行为 ------------------------------ */
  // 这 6 条路由原先零用例：SQL 条件写错（漏 ledger_id）或守卫被改的话，「删不掉」「停用后还在入账」
  // 都不会被发现。跨账本越权在 verify-security 里断言，这里只管本账本内的正例。
  {
    // 预算：停用 → 启用 → 删除
    await admin.post('/budgets', { name: '开关回归预算', scope: 'overall', period: 'monthly', amount: '100', trigger_type: 'expense', alert_pct: '80' });
    const bRow = one(db, "SELECT id AS i FROM budgets WHERE name = '开关回归预算' ORDER BY id DESC LIMIT 1");
    check('（前置）预算建得出来', !!bRow);
    if (bRow) {
      const bId = Number(bRow.i);
      await admin.post(`/budgets/${bId}/toggle`, {});
      check('预算停用后 is_active 变 0', count('SELECT COUNT(*) AS c FROM budgets WHERE id = ? AND is_active = 0', bId) === 1);
      await admin.post(`/budgets/${bId}/toggle`, {});
      check('再点一次恢复启用', count('SELECT COUNT(*) AS c FROM budgets WHERE id = ? AND is_active = 1', bId) === 1);
      await admin.post(`/budgets/${bId}/delete`, {});
      check('预算删除后行真的没了', count('SELECT COUNT(*) AS c FROM budgets WHERE id = ?', bId) === 0);
    }

    // 周期账单：停用后调度器不再入账；删除后规则没了、已入账的流水不动
    await admin.post('/recurring', {
      name: '开关回归规则', item_type: 'expense', item_amount: '1.11', item_category_id: catId, item_account_id: accId,
      frequency: 'monthly', next_run_at: today, auto_post: '1',
    });
    const rRow = one(db, "SELECT id AS i FROM recurring_rules WHERE name = '开关回归规则' ORDER BY id DESC LIMIT 1");
    check('（前置）周期账单建得出来', !!rRow);
    if (rRow) {
      const rId = Number(rRow.i);
      const postedOf = () => count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'recurring' AND note LIKE '%开关回归规则%'");
      await admin.post(`/recurring/${rId}/toggle`, {});
      const offBefore = postedOf();
      await admin.post('/admin/run-scheduler', {});
      check('周期账单停用后调度器不再入账',
        postedOf() === offBefore && count('SELECT COUNT(*) AS c FROM recurring_rules WHERE id = ? AND is_active = 0', rId) === 1,
        `入账 ${offBefore} → ${postedOf()}`);
      await admin.post(`/recurring/${rId}/delete`, {});
      check('周期账单删除后规则没了、已入账的流水不动',
        count('SELECT COUNT(*) AS c FROM recurring_rules WHERE id = ?', rId) === 0 && postedOf() === offBefore);
    }

    // 借贷台账：删除后行没了
    await admin.post('/debts', { counterparty: '开关回归台账', amount: '5.00', direction: 'payable' });
    const dRow = one(db, "SELECT id AS i FROM debts WHERE counterparty = '开关回归台账' ORDER BY id DESC LIMIT 1");
    check('（前置）台账建得出来', !!dRow);
    if (dRow) {
      await admin.post(`/debts/${Number(dRow.i)}/delete`, {});
      check('台账删除后行真的没了', count('SELECT COUNT(*) AS c FROM debts WHERE id = ?', Number(dRow.i)) === 0);
    }

    // 储蓄目标：删除后行没了、流水一条不动（存进去的那笔不能跟着目标一起消失）
    await admin.post('/goals', { name: '开关回归目标', target_amount: '100', saved_amount: '0' });
    const gRow = one(db, "SELECT id AS i FROM goals WHERE name = '开关回归目标' ORDER BY id DESC LIMIT 1");
    // 建的时候就已经存够：直接标达成（原来写死「进行中」，永远等不到「达成」提醒）
    await admin.post('/goals', { name: '一步到位目标', target_amount: '100', saved_amount: '150' });
    const doneRow = one(db, "SELECT status AS s FROM goals WHERE name = '一步到位目标' ORDER BY id DESC LIMIT 1");
    check('新建目标时已存 ≥ 目标直接标达成', !!doneRow && doneRow.s === 'done', doneRow ? doneRow.s : '没建出来');
    check('（前置）目标建得出来', !!gRow);
    if (gRow) {
      const gId = Number(gRow.i);
      await admin.post(`/goals/${gId}/deposit`, { amount: '10' });
      const txnTotal = () => count('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ?', ledgerId);
      const before = txnTotal();
      await admin.post(`/goals/${gId}/delete`, {});
      check('目标删除后行真的没了、流水一条不动',
        count('SELECT COUNT(*) AS c FROM goals WHERE id = ?', gId) === 0 && before > 0 && txnTotal() === before,
        `流水 ${before} → ${txnTotal()}`);
    }

    // 双击「更新进度」：表单带上打开页面时的已存金额，第二次与库里不一致就拒绝（否则进度加两次）
    await admin.post('/goals', { name: '双击回归目标', target_amount: '100', saved_amount: '0' });
    const gRow2 = one(db, "SELECT id AS i FROM goals WHERE name = '双击回归目标' ORDER BY id DESC LIMIT 1");
    if (gRow2) {
      const gId2 = Number(gRow2.i);
      const firstDep = await admin.post(`/goals/${gId2}/deposit`, { amount: '10', expect_saved: '0' });
      const staleDep = await admin.post(`/goals/${gId2}/deposit`, { amount: '10', expect_saved: '0' });
      const savedNow = one(db, 'SELECT saved_cents AS s FROM goals WHERE id = ?', gId2);
      check('双击「更新进度」：带着旧已存金额的第二次提交被拒，已存只加一次',
        firstDep.status < 400 && staleDep.text.includes('已存金额已经变了') && Number(savedNow.s) === 1000,
        `已存 ${savedNow.s} / 提示 ${staleDep.text.includes('已存金额已经变了')}`);
    }

    // 目标「生成流水」的那笔存款被删 / 改 / 恢复：进度要跟着回退 / 补回
    // （原来只有单向：存入时加进度。删掉那笔流水后目标还显示已存，与账户余额长期背离）
    {
      // 目标要带存入账户：勾了「生成流水」却没有账户，内核会直接拒（请选择账户）
      await admin.post('/goals', { name: '双向绑定目标', target_amount: '1000', saved_amount: '0', account_id: accId });
      const gRow3 = one(db, "SELECT id AS i FROM goals WHERE name = '双向绑定目标' ORDER BY id DESC LIMIT 1");
      const gId3 = Number(gRow3.i);
      const gSaved = () => Number(one(db, 'SELECT saved_cents AS s FROM goals WHERE id = ?', gId3).s);
      const otherAcc = Number(one(db, 'SELECT id AS i FROM accounts WHERE ledger_id = ? AND id != ? ORDER BY id LIMIT 1', ledgerId, accId).i);
      let depId = 0;
      const upd = (form) => admin.req('POST', `/transactions/${depId}`, {
        form: { _csrf: admin.csrf, _json: '1', account_id: accId, category_id: catId, txn_date: today, ...form },
      });
      await admin.post(`/goals/${gId3}/deposit`, { amount: '300', create_txn: '1' });
      const dep = one(db, 'SELECT id AS i, goal_id AS gid FROM transactions WHERE ledger_id = ? AND goal_id = ? ORDER BY id DESC LIMIT 1', ledgerId, gId3);
      depId = dep ? Number(dep.i) : 0;
      check('（前置）存入 300 后进度 300，且那笔流水带上 goal_id',
        gSaved() === 30000 && !!dep && Number(dep.gid) === gId3, `进度 ${gSaved()} / 流水 ${depId}`);

      await admin.post(`/transactions/${depId}/delete`, { _json: '1' });
      check('软删存款流水后目标进度回退到 0', gSaved() === 0, `进度 ${gSaved()}`);

      await admin.post('/transactions/bulk', { action: 'restore', ids: [depId], back: '/transactions' });
      check('恢复后进度补回 300', gSaved() === 30000, `进度 ${gSaved()}`);

      await upd({ type: 'expense', amount: '200.00', note: '双向绑定-改金额' });
      check('改存款金额 300 → 200：进度按差额变成 200', gSaved() === 20000, `进度 ${gSaved()}`);

      await upd({ type: 'transfer', amount: '200.00', to_account_id: otherAcc, note: '双向绑定-改类型' });
      check('改成与目标无关的类型（转账）：进度整笔回退到 0', gSaved() === 0, `进度 ${gSaved()}`);

      // 目标删掉之后流水还在：再删它不该报错（进度没什么可回退的）
      await admin.post(`/goals/${gId3}/delete`, {});
      const delAfterGoal = await admin.post(`/transactions/${depId}/delete`, { _json: '1' });
      check('目标已删后再删它的流水不报错', delAfterGoal.status < 400, `HTTP ${delAfterGoal.status}`);
    }
  }

  /* ------------------------------ 外币账户的余额按本位币符号显示 ------------------------------ */
  // 余额数值一律是本位币（txnEffects 按 amount_base_cents 折算），账户币种只是标签、不参与计算：
  // 用账户币种打符号会让「USD 账户」显示成 $600，而那个 600 其实是本位币金额。
  {
    await admin.post('/accounts', { name: '符号回归账户', type: 'debit', currency: 'USD', initial_balance: '0' });
    const accRow = one(db, "SELECT id AS i FROM accounts WHERE name = '符号回归账户' ORDER BY id DESC LIMIT 1");
    check('（前置）外币账户建得出来', !!accRow);
    if (accRow) {
      await createTxn({ type: 'expense', amount: '10.00', account_id: Number(accRow.i), note: '符号回归' });
      const bal = Number(one(db, 'SELECT balance_cents AS b FROM accounts WHERE id = ?', Number(accRow.i)).b);
      const page = await admin.get('/accounts');
      const dollarAmount = /\$\s?-?[\d,]+\.\d{2}/.test(page.text);
      check('外币账户的余额用本位币符号（账户币种只是标签，数值是本位币）',
        bal !== 0 && !dollarAmount,
        `余额 ${bal} / 页面${dollarAmount ? '出现了 $ 金额' : '没有 $ 金额'}`);
    }
  }

  /* ------------------------------ 首页「最近记录」按日期分组 ------------------------------ */
  // 原来模板把最近 8 笔全挂在最新一天的标题下：跨天时用户会照着错的日期核对金额
  {
    // 库里其它流水都是今天：造一笔明天的，保证最近 8 笔一定跨天（列表按日期倒序，明天的会排最前）
    const tmr = new Date(Date.now() + 86400000);
    const tomorrow = `${tmr.getFullYear()}-${String(tmr.getMonth() + 1).padStart(2, '0')}-${String(tmr.getDate()).padStart(2, '0')}`;
    const t = await createTxn({ type: 'expense', amount: '1.00', txn_date: tomorrow, note: '分组回归' });
    const recentDates = [...new Set(many(db,
      'SELECT txn_date AS d FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL ORDER BY txn_date DESC, id DESC LIMIT 8',
      ledgerId).map((r) => r.d))];
    const home = await admin.get('/');
    const dayCount = (home.text.match(/class="txn-day"/g) || []).length;
    check('首页「最近记录」按日期分组（跨天的流水不挂在同一天标题下）',
      !!(t.json && t.json.ok) && recentDates.length >= 2 && dayCount >= recentDates.length,
      `最近 8 笔跨 ${recentDates.length} 天 / 页面 ${dayCount} 组`);
    // 这笔只为验证分组：立刻软删，免得留在库里影响后面「全部支出合计」那类精确断言
    if (t.json && t.json.id) {
      await admin.post('/transactions/bulk', { action: 'delete', ids: [t.json.id], back: '/transactions' });
    }
  }

  /* ------------------------------ AI 超时下发给前端 ------------------------------ */
  // 前端写死 90 秒的话，设置页调到 120 秒后服务端还没超时前端就先放弃了
  {
    const home = await admin.get('/');
    const m = (home.text.match(/<meta name="ai-timeout" content="(\d+)">/) || [])[1];
    check('页面下发了 AI 超时（前端按它算，不再写死 90 秒）', !!m && Number(m) >= 5000, `ai-timeout=${m || '没有'}`);
  }

  /* ------------------------------ 批量加标签按实际生效条数报 ------------------------------ */
  // 原来用 ids.length 报成功：一笔都没加进去（已有该标签 / 不属于本账本）也提示「已为 N 笔添加标签」
  {
    const someTxn = one(db, 'SELECT id AS i FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1', ledgerId);
    check('（前置）找到一条可用于打标签的流水', !!someTxn);
    if (someTxn) {
      const id = Number(someTxn.i);
      const first = await admin.post('/transactions/bulk', { action: 'tag', tag: '标签回归', ids: [id] });
      check('首次批量加标签：按实际生效条数提示', first.text.includes('已为 1 笔添加标签'),
        (first.text.match(/已为[^<]{0,30}标签/) || ['没出现提示'])[0]);
      const again = await admin.post('/transactions/bulk', { action: 'tag', tag: '标签回归', ids: [id] });
      check('重复加同一个标签：如实报「没有一笔新增」而不是「已为 1 笔添加」',
        again.text.includes('没有一笔新增标签') && !again.text.includes('已为 1 笔添加标签'),
        (again.text.match(/没有一笔新增标签[^<]{0,40}/) || ['没出现提示'])[0]);
    }
  }

  /* ------------------------------ 批量操作有上限 ------------------------------ */
  // 逐笔循环的分支没有分批：一次传几万条会让事件循环被独占几十秒，期间所有请求（含 /healthz）全部挂住。
  // 用 JSON 提交：表单提交会被 express 的 parameterLimit（1000 个参数）先截断，压根到不了这个上限。
  {
    const tooMany = Array.from({ length: 2001 }, (_, i) => 1000000 + i);
    const r = await admin.postJson('/transactions/bulk', { action: 'tag', tag: '上限回归', ids: tooMany, back: '/transactions' });
    check('批量操作超过 2000 笔时被拒绝并提示分批',
      r.status === 200 && r.text.includes('一次最多处理 2000 笔'),
      (r.text.match(/一次最多处理[^<]{0,40}/) || ['没出现提示'])[0]);
  }

  /* ------------------------------ 账本币种要过校验 ------------------------------ */
  // 原来只 slice(0,8)：任意字符串都能写进 ledgers.currency，还会复制到默认账户与金额前缀
  {
    const ledgersBefore = count('SELECT COUNT(*) AS c FROM ledgers');
    const bad = await admin.post('/ledgers', { name: '币种校验回归', currency: 'x' });
    check('账本币种不合法时被拒绝且不建账本',
      bad.status === 200 && /币种须是/.test(bad.text) && count('SELECT COUNT(*) AS c FROM ledgers') === ledgersBefore,
      (bad.text.match(/币种须是[^<]{0,40}/) || ['没出现提示'])[0]);
  }

  /* ------------------------------ 调度器失败要说出来 ------------------------------ */
  // runDaily 每步都 catch、永不 reject：某一步挂了时计数停在 0，与「本来就没有到期的」在页面上长得一模一样
  {
    const r = await admin.post('/admin/run-scheduler', {});
    check('手动执行调度器：没有失败步骤时给成功提示（有失败会带「有 N 步失败」）',
      r.status === 200 && r.text.includes('已执行：') && !/有\s*\d+\s*步失败/.test(r.text),
      (r.text.match(/已执行：[^<]{0,60}/) || ['没出现提示'])[0]);
  }

  await admin.post('/recurring', {
    name: '仅提醒账单', item_type: 'expense', item_amount: '99', item_account_id: accId, frequency: 'monthly', next_run_at: today,
  });
  await admin.post('/admin/run-scheduler', {});
  await admin.post('/admin/run-scheduler', {});
  check('仅提醒规则不入账', count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'recurring' AND note LIKE '%仅提醒账单%'") === 0);
  check('仅提醒规则不推进执行日', one(db, "SELECT next_run_at AS n FROM recurring_rules WHERE name = '仅提醒账单'").n === today);
  // 按规则 id 限定：原来数整张表里所有 `recurring:` 前缀的通知 —— 任何更早建的提醒型规则都会把它带偏，
  // 而夹具「备注回归」恰好因为 auto_post 传了字符串 '0'（真值）而自动入账、没产生提醒，计数才碰巧是 1。
  const onlyReminderId = Number(one(db, "SELECT id FROM recurring_rules WHERE name = '仅提醒账单'").id);
  // 模式在 JS 里拼好再绑参：SQLite 里 `'%recurring:' || 数字参数 || ':%'` 拼出来的模式匹配不到（实测数字参数那条是 0、字符串是 1）
  check('同一执行日只提醒一次',
    count('SELECT COUNT(*) AS c FROM notifications WHERE body LIKE ?', `%recurring:${onlyReminderId}:%`) === 1,
    `规则 #${onlyReminderId}`);
  const notifPage = await admin.get('/notifications');
  check('通知正文不把去重键显示给用户',
    notifPage.status === 200 && !/\|(?:budget|debt|goal|recurring|sub-hold|sub|subtrial):/.test(notifPage.text),
    (notifPage.text.match(/\|(?:budget|debt|goal|recurring|sub-hold|sub|subtrial):[^<]*/) || [''])[0]);

  /* ------------------------------ 周期账单积压：一次补齐 ------------------------------ */
  // API 建规则时会把过去的执行日推到未来，所以先正常建、再把执行日改回 70 天前构造「积压 3 期」
  await admin.post('/recurring', {
    name: '补扣测试', item_type: 'expense', item_amount: '100', item_category_id: catId, item_account_id: accId,
    frequency: 'monthly', next_run_at: today, auto_post: '1',
  });
  const catchId = Number(one(db, "SELECT id FROM recurring_rules WHERE name = '补扣测试'").id);
  // 先记下基线再改执行日：后台定时任务若恰好在这中间跑了一次，也不会把断言搞乱
  const beforeCatch = count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'recurring' AND note LIKE '%补扣测试%'");
  const dbw = require('../src/db');
  dbw.run('UPDATE recurring_rules SET next_run_at = ? WHERE id = ?', localDate(-70), catchId);
  await admin.post('/admin/run-scheduler', {});
  const catchRows = many(db, "SELECT txn_date, amount_cents FROM transactions WHERE source = 'recurring' AND note LIKE '%补扣测试%' ORDER BY txn_date");
  check('积压 3 期一次补齐', catchRows.length - beforeCatch === 3, `${beforeCatch} → ${catchRows.length}`);
  check('每期按自己的计划日期入账', new Set(catchRows.map((r) => r.txn_date)).size === catchRows.length,
    JSON.stringify(catchRows.map((r) => r.txn_date)));
  check('补扣后执行日落在未来', one(db, 'SELECT next_run_at AS n FROM recurring_rules WHERE id = ?', catchId).n > today);
  check('补扣多期会发通知', count("SELECT COUNT(*) AS c FROM notifications WHERE body LIKE '%recurring:catchup:%'") === 1);
  const catchNotif = await admin.get('/notifications');
  check('补扣通知的正文不显示去重键', !/\|recurring:catchup:/.test(catchNotif.text));

  /* ------------------------------ 周期账单：转账明细 / 每几期 / 快选 ------------------------------ */
  const recPage = await admin.get('/recurring');
  check('周期账单页有快选、「每几期」与转入账户',
    recPage.text.includes('rec-preset') && recPage.text.includes('name="interval_n"') && recPage.text.includes('name="item_to_account_id"'));
  // 转账明细：两端账户都要选，且不能是同一个（同一个账户的转账等于凭空记一笔）
  await admin.post('/recurring', {
    name: '转账缺转入', item_type: 'transfer', item_amount: '500', item_account_id: accId,
    frequency: 'monthly', next_run_at: today, auto_post: '1',
  });
  check('转账明细缺转入账户被拒', !one(db, "SELECT id FROM recurring_rules WHERE name = '转账缺转入'"));
  await admin.post('/recurring', {
    name: '转账同账户', item_type: 'transfer', item_amount: '500', item_account_id: accId, item_to_account_id: accId,
    frequency: 'monthly', next_run_at: today, auto_post: '1',
  });
  check('转账两端是同一账户被拒', !one(db, "SELECT id FROM recurring_rules WHERE name = '转账同账户'"));
  // 合法的转账规则：自动记账后转出减、转入加，且不挂分类
  const secondAcc = Number(one(db, 'SELECT id FROM accounts WHERE ledger_id = ? AND id != ? ORDER BY id LIMIT 1', ledgerId, accId).id);
  const fromBefore = Number(one(db, 'SELECT balance_cents AS b FROM accounts WHERE id = ?', accId).b);
  const toBefore = Number(one(db, 'SELECT balance_cents AS b FROM accounts WHERE id = ?', secondAcc).b);
  await admin.post('/recurring', {
    name: '自动转账', item_type: 'transfer', item_amount: '200', item_account_id: accId, item_to_account_id: secondAcc,
    frequency: 'monthly', next_run_at: today, auto_post: '1',
  });
  await admin.post('/admin/run-scheduler', {});
  const tRow = one(db, "SELECT type, account_id, to_account_id, category_id FROM transactions WHERE source = 'recurring' AND note LIKE '%自动转账%' ORDER BY id DESC LIMIT 1");
  check('转账明细自动入账：两端一减一加、不挂分类',
    !!tRow && tRow.type === 'transfer' && Number(tRow.account_id) === accId && Number(tRow.to_account_id) === secondAcc && tRow.category_id === null
    && Number(one(db, 'SELECT balance_cents AS b FROM accounts WHERE id = ?', accId).b) === fromBefore - 20000
    && Number(one(db, 'SELECT balance_cents AS b FROM accounts WHERE id = ?', secondAcc).b) === toBefore + 20000,
    JSON.stringify({ row: tRow, from: [fromBefore, Number(one(db, 'SELECT balance_cents AS b FROM accounts WHERE id = ?', accId).b)], to: [toBefore, Number(one(db, 'SELECT balance_cents AS b FROM accounts WHERE id = ?', secondAcc).b)] }));
  // 每几期：interval_n = 2 时执行日一次推两个月
  await admin.post('/recurring', {
    name: '每两月', item_type: 'expense', item_amount: '10', item_account_id: accId,
    frequency: 'monthly', interval_n: '2', next_run_at: today, auto_post: '1',
  });
  const biId = Number(one(db, "SELECT id FROM recurring_rules WHERE name = '每两月'").id);
  await admin.post('/admin/run-scheduler', {});
  const biNext = one(db, 'SELECT next_run_at AS n FROM recurring_rules WHERE id = ?', biId).n;
  const monthDiff = (a, b) => (Number(a.slice(0, 4)) - Number(b.slice(0, 4))) * 12 + Number(a.slice(5, 7)) - Number(b.slice(5, 7));
  check('「每几期」生效（每 2 个月）', monthDiff(biNext, today) === 2, `${today} → ${biNext}`);

  /* ------------------------------ 报表「全部」 ------------------------------ */
  const oldDate = localDate(-70);
  await createTxn({ type: 'expense', amount: '88.00', txn_date: oldDate, note: '两个月前' });
  const rep = await admin.get('/reports?preset=all');
  check('「全部」起始日取最早交易', rep.text.includes(`name="from" value="${oldDate}"`));
  const sumOf = (html) => {
    const m = html.match(/支出合计<\/div>\s*<div class="value amount expense">([^<]+)</);
    return m ? Number(m[1].replace(/,/g, '')) : NaN;
  };
  const expectedAll = count(
    "SELECT COALESCE(SUM(amount_base_cents), 0) AS c FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL AND type IN ('expense','fee')",
    ledgerId
  ) / 100;
  check('「全部」支出合计包含历史交易', Math.abs(sumOf(rep.text) - expectedAll) < 0.005, `${sumOf(rep.text)} vs ${expectedAll}`);

  /* ------------------------------ 预算与报表口径 ------------------------------ */
  await admin.post('/budgets', { name: '口径测试预算', scope: 'overall', period: 'monthly', amount: '10000', trigger_type: 'expense', alert_pct: '80' });
  await createTxn({ type: 'lend', amount: '500.00', merchant: '张三', note: '借出不计支出' });
  await createTxn({ type: 'expense', amount: '200.00', note: '口径测试支出' });
  const month = today.slice(0, 7);
  const expectedMonth = count(
    "SELECT COALESCE(SUM(amount_base_cents), 0) AS c FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL AND type IN ('expense','fee') AND txn_date BETWEEN ? AND ?",
    ledgerId, `${month}-01`, `${month}-31`
  ) / 100;
  const bp = await admin.get('/budgets');
  const used = (bp.text.match(/口径测试预算[\s\S]*?font-size:19px">([^<]+)</) || [])[1];
  check('预算已用不含借出，与报表口径一致', used && Math.abs(Number(used.replace(/,/g, '')) - expectedMonth) < 0.005, `${used} vs ${expectedMonth}`);
  check('报表本月支出与预算一致', Math.abs(sumOf((await admin.get('/reports?preset=month')).text) - expectedMonth) < 0.005);

  /* ------------------------------ 列表符号 ------------------------------ */
  await createTxn({ type: 'refund', amount: '50.00', category_id: incCatId, note: '退款测试' });
  const list = await admin.get('/transactions?q=' + encodeURIComponent('退款测试'));
  check('退款在列表显示为收入（+）', /txn-amt amount income[^>]*>\s*\+50\.00/.test(list.text));

  /* ------------------------------ 删除分类 ------------------------------ */
  await admin.post('/categories', { name: '测试父类', kind: 'expense', icon: '🧪', color: '#123456' });
  const parentId = Number(one(db, "SELECT id FROM categories WHERE name = '测试父类'").id);
  await admin.post('/categories', { name: '测试子类', kind: 'expense', parent_id: parentId, icon: '🧪' });
  const childId = Number(one(db, "SELECT id FROM categories WHERE name = '测试子类'").id);
  const tc = await createTxn({ type: 'expense', amount: '5.00', category_id: childId, note: '子类交易' });
  const delc = await admin.post(`/categories/${parentId}/delete`, {});
  check('子分类有交易时改为归档而非删除',
    Number(one(db, 'SELECT is_archived AS a FROM categories WHERE id = ?', parentId).a) === 1
    && Number(one(db, 'SELECT is_archived AS a FROM categories WHERE id = ?', childId).a) === 1
    && delc.text.includes('归档'));
  check('交易与分类的关联保留', Number(one(db, 'SELECT category_id AS c FROM transactions WHERE id = ?', tc.json.id).c) === childId);

  /* ------------------------------ 金额与汇率校验 ------------------------------ */
  const huge = await createTxn({ type: 'expense', amount: '99999999999999999999', note: '超大金额' });
  check('超大金额被拒', huge.status === 400 && huge.json && huge.json.error === '金额无效', JSON.stringify(huge.json));
  const inf = await createTxn({ type: 'expense', amount: '10.00', rate: 'Infinity', note: '非法汇率' });
  check('非法汇率按 1 处理', inf.json && inf.json.ok && Number(one(db, 'SELECT rate AS r FROM transactions WHERE id = ?', inf.json.id).r) === 1);

  /* ------------------------------ 新账本：跨账本引用 ------------------------------ */
  await admin.post('/ledgers', { name: '待删除账本', kind: 'travel', currency: 'CNY', with_default_accounts: '1' });
  const lid = Number(one(db, "SELECT id FROM ledgers WHERE name = '待删除账本'").id);
  const foreignAcc = Number(one(db, 'SELECT id FROM accounts WHERE ledger_id = ? ORDER BY id LIMIT 1', lid).id);
  // 新建账本后会自动切换过去：先切回原账本，再尝试引用另一个账本的账户
  await admin.post('/ledgers/switch', { ledger_id: ledgerId, back: '/' });
  const cross = await createTxn({ type: 'expense', amount: '1.00', account_id: foreignAcc, note: '跨账本账户' });
  check('不能用别的账本的账户记账', cross.status === 400 && cross.json && cross.json.error === '请选择账户', JSON.stringify(cross.json));

  /* ------------------------------ 删除账本 ------------------------------ */
  await admin.post('/ledgers/switch', { ledger_id: lid, back: '/' });
  const scan = await admin.postJson('/api/ai/chat', { images: [{ dataUrl: TINY_PNG, name: 'x.png' }], text: '' });
  const shot = scan.json && scan.json.images && scan.json.images[0];
  check('上传账单截图落盘', !!shot && uploadFiles().some((f) => f.endsWith(String(shot.rel).split('/').pop())), JSON.stringify(scan.json && scan.json.images));
  await admin.post('/subscriptions', { name: '测试订阅', amount: '10', cycle: 'monthly', anchor_day: '1', account_id: foreignAcc, auto_renew: '1', next_charge_at: today, status: 'active' });
  await admin.post('/settings/api-tokens', { name: '待删账本令牌' });
  const boundToken = one(db, "SELECT ledger_id AS l FROM api_tokens WHERE name = '待删账本令牌'");
  check('令牌绑定到当前账本', boundToken && Number(boundToken.l) === lid, JSON.stringify(boundToken));
  await admin.post('/ledgers/switch', { ledger_id: ledgerId, back: '/' });

  const filesBefore = uploadFiles().length;
  const delL = await admin.post(`/ledgers/${lid}/delete`, { confirm: '待删除账本' });
  check('删除账本成功', delL.status === 200 && count('SELECT COUNT(*) AS c FROM ledgers WHERE id = ?', lid) === 0, `HTTP ${delL.status}`);
  check('订阅 / 令牌一并清理',
    count('SELECT COUNT(*) AS c FROM subscriptions WHERE ledger_id = ?', lid) === 0
    && count('SELECT COUNT(*) AS c FROM api_tokens WHERE ledger_id = ?', lid) === 0);
  check('账单截图文件已从磁盘删除', uploadFiles().length === filesBefore - 1, `${filesBefore} → ${uploadFiles().length}`);
  await admin.post('/admin/run-scheduler', {});
  check('已删除账本不再产生扣费', count('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ?', lid) === 0);

  /* ------------------------------ 用户删除截图走回收站 ------------------------------ */
  {
    const up2 = await admin.postJson('/api/ai/chat', { images: [{ dataUrl: TINY_PNG, name: 'trash.png' }], text: '' });
    const shot2 = up2.json && up2.json.images && up2.json.images[0];
    check('（前置）上传一张待删的截图', !!shot2 && !!shot2.rel, JSON.stringify(up2.json && up2.json.images));
    const before2 = uploadFiles().length;
    const del2 = await admin.post(`/attachments/${shot2.id}/delete`, {});
    const trashFile = path.join(DATA_DIR, 'uploads', '.trash', String(shot2.rel));
    check('用户删除的截图进回收站（保留 30 天），在用的文件数减 1',
      fs.existsSync(trashFile) && uploadFiles().length === before2 - 1,
      `trash=${fs.existsSync(trashFile)} ${before2} → ${uploadFiles().length}`);
    check('回收站里的文件不对外提供', (await admin.get(`/uploads/.trash/${shot2.rel}`)).status === 404);
    check('删除提示写明保留 30 天', /data\/uploads\/\.trash 保留 30 天/.test(del2.text));
    check('库里的行立即删除', count('SELECT COUNT(*) AS c FROM attachments WHERE id = ?', shot2.id) === 0);
  }

  /* ------------------------------ 按名称纠正账户类型 ------------------------------ */
  // 存量账户是按旧规则建的（建户时不推断类型）：建一个「花呗」但类型是虚拟账户，
  // 账户页应提示类型与名称不符并给出一键纠正；纠正只改类型与默认图标，余额不动
  await admin.post('/accounts', { name: '花呗', type: 'virtual', icon: '📱', currency: 'CNY', initial_balance: '0' });
  const hbId = Number(one(db, "SELECT id FROM accounts WHERE ledger_id = ? AND name = '花呗' ORDER BY id DESC LIMIT 1", ledgerId).id);
  const accPage = await admin.get('/accounts');
  check('账户页提示类型与名称不符并给出一键纠正',
    accPage.text.includes('一键纠正') && accPage.text.includes('花呗') && accPage.text.includes('消费信贷'),
    accPage.text.includes('一键纠正') ? '有提示' : '没有提示');
  const fixed = await admin.post('/accounts/fix-types', {});
  const hbRow = one(db, 'SELECT type, icon, balance_cents, include_in_net FROM accounts WHERE id = ?', hbId);
  check('一键纠正后类型与图标变成推断值，余额与计入净资产不动',
    fixed.status === 200 && hbRow.type === 'consumer_credit' && hbRow.icon === '🧾'
      && Number(hbRow.balance_cents) === 0 && hbRow.include_in_net === 1,
    JSON.stringify(hbRow));
  const fixAgain = await admin.post('/accounts/fix-types', {});
  check('没有可纠正的账户时不再改任何东西', fixAgain.text.includes('没有需要纠正'), fixAgain.text.slice(0, 80));

  /* ------------------------------ CSV 导出 ------------------------------ */
  await createTxn({ type: 'expense', amount: '12.34', merchant: '=SUM(1,2)', note: '导出测试' });
  const csv = await admin.get('/export/csv');
  check('CSV 导出成功', csv.status === 200 && csv.text.startsWith('\uFEFF'));
  check('公式开头的商家被转义', csv.text.includes("'=SUM(1,2)"));
  check('负数金额不加前缀', /,-100\.00,/.test(csv.text) && !csv.text.includes("'-100.00"));
  const rows = count('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL', ledgerId);
  const lines = csv.text.replace(/^\uFEFF/, '').trim().split(/\r?\n/).length;
  check('导出没有静默截断', lines === rows + 1, `${lines} 行 / ${rows + 1}`);

  /* ------------------------------ 账户组合校验（回归） ------------------------------ */
  await admin.post('/accounts', { name: '投资账户', type: 'investment', currency: 'CNY', initial_balance: '0' });
  const investAccId = Number(one(db, "SELECT id FROM accounts WHERE name = '投资账户' ORDER BY id DESC LIMIT 1").id);
  // 只填投资账户、不填付款账户：单边入账会让净资产凭空增加，必须拒绝
  const halfBuy = await admin.req('POST', '/transactions', {
    form: { _csrf: admin.csrf, _json: '1', type: 'invest_buy', amount: '100.00', to_account_id: investAccId, txn_date: today, note: '单边买入' },
  });
  check('投资买入缺付款账户被拒',
    halfBuy.status === 400 && halfBuy.json && /投资交易需要选择资金账户与投资账户/.test(halfBuy.json.error || ''), JSON.stringify(halfBuy.json));
  const sameAcc = await admin.req('POST', '/transactions', {
    form: { _csrf: admin.csrf, _json: '1', type: 'invest_sell', amount: '100.00', account_id: accId, to_account_id: accId, txn_date: today, note: '同账户卖出' },
  });
  check('投资卖出两侧同一账户被拒', sameAcc.status === 400 && sameAcc.json && sameAcc.json.error === '转出与转入账户不能相同', JSON.stringify(sameAcc.json));
  const noAccRefund = await admin.req('POST', '/transactions', {
    form: { _csrf: admin.csrf, _json: '1', type: 'refund', amount: '10.00', account_id: '', txn_date: today, note: '无账户退款' },
  });
  check('退款缺账户被拒（不再出现「报表记了钱、余额不动」）',
    noAccRefund.status === 400 && noAccRefund.json && noAccRefund.json.error === '请选择账户', JSON.stringify(noAccRefund.json));

  /* ------------------------------ 编辑保留已停用账户（回归） ------------------------------ */
  await admin.post('/accounts', { name: '待停用账户', type: 'cash', currency: 'CNY', initial_balance: '0' });
  const archAccId = Number(one(db, "SELECT id FROM accounts WHERE name = '待停用账户' ORDER BY id DESC LIMIT 1").id);
  const archTxn = await admin.req('POST', '/transactions', {
    form: { _csrf: admin.csrf, _json: '1', type: 'expense', amount: '7.00', account_id: archAccId, category_id: catId, txn_date: today, note: '停用账户交易' },
  });
  await admin.post(`/accounts/${archAccId}/archive`, {});
  // 已停用账户不能再记账：停用账户不进账户总览与净资产，记进去的钱会凭空消失
  const archNew = await admin.req('POST', '/transactions', {
    form: { _csrf: admin.csrf, _json: '1', type: 'expense', amount: '1.00', account_id: archAccId, category_id: catId, txn_date: today, note: '停用账户新记账' },
  });
  check('已停用账户不能再记账（钱不会从净资产里凭空消失）',
    archNew.status === 400 && /已停用/.test((archNew.json && archNew.json.error) || archNew.text), `HTTP ${archNew.status}`);
  const editPage = await admin.get(`/transactions/${archTxn.json.id}/edit`);
  check('编辑页仍列出已停用账户并保持选中',
    new RegExp(`value="${archAccId}"[^>]*selected`).test(editPage.text) && editPage.text.includes('（已归档）'), `HTTP ${editPage.status}`);
  const archBal = Number(one(db, 'SELECT balance_cents AS b FROM accounts WHERE id = ?', archAccId).b);
  const blankEdit = await admin.req('POST', `/transactions/${archTxn.json.id}`, {
    form: { _csrf: admin.csrf, _json: '1', type: 'expense', amount: '7.00', account_id: '', category_id: catId, txn_date: today, note: '停用账户交易' },
  });
  check('编辑时把账户清空会被拒绝（不再静默把金额从余额里抹掉）',
    blankEdit.status === 400 && blankEdit.text.includes('请选择账户'), `HTTP ${blankEdit.status}`);
  check('被拒后账户与余额都没变',
    Number(one(db, 'SELECT account_id AS a FROM transactions WHERE id = ?', archTxn.json.id).a) === archAccId
    && Number(one(db, 'SELECT balance_cents AS b FROM accounts WHERE id = ?', archAccId).b) === archBal);

  /* ------------------------------ 软删恢复：分摊保留 + 余额重算（回归） ------------------------------ */
  const splitTxn = await admin.req('POST', '/transactions', {
    form: {
      _csrf: admin.csrf, _json: '1', type: 'expense', amount: '40.00', account_id: accId, category_id: catId, txn_date: today,
      note: '分摊恢复', split_name: ['甲', '乙'], split_amount: ['20.00', '20.00'],
    },
  });
  const balBeforeDel = balance();
  await admin.post('/transactions/bulk', { action: 'delete', ids: [splitTxn.json.id], back: '/transactions' });
  check('软删后余额已按删除重算', balance() === balBeforeDel + 4000, `${balBeforeDel} → ${balance()}`);
  check('软删不再硬删分摊明细', count('SELECT COUNT(*) AS c FROM splits WHERE transaction_id = ?', splitTxn.json.id) === 2);
  const restored = await admin.post('/transactions/bulk', { action: 'restore', ids: [splitTxn.json.id], back: '/transactions' });
  check('恢复成功', restored.status === 200 && restored.text.includes('已恢复'), `HTTP ${restored.status}`);
  check('恢复后余额重算回原值', balance() === balBeforeDel, `${balance()} vs ${balBeforeDel}`);
  check('恢复后分摊明细仍在', count('SELECT COUNT(*) AS c FROM splits WHERE transaction_id = ?', splitTxn.json.id) === 2);

  // 编辑时把分摊人全部删掉：表单提交的 splits 为空数组，旧分摊必须真的清掉，否则下次打开编辑页又出现
  await admin.req('POST', `/transactions/${splitTxn.json.id}`, {
    form: { _csrf: admin.csrf, _json: '1', type: 'expense', amount: '40.00', account_id: accId, category_id: catId, txn_date: today, note: '分摊恢复' },
  });
  check('编辑时清空分摊人会真的删掉旧分摊',
    count('SELECT COUNT(*) AS c FROM splits WHERE transaction_id = ?', splitTxn.json.id) === 0
    && !((one(db, 'SELECT group_id AS g FROM transactions WHERE id = ?', splitTxn.json.id) || {}).g),
    `splits ${count('SELECT COUNT(*) AS c FROM splits WHERE transaction_id = ?', splitTxn.json.id)}`);

  /* ------------------------------ 编辑预算保留未提交字段（回归） ------------------------------ */
  const monthStart = `${today.slice(0, 7)}-01`;
  const monthEnd = `${today.slice(0, 7)}-28`;
  await admin.post('/budgets', {
    name: '收入型预算', scope: 'overall', period: 'custom', amount: '5000', trigger_type: 'income',
    alert_pct: '80', start_date: monthStart, end_date: monthEnd,
  });
  const incBudget = one(db, "SELECT * FROM budgets WHERE name = '收入型预算'");
  // 编辑表单只提交 name/amount/period/alert_pct/scope/category_id/account_id/is_active
  await admin.post(`/budgets/${incBudget.id}`, {
    name: '收入型预算', scope: 'overall', period: 'custom', amount: '6000', alert_pct: '80',
    category_id: '', account_id: '', is_active: '1',
  });
  const afterBudget = one(db, 'SELECT * FROM budgets WHERE id = ?', incBudget.id);
  check('编辑预算不会把收入型改成支出型',
    afterBudget.trigger_type === 'income' && Number(afterBudget.amount_cents) === 600000,
    `${afterBudget.trigger_type} / ${afterBudget.amount_cents}`);
  check('编辑预算保留自定义区间起止日期',
    afterBudget.start_date === monthStart && afterBudget.end_date === monthEnd,
    `${afterBudget.start_date} ~ ${afterBudget.end_date}`);

  /* ------------------------------ 备份包含最新数据（回归） ------------------------------ */
  const marker = `备份前刚写入-${Date.now()}`;
  await createTxn({ type: 'expense', amount: '1.00', note: marker });
  // 下载整库是有副作用的动作（落临时文件 + 写审计），必须是 POST + CSRF
  const bk = await admin.post('/backup/db', {});
  const bkFile = path.join(os.tmpdir(), `hl-backup-${Date.now()}.db`);
  fs.writeFileSync(bkFile, bk.buf);
  let bkFound;
  try {
    const bdb = new DatabaseSync(bkFile, { readOnly: true });
    bkFound = Number(one(bdb, 'SELECT COUNT(*) AS c FROM transactions WHERE note = ?', marker).c);
    bdb.close();
  } catch (e) { bkFound = -1; console.log('  （备份文件无法打开：' + e.message + '）'); }
  fs.unlinkSync(bkFile);
  check('下载的备份包含刚写入的流水（WAL 已先 checkpoint）', bk.status === 200 && bkFound === 1, `HTTP ${bk.status} / 命中 ${bkFound}`);
  const leftovers = DATA_DIR ? fs.readdirSync(DATA_DIR).filter((f) => /^backup-.*\.db-(wal|shm)$/.test(f)) : [];
  check('备份不再残留 backup-*.db-wal/-shm', leftovers.length === 0, leftovers.join(','));

  /* ------------------------------ 删用户：独享账本转给执行者而不是被删掉（回归） ------------------------------ */
  // 旧实现：账本没有其他可写成员时直接级联硬删（流水 / 账户 / 订阅 / 磁盘截图一起没），而确认文案写的是「转交」。
  // 注册时自动建的个人账本只有本人一个成员，所以每个被删用户都命中。现在与硬删分支同一口径：
  // 转给执行删除的管理员并补上成员关系（写权限只看 ledger_members.role）。
  const victim = makeClient();
  const vName = `victim${Date.now()}`;
  const vPw = crypto.randomBytes(12).toString('base64url'); // 口令随机生成，源码里不写口令字面量
  await victim.get('/register');
  // 带上环境变量里的邀请码：宿主若给跑批注入了 REGISTER_INVITE_CODE（注册闸门启用），这条注册才不会假红
  const reg = await victim.post('/register', { username: vName, password: vPw, password2: vPw, display_name: '待删用户', invite_code: String(process.env.REGISTER_INVITE_CODE || '') });
  const vUser = one(db, 'SELECT id FROM users WHERE username = ?', vName);
  const vLedger = vUser ? one(db, 'SELECT id FROM ledgers WHERE owner_id = ?', vUser.id) : null;
  check('注册第二个用户并自动建账本', reg.status === 200 && !!vLedger, `HTTP ${reg.status}`);
  if (vLedger) {
    const vAcc = Number(one(db, 'SELECT id FROM accounts WHERE ledger_id = ? ORDER BY id LIMIT 1', vLedger.id).id);
    await victim.post('/subscriptions', {
      name: '孤儿订阅', amount: '9.9', cycle: 'monthly', anchor_day: '1', account_id: vAcc,
      auto_renew: '1', next_charge_at: today, status: 'active',
    });
    check('待删用户名下有订阅', count('SELECT COUNT(*) AS c FROM subscriptions WHERE ledger_id = ?', vLedger.id) === 1);
    const delUser = await admin.post(`/admin/users/${vUser.id}`, { action: 'delete', hard: '1' });
    check('删除用户成功', delUser.status === 200, `HTTP ${delUser.status}`);
    const adminId = Number(one(db, 'SELECT id FROM users WHERE username = ?', ADMIN_USER).id);
    const afterLedger = one(db, 'SELECT owner_id FROM ledgers WHERE id = ?', vLedger.id);
    check('其独享账本没有被删掉，转给了执行删除的管理员',
      !!afterLedger && Number(afterLedger.owner_id) === adminId
      && count('SELECT COUNT(*) AS c FROM ledger_members WHERE ledger_id = ? AND user_id = ? AND role = ?', vLedger.id, adminId, 'owner') === 1,
      `owner=${afterLedger ? afterLedger.owner_id : '账本没了'} / 期望 ${adminId}`);
    check('账本里的订阅与账户一条都没丢',
      count('SELECT COUNT(*) AS c FROM subscriptions WHERE ledger_id = ?', vLedger.id) === 1
      && count('SELECT COUNT(*) AS c FROM accounts WHERE ledger_id = ?', vLedger.id) > 0);
    check('被删用户不再是该账本成员',
      count('SELECT COUNT(*) AS c FROM ledger_members WHERE ledger_id = ? AND user_id = ?', vLedger.id, vUser.id) === 0);
    await admin.post('/admin/run-scheduler', {});
    check('账本仍然活着：调度器照常为它的订阅扣费，不再产生指向已删账本的孤儿流水',
      count('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ?', vLedger.id) > 0);
  }

  /* ------------------------------ 净资产口径一致（回归） ------------------------------ */
  // 曲线（netWorthTrend）必须与「当前净资产」卡片（accountOverview.net）同口径：
  // 上面已停用了一个有余额的账户，旧实现把它算进曲线，两个数字就对不上
  const repNet = await admin.get('/reports');
  const cardNet = (repNet.text.match(/当前净资产\s*<b class="amount">¥([^<]+)<\/b>/) || [])[1];
  const curve = [...repNet.text.matchAll(/<title>净资产 [^：]*：([^<]+)<\/title>/g)].map((m) => m[1]);
  check('净资产曲线末端与「当前净资产」一致（已归档账户不计入）',
    !!cardNet && curve.length > 0 && curve[curve.length - 1] === cardNet,
    `曲线 ${curve[curve.length - 1]} / 卡片 ${cardNet}`);

  // 把一个账户调成负余额（透支）：旧口径下它既不进总资产、又进净资产，三个数就对不上
  await admin.post(`/accounts/${investAccId}/adjust`, { actual_balance: '-50.00', note: '透支口径测试' });
  const repNet2 = await admin.get('/reports');
  const cents = (re) => { const m = repNet2.text.match(re); return m ? Math.round(Number(m[1].replace(/,/g, '')) * 100) : NaN; };
  const netC = cents(/当前净资产\s*<b class="amount">¥([^<]+)<\/b>/);
  const assetC = cents(/总资产\s*<b class="amount">¥([^<]+)<\/b>/);
  const liabC = cents(/总负债\s*<b class="amount expense">¥([^<]+)<\/b>/);
  check('总资产 − 总负债 = 净资产（含负余额账户）',
    Number.isFinite(netC) && Number.isFinite(assetC) && Number.isFinite(liabC) && assetC - liabC === netC,
    `${assetC} − ${liabC} = ${assetC - liabC} / 净资产 ${netC}`);

  /* ------------------------------ 归档账本不再预警（回归） ------------------------------ */
  // 预算 / 借贷 / 目标预警都 JOIN 了 ledgers 过滤归档账本；JOIN 写错会被 runDaily 的 try/catch 吞掉、预警静默失效
  await admin.post('/budgets', { name: '预警回归预算', scope: 'overall', period: 'monthly', amount: '0.01', trigger_type: 'expense', alert_pct: '80' });
  await admin.post('/admin/run-scheduler', {});
  check('在用账本的预算预警仍会推送', count("SELECT COUNT(*) AS c FROM notifications WHERE title LIKE '%预警回归预算%'") >= 1);

  await admin.post('/ledgers', { name: '归档预警账本', kind: 'project', currency: 'CNY', with_default_accounts: '1' });
  const archLedgerId = Number(one(db, "SELECT id FROM ledgers WHERE name = '归档预警账本'").id);
  const archLedgerAcc = Number(one(db, 'SELECT id FROM accounts WHERE ledger_id = ? ORDER BY id LIMIT 1', archLedgerId).id);
  await admin.post('/budgets', { name: '归档后不该预警', scope: 'overall', period: 'monthly', amount: '0.01', trigger_type: 'expense', alert_pct: '80' });
  await admin.req('POST', '/transactions', {
    form: { _csrf: admin.csrf, _json: '1', type: 'expense', amount: '1.00', account_id: archLedgerAcc, txn_date: today, note: '归档账本支出' },
  });
  await admin.post(`/ledgers/${archLedgerId}/archive`, {});
  await admin.post('/admin/run-scheduler', {});
  check('已归档账本不再推送预算预警', count("SELECT COUNT(*) AS c FROM notifications WHERE title LIKE '%归档后不该预警%'") === 0);

  /* ------------------------------ 外币门禁（K1） ------------------------------ */
  // 新建账本后会自动切换过去：先切回原账本
  await admin.post('/ledgers/switch', { ledger_id: ledgerId, back: '/' });
  const fxNoRate = await createTxn({ type: 'expense', amount: '35.00', currency: 'USD', note: '外币无汇率' });
  check('外币不传汇率被拒（不再把 35 美元静默记成 35 元）',
    fxNoRate.status === 400 && !!fxNoRate.json && /rate/.test(fxNoRate.json.error || ''), JSON.stringify(fxNoRate.json));
  const fxOne = await createTxn({ type: 'expense', amount: '35.00', currency: 'USD', rate: '1', note: '外币汇率 1' });
  check('外币 rate=1 被拒（网页汇率框默认值就是 1）',
    fxOne.status === 400 && !!fxOne.json && /rate/.test(fxOne.json.error || ''), JSON.stringify(fxOne.json));
  const fxOk = await createTxn({ type: 'expense', amount: '35.00', currency: 'USD', rate: '7.15', note: '外币带汇率' });
  const fxRow = fxOk.json && fxOk.json.id
    ? one(db, 'SELECT amount_cents, rate, amount_base_cents, currency FROM transactions WHERE id = ?', fxOk.json.id)
    : null;
  check('外币传 7.15 按汇率折算',
    !!fxRow && Number(fxRow.amount_cents) === 3500 && Number(fxRow.rate) === 7.15
    && Number(fxRow.amount_base_cents) === 25025 && fxRow.currency === 'USD', JSON.stringify(fxRow));

  /* ------------------------------ 日期必须是真实存在的日期（K2） ------------------------------ */
  const badMonth = await createTxn({ type: 'expense', amount: '1.00', txn_date: '2026-13-45', note: '非法日期' });
  const badDay = await createTxn({ type: 'expense', amount: '1.00', txn_date: '2026-02-30', note: '非法日期' });
  check('非法日期 2026-13-45 / 2026-02-30 被拒（不再静默换成今天）',
    badMonth.status === 400 && badDay.status === 400
    && /日期无效/.test((badMonth.json && badMonth.json.error) || '') && /日期无效/.test((badDay.json && badDay.json.error) || ''),
    `HTTP ${badMonth.status} / ${badDay.status}`);
  const leap = await createTxn({ type: 'expense', amount: '1.00', txn_date: '2024-02-29', note: '闰年日期' });
  check('2024-02-29 正常入库',
    !!leap.json && !!leap.json.ok
    && one(db, 'SELECT txn_date AS d FROM transactions WHERE id = ?', leap.json.id).d === '2024-02-29', JSON.stringify(leap.json));

  /* ------------------------------ 分类与收支类型匹配（K3） ------------------------------ */
  const wrongCat = await createTxn({ type: 'income', amount: '100.00', category_id: catId, note: '收入选支出分类' });
  check('收入类型选支出分类被拒',
    wrongCat.status === 400 && !!wrongCat.json && /收入类记录不能选支出分类/.test(wrongCat.json.error || ''), JSON.stringify(wrongCat.json));
  const rightCat = await createTxn({ type: 'income', amount: '100.00', category_id: incCatId, note: '收入选收入分类' });
  check('收入类型选收入分类正常入库', !!rightCat.json && !!rightCat.json.ok, JSON.stringify(rightCat.json));

  /* ------------------------------ AA 分摊校验（K4） ------------------------------ */
  const txnCountBefore = count('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ?', ledgerId);
  const negSplit = await admin.req('POST', '/transactions', {
    form: {
      _csrf: admin.csrf, _json: '1', type: 'expense', amount: '40.00', account_id: accId, category_id: catId, txn_date: today,
      note: '负数分摊', split_name: ['甲', '乙'], split_amount: ['-20.00', '20.00'],
    },
  });
  const overSplit = await admin.req('POST', '/transactions', {
    form: {
      _csrf: admin.csrf, _json: '1', type: 'expense', amount: '40.00', account_id: accId, category_id: catId, txn_date: today,
      note: '超额分摊', split_name: ['甲', '乙'], split_amount: ['30.00', '20.00'],
    },
  });
  check('分摊含负数 / 合计超额都被拒',
    negSplit.status === 400 && overSplit.status === 400
    && /AA 分摊第 \d+ 行的金额必须是大于 0 的数字/.test((negSplit.json && negSplit.json.error) || '')
    && /合计超过了这一笔的金额/.test((overSplit.json && overSplit.json.error) || ''),
    `HTTP ${negSplit.status} / ${overSplit.status}`);
  check('被拒的分摊不产生任何流水', count('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ?', ledgerId) === txnCountBefore);

  /* ------------------------------ 借贷类必须填对方名称（K5） ------------------------------ */
  const noMerchant = await createTxn({ type: 'lend', amount: '10.00', merchant: '', note: '借出没写对方' });
  check('lend 不填商家被拒',
    noMerchant.status === 400 && !!noMerchant.json && /借贷类记录必须填写对方名称/.test(noMerchant.json.error || ''), JSON.stringify(noMerchant.json));

  /* ------------------------------ 借贷台账：对手方归一化与 id 稳定（K6） ------------------------------ */
  const cpA = `对手方A${Date.now()}`;
  const autoDebtOf = (cp) => one(db, "SELECT * FROM debts WHERE ledger_id = ? AND note = '系统自动汇总' AND counterparty = ?", ledgerId, cp);
  await createTxn({ type: 'lend', amount: '100.00', merchant: cpA, note: 'K6借出' });
  const rowA = autoDebtOf(cpA);
  check('借出后生成自动台账', !!rowA && Number(rowA.balance_cents) === 10000 && rowA.status === 'open', JSON.stringify(rowA));
  await createTxn({ type: 'expense', amount: '1.00', note: '无关支出' });
  const rowA2 = autoDebtOf(cpA);
  check('记一笔无关流水后自动台账 id 不变', !!rowA && !!rowA2 && Number(rowA2.id) === Number(rowA.id), `${rowA && rowA.id} → ${rowA2 && rowA2.id}`);
  const repayA = await createTxn({ type: 'repay_receive', amount: '100.00', merchant: `${cpA} `, note: 'K6收回（商家多一个空格）' });
  const rowA3 = autoDebtOf(cpA);
  check('商家多一个空格也能核销：自动台账余额归零',
    !!rowA3 && Number(rowA3.balance_cents) === 0 && rowA3.status === 'closed' && Number(rowA3.id) === Number(rowA.id),
    JSON.stringify(rowA3));
  check('写入的商家已去掉首尾空格',
    !!repayA.json && one(db, 'SELECT merchant AS m FROM transactions WHERE id = ?', repayA.json.id).m === cpA);

  // 手工台账与自动台账并存：核销手工那条，自动台账余额不能跟着变
  const cpB = `对手方B${Date.now()}`;
  await createTxn({ type: 'lend', amount: '100.00', merchant: cpB, note: 'K6借出B' });
  const autoB0 = autoDebtOf(cpB);
  await admin.post('/debts', { counterparty: cpB, amount: '50.00', direction: 'receivable', account_id: accId, date: today, note: '手工台账' });
  const manualB = one(db, "SELECT * FROM debts WHERE ledger_id = ? AND note != '系统自动汇总' AND counterparty = ? ORDER BY id DESC LIMIT 1", ledgerId, cpB);
  check('手工台账已建立', !!manualB && Number(manualB.balance_cents) === 5000, JSON.stringify(manualB));
  await admin.post(`/debts/${manualB.id}/settle`, { amount: '50.00', account_id: accId });
  const autoB1 = autoDebtOf(cpB);
  check('核销手工台账不影响同名的自动台账',
    !!autoB0 && !!autoB1 && Number(autoB1.balance_cents) === Number(autoB0.balance_cents) && Number(autoB1.id) === Number(autoB0.id),
    `${autoB0 && autoB0.balance_cents} → ${autoB1 && autoB1.balance_cents}`);

  // 超额核销必须拒绝：原来会静默截断到余额，多收的钱凭空消失
  const cpC = `对手方C${Date.now()}`;
  await admin.post('/debts', { counterparty: cpC, amount: '50.00', direction: 'receivable', account_id: accId, date: today, note: '超额测试' });
  const manualC = one(db, "SELECT * FROM debts WHERE ledger_id = ? AND note != '系统自动汇总' AND counterparty = ? ORDER BY id DESC LIMIT 1", ledgerId, cpC);
  const overC = await admin.post(`/debts/${manualC.id}/settle`, { amount: '80.00', account_id: accId });
  const manualC2 = one(db, 'SELECT * FROM debts WHERE id = ?', manualC.id);
  const txnC = one(db, 'SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND merchant = ?', ledgerId, cpC);
  check('超额核销被拒：台账余额不变且不产生流水',
    overC.text.includes('超过未结余额') && Number(manualC2.balance_cents) === 5000 && Number(txnC.c) === 0,
    `余额 ${manualC2.balance_cents} / 流水 ${txnC.c} / 提示 ${overC.text.includes('超过未结余额')}`);
  // 恰好等于余额仍可正常核销
  await admin.post(`/debts/${manualC.id}/settle`, { amount: '50.00', account_id: accId });
  const manualC3 = one(db, 'SELECT * FROM debts WHERE id = ?', manualC.id);
  check('等于余额的核销正常完成', Number(manualC3.balance_cents) === 0 && manualC3.status === 'closed', JSON.stringify({ b: manualC3.balance_cents, s: manualC3.status }));

  // 双击核销：表单带上打开页面时的未结余额，第二次提交与库里不一致就拒绝（否则会记两笔流水、台账只减一次）
  const cpDbl = `对手方双击${Date.now()}`;
  await admin.post('/debts', { counterparty: cpDbl, amount: '30.00', direction: 'receivable', account_id: accId, date: today, note: '双击测试' });
  const manualDbl = one(db, "SELECT * FROM debts WHERE ledger_id = ? AND note != '系统自动汇总' AND counterparty = ? ORDER BY id DESC LIMIT 1", ledgerId, cpDbl);
  const firstDbl = await admin.post(`/debts/${manualDbl.id}/settle`, { amount: '10.00', account_id: accId, expect_balance: String(manualDbl.balance_cents) });
  const staleDbl = await admin.post(`/debts/${manualDbl.id}/settle`, { amount: '10.00', account_id: accId, expect_balance: String(manualDbl.balance_cents) });
  const txnDbl = one(db, 'SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND merchant = ?', ledgerId, cpDbl);
  check('双击核销：带着旧余额的第二次提交被拒，只记一笔流水',
    firstDbl.status < 400 && staleDbl.text.includes('余额已经变了') && Number(txnDbl.c) === 1,
    `第二次提示 ${staleDbl.text.includes('余额已经变了')} / 流水 ${txnDbl.c}`);
  const freshDbl = await admin.post(`/debts/${manualDbl.id}/settle`, { amount: '10.00', account_id: accId, expect_balance: '2000' });
  const txnDbl2 = one(db, 'SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND merchant = ?', ledgerId, cpDbl);
  check('带上当前余额的核销照常成功', freshDbl.status < 400 && Number(txnDbl2.c) === 2, `流水 ${txnDbl2.c}`);

  /* ---------- 收 / 还款必须对得上同方向的本金（原来对不上就被 syncDebts 静默丢掉：钱动了、台账不减） ---------- */
  {
    const cpDir = `方向回归${Date.now()}`;
    await createTxn({ type: 'lend', amount: '100.00', merchant: cpDir, note: '方向回归-借出' });
    const auto0 = autoDebtOf(cpDir);
    check('（前置）借出后自动台账 100.00', !!auto0 && Number(auto0.balance_cents) === 10000, JSON.stringify(auto0));

    // ① 方向记反：对「别人欠我」的人记「偿还借款」
    const reversed = await createTxn({ type: 'repay_pay', amount: '50.00', merchant: cpDir, note: '方向记反' });
    check('方向记反的还款被拒并说清该记什么（原来钱往反方向流、台账不动、界面零提示）',
      reversed.status === 400 && String((reversed.json && reversed.json.error) || '').includes('方向记反了'),
      `HTTP ${reversed.status} ${JSON.stringify(reversed.json)}`);
    check('被拒的还款没有落库、台账没变',
      count('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND merchant = ? AND type = ?', ledgerId, cpDir, 'repay_pay') === 0
      && Number(autoDebtOf(cpDir).balance_cents) === 10000);

    // ② 根本没有本金的人记「收回借款」
    const orphan = await createTxn({ type: 'repay_receive', amount: '50.00', merchant: `${cpDir}-无本金`, note: '孤儿还款' });
    check('没有本金的还款被拒并指向手工台账',
      orphan.status === 400 && String((orphan.json && orphan.json.error) || '').includes('手工建一条台账'),
      `HTTP ${orphan.status} ${JSON.stringify(orphan.json)}`);

    // ③ 方向正确照常成功，台账减少
    const good = await createTxn({ type: 'repay_receive', amount: '40.00', merchant: cpDir, note: '方向正确' });
    const auto1 = autoDebtOf(cpDir);
    check('方向正确的还款入库且台账减少（100 → 60）',
      !!good.json && good.json.ok === true && Number(auto1.balance_cents) === 6000,
      `HTTP ${good.status} 台账 ${auto1 && auto1.balance_cents}`);

    // ④ 手工台账核销走 related_id，不看流水本金，照常成功
    const cpManual = `${cpDir}-手工`;
    await admin.post('/debts', { counterparty: cpManual, amount: '30.00', direction: 'receivable', account_id: accId, date: today, note: '手工台账-方向回归' });
    const manualRow = one(db, "SELECT id AS i FROM debts WHERE ledger_id = ? AND counterparty = ? AND note != '系统自动汇总' ORDER BY id DESC LIMIT 1", ledgerId, cpManual);
    const settleManual = await admin.post(`/debts/${manualRow.i}/settle`, { amount: '30.00', account_id: accId });
    const manualAfter = one(db, 'SELECT balance_cents AS b, status AS s FROM debts WHERE id = ?', manualRow.i);
    check('手工台账核销照常成功（related_id 的还款不看流水本金）',
      settleManual.status < 400 && Number(manualAfter.b) === 0 && manualAfter.s === 'closed',
      `HTTP ${settleManual.status} 余额 ${manualAfter.b} / ${manualAfter.s}`);

    // ⑤ 批量写入：一笔孤儿还款只跳过该笔，其余照常
    const batch = await admin.postJson('/api/ai/confirm', {
      source: 'ai_chat',
      items: [
        { type: 'expense', amount_cents: 100, account_id: accId, txn_date: today, merchant: '批量方向回归-正常', note: '批量方向回归' },
        { type: 'repay_pay', amount_cents: 100, account_id: accId, txn_date: today, merchant: `${cpDir}-批量无本金`, note: '批量孤儿' },
      ],
    });
    const b = batch.json || {};
    check('批量里的一笔孤儿还款只跳过该笔（其余照常入库）',
      b.created === 1 && (b.errors || []).length === 1 && String(b.errors[0] || '').includes('没有找到')
      && JSON.stringify(b.failed_indexes) === '[1]',
      JSON.stringify({ created: b.created, errors: b.errors, failed: b.failed_indexes }).slice(0, 240));
  }

  // 金额填了但解析不出来（输入框的 pattern 放行「1.2.3」这类写法）：必须报错。
  // 原来 parseAmountToCents 返回 0 会被当成「留空 = 全额核销」，整笔债被一次结清
  const cpD = `对手方D${Date.now()}`;
  await admin.post('/debts', { counterparty: cpD, amount: '50.00', direction: 'receivable', account_id: accId, date: today, note: '格式测试' });
  const manualD = one(db, "SELECT * FROM debts WHERE ledger_id = ? AND note != '系统自动汇总' AND counterparty = ? ORDER BY id DESC LIMIT 1", ledgerId, cpD);
  const badD = await admin.post(`/debts/${manualD.id}/settle`, { amount: '1.2.3', account_id: accId });
  const manualD2 = one(db, 'SELECT * FROM debts WHERE id = ?', manualD.id);
  const txnD = one(db, 'SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND merchant = ?', ledgerId, cpD);
  check('核销金额格式不对：报错而不是静默全额结清',
    badD.text.includes('金额格式不对') && Number(manualD2.balance_cents) === 5000 && Number(txnD.c) === 0,
    `余额 ${manualD2.balance_cents} / 流水 ${txnD.c} / 提示 ${badD.text.includes('金额格式不对')}`);
  await admin.post(`/debts/${manualD.id}/settle`, { amount: '', account_id: accId });
  const manualD3 = one(db, 'SELECT * FROM debts WHERE id = ?', manualD.id);
  check('核销金额留空：按未结余额全额核销', Number(manualD3.balance_cents) === 0 && manualD3.status === 'closed',
    JSON.stringify({ b: manualD3.balance_cents, s: manualD3.status }));

  // 删掉核销流水：手工台账余额要加回去，否则台账显示已核销、账户里的钱却已经回来了
  const cpE = `对手方E${Date.now()}`;
  await admin.post('/debts', { counterparty: cpE, amount: '80.00', direction: 'receivable', account_id: accId, date: today, note: '回滚测试' });
  const manualE = one(db, "SELECT * FROM debts WHERE ledger_id = ? AND note != '系统自动汇总' AND counterparty = ? ORDER BY id DESC LIMIT 1", ledgerId, cpE);
  await admin.post(`/debts/${manualE.id}/settle`, { amount: '30.00', account_id: accId });
  const repayE = one(db, "SELECT * FROM transactions WHERE ledger_id = ? AND merchant = ? AND type = 'repay_receive' ORDER BY id DESC LIMIT 1", ledgerId, cpE);
  const beforeDel = one(db, 'SELECT balance_cents FROM debts WHERE id = ?', manualE.id);
  await admin.post(`/transactions/${repayE.id}/delete`, { _json: '1' });
  const afterDel = one(db, 'SELECT balance_cents, status FROM debts WHERE id = ?', manualE.id);
  check('删除核销流水：手工台账余额回滚、状态重新打开',
    Number(beforeDel.balance_cents) === 5000 && Number(afterDel.balance_cents) === 8000 && afterDel.status === 'open',
    `${beforeDel.balance_cents} → ${afterDel.balance_cents} / ${afterDel.status}`);

  /* ------------------------------ 净资产含借贷（K9） ------------------------------ */
  // 借出只是把钱从账户换成应收：净资产不该因此变少
  const txnLibK9 = require('../src/lib/txn');
  const netBefore = Number(txnLibK9.accountOverview(ledgerId).net);
  await createTxn({ type: 'lend', amount: '100.00', merchant: `净资产对手方${Date.now()}`, note: 'K9借出' });
  const ov = txnLibK9.accountOverview(ledgerId);
  check('借出后净资产不变（账户少 100、应收多 100）', Number(ov.net) === netBefore, `${netBefore} → ${ov.net}`);
  check('总资产 − 总负债 = 净资产（含应收应付）', Number(ov.assets) - Number(ov.liabilities) === Number(ov.net),
    `资产 ${ov.assets} − 负债 ${ov.liabilities} = ${ov.net}`);
  check('应收已计入总资产', Number(ov.receivable) > 0, `应收 ${ov.receivable} / 应付 ${ov.payable}`);

  /* ------------------------------ 报销联动（K8） ------------------------------ */
  const rExp = await createTxn({ type: 'expense', amount: '60.00', is_reimbursable: '1', note: 'K8待报销' });
  const rExpId = rExp.json.id;
  const reimbursedAt = () => one(db, 'SELECT reimbursed_at AS r FROM transactions WHERE id = ?', rExpId).r;
  const latestReimburse = (alive) => one(
    db, `SELECT id FROM transactions WHERE ledger_id = ? AND type = 'reimburse'${alive ? ' AND deleted_at IS NULL' : ''} ORDER BY id DESC LIMIT 1`, ledgerId
  );
  await admin.post('/transactions/bulk', { action: 'reimburse', ids: [rExpId], account_id: accId, back: '/transactions' });
  const r1 = latestReimburse(true);
  check('报销后原支出标为已报销', !!reimbursedAt(), String(reimbursedAt()));
  await admin.post('/transactions/bulk', { action: 'delete', ids: [r1.id], back: '/transactions' });
  check('删掉报销入账后原支出回到待报销', !reimbursedAt(), String(reimbursedAt()));
  const again = await admin.post('/transactions/bulk', { action: 'reimburse', ids: [rExpId], account_id: accId, back: '/transactions' });
  check('原支出可以再次报销', again.text.includes('已标记 1 笔为已报销'), again.text.slice(0, 80));
  const r2 = latestReimburse(true);
  await admin.post('/transactions/bulk', { action: 'delete', ids: [r2.id], back: '/transactions' });
  check('再次删掉报销入账后原支出又回到待报销', !reimbursedAt(), String(reimbursedAt()));
  const restoredR = await admin.post('/transactions/bulk', { action: 'restore', ids: [r2.id], back: '/transactions' });
  check('恢复报销入账后原支出重新标为已报销',
    restoredR.status === 200 && restoredR.text.includes('已恢复') && !!reimbursedAt(), `HTTP ${restoredR.status} / ${reimbursedAt()}`);
  // 同批恢复「报销入账 + 它报销的那笔支出」：结果不能取决于传入顺序。
  // 重标 SQL 只认未删除的支出——先恢复报销入账、后恢复那笔支出时，重标必须在本批恢复完之后再做，
  // 否则那笔支出停在待报销、报销入账却已回账。!beforeBoth 是防空过：删掉报销入账后必须真的回到待报销
  await admin.post('/transactions/bulk', { action: 'delete', ids: [r2.id], back: '/transactions' });
  const beforeBoth = reimbursedAt();
  await admin.post('/transactions/bulk', { action: 'delete', ids: [rExpId], back: '/transactions' });
  const bothRestored = await admin.post('/transactions/bulk', { action: 'restore', ids: [r2.id, rExpId], back: '/transactions' });
  check('同批恢复报销入账与原支出（报销入账在前）：原支出仍标为已报销',
    bothRestored.status === 200 && !beforeBoth && !!reimbursedAt(),
    `HTTP ${bothRestored.status} / 删后 ${beforeBoth} → 恢复后 ${reimbursedAt()}`);

  /* ------------------------------ 批量写入（K9） ------------------------------ */
  // 只读连接之外再按 DATA_DIR 开一个内核连接（与示例约定一致），直接验证导出的 createTransactions
  const txnLib = require('../src/lib/txn');
  const adminUserId = Number(one(db, 'SELECT id FROM users WHERE username = ?', ADMIN_USER).id);
  const balBatchBefore = balance();
  const batchList = [
    { type: 'expense', amount_cents: 1000, account_id: accId, category_id: catId, txn_date: today, note: '批量A', source: 'manual' },
    { type: 'expense', amount_cents: 0, account_id: accId, category_id: catId, txn_date: today, note: '批量非法', source: 'manual' },
    { type: 'income', amount_cents: 2000, account_id: accId, category_id: incCatId, txn_date: today, note: '批量C', source: 'manual' },
  ];
  const batch = txnLib.createTransactions(ledgerId, adminUserId, batchList);
  check('批量写入：3 笔里 2 笔入库、1 条 error（index 指向非法那笔）',
    batch.ids.length === 2 && batch.errors.length === 1 && batch.errors[0].index === 1
    && /金额必须大于 0/.test(batch.errors[0].message || ''), JSON.stringify(batch.errors));
  // 逐笔对比用一个在用账户：已停用账户不能再记账（内核守卫，账实相符），拿归档账户对比会直接抛错
  await admin.post('/accounts', { name: '逐笔对比账户', type: 'cash', currency: 'CNY', initial_balance: '0' });
  const cmpAccId = Number(one(db, "SELECT id FROM accounts WHERE name = '逐笔对比账户' ORDER BY id DESC LIMIT 1").id);
  const balSingleBefore = Number(one(db, 'SELECT balance_cents AS b FROM accounts WHERE id = ?', cmpAccId).b);
  for (const item of [batchList[0], batchList[2]]) {
    txnLib.createTransaction(ledgerId, adminUserId, { ...item, account_id: cmpAccId });
  }
  const balSingleAfter = Number(one(db, 'SELECT balance_cents AS b FROM accounts WHERE id = ?', cmpAccId).b);
  check('批量写入的余额变化与逐笔创建一致',
    balance() - balBatchBefore === balSingleAfter - balSingleBefore && balance() === balBatchBefore - 1000 + 2000,
    `批量 ${balance() - balBatchBefore} / 逐笔 ${balSingleAfter - balSingleBefore}`);

  /* ------------------------------ 净资产曲线末端（K10） ------------------------------ */
  await createTxn({ type: 'expense', amount: '5.00', txn_date: localDate(40), note: '未来日期流水' });
  const trend = txnLib.netWorthTrend(ledgerId);
  const overview = txnLib.accountOverview(ledgerId);
  check('netWorthTrend 末端等于当前净资产（含未来日期流水）',
    trend.length > 0 && trend[trend.length - 1].value === overview.net,
    `曲线 ${trend[trend.length - 1] && trend[trend.length - 1].value} / 净资产 ${overview.net}`);

  /* ------------------------------ 本位币不是 CNY（K1） ------------------------------ */
  const siteSettings = () => ({
    // 站点名称是必填（清空会被拒），表单总会带上 —— 带原值，别让保存因为缺字段提前 return
    'site.name': one(db, "SELECT value AS v FROM settings WHERE key = 'site.name'").v || '家账簿',
    'site.allow_register': one(db, "SELECT value AS v FROM settings WHERE key = 'site.allow_register'").v,
    'security.login_max_fail': one(db, "SELECT value AS v FROM settings WHERE key = 'security.login_max_fail'").v,
  });
  // 已有流水时设置页必须拒绝改本位币（历史折算不会重算）；先验这条守卫，再直接写库构造「本位币不是 CNY」的站点
  const blocked = await admin.post('/settings/site', { 'site.currency': 'USD', ...siteSettings() });
  check('已有流水时拒绝改本位币',
    one(db, "SELECT value AS v FROM settings WHERE key = 'site.currency'").v === 'CNY' && /不能再改本位币/.test(blocked.text),
    `HTTP ${blocked.status}`);
  forceSetting('site.currency', 'USD');
  const usdTxn = await createTxn({ type: 'expense', amount: '10.00', note: '本位币站点不传币种' });
  const usdRow = usdTxn.json && usdTxn.json.id
    ? one(db, 'SELECT currency, rate, amount_base_cents FROM transactions WHERE id = ?', usdTxn.json.id)
    : null;
  forceSetting('site.currency', 'CNY');
  check('站点本位币为 USD 时网页不传币种按 USD 入账（不被外币门禁拦下）',
    usdTxn.status === 200 && !!usdRow && usdRow.currency === 'USD' && Number(usdRow.rate) === 1 && Number(usdRow.amount_base_cents) === 1000,
    `HTTP ${usdTxn.status} ${JSON.stringify(usdRow)}`);

  /* ------------------------------ 回收站：彻底删除 / 清空 ------------------------------ */
  // 回收站里的行以前永远删不掉。补上「彻底删除所选」与「清空回收站」之后，硬删必须把标签 / 分摊 / 附件
  // （库里的行与磁盘上的文件）一起清掉、断掉报销对里的悬空 related_id，并重算余额；
  // 重复 purge 同一批 id 要幂等；清空只影响当前账本；活着的流水不能被硬删。
  // 期望余额按 db.js recalcBalances 的口径只读计算：初始余额 + 未删除流水对该账户的影响
  const expectedBalance = () => {
    const initial = Number(one(db, 'SELECT initial_cents AS c FROM accounts WHERE id = ?', accId).c);
    let sum = 0;
    for (const t of many(db, 'SELECT type, amount_base_cents, account_id, to_account_id FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL', ledgerId)) {
      for (const e of dbw.txnEffects(t)) if (Number(e.accountId) === accId) sum += Number(e.delta);
    }
    return initial + sum;
  };

  // ① 带标签与分摊的一笔
  const purgeTxn = await admin.req('POST', '/transactions', {
    form: {
      _csrf: admin.csrf, _json: '1', type: 'expense', amount: '66.00', account_id: accId, category_id: catId, txn_date: today,
      note: '彻底删除测试', tags: '彻底删标签A 彻底删标签B', split_name: ['甲', '乙'], split_amount: ['33.00', '33.00'],
    },
  });
  const purgeId = Number((purgeTxn.json && purgeTxn.json.id) || 0);
  check('创建带标签与分摊的流水', !!(purgeTxn.json && purgeTxn.json.ok && purgeId), JSON.stringify(purgeTxn.json));
  check('标签与分摊明细已写入',
    count('SELECT COUNT(*) AS c FROM transaction_tags WHERE transaction_id = ?', purgeId) === 2
    && count('SELECT COUNT(*) AS c FROM splits WHERE transaction_id = ?', purgeId) === 2,
    `标签 ${count('SELECT COUNT(*) AS c FROM transaction_tags WHERE transaction_id = ?', purgeId)} / 分摊 ${count('SELECT COUNT(*) AS c FROM splits WHERE transaction_id = ?', purgeId)}`);

  // ② 带账单截图的一笔：截图走网页端 AI 入口留档，再确认入库并关联（文件与 attachments 行都由服务端写）
  const shotScan = await admin.postJson('/api/ai/chat', { images: [{ dataUrl: TINY_PNG, name: 'purge.png' }], text: '' });
  const shotImg = (shotScan.json && shotScan.json.images && shotScan.json.images[0]) || {};
  const shotImgId = Number(shotImg.id || 0);
  check('留档一张待关联的账单截图', !!shotImgId && !!shotImg.rel, JSON.stringify(shotScan.json && shotScan.json.images));
  const shotConfirm = await admin.postJson('/api/ai/confirm', {
    items: [{ type: 'expense', amount_cents: 1234, account_id: accId, category_id: catId, txn_date: today, note: '彻底删除带图' }],
    image_ids: [shotImgId], source: 'ai_screenshot',
  });
  const shotTxnId = Number((shotConfirm.json && shotConfirm.json.ids && shotConfirm.json.ids[0]) || 0);
  check('截图已关联到新流水',
    !!shotTxnId && count('SELECT COUNT(*) AS c FROM attachments WHERE id = ? AND txn_id = ?', shotImgId, shotTxnId) === 1,
    JSON.stringify(shotConfirm.json));
  const shotFile = uploadFiles().find((f) => f.endsWith(String(shotImg.rel || '___none___').split('/').pop()));
  check('截图文件已落盘', !!shotFile, String(shotImg.rel || ''));

  // 两笔都软删进回收站，再彻底删除
  await admin.post('/transactions/bulk', { action: 'delete', ids: [purgeId, shotTxnId], back: '/transactions/trash' });
  check('两笔都进了回收站',
    count('SELECT COUNT(*) AS c FROM transactions WHERE id IN (?, ?) AND deleted_at IS NOT NULL', purgeId, shotTxnId) === 2);
  const balBeforePurge = balance();
  const filesBeforePurge = uploadFiles().length;
  const purge = await admin.post('/transactions/bulk', { action: 'purge', ids: [purgeId, shotTxnId], back: '/transactions/trash' });
  check('彻底删除所选成功', purge.status === 200 && purge.text.includes('已彻底删除 2 笔'), `HTTP ${purge.status}`);
  check('流水行真的没了', count('SELECT COUNT(*) AS c FROM transactions WHERE id IN (?, ?)', purgeId, shotTxnId) === 0);
  check('标签行一并删除', count('SELECT COUNT(*) AS c FROM transaction_tags WHERE transaction_id = ?', purgeId) === 0);
  check('分摊明细一并删除', count('SELECT COUNT(*) AS c FROM splits WHERE transaction_id = ?', purgeId) === 0);
  check('附件行一并删除', count('SELECT COUNT(*) AS c FROM attachments WHERE id = ?', shotImgId) === 0);
  check('截图文件已从磁盘删除',
    uploadFiles().length === filesBeforePurge - 1 && (!shotFile || !fs.existsSync(shotFile)),
    `${filesBeforePurge} → ${uploadFiles().length}`);
  check('硬删后余额与剩余流水一致（余额已重算）', balance() === expectedBalance(), `${balance()} vs ${expectedBalance()}`);
  check('硬删不改变余额（回收站里的行本来就不计入）', balance() === balBeforePurge, `${balBeforePurge} → ${balance()}`);

  // 幂等：同一批 id 再彻底删除一次不报错，也不会误伤别的行
  const purgeAgain = await admin.post('/transactions/bulk', { action: 'purge', ids: [purgeId, shotTxnId], back: '/transactions/trash' });
  check('重复彻底删除同一批 id 不报错（已不存在的行跳过）',
    purgeAgain.status === 200 && !purgeAgain.text.includes('已彻底删除')
    && count('SELECT COUNT(*) AS c FROM transactions WHERE id IN (?, ?)', purgeId, shotTxnId) === 0,
    `HTTP ${purgeAgain.status}`);

  // 误伤防护：彻底删除只吃回收站里的行，活着的流水不能被硬删
  const liveTxn = await createTxn({ type: 'expense', amount: '9.00', note: '不该被彻底删除' });
  const liveTxnId = Number((liveTxn.json && liveTxn.json.id) || 0);
  const livePurge = await admin.post('/transactions/bulk', { action: 'purge', ids: [liveTxnId], back: '/transactions' });
  check('彻底删除拒绝未进回收站的流水',
    livePurge.status === 200 && count('SELECT COUNT(*) AS c FROM transactions WHERE id = ? AND deleted_at IS NULL', liveTxnId) === 1,
    `HTTP ${livePurge.status}`);

  // 报销对：报销入账被彻底删除后，它报销过的支出要回到待报销并断掉 related_id（否则留下指向不存在行的悬空引用）。
  // 顺序很关键：先软删支出、再软删报销入账 —— 软删报销入账时，回收站里那笔支出的报销状态也要清掉
  //（否则它单独恢复后停在「已报销」，而报销入账还躺在回收站里：收入不在账上、结余少算），
  // related_id 则留到硬删才断（断早了，恢复报销入账时就找不到它报销过谁）
  const linkOf = (id) => one(db, 'SELECT reimbursed_at, related_id FROM transactions WHERE id = ?', id) || {};
  const rExpP = await createTxn({ type: 'expense', amount: '77.00', is_reimbursable: '1', note: '彻底删除报销支出' });
  const rExpPId = Number((rExpP.json && rExpP.json.id) || 0);
  await admin.post('/transactions/bulk', { action: 'reimburse', ids: [rExpPId], account_id: accId, back: '/transactions' });
  const rPId = Number((one(db, "SELECT id FROM transactions WHERE ledger_id = ? AND type = 'reimburse' ORDER BY id DESC LIMIT 1", ledgerId) || {}).id || 0);
  await admin.post('/transactions/bulk', { action: 'delete', ids: [rExpPId], back: '/transactions/trash' });
  await admin.post('/transactions/bulk', { action: 'delete', ids: [rPId], back: '/transactions/trash' });
  const beforePurgeR = linkOf(rExpPId);
  await admin.post('/transactions/bulk', { action: 'purge', ids: [rPId], back: '/transactions/trash' });
  const afterPurgeR = linkOf(rExpPId);
  check('彻底删除报销入账：回收站里那笔支出在软删时就已回到待报销，硬删后 related_id 清空（不留悬空引用）',
    !beforePurgeR.reimbursed_at && Number(beforePurgeR.related_id) === rPId
    && count('SELECT COUNT(*) AS c FROM transactions WHERE id = ?', rPId) === 0
    && !afterPurgeR.reimbursed_at && afterPurgeR.related_id === null,
    `${JSON.stringify(beforePurgeR)} → ${JSON.stringify(afterPurgeR)}`);

  // 同上，但支出是活着的：软删报销入账只清了报销状态，related_id 要到硬删时才断
  const rExpQ = await createTxn({ type: 'expense', amount: '55.00', is_reimbursable: '1', note: '彻底删除报销支出Q' });
  const rExpQId = Number((rExpQ.json && rExpQ.json.id) || 0);
  await admin.post('/transactions/bulk', { action: 'reimburse', ids: [rExpQId], account_id: accId, back: '/transactions' });
  const rQId = Number((one(db, "SELECT id FROM transactions WHERE ledger_id = ? AND type = 'reimburse' ORDER BY id DESC LIMIT 1", ledgerId) || {}).id || 0);
  await admin.post('/transactions/bulk', { action: 'delete', ids: [rQId], back: '/transactions/trash' });
  const qBefore = linkOf(rExpQId);
  await admin.post('/transactions/bulk', { action: 'purge', ids: [rQId], back: '/transactions/trash' });
  const qAfter = linkOf(rExpQId);
  check('彻底删除报销入账：活着的支出仍是待报销，related_id 不再指向已删的流水',
    !qBefore.reimbursed_at && Number(qBefore.related_id) === rQId && !qAfter.reimbursed_at && qAfter.related_id === null,
    `${JSON.stringify(qBefore)} → ${JSON.stringify(qAfter)}`);

  // 清空回收站：只清当前账本，别的账本回收站里的行一条都不动
  await admin.post('/ledgers', { name: '清空回收站对照账本', kind: 'travel', currency: 'CNY', with_default_accounts: '1' });
  const otherLedgerId = Number((one(db, "SELECT id FROM ledgers WHERE name = '清空回收站对照账本'") || {}).id || 0);
  const otherAcc = Number((one(db, 'SELECT id FROM accounts WHERE ledger_id = ? ORDER BY id LIMIT 1', otherLedgerId) || {}).id || 0);
  const otherTxn = await admin.req('POST', '/transactions', {
    form: { _csrf: admin.csrf, _json: '1', type: 'expense', amount: '3.00', account_id: otherAcc, txn_date: today, note: '别的账本回收站' },
  });
  const otherTxnId = Number((otherTxn.json && otherTxn.json.id) || 0);
  await admin.post('/transactions/bulk', { action: 'delete', ids: [otherTxnId], back: '/transactions' });
  await admin.post('/ledgers/switch', { ledger_id: ledgerId, back: '/' });
  const mineA = await createTxn({ type: 'expense', amount: '11.00', note: '待清空A' });
  const mineB = await createTxn({ type: 'expense', amount: '22.00', note: '待清空B' });
  const mineIds = [Number((mineA.json && mineA.json.id) || 0), Number((mineB.json && mineB.json.id) || 0)];
  await admin.post('/transactions/bulk', { action: 'delete', ids: mineIds, back: '/transactions/trash' });
  const empty = await admin.post('/transactions/trash/empty', { back: '/transactions/trash' });
  check('清空回收站成功', empty.status === 200 && empty.text.includes('已清空回收站'), `HTTP ${empty.status}`);
  check('当前账本回收站已清空',
    count('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND deleted_at IS NOT NULL', ledgerId) === 0);
  check('别的账本回收站里的行没被动',
    count('SELECT COUNT(*) AS c FROM transactions WHERE id = ? AND deleted_at IS NOT NULL', otherTxnId) === 1);
  check('活着的流水没被清空波及',
    count('SELECT COUNT(*) AS c FROM transactions WHERE id = ? AND deleted_at IS NULL', liveTxnId) === 1);
  check('清空后余额仍与剩余流水一致', balance() === expectedBalance(), `${balance()} vs ${expectedBalance()}`);

  /* ------------------------------ 明细页筛选（搜索页已并入） ------------------------------ */
  // 单条件筛选的值恰好是 1（第一个账户 / 唯一的成员）时必须真的生效；
  // 金额区间是搜索页并进来的：非法写法点名「已忽略」、下限大于上限整段丢掉
  {
    const firstAcc = one(db, 'SELECT id FROM accounts WHERE ledger_id = ? ORDER BY id LIMIT 1', ledgerId);
    const marker = '筛选回归-' + crypto.randomBytes(3).toString('hex');
    const t = await createTxn({ type: 'expense', amount: '12.34', merchant: marker, note: marker, account_id: Number(firstAcc.id) });
    check('建一笔用于筛选回归的流水', !!(t.json && t.json.ok), JSON.stringify(t.json));
    const byAcc = await admin.get(`/transactions?account_id=${firstAcc.id}`);
    check(`只按账户筛选（id=${firstAcc.id}）能查到这笔`, byAcc.status === 200 && byAcc.text.includes(marker), `HTTP ${byAcc.status}`);
    const byMember = await admin.get('/transactions?member_id=1');
    check('只按成员筛选（id=1）能查到这笔', byMember.status === 200 && byMember.text.includes(marker), `HTTP ${byMember.status}`);
    const byKw = await admin.get('/transactions?q=' + encodeURIComponent(marker));
    check('按关键词能查到这笔', byKw.status === 200 && byKw.text.includes(marker), `HTTP ${byKw.status}`);
    const byMin = await admin.get('/transactions?min=12');
    check('按最低金额能查到这笔', byMin.status === 200 && byMin.text.includes(marker), `HTTP ${byMin.status}`);
    const badMin = await admin.get('/transactions?min=abc');
    check('金额区间非法时点名已忽略', badMin.status === 200 && badMin.text.includes('金额下限「abc」'), `HTTP ${badMin.status}`);
    const invMin = await admin.get('/transactions?min=100&max=1');
    check('金额区间倒置时整段丢掉并点名', invMin.status === 200 && invMin.text.includes('金额区间（下限大于上限）'), `HTTP ${invMin.status}`);
    const miss = await admin.get(`/transactions?account_id=${firstAcc.id}&q=` + encodeURIComponent('查不到' + marker));
    check('有条件但查不到时给「没有符合筛选条件的记录」',
      miss.status === 200 && miss.text.includes('没有符合筛选条件的记录'), `HTTP ${miss.status}`);
    // 关键词里的 % 与 _ 必须按字面匹配：否则搜「50%」会命中所有含 50 的备注，搜「%」直接退化成全表扫
    const pct = '百分号回归-' + crypto.randomBytes(3).toString('hex') + ' 50%';
    await createTxn({ type: 'expense', amount: '1.00', merchant: pct, note: pct, account_id: Number(firstAcc.id) });
    const byPct = await admin.get('/transactions?q=' + encodeURIComponent('50%'));
    check('关键词里的 % 按字面匹配（不当作通配符）',
      byPct.status === 200 && byPct.text.includes(pct) && !byPct.text.includes(marker), `HTTP ${byPct.status}`);
    // 老链接 301 到明细页并带上查询串（harness 跟随重定向，所以看最终落点与内容）
    const old = await admin.get('/search?q=' + encodeURIComponent(marker));
    check('老的 /search 链接跳到明细页并保留筛选',
      old.status === 200 && String(old.location || '').startsWith('/transactions') && old.text.includes(marker),
      `${old.status} ${old.location || ''}`);
  }

  /* ------------------------------ 账户编辑表单 ------------------------------ */
  // 网页表单语义：编辑表单总会带上额度 / 账单日 / 还款日 / 计入净资产，留空或没勾就是清掉。
  // 这是唯一能改这四个字段的入口（开放 API / MCP 走 patch=true 的 PATCH 语义）；
  // 有人「顺手」把这里也改成 patch 的话，用户取消勾选「计入净资产」就会失效。
  {
    const name = '编辑表单回归账户';
    await admin.post('/accounts', {
      name, type: 'credit', currency: 'CNY', initial_balance: '0',
      credit_limit: '3000', bill_day: '3', due_day: '20', include_in_net: '1',
    });
    const aid = Number(one(db, 'SELECT id FROM accounts WHERE ledger_id = ? AND name = ? ORDER BY id DESC LIMIT 1', ledgerId, name).id);
    const col = () => one(db, 'SELECT credit_limit, bill_day, due_day, include_in_net, initial_cents FROM accounts WHERE id = ?', aid);

    const full = await admin.post(`/accounts/${aid}`, {
      name, type: 'credit', currency: 'CNY', initial_balance: '0',
      credit_limit: '5000', bill_day: '5', due_day: '25', include_in_net: '1',
    });
    const a1 = col();
    check('账户编辑：额度 / 账单日 / 还款日 / 计入净资产都写进去了',
      full.status === 200 && Number(a1.credit_limit) === 500000 && Number(a1.bill_day) === 5
      && Number(a1.due_day) === 25 && Number(a1.include_in_net) === 1, JSON.stringify(a1));

    // 表单不带这四个字段 = 用户留空 / 没勾：必须清掉，不是保留原值
    const bare = await admin.post(`/accounts/${aid}`, { name });
    const a2 = col();
    check('账户编辑：表单没带的字段按「清掉」处理（不是保留原值）',
      bare.status === 200 && a2.credit_limit === null && a2.bill_day === null && a2.due_day === null
      && Number(a2.include_in_net) === 0, JSON.stringify(a2));

    // 取消勾选「计入净资产」：显式传空值同样清掉
    await admin.post(`/accounts/${aid}`, { name, include_in_net: '1' });
    const on = col();
    await admin.post(`/accounts/${aid}`, { name, include_in_net: '' });
    const off = col();
    check('账户编辑：取消勾选「计入净资产」会生效',
      Number(on.include_in_net) === 1 && Number(off.include_in_net) === 0,
      `勾选后 ${on.include_in_net}，取消后 ${off.include_in_net}`);

    // 越界的账单日 / 还款日被夹进 1–31（clampDay），不报错
    const clamp = await admin.post(`/accounts/${aid}`, { name, bill_day: '99', due_day: '0' });
    const a4 = col();
    check('账户编辑：越界的账单日 / 还款日被夹进 1–31',
      clamp.status === 200 && Number(a4.bill_day) === 31 && Number(a4.due_day) === 1, JSON.stringify(a4));

    // 非法额度被拒且库里原值不动
    const bad = await admin.post(`/accounts/${aid}`, { name, credit_limit: '-100' });
    const a5 = col();
    check('账户编辑：非法额度被拒且库里原值不动',
      bad.status === 200 && bad.text.includes('信用额度须大于 0') && a5.credit_limit === null, JSON.stringify(a5));

    // 初始余额写法非法被拒且余额不动（否则改个名字就把余额清零）
    await admin.post(`/accounts/${aid}`, { name, initial_balance: '12.34' });
    const beforeBad = col();
    const badInit = await admin.post(`/accounts/${aid}`, { name: '改名', initial_balance: 'abc' });
    const afterBad = col();
    check('账户编辑：初始余额写法非法被拒且余额不动',
      badInit.status === 200 && badInit.text.includes('初始余额格式不对')
      && Number(afterBad.initial_cents) === Number(beforeBad.initial_cents),
      `前 ${beforeBad.initial_cents} 后 ${afterBad.initial_cents}`);

    await admin.post(`/accounts/${aid}/delete`, {});
  }

  /* ------------------------------ 分类恢复 ------------------------------ */
  // 删除时下面已有记录的分类会改成「归档」而不是硬删；恢复必须整族一起恢复
  // （只恢复一级的话二级还藏着，用户会以为子分类被删了）。
  {
    const pName = '恢复回归父' + crypto.randomBytes(2).toString('hex');
    const cName = '恢复回归子' + crypto.randomBytes(2).toString('hex');
    await admin.post('/categories', { name: pName, kind: 'expense' });
    const pid = Number(one(db, 'SELECT id FROM categories WHERE ledger_id = ? AND name = ? ORDER BY id DESC LIMIT 1', ledgerId, pName).id);
    await admin.post('/categories', { name: cName, kind: 'expense', parent_id: String(pid) });
    const cid = Number(one(db, 'SELECT id FROM categories WHERE ledger_id = ? AND name = ? ORDER BY id DESC LIMIT 1', ledgerId, cName).id);
    // 给子分类记一笔，让「删除」走归档分支（没有记录的话是硬删，就没有恢复这回事了）
    const used = await createTxn({ type: 'expense', amount: '1.00', category_id: cid, note: '分类恢复回归' });
    check('给新建的子分类记一笔', !!(used.json && used.json.ok), JSON.stringify(used.json));

    const del = await admin.post(`/categories/${pid}/delete`, {});
    const arch = many(db, 'SELECT id, is_archived FROM categories WHERE id IN (?, ?)', pid, cid);
    check('有记录的分类删除时整族归档（父 + 子都还在库里）',
      del.status === 200 && arch.length === 2 && arch.every((r) => Number(r.is_archived) === 1), JSON.stringify(arch));

    const rs = await admin.post(`/categories/${pid}/restore`, {});
    const back = many(db, 'SELECT id, is_archived FROM categories WHERE id IN (?, ?)', pid, cid);
    check('恢复整族一起恢复（父 + 子都回到选择列表）',
      rs.status === 200 && rs.text.includes('已恢复') && back.every((r) => Number(r.is_archived) === 0), JSON.stringify(back));

    const miss = await admin.post('/categories/99999999/restore', {});
    check('不存在的分类恢复被拒', miss.status === 200 && miss.text.includes('只能恢复本账本自己建的分类'), `HTTP ${miss.status}`);

    // 跨账本：别的账本自己建的分类，从当前账本发恢复请求必须被拒（否则能把别人账本的分类翻出来）
    await admin.post('/ledgers', { name: '跨账本恢复回归', kind: 'travel', currency: 'CNY', with_default_accounts: '1' });
    const otherLedgerId = Number(one(db, "SELECT id FROM ledgers WHERE name = '跨账本恢复回归' ORDER BY id DESC LIMIT 1").id);
    await admin.post('/ledgers/switch', { ledger_id: otherLedgerId, back: '/' });
    await admin.post('/categories', { name: '他账本分类', kind: 'expense' });
    const otherCatId = Number(one(db, 'SELECT id FROM categories WHERE ledger_id = ? AND name = ? ORDER BY id DESC LIMIT 1', otherLedgerId, '他账本分类').id);
    await admin.post('/ledgers/switch', { ledger_id: ledgerId, back: '/' });
    const cross = await admin.post(`/categories/${otherCatId}/restore`, {});
    check('别的账本的分类不能从当前账本恢复',
      cross.status === 200 && cross.text.includes('只能恢复本账本自己建的分类'), `HTTP ${cross.status}`);
    const untouched = one(db, 'SELECT is_archived, ledger_id FROM categories WHERE id = ?', otherCatId);
    check('被拒后那个分类没被动过（仍属于原账本、未归档）',
      !!untouched && Number(untouched.ledger_id) === otherLedgerId && Number(untouched.is_archived) === 0, JSON.stringify(untouched));
  }

  /* ------------------------------ 金额写法 / 搜索金额 / 批量标记（本轮盘查修）------------------------------ */
  {
    const { strictCents } = require('../src/lib/util');
    // 「12,5」这种欧洲式小数点写法原来会被无条件剥掉逗号变成 125 元（10 倍），现在必须被拒
    check('金额「12,5」被拒（原来静默记成 125 元）', strictCents('12,5') === null, String(strictCents('12,5')));
    check('金额「1,234,56」被拒（原来静默记成 123456 元）', strictCents('1,234,56') === null, String(strictCents('1,234,56')));
    check('合法千分位「1,234.56」照常解析成 123456 分', strictCents('1,234.56') === 123456, String(strictCents('1,234.56')));

    // 搜索金额：原来按「分」的十进制串做子串匹配 —— 搜 100 会命中 1.00 / 10.00 / 100.00 / 110.00，
    // 搜 35.20 反而一条都搜不到（库里是 3520）。备注里故意不含数字，避免文本匹配干扰判据。
    const marker = '金额搜索回归固定串';
    const small = await createTxn({ type: 'expense', amount: '1.00', note: `${marker}小额` });
    const exact = await createTxn({ type: 'expense', amount: '100.00', note: `${marker}整百` });
    check('两笔搜索夹具已建', !!(small.json && small.json.ok && exact.json && exact.json.ok), JSON.stringify(small.json));
    const byNum = await admin.get('/transactions?q=100');
    check('搜 100 只命中 100 元那笔（不命中 1.00 元）',
      byNum.status === 200 && byNum.text.includes(`${marker}整百`) && !byNum.text.includes(`${marker}小额`), `HTTP ${byNum.status}`);
    const byDec = await admin.get('/transactions?q=' + encodeURIComponent('100.00'));
    check('搜 100.00 能命中（原来按分匹配时搜不到）',
      byDec.status === 200 && byDec.text.includes(`${marker}整百`), `HTTP ${byDec.status}`);

    // 批量标记待报销：回收站里的行不该被标记并刷新 updated_at
    // （开放 API 的 /changes 轮询会把它当「刚改过」推给智能体，智能体据此重新同步一笔用户已删的账）
    const tr = await createTxn({ type: 'expense', amount: '5.00', note: '待报销回收站回归' });
    await admin.post('/transactions/bulk', { action: 'delete', ids: [tr.json.id], back: '/transactions' });
    const mark = await admin.post('/transactions/bulk', { action: 'reimbursable', ids: [tr.json.id], back: '/transactions' });
    const flag = one(db, 'SELECT is_reimbursable FROM transactions WHERE id = ?', tr.json.id);
    check('回收站里的流水不会被批量标记待报销',
      Number(flag.is_reimbursable) === 0 && mark.text.includes('没有一笔被标记'), `is_reimbursable=${flag.is_reimbursable}`);

    // 报表自定义区间：不存在的日期（2026-02-30）原来会被格式正则放行，区间静默少一天、合计与明细对不上
    const badRange = await admin.get('/reports?preset=custom&from=2026-02-30&to=2026-03-31');
    check('报表自定义区间不接受不存在的日期（2026-02-30）',
      badRange.status === 200 && !badRange.text.includes('2026-02-30 ~ 2026-03-31'), `HTTP ${badRange.status}`);
  }

  /* ------------------------------ 周期账单 / 储蓄目标编辑（本轮补的入口）------------------------------ */
  // 以前这两处只能「删除后重新创建」：周期账单会丢「已入账 N 笔」的归属（按规则 id 统计）与执行日连续性，
  // 储蓄目标会连已存进度一起没，而 deposit 生成的流水还挂着指向它的备注。lib 里的 update* 早就有了，缺的是路由与入口。
  {
    await admin.post('/recurring', {
      name: '编辑回归账单', frequency: 'monthly', interval_n: '1', next_run_at: today, auto_post: '1',
      item_type: 'expense', item_amount: '3000', item_category_id: catId, item_account_id: accId,
    });
    const rid = Number(one(db, "SELECT id FROM recurring_rules WHERE ledger_id = ? AND name = '编辑回归账单' ORDER BY id DESC LIMIT 1", ledgerId).id);
    const page = await admin.get(`/recurring/${rid}/edit`);
    check('周期账单编辑页能打开并预填原值',
      page.status === 200 && page.text.includes('编辑周期账单') && page.text.includes('编辑回归账单') && page.text.includes('3000.00'),
      `HTTP ${page.status}`);
    const saved = await admin.post(`/recurring/${rid}`, {
      name: '编辑回归账单', frequency: 'monthly', interval_n: '2', next_run_at: today, auto_post: '1',
      item_type: 'expense', item_amount: '3500', item_category_id: catId, item_account_id: accId,
    });
    const row = one(db, 'SELECT interval_n, payload FROM recurring_rules WHERE id = ?', rid);
    const items = JSON.parse(row.payload).items;
    check('周期账单编辑保存后金额与间隔都改了（规则 id 不变，归属不丢）',
      saved.status === 200 && Number(row.interval_n) === 2 && items.length === 1 && Number(items[0].amount_cents) === 350000,
      JSON.stringify(items));

    await admin.post('/goals', { name: '编辑回归目标', icon: '🎯', target_amount: '10000', saved_amount: '0' });
    const gid = Number(one(db, "SELECT id FROM goals WHERE ledger_id = ? AND name = '编辑回归目标' ORDER BY id DESC LIMIT 1", ledgerId).id);
    const gpage = await admin.get(`/goals/${gid}/edit`);
    check('储蓄目标编辑页能打开并预填原值',
      gpage.status === 200 && gpage.text.includes('编辑储蓄目标') && gpage.text.includes('编辑回归目标'), `HTTP ${gpage.status}`);
    const gsaved = await admin.post(`/goals/${gid}`, {
      name: '编辑回归目标改名', icon: '🏠', target_amount: '12000', account_id: accId, target_date: '', note: '改过',
    });
    const grow = one(db, 'SELECT name, icon, target_cents, account_id, note, saved_cents FROM goals WHERE id = ?', gid);
    check('储蓄目标编辑保存后名称/图标/目标金额/账户/备注都改了，已存金额不动',
      gsaved.status === 200 && grow.name === '编辑回归目标改名' && grow.icon === '🏠' && Number(grow.target_cents) === 1200000
      && Number(grow.account_id) === accId && grow.note === '改过' && Number(grow.saved_cents) === 0, JSON.stringify(grow));

    // 编辑入口不存在的 id 要友好拒绝，而不是 500
    const missR = await admin.get('/recurring/99999999/edit');
    const missG = await admin.get('/goals/99999999/edit');
    check('编辑不存在的周期账单 / 储蓄目标被拒（不 500）',
      missR.status === 200 && missR.text.includes('周期账单不存在') && missG.status === 200 && missG.text.includes('储蓄目标不存在'),
      `recurring ${missR.status} / goals ${missG.status}`);
  }

  /* ------------------------------ 净资产口径：全部流水类型（回归） ------------------------------ */
  // 曲线（netWorthTrend，已改成 SQL 侧按天聚合）与卡片（accountOverview，走余额列）是两条独立的路：
  // 转账 / 投资 / 余额调整 / 手续费 / 利息 / 退款 / 借贷各类都建一笔后，末端仍必须一致
  {
    const cpN = `净资产类型回归${Date.now()}`;
    const otherAcc = Number(one(db, 'SELECT id AS i FROM accounts WHERE ledger_id = ? AND id != ? ORDER BY id LIMIT 1', ledgerId, accId).i);
    const raw = (form) => admin.req('POST', '/transactions', { form: { _csrf: admin.csrf, _json: '1', account_id: accId, txn_date: today, ...form } });
    await raw({ type: 'transfer', amount: '10.00', to_account_id: otherAcc, note: '净资产-转账' });
    await raw({ type: 'invest_buy', amount: '20.00', to_account_id: otherAcc, note: '净资产-买入投资' });
    await raw({ type: 'invest_sell', amount: '5.00', to_account_id: otherAcc, note: '净资产-卖出投资' });
    await raw({ type: 'adjust', amount: '7.00', note: '净资产-余额调整' });
    await raw({ type: 'fee', amount: '1.50', note: '净资产-手续费' });
    await raw({ type: 'interest', amount: '0.80', note: '净资产-利息' });
    await raw({ type: 'refund', amount: '2.20', note: '净资产-退款' });
    await createTxn({ type: 'lend', amount: '30.00', merchant: cpN, note: '净资产-借出' });
    await createTxn({ type: 'repay_receive', amount: '10.00', merchant: cpN, note: '净资产-收回' });
    await createTxn({ type: 'borrow', amount: '15.00', merchant: `${cpN}B`, note: '净资产-借入' });
    await createTxn({ type: 'repay_pay', amount: '5.00', merchant: `${cpN}B`, note: '净资产-偿还' });
    const created = count('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND note LIKE ?', ledgerId, '净资产-%');
    const repNet3 = await admin.get('/reports');
    const card3 = (repNet3.text.match(/当前净资产\s*<b class="amount">¥([^<]+)<\/b>/) || [])[1];
    const curve3 = [...repNet3.text.matchAll(/<title>净资产 [^：]*：([^<]+)<\/title>/g)].map((m) => m[1]);
    check('（前置）十一类流水都建得出来', created === 11, `建了 ${created} 笔`);
    check('全部流水类型下，净资产曲线末端仍与「当前净资产」一致（SQL 侧按天聚合 vs 余额列）',
      !!card3 && curve3.length > 0 && curve3[curve3.length - 1] === card3,
      `曲线 ${curve3[curve3.length - 1]} / 卡片 ${card3}`);
  }

  /* ------------------------------ 报表走势降采样 ------------------------------ */
  {
    // 造一笔三年前的流水：「全部时间」的跨度就超过两年了
    await createTxn({ type: 'expense', amount: '1.00', txn_date: '2023-01-15', note: '跨度回归' });
    const repAll = await admin.get('/reports?preset=all');
    check('区间超过两年时走势按月降采样（原来按天画几千个点，单页 SVG 到几十万字节）',
      repAll.status === 200 && repAll.text.includes('每月支出走势') && repAll.text.includes('区间超过两年，按月显示'),
      `HTTP ${repAll.status}`);
    const repMonth = await admin.get('/reports?preset=month');
    check('短区间仍是每日走势',
      repMonth.status === 200 && repMonth.text.includes('每日支出走势') && !repMonth.text.includes('按月显示'), `HTTP ${repMonth.status}`);
  }

  /* ------------------------------ 无 JS 兜底 ------------------------------ */
  // 没有 JS 时记一笔页的类型与分类只能靠 <noscript> 里的下拉（字段名带 _ns），路由见字段就以它为准；
  // 有 JS 时这两个字段不会出现，隐藏域照旧生效
  {
    const nsType = await createTxn({ type: '', type_ns: 'income', category_id: '', category_id_ns: String(incCatId), amount: '7.77', note: '无 JS 兜底-类型' });
    const rowA = nsType.json && nsType.json.ok ? one(db, 'SELECT type, category_id FROM transactions WHERE id = ?', nsType.json.id) : null;
    check('无 JS 兜底：type_ns 决定类型、category_id_ns 决定分类',
      !!rowA && rowA.type === 'income' && Number(rowA.category_id) === incCatId, JSON.stringify(rowA));

    const nsCat = await createTxn({ type: 'expense', category_id: '', category_id_ns: String(catId), amount: '8.88', note: '无 JS 兜底-分类' });
    const rowB = nsCat.json && nsCat.json.ok ? one(db, 'SELECT type, category_id FROM transactions WHERE id = ?', nsCat.json.id) : null;
    check('无 JS 兜底：隐藏域的空分类不会盖掉 category_id_ns',
      !!rowB && rowB.type === 'expense' && Number(rowB.category_id) === catId, JSON.stringify(rowB));

    const normal = await createTxn({ type: 'expense', amount: '9.99', note: '无 JS 兜底-回归' });
    const rowC = normal.json && normal.json.ok ? one(db, 'SELECT type, category_id FROM transactions WHERE id = ?', normal.json.id) : null;
    check('有 JS 时照旧按隐藏域取值', !!rowC && rowC.type === 'expense' && Number(rowC.category_id) === catId, JSON.stringify(rowC));
  }

  db.close();
  process.exit(summary('记账内核与规划功能'));
})().catch((e) => { console.error('脚本异常：', e); process.exit(1); });
