'use strict';
/**
 * 回归（HTTP 端到端）：枚举白名单不许被原型键绕过
 *
 * 背景：TXN_TYPE_MAP / ACCOUNT_TYPE_MAP / CYCLE_MONTHS / TYPE_ALIASES / sortMap 都是普通对象，
 * `MAP[x] ? x : 兜底` 挡不住 constructor / toString / __proto__ 这类原型键 —— 它们在原型上、取到的是真值。
 * 后果分别是：流水落库成非法 type（txnEffects 的 default 按「支出」扣了余额，收支报表却不算它）、
 * 排序参数把 ORDER BY 拼成语法错（500）、订阅 next_charge_at 写成 NaN-NaN-NaN（永久卡死）、
 * 开放 API「未知 type 必须 400」被绕过。修法是白名单一律按「自己的键」判（Object.hasOwn）。
 *
 * 需先在 8099 起隔离实例（run-all.js 会自动做）：
 *   PORT=8099 HOST=127.0.0.1 DATA_DIR=<repo>/data-verify ADMIN_USER=admin ADMIN_PASSWORD=*** ALLOW_REGISTER=true node server.js
 */
const {
  requireAdminPassword, check, summary, makeClient, openDb, one, many, localDate,
} = require('./lib/harness');

const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = requireAdminPassword();
const TITLE = '枚举白名单与原型键';
const PROTO_KEYS = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__'];
// 与 src/db.js 的 TXN_TYPES / ACCOUNT_TYPES 保持一致（新增类型时这里要同步）
const TXN_TYPES = ['expense', 'income', 'transfer', 'lend', 'borrow', 'repay_receive', 'repay_pay',
  'reimburse', 'refund', 'fee', 'interest', 'invest_buy', 'invest_sell', 'adjust'];
const ACCOUNT_TYPES = ['cash', 'debit', 'credit', 'consumer_credit', 'virtual', 'money_market', 'ecny',
  'prepaid', 'investment', 'social_security', 'real_asset', 'receivable', 'payable', 'loan', 'other'];
