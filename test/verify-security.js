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
 *   · 自助注册邀请码闸门（环境变量 REGISTER_INVITE_CODE）：未启用时表单不出现邀请码、带错也照常注册；
 *     启用时不带 / 带错 → 400 且库里没有新用户、带对 → 成功（启用这一档要带 REGISTER_INVITE_CODE 复跑才覆盖得到）
 */
const crypto = require('node:crypto');
const http = require('node:http');
const {
  BASE, requireAdminPassword, check, summary, makeClient, openDb, one, forceSetting, localDate,
} = require('./lib/harness');

const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = requireAdminPassword();
// 自助注册邀请码闸门由环境变量 REGISTER_INVITE_CODE 控制（见 src/routes/auth.js）。
// run-all.js 的 NEUTRAL_ENV 不注入它，所以默认跑的是「未启用」这一档；单独复跑时带上这个变量
// （服务实例与套件进程都继承宿主环境变量）才会覆盖到「设了邀请码」那几条断言。
const INVITE_CODE = String(process.env.REGISTER_INVITE_CODE || '');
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
  const reg = await bob.post('/register', { username: bobName, display_name: '小李', password: bobPw, password2: bobPw, invite_code: INVITE_CODE });
  if (!check('自助注册第二个用户', reg.status === 200 && reg.text.includes('总览'), `HTTP ${reg.status}`)) {
    process.exit(summary('权限与安全'));
  }
  const bobId = Number(one(db, 'SELECT id FROM users WHERE username = ?', bobName).id);
  const bobLedger = Number(one(db, 'SELECT ledger_id AS l FROM ledger_members WHERE user_id = ? ORDER BY id LIMIT 1', bobId).l);

  /* ------------------------------ 自助注册邀请码闸门 ------------------------------ */
  // 闸门来自环境变量 REGISTER_INVITE_CODE（不是设置项）：未设 / 空串 = 不启用，设了值 = 注册必须带对邀请码。
  // 上面「自助注册第二个用户」那条就是「未启用时注册照旧成功」的守卫；这里补表单与闸门本身的行为。
  // 放在最前面：猜邀请码也要计 anonFlood（30 次/分钟/IP，与登录共用同一个计数键），别把额度留给后面的用例。
  const gatePage = await makeClient().get('/register');
  check(`注册页邀请码输入框${INVITE_CODE ? '出现（闸门启用）' : '不出现（闸门未启用）'}`,
    gatePage.status === 200 && /name="invite_code"/.test(gatePage.text) === !!INVITE_CODE, `HTTP ${gatePage.status}`);

  if (INVITE_CODE) {
    const gatePw = crypto.randomBytes(12).toString('base64url');
    const userExists = (name) => !!one(db, 'SELECT id AS i FROM users WHERE username = ?', name);
    // invite 传 null = 表单里完全不带这个字段（区别于带空串）
    const attempt = async (name, invite) => {
      const c = makeClient();
      await c.get('/register');
      const form = { username: name, display_name: '闸门', password: gatePw, password2: gatePw };
      if (invite !== null) form.invite_code = invite;
      const r = await c.post('/register', form);
      return { status: r.status, text: r.text, exists: userExists(name) };
    };
    const noCode = await attempt('gate_nocode_' + crypto.randomBytes(4).toString('hex'), null);
    const wrong = await attempt('gate_wrong_' + crypto.randomBytes(4).toString('hex'), INVITE_CODE + 'x');
    const right = await attempt('gate_ok_' + crypto.randomBytes(4).toString('hex'), INVITE_CODE);
    check('启用闸门后不带邀请码：400、提示邀请码不对、库里没有该用户',
      noCode.status === 400 && noCode.text.includes('邀请码不对') && !noCode.exists, `HTTP ${noCode.status} / 落库=${noCode.exists}`);
    check('启用闸门后带错邀请码：400、提示邀请码不对、库里没有该用户',
      wrong.status === 400 && wrong.text.includes('邀请码不对') && !wrong.exists, `HTTP ${wrong.status} / 落库=${wrong.exists}`);
    check('启用闸门后带对邀请码：注册成功并落库',
      right.status === 200 && right.text.includes('总览') && right.exists, `HTTP ${right.status} / 落库=${right.exists}`);
    // 邀请码不回显、不进日志：两个 400 页面里都不能出现配置值或提交值
    check('错误响应不回显邀请码',
      !noCode.text.includes(INVITE_CODE) && !wrong.text.includes(INVITE_CODE) && !wrong.text.includes(INVITE_CODE + 'x'), '');
  } else {
    // 未启用：带一个错的邀请码也照常注册（闸门不启用时这个字段必须被完全忽略，行为与从前一致）
    const freeName = 'gate_off_' + crypto.randomBytes(4).toString('hex');
    const freePw = crypto.randomBytes(12).toString('base64url');
    const c = makeClient();
    await c.get('/register');
    const r = await c.post('/register', { username: freeName, display_name: '无闸门', password: freePw, password2: freePw, invite_code: 'ignored-wrong-code' });
    check('未启用闸门时带错邀请码也照常注册（该字段被完全忽略）',
      r.status === 200 && !!one(db, 'SELECT id AS i FROM users WHERE username = ?', freeName), `HTTP ${r.status}`);
  }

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

  // 账本信息改动要留痕（原来只有创建与删除有审计，改名 / 归档都没有）
  const ledgerAuditOf = (action) => one(db, 'SELECT detail AS d FROM audit_logs WHERE action = ? AND entity_id = ? ORDER BY id DESC LIMIT 1', action, bobLedger);
  const updAudit = ledgerAuditOf('ledger.update');
  check('改账本信息写审计（ledger.update，点名名称变化）',
    !!updAudit && String(updAudit.d).includes('名称') && String(updAudit.d).includes('B的账本'), JSON.stringify(updAudit));
  await bob.post(`/ledgers/${bobLedger}/archive`, {});
  const arcAudit = ledgerAuditOf('ledger.archive');
  check('归档账本写审计（ledger.archive）', !!arcAudit && String(arcAudit.d) === '归档', JSON.stringify(arcAudit));
  await bob.post(`/ledgers/${bobLedger}/archive`, {}); // 恢复原状，后面的用例还要用这个账本
  const backAudit = ledgerAuditOf('ledger.archive');
  check('恢复账本也写审计', !!backAudit && String(backAudit.d) === '恢复', JSON.stringify(backAudit));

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
  const scan = await admin.postJson('/api/ai/chat', { images: [{ dataUrl: TINY_PNG, name: 'a.png' }], text: '' });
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

  // 路径穿越：判「是不是头像」必须在归一化之后做。「avatars/../<rel>」以 avatars/ 开头
  //（被当成头像 → 跳过账本成员校验），而 path.resolve 之后落在 uploads/<rel>（仍在根目录内）→
  // 任何登录用户都能读到别的账本的账单截图。fetch 客户端会归一化 ..，必须用原始 HTTP 请求才发得出去。
  if (rel) {
    const rawGet = (rawPath, cookie) => new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: Number(new URL(BASE).port), path: rawPath, method: 'GET', headers: { cookie } },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, bytes: Buffer.concat(chunks).length }));
        }
      );
      req.on('error', reject);
      req.end();
    });
    const viaAvatar = await rawGet(`/uploads/avatars/../${rel}`, bob.cookie);
    check('路径穿越（avatars/../）不能绕过账本成员校验读别的账本截图',
      viaAvatar.status === 403, `HTTP ${viaAvatar.status}，响应 ${viaAvatar.bytes} 字节（200 = 被绕过）`);
    const viaDot = await rawGet(`/uploads/./${rel}`, bob.cookie);
    check('「/uploads/./<rel>」与「/uploads/<rel>」同一口径（都按成员校验）',
      viaDot.status === 403, `HTTP ${viaDot.status}`);
  }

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
  check('普通成员看不到邀请码', mp.status === 200 && !mp.text.includes(code2.slice(0, 12)), `HTTP ${mp.status}；邀请记录应只对管理员可见`);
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
    // 页面必须先 200：页面 500 时错误页里当然没有注入的脚本，只看「不含」会真空通过
    const page = await admin.get(path);
    check(`${label}不含注入的脚本`, page.status === 200 && !/<script>alert\(\d\)<\/script>/.test(page.text) && !page.text.includes('javascript:alert'),
      `HTTP ${page.status}`);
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

  // 外币记账必须带汇率：内核缺省按 1 折算，不拦就会把「10 美元」静默记成「10 元」
  const fxNoRate = await api.postJson('/api/open/transactions', { type: 'expense', amount: 10, account: '现金', currency: 'USD', note: '外币无汇率' }, auth(bobToken));
  check('外币不传汇率被拒（不再按 1:1 静默记成本位币）',
    fxNoRate.status === 400 && /rate/.test((fxNoRate.json && fxNoRate.json.error) || ''), `HTTP ${fxNoRate.status} ${fxNoRate.text.slice(0, 120)}`);
  const fxRate = await api.postJson('/api/open/transactions', { type: 'expense', amount: 10, account: '现金', currency: 'USD', rate: 7.15, note: '外币带汇率' }, auth(bobToken));
  const fxRow = fxRate.json && fxRate.json.id
    ? one(db, 'SELECT amount_cents, rate, amount_base_cents, currency FROM transactions WHERE id = ?', fxRate.json.id)
    : null;
  check('外币传汇率按汇率折算',
    !!fxRow && Number(fxRow.amount_cents) === 1000 && Number(fxRow.amount_base_cents) === 7150
    && Number(fxRow.rate) === 7.15 && fxRow.currency === 'USD', JSON.stringify(fxRow));
  // 本位币不是 CNY 的站点：不传币种就是本位币，不能被外币门禁拦下
  // （此时已有流水，设置页会拒绝改本位币，所以直接写库构造这个状态）
  forceSetting('site.currency', 'USD');
  const usdBase = await api.postJson('/api/open/transactions', { type: 'expense', amount: 10, account: '现金', note: '本位币站点不传币种' }, auth(bobToken));
  forceSetting('site.currency', 'CNY');
  const usdRow = usdBase.json && usdBase.json.id
    ? one(db, 'SELECT currency, rate, amount_base_cents FROM transactions WHERE id = ?', usdBase.json.id)
    : null;
  check('站点本位币为 USD 时不传币种按本位币入账（不被外币门禁拦下）',
    usdBase.status === 200 && !!usdRow && usdRow.currency === 'USD' && Number(usdRow.rate) === 1 && Number(usdRow.amount_base_cents) === 1000,
    `HTTP ${usdBase.status} ${JSON.stringify(usdRow)}`);
  // 显式传 rate=1 与不传同属「没给汇率」：外币按 1:1 折算，等于把「10 美元」静默记成「10 元」
  const fxRateOne = await api.postJson('/api/open/transactions', { type: 'expense', amount: 10, account: '现金', currency: 'USD', rate: 1, note: '外币汇率1' }, auth(bobToken));
  check('外币传 rate=1 也被拒（400）', fxRateOne.status === 400, `HTTP ${fxRateOne.status} ${fxRateOne.text.slice(0, 120)}`);

  const memberRow = Number(one(db, 'SELECT id AS i FROM ledger_members WHERE ledger_id = ? AND user_id = ?', ledgerId, bobId).i);
  const demote = await admin.post(`/members/${memberRow}`, { role: 'viewer', nickname: '' });
  check('成员降为只读', one(db, 'SELECT role AS r FROM ledger_members WHERE id = ?', memberRow).r === 'viewer', demote.status);
  // 权限变更要留痕（原来只有邀请与移除有审计）：降权会顺带吊销令牌，审计里要写清
  const memberAudit = one(db, "SELECT detail AS d FROM audit_logs WHERE action = 'member.update' ORDER BY id DESC LIMIT 1");
  check('改成员角色写审计（member.update，含降权吊销令牌）',
    !!memberAudit && String(memberAudit.d).includes('viewer') && String(memberAudit.d).includes('吊销'), JSON.stringify(memberAudit));
  // 降权时令牌被直接吊销（比只拒绝写入更彻底），所以是 401
  const afterDemote = await api.get('/api/open/ping', auth(bobToken));
  check('降为只读后令牌立即失效（401）', afterDemote.status === 401, `HTTP ${afterDemote.status}`);
  check('只读成员网页写入被拒', (await bob.req('POST', '/transactions', { form: { _csrf: bob.csrf, _json: '1', type: 'expense', amount: '1.00', account_id: accId } })).status === 403);
  const vt = await bob.post('/settings/api-tokens', { name: 'viewer-token' });
  check('只读成员不能签发令牌', count("SELECT COUNT(*) AS c FROM api_tokens WHERE name = 'viewer-token'") === 0 && vt.text.includes('没有写入权限'));
  // 只读成员不该看到点了必跳 403 的入口（行内的 /…/edit 链接由 body.readonly 的 CSS 收掉，见静态自检）
  const viewerHome = await bob.get('/');
  const viewerCal = await bob.get('/calendar');
  const viewerAcc = await bob.get(`/accounts/${accId}`);
  check('只读成员看不到「记一笔 / 补记 / 账单导入 / 导出备份」入口',
    viewerHome.status === 200 && viewerCal.status === 200 && viewerAcc.status === 200
    && !viewerHome.text.includes('href="/transactions/new"')
    && !viewerHome.text.includes('href="/import"') && !viewerHome.text.includes('href="/export"')
    && !viewerCal.text.includes('/transactions/new') && !viewerAcc.text.includes('/transactions/new'),
    `HTTP ${viewerHome.status}/${viewerCal.status}/${viewerAcc.status}`);
  // 只读成员照样要能筛选：GET 表单是读操作，不该被「藏写入口」的 CSS 一起藏掉
  const viewerTxn = await bob.get('/transactions');
  check('只读成员能筛选账单明细（GET 筛选表单不该被当成写入口藏掉）',
    viewerTxn.status === 200 && viewerTxn.text.includes('method="get" action="/transactions"'), `HTTP ${viewerTxn.status}`);
  const viewerTrash = await bob.get('/transactions/trash');
  check('只读成员在回收站看不到批量恢复 / 彻底删除 / 清空按钮',
    viewerTrash.status === 200 && !viewerTrash.text.includes('id="trash-restore"')
    && !viewerTrash.text.includes('id="trash-empty-btn"'), `HTTP ${viewerTrash.status}`);
  check('只读成员在回收站看不到那一整行（原来只藏控件，会留下一条空行）',
    !viewerTrash.text.includes('id="trash-all"'), '');

  // 新建 / 编辑面板整张卡片只有写操作：只读成员原来会看到「有标题没内容」的空卡片（CSS 只藏了 form）。
  // 现在这些卡片带 write-only 类，body.readonly 下面整张收掉；列表卡里也有写表单但没有这个类，照常显示。
  for (const p of ['/goals', '/recurring', '/categories', '/tags', '/budgets', '/debts', '/subscriptions']) {
    const r = await bob.get(p);
    check(`只读成员：${p} 的新建面板整张收掉（write-only）`,
      r.status === 200 && r.text.includes('write-only') && !r.text.includes('class="card sticky-side"'),
      `HTTP ${r.status}`);
  }
  const viewerMembers = await bob.get('/members');
  check('只读成员在成员页看到「只有管理员能看到邀请记录」，而不是假空态「暂无邀请」',
    viewerMembers.status === 200 && viewerMembers.text.includes('只有管理员能看到邀请记录')
    && !viewerMembers.text.includes('暂无邀请'), `HTTP ${viewerMembers.status}`);
  const viewerAi = await bob.get('/ai');
  check('只读成员在 AI 页不渲染空的挂载点',
    viewerAi.status === 200 && !viewerAi.text.includes('id="aiPanelMount"')
    && viewerAi.text.includes('不能用 AI 记账'),
    `HTTP ${viewerAi.status} mount=${viewerAi.text.includes('id="aiPanelMount"')} notice=${viewerAi.text.includes('不能用 AI 记账')}`);
  const adminGoals = await admin.get('/goals');
  check('可写成员的新建面板照常显示（write-only 只在只读时生效）',
    adminGoals.status === 200 && adminGoals.text.includes('新建储蓄目标'), `HTTP ${adminGoals.status}`);

  /* ------------------------------ 通知「全部已读」只动本人 ------------------------------ */
  // read-all 原来零用例：WHERE user_id 写漏就是跨用户标记已读。
  // 必须放在移出账本之前：移出时系统会删掉他在那个账本的历史通知（隐私），之后他就再没有未读了
  {
    const unread = (uid) => count('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND is_read = 0', uid);
    const bobBefore = unread(bobId);
    check('（前置）bob 有未读通知', bobBefore > 0, `未读 ${bobBefore}`);
    await admin.post('/notifications/read-all', {});
    check('全部已读：管理员自己的未读归零', unread(adminId) === 0, `未读 ${unread(adminId)}`);
    check('全部已读：别人的未读一条没少', unread(bobId) === bobBefore, `${bobBefore} → ${unread(bobId)}`);
  }

  await admin.post(`/members/${memberRow}/remove`, {});
  const afterRemove = await api.get('/api/open/ping', auth(bobToken));
  check('移出账本后令牌失效（401）', afterRemove.status === 401, `HTTP ${afterRemove.status}`);
  // 移出后不该再看到这个账本的历史通知（正文带金额 / 账户名 / 预算名）
  check('移出账本后他在这个账本的通知被清掉',
    count('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND ledger_id = ?', bobId, ledgerId) === 0,
    `剩 ${count('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND ledger_id = ?', bobId, ledgerId)} 条`);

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
  const regC = await carol.post('/register', { username: carolName, display_name: '小张', password: carolPw, password2: carolPw, invite_code: INVITE_CODE });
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
  // 主题切换是写状态的动作：必须走 POST + CSRF，GET 已下线
  const od2 = await admin.req('POST', '/theme/dark', { form: { _csrf: admin.csrf }, headers: { referer: 'https://evil.example/x' }, noFollow: true });
  check('主题切换不跟随站外 Referer', od2.status === 302 && od2.location === '/', od2.location);
  const themeGet = await admin.req('GET', '/theme/dark', { noFollow: true });
  check('主题切换不再接受 GET（防跨站图片触发）', themeGet.status === 404, `HTTP ${themeGet.status}`);
  await anon.get('/login');
  const od3 = await anon.req('POST', '/login', { form: { _csrf: anon.csrf, username: ADMIN_USER, password: ADMIN_PW, next: '//evil.example' }, noFollow: true });
  check('登录后 next=//外站 回到首页', od3.status === 302 && od3.location === '/', od3.location);
  const noCsrf = await admin.req('POST', '/transactions/bulk', { form: { action: 'delete', ids: [] } });
  check('缺少 CSRF 令牌被拒', noCsrf.status === 403, `HTTP ${noCsrf.status}`);
  const head = await anon.get('/login');
  check('X-Content-Type-Options: nosniff', head.headers['x-content-type-options'] === 'nosniff');
  check('Referrer-Policy: same-origin', head.headers['referrer-policy'] === 'same-origin');
  check('不暴露 X-Powered-By', !head.headers['x-powered-by']);
  // CSP：script-src 必须是 nonce（不是 'unsafe-inline'），截图预览要的 data:/blob: 与内联 style 要放开
  const csp = head.headers['content-security-policy'] || '';
  check('CSP 用 nonce，不放开 script-src 的 unsafe-inline',
    /script-src [^;]*'nonce-[^']+'/.test(csp) && !/script-src [^;]*'unsafe-inline'/.test(csp)
    && /img-src [^;]*data:/.test(csp) && /img-src [^;]*blob:/.test(csp) && /style-src [^;]*'unsafe-inline'/.test(csp),
    csp.slice(0, 200));
  // 内联脚本漏带 nonce 就是白屏（脚本被 CSP 拦掉、页面看着在但没反应），所以按「一个都不许漏」来验
  const cspPage = await admin.get('/transactions/new');
  const inlineNoNonce = (cspPage.text.match(/<script(?![^>]*\bsrc\s*=)(?![^>]*\bnonce\s*=)[^>]*>/gi) || []).length;
  check('页面内联 <script> 全部带 nonce',
    cspPage.status === 200 && inlineNoNonce === 0 && /<script nonce="/.test(cspPage.text),
    `HTTP ${cspPage.status} / 未带 nonce ${inlineNoNonce} 个`);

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

  /* ------------------------------ 表单 back 不能注入或跳出站外 ------------------------------ */
  // back 原样进模板的 hidden input 与「取消」按钮 href：javascript: 伪协议点一下就执行，//外站 则变成开放跳转。
  // 断言按「属性值」查、不是整页子串：页面本来就会把当前地址（含查询串）回显在切账本表单的 hidden input 里
  // （同源路径，提交时还会再过 safeNext）；真正危险的是「属性值本身以 javascript: / data:text/html / // 开头」。
  // （data:image/svg+xml 这类图标是合法用法，不能一刀切。）
  const riskyAttrs = (html) => [...html.matchAll(/(?:href|value|action)="([^"]*)"/g)]
    .map((m) => m[1])
    .filter((v) => /^\s*javascript:/i.test(v) || /^\s*data:text\/html/i.test(v) || v.trim().startsWith('//'));
  const newXss = await admin.get('/transactions/new?back=javascript:alert(1)');
  check('记一笔页没有以 javascript: / data:text/html 开头的 href / value / action',
    newXss.status === 200 && riskyAttrs(newXss.text).length === 0,
    `HTTP ${newXss.status} ${riskyAttrs(newXss.text).join(' | ').slice(0, 120)}`);
  const newOpen = await admin.get('/transactions/new?back=//evil.example/x');
  check('记一笔页没有以 // 开头的站外 href / value / action',
    newOpen.status === 200 && riskyAttrs(newOpen.text).length === 0,
    `HTTP ${newOpen.status} ${riskyAttrs(newOpen.text).join(' | ').slice(0, 120)}`);
  const newOk = await admin.get('/transactions/new?back=/transactions?type=expense');
  check('合法的站内 back 仍出现在取消链接里', newOk.text.includes('href="/transactions?type=expense"'), newOk.text.includes('href="/transactions?type=expense"') ? '' : '取消链接里没有该地址');
  const postXss = await admin.post('/transactions', { type: 'expense', amount: '', account_id: accId, txn_date: today, back: 'javascript:alert(1)' });
  check('记账失败重渲染的页面同样不含 javascript: 伪协议 back', postXss.status === 400 && !postXss.text.includes('javascript:alert(1)'), `HTTP ${postXss.status}`);

  /* ------------------------------ 「待报销」只认支出 ------------------------------ */
  await admin.post('/transactions', { type: 'expense', amount: '11.11', account_id: accId, txn_date: today, note: 'W3支出待报销' });
  const w3Expense = Number(one(db, "SELECT id AS i FROM transactions WHERE note = 'W3支出待报销' ORDER BY id DESC LIMIT 1").i);
  await admin.post('/transactions/bulk', { action: 'reimbursable', ids: [w3Expense] });
  const w3Income = await admin.req('POST', '/transactions', {
    form: { _csrf: admin.csrf, _json: '1', type: 'income', amount: '88.88', account_id: accId, txn_date: today, note: 'W3收入待报销' },
  });
  await admin.post('/transactions/bulk', { action: 'reimbursable', ids: [w3Income.json.id] });
  const w3Card = ((await admin.get('/')).text.match(/<h2>待报销<\/h2>[\s\S]{0,300}/) || [''])[0];
  check('首页「待报销」合计不含被标记的收入', w3Card.includes('11.11') && !w3Card.includes('88.88'), w3Card.replace(/\s+/g, ' ').slice(0, 160));

  /* ------------------------------ 批量改分类要做类型匹配 ------------------------------ */
  const incomeCat = Number(one(db, "SELECT id AS i FROM categories WHERE kind = 'income' AND (ledger_id IS NULL OR ledger_id = ?) ORDER BY id LIMIT 1", ledgerId).i);
  const expenseCat = Number(one(db, "SELECT id AS i FROM categories WHERE kind = 'expense' AND (ledger_id IS NULL OR ledger_id = ?) ORDER BY id LIMIT 1", ledgerId).i);
  const w5 = await admin.req('POST', '/transactions', {
    form: { _csrf: admin.csrf, _json: '1', type: 'expense', amount: '7.77', account_id: accId, txn_date: today, note: 'W5类型不匹配' },
  });
  const catOf = (id) => Number((one(db, 'SELECT category_id AS c FROM transactions WHERE id = ?', id) || {}).c || 0);
  await admin.post('/transactions/bulk', { action: 'category', category_id: expenseCat, ids: [w5.json.id] });
  const w5Ok = catOf(w5.json.id) === expenseCat;
  const w5Bad = await admin.post('/transactions/bulk', { action: 'category', category_id: incomeCat, ids: [w5.json.id] });
  check('支出改成收入分类不生效、记录分类不变', w5Ok && catOf(w5.json.id) === expenseCat && w5Bad.text.includes('类型不匹配'),
    `同类生效=${w5Ok}，现分类=${catOf(w5.json.id)}，提示=${w5Bad.text.includes('类型不匹配')}`);

  /* ------------------------------ 列表金额按资金方向着色 ------------------------------ */
  // 「借入」钱是进账：旧写法按报表口径把它显示成红色 −500
  await admin.post('/transactions', { type: 'borrow', amount: '500.00', account_id: accId, txn_date: today, merchant: 'W7借入对方', note: 'W7借入夹具' });
  const w7Row = ((await admin.get('/transactions')).text.split('<div class="txn ').find((s) => s.includes('W7借入对方')) || '');
  check('列表里「借入」是收入样式且带 +', w7Row.includes('txn-amt amount income') && w7Row.includes('+500.00') && !w7Row.includes('-500.00'),
    w7Row.includes('txn-amt amount income') ? 'income / +500.00' : (w7Row.slice(0, 60) || '没找到该行'));

  /* ------------------------------ 仍被引用的账户 / 分类不能删 ------------------------------ */
  await admin.post('/accounts', { name: 'W8引用账户', type: 'cash', initial_balance: '0' });
  const w8Acc = Number(one(db, "SELECT id AS i FROM accounts WHERE ledger_id = ? AND name = 'W8引用账户' ORDER BY id DESC LIMIT 1", ledgerId).i);
  await admin.post('/subscriptions', { name: 'W8引用订阅', amount: '1.00', cycle: 'monthly', account_id: w8Acc, next_charge_at: today });
  const w8Subs = count('SELECT COUNT(*) AS c FROM subscriptions WHERE ledger_id = ? AND account_id = ?', ledgerId, w8Acc);
  const delAcc = await admin.post(`/accounts/${w8Acc}/delete`, {});
  check('仍被订阅引用的账户删不掉且账户仍在',
    w8Subs === 1 && delAcc.text.includes('该账户仍被订阅') && count('SELECT COUNT(*) AS c FROM accounts WHERE id = ?', w8Acc) === 1,
    `引用 ${w8Subs} 处，提示=${delAcc.text.includes('该账户仍被订阅')}，账户仍在=${count('SELECT COUNT(*) AS c FROM accounts WHERE id = ?', w8Acc) === 1}`);

  await admin.post('/categories', { name: 'W8预算分类', kind: 'expense' });
  const w8Cat = Number(one(db, "SELECT id AS i FROM categories WHERE ledger_id = ? AND name = 'W8预算分类' ORDER BY id DESC LIMIT 1", ledgerId).i);
  await admin.post('/budgets', { name: 'W8引用预算', scope: 'category', category_id: w8Cat, period: 'monthly', amount: '10.00', trigger_type: 'expense' });
  const w8Budgets = count('SELECT COUNT(*) AS c FROM budgets WHERE ledger_id = ? AND category_id = ?', ledgerId, w8Cat);
  const delCat = await admin.post(`/categories/${w8Cat}/delete`, {});
  const w8CatRow = one(db, 'SELECT is_archived AS a FROM categories WHERE id = ?', w8Cat);
  check('仍被预算引用的分类删不掉且分类仍在',
    w8Budgets === 1 && delCat.text.includes('该分类仍被预算引用') && !!w8CatRow && Number(w8CatRow.a) === 0,
    `引用 ${w8Budgets} 处，提示=${delCat.text.includes('该分类仍被预算引用')}，分类仍在=${!!w8CatRow}`);

  /* ------------------------------ 账户页近 30 天流水按余额变动算 ------------------------------ */
  const cashId = Number(one(db, "SELECT id AS i FROM accounts WHERE ledger_id = ? AND name = '现金'", ledgerId).i);
  const alipayId = Number(one(db, "SELECT id AS i FROM accounts WHERE ledger_id = ? AND name = '支付宝'", ledgerId).i);
  const inflowOf = (html) => {
    const at = html.indexOf(`href="/accounts/${alipayId}"`);
    const seg = at < 0 ? '' : html.slice(at, at + 1500);
    // 流出为 0 时不再写「−0.00 / 」，只剩「+流入」；两者都为 0 时整行是「近30天无流水」
    if (/近30天无流水/.test(seg)) return 0;
    const m = seg.match(/近30天\s*(?:−([\d,.]+)\s*\/\s*)?\+([\d,.]+)/);
    return m ? Number(m[2].replace(/,/g, '')) : -1;
  };
  const inflowBefore = inflowOf((await admin.get('/accounts')).text);
  await admin.post('/transactions', { type: 'transfer', amount: '66.00', account_id: cashId, to_account_id: alipayId, txn_date: today, note: 'W9转账夹具' });
  const inflowAfter = inflowOf((await admin.get('/accounts')).text);
  check('现金→支付宝转账后，支付宝近 30 天流入增加', inflowBefore >= 0 && inflowAfter - inflowBefore === 66,
    `${inflowBefore} → ${inflowAfter}`);

  /* ------------------------------ 畸形请求体与分页溢出 ------------------------------ */
  // 畸形 JSON 是客户端错误：回 400（以前落到全局错误处理变成 500，还把请求体原文写进日志）
  const badJson = await fetch(new URL('/api/ai/chat', BASE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', cookie: admin.cookie, 'x-csrf-token': admin.csrf },
    body: '{',
  });
  await badJson.text();
  check('畸形 JSON 请求体回 400 而不是 500', badJson.status === 400, `HTTP ${badJson.status}`);
  // 分页参数溢出：page=1e308 会让 OFFSET 变成非整数（SQLite datatype mismatch → 500）
  const bigPage = await admin.get('/transactions?page=1e308');
  check('分页参数溢出不会 500', bigPage.status === 200, `HTTP ${bigPage.status}`);

  /* ------------------------------ 改密码 / 审计 / 匿名会话 / 路径泄露 ------------------------------ */
  // 改密码后开放 API 令牌必须一并作废：令牌等于写账权限，密码泄露后「改密码」是最自然的止损动作
  const carolToken = tokenOf((await carol.post('/settings/api-tokens', { name: 'carol-pw-test' })).text);
  const beforePw = carolToken ? (await api.get('/api/open/ping', auth(carolToken))).status : 0;
  const carolNewPw = crypto.randomBytes(12).toString('base64url');
  const pwChange = await carol.post('/settings/password', { old_password: carolPw, new_password: carolNewPw, new_password2: carolNewPw });
  const afterPw = carolToken ? (await api.get('/api/open/ping', auth(carolToken))).status : 0;
  check('改密码后开放 API 令牌立即失效', beforePw === 200 && pwChange.status === 200 && afterPw === 401 && pwChange.text.includes('开放 API 令牌'),
    `改前 ${beforePw} / 改后 ${afterPw} / HTTP ${pwChange.status}`);

  // 导出全量 JSON、改安全相关的站点设置都要留痕（以前只有导出 CSV 记了审计）
  const auditCount = (action) => count('SELECT COUNT(*) AS c FROM audit_logs WHERE action = ? AND user_id = ?', action, adminId);
  const expJson = await admin.get('/export/json');
  let dumped = null;
  try { dumped = JSON.parse(expJson.text); } catch { /* 非 JSON */ }
  // 审计是在响应结束**之后**（路由的 finally）写的：客户端收完 body 时服务端可能还没落库，
  // NAS 上磁盘一忙就会抢跑 —— 这里有界地等一下再判定，别把时序当回归（构建 #107 假红过一次）
  let expAudit = 0;
  for (let i = 0; i < 20 && !expAudit; i++) {
    expAudit = auditCount('export.json');
    if (!expAudit) await new Promise((r) => setTimeout(r, 100));
  }
  check('导出 JSON 写审计',
    expJson.status === 200 && !!dumped && Array.isArray(dumped.transactions) && expAudit >= 1,
    `HTTP ${expJson.status} / body 是 JSON=${!!dumped} / transactions 是数组=${Array.isArray(dumped && dumped.transactions)} / 审计 ${expAudit} 条`);
  // 本位币那一段现在直接写库构造状态（已有流水时设置页会拒绝改币种），这里单独存一次站点设置来验审计
  // 站点名称是必填（清空会被拒），表单总会带上 —— 这里带原值，别让保存因为缺字段提前 return
  const curSiteName = (one(db, "SELECT value AS v FROM settings WHERE key = 'site.name'") || {}).v || '家账簿';
  await admin.post('/settings/site', { 'site.name': curSiteName, 'site.currency': 'CNY', 'site.allow_register': '1' });
  check('改站点设置写审计', auditCount('settings.site') >= 1, `审计 ${auditCount('settings.site')} 条`);

  // 非管理员看不到服务器绝对路径（自助注册开着时任何登录用户都能打开关于页）
  const dirName = String(process.env.DATA_DIR || '').split(/[\\/]/).pop();
  const aboutC = await carol.get('/about');
  const settingsC = await carol.get('/settings');
  check('非管理员在关于页 / 设置页看不到数据目录的绝对路径',
    !!dirName && aboutC.status === 200 && settingsC.status === 200 && !aboutC.text.includes(dirName) && !settingsC.text.includes(dirName),
    `HTTP ${aboutC.status}/${settingsC.status}`);
  check('管理员仍能看到数据目录', (await admin.get('/about')).text.includes(dirName));

  // 匿名请求不应往 sessions 表写行：登录 / 注册 / 初始化三个表单页的 CSRF 令牌是无状态的
  // （签名双提交 cookie，与会话无关），所以匿名刷这三个页面同样不落库
  const anon2 = makeClient();
  const sessCount = () => count('SELECT COUNT(*) AS c FROM sessions');
  const sessBefore = sessCount();
  for (let i = 0; i < 5; i++) await anon2.get('/about', { noFollow: true });
  check('匿名访问受保护页面不写 sessions 行', sessCount() === sessBefore, `${sessBefore} → ${sessCount()}`);
  const loginPage = await anon2.get('/login');
  check('登录页照常下发 CSRF 令牌',
    loginPage.status === 200 && !!anon2.cookie && /name="_csrf"\s+value="[0-9a-f]{40}"/.test(loginPage.text),
    `HTTP ${loginPage.status} / Cookie ${!!anon2.cookie}`);
  check('匿名打开登录页不写 sessions 行', sessCount() === sessBefore, `${sessBefore} → ${sessCount()}`);
  // 无状态令牌必须与 cookie 绑定：只换表单里的令牌（cookie 不动）应被拒，而不是"有令牌就放行"
  const forged = await anon2.req('POST', '/login', {
    form: { _csrf: 'a'.repeat(40), username: ADMIN_USER, password: ADMIN_PW }, noFollow: true,
  });
  check('伪造匿名 CSRF 令牌被拒（403）', forged.status === 403, `HTTP ${forged.status}`);
  /* ------------------------------ 规划类删除 / 开关：跨账本越权 ------------------------------ */
  // 这 6 条路由原先零用例。它们的 SQL 都带 ledger_id 条件：别的账本成员拿 admin 账本的 id 来调，
  // 一条都不该生效（条件被改坏的话就是跨账本误删）。
  {
    const accId = Number(one(db, 'SELECT id AS i FROM accounts WHERE ledger_id = ? ORDER BY id LIMIT 1', ledgerId).i);
    await admin.post('/budgets', { name: '越权预算', scope: 'overall', period: 'monthly', amount: '50', trigger_type: 'expense', alert_pct: '80' });
    await admin.post('/recurring', {
      name: '越权规则', item_type: 'expense', item_amount: '1', item_account_id: accId,
      frequency: 'monthly', next_run_at: localDate(), auto_post: '1',
    });
    await admin.post('/debts', { counterparty: '越权台账', amount: '5.00', direction: 'payable' });
    await admin.post('/goals', { name: '越权目标', target_amount: '100', saved_amount: '0' });
    const idOf = (sql) => Number(one(db, sql).i);
    const bId = idOf("SELECT id AS i FROM budgets WHERE name = '越权预算' ORDER BY id DESC LIMIT 1");
    const rId = idOf("SELECT id AS i FROM recurring_rules WHERE name = '越权规则' ORDER BY id DESC LIMIT 1");
    const dId = idOf("SELECT id AS i FROM debts WHERE counterparty = '越权台账' ORDER BY id DESC LIMIT 1");
    const gId = idOf("SELECT id AS i FROM goals WHERE name = '越权目标' ORDER BY id DESC LIMIT 1");
    check('（前置）四条规划记录都建得出来', [bId, rId, dId, gId].every((v) => v > 0), `${bId}/${rId}/${dId}/${gId}`);

    await bob.get('/'); // 确保 bob 的会话里有当前账本，否则请求会停在「没有账本」而不是走到 SQL 条件
    const cases = [
      ['预算删除', `/budgets/${bId}/delete`, 'budgets', bId],
      ['预算停用', `/budgets/${bId}/toggle`, 'budgets', bId],
      ['周期账单停用', `/recurring/${rId}/toggle`, 'recurring_rules', rId],
      ['周期账单删除', `/recurring/${rId}/delete`, 'recurring_rules', rId],
      ['台账删除', `/debts/${dId}/delete`, 'debts', dId],
      ['目标删除', `/goals/${gId}/delete`, 'goals', gId],
    ];
    for (const [label, path, table, id] of cases) {
      await bob.post(path, {});
      const alive = count(`SELECT COUNT(*) AS c FROM ${table} WHERE id = ?`, id) === 1;
      check(`${label}：别的账本成员操作不了`, alive, `${table}#${id} ${alive ? '还在' : '被删了'}`);
    }
    // 停用类的还要确认状态没被翻转（行在不代表没被改）
    check('预算没被别的账本成员停用', count('SELECT COUNT(*) AS c FROM budgets WHERE id = ? AND is_active = 1', bId) === 1);
    check('周期账单没被别的账本成员停用', count('SELECT COUNT(*) AS c FROM recurring_rules WHERE id = ? AND is_active = 1', rId) === 1);
  }

  // 页面上的「删除」不传 hard = 软删：账号被禁用并改名，但那一行不该再出现在用户管理里，
  // 也不该能被「启用」复活（原来能：列表不过滤、enable 只把 status 改回 active，等于把已删账号复活）
  {
    const vName = 'softdel_' + crypto.randomBytes(4).toString('hex');
    const vPw = crypto.randomBytes(12).toString('base64url');
    const victim = makeClient();
    await victim.get('/register');
    const reg = await victim.post('/register', {
      username: vName, display_name: '待软删', password: vPw, password2: vPw, invite_code: INVITE_CODE,
    });
    const vid = reg.status === 200 ? Number(one(db, 'SELECT id AS i FROM users WHERE username = ?', vName)?.i || 0) : 0;
    check('（前置）注册一个待软删的用户', vid > 0, `HTTP ${reg.status}`);
    if (vid) {
      await admin.post(`/admin/users/${vid}`, { action: 'delete' });
      const row = one(db, 'SELECT username, status FROM users WHERE id = ?', vid);
      const page = await admin.get('/settings');
      check('软删后那一行不再出现在用户管理列表里',
        !!row && String(row.username).includes('_deleted_') && !page.text.includes(`/admin/users/${vid}"`),
        row ? `${row.username} / ${row.status}` : '行没了');
      await admin.post(`/admin/users/${vid}`, { action: 'enable' });
      const after = one(db, 'SELECT status AS s FROM users WHERE id = ?', vid);
      check('软删的账号不能被「启用」复活', !!after && after.s === 'disabled', after ? after.s : '行没了');
    }
  }

  /* ---------- 会话绝对上限：90 天前创建的会话即使还在滑动续期也失效 ---------- */
  {
    const dataDir = process.env.DATA_DIR;
    if (dataDir) {
      const { DatabaseSync } = require('node:sqlite');
      const nodePath = require('node:path');
      const sid = `abs-cap-${Date.now()}`;
      // 直接造一条「创建时间在 100 天前、expires_at 还在未来」的会话：滑动续期不该让它继续有效
      const w = new DatabaseSync(nodePath.join(dataDir, 'homeledger.db'));
      try {
        w.prepare('INSERT INTO sessions (sid, user_id, expires_at, data) VALUES (?,?,?,?)').run(
          sid, adminId, Date.now() + 86400000,
          JSON.stringify({ cookie: { maxAge: 2592000000 }, userId: adminId, createdAt: Date.now() - 100 * 86400000, csrf: 'x' }),
        );
      } finally { w.close(); }
      // 不用全局 fetch：Windows 上它会在 process.exit 时触发 libuv 断言，把全绿判成红
      const r = await new Promise((resolve, reject) => {
        const req = http.request(`${BASE}/`, { method: 'GET', headers: { cookie: `hl.sid=${sid}` } }, (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '' }));
        });
        req.on('error', reject);
        req.end();
      });
      check('90 天前创建的会话即使未过期也失效（滑动续期不该让泄露的 cookie 永生）',
        r.status === 302 && String(r.location).includes('/login'),
        `HTTP ${r.status} ${r.location}`);
    }
  }

  db.close();
  process.exit(summary('权限与安全'));
})().catch((e) => { console.error('脚本异常：', e); process.exit(1); });
