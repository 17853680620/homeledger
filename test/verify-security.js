'use strict';
/**
 * 回归（HTTP 端到端）：权限与安全
 *
 * 需先在 8099 起隔离实例（run-all.js 会自动做，并打开自助注册以便造第二个用户）：
 *   PORT=8099 HOST=127.0.0.1 DATA_DIR=<repo>/data-verify ADMIN_USER=admin ADMIN_PASSWORD=*** ALLOW_REGISTER=true node server.js
 *
 * 覆盖：
 *   · 账本越权：不能修改 / 归档别人的账本
 *   · 邀请：先确认后加入、已有成员不被降级、邀请码只对管理员可见
 *   · 账单截图：未登录 / 非本账本成员 / 伪造签名 / 目录穿越
 *   · 存储型 XSS：分类颜色、图标、标签颜色、订阅外链
 *   · 开放 API 令牌：降权、移出账本、用户被禁用后立即失效；只读成员不能签发
 *   · 开放重定向、CSRF、安全响应头、登录限流不被伪造的 X-Forwarded-For 绕过
 */
const crypto = require('node:crypto');
const {
  requireAdminPassword, check, summary, makeClient, openDb, one, localDate,
} = require('./lib/harness');

const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = requireAdminPassword();
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGA60e6kgAAAABJRU5ErkJggg==';

