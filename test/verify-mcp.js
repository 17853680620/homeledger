'use strict';
/**
 * 回归（HTTP 端到端）：开放 API 的 MCP 端点 POST /api/open/mcp（Streamable HTTP，无状态）
 *
 * 需先在 8099 起隔离实例（run-all.js 会自动做，并打开自助注册以便造第二个用户）：
 *   PORT=8099 HOST=127.0.0.1 DATA_DIR=<repo>/data-verify ADMIN_USER=admin ADMIN_PASSWORD=*** ALLOW_REGISTER=true node server.js
 *
 * 覆盖：
 *   · 默认未启用：带有效令牌 POST /api/open/mcp → 404
 *   · 套件开头由管理员启用端点（全部工具），此后原有断言照常成立
 *   · 鉴权：无令牌 / 无效令牌 401（复用开放 API 的 Bearer 令牌，不认 Cookie）
 *   · initialize 返回 serverInfo；tools/list 恰好 36 个工具且 inputSchema 非空
 *   · adjust_account_balance 已从 MCP 收回（tools/list 里没有它），REST 端点仍可用
 *   · record_transaction：记一笔支出入库、账户余额正确；非法日期、外币不传 rate → 工具错误且库里没有流水
 *   · recognize_bill（不配模型，走规则引擎）：confirm=false 只出草稿，confirm=true 入库
 *   · list_recent_transactions / list_accounts / list_categories
 *   · 预算 / 周期账单 / 订阅 / 储蓄目标的「改」与「删」工具（PATCH 语义：没传的字段保持原值）
 *   · 工具清单（站点级）：只勾部分工具 → tools/list 恰好这些，被去掉的工具调不到也不执行；
 *     一个都不勾 → 空数组；非法工具名被忽略；关闭开关 → 404，再打开恢复；非管理员改设置 403
 *   · 设置页含「MCP 接入」标签与 id="mcp" 卡片
 *   · 成员在网页上被降为只读后，令牌被一并吊销，record_transaction 返回 401
 *   · GET / DELETE 按无状态约定不是 200
 *   · 批量请求与 subscriptions/listen 一律 400 拒绝（前者能绕限流，后者会占住长连接）
 *   · 大请求体只在鉴权之后解析：无令牌 31MB → 401，带令牌超过 72MB → 413；整个 /api/open 都如此，普通端点上限 1MB
 *   · recognize_bill 单次最多 50 笔；currency 必须是合法币种代码；改 MCP 设置写审计
 *   · 上限：周期账单最多 100 项明细（MCP schema 与 REST 内核各拦一道）；导入文件最多 20000 行
 *   · 变更轮询盲区：批量打标签 / 回收站恢复 / 报销 之后 updated_at 必须变，list_changes 才看得到
 *   · 审计归属：开放 API 的审计记录带 user_id；网页端停用账户、存入目标也写审计
 *   · list_transactions 未知 type 报错（不是当成「不筛」返回全部）；REST 余额调整认 date；
 *     预算币种、目标日期非法直接 400
 */
const crypto = require('node:crypto');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  BASE, requireAdminPassword, check, summary, makeClient, openDb, one, localDate, DATA_DIR,
} = require('./lib/harness');
const { describeAllowedTools } = require('../src/lib/mcp-tools');