const CYCLES = ['weekly', 'monthly', 'quarterly', 'half_yearly', 'yearly'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

(async () => {
  console.log(`\n=== ${TITLE}（HTTP 端到端）===\n`);
  const admin = makeClient();
  await admin.get('/login');
  const login = await admin.login(ADMIN_USER, ADMIN_PW);
  if (!check('管理员登录', login.status === 200 && login.text.includes('总览'), `HTTP ${login.status}`)) {
    process.exit(summary(TITLE));
  }

  const db = openDb();
  const acc = one(db, 'SELECT id, name FROM accounts ORDER BY id LIMIT 1');
  if (!check('默认账本里有账户', !!acc)) process.exit(summary(TITLE));

  /* ---------- ① 记一笔：未知 type 只能落成合法类型，绝不能落成原型键 ---------- */
  for (const key of PROTO_KEYS) {
    const note = `enum-guard 记 ${key}`;
    const r = await admin.post('/transactions', {
      _json: '1', type: key, amount: '1', account_id: String(acc.id), txn_date: localDate(), merchant: note, note,
    });
    const row = one(db, 'SELECT id, type FROM transactions WHERE note = ? ORDER BY id DESC LIMIT 1', note);
    // 判据收紧：原来 `!row ||` 让「库里没这行」也算通过 —— 那正是「静默丢弃」的情况：
    // 用户以为记上了，其实没有（对记账应用来说，这比落成非法类型更糟）。
    // 现在只认两种结果：明确拒绝（4xx 且没落库），或落库且值合法。
    check(`记一笔 type=${key}：明确拒绝或落成合法类型（不能静默丢弃）`,
      r.status !== 500 && (row ? TXN_TYPES.includes(row.type) : r.status >= 400),
      `HTTP ${r.status}，库里 type=${row ? row.type : '未落库'}`);
  }

  /* ---------- ② 编辑一笔：未知 type 不能把已有行的类型改掉 ---------- */
  const seedNote = 'enum-guard 编辑基线';
  await admin.post('/transactions', {
    _json: '1', type: 'income', amount: '2', account_id: String(acc.id), txn_date: localDate(), merchant: seedNote, note: seedNote,
  });
  const seed = one(db, 'SELECT id, type FROM transactions WHERE note = ? ORDER BY id DESC LIMIT 1', seedNote);
  if (check('造一条编辑基线（income）', !!seed && seed.type === 'income', seed ? `id=${seed.id} type=${seed.type}` : '没找到')) {
    for (const key of PROTO_KEYS) {
      const r = await admin.post(`/transactions/${seed.id}`, { _json: '1', type: key, amount: '2', account_id: String(acc.id), txn_date: localDate() });
      const after = one(db, 'SELECT type FROM transactions WHERE id = ?', seed.id);
      check(`编辑 type=${key}：原类型不变`, r.status !== 500 && after && after.type === 'income',
        `HTTP ${r.status}，改后 type=${after ? after.type : '?'}`);
    }
  }

  /* ---------- ③ 列表排序：未知 sort 不能把 SQL 打成 500 ---------- */
  for (const key of PROTO_KEYS) {
    const r = await admin.get(`/transactions?sort=${encodeURIComponent(key)}`);
    check(`列表 sort=${key}：不 500`, r.status === 200, `HTTP ${r.status}`);
  }

  /* ---------- ④ 建账户：未知类型不能落库 ---------- */
  for (const key of PROTO_KEYS) {
    const name = `enum-guard 账户 ${key}`;
    const r = await admin.post('/accounts', { name, type: key, initial_balance: '0', currency: 'CNY' });
    const row = one(db, 'SELECT id, type FROM accounts WHERE name = ? ORDER BY id DESC LIMIT 1', name);
    // 同 ①：要么明确拒绝（4xx 且没落库），要么落库且类型合法（账户类型有 cash 兜底，落成 cash 是有意的）
    check(`建账户 type=${key}：明确拒绝或落成合法类型（不能静默丢弃）`,
      r.status !== 500 && (row ? ACCOUNT_TYPES.includes(row.type) : r.status >= 400),
      `HTTP ${r.status}，库里 type=${row ? row.type : '未落库'}`);
  }

  /* ---------- ⑤ 建订阅：未知周期不能写出 NaN 日期 ---------- */
  for (const key of PROTO_KEYS) {
    const name = `enum-guard 订阅 ${key}`;
    const r = await admin.post('/subscriptions', {
      name, amount: '1', cycle: key, cycle_n: '1', account_id: String(acc.id), auto_renew: '1',
      next_charge_at: localDate(-30), // 过去的日期：强制走 advance()，NaN 只有在这一步才暴露
    });
    const row = one(db, 'SELECT id, cycle, next_charge_at FROM subscriptions WHERE name = ? ORDER BY id DESC LIMIT 1', name);
    check(`建订阅 cycle=${key}：明确拒绝或落成合法周期与日期（不能静默丢弃）`,
      r.status !== 500 && (row ? (DATE_RE.test(String(row.next_charge_at)) && CYCLES.includes(row.cycle)) : r.status >= 400),
      `HTTP ${r.status}，库里 cycle=${row ? row.cycle : '未落库'} next_charge_at=${row ? row.next_charge_at : '-'}`);
  }

  /* ---------- ⑥ 开放 API：未知 type 必须 400（契约），原型键也不例外 ---------- */
  const token = ((await admin.post('/settings/api-tokens', { name: 'enum-guard' })).text.match(/data-token="(hl_[A-Za-z0-9_-]+)"/) || [])[1];
  if (check('签发开放 API 令牌', !!token)) {
    // 走 harness 的 http 客户端而不是全局 fetch：undici 的 keep-alive 连接在 process.exit() 时
    // 会在 Windows 上触发 libuv 断言（!(handle->flags & UV_HANDLE_CLOSING)），把一个全绿的套件判成 RED
    const api = makeClient();
    for (const key of PROTO_KEYS) {
      const note = `enum-guard 开放 ${key}`;
      const r = await api.req('POST', '/api/open/transactions', {
        json: { type: key, amount: 1, account: acc.name, note },
        headers: { authorization: `Bearer ${token}` },
      });
      const body = r.json || {};
      check(`开放 API type=${key}：400 且不落库`,
        r.status === 400 && /未知的 type/.test(body.error || '')
          && one(db, 'SELECT COUNT(*) AS c FROM transactions WHERE note = ?', note).c === 0,
        `HTTP ${r.status} ${JSON.stringify(body).slice(0, 120)}`);
    }
    // 列表侧同样不能被原型键绕过「未知 type 必须报错」
    const listRes = await api.req('GET', `/api/open/transactions?type=${encodeURIComponent('constructor')}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    check('开放 API 列表 type=constructor：400（不是静默返回全部）', listRes.status === 400, `HTTP ${listRes.status}`);
  }

  /* ---------- ⑦ 全局不变量：库里不该留下任何非法枚举值 ---------- */
  const badTxn = many(db, `SELECT DISTINCT type FROM transactions WHERE type NOT IN (${TXN_TYPES.map(() => '?').join(',')})`, ...TXN_TYPES);
  check('库里没有非法交易类型', badTxn.length === 0, badTxn.map((r) => r.type).join('、'));
  const badAcc = many(db, `SELECT DISTINCT type FROM accounts WHERE type NOT IN (${ACCOUNT_TYPES.map(() => '?').join(',')})`, ...ACCOUNT_TYPES);
  check('库里没有非法账户类型', badAcc.length === 0, badAcc.map((r) => r.type).join('、'));
  const badSub = many(db, 'SELECT id, name, cycle, next_charge_at FROM subscriptions WHERE next_charge_at IS NULL OR next_charge_at = ?', '');
  check('库里没有空扣费日的订阅', badSub.length === 0, badSub.map((r) => `#${r.id}`).join('、'));

  db.close();
  process.exit(summary(TITLE));
})();
