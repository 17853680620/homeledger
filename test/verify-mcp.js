'use strict';
/**
 * 回归（HTTP 端到端）：开放 API 的 MCP 端点 POST /api/open/mcp（Streamable HTTP，无状态）
 *
 * 需先在 8099 起隔离实例（run-all.js 会自动做，并打开自助注册以便造第二个用户）：
 *   PORT=8099 HOST=127.0.0.1 DATA_DIR=<repo>/data-verify ADMIN_USER=admin ADMIN_PASSWORD=*** ALLOW_REGISTER=true node server.js
 *
 * 覆盖：
 *   · 默认未启用：带有效令牌 POST /api/open/mcp → 404；上传端点用乱编令牌也是 404（未启用优先）
 *   · 套件开头由管理员启用端点（全部工具），此后原有断言照常成立
 *   · 鉴权：无令牌 / 无效令牌 401（复用开放 API 的 Bearer 令牌，不认 Cookie）
 *   · initialize 返回 serverInfo；tools/list 恰好 8 个工具且 inputSchema 非空
 *   · record_transaction：记一笔支出入库、账户余额正确；非法日期、外币不传 rate → 工具错误且库里没有流水
 *   · recognize_bill（不配模型，走规则引擎）：confirm=false 只出草稿，confirm=true 入库
 *   · list_recent_transactions / list_accounts / list_categories
 *   · create_upload_link + 裸上传 + import_bill：预览不入库、confirm=true 入库且余额变化，
 *     file_id 与上传令牌都只能用一次，乱编的一律失败
 *   · 工具清单（站点级）：只勾部分工具 → tools/list 恰好这些，被去掉的工具调不到也不执行；
 *     一个都不勾 → 空数组；非法工具名被忽略；关闭开关 → 404，再打开恢复；非管理员改设置 403
 *   · 设置页含「MCP 接入」标签与 id="mcp" 卡片
 *   · 成员在网页上被降为只读后，令牌被一并吊销，record_transaction 返回 401
 *   · GET / DELETE 按无状态约定不是 200
 */
const crypto = require('node:crypto');
const {
  BASE, requireAdminPassword, check, summary, makeClient, openDb, one, localDate,
} = require('./lib/harness');

const TITLE = '开放 API MCP 端点';
const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = requireAdminPassword();
const TOOLS = ['ping', 'record_transaction', 'recognize_bill', 'list_recent_transactions', 'list_accounts', 'list_categories', 'create_upload_link', 'import_bill'];

