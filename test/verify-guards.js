'use strict';
/**
 * 回归：几个「出错了用户不会知道」的守卫（第十四轮测试审计发现它们零用例，或只被源码字符串钉住）
 *   ① 乐观锁签名 expect_sig（流水编辑 + 账户编辑）：两个标签页 / 两个成员同时改同一笔，后写不能静默覆盖先写
 *   ② 调度补扣的两道硬闸门：CATCH_UP_MAX（单轮最多 12 期）与 MAX_CATCHUP_DAYS（90 天前的期数只推进执行日、不入账）
 *   ③ 登出：服务端会话真的销毁 + Clear-Site-Data + 审计
 *   ④ 调度互斥：已有一轮在跑时再触发报错，且这一轮不会重复入账
 *   ⑤ 调度失败要有人知道：整条规则入账失败时事务回滚、执行日不推进，但手动执行要点名「有 N 步失败」并写站内通知
 *   ⑥ 补挂截图的写路径：一次多张都挂上（这条端点本会话里先后以「多图必然 409 并删光文件」「3 张原图 413」坏过两轮）
 *   ⑦ 周期账单明细引用了下拉里没有的账户 / 分类（一级分类、已停用账户）：编辑页要显示「（当前值）」，保存时点名报错而不是静默清空分类
 *   ⑧ 预算 / 储蓄目标 / 周期账单 / 订阅四个表单的整表乐观锁：签名过期必须拒（原来只有源码字符串断言）
 *   ⑨ 四个表单校验失败后的原样回填：名字与金额原文都要还在（会话草稿 / 400 重渲染两条路径）
 *   ⑩ 开放 API 的账户停用与恢复：方向不能反、restore="false" 不能当真值（全仓唯一「文档写了、测试没有」的路由）
 *   ⑪ 未分类筛选：明细 / 搜索 / 导出三个入口都能按「未分类」筛（category_id=none），非法值仍然点名忽略
 *   ⑫ 连续记账（默认账户 = 上次用过的、「保存并再记一笔」回到空白表单）与通知中心「只看未读」
 *   ⑬ 目标达成通知的三条路径（存入当场发 / 改低目标金额由调度器补发 / 不重复）与未关联截图的「关联到这一笔」
 *
 * 需先在 8099 起隔离实例（run-all.js 会起）；DATA_DIR 需与实例一致（读库核对用）。
 */
const path = require('node:path');
const { requireAdminPassword, check, summary, makeClient, openDb, one, many, localDate } = require('./lib/harness');

const TITLE = '关键守卫（乐观锁 / 补扣闸门 / 登出 / 调度互斥 / 调度失败通知 / 补挂截图 / 明细当前值）';
const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = requireAdminPassword();
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : null;

