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
const {
  requireAdminPassword, check, summary, makeClient, openDb, one, many, uploadFiles, localDate,
} = require('./lib/harness');

const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = requireAdminPassword();
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGA60e6kgAAAABJRU5ErkJggg==';

(async () => {
  console.log('\n=== 记账内核与规划功能（HTTP 端到端）===\n');
  const admin = makeClient();
  await admin.get('/login');
  const login = await admin.login(ADMIN_USER, ADMIN_PW);
  if (!check('管理员登录', login.status === 200 && login.text.includes('总览'), `HTTP ${login.status}`)) {
    process.exit(summary('记账内核与规划功能'));
  }
  // 启动后 3 秒会补跑一次定时任务：等它跑完，后续的条数断言才是确定的
  await new Promise((r) => setTimeout(r, 3500));

  const db = openDb();
  const today = localDate();
  const ledgerId = Number(one(db, 'SELECT id FROM ledgers ORDER BY id LIMIT 1').id);
  const acc = one(db, 'SELECT id, name, balance_cents FROM accounts WHERE ledger_id = ? ORDER BY id LIMIT 1', ledgerId);
  const accId = Number(acc.id);
  const cat = one(db, "SELECT c.id, c.name, p.name AS parent FROM categories c LEFT JOIN categories p ON p.id = c.parent_id WHERE c.is_system = 1 AND c.kind = 'expense' AND c.parent_id IS NOT NULL ORDER BY c.id LIMIT 1");
  const catId = Number(cat.id);
  const catPath = `${cat.parent}/${cat.name}`;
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

  await admin.post('/recurring', {
    name: '仅提醒账单', item_type: 'expense', item_amount: '99', item_account_id: accId, frequency: 'monthly', next_run_at: today,
  });
  await admin.post('/admin/run-scheduler', {});
  await admin.post('/admin/run-scheduler', {});
  check('仅提醒规则不入账', count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'recurring' AND note LIKE '%仅提醒账单%'") === 0);
  check('仅提醒规则不推进执行日', one(db, "SELECT next_run_at AS n FROM recurring_rules WHERE name = '仅提醒账单'").n === today);
  check('同一执行日只提醒一次', count("SELECT COUNT(*) AS c FROM notifications WHERE body LIKE '%recurring:%'") === 1);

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
  await createTxn({ type: 'refund', amount: '50.00', note: '退款测试' });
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
  const scan = await admin.postJson('/api/ai/scan', { images: [{ dataUrl: TINY_PNG, name: 'x.png' }], text: '' });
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

  /* ------------------------------ CSV 导出 ------------------------------ */
  await createTxn({ type: 'expense', amount: '12.34', merchant: '=SUM(1,2)', note: '导出测试' });
  const csv = await admin.get('/export/csv');
  check('CSV 导出成功', csv.status === 200 && csv.text.startsWith('\uFEFF'));
  check('公式开头的商家被转义', csv.text.includes("'=SUM(1,2)"));
  check('负数金额不加前缀', /,-100\.00,/.test(csv.text) && !csv.text.includes("'-100.00"));
  const rows = count('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL', ledgerId);
  const lines = csv.text.replace(/^\uFEFF/, '').trim().split(/\r?\n/).length;
  check('导出没有静默截断', lines === rows + 1, `${lines} 行 / ${rows + 1}`);

  db.close();
  process.exit(summary('记账内核与规划功能'));
})().catch((e) => { console.error('脚本异常：', e); process.exit(1); });