(async () => {
  console.log('\n=== 权限与安全（HTTP 端到端）===\n');
  const admin = makeClient();
  await admin.get('/login');
  const login = await admin.login(ADMIN_USER, ADMIN_PW);
  if (!check('管理员登录', login.status === 200 && login.text.includes('总览'), `HTTP ${login.status}`)) {
    process.exit(summary('权限与安全'));
  }

  const db = openDb();
  const count = (sql, ...p) => Number(one(db, sql, ...p).c);
  const adminId = Number(one(db, 'SELECT id FROM users WHERE username = ?', ADMIN_USER).id);
  const ledgerId = Number(one(db, 'SELECT ledger_id AS l FROM ledger_members WHERE user_id = ? ORDER BY id LIMIT 1', adminId).l);

  /* ------------------------------ 第二个用户 ------------------------------ */
  const bobName = 'bob_' + crypto.randomBytes(4).toString('hex');
  const bobPw = crypto.randomBytes(12).toString('base64url');
  const bob = makeClient();
  await bob.get('/register');
  const reg = await bob.post('/register', { username: bobName, display_name: '小李', password: bobPw, password2: bobPw });
  if (!check('自助注册第二个用户', reg.status === 200 && reg.text.includes('总览'), `HTTP ${reg.status}`)) {
    process.exit(summary('权限与安全'));
  }
  const bobId = Number(one(db, 'SELECT id FROM users WHERE username = ?', bobName).id);
  const bobLedger = Number(one(db, 'SELECT ledger_id AS l FROM ledger_members WHERE user_id = ? ORDER BY id LIMIT 1', bobId).l);

  /* ------------------------------ 账本越权 ------------------------------ */
  const rename = await bob.post(`/ledgers/${ledgerId}`, { name: '被篡改', kind: 'family', currency: 'CNY', icon: '📒', color: '#4f7cff' }, { noFollow: true });
  check('B 不能修改 A 的账本（403）', rename.status === 403, `HTTP ${rename.status}`);
  const arch = await bob.post(`/ledgers/${ledgerId}/archive`, {}, { noFollow: true });
  check('B 不能归档 A 的账本（403）', arch.status === 403, `HTTP ${arch.status}`);
  const own = one(db, 'SELECT name AS n, is_archived AS a FROM ledgers WHERE id = ?', ledgerId);
  check('A 的账本未被改动', own.n !== '被篡改' && Number(own.a) === 0, JSON.stringify(own));
  const a2b = await admin.post(`/ledgers/${bobLedger}`, { name: '反向越权' }, { noFollow: true });
  check('A 也不能修改 B 的账本（403）', a2b.status === 403, `HTTP ${a2b.status}`);
  // 缺少管理权限的账本（只读）同样不行
  check('B 仍可管理自己的账本', (await bob.post(`/ledgers/${bobLedger}`, { name: 'B的账本', kind: 'personal', currency: 'CNY' })).status === 200);

  /* ------------------------------ 跨账本写入 ------------------------------ */
  // 「按请求里的 id 写库」必须先确认这个 id 属于当前账本，否则会改到别人账本的数据
  const aAcc = Number(one(db, 'SELECT id FROM accounts WHERE ledger_id = ? ORDER BY id LIMIT 1', ledgerId).id);
  const bAcc = Number(one(db, 'SELECT id FROM accounts WHERE ledger_id = ? ORDER BY id LIMIT 1', bobLedger).id);
  const today0 = localDate();
  await admin.post('/transactions', { type: 'expense', amount: '12.34', account_id: aAcc, txn_date: today0, note: '跨账本夹具', tags: '夹具标签' });
  const aTxn = Number(one(db, 'SELECT id FROM transactions WHERE ledger_id = ? AND note = ? ORDER BY id DESC LIMIT 1', ledgerId, '跨账本夹具').id);
  const aTag = Number(one(db, 'SELECT id FROM tags WHERE ledger_id = ? AND name = ?', ledgerId, '夹具标签').id);

  // 1) 删标签：B 拿 A 的标签 id 来删，A 的「流水↔标签」关联不能被清掉
  const aTagLinks = () => count('SELECT COUNT(*) AS c FROM transaction_tags WHERE tag_id = ?', aTag);
  const linksBefore = aTagLinks();
  await bob.post(`/tags/${aTag}/delete`, {});
  check('B 删 A 的标签不会清掉 A 的标签关联', linksBefore > 0 && aTagLinks() === linksBefore
    && Number(one(db, 'SELECT COUNT(*) AS c FROM tags WHERE id = ?', aTag).c) === 1, `${linksBefore} → ${aTagLinks()}`);

  // 2) 批量打标签：B 不能把自己的标签挂到 A 的流水上
  const aTxnLinks = () => count('SELECT COUNT(*) AS c FROM transaction_tags WHERE transaction_id = ?', aTxn);
  const txnLinksBefore = aTxnLinks();
  await bob.post('/transactions/bulk', { action: 'tag', tag: '越权标签', ids: [aTxn] });
  check('B 不能给 A 的流水打标签', aTxnLinks() === txnLinksBefore, `${txnLinksBefore} → ${aTxnLinks()}`);

  // 3) 分账组：B 带着 A 的 group_id 新建带分账的流水，不能覆盖 A 的分账
  await admin.post('/transactions', { type: 'expense', amount: '20.00', account_id: aAcc, txn_date: today0, note: '分账夹具', split_name: ['甲'], split_amount: ['20.00'] });
  const aGroup = one(db, 'SELECT group_id AS g FROM transactions WHERE ledger_id = ? AND note = ? ORDER BY id DESC LIMIT 1', ledgerId, '分账夹具').g;
  const aSplits = () => count('SELECT COUNT(*) AS c FROM splits WHERE group_id = ? AND ledger_id = ?', aGroup, ledgerId);
  const splitsBefore = aSplits();
  await bob.post('/transactions', { type: 'expense', amount: '5.00', account_id: bAcc, txn_date: today0, note: '越权分账', group_id: aGroup, split_name: ['乙'], split_amount: ['5.00'] });
  const bGroup = (one(db, 'SELECT group_id AS g FROM transactions WHERE ledger_id = ? AND note = ? ORDER BY id DESC LIMIT 1', bobLedger, '越权分账') || {}).g;
  check('B 不能用 A 的分账组覆盖 A 的分账', splitsBefore > 0 && aSplits() === splitsBefore && bGroup !== aGroup, `A 分账 ${splitsBefore} → ${aSplits()}，B 的组 ${bGroup}`);

  // 4) 只带组号不带分账也不行：删自己的流水时会按 group_id 连带删掉同组的分账
  await bob.post('/transactions', { type: 'expense', amount: '1.00', account_id: bAcc, txn_date: today0, note: '越权组号', group_id: aGroup });
  const bTxn2 = Number(one(db, 'SELECT id FROM transactions WHERE ledger_id = ? AND note = ? ORDER BY id DESC LIMIT 1', bobLedger, '越权组号').id);
  await bob.post(`/transactions/${bTxn2}/delete`, {});
  check('B 用 A 的组号建流水再删除，不会删掉 A 的分账', aSplits() === splitsBefore, `A 分账 ${splitsBefore} → ${aSplits()}`);

  /* ------------------------------ 账单截图访问 ------------------------------ */
  // （在 B 加入账本之前做：B 加入后就是成员，读取会被放行）
  const scan = await admin.postJson('/api/ai/scan', { images: [{ dataUrl: TINY_PNG, name: 'a.png' }], text: '' });
  const shot = scan.json && scan.json.images && scan.json.images[0];
  const rel = shot ? one(db, 'SELECT rel_path AS p FROM attachments WHERE id = ?', shot.id).p : null;
  check('A 上传账单截图', !!rel, JSON.stringify(scan.json && scan.json.images));
  const anon = makeClient();
  check('未登录读取账单截图返回 401', (await anon.get(`/uploads/${rel}`)).status === 401);
  check('非本账本成员读取返回 403', (await bob.get(`/uploads/${rel}`)).status === 403);
  check('伪造签名返回 401', (await anon.get(`/uploads/${rel}?s=bad&e=${Math.floor(Date.now() / 1000) + 60}`)).status === 401);
  check('本账本成员读取返回 200', (await admin.get(`/uploads/${rel}`)).status === 200);
  const trav = await admin.get('/uploads/..%2f..%2fhomeledger.db');
  check('目录穿越被拒', trav.status === 403 || trav.status === 404, `HTTP ${trav.status}`);

  /* ------------------------------ 邀请 ------------------------------ */
  await admin.post('/members/invite', { role: 'member', days: '7' });
  const code = one(db, 'SELECT code AS c FROM ledger_invites WHERE ledger_id = ? ORDER BY id DESC LIMIT 1', ledgerId).c;
  const joinPage = await bob.get(`/join/${code}`);
  check('打开邀请链接只显示确认页', joinPage.status === 200 && joinPage.text.includes('确认加入'), `HTTP ${joinPage.status}`);
  check('只打开链接不会加入', count('SELECT COUNT(*) AS c FROM ledger_members WHERE ledger_id = ? AND user_id = ?', ledgerId, bobId) === 0);
  await bob.post(`/join/${code}`, {});
  check('确认后才加入账本', one(db, 'SELECT role AS r FROM ledger_members WHERE ledger_id = ? AND user_id = ?', ledgerId, bobId).r === 'member');

  await admin.post('/members/invite', { role: 'viewer', days: '7' });
  const code2 = one(db, 'SELECT code AS c FROM ledger_invites WHERE ledger_id = ? ORDER BY id DESC LIMIT 1', ledgerId).c;
  const ownPage = await admin.get(`/join/${code2}`);
  check('已是成员时提示不会改角色', ownPage.text.includes('不会改变你现有的角色'));
  await admin.post(`/join/${code2}`, {});
  check('拥有者点自己的邀请链接不会被降级', one(db, 'SELECT role AS r FROM ledger_members WHERE ledger_id = ? AND user_id = ?', ledgerId, adminId).r === 'owner');

  const mp = await bob.get('/members');
  check('普通成员看不到邀请码', !mp.text.includes(code2.slice(0, 12)), '邀请记录应只对管理员可见');
  const ap = await admin.get('/members');
  check('管理员能看到邀请记录', ap.text.includes(code2.slice(0, 12)));

  /* ------------------------------ 存储型 XSS ------------------------------ */
  const payload = '"><script>alert(1)</script>';
  await admin.post('/categories', { name: 'XSS颜色', kind: 'expense', color: payload, icon: '</script><script>alert(2)</script>' });
  const badCat = one(db, "SELECT id, color AS c, icon AS i FROM categories WHERE name = 'XSS颜色'");
  check('分类颜色与图标被白名单收敛', badCat.c === '#8c8c8c' && badCat.i === '🏷️', `${badCat.c} / ${badCat.i}`);
  const today = localDate();
  const accId = Number(one(db, 'SELECT id FROM accounts WHERE ledger_id = ? ORDER BY id LIMIT 1', ledgerId).id);
  await admin.req('POST', '/transactions', {
    form: { _csrf: admin.csrf, _json: '1', type: 'expense', amount: '1.00', account_id: accId, category_id: Number(badCat.id), txn_date: today, note: 'XSS 载体' },
  });
  await admin.post('/accounts', { name: 'XSS账户', type: 'cash', icon: '</script><script>alert(3)</script>', initial_balance: '0' });
  await admin.post('/tags', { name: 'XSS标签', color: payload });
  await admin.post('/subscriptions', { name: 'XSS订阅', amount: '1', cycle: 'monthly', vendor_url: 'javascript:alert(4)' });
  for (const [label, path] of [['首页', '/'], ['报表页', '/reports?preset=month'], ['AI 记账页', '/ai'], ['标签页', '/tags'], ['订阅页', '/subscriptions']]) {
    const html = (await admin.get(path)).text;
    check(`${label}不含注入的脚本`, !/<script>alert\(\d\)<\/script>/.test(html) && !html.includes('javascript:alert'));
  }
  const charts = require('../src/lib/charts');
  check('图表颜色输出已转义（纵深防御）',
    !charts.donutChart([{ name: 'x', value: 1, color: payload }]).includes('<script>')
    && !charts.donutLegend([{ name: 'x', value: 1, color: '"><img src=x onerror=alert(1)>' }]).includes('<img'));
  const g1 = (charts.lineChart({ labels: ['a', 'b'], series: [{ name: 's', color: '#f00', data: [1, 2] }] }).match(/linearGradient id="([^"]+)"/) || [])[1];
  const g2 = (charts.lineChart({ labels: ['a', 'b'], series: [{ name: 's', color: '#0f0', data: [3, 4] }] }).match(/linearGradient id="([^"]+)"/) || [])[1];
  check('同页两张折线图的渐变 id 不重复', !!g1 && !!g2 && g1 !== g2, `${g1} / ${g2}`);

  /* ------------------------------ 开放 API 令牌 ------------------------------ */
  await bob.post('/ledgers/switch', { ledger_id: ledgerId, back: '/' });
  // 令牌明文只在创建后的这一次响应里出现
  const tokenOf = (html) => (html.match(/data-token="(hl_[A-Za-z0-9_-]+)"/) || [])[1];
  const bobToken = tokenOf((await bob.post('/settings/api-tokens', { name: 'bob-token' })).text);
  const api = makeClient();
  const auth = (t) => ({ headers: { authorization: `Bearer ${t}` } });
  const ping = await api.get('/api/open/ping', auth(bobToken));
  check('成员签发的令牌可用', ping.status === 200 && ping.json && ping.json.ok === true, `HTTP ${ping.status}`);
  const write = await api.postJson('/api/open/transactions', { type: 'expense', amount: 1, account: '现金', note: '令牌写入' }, auth(bobToken));
  check('令牌可写入账本', write.status === 200 && write.json && write.json.ok === true, `HTTP ${write.status} ${write.text.slice(0, 120)}`);

  const memberRow = Number(one(db, 'SELECT id AS i FROM ledger_members WHERE ledger_id = ? AND user_id = ?', ledgerId, bobId).i);
  const demote = await admin.post(`/members/${memberRow}`, { role: 'viewer', nickname: '' });
  check('成员降为只读', one(db, 'SELECT role AS r FROM ledger_members WHERE id = ?', memberRow).r === 'viewer', demote.status);
  // 降权时令牌被直接吊销（比只拒绝写入更彻底），所以是 401
  const afterDemote = await api.get('/api/open/ping', auth(bobToken));
  check('降为只读后令牌立即失效（401）', afterDemote.status === 401, `HTTP ${afterDemote.status}`);
  check('只读成员网页写入被拒', (await bob.req('POST', '/transactions', { form: { _csrf: bob.csrf, _json: '1', type: 'expense', amount: '1.00', account_id: accId } })).status === 403);
  const vt = await bob.post('/settings/api-tokens', { name: 'viewer-token' });
  check('只读成员不能签发令牌', count("SELECT COUNT(*) AS c FROM api_tokens WHERE name = 'viewer-token'") === 0 && vt.text.includes('没有写入权限'));

  await admin.post(`/members/${memberRow}/remove`, {});
  const afterRemove = await api.get('/api/open/ping', auth(bobToken));
  check('移出账本后令牌失效（401）', afterRemove.status === 401, `HTTP ${afterRemove.status}`);

  await bob.post('/ledgers/switch', { ledger_id: bobLedger, back: '/' });
  const ownToken = tokenOf((await bob.post('/settings/api-tokens', { name: 'bob-own' })).text);
  check('自己账本的令牌可用', (await api.get('/api/open/ping', auth(ownToken))).status === 200);
  await admin.post(`/admin/users/${bobId}`, { action: 'disable' });
  check('用户被禁用后令牌返回 401', (await api.get('/api/open/ping', auth(ownToken))).status === 401);
  check('被禁用后网页会话也被清除', (await bob.get('/')).text.includes('name="password"'));

  /* ------------------------------ 按 id 操作的路由：非本账本用户一律无效 ------------------------------ */
  // A 在自己的账本里造一批资源，第三方用户 C（不是成员）逐个尝试操作
  await admin.post('/budgets', { name: '越权测试预算', scope: 'overall', period: 'monthly', amount: '1.00', trigger_type: 'expense', alert_pct: '80' });
  await admin.post('/recurring', { name: '越权测试规则', item_type: 'expense', item_amount: '1', item_account_id: accId, frequency: 'monthly', next_run_at: today });
  await admin.post('/goals', { name: '越权测试目标', target_amount: '100' });
  await admin.post('/subscriptions', { name: '越权测试订阅', amount: '1', cycle: 'monthly', account_id: accId, next_charge_at: today });
  const txA = await admin.req('POST', '/transactions', {
    form: { _csrf: admin.csrf, _json: '1', type: 'expense', amount: '2.00', account_id: accId, txn_date: today, note: '越权测试支出' },
  });
  await admin.post('/admin/run-scheduler', {});
  const idOf = (sql, ...p) => Number(one(db, sql, ...p).i);
  const budgetId = idOf("SELECT id AS i FROM budgets WHERE name = '越权测试预算'");
  const ruleId = idOf("SELECT id AS i FROM recurring_rules WHERE name = '越权测试规则'");
  const goalId = idOf("SELECT id AS i FROM goals WHERE name = '越权测试目标'");
  const subId = idOf("SELECT id AS i FROM subscriptions WHERE name = '越权测试订阅'");
  const notifId = idOf('SELECT id AS i FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 1', adminId);
  check('A 的资源准备就绪', !!budgetId && !!ruleId && !!goalId && !!subId && !!notifId && !!txA.json.id, `${budgetId}/${ruleId}/${goalId}/${subId}/${notifId}`);

  const carolName = 'carol_' + crypto.randomBytes(4).toString('hex');
  const carolPw = crypto.randomBytes(12).toString('base64url');
  const carol = makeClient();
  await carol.get('/register');
  const regC = await carol.post('/register', { username: carolName, display_name: '小张', password: carolPw, password2: carolPw });
  if (!check('注册非本账本用户 C', regC.status === 200, `HTTP ${regC.status}`)) {
    process.exit(summary('权限与安全'));
  }
  const tryPost = (p, form) => carol.req('POST', p, { form: { _csrf: carol.csrf, ...(form || {}) } });

  check('C 不能查看 A 的账户', (await carol.get(`/accounts/${accId}`)).status === 404);
  check('C 不能打开 A 的交易编辑页', (await carol.get(`/transactions/${txA.json.id}/edit`)).status === 404);
  await tryPost(`/budgets/${budgetId}/toggle`);
  check('C 不能停用 A 的预算', Number(one(db, 'SELECT is_active AS a FROM budgets WHERE id = ?', budgetId).a) === 1);
  await tryPost(`/recurring/${ruleId}/run`);
  check('C 不能执行 A 的周期账单', count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'recurring' AND note LIKE '%越权测试规则%'") === 0);
  await tryPost(`/goals/${goalId}/deposit`, { amount: '1' });
  check('C 不能给 A 的目标存入', Number(one(db, 'SELECT saved_cents AS s FROM goals WHERE id = ?', goalId).s) === 0);
  await tryPost(`/subscriptions/${subId}/charge`);
  check('C 不能给 A 的订阅扣费', count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'subscription' AND merchant = '越权测试订阅'") === 0);
  const delShot = await tryPost(`/attachments/${shot.id}/delete`, { _json: '1' });
  check('C 不能删除 A 的截图', delShot.json && delShot.json.ok === false && count('SELECT COUNT(*) AS c FROM attachments WHERE id = ?', shot.id) === 1);
  await tryPost(`/notifications/${notifId}/read`);
  check('C 不能标记 A 的通知为已读', Number(one(db, 'SELECT is_read AS r FROM notifications WHERE id = ?', notifId).r) === 0);

  /* ------------------------------ 重定向 / CSRF / 响应头 ------------------------------ */
  const tx = await admin.req('POST', '/transactions', {
    form: { _csrf: admin.csrf, _json: '1', type: 'expense', amount: '2.00', account_id: accId, txn_date: today, note: '重定向测试' },
  });
  const od = await admin.req('POST', `/transactions/${tx.json.id}/delete`, { form: { _csrf: admin.csrf, back: 'https://evil.example/x' }, noFollow: true });
  check('表单 back 不能跳到外站', od.status === 302 && od.location === '/transactions', od.location);
  const od2 = await admin.req('GET', '/theme/dark', { headers: { referer: 'https://evil.example/x' }, noFollow: true });
  check('主题切换不跟随站外 Referer', od2.status === 302 && od2.location === '/', od2.location);
  await anon.get('/login');
  const od3 = await anon.req('POST', '/login', { form: { _csrf: anon.csrf, username: ADMIN_USER, password: ADMIN_PW, next: '//evil.example' }, noFollow: true });
  check('登录后 next=//外站 回到首页', od3.status === 302 && od3.location === '/', od3.location);
  const noCsrf = await admin.req('POST', '/transactions/bulk', { form: { action: 'delete', ids: [] } });
  check('缺少 CSRF 令牌被拒', noCsrf.status === 403, `HTTP ${noCsrf.status}`);
  const head = await anon.get('/login');
  check('X-Content-Type-Options: nosniff', head.headers['x-content-type-options'] === 'nosniff');
  check('Referrer-Policy: same-origin', head.headers['referrer-policy'] === 'same-origin');
  check('不暴露 X-Powered-By', !head.headers['x-powered-by']);

  /* ------------------------------ 登录限流 ------------------------------ */
  // 用全新的会话：上一个用例刚登录成功，旧会话的 CSRF 令牌已经失效
  const rl = makeClient();
  await rl.get('/login');
  const victim = 'ratelimit_' + crypto.randomBytes(4).toString('hex');
  const wrong = crypto.randomBytes(8).toString('hex');
  for (let i = 0; i < 10; i++) {
    await rl.req('POST', '/login', { form: { _csrf: rl.csrf, username: victim, password: wrong }, headers: { 'x-forwarded-for': `203.0.113.${i}` } });
  }
  const locked = await rl.req('POST', '/login', { form: { _csrf: rl.csrf, username: victim, password: wrong }, headers: { 'x-forwarded-for': '203.0.113.250' }, noFollow: true });
  check('伪造 X-Forwarded-For 不能绕过登录限流', locked.status === 429, `HTTP ${locked.status}`);

  db.close();
  process.exit(summary('权限与安全'));
})().catch((e) => { console.error('脚本异常：', e); process.exit(1); });