(async () => {
  const t0 = Date.now();
  console.log(`\n=== ${TITLE} ===\n`);
  const admin = makeClient();
  await admin.get('/login');
  const login = await admin.login(ADMIN_USER, ADMIN_PW);
  if (!check('管理员登录', login.status === 200 && login.text.includes('总览'), `HTTP ${login.status}`)) {
    process.exit(summary(TITLE));
  }
  // 等启动那一轮调度跑完（与 verify-core 同一口径：先等到启动定时器该触发的时刻，再手动触发一次）
  await new Promise((r) => setTimeout(r, Math.max(0, 4000 - (Date.now() - t0))));
  for (let i = 0; i < 40; i++) {
    const r = await admin.post('/admin/run-scheduler', {});
    if (!/已有一轮/.test(r.text)) break;
    await new Promise((res) => setTimeout(res, 250));
  }

  if (!DATA_DIR) throw new Error('缺少 DATA_DIR：核对落库结果需要服务端数据目录');
  const db = openDb();
  const today = localDate();
  const ledgerId = Number(one(db, 'SELECT id FROM ledgers ORDER BY id LIMIT 1').id);
  const accId = Number(one(db, 'SELECT id FROM accounts WHERE ledger_id = ? ORDER BY id LIMIT 1', ledgerId).id);
  const catId = Number(one(db, "SELECT id FROM categories WHERE kind = 'expense' AND parent_id IS NOT NULL ORDER BY id LIMIT 1").id);
  const countOf = (sql, ...p) => Number(one(db, sql, ...p).c);

  /* ------------------------------ ① 流水乐观锁 ------------------------------ */
  {
    await admin.post('/transactions', {
      type: 'expense', amount: '10.00', txn_date: today, account_id: String(accId), category_id: String(catId),
      merchant: '乐观锁回归', note: 'A 版',
    });
    const txnId = Number(one(db, "SELECT id FROM transactions WHERE ledger_id = ? AND merchant = '乐观锁回归' ORDER BY id DESC LIMIT 1", ledgerId).id);
    check('（前置）流水建得出来', Number.isInteger(txnId) && txnId > 0, `id=${txnId}`);

    const editA = await admin.get(`/transactions/${txnId}/edit`);
    const sigA = (editA.text.match(/name="expect_sig" value="([^"]+)"/) || [])[1] || '';
    check('（前置）编辑页带「打开页面时」的内容签名', !!sigA, sigA.slice(0, 24));

    // 另一个会话（B）改同一笔：B 用同一个签名提交 → 成功
    const b = makeClient();
    await b.get('/login');
    await b.login(ADMIN_USER, ADMIN_PW);
    const postB = await b.post(`/transactions/${txnId}`, {
      type: 'expense', amount: '20.00', txn_date: today, account_id: String(accId), category_id: String(catId),
      merchant: '乐观锁回归', note: 'B 版', expect_sig: sigA,
    });
    const afterB = one(db, 'SELECT note, amount_cents FROM transactions WHERE id = ?', txnId);
    check('（前置）B 用当前签名提交成功', postB.status === 200 && String(afterB.note) === 'B 版' && Number(afterB.amount_cents) === 2000,
      `note=${afterB.note} amount=${afterB.amount_cents} HTTP ${postB.status}`);

    // A 用**旧签名**提交：必须被拒，库里的值还是 B 的
    const stale = await admin.post(`/transactions/${txnId}`, {
      type: 'expense', amount: '30.00', txn_date: today, account_id: String(accId), category_id: String(catId),
      merchant: '乐观锁回归', note: 'A 覆盖版', expect_sig: sigA,
    });
    const afterStale = one(db, 'SELECT note, amount_cents FROM transactions WHERE id = ?', txnId);
    check('流水编辑：签名过期时拒绝提交并说明原因（后写不静默覆盖先写）',
      stale.status === 400 && /已被别处修改/.test(stale.text) && String(afterStale.note) === 'B 版' && Number(afterStale.amount_cents) === 2000,
      `HTTP ${stale.status} note=${afterStale.note} amount=${afterStale.amount_cents}`);

    // 不带签名的提交照常写（脚本 / 老页面）
    const noSig = await admin.post(`/transactions/${txnId}`, {
      type: 'expense', amount: '40.00', txn_date: today, account_id: String(accId), category_id: String(catId),
      merchant: '乐观锁回归', note: '无签名版',
    });
    const afterNoSig = one(db, 'SELECT note FROM transactions WHERE id = ?', txnId);
    check('流水编辑：不带签名照常写（口径没变严）', noSig.status === 200 && String(afterNoSig.note) === '无签名版', `note=${afterNoSig.note}`);
  }

  /* ------------------------------ ① 账户乐观锁 ------------------------------ */
  {
    await admin.post('/accounts', { name: '乐观锁账户', type: 'cash', initial_balance: '0' });
    const lockAccId = Number(one(db, "SELECT id FROM accounts WHERE ledger_id = ? AND name = '乐观锁账户'", ledgerId).id);
    const page = await admin.get('/accounts');
    const formStart = page.text.indexOf(`action="/accounts/${lockAccId}"`);
    const block = formStart >= 0 ? page.text.slice(formStart, page.text.indexOf('</form>', formStart)) : '';
    const sig = (block.match(/name="expect_sig" value="([^"]+)"/) || [])[1] || '';
    check('（前置）账户编辑表单带内容签名', !!sig, sig.slice(0, 24));

    const b = makeClient();
    await b.get('/login');
    await b.login(ADMIN_USER, ADMIN_PW);
    await b.post(`/accounts/${lockAccId}`, { name: 'B 改过的账户', type: 'cash', initial_balance: '0', include_in_net: '1', expect_sig: sig });
    const afterB = one(db, 'SELECT name FROM accounts WHERE id = ?', lockAccId);
    check('（前置）B 用当前签名改账户成功', String(afterB.name) === 'B 改过的账户', `name=${afterB.name}`);

    const stale = await admin.post(`/accounts/${lockAccId}`, {
      name: 'A 覆盖的账户', type: 'cash', initial_balance: '0', include_in_net: '1', expect_sig: sig,
    });
    const afterStale = one(db, 'SELECT name FROM accounts WHERE id = ?', lockAccId);
    check('账户编辑：签名过期时拒绝提交并说明原因（初始余额不会被静默回滚）',
      /这个账户刚被别人改过/.test(stale.text) && String(afterStale.name) === 'B 改过的账户', `name=${afterStale.name}`);
  }

  /* ------------------------------ ② 调度补扣的两道闸门 ------------------------------ */
  const dbw = require('../src/db');
  {
    // MAX_CATCHUP_DAYS = 90：执行日改到 400 天前的月度规则，只有最近 90 天内的期数入账，更早的只推进执行日
    await admin.post('/recurring', {
      name: '超期积压', item_type: 'expense', item_amount: '5', item_category_id: catId, item_account_id: accId,
      frequency: 'monthly', next_run_at: today, auto_post: '1',
    });
    const ruleId = Number(one(db, "SELECT id FROM recurring_rules WHERE name = '超期积压'").id);
    dbw.run('UPDATE recurring_rules SET next_run_at = ? WHERE id = ?', localDate(-400), ruleId);
    const cnt = () => countOf("SELECT COUNT(*) AS c FROM transactions WHERE source = 'recurring' AND note LIKE '%超期积压%'");
    const before = cnt();
    await admin.post('/admin/run-scheduler', {});
    const rows = many(db, "SELECT txn_date FROM transactions WHERE source = 'recurring' AND note LIKE '%超期积压%' ORDER BY txn_date");
    const posted = rows.length - before;
    const cutoff = localDate(-90);
    const allWithinCutoff = rows.every((r) => String(r.txn_date) >= cutoff);
    const next = String(one(db, 'SELECT next_run_at AS n FROM recurring_rules WHERE id = ?', ruleId).n);
    check('补扣闸门：90 天前的期数只推进执行日、不入账',
      posted >= 1 && posted <= 4 && allWithinCutoff && next > today,
      `入账 ${posted} 期、最早 ${rows[0] ? rows[0].txn_date : '-'}、执行日 ${next}`);
    check('被跳过的旧期数有通知（钱没记、执行日却推走了）',
      countOf("SELECT COUNT(*) AS c FROM notifications WHERE body LIKE '%recurring:skipold:%'") >= 1,
      `skipold 通知 ${countOf("SELECT COUNT(*) AS c FROM notifications WHERE body LIKE '%recurring:skipold:%'")} 条`);
  }
  {
    // CATCH_UP_MAX = 12：执行日改到 40 天前的日更规则，单轮最多补 12 期，下一轮再补 12 期
    await admin.post('/recurring', {
      name: '日更积压', item_type: 'expense', item_amount: '3', item_category_id: catId, item_account_id: accId,
      frequency: 'daily', next_run_at: today, auto_post: '1',
    });
    const ruleId = Number(one(db, "SELECT id FROM recurring_rules WHERE name = '日更积压'").id);
    dbw.run('UPDATE recurring_rules SET next_run_at = ? WHERE id = ?', localDate(-40), ruleId);
    const cnt = () => countOf("SELECT COUNT(*) AS c FROM transactions WHERE source = 'recurring' AND note LIKE '%日更积压%'");
    const before = cnt();
    await admin.post('/admin/run-scheduler', {});
    const first = cnt() - before;
    await admin.post('/admin/run-scheduler', {});
    const second = cnt() - before;
    check('补扣闸门：单轮最多补 12 期，下一轮再补 12 期（停机两年回来不会一次性把余额改乱）',
      first === 12 && second === 24, `第一轮 ${first}、两轮共 ${second}`);
  }

  /* ------------------------------ ③ 登出 ------------------------------ */
  {
    const c = makeClient();
    await c.get('/login');
    const lg = await c.login(ADMIN_USER, ADMIN_PW);
    check('（前置）第二个会话登录成功', lg.status === 200 && lg.text.includes('总览'), `HTTP ${lg.status}`);
    // Cookie 里是 express-session 的签名值 `s:<sid>.<签名>`（且 URL 编码），库里存的是未签名的 <sid>
    const rawSid = (c.cookie.match(/hl\.sid=([^;]+)/) || [])[1] || '';
    let signed = rawSid;
    try { signed = decodeURIComponent(rawSid); } catch { /* 解不出来就按原样查 */ }
    const sid = signed.startsWith('s:') ? signed.slice(2).split('.')[0] : signed;
    const rowsBefore = countOf('SELECT COUNT(*) AS c FROM sessions WHERE sid = ?', sid);
    check('（前置）服务端有这条会话', !!sid && rowsBefore === 1, `sid=${sid.slice(0, 8)}… 行数 ${rowsBefore}`);

    const out = await c.post('/logout', {}, { noFollow: true });
    const csd = String(out.headers['clear-site-data'] || '');
    check('登出：302 到 /login?loggedout=1 并带 Clear-Site-Data',
      out.status === 302 && /^\/login\?loggedout=1/.test(String(out.location || '')) && /cache/.test(csd) && /storage/.test(csd),
      `HTTP ${out.status} location=${out.location} Clear-Site-Data=${csd}`);
    const rowsAfter = countOf('SELECT COUNT(*) AS c FROM sessions WHERE sid = ?', sid);
    check('登出：服务端会话真的销毁了（库里的会话行没了，拿旧 sid 也进不来）', rowsAfter === 0, `会话行 ${rowsBefore} → ${rowsAfter}`);
    const again = await c.req('GET', '/', { noFollow: true });
    check('登出：之后的请求被重定向回登录页',
      again.status === 302 && /^\/login/.test(String(again.location || '')), `HTTP ${again.status} location=${again.location}`);
    check('登出：写审计（销毁成功之后才写）',
      countOf("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'logout'") >= 1,
      `logout 审计 ${countOf("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'logout'")} 条`);
  }

  /* ------------------------------ ④ 调度互斥 ------------------------------ */
  {
    // 造 60 条今天到期的规则，让一轮跑得够久（互斥才有窗口）
    for (let i = 0; i < 60; i++) {
      await admin.post('/recurring', {
        name: `互斥${i}`, item_type: 'expense', item_amount: '1', item_category_id: catId, item_account_id: accId,
        frequency: 'monthly', next_run_at: today, auto_post: '1',
      });
    }
    const sch = require('../src/lib/scheduler');
    const cnt = () => countOf("SELECT COUNT(*) AS c FROM transactions WHERE source = 'recurring' AND note LIKE '%互斥%'");
    const before = cnt();
    const first = sch.runDailyAsync();
    await new Promise((r) => setTimeout(r, 20));
    let secondErr = null;
    try { await sch.runDailyAsync(); } catch (e) { secondErr = e; }
    const r1 = await first;
    const after = cnt();
    check('调度互斥：已有一轮在跑时再触发报错', !!secondErr && /已有一轮/.test(String(secondErr.message)),
      String(secondErr && secondErr.message));
    check('调度互斥：这一轮只入账一次（60 条规则各一笔）',
      after - before === 60 && !(r1 && r1.errors && r1.errors.length),
      `入账 ${after - before} 笔，错误 ${r1 && r1.errors ? r1.errors.length : 0} 条`);
  }

  /* ------------------------------ ⑤ 调度失败要有人知道 ------------------------------ */
  {
    // 造一条今天到期、自动入账的规则，再把它用的账户停用：findBrokenRuleItem 只查「有没有选账户」，
    // 停用的账户要到 insertRuleItems 才被拦（整条规则抛错、事务回滚、执行日不推进）。
    // 这时必须有人知道：手动执行的结果点名「有 N 步失败」+ 站内通知（去重键带执行日，同一执行日只提醒一次）。
    const acc = Number(one(db, "SELECT id FROM accounts WHERE ledger_id = ? AND is_archived = 0 ORDER BY id DESC LIMIT 1", ledgerId).id);
    await admin.post('/recurring', {
      name: '停用账户的规则', item_type: 'expense', item_amount: '5', item_category_id: catId, item_account_id: acc,
      frequency: 'monthly', next_run_at: today, auto_post: '1',
    });
    const ruleId = Number(one(db, "SELECT id FROM recurring_rules WHERE name = '停用账户的规则'").id);
    await admin.post(`/accounts/${acc}/archive`, { to: '1' });
    check('（前置）账户已停用', Number(one(db, 'SELECT is_archived AS a FROM accounts WHERE id = ?', acc).a) === 1, `账户 #${acc}`);
    const before = countOf("SELECT COUNT(*) AS c FROM notifications WHERE body LIKE '%recurring:failed:%'");
    const r = await admin.post('/admin/run-scheduler', {});
    const after = countOf("SELECT COUNT(*) AS c FROM notifications WHERE body LIKE '%recurring:failed:%'");
    const nextRun = String(one(db, 'SELECT next_run_at AS n FROM recurring_rules WHERE id = ?', ruleId).n);
    check('调度失败：手动执行的结果里点名失败（「有 N 步失败」）', /有\s*\d+\s*步失败/.test(r.text), `HTTP ${r.status}`);
    check('调度失败：写了带 recurring:failed: 键的站内通知（不只是容器日志）', after === before + 1, `通知 ${before} → ${after}`);
    check('调度失败：执行日不推进（下一轮还会重试，不会静默跳过这一期）', nextRun === today, `next_run_at=${nextRun}`);
  }

  /* ------------------------------ ⑥ 补挂截图的写路径 ------------------------------ */
  {
    const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const dataUrl = 'data:image/png;base64,' + PNG.toString('base64');
    await admin.post('/transactions', {
      type: 'expense', amount: '8.00', txn_date: today, account_id: String(accId), category_id: String(catId),
      merchant: '补图守卫', note: '',
    });
    const tid = Number(one(db, "SELECT id FROM transactions WHERE ledger_id = ? AND merchant = '补图守卫' ORDER BY id DESC LIMIT 1", ledgerId).id);
    const multi = await admin.postJson(`/transactions/${tid}/attachments`, {
      images: [{ name: 'a.png', dataUrl }, { name: 'b.png', dataUrl }],
    });
    const rows = many(db, 'SELECT id, txn_id FROM attachments WHERE txn_id = ?', tid);
    check('补挂截图：一次传 2 张都挂上（多图逐张关联）',
      multi.status === 200 && multi.json && multi.json.attached === 2 && rows.length === 2,
      `HTTP ${multi.status} attached=${multi.json && multi.json.attached} 库里 ${rows.length} 张`);
    check('补挂截图：响应带格式化好的时间（页面原地重画用）',
      !!(multi.json && Array.isArray(multi.json.images) && multi.json.images.length === 2 && multi.json.images.every((i) => i.created_text)),
      JSON.stringify((multi.json && multi.json.images && multi.json.images[0] && multi.json.images[0].created_text) || ''));
    // 记录进回收站后再补挂：404（getTransaction 不含已软删的行），且不会新落一张图
    await admin.post(`/transactions/${tid}/delete`, {});
    const after = await admin.postJson(`/transactions/${tid}/attachments`, { images: [{ name: 'c.png', dataUrl }] });
    const rowsAfter = many(db, 'SELECT id FROM attachments WHERE txn_id = ?', tid);
    check('补挂截图：记录进了回收站后补挂返回 404，且不会新落一张图',
      after.status === 404 && rowsAfter.length === 2, `HTTP ${after.status} 库里仍 ${rowsAfter.length} 张`);
  }

  /* ------------------------------ ⑦ 明细引用了下拉里没有的账户 / 分类 ------------------------------ */
  {
    // 一级分类（编辑表单只列二级）+ 已停用的账户：下拉里都没有它们。
    // 原来浏览器回落到第一项（空值）→ 保存时账户只报「每一项明细都要选账户」、分类被静默清空；
    // 现在编辑页要显示「（当前值）」，保存时内核点名报错，一级分类原样保留。
    const rootCat = one(db, "SELECT id, name FROM categories WHERE kind = 'expense' AND parent_id IS NULL AND (ledger_id IS NULL OR ledger_id = ?) ORDER BY id LIMIT 1", ledgerId);
    const created = await admin.post('/recurring', {
      name: '当前值回归', item_type: 'expense', item_amount: '3.33',
      item_category_id: String(rootCat.id), item_account_id: String(accId),
      frequency: 'monthly', next_run_at: today, auto_post: '1',
    });
    const ruleId = Number(one(db, "SELECT id FROM recurring_rules WHERE name = '当前值回归'").id);
    // 注意：测试客户端会跟随重定向，创建 / 保存成功拿到的是 200（不是 302）
    check('（前置）带一级分类的规则建起来了', created.status === 200 && !!ruleId, `HTTP ${created.status}`);
    await admin.post(`/accounts/${accId}/archive`, { to: '1' });
    const editPage = await admin.get(`/recurring/${ruleId}/edit`);
    check('编辑页显示一级分类的「（当前值）」',
      editPage.status === 200 && editPage.text.includes(`${rootCat.name}（当前值）`), `HTTP ${editPage.status}`);
    check('编辑页显示已停用账户的「（当前值）」',
      editPage.status === 200 && /（已停用）（当前值）/.test(editPage.text), '');
    // 原样提交：账户已停用 → 内核点名报错（不是「每一项明细都要选账户」）
    const same = await admin.post(`/recurring/${ruleId}`, {
      name: '当前值回归', frequency: 'monthly', interval_n: '1', auto_post: '1',
      item_type: 'expense', item_amount: '3.33',
      item_category_id: String(rootCat.id), item_account_id: String(accId),
    });
    check('原样提交被拒且点名「已停用」（不再只说「要选账户」）',
      same.status === 400 && /已停用/.test(same.text), `HTTP ${same.status}`);
    // 换一个在用账户后保存：一级分类要原样保留（不能被静默清空）
    const otherAcc = one(db, 'SELECT id FROM accounts WHERE ledger_id = ? AND is_archived = 0 AND id != ? ORDER BY id LIMIT 1', ledgerId, accId);
    const fixed = await admin.post(`/recurring/${ruleId}`, {
      name: '当前值回归', frequency: 'monthly', interval_n: '1', auto_post: '1',
      item_type: 'expense', item_amount: '3.33',
      item_category_id: String(rootCat.id), item_account_id: String(otherAcc.id),
    });
    const payload = JSON.parse(one(db, 'SELECT payload FROM recurring_rules WHERE id = ?', ruleId).payload);
    check('换成在用账户后保存成功，一级分类原样保留（没有被静默清空）',
      fixed.status === 200 && payload.items.length === 1 && Number(payload.items[0].category_id) === Number(rootCat.id),
      `HTTP ${fixed.status} category_id=${payload.items && payload.items[0] ? payload.items[0].category_id : '无'}`);
  }

  /* ------------------------------ ⑧ 四个表单的整表乐观锁（预算 / 目标 / 周期账单 / 订阅） ------------------------------ */
  // 这四张表单的 expect_sig 原来只被源码字符串断言钉着（1.5.159–1.5.164 连着几批改的就是它们）：
  // 签名字段串、签名算法、校验位置任意一处写错，静态断言照样绿，而两个标签页同时改会静默互相覆盖。
  await admin.post('/accounts', { name: '守卫回归账户', type: 'cash', initial_balance: '0' });
  const myAcc = Number(one(db, "SELECT id FROM accounts WHERE ledger_id = ? AND name = '守卫回归账户'", ledgerId).id);
  const other = makeClient();
  await other.get('/login');
  await other.login(ADMIN_USER, ADMIN_PW);
  const sigOf = (text) => (text.match(/name="expect_sig" value="([^"]+)"/) || [])[1] || '';

  {
    await admin.post('/budgets', { name: '签名预算', scope: 'overall', period: 'monthly', amount: '500', trigger_type: 'expense', alert_pct: '80' });
    const bid = Number(one(db, "SELECT id FROM budgets WHERE ledger_id = ? AND name = '签名预算'", ledgerId).id);
    const page = await admin.get('/budgets');
    const at = page.text.indexOf(`action="/budgets/${bid}"`);
    const sig = sigOf(at >= 0 ? page.text.slice(at, page.text.indexOf('</form>', at)) : '');
    check('（前置）预算编辑表单带内容签名', !!sig, sig.slice(0, 16));
    await other.post(`/budgets/${bid}`, { name: 'B 改过的预算', scope: 'overall', period: 'monthly', amount: '600', alert_pct: '80', is_active: '1', expect_sig: sig });
    const afterB = one(db, 'SELECT name, amount_cents FROM budgets WHERE id = ?', bid);
    check('（前置）B 用当前签名改预算成功', String(afterB.name) === 'B 改过的预算' && Number(afterB.amount_cents) === 60000,
      `name=${afterB.name} amount=${afterB.amount_cents}`);
    const stale = await admin.post(`/budgets/${bid}`, { name: 'A 覆盖的预算', scope: 'overall', period: 'monthly', amount: '700', alert_pct: '80', is_active: '1', expect_sig: sig });
    const kept = one(db, 'SELECT name, amount_cents FROM budgets WHERE id = ?', bid);
    check('预算编辑：签名过期时拒绝提交（后写不静默覆盖先写）',
      /在别处被改过/.test(stale.text) && String(kept.name) === 'B 改过的预算' && Number(kept.amount_cents) === 60000,
      `name=${kept.name} amount=${kept.amount_cents}`);
  }

  {
    await admin.post('/goals', { name: '签名目标', target_amount: '1000', saved_amount: '0' });
    const gid = Number(one(db, "SELECT id FROM goals WHERE ledger_id = ? AND name = '签名目标'", ledgerId).id);
    const sig = sigOf((await admin.get(`/goals/${gid}/edit`)).text);
    check('（前置）目标编辑表单带内容签名', !!sig, sig.slice(0, 16));
    await other.post(`/goals/${gid}`, { name: 'B 改过的目标', icon: '🎯', target_amount: '1200', saved_amount: '0', expect_sig: sig });
    const afterB = one(db, 'SELECT name, target_cents FROM goals WHERE id = ?', gid);
    check('（前置）B 用当前签名改目标成功', String(afterB.name) === 'B 改过的目标' && Number(afterB.target_cents) === 120000,
      `name=${afterB.name} target=${afterB.target_cents}`);
    const stale = await admin.post(`/goals/${gid}`, { name: 'A 覆盖的目标', icon: '🎯', target_amount: '1300', saved_amount: '0', expect_sig: sig });
    const kept = one(db, 'SELECT name, target_cents FROM goals WHERE id = ?', gid);
    check('目标编辑：签名过期时拒绝提交（后写不静默覆盖先写）',
      /在别处被改过/.test(stale.text) && String(kept.name) === 'B 改过的目标' && Number(kept.target_cents) === 120000,
      `name=${kept.name} target=${kept.target_cents}`);
  }

  {
    await admin.post('/recurring', {
      name: '签名周期', item_type: 'expense', item_amount: '100', item_category_id: String(catId), item_account_id: String(myAcc),
      frequency: 'monthly', next_run_at: today, auto_post: '0',
    });
    const rid = Number(one(db, "SELECT id FROM recurring_rules WHERE ledger_id = ? AND name = '签名周期'", ledgerId).id);
    const sig = sigOf((await admin.get(`/recurring/${rid}/edit`)).text);
    check('（前置）周期账单编辑表单带内容签名', !!sig, sig.slice(0, 16));
    const nextRun = String(one(db, 'SELECT next_run_at AS n FROM recurring_rules WHERE id = ?', rid).n).slice(0, 10);
    await other.post(`/recurring/${rid}`, {
      name: 'B 改过的周期', frequency: 'monthly', interval_n: '1', auto_post: '0', next_run_at: nextRun,
      item_type: 'expense', item_amount: '200', item_category_id: String(catId), item_account_id: String(myAcc),
      expect_sig: sig,
    });
    const afterB = one(db, 'SELECT name FROM recurring_rules WHERE id = ?', rid);
    check('（前置）B 用当前签名改周期账单成功', String(afterB.name) === 'B 改过的周期', `name=${afterB.name}`);
    const stale = await admin.post(`/recurring/${rid}`, {
      name: 'A 覆盖的周期', frequency: 'monthly', interval_n: '1', auto_post: '0', next_run_at: nextRun,
      item_type: 'expense', item_amount: '300', item_category_id: String(catId), item_account_id: String(myAcc),
      expect_sig: sig,
    });
    const kept = one(db, 'SELECT name FROM recurring_rules WHERE id = ?', rid);
    check('周期账单编辑：签名过期时拒绝提交（后写不静默覆盖先写）',
      /在别处被改过/.test(stale.text) && String(kept.name) === 'B 改过的周期', `name=${kept.name}`);
  }

  {
    await admin.post('/subscriptions', {
      name: '签名订阅', amount: '10', cycle: 'monthly', cycle_n: '1', account_id: String(myAcc), auto_renew: '1',
      next_charge_at: localDate(30),
    });
    const sid = Number(one(db, "SELECT id FROM subscriptions WHERE ledger_id = ? AND name = '签名订阅'", ledgerId).id);
    const sig = sigOf((await admin.get(`/subscriptions/${sid}/edit`)).text);
    check('（前置）订阅编辑表单带内容签名', !!sig, sig.slice(0, 16));
    const nextCharge = String(one(db, 'SELECT next_charge_at AS n FROM subscriptions WHERE id = ?', sid).n).slice(0, 10);
    await other.post(`/subscriptions/${sid}`, {
      name: 'B 改过的订阅', amount: '20', cycle: 'monthly', cycle_n: '1', account_id: String(myAcc), auto_renew: '1',
      next_charge_at: nextCharge, expect_sig: sig,
    });
    const afterB = one(db, 'SELECT name, amount_cents FROM subscriptions WHERE id = ?', sid);
    check('（前置）B 用当前签名改订阅成功', String(afterB.name) === 'B 改过的订阅' && Number(afterB.amount_cents) === 2000,
      `name=${afterB.name} amount=${afterB.amount_cents}`);
    const stale = await admin.post(`/subscriptions/${sid}`, {
      name: 'A 覆盖的订阅', amount: '30', cycle: 'monthly', cycle_n: '1', account_id: String(myAcc), auto_renew: '1',
      next_charge_at: nextCharge, expect_sig: sig,
    });
    const kept = one(db, 'SELECT name, amount_cents FROM subscriptions WHERE id = ?', sid);
    check('订阅编辑：签名过期时拒绝提交（后写不静默覆盖先写）',
      /在别处被改过/.test(stale.text) && String(kept.name) === 'B 改过的订阅' && Number(kept.amount_cents) === 2000,
      `name=${kept.name} amount=${kept.amount_cents}`);
  }

  /* ------------------------------ ⑨ 校验失败原样回填（四个表单） ------------------------------ */
  // 「填了十项、错一项、全部重填」是 1.5.160–1.5.164 连着四批在修的东西，回填最容易悄悄退化
  //（echo 少传一个字段、截断阈值改错、草稿串到别的账本），而静态断言看不出来。
  {
    const bid = Number(one(db, "SELECT id FROM budgets WHERE ledger_id = ? AND name = 'B 改过的预算'", ledgerId).id);
    const bad = await admin.post(`/budgets/${bid}`, { name: '回填预算', scope: 'overall', period: 'monthly', amount: 'abc', alert_pct: '80', is_active: '1' });
    check('预算校验失败：会话草稿回填（名字与金额原文都还在）',
      bad.status === 200 && bad.text.includes('回填预算') && bad.text.includes('value="abc"'), `HTTP ${bad.status}`);
  }
  {
    const gid = Number(one(db, "SELECT id FROM goals WHERE ledger_id = ? AND name = 'B 改过的目标'", ledgerId).id);
    const bad = await admin.post(`/goals/${gid}`, { name: '回填目标', icon: '🎯', target_amount: 'abc', saved_amount: '0' });
    check('目标校验失败：400 原地重渲染 + 原样回填（名字与金额原文都还在）',
      bad.status === 400 && bad.text.includes('回填目标') && bad.text.includes('value="abc"'), `HTTP ${bad.status}`);
  }
  {
    const rid = Number(one(db, "SELECT id FROM recurring_rules WHERE ledger_id = ? AND name = 'B 改过的周期'", ledgerId).id);
    const nextRun = String(one(db, 'SELECT next_run_at AS n FROM recurring_rules WHERE id = ?', rid).n).slice(0, 10);
    const bad = await admin.post(`/recurring/${rid}`, {
      name: '回填周期', frequency: 'monthly', interval_n: '1', auto_post: '0', next_run_at: nextRun,
      item_type: 'expense', item_amount: 'abc', item_category_id: String(catId), item_account_id: String(myAcc),
    });
    check('周期账单校验失败：400 原地重渲染 + 原样回填（名字与明细金额原文都还在）',
      bad.status === 400 && bad.text.includes('回填周期') && bad.text.includes('value="abc"'), `HTTP ${bad.status}`);
  }
  {
    const sid = Number(one(db, "SELECT id FROM subscriptions WHERE ledger_id = ? AND name = 'B 改过的订阅'", ledgerId).id);
    const bad = await admin.post(`/subscriptions/${sid}`, { name: '回填订阅', amount: 'abc', cycle: 'monthly', cycle_n: '1', account_id: String(myAcc), auto_renew: '1' });
    check('订阅校验失败：400 原地重渲染 + 原样回填（名字与金额原文都还在）',
      bad.status === 400 && bad.text.includes('回填订阅') && bad.text.includes('value="abc"'), `HTTP ${bad.status}`);
  }

  /* ------------------------------ ⑩ 开放 API 的账户停用 / 恢复 ------------------------------ */
  // 全仓唯一一条「文档写了、测试没有」的路由：方向判断（!isTrue(restore)）就写在里面，
  // 写反了就是把「恢复」执行成「停用」——MCP 的 archive_account 有用例，这条 REST 路由原来没有。
  {
    const token = ((await admin.post('/settings/api-tokens', { name: 'guards-archive' })).text.match(/data-token="(hl_[A-Za-z0-9_-]+)"/) || [])[1];
    if (check('（前置）签发开放 API 令牌', !!token)) {
      const api = makeClient();
      const auth = { authorization: `Bearer ${token}` };
      const archived = await api.req('POST', `/api/open/accounts/${myAcc}/archive`, { json: {}, headers: auth });
      const a1 = one(db, 'SELECT is_archived FROM accounts WHERE id = ?', myAcc);
      check('开放 API 停用账户：is_archived=1', archived.status === 200 && Number(a1.is_archived) === 1,
        `HTTP ${archived.status} is_archived=${a1.is_archived}`);
      const restored = await api.req('POST', `/api/open/accounts/${myAcc}/archive`, { json: { restore: '1' }, headers: auth });
      const a2 = one(db, 'SELECT is_archived FROM accounts WHERE id = ?', myAcc);
      check('开放 API 恢复账户（restore=1）：is_archived=0（方向不能反）',
        restored.status === 200 && Number(a2.is_archived) === 0, `HTTP ${restored.status} is_archived=${a2.is_archived}`);
      const falsy = await api.req('POST', `/api/open/accounts/${myAcc}/archive`, { json: { restore: 'false' }, headers: auth });
      const a3 = one(db, 'SELECT is_archived FROM accounts WHERE id = ?', myAcc);
      check('restore="false" 按停用处理（字符串假值不被当真）',
        falsy.status === 200 && Number(a3.is_archived) === 1, `HTTP ${falsy.status} is_archived=${a3.is_archived}`);
      await api.req('POST', `/api/open/accounts/${myAcc}/archive`, { json: { restore: '1' }, headers: auth });
    }
  }

  /* ------------------------------ ⑪ 未分类筛选（明细 / 搜索 / 导出） ------------------------------ */
  // 首页环形图与报表都把「未分类」显示成一行，明细 / 搜索 / 导出原来没有任何入口能筛出这些行
  //（线上有 338 笔未分类：报表能看到金额，却没法看到是哪几笔）。
  {
    const noteNone = '未分类筛选回归';
    await admin.post('/transactions', { type: 'expense', amount: '11.11', txn_date: today, account_id: String(myAcc), merchant: noteNone });
    await admin.post('/transactions', {
      type: 'expense', amount: '22.22', txn_date: today, account_id: String(myAcc), category_id: String(catId), merchant: `${noteNone} 有分类`,
    });
    const noneRow = one(db, 'SELECT id, category_id FROM transactions WHERE ledger_id = ? AND merchant = ?', ledgerId, noteNone);
    check('（前置）未分类那笔建出来了且 category_id 为空', !!noneRow && !noneRow.category_id, `id=${noneRow && noneRow.id}`);

    const list = await admin.get('/transactions?category_id=none');
    check('明细页 category_id=none：只出未分类的流水，且不点名「已忽略」',
      list.status === 200 && list.text.includes(noteNone) && !list.text.includes(`${noteNone} 有分类`)
        && !/这一项不是合法的筛选值/.test(list.text), `HTTP ${list.status}`);

    const search = await admin.get(`/search?category_id=none&q=${encodeURIComponent(noteNone)}`);
    check('搜索页 category_id=none：只出未分类的流水',
      search.status === 200 && search.text.includes(noteNone) && !search.text.includes(`${noteNone} 有分类`), `HTTP ${search.status}`);

    const csv = await admin.get('/export/csv?category_id=none');
    check('导出 CSV category_id=none：不再 400，且只含未分类行',
      csv.status === 200 && csv.text.includes(noteNone) && !csv.text.includes(`${noteNone} 有分类`), `HTTP ${csv.status}`);

    const bad = await admin.get('/transactions?category_id=abc');
    check('非法分类值仍然点名「已忽略」（不能静默丢掉）',
      bad.status === 200 && /这一项不是合法的筛选值/.test(bad.text), `HTTP ${bad.status}`);
  }

  /* ------------------------------ ⑫ 连续记账与通知筛选 ------------------------------ */
  {
    const accs = many(db, 'SELECT id FROM accounts WHERE ledger_id = ? AND is_archived = 0 ORDER BY id', ledgerId).map((r) => Number(r.id));
    const firstAcc = accs[0];
    const otherAcc = accs.length > 1 ? accs[1] : firstAcc;
    // 先用「非列表第一个」的账户记一笔，让会话记住它
    await admin.post('/transactions', {
      type: 'expense', amount: '3.21', txn_date: today, account_id: String(otherAcc), category_id: String(catId), merchant: '连续记账回归',
    });
    const page = await admin.get('/transactions/new');
    const selOf = (text) => (text.match(/<select[^>]*name="account_id"[^>]*>([\s\S]*?)<\/select>/) || [])[1] || '';
    const selectedOf = (text) => Number((selOf(text).match(/<option value="(\d+)"[^>]*selected/) || [])[1] || 0);
    const selected = selectedOf(page.text);
    check('记一笔默认选中上次用过的账户（不是列表第一个）',
      selected === otherAcc && (otherAcc === firstAcc || selected !== firstAcc),
      `选中=${selected} 上次用的=${otherAcc} 列表第一个=${firstAcc}`);

    const again = await admin.post('/transactions', {
      type: 'expense', amount: '3.22', txn_date: today, account_id: String(otherAcc), category_id: String(catId),
      merchant: '连续记账回归 2', again: '1',
    });
    check('「保存并再记一笔」回到空白表单并带上刚用的账户',
      again.status === 200 && selectedOf(again.text) === otherAcc && !/value="3\.22"/.test(again.text),
      `HTTP ${again.status} 选中=${selectedOf(again.text)}`);
  }
  {
    const allN = await admin.get('/notifications');
    const unreadN = await admin.get('/notifications?unread=1');
    check('通知中心支持「只看未读」视图',
      allN.status === 200 && unreadN.status === 200 && allN.text.includes('只看未读') && unreadN.text.includes('只看未读（已开启）'),
      `HTTP ${allN.status}/${unreadN.status}`);
  }

  /* ------------------------------ ⑬ 目标达成通知的补发 + 未关联截图关联 ------------------------------ */
  {
    // 改低目标金额达成：把 status 翻成 done 的地方在内核（planning.updateGoal），原来不发「目标达成」通知
    await admin.post('/goals', { name: '改低目标达成', target_amount: '1000', saved_amount: '500' });
    const gId = Number(one(db, "SELECT id FROM goals WHERE ledger_id = ? AND name = '改低目标达成'", ledgerId).id);
    await admin.post(`/goals/${gId}`, { name: '改低目标达成', icon: '🎯', target_amount: '400', saved_amount: '500' });
    const st = one(db, 'SELECT status FROM goals WHERE id = ?', gId);
    check('（前置）改低目标金额后目标变成已达成', String(st.status) === 'done', `status=${st.status}`);
    await admin.post('/admin/run-scheduler', {});
    const n = countOf('SELECT COUNT(*) AS c FROM notifications WHERE dedupe_key = ?', `goal:done:${gId}`);
    check('改低目标金额达成后由调度器补发「目标达成」通知', n >= 1, `通知 ${n} 条`);

    // 存入达成：路由当场发，与补发共用同一个去重键 → 同一个人不会收到两条
    await admin.post('/goals', { name: '存入达成', target_amount: '100', saved_amount: '0' });
    const g2 = Number(one(db, "SELECT id FROM goals WHERE ledger_id = ? AND name = '存入达成'", ledgerId).id);
    await admin.post(`/goals/${g2}/deposit`, { amount: '100' });
    const n2 = countOf('SELECT COUNT(*) AS c FROM notifications WHERE dedupe_key = ?', `goal:done:${g2}`);
    check('存入达成当场发「目标达成」通知', n2 === 1, `通知 ${n2} 条`);
    await admin.post('/admin/run-scheduler', {});
    const n3 = countOf('SELECT COUNT(*) AS c FROM notifications WHERE dedupe_key = ?', `goal:done:${g2}`);
    check('调度器补发不会给已经通知过的人再发一条', n3 === 1, `通知 ${n3} 条`);
  }
  {
    // 未关联截图：AI 出草稿后不确认，截图留在「未关联」里；编辑页给「关联到这一笔」
    //（原来界面上没有任何办法把它们挂到已有记录上，30 天后连文件被清掉）
    const DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
    const scan = await admin.postJson('/api/ai/chat', { images: [{ dataUrl: DATA_URL, name: 'unlinked.png' }], text: '' });
    const img = (scan.json && scan.json.images && scan.json.images[0]) || null;
    check('（前置）AI 出草稿后截图已落盘且未关联', !!img && Number(img.id) > 0, JSON.stringify((scan.json && scan.json.images) || null).slice(0, 120));
    if (img) {
      const txnId = Number(one(db, "SELECT id FROM transactions WHERE ledger_id = ? AND merchant = '连续记账回归 2' ORDER BY id DESC LIMIT 1", ledgerId).id);
      const edit = await admin.get(`/transactions/${txnId}/edit`);
      check('编辑页列出未关联截图与「关联到这一笔」',
        edit.status === 200 && edit.text.includes('关联到这一笔') && edit.text.includes(`/transactions/${txnId}/attachments/link`),
        `HTTP ${edit.status}`);
      const link = await admin.post(`/transactions/${txnId}/attachments/link`, { attachment_id: String(img.id) });
      const row = one(db, 'SELECT txn_id FROM attachments WHERE id = ?', img.id);
      check('关联后截图挂到这一笔上', Number(row.txn_id) === txnId, `txn_id=${row.txn_id} HTTP ${link.status}`);
      // 已经被挂上的图不能再挂到别处（linkImagesToTxns 只认未关联或同目标）
      const again = await admin.post(`/transactions/${txnId}/attachments/link`, { attachment_id: String(img.id) });
      const row2 = one(db, 'SELECT txn_id FROM attachments WHERE id = ?', img.id);
      check('重复关联同一笔是幂等的（不会报错也不会改挂）', Number(row2.txn_id) === txnId, `txn_id=${row2.txn_id} HTTP ${again.status}`);
    }
  }

  db.close();
  process.exit(summary(TITLE));
})().catch((e) => { console.error('脚本异常：', e && e.stack ? e.stack : e); process.exit(1); });