const TITLE = '开放 API MCP 端点';
const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = requireAdminPassword();
const TOOLS = ['ping', 'record_transaction', 'record_transactions', 'recognize_bill', 'import_bill', 'list_recent_transactions', 'list_transactions', 'get_transaction', 'update_transaction', 'delete_transaction', 'list_accounts', 'create_account', 'update_account', 'archive_account', 'list_budgets', 'create_budget', 'update_budget', 'delete_budget', 'list_recurring', 'create_recurring', 'update_recurring', 'delete_recurring', 'list_subscriptions', 'create_subscription', 'update_subscription', 'delete_subscription', 'list_goals', 'create_goal', 'update_goal', 'delete_goal', 'deposit_goal', 'list_debts', 'settle_debt', 'attach_image', 'list_changes', 'list_categories'];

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

  /* --------------------------- 启用：开关 + 全部工具 --------------------------- */
  const enabled = await admin.post('/settings/mcp', { 'mcp.enabled': '1', 'mcp.tools': TOOLS }, { noFollow: true });
  check('管理员启用 MCP 端点（全部工具）→ 回到 /settings#mcp',
    enabled.status === 302 && enabled.location === '/settings#mcp'
      && one(db, "SELECT value AS v FROM settings WHERE key = 'mcp.enabled'")?.v === 'true'
      && one(db, "SELECT value AS v FROM settings WHERE key = 'mcp.tools'")?.v === TOOLS.join(','),
    `HTTP ${enabled.status} ${enabled.location}`);
  check('改 MCP 设置写审计', count('SELECT COUNT(*) AS c FROM audit_logs WHERE action = ? AND user_id = ?', 'settings.mcp', adminId) >= 1);

  /* ------------------------------ 握手与工具列表 ------------------------------ */
  const init = await rpc(token, 'initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'verify-mcp', version: '1.0.0' },
  });
  const serverInfo = init.body?.result?.serverInfo;
  check('initialize 返回 serverInfo', init.status === 200 && serverInfo?.name === 'homeledger' && !!serverInfo.version, JSON.stringify(serverInfo));

  const list = await rpc(token, 'tools/list', {});
  const tools = list.body?.result?.tools || [];
  check('tools/list 恰好是这 6 个工具', tools.length === TOOLS.length && TOOLS.every((n) => tools.some((t) => t.name === n)), tools.map((t) => t.name).join(', '));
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

  // 智能体说到一个账本里没有的账户时会自动新建：类型按名字推断，不能一律建成储蓄卡
  await callTool(token, 'record_transaction', { type: 'expense', amount: 1, account: '花呗', note: 'MCP 建户类型' });
  const hb = one(db, 'SELECT type AS t FROM accounts WHERE ledger_id = ? AND name = ?', ledgerId, '花呗');
  check('自动新建的账户按名字推断类型（花呗 → 消费信贷）', !!hb && hb.t === 'consumer_credit', hb ? hb.t : '没建出来');
  // 亲情卡 / 因公付是别人的卡：不能被「卡」字带成储蓄卡（账单导入也是按代付账户建成 other）
  await callTool(token, 'record_transaction', { type: 'expense', amount: 1, account: '亲情卡(测试)', note: 'MCP 代付卡类型' });
  const kin = one(db, 'SELECT type AS t FROM accounts WHERE ledger_id = ? AND name = ?', ledgerId, '亲情卡(测试)');
  check('代付卡不会被推断成储蓄卡（亲情卡 → 其他）', !!kin && kin.t === 'other', kin ? kin.t : '没建出来');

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

  // 不带 draft_id 直接 confirm=true 现在必须被拒：用户没核对过的内容不能入库
  const noDraft = await callTool(token, 'recognize_bill', { text: billText, confirm: true });
  check('不带 draft_id 直接入库被拒',
    noDraft.isError && /必须先出草稿/.test(noDraft.text || '')
      && count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'api_open_ai'") === 0,
    (noDraft.text || '').slice(0, 160));

  // 草稿里的笔没有账户名（规则引擎认不出）→ 必须显式给 default_account，否则这笔进 account_unresolved、created=0
  const saved = await callTool(token, 'recognize_bill', { draft_id: draft.data?.draft_id, confirm: true, default_account: '现金' });
  const aiRow = saved.data?.ids?.[0] ? one(db, 'SELECT amount_cents, source FROM transactions WHERE id = ?', saved.data.ids[0]) : null;
  check('带 draft_id 确认后入库',
    !saved.isError && saved.data?.created === 1 && !!aiRow && Number(aiRow.amount_cents) === 3500 && aiRow.source === 'api_open_ai',
    saved.text.slice(0, 200));

  // 识别出的转账没有转入账户，一笔都入不了库：按失败返回，别让模型把 created: 0 当成记好了
  const failedDraft = await callTool(token, 'recognize_bill', { text: '转账 100 元' });
  const failed = await callTool(token, 'recognize_bill', { draft_id: failedDraft.data?.draft_id, confirm: true });
  check('全部入库失败时返回工具错误',
    failed.isError && failed.data?.created === 0 && failed.data?.errors?.length === 1
      && count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'api_open_ai'") === 1,
    failed.text.slice(0, 200));
  // 一笔都没写进去时草稿不作废：修正后可以带同一个 draft_id 重试，不必重新识别、重新让用户确认
  const retryFailed = await callTool(token, 'recognize_bill', { draft_id: failedDraft.data?.draft_id, confirm: true });
  check('全部失败后草稿不作废：同一个 draft_id 可以重试',
    retryFailed.isError && retryFailed.data?.already_confirmed !== true,
    retryFailed.text.slice(0, 160));

  // REST 侧传未知 type：必须 400，而不是静默兜底成支出（原来传「退款」会被记成一笔支出）
  const unknownType = await fetch(new URL('/api/open/transactions', BASE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ type: '退款', amount: 1, account: '现金', note: 'MCP 未知类型' }),
  });
  const unknownJson = await unknownType.json().catch(() => ({}));
  check('REST 未知 type 返回 400 且不落库',
    unknownType.status === 400 && /未知的 type/.test(unknownJson.error || '')
      && count('SELECT COUNT(*) AS c FROM transactions WHERE note = ?', 'MCP 未知类型') === 0,
    `HTTP ${unknownType.status} ${JSON.stringify(unknownJson).slice(0, 140)}`);

  /* --------------------------- 按草稿确认（draft_id） --------------------------- */
  // 先出草稿拿到 draft_id，确认时带上：入库的就是念给用户看的那份内容，且只能用一次
  const draft2 = await callTool(token, 'recognize_bill', { text: '瑞幸咖啡 28 元' });
  const draftId = draft2.data?.draft_id;
  check('草稿阶段返回 draft_id', !!draftId && draft2.data?.confirmed === false, draft2.text.slice(0, 160));
  const beforeDraft = count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'api_open_ai'");
  const confirmedByDraft = await callTool(token, 'recognize_bill', { draft_id: draftId, confirm: true, default_account: '现金' });
  const draftRow = confirmedByDraft.data?.ids?.[0]
    ? one(db, 'SELECT amount_cents, merchant FROM transactions WHERE id = ?', confirmedByDraft.data.ids[0]) : null;
  check('带 draft_id 确认：按草稿内容入库',
    !confirmedByDraft.isError && confirmedByDraft.data?.created === 1
      && !!draftRow && Number(draftRow.amount_cents) === 2800,
    confirmedByDraft.text.slice(0, 200));
  check('确认时不需要再传 text / images',
    count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'api_open_ai'") === beforeDraft + 1);
  const reuse = await callTool(token, 'recognize_bill', { draft_id: draftId, confirm: true, default_account: '现金' });
  // 重复确认（超时重试 / 模型不确定成没成功）原样回放上次结果，不再报错让模型重新识别一遍
  check('同一草稿重复确认：回放上次结果、不再入库',
    !reuse.isError && reuse.data?.already_confirmed === true
      && JSON.stringify(reuse.data?.ids) === JSON.stringify(confirmedByDraft.data?.ids),
    (reuse.text || '').slice(0, 160));
  check('重复确认没有新增流水',
    count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'api_open_ai'") === beforeDraft + 1);
  const unknown = await callTool(token, 'recognize_bill', { draft_id: 'not-a-real-draft', confirm: true });
  check('不存在的 draft_id 被拒', unknown.isError && /草稿不存在/.test(unknown.text || ''), (unknown.text || '').slice(0, 160));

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

  /* ------------------------- 幂等键 / 查改删单笔 / 显式建户 ------------------------- */
  // 幂等键：智能体超时重试时带上同一个键，同一笔只记一次
  const idemNote = 'MCP 幂等键';
  const idemKey = 'mcp-idem-' + Date.now();
  const idemCount = () => count('SELECT COUNT(*) AS c FROM transactions WHERE note = ?', idemNote);
  const idem1 = await callTool(token, 'record_transaction', { type: 'expense', amount: 12.34, account: '现金', note: idemNote, idempotency_key: idemKey });
  const idem2 = await callTool(token, 'record_transaction', { type: 'expense', amount: 12.34, account: '现金', note: idemNote, idempotency_key: idemKey });
  check('同一个幂等键重试：只记一笔、第二次原样回放',
    !idem1.isError && !idem2.isError && idem1.data?.id === idem2.data?.id && idem2.data?.replayed === true && idemCount() === 1,
    `${idem1.data?.id} / ${idem2.data?.id} replayed=${idem2.data?.replayed} 共 ${idemCount()} 笔`);
  const idem3 = await callTool(token, 'record_transaction', { type: 'expense', amount: 99, account: '现金', note: idemNote, idempotency_key: idemKey });
  check('同一个幂等键配另一份请求：报冲突且不新增',
    idem3.isError && idem3.data?.code === 'idempotency_conflict' && idemCount() === 1, idem3.text.slice(0, 160));

  // 不自动建账户：账户名不存在直接报错，不给智能体悄悄建账户的机会
  const strictAcc = await callTool(token, 'record_transaction', { type: 'expense', amount: 1, account: '不存在的账户', note: 'MCP 不建户', auto_create_account: false });
  check('auto_create_account=false：账户不存在直接报错、不建账户',
    strictAcc.isError && strictAcc.data?.code === 'account_not_found' && !one(db, "SELECT id FROM accounts WHERE name = '不存在的账户'"),
    strictAcc.text.slice(0, 160));

  // 草稿回读要把账户与币种一起念给用户核对
  const draftAcc = await callTool(token, 'recognize_bill', { text: '瑞幸咖啡 28 元' });
  const dItem = draftAcc.data?.drafts?.[0];
  check('草稿回读带账户与币种', !!dItem && 'account' in dItem && 'currency' in dItem, draftAcc.text.slice(0, 160));

  // 查单笔 / 改单笔 / 删单笔
  const targetId = Number(idem1.data?.id);
  const got = await callTool(token, 'get_transaction', { id: targetId });
  check('get_transaction 按 id 取到刚记的那笔',
    !got.isError && got.data?.id === targetId && got.data?.amount === 12.34 && got.data?.account === '现金', got.text.slice(0, 160));
  const updated = await callTool(token, 'update_transaction', { id: targetId, amount: 20, note: 'MCP 改过了' });
  const upRow = one(db, 'SELECT amount_cents, note, account_id FROM transactions WHERE id = ?', targetId);
  check('update_transaction 只覆盖传了的字段（账户没传就保持原值）',
    !updated.isError && Number(upRow.amount_cents) === 2000 && upRow.note === 'MCP 改过了'
      && Number(upRow.account_id) === Number(one(db, "SELECT id FROM accounts WHERE ledger_id = ? AND name = '现金'", ledgerId).id),
    `${JSON.stringify(upRow)} ${updated.text.slice(0, 120)}`);
  const listedQ = await callTool(token, 'list_transactions', { q: 'MCP 改过了', limit: 5 });
  check('list_transactions 按关键词筛到改后的那笔',
    !listedQ.isError && listedQ.data?.total === 1 && listedQ.data?.transactions?.[0]?.id === targetId, listedQ.text.slice(0, 160));
  // 传了不存在的分类 / 账户：必须报错，不能静默把原值清空
  const badCat = await callTool(token, 'update_transaction', { id: targetId, category: '没有这个分类' });
  const badAcc = await callTool(token, 'update_transaction', { id: targetId, account: '没有这个账户' });
  const stillRow = one(db, 'SELECT account_id FROM transactions WHERE id = ?', targetId);
  check('改单笔传了不存在的分类 / 账户：报错且原值不变',
    badCat.isError && badCat.data?.code === 'invalid_request' && badAcc.isError && badAcc.data?.code === 'account_not_found'
      && Number(stillRow.account_id) === Number(upRow.account_id),
    `${badCat.text.slice(0, 80)} | ${badAcc.text.slice(0, 80)}`);
  const listedMiss = await callTool(token, 'list_transactions', { account: '没有这个账户' });
  check('list_transactions 账户名对不上返回空列表（不当成不筛）',
    !listedMiss.isError && listedMiss.data?.total === 0 && listedMiss.data?.transactions?.length === 0, listedMiss.text.slice(0, 160));
  const removed = await callTool(token, 'delete_transaction', { id: targetId });
  const goneRow = one(db, 'SELECT deleted_at FROM transactions WHERE id = ?', targetId);
  check('delete_transaction 软删成功', !removed.isError && removed.data?.deleted === true && !!goneRow?.deleted_at, removed.text.slice(0, 120));
  const removedAgain = await callTool(token, 'delete_transaction', { id: targetId });
  check('重复删除同一笔：报 not_found', removedAgain.isError && removedAgain.data?.code === 'not_found', removedAgain.text.slice(0, 160));

  // REST 侧的幂等键走 HTTP 头；结构化错误带 code
  const restKey = 'rest-idem-' + Date.now();
  const restPost = (key, amount) => fetch(new URL('/api/open/transactions', BASE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'Idempotency-Key': key },
    body: JSON.stringify({ type: 'expense', amount, account: '现金', note: 'REST 幂等键' }),
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => ({})) }));
  const r1 = await restPost(restKey, 5);
  const r2 = await restPost(restKey, 5);
  check('REST 幂等键（HTTP 头）：重试只记一笔',
    r1.status === 200 && r2.status === 200 && r1.json.id === r2.json.id && r2.json.replayed === true
      && count("SELECT COUNT(*) AS c FROM transactions WHERE note = 'REST 幂等键'") === 1,
    `${r1.json.id} / ${r2.json.id} replayed=${r2.json.replayed}`);
  const r3 = await restPost(restKey, 9);
  check('REST 幂等键配另一份请求：409 且带 code',
    r3.status === 409 && r3.json.code === 'idempotency_conflict', `HTTP ${r3.status} ${JSON.stringify(r3.json).slice(0, 140)}`);

  /* ------------------------------- 只读令牌 ------------------------------- */
  // 只用来查账的智能体给只读令牌：写请求一律拒绝，MCP 里也只看得到只读工具
  const roToken = tokenOf((await admin.post('/settings/api-tokens', { name: 'mcp-readonly', scope: 'read' })).text);
  const roNote = '只读令牌写入';
  const roCount = () => count('SELECT COUNT(*) AS c FROM transactions WHERE note = ?', roNote);
  const roWrite = await fetch(new URL('/api/open/transactions', BASE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${roToken}` },
    body: JSON.stringify({ type: 'expense', amount: 1, account: '现金', note: roNote }),
  });
  const roWriteJson = await roWrite.json().catch(() => ({}));
  check('只读令牌 REST 写入被拒（403 + forbidden）且没入库',
    !!roToken && roWrite.status === 403 && roWriteJson.code === 'forbidden' && roCount() === 0,
    `HTTP ${roWrite.status} ${JSON.stringify(roWriteJson).slice(0, 140)}`);
  const roRead = await fetch(new URL('/api/open/transactions?limit=1', BASE), { headers: { authorization: `Bearer ${roToken}` } });
  check('只读令牌可以查账', roRead.status === 200 && (await roRead.json().catch(() => ({}))).ok === true, `HTTP ${roRead.status}`);
  const roTools = (await rpc(roToken, 'tools/list', {})).body?.result?.tools?.map((t) => t.name) || [];
  check('只读令牌的 MCP 只看得到只读工具',
    roTools.length > 0 && !roTools.includes('record_transaction') && !roTools.includes('delete_transaction')
      && roTools.every((n) => ['ping', 'list_recent_transactions', 'list_transactions', 'get_transaction', 'list_accounts', 'list_categories', 'list_budgets', 'list_recurring', 'list_subscriptions', 'list_goals', 'list_debts', 'list_changes'].includes(n)),
    roTools.join(', ') || '（空）');
  const roCall = await callTool(roToken, 'record_transaction', { type: 'expense', amount: 1, account: '现金', note: roNote });
  check('只读令牌调用写工具被拒且没入库',
    (!!roCall.body?.error || roCall.isError) && roCount() === 0,
    `HTTP ${roCall.status} ${JSON.stringify(roCall.body?.error || roCall.text).slice(0, 160)}`);

  /* --------------------------- 批量记账 --------------------------- */
  const multiNote = 'MCP 批量记账';
  const multiCount = () => count('SELECT COUNT(*) AS c FROM transactions WHERE note LIKE ?', multiNote + '%');
  const multiRes = await callTool(token, 'record_transactions', {
    idempotency_key: 'mcp-batch-' + Date.now(),
    items: [
      { type: 'expense', amount: 10, account: '现金', note: multiNote + 'A', date: localDate() },
      { type: 'expense', amount: 20, account: '现金', note: multiNote + 'B', date: '2026-13-45' },
      { type: 'income', amount: 30, account: '现金', note: multiNote + 'C', date: localDate() },
    ],
  });
  check('批量记账：2 笔成功、非法日期那笔失败且下标对得上',
    !multiRes.isError && multiRes.data?.created === 2 && multiRes.data?.items?.length === 2
      && multiRes.data?.errors?.length === 1 && multiRes.data.errors[0].index === 1
      && multiCount() === 2,
    multiRes.text.slice(0, 220));
  const replayKey = 'mcp-batch-replay-' + Date.now();
  const multiReplay = await callTool(token, 'record_transactions', {
    idempotency_key: replayKey,
    items: [{ type: 'expense', amount: 11, account: '现金', note: multiNote + 'D', date: localDate() }],
  });
  const multiAgain = await callTool(token, 'record_transactions', {
    idempotency_key: replayKey,
    items: [{ type: 'expense', amount: 11, account: '现金', note: multiNote + 'D', date: localDate() }],
  });
  check('批量记账带幂等键重试：原样回放、不重复入库',
    !multiReplay.isError && !multiAgain.isError && multiAgain.data?.replayed === true && multiCount() === 3,
    `replayed=${multiAgain.data?.replayed} 共 ${multiCount()} 笔`);
  const tooMany = await callTool(token, 'record_transactions', {
    items: Array.from({ length: 201 }, (_, i) => ({ type: 'expense', amount: 1, account: '现金', note: multiNote + 'X' + i })),
  });
  check('一次超过 200 笔被拒且一笔都没入库',
    tooMany.isError && /最多 200 笔/.test(tooMany.text) && multiCount() === 3, tooMany.text.slice(0, 160));

  /* --------------------------- 账户管理 --------------------------- */
  const createdAcc = await callTool(token, 'create_account', {
    name: 'MCP 新账户', type: 'credit', icon: '💳', initial_balance: '-500', credit_limit: '20000', bill_day: 5,
  });
  const accId = createdAcc.data?.id;
  check('create_account：建出账户并返回详情',
    !createdAcc.isError && !!accId && createdAcc.data?.type === 'credit' && createdAcc.data?.balance === -500
      && createdAcc.data?.credit_limit === 20000,
    createdAcc.text.slice(0, 200));
  // PATCH 语义：只改名称，额度 / 账单日 / 期初余额都得保持原值
  const patched = await callTool(token, 'update_account', { id: accId, name: 'MCP 改名账户' });
  check('update_account：只覆盖传了的字段',
    !patched.isError && patched.data?.name === 'MCP 改名账户' && patched.data?.credit_limit === 20000
      && patched.data?.initial_balance === -500 && patched.data?.type === 'credit',
    patched.text.slice(0, 200));
  // adjust_account_balance 已从 MCP 收回（2026-12-22 用户拍板）：它能改账面余额且不进收支统计，交给智能体风险最高。
  // 开放 API 的 REST 端点 POST /api/open/accounts/:id/adjust 仍然保留（本套件后面单独验）
  const namesNow = (await rpc(token, 'tools/list', {})).body?.result?.tools?.map((t) => t.name) || [];
  check('adjust_account_balance 不再暴露给 MCP', !namesNow.includes('adjust_account_balance'), namesNow.join(','));
  const adjustGone = await callTool(token, 'adjust_account_balance', { id: accId, actual_balance: '-300' });
  check('调用已收回的工具被拒且不写调整流水',
    (adjustGone.body?.error != null || adjustGone.isError === true)
      && count("SELECT COUNT(*) AS c FROM transactions WHERE type = 'adjust' AND account_id = ?", accId) === 0,
    JSON.stringify(adjustGone.body).slice(0, 200));
  const archived = await callTool(token, 'archive_account', { id: accId });
  const listedAfterArchive = await callTool(token, 'list_accounts', {});
  check('archive_account：停用后不在账户列表里',
    !archived.isError && archived.data?.is_archived === true
      && !(listedAfterArchive.data || []).some((a) => Number(a.id) === Number(accId)),
    archived.text.slice(0, 160));
  const accRestored = await callTool(token, 'archive_account', { id: accId, restore: true });
  check('archive_account restore=true：恢复', !accRestored.isError && accRestored.data?.is_archived === false, accRestored.text.slice(0, 160));

  /* --------------------------- 账单文件导入 --------------------------- */
  const importCsv = [
    '交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号',
    '2026-07-01 10:00:00,餐饮美食,导入测试小店,午饭,支出,25.00,现金,支付成功,IMP1',
    '2026-07-02 10:00:00,餐饮美食,导入测试小店,晚饭,支出,35.00,现金,支付成功,IMP2',
  ].join('\n');
  const importUrl = 'data:text/csv;base64,' + Buffer.from(importCsv, 'utf8').toString('base64');
  const importedCount = () => count("SELECT COUNT(*) AS c FROM transactions WHERE merchant = '导入测试小店'");
  const impPreview = await callTool(token, 'import_bill', { file: importUrl, file_name: 'mcp-import.csv' });
  check('import_bill 预览：解析出 2 笔并给令牌',
    !impPreview.isError && impPreview.data?.confirmed === false && impPreview.data?.count === 2
      && !!impPreview.data?.token && impPreview.data?.sample?.length === 2 && impPreview.data.sample[0].amount === 25,
    impPreview.text.slice(0, 220));
  const impNoToken = await callTool(token, 'import_bill', { confirm: true });
  check('import_bill 不带令牌直接确认被拒且没入库',
    impNoToken.isError && /token/.test(impNoToken.text) && importedCount() === 0, impNoToken.text.slice(0, 160));
  const impCommit = await callTool(token, 'import_bill', { confirm: true, token: impPreview.data?.token });
  check('import_bill 带令牌确认：2 笔入库',
    !impCommit.isError && impCommit.data?.confirmed === true && impCommit.data?.imported === 2 && importedCount() === 2,
    impCommit.text.slice(0, 220));
  const impAgain = await callTool(token, 'import_bill', { confirm: true, token: impPreview.data?.token });
  check('预览令牌只能用一次：重复确认被拒',
    impAgain.isError && /过期/.test(impAgain.text) && importedCount() === 2, impAgain.text.slice(0, 160));

  /* --------------------------- 预算 / 周期账单 / 订阅 --------------------------- */
  const budget = await callTool(token, 'create_budget', { name: 'MCP 预算', amount: '2000', scope: 'category', category: '餐饮' });
  check('create_budget：按分类建预算',
    !budget.isError && !!budget.data?.id && budget.data?.name === 'MCP 预算', budget.text.slice(0, 160));
  const budgets = await callTool(token, 'list_budgets', {});
  check('list_budgets：能查到刚建的预算',
    !budgets.isError && (budgets.data || []).some((b) => Number(b.id) === Number(budget.data?.id) && b.category === '餐饮'),
    budgets.text.slice(0, 200));
  const badBudget = await callTool(token, 'create_budget', { name: '缺分类', amount: '100', scope: 'category' });
  check('create_budget：选了按分类却没给分类被拒', badBudget.isError && /分类/.test(badBudget.text), badBudget.text.slice(0, 160));

  const recRule = await callTool(token, 'create_recurring', {
    name: 'MCP 房租', frequency: 'monthly', interval_n: 1,
    items: [{ type: 'expense', amount: '3500', category: '居住/房租', account: '现金' }],
  });
  check('create_recurring：默认仅提醒、明细带账户',
    !recRule.isError && !!recRule.data?.id && recRule.data?.auto_post === false, recRule.text.slice(0, 200));
  const recRules = await callTool(token, 'list_recurring', {});
  check('list_recurring：能查到规则与明细',
    !recRules.isError && (recRules.data || []).some((r) => Number(r.id) === Number(recRule.data?.id) && r.items?.[0]?.account === '现金'),
    recRules.text.slice(0, 220));
  const badRec = await callTool(token, 'create_recurring', { name: '缺账户', items: [{ type: 'expense', amount: '10' }] });
  // 账户在工具 schema 里就是必填：缺了会在参数校验阶段被拒（JSON-RPC 错误），规则一条都不会建
  check('create_recurring：明细没账户被拒',
    (!!badRec.body?.error || badRec.isError) && /account|账户/.test(JSON.stringify(badRec.body?.error || badRec.text))
      && count('SELECT COUNT(*) AS c FROM recurring_rules WHERE name = ?', '缺账户') === 0,
    badRec.text.slice(0, 160));

  const sub = await callTool(token, 'create_subscription', { name: 'MCP 订阅', amount: '45', cycle: 'monthly', account: '现金' });
  check('create_subscription：默认不自动扣费',
    !sub.isError && !!sub.data?.id && sub.data?.auto_renew === false && sub.data?.amount === 45, sub.text.slice(0, 200));
  const subsList = await callTool(token, 'list_subscriptions', {});
  check('list_subscriptions：能查到订阅与月成本',
    !subsList.isError && (subsList.data || []).some((s) => Number(s.id) === Number(sub.data?.id) && s.monthly_cost === 45),
    subsList.text.slice(0, 220));
  // auto_renew 已从 MCP 入参里去掉（到期自动扣费只能在网页端开，智能体建错撤不回来）：传了也不生效
  const badSub = await callTool(token, 'create_subscription', { name: '自动扣费缺账户', amount: '10', auto_renew: true });
  const badSubRow = one(db, 'SELECT auto_renew FROM subscriptions WHERE name = ?', '自动扣费缺账户');
  check('create_subscription：传 auto_renew 也不会建出自动扣费的订阅',
    !badSubRow || Number(badSubRow.auto_renew) === 0, JSON.stringify(badSub.data || badSub.text).slice(0, 160));

  /* --------------------------- 储蓄目标 / 借贷台账 --------------------------- */
  const goal = await callTool(token, 'create_goal', { name: 'MCP 目标', target_amount: '5000', saved_amount: '1000' });
  check('create_goal：建目标（已存 1000）',
    !goal.isError && !!goal.data?.id && goal.data?.name === 'MCP 目标', goal.text.slice(0, 160));
  const dep = await callTool(token, 'deposit_goal', { id: goal.data?.id, amount: '500' });
  const goals = await callTool(token, 'list_goals', {});
  check('deposit_goal：只改进度（默认不生成流水）',
    !dep.isError && dep.data?.saved === 1500
      && (goals.data || []).some((g) => Number(g.id) === Number(goal.data?.id) && g.saved === 1500 && g.remain === 3500),
    dep.text.slice(0, 160));
  const overWithdraw = await callTool(token, 'deposit_goal', { id: goal.data?.id, amount: '-99999' });
  check('deposit_goal：取出超过已存被拒', overWithdraw.isError && /取出/.test(overWithdraw.text), overWithdraw.text.slice(0, 160));

  /* --------------------------- 改 / 删（2026-12-22 补齐） --------------------------- */
  // 预算 / 周期账单 / 订阅 / 储蓄目标原来只有「读 + 建」，AI 建错一条只能人工去网页改。
  // 这 10 次调用单独用一个新令牌：主令牌每分钟 120 次的额度已经被前面的断言用得差不多，
  // 再加 10 次会把后面的断言全打成 429。
  // 储蓄目标用**新建的**一个来改与删：后面还有一条断言要往最早那个目标里存钱。
  const token2 = tokenOf((await admin.post('/settings/api-tokens', { name: 'mcp-update-check' })).text);
  check('为改 / 删工具另签一个令牌', !!token2);
  const updBudget = await callTool(token2, 'update_budget', { id: budget.data?.id, name: 'MCP 预算（改）', amount: '2500' });
  const budgetRow = one(db, 'SELECT name, amount_cents, scope, category_id FROM budgets WHERE id = ?', budget.data?.id);
  check('update_budget：改名与额度，范围与分类保持原值',
    !updBudget.isError && updBudget.data?.name === 'MCP 预算（改）'
      && budgetRow?.name === 'MCP 预算（改）' && Number(budgetRow?.amount_cents) === 250000
      && budgetRow?.scope === 'category' && !!budgetRow?.category_id,
    updBudget.text.slice(0, 200));
  const delBudget = await callTool(token2, 'delete_budget', { id: budget.data?.id });
  check('delete_budget：删掉后库里没有',
    !delBudget.isError && delBudget.data?.deleted === true && count('SELECT COUNT(*) AS c FROM budgets WHERE id = ?', budget.data?.id) === 0,
    delBudget.text.slice(0, 200));
  const delBudgetAgain = await callTool(token2, 'delete_budget', { id: budget.data?.id });
  check('delete_budget：重复删报不存在', delBudgetAgain.isError && /不存在/.test(delBudgetAgain.text), delBudgetAgain.text.slice(0, 160));

  const updRec = await callTool(token2, 'update_recurring', { id: recRule.data?.id, name: 'MCP 房租（改）' });
  const recRow = one(db, 'SELECT name, frequency, auto_post, payload FROM recurring_rules WHERE id = ?', recRule.data?.id);
  const recItems = (() => { try { return JSON.parse(String(recRow?.payload || '{}')).items || []; } catch { return []; } })();
  check('update_recurring：只改名称，频率 / 自动记账 / 明细保持原值',
    !updRec.isError && recRow?.name === 'MCP 房租（改）' && recRow?.frequency === 'monthly'
      && Number(recRow?.auto_post) === 0 && recItems.length === 1 && Number(recItems[0]?.amount_cents) === 350000,
    updRec.text.slice(0, 200));
  const delRec = await callTool(token2, 'delete_recurring', { id: recRule.data?.id });
  check('delete_recurring：删掉后库里没有',
    !delRec.isError && delRec.data?.deleted === true && count('SELECT COUNT(*) AS c FROM recurring_rules WHERE id = ?', recRule.data?.id) === 0,
    delRec.text.slice(0, 200));

  const updSub = await callTool(token2, 'update_subscription', { id: sub.data?.id, amount: '60' });
  const subRow = one(db, 'SELECT amount_cents, auto_renew, cycle, status FROM subscriptions WHERE id = ?', sub.data?.id);
  check('update_subscription：只改金额，周期 / 状态 / 自动扣费保持原值',
    !updSub.isError && Number(subRow?.amount_cents) === 6000 && subRow?.cycle === 'monthly'
      && subRow?.status === 'active' && Number(subRow?.auto_renew) === 0,
    updSub.text.slice(0, 200));
  const delSub = await callTool(token2, 'delete_subscription', { id: sub.data?.id });
  check('delete_subscription：删掉后库里没有',
    !delSub.isError && delSub.data?.deleted === true && count('SELECT COUNT(*) AS c FROM subscriptions WHERE id = ?', sub.data?.id) === 0,
    delSub.text.slice(0, 200));

  const throwaway = await callTool(token2, 'create_goal', { name: 'MCP 待删目标', target_amount: '3000', saved_amount: '500' });
  const updGoal = await callTool(token2, 'update_goal', { id: throwaway.data?.id, target_amount: '8000' });
  const goalRow = one(db, 'SELECT target_cents, saved_cents, status FROM goals WHERE id = ?', throwaway.data?.id);
  check('update_goal：只改目标金额，已存与状态保持原值',
    !updGoal.isError && Number(goalRow?.target_cents) === 800000 && Number(goalRow?.saved_cents) === 50000 && goalRow?.status === 'active',
    updGoal.text.slice(0, 200));
  const delGoal = await callTool(token2, 'delete_goal', { id: throwaway.data?.id });
  check('delete_goal：删掉后库里没有',
    !delGoal.isError && delGoal.data?.deleted === true && count('SELECT COUNT(*) AS c FROM goals WHERE id = ?', throwaway.data?.id) === 0,
    delGoal.text.slice(0, 200));

  // 借贷：借出要走 REST（MCP 的 record_transaction 只允许收 / 支 / 转账三种类型），内核会自动同步台账
  const lendRes = await fetch(new URL('/api/open/transactions', BASE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ type: 'lend', amount: 1000, account: '现金', merchant: 'MCP 借款对象', note: 'MCP 借出' }),
  });
  await lendRes.text();
  const debts = await callTool(token, 'list_debts', {});
  const myDebt = (debts.data || []).find((d) => d.counterparty === 'MCP 借款对象' && d.direction === 'receivable');
  check('list_debts：借出后自动出现在台账里',
    lendRes.status === 200 && !!myDebt && myDebt.balance === 1000, debts.text.slice(0, 200));
  const settled = await callTool(token, 'settle_debt', { id: myDebt?.id, amount: '400', account: '现金' });
  check('settle_debt：部分核销后台账余额减少',
    !settled.isError && settled.data?.amount === 400 && settled.data?.balance === 600, settled.text.slice(0, 200));
  const overSettle = await callTool(token, 'settle_debt', { id: myDebt?.id, amount: '99999' });
  check('settle_debt：超过未结余额被拒', overSettle.isError && /超过未结余额/.test(overSettle.text), overSettle.text.slice(0, 160));

  /* --------------------------- 审计修复的回归 --------------------------- */
  // 核销 / 存入现在有幂等保护：超时重试不会重复核销
  const settleKey = 'settle-idem-' + Date.now();
  const s1 = await callTool(token, 'settle_debt', { id: myDebt?.id, amount: '100', account: '现金', idempotency_key: settleKey });
  const s2 = await callTool(token, 'settle_debt', { id: myDebt?.id, amount: '100', account: '现金', idempotency_key: settleKey });
  check('settle_debt 带幂等键重试：只核销一次',
    !s1.isError && !s2.isError && s2.data?.replayed === true && s2.data?.balance === s1.data?.balance,
    `${s1.data?.balance} / ${s2.data?.balance} replayed=${s2.data?.replayed}`);
  const goal2 = await callTool(token, 'create_goal', { name: 'MCP 目标2', target_amount: '100', target_date: '2027-01-01' });
  check('create_goal 的 target_date 现在能传真实日期', !goal2.isError && !!goal2.data?.id, goal2.text.slice(0, 160));
  const badAccSettle = await callTool(token, 'settle_debt', { id: myDebt?.id, amount: '1', account: '没有这个账户' });
  check('settle_debt 账户名不存在：报错而不是悄悄换成台账上的账户',
    badAccSettle.isError && badAccSettle.data?.code === 'account_not_found', badAccSettle.text.slice(0, 160));
  const noCreate = await callTool(token, 'record_transactions', {
    auto_create_account: false,
    items: [{ type: 'expense', amount: 1, account: '批量不该建的账户', note: 'MCP 批量不建户' }],
  });
  check('批量记账 auto_create_account=false：账户不存在的那笔失败、不建账户',
    !noCreate.isError && noCreate.data?.created === 0 && noCreate.data?.errors?.length === 1
      && !one(db, "SELECT id FROM accounts WHERE name = '批量不该建的账户'"),
    noCreate.text.slice(0, 200));
  const badRecAmount = await callTool(token, 'create_recurring', { name: '金额非法', items: [{ type: 'expense', amount: '-5', account: '现金' }] });
  check('create_recurring 明细金额非法：报错而不是静默丢项', badRecAmount.isError && /金额无效/.test(badRecAmount.text), badRecAmount.text.slice(0, 160));
  const restDeposit = await fetch(new URL(`/api/open/goals/${goal.data?.id}/deposit`, BASE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ amount: '10' }),
  });
  const restDepositJson = await restDeposit.json().catch(() => ({}));
  check('REST 存储蓄目标路由可达（id 正则已修）',
    restDeposit.status === 200 && restDepositJson.ok === true && restDepositJson.saved === 1510,
    `HTTP ${restDeposit.status} ${JSON.stringify(restDepositJson).slice(0, 140)}`);
  const restAcc = await fetch(new URL('/api/open/accounts', BASE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: 'MCP 字符串false', type: 'other', include_in_net: 'false' }),
  });
  const restAccJson = await restAcc.json().catch(() => ({}));
  check('REST 传字符串 "false" 不再被当成真（不计入净资产）',
    restAcc.status === 200 && restAccJson.account?.include_in_net === false,
    `HTTP ${restAcc.status} ${JSON.stringify(restAccJson).slice(0, 140)}`);

  /* --------------------------- 附件 / 变更轮询 --------------------------- */
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGA60e6kgAAAABJRU5ErkJggg==';
  const targetTxn = await callTool(token, 'record_transaction', { type: 'expense', amount: 3.5, account: '现金', note: 'MCP 挂图' });
  const attached = await callTool(token, 'attach_image', { txn_id: targetTxn.data?.id, image: tinyPng, file_name: 'receipt.png' });
  const attRow = one(db, 'SELECT txn_id, mime FROM attachments WHERE id = ?', attached.data?.id);
  check('attach_image：图片落盘并挂到流水上',
    !attached.isError && !!attached.data?.id && Number(attRow?.txn_id) === Number(targetTxn.data?.id) && attRow?.mime === 'image/png',
    attached.text.slice(0, 160));
  const badImage = await callTool(token, 'attach_image', { txn_id: targetTxn.data?.id, image: 'data:text/plain;base64,aGk=' });
  check('attach_image：非图片被拒', badImage.isError && /图片/.test(badImage.text), badImage.text.slice(0, 160));

  // 签名链接绑定签发时的账本与用户：原图能看；把 l / u 改掉就取不到（原来谁拿到链接都能看）
  {
    const signed = String(attached.data?.path || '');
    // 响应体要读掉：全局 fetch + 进程末尾 process.exit() 在 Windows 上会触发 libuv 断言，把全绿判成红
    const statusOf = async (url) => {
      const r = await fetch(new URL(url, BASE));
      await r.arrayBuffer();
      return r.status;
    };
    const okStatus = await statusOf(signed);
    check('签名链接带上签发时的账本与用户（l / u）', /[?&]l=\d+/.test(signed) && /[?&]u=\d+/.test(signed), signed.slice(0, 140));
    check('签名链接本身能取到原图（不带会话）', okStatus === 200, `HTTP ${okStatus}`);
    const uTampered = await statusOf(signed.replace(/([?&]u=)\d+/, '$1999999'));
    const lTampered = await statusOf(signed.replace(/([?&]l=)\d+/, '$1999999'));
    check('把签名链接里的用户 / 账本改掉就取不到（签名覆盖它们）',
      [401, 403].includes(uTampered) && [401, 403].includes(lTampered), `改 u → ${uTampered}，改 l → ${lTampered}`);
    const noScope = signed.replace(/&l=\d+/, '').replace(/&u=\d+/, '');
    const legacyStatus = await statusOf(noScope);
    check('去掉 l / u 的链接（新签名口径下）同样取不到', [401, 403].includes(legacyStatus), `HTTP ${legacyStatus}`);
  }

  const firstChanges = await callTool(token, 'list_changes', {});
  const cursor = firstChanges.data?.cursor;
  check('list_changes：首次调用给出改动与游标',
    !firstChanges.isError && Array.isArray(firstChanges.data?.changes) && !!cursor
      && firstChanges.data.changes.some((c) => Number(c.id) === Number(targetTxn.data?.id) && c.deleted === false),
    firstChanges.text.slice(0, 200));
  await callTool(token, 'update_transaction', { id: targetTxn.data?.id, amount: 4.5 });
  const secondChanges = await callTool(token, 'list_changes', { cursor });
  check('list_changes：带游标只返回之后的改动（更新）',
    !secondChanges.isError && (secondChanges.data?.changes || []).some((c) => Number(c.id) === Number(targetTxn.data?.id) && c.amount === 4.5)
      && !!secondChanges.data?.cursor,
    secondChanges.text.slice(0, 200));
  await callTool(token, 'delete_transaction', { id: targetTxn.data?.id });
  const thirdChanges = await callTool(token, 'list_changes', { cursor: secondChanges.data?.cursor });
  check('list_changes：删除也出现在变更里',
    !thirdChanges.isError && (thirdChanges.data?.changes || []).some((c) => Number(c.id) === Number(targetTxn.data?.id) && c.deleted === true),
    thirdChanges.text.slice(0, 200));

  /* ------------------------------- 无状态约定 ------------------------------- */
  for (const method of ['GET', 'DELETE']) {
    const res = await fetch(new URL('/api/open/mcp', BASE), {
      method, headers: { accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    });
    await res.text();
    check(`${method} /api/open/mcp 按无状态约定回 405`, res.status === 405, `HTTP ${res.status}`);
  }

  /* --------------------------- 批量与长连接一律拒绝 --------------------------- */
  // 批量：一个数组里两条 record_transaction，限流只算一次请求 → 直接拒，库里一笔都不能多
  const batchNote = 'MCP 批量绕过';
  const batchBefore = count('SELECT COUNT(*) AS c FROM transactions WHERE note = ?', batchNote);
  const batchRes = await fetch(new URL('/api/open/mcp', BASE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify([
      { jsonrpc: '2.0', id: 9001, method: 'tools/call', params: { name: 'record_transaction', arguments: { type: 'expense', amount: 1, account: '现金', note: batchNote } } },
      { jsonrpc: '2.0', id: 9002, method: 'tools/call', params: { name: 'record_transaction', arguments: { type: 'expense', amount: 2, account: '现金', note: batchNote } } },
    ]),
  });
  const batchBody = await batchRes.json().catch(() => null);
  check('批量请求被拒（400 + JSON-RPC 错误）且一笔都没入库',
    batchRes.status === 400 && batchBody?.error?.code === -32600
      && count('SELECT COUNT(*) AS c FROM transactions WHERE note = ?', batchNote) === batchBefore,
    `HTTP ${batchRes.status} ${JSON.stringify(batchBody)}`);

  // 订阅流：会开出一条不关闭的 SSE 长连接；请求方法在 body 或 Mcp-Method 头里都要拦
  const listen = await rpc(token, 'subscriptions/listen', { toolsListChanged: true });
  check('subscriptions/listen 被拒', listen.status === 400 && listen.body?.error?.code === -32600, `HTTP ${listen.status} ${JSON.stringify(listen.body)}`);
  const listenHdr = await fetch(new URL('/api/open/mcp', BASE), {
    method: 'POST',
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9003, method: 'subscriptions/listen', params: { _meta: { toolsListChanged: true } } }),
  });
  const listenHdrBody = await listenHdr.json().catch(() => null);
  check('subscriptions/listen（方法在请求头里）同样被拒', listenHdr.status === 400 && listenHdrBody?.error?.code === -32600,
    `HTTP ${listenHdr.status} ${JSON.stringify(listenHdrBody)}`);

  // 请求体不是 JSON-RPC 对象（JSON 标量）：回 400 + 解析错误，而不是落到全局错误处理变成 500
  const scalar = await fetch(new URL('/api/open/mcp', BASE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: '"just-a-string"',
  });
  const scalarBody = await scalar.json().catch(() => null);
  check('请求体是 JSON 标量 → 400 + JSON-RPC 解析错误', scalar.status === 400 && scalarBody?.error?.code === -32700,
    `HTTP ${scalar.status} ${JSON.stringify(scalarBody)}`);

  /* --------------------------- 大请求体只在鉴权之后解析 --------------------------- */
  // 不带令牌发 31MB（超过全局 30MB 上限）：应当被 401 拒绝，而不是先完整读入解析再说 413（限流在鉴权之后，拦不住这种请求）
  let noAuthBig;
  try {
    const r = await fetch(new URL('/api/open/mcp', BASE), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: Buffer.alloc(31 * 1024 * 1024, 0x20),
    });
    noAuthBig = r.status;
    await r.text();
  } catch (e) { noAuthBig = `fetch 失败：${e.message}`; }
  check('不带令牌的大请求体在解析前就被拒（401）', noAuthBig === 401, String(noAuthBig));
  // 带令牌超过 72MB：413 + JSON-RPC 错误（上限从 64MB 提到 72MB：6 张 8MB 截图的 base64 加包装会超过 64MB）
  const tooBig = await fetch(new URL('/api/open/mcp', BASE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: Buffer.alloc(73 * 1024 * 1024, 0x20),
  });
  const tooBigBody = await tooBig.json().catch(() => null);
  check('带令牌的请求体超过 72MB → 413 + JSON-RPC 错误', tooBig.status === 413 && tooBigBody?.error?.code === -32600,
    `HTTP ${tooBig.status} ${JSON.stringify(tooBigBody)}`);

  /* --------------------------- 单次识别条数上限与币种白名单 --------------------------- */
  // 限流按请求计数：一次识别写上百笔的话，120 次 / 分钟这道闸等于没有
  const capText = Array.from({ length: 51 }, (_, i) => `Cap${i} 午饭 ${i + 1}.5 元`).join('\n');
  const capRes = await callTool(token, 'recognize_bill', { text: capText });
  check('一次识别超过 50 笔被拒且不入库',
    capRes.isError && /一次最多识别 50 笔/.test(capRes.text) && count("SELECT COUNT(*) AS c FROM transactions WHERE note LIKE 'Cap% 午饭%'") === 0,
    capRes.text.slice(0, 120));
  const badCur = await callTool(token, 'record_transaction', { type: 'expense', amount: 1, account: '现金', currency: "US';--", note: 'MCP 非法币种' });
  check('币种不是合法代码时返回工具错误且不入库',
    badCur.isError && /币种代码/.test(badCur.text) && count('SELECT COUNT(*) AS c FROM transactions WHERE note = ?', 'MCP 非法币种') === 0,
    badCur.text.slice(0, 120));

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

  // 白名单是「只允许勾选的」：目录里新增的工具不会自动进已保存的白名单，所以设置页必须点名「没勾的工具」，
  // 否则线上助手比代码少几个工具也没人知道（2026-12-24 实测：线上白名单是 12-19 存的，今天新增的 8 个工具一直没生效）
  const driftPage = await admin.get('/settings');
  check('设置页点名「没勾的工具」（白名单与工具目录的漂移要看得见）',
    driftPage.status === 200 && driftPage.text.includes('个工具没勾') && driftPage.text.includes('list_transactions'),
    `HTTP ${driftPage.status}`);

  const driftAll = describeAllowedTools('');
  const driftStale = describeAllowedTools('ping,已下线的工具');
  const driftNone = describeAllowedTools('none');
  check('describeAllowedTools：未设置 = 全开且无漂移',
    driftAll.isAll && driftAll.enabled.length === TOOLS.length && !driftAll.unknown.length && !driftAll.disabled.length);
  check('describeAllowedTools：清单里的未知名字与没勾的工具都被点名',
    driftStale.unknown.join(',') === '已下线的工具' && driftStale.enabled.join(',') === 'ping'
      && driftStale.disabled.length === TOOLS.length - 1,
    `unknown=${driftStale.unknown.join(',')} disabled=${driftStale.disabled.length}`);
  check('describeAllowedTools：全部禁用不算漂移（有意为之）',
    driftNone.isNone && !driftNone.enabled.length && !driftNone.unknown.length && !driftNone.disabled.length);

  // 被去掉的工具：拿会入库的 recognize_bill 试，报错之外还要确认库里没有多出流水（= 真的没执行）
  const beforeDropped = aiTxnCount();
  const dropped = await callTool(token, 'recognize_bill', { text: '星巴克咖啡 35 元', confirm: true });
  check('调用被去掉的工具 → 报错且没有执行',
    (!!dropped.body?.error || dropped.isError) && aiTxnCount() === beforeDropped,
    `HTTP ${dropped.status} ${JSON.stringify(dropped.body?.error || dropped.text).slice(0, 160)}`);

  await saveMcp({ 'mcp.enabled': '1', 'mcp.tools': [] });
  const noneRes = await rpc(token, 'tools/list', {});
  check('一个都不勾 → tools/list 返回空数组（不是错误）',
    !noneRes.body?.error && Array.isArray(noneRes.body?.result?.tools) && noneRes.body.result.tools.length === 0,
    JSON.stringify(noneRes.body).slice(0, 160));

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
  check('重新打开 → 恢复全部工具',
    restored.length === TOOLS.length && TOOLS.every((n) => restored.includes(n)), restored.join(', ') || '（空）');

  const settingsPage = await admin.get('/settings');
  check('设置页含「MCP 接入」标签与 id="mcp" 卡片',
    settingsPage.status === 200 && settingsPage.text.includes('>MCP 接入</a>') && settingsPage.text.includes('id="mcp"'),
    `HTTP ${settingsPage.status}`);

  /* --------------------------- REST 侧三个端点直测 --------------------------- */
  // record_transactions / import_bill / list_changes 与 REST 的这三个端点共用内核，但 REST 这一层
  // （参数校验、错误码、响应体形状、幂等头）从来没被直测过 —— 只测 MCP 等于漏了外部脚本走的这条路。
  // 单独签发令牌：开放 API 限流按令牌 120 次/分，这一段十几二十次调用跟 MCP 那条令牌抢额度会把后段挤成 429。
  const restToken = tokenOf((await admin.post('/settings/api-tokens', { name: 'rest-direct-check' })).text);
  check('为 REST 直测单独签发令牌（限流按令牌计数，不跟 MCP 那条令牌抢额度）', !!restToken);
  const restCall = (p, body, headers = {}) => fetch(new URL(p, BASE), {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      authorization: `Bearer ${restToken}`,
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));

  /* ① POST /api/open/transactions/batch */
  {
    const before = count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'api_open'");
    const okBatch = await restCall('/api/open/transactions/batch', {
      items: [
        { type: 'expense', amount: 12.5, account: '现金', merchant: '批量直测-1', txn_date: '2026-03-01' },
        { type: 'income', amount: 88, account: '现金', merchant: '批量直测-2', txn_date: '2026-03-02' },
      ],
    });
    const b = okBatch.json || {};
    check('POST /transactions/batch：两笔都入库，回 created 与每笔的 index / id',
      okBatch.status === 200 && b.ok === true && b.created === 2 && Array.isArray(b.items) && b.items.length === 2
        && b.items.every((it) => Number(it.id) > 0 && typeof it.index === 'number') && (b.errors || []).length === 0,
      `HTTP ${okBatch.status} ${JSON.stringify(b).slice(0, 200)}`);
    check('批量入库的流水 source 是 api_open（与 MCP 记入同一口径）',
      count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'api_open'") === before + 2);
    check('返回的下标按请求顺序（0,1）', (b.items || []).map((it) => it.index).join(',') === '0,1',
      (b.items || []).map((it) => it.index).join(','));

    // 幂等头：同一个键重放不重复写；同一个键换请求体要冲突
    const idemKey = 'batch-idem-' + crypto.randomBytes(6).toString('hex');
    const idemBody = { items: [{ type: 'expense', amount: 5, account: '现金', merchant: '批量幂等', txn_date: '2026-03-03' }] };
    const first = await restCall('/api/open/transactions/batch', idemBody, { 'Idempotency-Key': idemKey });
    const again = await restCall('/api/open/transactions/batch', idemBody, { 'Idempotency-Key': idemKey });
    check('带 Idempotency-Key 重放不重复入库（同一个 id + replayed 标记）',
      first.json?.created === 1 && again.json?.created === 1 && again.json?.replayed === true
        && first.json?.items?.[0]?.id === again.json?.items?.[0]?.id,
      `first=${JSON.stringify(first.json?.items)} again=${JSON.stringify(again.json?.items)} replayed=${again.json?.replayed}`);
    const conflict = await restCall('/api/open/transactions/batch',
      { items: [{ type: 'expense', amount: 6, account: '现金', txn_date: '2026-03-03' }] }, { 'Idempotency-Key': idemKey });
    check('同一个幂等键换请求体 → 409 idempotency_conflict',
      conflict.status === 409 && conflict.json?.code === 'idempotency_conflict', `HTTP ${conflict.status} ${JSON.stringify(conflict.json)}`);

    const empty = await restCall('/api/open/transactions/batch', { items: [] });
    check('items 为空 → 400 invalid_request',
      empty.status === 400 && empty.json?.code === 'invalid_request', `HTTP ${empty.status} ${JSON.stringify(empty.json)}`);
    const tooMany = await restCall('/api/open/transactions/batch', {
      items: Array.from({ length: 201 }, () => ({ type: 'expense', amount: 1, account: '现金', txn_date: '2026-03-04' })),
    });
    check('一次超过 200 笔 → 400 并提示分批',
      tooMany.status === 400 && String(tooMany.json?.error || '').includes('200'), `HTTP ${tooMany.status} ${JSON.stringify(tooMany.json)}`);
  }

  /* ② POST /api/open/import（预览 → 确认） */
  {
    const csvText = [
      '日期,收/支,金额,交易对方,收/付款方式,状态',
      '2026-04-01,支出,25.00,直测商户,直测支付宝,支付成功',
      '2026-04-02,收入,100.00,直测来源,直测支付宝,支付成功',
    ].join('\n');
    const dataUrl = 'data:text/csv;base64,' + Buffer.from(csvText, 'utf8').toString('base64');
    const beforeImport = count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'import'");

    const preview = await restCall('/api/open/import', { data_url: dataUrl, file_name: 'api-direct.csv' });
    const p = preview.json || {};
    check('POST /import（不带 confirm）只出预览：给 token 与笔数，不入库',
      preview.status === 200 && p.ok === true && p.confirmed === false && typeof p.token === 'string' && p.token.length > 0
        && p.count === 2 && typeof p.file_rows === 'number'
        && count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'import'") === beforeImport,
      `HTTP ${preview.status} ${JSON.stringify(p).slice(0, 220)}`);

    const noToken = await restCall('/api/open/import', { data_url: dataUrl, file_name: 'api-direct.csv', confirm: true });
    check('confirm=true 但不带 token → 400（没核对过的内容不能入库）',
      noToken.status === 400 && String(noToken.json?.error || '').includes('token'), `HTTP ${noToken.status} ${JSON.stringify(noToken.json)}`);

    const commit = await restCall('/api/open/import', { confirm: true, token: p.token });
    const c = commit.json || {};
    check('POST /import（confirm=true + token）按预览入库',
      commit.status === 200 && c.ok === true && c.confirmed === true && c.imported === 2,
      `HTTP ${commit.status} ${JSON.stringify(c).slice(0, 220)}`);
    check('导入的流水真的落库（source=import）',
      count("SELECT COUNT(*) AS c FROM transactions WHERE source = 'import'") === beforeImport + 2);
  }

  /* ③ GET /api/open/changes */
  {
    const first = await restCall('/api/open/changes');
    const f = first.json || {};
    check('GET /changes：不带游标给当前账本的改动列表 + 下一次用的游标',
      first.status === 200 && f.ok === true && Array.isArray(f.changes) && typeof f.cursor === 'string'
        && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(f.cursor) && f.truncated === false,
      `HTTP ${first.status} cursor=${f.cursor} 条数=${(f.changes || []).length}`);
    const shape = (f.changes || [])[0];
    check('改动条目的字段齐（id / action / deleted / amount / updated_at）',
      !shape || (Number.isInteger(shape.id) && ['created', 'updated', 'deleted'].includes(shape.action)
        && typeof shape.deleted === 'boolean' && typeof shape.amount === 'number' && typeof shape.updated_at === 'string'),
      JSON.stringify(shape).slice(0, 160));

    // 从游标往后看：刚记的一笔必须出现在增量里
    const mark = await restCall('/api/open/transactions', {
      type: 'expense', amount: 3.3, account: '现金', merchant: '变更轮询直测', txn_date: '2026-03-05',
    });
    const inc = await restCall('/api/open/changes?cursor=' + encodeURIComponent(f.cursor));
    const hit = (inc.json?.changes || []).find((x) => Number(x.id) === Number(mark.json?.id));
    check('GET /changes?cursor=… 只给游标之后的改动，刚记的那笔在里面',
      inc.status === 200 && !!hit && hit.action === 'created' && hit.deleted === false
        && Math.abs(Number(hit.amount) - 3.3) < 0.001,
      `HTTP ${inc.status} 命中=${JSON.stringify(hit)}`);

    const bad = await restCall('/api/open/changes?cursor=' + encodeURIComponent('不是时间'));
    // 传了游标但格式不对必须报错：静默当成「没有游标」会返回最近 2000 条，
    // 调用方以为「没有新变动」，实际是全量重放（上下文被塞满），而且会一直传同一个坏游标
    check('游标格式不对 → 400 报错（不静默当成没有游标）',
      bad.status === 400 && /游标格式不对/.test(String(bad.json?.error || '')), `HTTP ${bad.status} ${JSON.stringify(bad.json).slice(0, 80)}`);
    const noCursor = await restCall('/api/open/changes');
    check('（对照）不带游标仍正常返回最近 2000 条',
      noCursor.status === 200 && noCursor.json?.ok === true && Array.isArray(noCursor.json?.changes), `HTTP ${noCursor.status}`);
  }

  /* --------------------------- 令牌所属成员降为只读 --------------------------- */
  const bobName = 'bob_' + crypto.randomBytes(4).toString('hex');
  const bobPw = crypto.randomBytes(12).toString('base64url');
  const bob = makeClient();
  await bob.get('/register');
  // 带上环境变量里的邀请码：宿主若给跑批注入了 REGISTER_INVITE_CODE（注册闸门启用），这条注册才不会假红
  const reg = await bob.post('/register', { username: bobName, display_name: '小李', password: bobPw, password2: bobPw, invite_code: String(process.env.REGISTER_INVITE_CODE || '') });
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

  /* ------------------- 审计第二批：包体 / 条数上限 / 变更轮询盲区 ------------------- */
  // 整个 /api/open 都在鉴权之后才读包体：无令牌的 31MB 请求不能先被全局 30MB 解析器读进来
  let noAuthBigOther;
  try {
    const r = await fetch(new URL('/api/open/transactions', BASE), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: Buffer.alloc(31 * 1024 * 1024, 0x20),
    });
    noAuthBigOther = r.status;
    await r.text();
  } catch (e) { noAuthBigOther = `fetch 失败：${e.message}`; }
  check('无令牌的大请求体在解析前就被拒（/transactions 401）', noAuthBigOther === 401, String(noAuthBigOther));
  // 带令牌但超过普通端点的 1MB 上限：413（不是 500，也不是先写进库）
  const bigOther = await fetch(new URL('/api/open/transactions', BASE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ type: 'expense', amount: 1, account: '现金', note: 'x'.repeat(2 * 1024 * 1024) }),
  });
  const bigOtherBody = await bigOther.json().catch(() => null);
  check('带令牌超过 1MB → 413', bigOther.status === 413, `HTTP ${bigOther.status} ${JSON.stringify(bigOtherBody)}`);

  // 周期账单明细上限：MCP schema 与内核各拦一道，库里不能多出规则
  const manyItems = Array.from({ length: 101 }, (_, i) => ({ type: 'expense', amount: '1.00', account: '现金', note: `项${i}` }));
  const tooManyItems = await callTool(token, 'create_recurring', { name: '超限周期账单', items: manyItems });
  check('create_recurring 超过 100 项明细被拒',
    (tooManyItems.isError || !!tooManyItems.body?.error) && /100/.test(tooManyItems.text || JSON.stringify(tooManyItems.body?.error || '')),
    tooManyItems.text.slice(0, 160));
  const restTooMany = await fetch(new URL('/api/open/recurring', BASE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: '超限周期账单', items: manyItems }),
  });
  const restTooManyBody = await restTooMany.json().catch(() => null);
  check('REST /recurring 超过 100 项明细 → 400',
    restTooMany.status === 400 && /100/.test(String(restTooManyBody?.error || '')),
    `HTTP ${restTooMany.status} ${JSON.stringify(restTooManyBody)}`);
  check('超限的周期账单没有落库', count('SELECT COUNT(*) AS c FROM recurring_rules WHERE name = ?', '超限周期账单') === 0);

  // 导入行数上限：超过 20000 行的文件在预览阶段就被拒，不缓存也不入库
  const bigRows = ['日期,收/支,金额,交易对方,状态'];
  for (let i = 0; i < 20001; i++) bigRows.push(`2026-07-01,支出,1.00,批量商家${i},支付成功`);
  const bigCsv = 'data:text/csv;base64,' + Buffer.from(bigRows.join('\n'), 'utf8').toString('base64');
  const tooManyRows = await callTool(token, 'import_bill', { file: bigCsv, file_name: '超限.csv' });
  check('import_bill 超过 20000 行被拒', tooManyRows.isError && /20000/.test(tooManyRows.text), tooManyRows.text.slice(0, 160));
  check('超限文件没有产生流水', count('SELECT COUNT(*) AS c FROM transactions WHERE merchant LIKE ?', '批量商家%') === 0);

  // 变更轮询盲区：打标签 / 恢复 / 报销 这些不经过编辑表单的改动也必须动 updated_at，
  // 否则智能体按游标轮询永远看不到。游标取「改动前 updated_at + 1 秒」：没有 bump 就一定看不到
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cursorAfter = (ts, sec = 1) => {
    const [d, t] = String(ts).split(' ');
    const [y, mo, da] = d.split('-').map(Number);
    const [h, mi, s] = t.split(':').map(Number);
    const dt = new Date(y, mo - 1, da, h, mi, s + sec);
    const p = (x) => String(x).padStart(2, '0');
    return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())} ${p(dt.getHours())}:${p(dt.getMinutes())}:${p(dt.getSeconds())}`;
  };
  const updatedAt = (id) => one(db, 'SELECT updated_at AS u FROM transactions WHERE id = ?', id).u;
  const changedSince = async (cursor, id) => {
    const r = await callTool(token, 'list_changes', { cursor });
    return !r.isError && Array.isArray(r.data?.changes) && r.data.changes.some((c) => Number(c.id) === Number(id));
  };

  const tagTxn = await callTool(token, 'record_transaction', { type: 'expense', amount: 3, account: '现金', note: '盲区·标签' });
  const tagId = tagTxn.data?.id;
  const tagBefore = updatedAt(tagId);
  const tagCursor = cursorAfter(tagBefore);
  await sleep(1100);
  await admin.post('/transactions/bulk', { ids: [tagId], action: 'tag', tag: '盲区标签' });
  check('批量打标签后 updated_at 变了', updatedAt(tagId) > tagBefore, `${tagBefore} → ${updatedAt(tagId)}`);
  check('list_changes 能看到「刚打的标签」这笔', await changedSince(tagCursor, tagId));

  const restTxn = await callTool(token, 'record_transaction', { type: 'expense', amount: 4, account: '现金', note: '盲区·恢复' });
  const restId = restTxn.data?.id;
  await admin.post(`/transactions/${restId}/delete`, { _json: '1' });
  const restBefore = updatedAt(restId);
  const restCursor = cursorAfter(restBefore);
  await sleep(1100);
  await admin.post('/transactions/bulk', { ids: [restId], action: 'restore' });
  check('从回收站恢复后 updated_at 变了', updatedAt(restId) > restBefore, `${restBefore} → ${updatedAt(restId)}`);
  check('list_changes 能看到「刚恢复」的这笔', await changedSince(restCursor, restId));

  const reimbTxn = await callTool(token, 'record_transaction', { type: 'expense', amount: 5, account: '现金', note: '盲区·报销' });
  const reimbId = reimbTxn.data?.id;
  const reimbBefore = updatedAt(reimbId);
  const reimbCursor = cursorAfter(reimbBefore);
  await sleep(1100);
  const cashId = Number(one(db, 'SELECT id AS i FROM accounts WHERE ledger_id = ? AND name = ?', ledgerId, '现金').i);
  await admin.post('/transactions/bulk', { ids: [reimbId], action: 'reimburse', account_id: cashId });
  check('报销后原支出的 updated_at 变了', updatedAt(reimbId) > reimbBefore, `${reimbBefore} → ${updatedAt(reimbId)}`);
  check('list_changes 能看到「刚被报销」的这笔', await changedSince(reimbCursor, reimbId));

  /* ------------------- 审计第三批：审计归属 / 未知 type / adjust 日期 / 表单校验 ------------------- */
  // 开放 API 没有登录会话：审计必须靠令牌身份记到人，否则 user_id 是空的
  const apiAudit = one(db, "SELECT user_id AS u FROM audit_logs WHERE action = 'api.txn.create' ORDER BY id DESC LIMIT 1");
  check('开放 API 的审计记录带 user_id', Number(apiAudit?.u) === adminId, JSON.stringify(apiAudit));

  // 未知 type 不能当成「不筛」：原来传「退款」会拿到全部流水
  const badType = await callTool(token, 'list_transactions', { type: '退款' });
  check('list_transactions 未知 type 报错而不是返回全部', badType.isError && /未知的 type/.test(badType.text), badType.text.slice(0, 120));
  const badTypeRest = await fetch(new URL(`/api/open/transactions?type=${encodeURIComponent('退款')}`, BASE), {
    headers: { authorization: `Bearer ${token}` },
  });
  const badTypeBody = await badTypeRest.json().catch(() => null);
  check('REST 未知 type → 400',
    badTypeRest.status === 400 && /未知的 type/.test(String(badTypeBody?.error || '')),
    `HTTP ${badTypeRest.status} ${JSON.stringify(badTypeBody)}`);

  // 余额调整要认 date（与 /transactions 一致），不能一律落今天
  const beforeAdj = Number(one(db, 'SELECT COALESCE(MAX(id), 0) AS m FROM transactions WHERE ledger_id = ?', ledgerId).m);
  const adjDate = '2026-01-15';
  const adjRes = await fetch(new URL(`/api/open/accounts/${cashId}/adjust`, BASE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ actual_balance: '98765.43', date: adjDate }),
  });
  const adjBody = await adjRes.json().catch(() => null);
  const adjTxn = one(db, "SELECT txn_date AS d FROM transactions WHERE ledger_id = ? AND id > ? AND type = 'adjust' ORDER BY id DESC LIMIT 1", ledgerId, beforeAdj);
  check('REST 余额调整认 date（不落今天）',
    adjRes.status === 200 && adjBody?.adjusted === true && adjTxn?.d === adjDate,
    `HTTP ${adjRes.status} ${JSON.stringify(adjBody)} 日期=${adjTxn?.d}`);

  // 直接 INSERT 的表没有内核校验：预算币种、目标日期自己守住
  const badCurBudget = await fetch(new URL('/api/open/budgets', BASE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: '币种预算', amount: '100', currency: '人民币' }),
  });
  const badCurBudgetBody = await badCurBudget.json().catch(() => null);
  check('预算币种不是代码 → 400',
    badCurBudget.status === 400 && /币种/.test(String(badCurBudgetBody?.error || '')),
    `HTTP ${badCurBudget.status} ${JSON.stringify(badCurBudgetBody)}`);
  const badGoalDate = await fetch(new URL('/api/open/goals', BASE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: '日期目标', target_amount: '100', target_date: '2026-13-45' }),
  });
  const badGoalBody = await badGoalDate.json().catch(() => null);
  check('目标日期不是真日期 → 400',
    badGoalDate.status === 400 && /目标日期/.test(String(badGoalBody?.error || '')),
    `HTTP ${badGoalDate.status} ${JSON.stringify(badGoalBody)}`);

  // 网页端补审计：停用账户、存入目标原来都不写审计
  await admin.post(`/accounts/${cashId}/archive`, {});
  check('网页停用账户写审计', count('SELECT COUNT(*) AS c FROM audit_logs WHERE action = ? AND user_id = ?', 'account.archive', adminId) >= 1);
  await admin.post(`/accounts/${cashId}/archive`, {}); // 恢复回来，后面的用例还要用
  await admin.post('/goals', { name: '审计目标', target_amount: '100', saved_amount: '0' });
  const goalId = Number(one(db, 'SELECT id AS i FROM goals WHERE ledger_id = ? ORDER BY id DESC LIMIT 1', ledgerId).i);
  await admin.post(`/goals/${goalId}/deposit`, { amount: '10' });
  check('网页存入储蓄目标写审计', count('SELECT COUNT(*) AS c FROM audit_logs WHERE action = ? AND user_id = ?', 'goal.deposit', adminId) >= 1);

  /* --------------------------------- 数据库故障映射 --------------------------------- */
  // 持写锁让服务端写不进去（busy_timeout=5000 后抛 SQLITE_BUSY）：数据库故障是瞬态的，
  // 映射成 400 + retryable:false 会让调用方判定「参数错了、重试没意义」而放弃，而带幂等键重试本来是安全的。
  // openDb 是只读连接：持锁要另开一个可写连接，用完立刻回滚并关掉，否则后面的用例全挂。
  {
    const wdb = new DatabaseSync(path.join(DATA_DIR, 'homeledger.db'));
    // 服务端此刻可能正持写锁（后台那一轮在重算余额）：没有 busy_timeout 的话 BEGIN IMMEDIATE 立刻抛 SQLITE_BUSY，
    // 冒到顶层 catch → 一条断言都没跑就红。BEGIN 也挪进 try，异常时照样回滚 + 关连接。
    wdb.exec('PRAGMA busy_timeout = 5000');
    try {
      wdb.exec('BEGIN IMMEDIATE');
      const busy = await callTool(token, 'record_transaction', { type: 'expense', amount: 1, account: '现金', note: '锁回归' });
      check('数据库故障：MCP 侧映射成可重试的 db_unavailable（不是参数错误）',
        busy.isError && busy.data?.code === 'db_unavailable' && busy.data?.retryable === true,
        busy.text.slice(0, 160));
      const rest = await fetch(new URL('/api/open/transactions', BASE), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ type: 'expense', amount: 1, account: '现金', note: '锁回归' }),
      });
      const restBody = await rest.json().catch(() => null);
      check('数据库故障：REST 侧映射成 503 + db_unavailable + retryable',
        rest.status === 503 && restBody?.code === 'db_unavailable' && restBody?.retryable === true,
        `HTTP ${rest.status} ${JSON.stringify(restBody).slice(0, 160)}`);
    } finally {
      try { wdb.exec('ROLLBACK'); } catch { /* 事务已被 SQLite 自动回滚 */ }
      wdb.close();
    }
  }

  /* ------------------- REST 端点：建订阅与借贷核销（此前零覆盖）------------------- */
  // MCP 工具层有 create_subscription / settle_debt 的用例，但 REST 端点是独立的代码路径
  //（createOpenSubscription / settleOpenDebtOnce 的入参处理与错误映射都不同），补上。
  // 放在最后，并且用**新签发的令牌**：开放 API 限流按令牌计数（120 次/分钟），
  // 主令牌在前面已经被用例打满，插在中间或复用它都会把请求挤成 429（实测踩过两次）。
  {
    const restToken = tokenOf((await admin.post('/settings/api-tokens', { name: 'mcp-rest' })).text);
    const restJson = (path, body, tk = restToken) => fetch(new URL(path, BASE), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tk}` },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => ({})) }));

    const subOk = await restJson('/api/open/subscriptions', { name: 'REST 订阅', amount: '30', cycle: 'monthly', account: '现金' });
    const subRow = subOk.json.id ? one(db, 'SELECT name, amount_cents, cycle, auto_renew FROM subscriptions WHERE id = ?', Number(subOk.json.id)) : null;
    check('REST 建订阅：成功且默认不自动扣费',
      subOk.status === 200 && !!subRow && subRow.name === 'REST 订阅' && Number(subRow.amount_cents) === 3000
      && subRow.cycle === 'monthly' && Number(subRow.auto_renew) === 0,
      `HTTP ${subOk.status} ${JSON.stringify(subOk.json).slice(0, 140)}`);

    const subBad = await restJson('/api/open/subscriptions', { name: 'REST 坏订阅', amount: 'abc', cycle: 'monthly', account: '现金' });
    check('REST 建订阅：金额非法 400 且没入库',
      subBad.status === 400 && !one(db, 'SELECT id FROM subscriptions WHERE name = ?', 'REST 坏订阅'),
      `HTTP ${subBad.status} ${JSON.stringify(subBad.json).slice(0, 140)}`);

    const subRo = await restJson('/api/open/subscriptions', { name: 'REST 只读订阅', amount: '10', cycle: 'monthly', account: '现金' }, roToken);
    check('REST 建订阅：只读令牌 403 且没入库',
      subRo.status === 403 && !one(db, 'SELECT id FROM subscriptions WHERE name = ?', 'REST 只读订阅'),
      `HTTP ${subRo.status} ${JSON.stringify(subRo.json).slice(0, 140)}`);

    // 借贷核销：先记一笔借出（内核会同步出台账），再核销一部分
    const lend = await restJson('/api/open/transactions', { type: 'lend', amount: '1000', account: '现金', merchant: 'REST 债务人', note: 'REST 借出' });
    const debtRow = one(db, "SELECT id, balance_cents FROM debts WHERE ledger_id = ? AND counterparty = 'REST 债务人' ORDER BY id DESC LIMIT 1", ledgerId);
    const settle = debtRow
      ? await restJson(`/api/open/debts/${debtRow.id}/settle`, { amount: '400', account: '现金' })
      : { status: 0, json: {} };
    const afterRow = debtRow ? one(db, 'SELECT balance_cents FROM debts WHERE id = ?', debtRow.id) : null;
    check('REST 核销借贷：台账余额减少',
      lend.status === 200 && !!debtRow && settle.status === 200
      && Number(afterRow.balance_cents) === Number(debtRow.balance_cents) - 40000,
      `lend ${lend.status} / settle ${settle.status} / 余额 ${debtRow ? debtRow.balance_cents : '?'} → ${afterRow ? afterRow.balance_cents : '?'}`);

    const miss = await restJson('/api/open/debts/99999999/settle', { amount: '1', account: '现金' });
    check('REST 核销不存在的台账：404',
      miss.status === 404 && miss.json.code === 'not_found',
      `HTTP ${miss.status} ${JSON.stringify(miss.json).slice(0, 140)}`);
  }

  process.exit(summary(TITLE));
})().catch((e) => {
  console.error('脚本异常：', e);
  process.exit(1);
});