let rpcId = 0;
/** 发一条 JSON-RPC 请求；按响应 content-type 解析 JSON，或 SSE 里的 data: 行 */
async function rpc(token, method, params) {
  const res = await fetch(new URL('/api/open/mcp', BASE), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const text = await res.text();
  const type = res.headers.get('content-type') || '';
  const raw = type.includes('text/event-stream') ? (text.split('\n').find((l) => l.startsWith('data: ')) || '').slice(6) : text;
  let body = null;
  try { body = JSON.parse(raw); } catch { /* 非 JSON 响应 */ }
  return { status: res.status, body };
}

/** 调工具：成功时 data 是工具文本解析出的 JSON，失败时 isError=true 且 text 是给模型的中文说明 */
async function callTool(token, name, args) {
  const r = await rpc(token, 'tools/call', { name, arguments: args });
  const result = r.body?.result || null;
  const text = result?.content?.[0]?.text || '';
  let data = null;
  try { data = JSON.parse(text); } catch { /* 错误结果是纯文本 */ }
  return { status: r.status, body: r.body, isError: result?.isError === true, text, data };
}

(async () => {
  console.log(`\n=== ${TITLE}（HTTP 端到端）===\n`);
  const admin = makeClient();
  await admin.get('/login');
  const login = await admin.login(ADMIN_USER, ADMIN_PW);
  if (!check('管理员登录', login.status === 200 && login.text.includes('总览'), `HTTP ${login.status}`)) {
    process.exit(summary(TITLE));
  }

  const db = openDb();
  const count = (sql, ...p) => Number(one(db, sql, ...p).c);
  const adminId = Number(one(db, 'SELECT id FROM users WHERE username = ?', ADMIN_USER).id);
  const ledgerId = Number(one(db, 'SELECT ledger_id AS l FROM ledger_members WHERE user_id = ? ORDER BY id LIMIT 1', adminId).l);
  const ledgerName = one(db, 'SELECT name AS n FROM ledgers WHERE id = ?', ledgerId).n;

  // 令牌明文只在创建后的这一次响应里出现
  const tokenOf = (html) => (html.match(/data-token="(hl_[A-Za-z0-9_-]+)"/) || [])[1];
  const token = tokenOf((await admin.post('/settings/api-tokens', { name: 'mcp-check' })).text);
  if (!check('创建开放 API 令牌', !!token)) process.exit(summary(TITLE));

  /* --------------------------------- 鉴权 --------------------------------- */
  const noToken = await rpc(null, 'tools/list', {});
  check('无令牌返回 401', noToken.status === 401, `HTTP ${noToken.status}`);
  const badToken = await rpc('hl_not-a-real-token', 'tools/list', {});
  check('无效令牌返回 401', badToken.status === 401, `HTTP ${badToken.status}`);

  /* --------------------------- 默认状态：端点未启用 --------------------------- */
  const offRpc = await rpc(token, 'tools/list', {});
  check('默认未启用：带有效令牌 POST /api/open/mcp → 404',
    offRpc.status === 404 && offRpc.body?.error === 'MCP 端点未启用', `HTTP ${offRpc.status} ${JSON.stringify(offRpc.body)}`);
  const offUpload = await fetch(new URL(`/api/open/import/upload/${crypto.randomBytes(24).toString('base64url')}`, BASE), {
    method: 'POST',
    headers: { 'content-type': 'text/csv', 'x-filename': 'off.csv' },
    body: '日期,金额\n2026-08-01,1.00',
  });
  const offUploadBody = await offUpload.json().catch(() => null);
  check('默认未启用：上传端点用乱编令牌 → 404（未启用优先）',
    offUpload.status === 404 && offUploadBody?.error === 'MCP 端点未启用', `HTTP ${offUpload.status} ${JSON.stringify(offUploadBody)}`);

  /* --------------------------- 启用：开关 + 全部工具 --------------------------- */
  const enabled = await admin.post('/settings/mcp', { 'mcp.enabled': '1', 'mcp.tools': TOOLS }, { noFollow: true });
  check('管理员启用 MCP 端点（全部工具）→ 回到 /settings#mcp',
    enabled.status === 302 && enabled.location === '/settings#mcp'
      && one(db, "SELECT value AS v FROM settings WHERE key = 'mcp.enabled'")?.v === 'true'
      && one(db, "SELECT value AS v FROM settings WHERE key = 'mcp.tools'")?.v === TOOLS.join(','),
    `HTTP ${enabled.status} ${enabled.location}`);

  /* ------------------------------ 握手与工具列表 ------------------------------ */
  const init = await rpc(token, 'initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'verify-mcp', version: '1.0.0' },
  });
  const serverInfo = init.body?.result?.serverInfo;
  check('initialize 返回 serverInfo', init.status === 200 && serverInfo?.name === 'homeledger' && !!serverInfo.version, JSON.stringify(serverInfo));

  const list = await rpc(token, 'tools/list', {});
  const tools = list.body?.result?.tools || [];
  check('tools/list 恰好是这 8 个工具', tools.length === TOOLS.length && TOOLS.every((n) => tools.some((t) => t.name === n)), tools.map((t) => t.name).join(', '));
  check('每个工具的 inputSchema 非空', tools.length > 0 && tools.every((t) => t.inputSchema && Object.keys(t.inputSchema).length > 0));

  const ping = await callTool(token, 'ping', {});
  check('ping 返回账本名与用户名', !ping.isError && ping.data?.ledger === ledgerName && ping.data?.user === ADMIN_USER, ping.text.slice(0, 120));

  /* -------------------------------- 记一笔 -------------------------------- */
  const today = localDate();
  const note = 'MCP 记一笔';
  const rec = await callTool(token, 'record_transaction', {
    type: 'expense', amount: 35.5, account: '现金', category: '餐饮', merchant: 'MCP 小店', note, date: today,
  });
  const row = rec.data?.id ? one(db, 'SELECT type, amount_cents, txn_date, note, source FROM transactions WHERE id = ?', rec.data.id) : null;
  check('record_transaction 记一笔支出入库',
    !rec.isError && !!row && row.type === 'expense' && Number(row.amount_cents) === 3550 && row.txn_date === today && row.note === note && row.source === 'api_open',
    rec.text.slice(0, 160));
  check('解析到分类', rec.data?.category_resolved === '餐饮', String(rec.data?.category_resolved));
  const balance = row ? Number(one(db, 'SELECT balance_cents AS b FROM accounts WHERE ledger_id = ? AND name = ?', ledgerId, '现金').b) : null;
  check('账户余额正确（现金 -35.50 元）', balance === -3550, String(balance));

  const badDate = await callTool(token, 'record_transaction', { type: 'expense', amount: 1, account: '现金', date: '2026-02-30', note: 'MCP 非法日期' });
  check('非法日期返回工具错误', badDate.status === 200 && badDate.isError && /日期/.test(badDate.text), `HTTP ${badDate.status} ${badDate.text.slice(0, 120)}`);
  check('非法日期没有留下流水', count('SELECT COUNT(*) AS c FROM transactions WHERE note = ?', 'MCP 非法日期') === 0);

  const fx = await callTool(token, 'record_transaction', { type: 'expense', amount: 10, account: '现金', currency: 'USD', note: 'MCP 外币无汇率' });
  check('外币不传 rate 返回工具错误', fx.isError && /rate/.test(fx.text), fx.text.slice(0, 120));
  check('外币不传 rate 没有留下流水', count('SELECT COUNT(*) AS c FROM transactions WHERE note = ?', 'MCP 外币无汇率') === 0);

  /* ------------------------------- 识别账单 ------------------------------- */
  // 实例没配 AI 模型：走内置规则引擎
  const billText = '星巴克咖啡 35 元';
  const draft = await callTool(token, 'recognize_bill', { text: billText });
  const d0 = draft.data?.drafts?.[0];
  check('confirm=false 返回草稿',
    !draft.isError && draft.data?.confirmed === false && draft.data?.engine === 'rule' && !!d0
      && d0.type === 'expense' && d0.date === today && d0.amount === 35 && !!d0.merchant && !!d0.category,
    draft.text.slice(0, 200));
  check('草稿阶段没有入库', count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'api_open_ai'") === 0);

  const saved = await callTool(token, 'recognize_bill', { text: billText, confirm: true });
  const aiRow = saved.data?.ids?.[0] ? one(db, 'SELECT amount_cents, source FROM transactions WHERE id = ?', saved.data.ids[0]) : null;
  check('confirm=true 入库',
    !saved.isError && saved.data?.created === 1 && !!aiRow && Number(aiRow.amount_cents) === 3500 && aiRow.source === 'api_open_ai',
    saved.text.slice(0, 200));

  // 识别出的转账没有转入账户，一笔都入不了库：按失败返回，别让模型把 created: 0 当成记好了
  const failed = await callTool(token, 'recognize_bill', { text: '转账 100 元', confirm: true });
  check('全部入库失败时返回工具错误',
    failed.isError && failed.data?.created === 0 && failed.data?.errors?.length === 1
      && count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'api_open_ai'") === 1,
    failed.text.slice(0, 200));

  /* -------------------------------- 查询工具 -------------------------------- */
  const recent = await callTool(token, 'list_recent_transactions', { limit: 10 });
  check('list_recent_transactions 含刚记的那笔',
    !recent.isError && Array.isArray(recent.data) && recent.data.some((t) => Number(t.id) === Number(rec.data?.id)),
    `共 ${recent.data?.length} 笔`);

  const accounts = await callTool(token, 'list_accounts', {});
  check('list_accounts 返回非空',
    !accounts.isError && Array.isArray(accounts.data) && accounts.data.length > 0
      && accounts.data.every((a) => typeof a.name === 'string' && typeof a.balance === 'number'),
    `共 ${accounts.data?.length} 个账户`);

  const categories = await callTool(token, 'list_categories', {});
  check('list_categories 返回非空',
    !categories.isError && categories.data?.expense?.length > 0 && categories.data?.income?.length > 0,
    `支出 ${categories.data?.expense?.length} / 收入 ${categories.data?.income?.length}`);

  /* --------------------------- 导入账单文件（一次性上传） --------------------------- */
  // 商家名带随机后缀：同一实例上重复跑本套件也不会被去重指纹吞掉。
  // 支付方式用独立账户名：不碰本套件（现金）与 verify-import（支付宝 / 银行卡）按绝对余额断言的账户
  const tag = crypto.randomBytes(4).toString('hex');
  const billCsv = [
    '日期,收/支,金额,交易对方,收/付款方式,状态',
    `2026-08-01,支出,12.34,MCP导入商家甲${tag},MCP零钱,支付成功`,
    `2026-08-02,收入,200.00,MCP导入商家乙${tag},MCP工资卡,支付成功`,
    '2026-08-03,支出,9.99,MCP导入已退款行,MCP零钱,已退款',
    '2026-08-04,支出,-5.00,MCP导入负数行,MCP零钱,支付成功',
    '2026-08-05,/,300.00,MCP导入提现行,MCP零钱,支付成功',
  ].join('\n');
  const importCnt = () => count("SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ? AND source = 'import' AND deleted_at IS NULL", ledgerId);
  const accBalance = (name) => {
    const row = one(db, 'SELECT balance_cents AS b FROM accounts WHERE ledger_id = ? AND name = ?', ledgerId, name);
    return row ? Number(row.b) : 0;
  };
  const uploadCsv = (url) => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'text/csv', 'x-filename': 'mcp-bill.csv' },
    body: Buffer.from(billCsv, 'utf8'),
  });
  // 上传地址自带一次性令牌：测试输出里把它抹掉
  const redact = (url) => String(url).replace(/[^/]+$/, '<一次性令牌>');

  const link = await callTool(token, 'create_upload_link', { filename: 'mcp-bill.csv' });
  const uploadUrl = String(link.data?.upload_url || '');
  check('create_upload_link 返回 upload_url 与 curl 模板',
    !link.isError && uploadUrl.startsWith(`${BASE}/api/open/import/upload/`) && link.data.expires_in_seconds === 600
      && String(link.data.curl || '').includes('--data-binary @') && String(link.data.curl || '').includes(uploadUrl),
    link.isError ? link.text.slice(0, 160) : redact(uploadUrl));
  check('上传地址里没有 Bearer 令牌', !link.isError && !/bearer|authorization|hl_/i.test(uploadUrl), redact(uploadUrl));

  const up = await uploadCsv(uploadUrl);
  const upBody = await up.json().catch(() => null);
  const fileId = String(upBody?.file_id || '');
  check('用上传地址 POST 内联 CSV → 200 + file_id',
    up.status === 200 && upBody?.ok === true && fileId.length > 0 && upBody.filename === 'mcp-bill.csv'
      && upBody.size === Buffer.byteLength(billCsv, 'utf8'),
    `HTTP ${up.status} ok=${upBody?.ok} filename=${upBody?.filename} size=${upBody?.size}`);

  const reused = await uploadCsv(uploadUrl);
  const reusedText = await reused.text();
  check('同一个上传令牌再用一次 → 404', reused.status === 404 && reusedText.includes('上传链接无效或已过期'), `HTTP ${reused.status}`);

  const bogusUrl = new URL(`/api/open/import/upload/${crypto.randomBytes(24).toString('base64url')}`, BASE).toString();
  const bogusUp = await uploadCsv(bogusUrl);
  const bogusUpText = await bogusUp.text();
  check('乱编的上传令牌 → 404', bogusUp.status === 404 && bogusUpText.includes('上传链接无效或已过期'), `HTTP ${bogusUp.status}`);

  const beforeImport = importCnt();
  const walletBefore = accBalance('MCP零钱');
  const cardBefore = accBalance('MCP工资卡');

  const prev = await callTool(token, 'import_bill', { file_id: fileId });
  check('import_bill 预览：count / skipped / invalid / neutral_count 与预期一致',
    !prev.isError && prev.data?.count === 2 && prev.data.skipped === 1 && prev.data.invalid === 1 && prev.data.neutral_count === 1,
    JSON.stringify({ count: prev.data?.count, skipped: prev.data?.skipped, invalid: prev.data?.invalid, neutral: prev.data?.neutral_count }));
  check('预览 sample 金额单位是元',
    Array.isArray(prev.data?.sample) && prev.data.sample.length === 2
      && prev.data.sample.every((s) => typeof s.amount === 'number' && /^\d{4}-\d{2}-\d{2}$/.test(s.date) && typeof s.type === 'string'
        && typeof s.category === 'string' && ['merchant', 'note', 'account'].every((k) => k in s))
      && prev.data.sample[0].amount === 12.34 && prev.data.sample[0].type === 'expense' && prev.data.sample[0].date === '2026-08-01'
      && prev.data.sample[1].amount === 200 && prev.data.sample[1].type === 'income' && prev.data.sample[1].date === '2026-08-02',
    JSON.stringify(prev.data?.sample?.map((s) => [s.date, s.type, s.amount])));
  check('预览 totals 单位是元、日期范围正确',
    prev.data?.totals?.expense === 12.34 && prev.data?.totals?.income === 200 && prev.data?.totals?.transfer === 0
      && prev.data?.date_range?.start === '2026-08-01' && prev.data?.date_range?.end === '2026-08-02',
    JSON.stringify({ totals: prev.data?.totals, range: prev.data?.date_range }));
  check('预览阶段没有入库', importCnt() === beforeImport, `${beforeImport} → ${importCnt()}`);

  const done = await callTool(token, 'import_bill', { file_id: fileId, confirm: true });
  check('confirm=true 入库：返回 imported / skipped / failed',
    !done.isError && done.data?.imported === 2 && done.data.skipped === 0 && done.data.failed === 0
      && Array.isArray(done.data.created_accounts) && Number(done.data.job_id) > 0,
    JSON.stringify({ imported: done.data?.imported, skipped: done.data?.skipped, failed: done.data?.failed, job_id: done.data?.job_id }));

  const expRow = one(db, "SELECT type, amount_cents, txn_date FROM transactions WHERE ledger_id = ? AND source = 'import' AND merchant = ?", ledgerId, `MCP导入商家甲${tag}`);
  const incRow = one(db, "SELECT type, amount_cents, txn_date FROM transactions WHERE ledger_id = ? AND source = 'import' AND merchant = ?", ledgerId, `MCP导入商家乙${tag}`);
  check('库里出现对应的导入流水',
    !!expRow && expRow.type === 'expense' && Number(expRow.amount_cents) === 1234 && expRow.txn_date === '2026-08-01'
      && !!incRow && incRow.type === 'income' && Number(incRow.amount_cents) === 20000 && incRow.txn_date === '2026-08-02'
      && importCnt() === beforeImport + 2,
    JSON.stringify([expRow && [expRow.type, expRow.amount_cents, expRow.txn_date], incRow && [incRow.type, incRow.amount_cents, incRow.txn_date]]));
  check('账户余额随导入变化（MCP零钱 -12.34、MCP工资卡 +200.00）',
    accBalance('MCP零钱') === walletBefore - 1234 && accBalance('MCP工资卡') === cardBefore + 20000,
    `MCP零钱 ${walletBefore} → ${accBalance('MCP零钱')} / MCP工资卡 ${cardBefore} → ${accBalance('MCP工资卡')}`);

  const twice = await callTool(token, 'import_bill', { file_id: fileId, confirm: true });
  check('同一个 file_id 再确认一次 → 工具错误', twice.isError && importCnt() === beforeImport + 2, twice.text.slice(0, 120));

  const bogusFile = await callTool(token, 'import_bill', { file_id: crypto.randomBytes(24).toString('base64url') });
  check('乱编的 file_id → 工具错误', bogusFile.isError && /没有找到/.test(bogusFile.text), bogusFile.text.slice(0, 120));

  const badBearer = await rpc('hl_not-a-real-token', 'tools/call', { name: 'create_upload_link', arguments: {} });
  check('无效 Bearer 令牌调 create_upload_link → 401', badBearer.status === 401, `HTTP ${badBearer.status}`);

  /* ------------------------------- 无状态约定 ------------------------------- */
  for (const method of ['GET', 'DELETE']) {
    const res = await fetch(new URL('/api/open/mcp', BASE), {
      method, headers: { accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    });
    await res.text();
    check(`${method} /api/open/mcp 不是 200`, res.status !== 200, `HTTP ${res.status}`);
  }

  /* --------------------------- 工具清单与总开关（站点级） --------------------------- */
  const saveMcp = (form) => admin.post('/settings/mcp', form, { noFollow: true });
  const toolNames = async () => (await rpc(token, 'tools/list', {})).body?.result?.tools?.map((t) => t.name) || [];
  const aiTxnCount = () => count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'api_open_ai'");
  const settingOf = (key) => one(db, 'SELECT value AS v FROM settings WHERE key = ?', key)?.v;

  const subset = ['ping', 'record_transaction', 'list_recent_transactions'];
  await saveMcp({ 'mcp.enabled': '1', 'mcp.tools': subset });
  const listed = await toolNames();
  check('只勾 3 个工具 → tools/list 恰好这 3 个',
    listed.length === 3 && subset.every((n) => listed.includes(n)), listed.join(', ') || '（空）');

  // 被去掉的工具：拿会入库的 recognize_bill 试，报错之外还要确认库里没有多出流水（= 真的没执行）
  const beforeDropped = aiTxnCount();
  const dropped = await callTool(token, 'recognize_bill', { text: '星巴克咖啡 35 元', confirm: true });
  check('调用被去掉的工具 → 报错且没有执行',
    (!!dropped.body?.error || dropped.isError) && aiTxnCount() === beforeDropped,
    `HTTP ${dropped.status} ${JSON.stringify(dropped.body?.error || dropped.text).slice(0, 160)}`);

  await saveMcp({ 'mcp.enabled': '1', 'mcp.tools': [] });
  const none = await toolNames();
  check('一个都不勾 → tools/list 为空数组', none.length === 0, none.join(', ') || '（空）');

  await saveMcp({ 'mcp.enabled': '1', 'mcp.tools': ['ping', 'evil'] });
  const evilListed = await toolNames();
  const storedTools = settingOf('mcp.tools');
  check('非法工具名被忽略，清单里没有 evil',
    evilListed.length === 1 && evilListed[0] === 'ping' && storedTools === 'ping',
    `${evilListed.join(', ') || '（空）'} / 存库：${storedTools}`);

  await saveMcp({ 'mcp.tools': TOOLS }); // 不勾开关
  const off = await rpc(token, 'tools/list', {});
  check('关闭开关 → 404', off.status === 404 && off.body?.error === 'MCP 端点未启用', `HTTP ${off.status} ${JSON.stringify(off.body)}`);

  await saveMcp({ 'mcp.enabled': '1', 'mcp.tools': TOOLS });
  const restored = await toolNames();
  check('重新打开 → 恢复 8 个工具',
    restored.length === TOOLS.length && TOOLS.every((n) => restored.includes(n)), restored.join(', ') || '（空）');

  const settingsPage = await admin.get('/settings');
  check('设置页含「MCP 接入」标签与 id="mcp" 卡片',
    settingsPage.status === 200 && settingsPage.text.includes('>MCP 接入</a>') && settingsPage.text.includes('id="mcp"'),
    `HTTP ${settingsPage.status}`);

  /* --------------------------- 令牌所属成员降为只读 --------------------------- */
  const bobName = 'bob_' + crypto.randomBytes(4).toString('hex');
  const bobPw = crypto.randomBytes(12).toString('base64url');
  const bob = makeClient();
  await bob.get('/register');
  const reg = await bob.post('/register', { username: bobName, display_name: '小李', password: bobPw, password2: bobPw });
  if (!check('自助注册第二个用户', reg.status === 200 && reg.text.includes('总览'), `HTTP ${reg.status}`)) {
    process.exit(summary(TITLE));
  }
  const bobId = Number(one(db, 'SELECT id FROM users WHERE username = ?', bobName).id);

  // 非管理员改不了 MCP 设置：403，且设置原样不动
  const mcpBefore = `${settingOf('mcp.enabled')}|${settingOf('mcp.tools')}`;
  const bobDenied = await bob.post('/settings/mcp', { 'mcp.enabled': '1', 'mcp.tools': ['ping'] }, { noFollow: true });
  const mcpAfter = `${settingOf('mcp.enabled')}|${settingOf('mcp.tools')}`;
  check('非管理员 POST /settings/mcp → 403 且设置没变', bobDenied.status === 403 && mcpBefore === mcpAfter, `HTTP ${bobDenied.status} ${mcpBefore} → ${mcpAfter}`);
  await admin.post('/members/invite', { role: 'member', days: '7' });
  const code = one(db, 'SELECT code AS c FROM ledger_invites WHERE ledger_id = ? ORDER BY id DESC LIMIT 1', ledgerId).c;
  await bob.get(`/join/${code}`);
  await bob.post(`/join/${code}`, {});
  const bobToken = tokenOf((await bob.post('/settings/api-tokens', { name: 'mcp-bob' })).text);
  const deniedNote = 'MCP 只读成员写入';
  const deniedCount = () => count('SELECT COUNT(*) AS c FROM transactions WHERE note = ?', deniedNote);

  // 真实路径：管理员在网页上把成员降为只读，令牌被一并吊销。
  // （requireToken 里「令牌仍有效但成员已无写权限」的 403 分支只有带外改角色才走得到，套件不直接写库，这里不覆盖）
  const memberRow = Number(one(db, 'SELECT id AS i FROM ledger_members WHERE ledger_id = ? AND user_id = ?', ledgerId, bobId).i);
  await admin.post(`/members/${memberRow}`, { role: 'viewer', nickname: '' });
  const revoked = await callTool(bobToken, 'record_transaction', { type: 'expense', amount: 1, account: '现金', note: deniedNote });
  check('网页降为只读后令牌被吊销，record_transaction 401', revoked.status === 401 && deniedCount() === 0, `HTTP ${revoked.status}`);

  process.exit(summary(TITLE));
})().catch((e) => {
  console.error('脚本异常：', e);
  process.exit(1);
});
