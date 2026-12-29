'use strict';
/**
 * 开放 API：供小龙虾（OpenClaw / PicoClaw）、快捷指令等外部工具调用。
 * 鉴权：Authorization: Bearer <令牌>（在「设置 → 开放 API」中创建）。
 * 本路由挂在全局 CSRF 中间件之前，不走会话；令牌只存 SHA-256 摘要。
 */
const crypto = require('node:crypto');
const express = require('express');
const { all, get, run, tx, nowStr, todayStr, TXN_TYPES, ACCOUNT_TYPE_MAP } = require('../db');
const auth = require('../lib/auth');
const ai = require('../lib/ai');
const txn = require('../lib/txn');
const fd = require('../lib/formdata');
const att = require('../lib/attachments');
const acc = require('../lib/accounts');
const importFlow = require('../lib/import-flow');
const sch = require('../lib/scheduler');
const planningLib = require('../lib/planning');
const subsLib = require('../lib/subscriptions');
const rateLimit = require('../lib/ratelimit');
const { classifyApiError } = require('../lib/api-error');
const { isNotFound } = require('../lib/errors');
const u = require('../lib/util');
const { MIME_EXT } = att;

const router = express.Router();

/* ------------------------------- AI 草稿 -------------------------------- */

/** 草稿有效期（分钟）：念给用户核对再确认，不该隔夜 */
const DRAFT_TTL_MIN = 30;

/** 把草稿存下来，返回 draft_id：确认时用这份内容，不重新识别 */
function saveDraft(ledgerId, userId, source, items, imageIds) {
  const id = u.uid(24);
  const now = new Date();
  run(
    'INSERT INTO ai_drafts (id, ledger_id, user_id, source, items, image_ids, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)',
    id, ledgerId, userId, source || null, JSON.stringify(items), JSON.stringify(imageIds || []),
    // 时间戳一律用 db.nowStr：这里原来自己写了一份 localStamp，而 expires_at 是与 nowStr() 做字符串比较的，
    // 两份实现一旦漂移（改格式、时区），草稿要么永不过期要么立即过期，且不会有任何报错
    nowStr(now), nowStr(new Date(now.getTime() + DRAFT_TTL_MIN * 60000))
  );
  return id;
}

/** 取草稿并校验归属、是否已用过、是否过期 */
function loadDraft(id, ledgerId, userId) {
  const row = get('SELECT * FROM ai_drafts WHERE id = ?', String(id || ''));
  if (!row) throw badRequest('草稿不存在或已失效，请重新识别（confirm=false）');
  if (Number(row.ledger_id) !== Number(ledgerId) || Number(row.user_id) !== Number(userId)) {
    throw badRequest('草稿不属于当前账本或令牌');
  }
  // 已确认过的草稿：原样返回上次的结果（网络抖动重试、模型不确定有没有成功都会走到这里），
  // 原来直接报错，模型只能重新识别一遍再确认，同一批账单就入库了两遍
  if (row.used_at) {
    let result;
    try { result = row.result ? JSON.parse(row.result) : null; } catch { result = null; }
    return { alreadyConfirmed: true, result };
  }
  if (row.expires_at < nowStr()) throw badRequest('草稿已过期，请重新识别');
  let items;
  let imageIds;
  try {
    items = JSON.parse(row.items);
    imageIds = JSON.parse(row.image_ids || '[]');
  } catch { throw badRequest('草稿内容已损坏，请重新识别'); }
  if (!Array.isArray(items) || !items.length) throw badRequest('草稿里没有可入库的记录');
  return { items, imageIds: Array.isArray(imageIds) ? imageIds : [] };
}

function markDraftUsed(id, result) {
  run('UPDATE ai_drafts SET used_at = ?, result = ? WHERE id = ?', nowStr(), result ? JSON.stringify(result) : null, id);
}

/* ------------------------------- 鉴权中间件 ------------------------------- */

/**
 * 开放 API 鉴权失败：留痕 + 按来源 IP 的失败预算。
 * 原来这一面完全不在审计里（事后无法回答「这个令牌有没有被人试过」「只读助手有没有尝试写账」），
 * 也没有任何限流 —— 限流挂在鉴权之后，无效令牌永远走不到它。
 */
function authFail(req, res, status, body, info = null) {
  if (info) {
    // 审计失败本身不会抛（auth.audit 内部兜住），这里只保证不拦响应
    req.auditUserId = info.userId ?? req.auditUserId ?? null;
    auth.audit(req, 'api.auth.failed', {
      entity: 'api_token',
      entityId: info.tokenId ?? null,
      detail: info.detail,
    });
  }
  // 失败预算：30 次 / 分钟 / IP。试探泄露的令牌、脚本配错一直打无效令牌，都不该无限打下去
  if (!rateLimit.hit(`open-fail:${req.ip || 'unknown'}`, 30, 60 * 1000)) {
    console.warn(`[limit] 429 开放 API 鉴权失败过多 ip=${req.ip}`);
    return res.status(429).json({ ok: false, code: 'rate_limited', retryable: true, error: '鉴权失败次数过多，请稍后重试' });
  }
  return res.status(status).json(body);
}

function requireToken(req, res, next) {
  const m = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  const plain = m ? m[1].trim() : '';
  if (!plain) return authFail(req, res, 401, { ok: false, error: '缺少 Bearer 令牌（Authorization: Bearer <令牌>）' });

  // 已吊销的也查出来：只有这样才知道「这个令牌被人试过」（吊销后的试探原来完全不留痕）。
  // 真正的未知令牌仍然不审计 —— 那种请求只有失败预算，避免被暴力试探撑爆审计表。
  const row = get(
    `SELECT t.*, u.username, u.status AS user_status FROM api_tokens t JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = ?`,
    auth.hashToken(plain)
  );
  // 令牌不随登录会话失效：用户被禁用 / 删除后，令牌必须一并作废
  if (!row || row.revoked_at || row.user_status !== 'active') {
    return authFail(req, res, 401, { ok: false, error: '令牌无效或已吊销' },
      row ? {
        userId: Number(row.user_id),
        tokenId: Number(row.id),
        detail: row.revoked_at ? `令牌已吊销（${row.revoked_at}）` : '令牌所属账号已被禁用',
      } : null);
  }
  // 带有效期的令牌到期就拒（expires_at 为空 = 永不过期）
  if (row.expires_at && String(row.expires_at) < nowStr()) {
    return authFail(req, res, 401, { ok: false, error: '令牌已过期：请到「设置 → 开放 API」重新签发一个' },
      { userId: Number(row.user_id), tokenId: Number(row.id), detail: `令牌已过期（${row.expires_at}）` });
  }

  // 令牌绑定账本时，写入权限按「该账本的成员角色」实时判定：
  // 被移出账本或降为只读后，令牌立刻失去写入能力。
  // 只读令牌只校验成员关系：它本来就不写账，成员被降为只读后仍该能查账（写请求由下面的中间件按 scope 拦）
  const bound = Number(row.ledger_id);
  const readOnly = row.scope === 'read';
  let ledgerId;
  if (bound) {
    const member = get('SELECT role FROM ledger_members WHERE ledger_id = ? AND user_id = ?', bound, row.user_id);
    if (!member || (!readOnly && !auth.canWrite(member.role))) {
      return authFail(req, res, 403, {
        ok: false,
        error: readOnly
          ? '令牌绑定的账本已无权访问（成员已移出）'
          : '令牌绑定的账本已无权写入（成员已移出或权限已变更）',
      }, {
        userId: Number(row.user_id),
        tokenId: Number(row.id),
        detail: readOnly ? '只读令牌已无权访问绑定账本（成员已移出）' : '令牌已无权写入绑定账本（成员已移出或权限已变更）',
      });
    }
    ledgerId = bound;
  } else {
    // 未绑定账本的令牌（老数据 / 签发时没有当前账本）：只有一个可访问账本时沿用它；
    // 有多个时不能静默落到 id 最小的那个——钱会记进用户没点名的账本，全程无提示。
    // 令牌在「设置 → 开放 API」签发时会绑定当前账本，重新签发一个即可
    const members = all(
      readOnly
        ? 'SELECT ledger_id FROM ledger_members WHERE user_id = ? ORDER BY ledger_id'
        : "SELECT ledger_id FROM ledger_members WHERE user_id = ? AND role IN ('owner','admin','member') ORDER BY ledger_id",
      row.user_id
    );
    if (members.length > 1) {
      return authFail(req, res, 403, {
        ok: false,
        code: 'ledger_not_bound',
        retryable: false,
        error: '该令牌没有绑定账本，而用户名下有多个账本：为避免记错账本，请重新签发一个绑定账本的令牌（设置 → 开放 API）',
      }, { userId: Number(row.user_id), tokenId: Number(row.id), detail: '未绑定账本的令牌遇到多个账本' });
    }
    ledgerId = Number(members[0]?.ledger_id) || 0;
  }
  if (!ledgerId) {
    return authFail(req, res, 403, {
      ok: false,
      error: readOnly ? '该令牌未绑定账本，且用户名下没有可访问的账本' : '该令牌未绑定账本，且用户名下没有可写的账本',
    }, { userId: Number(row.user_id), tokenId: Number(row.id), detail: '未绑定账本的令牌名下没有可用账本' });
  }

  req.openAuth = {
    userId: Number(row.user_id), username: row.username, ledgerId,
    tokenId: Number(row.id), tokenName: row.name,
    // 只读令牌：REST 侧拦写请求，MCP 侧只注册只读工具
    scope: readOnly ? 'read' : 'write',
  };
  // 审计用：开放 API 没有登录会话，auth.audit 靠这个字段记下是谁做的
  req.auditUserId = Number(row.user_id);
  // last_used_at 不在这里写：被限流挡掉的请求不该产生一次数据库写（见限流之后的中间件）
  next();
}

router.use(requireToken);

// 只读令牌：除 MCP 外的写请求一律 403。
// MCP 走 POST 承载的 JSON-RPC，不能按方法拦，交给 mcp.js 按 scope 只注册只读工具。
router.use((req, res, next) => {
  if (req.openAuth.scope === 'read' && !req.path.startsWith('/mcp')
    && ['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) {
    return authFail(req, res, 403, {
      ok: false, error: '这是只读令牌，不能写入：需要记账请用可读写令牌', code: 'forbidden', retryable: false,
    }, {
      userId: req.openAuth.userId,
      tokenId: req.openAuth.tokenId,
      detail: `只读令牌尝试写请求 ${req.method} ${req.path}`,
    });
  }
  next();
});

// 令牌等于写账权限：跑飞的脚本或泄露的令牌不该无限记账、按名字无限建账户。按令牌计数，互不影响
router.use(rateLimit.middleware({
  key: (req) => `open:${req.openAuth.tokenId}`,
  max: 120,
  windowMs: 60 * 1000,
  message: '请求过于频繁，请稍后重试',
}));

// 令牌最后使用时间：放在限流之后写，被限流挡掉的请求不该产生一次数据库写。
// 写失败不能拦请求：数据库正忙（外部进程持锁、磁盘满）时这一行会抛错，请求就变成没有结构化错误的 500，
// 调用方判断不出能不能重试 —— 而它只是观测数据。
router.use((req, res, next) => {
  try { run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', nowStr(), req.openAuth.tokenId); }
  catch (e) { console.warn('[openapi] 更新令牌最后使用时间失败：', e && e.message); }
  next();
});

// 开放 API 的请求体一律在令牌鉴权与限流之后才解析（原因见 server.js 的 SKIP_GLOBAL_BODY）：
// 账单截图 / 账单文件 / MCP 这四个端点各自按 72MB 解析：6 张 × 8MB 的 base64 恰好 64MiB，
// 加上 dataURL 前缀与 JSON 包装必然超出 —— 原来定 64mb，6 张接近 8MB 的原图整批 413；
// 其余端点按 1MB 解析——批量记账最多 200 笔，远小于这个数
const bigJson = express.json({ limit: '72mb' });
const openJson = express.json({ limit: '1mb' });
const BIG_OPEN_PATHS = /^\/(?:mcp|ai\/bill|import|attachments)\/?$/i;
router.use((req, res, next) => (BIG_OPEN_PATHS.test(req.path) ? next() : openJson(req, res, next)));

// MCP 端点（Streamable HTTP）挂在鉴权与限流之后：只认 Bearer 令牌、不认 Cookie。
// 共用函数显式注入，避免 mcp.js 反向 require 本文件形成循环依赖
router.use('/mcp', rateLimit.bigInflight, bigJson, require('./mcp')({
  createOpenTransaction, createOpenTransactions, runOpenAiBill, recentOpenTransactions,
  listOpenTransactions, getOpenTransaction, updateOpenTransaction, deleteOpenTransaction,
  listOpenAccounts, createOpenAccount, updateOpenAccount, archiveOpenAccount,
  runOpenImport,
  listOpenBudgets, createOpenBudget, updateOpenBudget, deleteOpenBudget,
  listOpenRecurring, createOpenRecurring, updateOpenRecurring, deleteOpenRecurring,
  listOpenSubscriptions, createOpenSubscription, updateOpenSubscription, deleteOpenSubscription,
  listOpenGoals, createOpenGoal, updateOpenGoal, deleteOpenGoal, depositOpenGoal, listOpenDebts, settleOpenDebt,
  attachOpenImage, listOpenChanges,
}));
// MCP 的请求体解析错误回 JSON-RPC 错误（调用方是 SDK，不是浏览器）；其他错误照常上抛
router.use('/mcp', (err, req, res, next) => {
  if (err?.type !== 'entity.parse.failed' && err?.type !== 'entity.too.large') return next(err);
  const tooLarge = err.type === 'entity.too.large';
  res.status(tooLarge ? 413 : 400).json({
    jsonrpc: '2.0', id: null,
    error: { code: tooLarge ? -32600 : -32700, message: tooLarge ? '请求体超过 72MB 上限' : '请求体不是合法的 JSON-RPC 对象' },
  });
});

/* --------------------------------- 连通性 -------------------------------- */

router.get('/ping', (req, res) => {
  res.json({
    ok: true,
    app: 'homeledger',
    ledger_id: req.openAuth.ledgerId,
    user: req.openAuth.username,
    token: req.openAuth.tokenName,
    today: todayStr(),
  });
});

/* ------------------------------- 名称解析 -------------------------------- */

/** 中文/英文别名 → 标准 type key */
const TYPE_ALIASES = (() => {
  const map = { 支出: 'expense', 收入: 'income', 转账: 'transfer', 借出: 'lend', 借入: 'borrow' };
  for (const t of TXN_TYPES) map[t.key] = t.key;
  return map;
})();

function resolveCategory(ledgerId, name, kind) {
  const s = String(name || '').trim();
  if (!s) return null;
  const cats = fd.flatCategories(ledgerId);
  const lower = s.toLowerCase();
  return (
    cats.find((c) => c.path.toLowerCase() === lower) ||
    cats.find((c) => c.name.toLowerCase() === lower && (!kind || c.kind === kind)) ||
    cats.find((c) => c.name.toLowerCase() === lower) ||
    null
  );
}

function resolveAccount(ledgerId, name, { autoCreate = true, mustExist = false, created = null } = {}) {
  const raw = String(name || '').trim();
  if (!raw) return null;
  // 与 createAccount / 按名字解析同一口径：先截断到 30，再按「去掉全部空白」判重 ——
  // 原来这里是精确匹配、落库时才截断：智能体传「招商 银行」而库里有「招商银行」时会静默新建一个近名账户
  // （之后按名字解析两者归一化后完全相同、只取先查到的那个，钱可能记到用户没点名的账户上）；
  // 名字超过 30 字符时第二次调用还会建出两个完全同名的账户。
  const s = raw.slice(0, 30);
  const accounts = fd.accounts(ledgerId);
  const dup = acc.findDupAccount(ledgerId, s);
  if (dup && !Number(dup.is_archived)) return Number(dup.id);
  // 在用账户里没有：看是不是「已停用的同名账户」。fd.accounts 只返回在用的（is_archived = 0），
  // 直接往下走自动新建的话，用户把「招商银行信用卡」停用后智能体用同名记账会悄悄新建一个同名账户
  // 并把钱记上去，而 list_accounts 只返回在用账户，智能体无从发现。宁可报错让调用方决定。
  if (dup && Number(dup.is_archived)) {
    throw apiErr('account_archived', 409, `账户「${dup.name}」已停用：请先在「账户管理」里恢复它，或换一个账户名（可用账户：${accounts.map((a) => a.name).join('、') || '（无）'}）`);
  }
  if (!autoCreate) {
    // mustExist：调用方明确要求不自动建账户（auto_create_account=false），直接报错并列出可用账户
    if (mustExist) {
      throw apiErr('account_not_found', 404, `账户「${s}」不存在（已关闭自动建账户）：可用账户：${accounts.map((a) => a.name).join('、') || '（无）'}`);
    }
    return null;
  }
  // 类型按名字推断：以前一律建成储蓄卡，智能体说「花呗」也会记成一张银行卡
  const type = u.inferAccountType(s);
  const info = run(
    `INSERT INTO accounts (ledger_id, name, type, icon, currency, created_at) VALUES (?,?,?,?,?,?)`,
    ledgerId, s, type, ACCOUNT_TYPE_MAP[type]?.icon || '🏦', txn.baseCurrency(), nowStr()
  );
  if (created) created.push(s);
  return Number(info.lastInsertRowid);
}

/** 金额字段：MCP 允许传数字或字符串，内核的解析函数只认字符串写法，这里统一成字符串 */
const amt = (v) => (v === undefined || v === null ? v : String(v));

function parseAmount(body, type) {
  // 余额调整保留正负号（与网页端一致）；其余类型一律取正
  const signed = type === 'adjust';
  if (body.amount_cents != null) {
    const cents = Math.round(Number(body.amount_cents) || 0);
    return signed ? cents : Math.abs(cents);
  }
  const yuan = Number(body.amount);
  if (!Number.isFinite(yuan) || (signed ? yuan === 0 : yuan <= 0)) return 0;
  return signed ? Math.round(yuan * 100) : Math.abs(Math.round(yuan * 100));
}

/* ------------------------------- 幂等与错误 -------------------------------- */

/** 幂等键：UUID / 业务单号都够用，最长 128 字符（再长就是拿来当存储了） */
const IDEMPOTENCY_KEY_RE = /^[\w.:@/-]{1,128}$/;

/** 带状态码与错误码的异常：路由统一交给 sendApiError 转成结构化响应 */
function apiErr(code, status, message, cause) {
  const e = new Error(message);
  e.code = code;
  e.status = status;
  // 原始异常挂在 dbCause 上：不少 catch 会把数据库故障重新包成 400 invalid_request，
  // 那样 sendApiError / failResult 就看不到 ERR_SQLITE_ERROR，智能体会当成「参数错了、别重试」而放弃
  if (cause) e.dbCause = cause;
  return e;
}

/** 客户端参数错误：必须带上 code / status，REST（sendApiError）与 MCP（failResult）才都能判出 retryable */
function badRequest(message) {
  return apiErr('invalid_request', 400, message);
}


function sendApiError(res, e) {
  const c = classifyApiError(e);
  // 503（数据库不可用）也要留痕：否则运维只在访问日志里看到一行 503，不知道是锁、磁盘还是损坏
  if (c.internal || c.code === 'db_unavailable') {
    console.error(`[openapi] ${c.code}：`, e && e.stack ? e.stack : e);
  }
  res.status(c.status).json({ ok: false, error: c.message, code: c.code, retryable: c.retryable });
}

/** 取幂等键：优先 HTTP 头，其次请求体字段（MCP 工具只能走请求体） */
function idempotencyKeyOf(req, body) {
  const raw = String((req.get && req.get('Idempotency-Key')) || (body && body.idempotency_key) || '').trim();
  if (!raw) return null;
  if (!IDEMPOTENCY_KEY_RE.test(raw)) {
    throw apiErr('invalid_request', 400, '幂等键只能由字母、数字、下划线、点、冒号、@、斜杠、短横线组成，最长 128 字符');
  }
  return raw;
}

/** 单个令牌最多保留的幂等键：24 小时窗口内够用，再多就是拿幂等表当存储了（响应体可能很大） */
const IDEMPOTENCY_MAX_PER_TOKEN = 20000;

/**
 * 幂等执行：同一个令牌 + 同一个键 + 同一份请求体只执行一次，重复调用原样回放上次结果。
 * 智能体超时重试时没有它就会把同一笔账记两遍。
 * 同一个键配了另一份请求体 → 409：键被复用是调用方的 bug，不能悄悄按新请求执行。
 * produce 必须同步（db.js 的 tx() 只合并同步回调）：目前所有调用方都是同步的。
 */
/**
 * 稳定序列化：对象按键名排序（数组保持原序）。
 * 幂等指纹原来直接用 JSON.stringify —— 键序不同（LLM 重发不保证键序、脚本用别的插入序重建对象）会算出
 * 不同的哈希，同键重试于是拿到 409，而 409 的文案第一句就是「换一个新键」，智能体照做就把同一笔再记一遍。
 */
function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

function withIdempotency(req, key, body, produce, op = 'op') {
  const tokenId = req.openAuth.tokenId;
  // 哈希带上账本：未绑定账本的令牌在成员关系变化后会解析到另一个账本，
  // 这时同一个键不能回放旧账本的结果（调用方会以为写进了当前账本）。
  // 哈希还要带操作名：不同操作撞上同一个键 + 同一份请求体（delete_budget{id:7} 与 delete_goal{id:7}、
  // settle_debt{id:7} 与 delete_goal{id:7}）时必须报 409，不能悄悄回放上一个操作的结果 ——
  // 那样第二次写操作根本没执行（核销 / 删除被静默吞掉），调用方只看到 replayed:true
  const hash = crypto.createHash('sha256')
    .update(stableStringify({ op, ledger: req.openAuth.ledgerId, body: body || {} })).digest('hex');
  const hit = get('SELECT request_hash, response FROM api_idempotency WHERE token_id = ? AND key = ?', tokenId, key);
  if (hit) {
    if (hit.request_hash !== hash) {
      throw apiErr('idempotency_conflict', 409, '这个幂等键已经用于另一份请求：如果上一次其实已经成功，请用原样的请求体重试取回结果；不要换新键重发（那会把同一笔再记一遍）');
    }
    return { ...JSON.parse(hit.response), replayed: true };
  }
  // 业务写入与幂等键必须同生共死：原来先 produce()（内部已提交）再单独记幂等键，
  // 进程在两者之间崩溃 / OOM 时，智能体带同一个键重试就会整批重复记账。
  // db.js 的 tx() 把内层事务并进外层，所以 produce() 里自己开的 tx 也在同一个事务里，一起提交或回滚
  return tx(() => {
    const result = produce();
    run(
      'INSERT OR REPLACE INTO api_idempotency (token_id, key, request_hash, response, created_at) VALUES (?,?,?,?,?)',
      tokenId, key, hash, JSON.stringify(result), nowStr()
    );
    // 顺手清过期键：超过一天的重试已经没有意义
    run('DELETE FROM api_idempotency WHERE created_at < ?', nowStr(new Date(Date.now() - 24 * 3600 * 1000)));
    // 单令牌行数上限：限流是 120 次 / 分钟，一天下来能堆十几万行响应体
    const kept = Number(get('SELECT COUNT(*) AS c FROM api_idempotency WHERE token_id = ?', tokenId).c);
    if (kept > IDEMPOTENCY_MAX_PER_TOKEN) {
      run(
        `DELETE FROM api_idempotency WHERE token_id = ? AND key IN (
           SELECT key FROM api_idempotency WHERE token_id = ? ORDER BY created_at ASC LIMIT ?)`,
        tokenId, tokenId, kept - IDEMPOTENCY_MAX_PER_TOKEN
      );
    }
    return result;
  });
}

/**
 * 记账日期：没传用默认；传了但不是真实存在的日期必须报错 ——
 * 原来「格式不对就落今天 / 保持原日期」，调用方以为改了日期，实际金额记到了别的月份。
 */
function openTxnDate(raw, fallback) {
  const s = String(raw || '').trim();
  if (!s) return fallback;
  if (!txn.isValidDate(s)) {
    throw apiErr('invalid_request', 400, `日期「${s}」不是 YYYY-MM-DD 格式的真实日期（如 2026-12-27）`);
  }
  return s;
}

/** 列表筛选的起止日：传了但非法必须报错 —— 静默变成「不筛」会让调用方以为筛过了，实际拿到全量 */
function openFilterDate(raw, field) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (!txn.isValidDate(s)) {
    throw apiErr('invalid_request', 400, `${field}「${s}」不是 YYYY-MM-DD 格式的真实日期`);
  }
  return s;
}

/* -------------------------------- 记一笔 --------------------------------- */

/** 一次批量最多 200 笔：再多的分批调用（导入器那种几千行的走 import_bill，不走这里） */
const MAX_BATCH = 200;

/**
 * 把一条外部请求解析成内核入参；失败抛错（消息给调用方看）。
 * createdAccounts 收集本次自动创建的账户名。
 * @returns {{data: object, category: object|null}}
 */
/** 分页参数：没传用默认值；传了必须是正整数（可带上限），否则 400 —— 与日期 / 类型筛选同一口径 */
function positiveIntParam(raw, name, dflt, max = Infinity) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw badRequest(`${name} 必须是正整数`);
  if (n > max) throw badRequest(`${name} 最大 ${max}`);
  return n;
}

function buildOpenTransaction(ledgerId, body, createdAccounts) {
  // 不传 = 支出；传了但不在别名表里必须报错——原来兜底成 expense，
  // 外部工具传「退款」「报销」这类没见过的词会被静默记成一笔支出
  const rawType = String(body.type ?? '').trim();
  // 别名表按「自己的键」判：TYPE_ALIASES 是普通对象，type=constructor 会取到原型上的函数，
  // 「未知 type 必须 400」这条契约就被绕过去了（内核会把它当支出记下来，调用方以为被拒了）
  const type = rawType ? (Object.hasOwn(TYPE_ALIASES, rawType) ? TYPE_ALIASES[rawType] : '') : 'expense';
  if (!type) {
    throw apiErr('invalid_request', 400, `未知的 type「${rawType}」，可用值：${Object.keys(TYPE_ALIASES).join(' / ')}`);
  }
  const amountCents = parseAmount(body, type);
  if (!amountCents) throw apiErr('invalid_request', 400, '金额无效（请传 amount，单位：元）');

  // 不传币种 = 本位币。写死 CNY 的话，本位币不是 CNY 的站点不传 currency 就会被外币门禁拦下
  const rate = Number(body.rate);
  const curRaw = String(body.currency || txn.baseCurrency()).trim().toUpperCase();
  if (!/^[A-Z]{3,5}$/.test(curRaw)) throw apiErr('invalid_request', 400, 'currency 须是 3–5 位字母的币种代码（如 CNY、USD）');
  // 外币门禁统一交给内核（与网页 / AI 入口同一套规则：rate 必须是真实汇率，1 也不行）。
  // 预检必须留在解析 / 创建账户之前，否则失败的请求会留下自动创建的账户
  const currency = txn.assertCurrencyRate(curRaw, rate);

  const isTransfer = ['transfer', 'invest_buy', 'invest_sell'].includes(type);
  const kind = type === 'income' || ['refund', 'interest', 'repay_receive', 'reimburse'].includes(type) ? 'income' : 'expense';
  const category = resolveCategory(ledgerId, body.category, kind);
  // auto_create_account=false：不认识的账户名直接报错（并列出可用账户），不给智能体悄悄建账户的机会
  // 显式传了且不是真值就算「关掉自动建户」：原来只认 false / "false"，传 0 / "0" 会被当成没传
  const strict = body.auto_create_account != null && !u.isTrue(body.auto_create_account);
  const accOpts = { created: createdAccounts, autoCreate: !strict, mustExist: strict };

  return {
    category,
    data: {
      type,
      amount_cents: amountCents,
      currency,
      rate,
      account_id: resolveAccount(ledgerId, body.account || body.account_name, accOpts),
      to_account_id: isTransfer ? resolveAccount(ledgerId, body.to_account || body.to_account_name, accOpts) : null,
      category_id: category ? Number(category.id) : null,
      txn_date: openTxnDate(body.date || body.txn_date, todayStr()),
      note: body.note || '',
      merchant: body.merchant || '',
      tags: body.tags || '',
      is_reimbursable: u.isTrue(body.is_reimbursable) ? 1 : 0,
      source: 'api_open',
      ai_json: body.raw ? JSON.stringify(body.raw).slice(0, 4000) : null,
    },
  };
}

/**
 * 记一笔（REST 与 MCP 共用）：按名称解析分类 / 账户（账户不存在自动创建），外币门禁交给内核。
 * 成功返回 { id, category_resolved, accounts_created }；失败抛错，消息就是给调用方的说明
 */
function createOpenTransactionOnce(req, body) {
  const { ledgerId, userId } = req.openAuth;
  const createdAccounts = [];
  // 建账户与写流水同生共死：内核拒绝这笔（分类类型不匹配 / 转出转入同一账户 / 金额无效）时，
  // 刚自动建出来的账户也要一起回滚 —— 否则账本里会留下没有任何流水的空账户，智能体重试会持续堆积。
  // 批量路径（createOpenTransactions）一直是这么包的，单笔路径原来漏了。
  const { data, category, txnId } = tx(() => {
    const built = buildOpenTransaction(ledgerId, body, createdAccounts);
    return { ...built, txnId: txn.createTransaction(ledgerId, userId, built.data) };
  });

  auth.audit(req, 'api.txn.create', {
    ledgerId, entity: 'transaction', entityId: txnId,
    // 币种跟着这一笔走：写死 ¥ 的话，本位币不是 CNY 的站点会把 $35 记成「¥35.00」
    detail: `开放API·${req.openAuth.tokenName} 记 ${data.type} ${u.money(data.amount_cents, data.currency || txn.baseCurrency())}`,
  });
  return {
    id: txnId,
    category_resolved: category ? category.path : null,
    accounts_created: createdAccounts,
  };
}

/** 记一笔的对外入口：带了幂等键就走幂等执行（超时重试不会记两遍） */
function createOpenTransaction(req, body) {
  const key = idempotencyKeyOf(req, body);
  return key ? withIdempotency(req, key, body, () => createOpenTransactionOnce(req, body), 'create_transaction') : createOpenTransactionOnce(req, body);
}

/**
 * 批量记多笔（REST 与 MCP 共用）：一次调用、只做一次整账重算，逐笔返回成功与失败。
 * 整批共用一个幂等键：超时重试时整批回放，不会只补记一半。
 * @returns {{created: number, items: Array<{index: number, id: number}>, errors: Array<{index: number, message: string}>}}
 */
function createOpenTransactions(req, body) {
  const { ledgerId, userId } = req.openAuth;
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) throw apiErr('invalid_request', 400, 'items 不能为空数组');
  if (items.length > MAX_BATCH) {
    throw apiErr('invalid_request', 400, `一次最多 ${MAX_BATCH} 笔（本次 ${items.length} 笔），请分批调用`);
  }
  const key = idempotencyKeyOf(req, body);
  const produce = () => {
    const createdAccounts = [];
    const list = [];
    const indexes = []; // list[i] 对应请求里的第 indexes[i] 笔
    const errors = [];
    items.forEach((it, index) => {
      try {
        // 顶层的 auto_create_account 要下发到每一笔：只把它当单笔字段的话，智能体关掉的闸门在批量里形同虚设
        const one = { ...(it || {}) };
        if (one.auto_create_account === undefined) one.auto_create_account = body.auto_create_account;
        list.push(buildOpenTransaction(ledgerId, one, createdAccounts).data);
        indexes.push(index);
      } catch (e) {
        errors.push({ index, message: e.message });
      }
    });
    const batch = txn.createTransactions(ledgerId, userId, list);
    // 内核的 errors 下标是相对 list 的，映射回请求里的下标
    const failedInList = new Set(batch.errors.map((e) => e.index));
    for (const e of batch.errors) errors.push({ index: indexes[e.index], message: e.message });
    const okInList = indexes.map((_, i) => i).filter((i) => !failedInList.has(i));
    const created = batch.ids.map((id, i) => ({ index: indexes[okInList[i]], id }));
    errors.sort((a, b) => a.index - b.index);
    auth.audit(req, 'api.txn.batch', {
      ledgerId,
      detail: `开放API·${req.openAuth.tokenName} 批量记 ${created.length} 笔，失败 ${errors.length}`,
    });
    return { created: created.length, items: created, errors, accounts_created: createdAccounts };
  };
  // 不带幂等键时也要包事务：resolveAccount 会自动建账户（各自提交），批量写入若整体回滚
  // （致命 SQLite 错误 / 所有笔都校验失败），账本里就留下一批没有任何流水的账户，
  // 而 createdAccounts 也不会返回给调用方。带键时 withIdempotency 自己就有 tx，账户会跟着回滚。
  return key ? withIdempotency(req, key, body, produce, 'create_transactions') : tx(produce);
}

router.post('/transactions', (req, res) => {
  try {
    res.json({ ok: true, ...createOpenTransaction(req, req.body || {}) });
  } catch (e) {
    sendApiError(res, e);
  }
});

router.post('/transactions/batch', (req, res) => {
  try {
    res.json({ ok: true, ...createOpenTransactions(req, req.body || {}) });
  } catch (e) {
    sendApiError(res, e);
  }
});

/* ----------------------------- 截图 / 文本识别 ----------------------------- */

const MAX_IMAGES = 6;
// 单张字节上限与 attachments 共用一份（原来各写一份，改一边不会影响另一边）
const MAX_IMAGE_BYTES = att.MAX_IMAGE_BYTES;
/** 单次识别最多入库的笔数（限流按请求计数，不设上限一次就能写上百笔）。截断在 lib/ai.js 的 analyzeBill 里 */
const MAX_AI_ITEMS = ai.MAX_AI_ITEMS;

/**
 * 截图 / 文本识别记账（REST 与 MCP 共用）：confirm=false 只出草稿，confirm=true 直接入库。
 * 返回与 REST 响应体同形的对象；失败抛错，消息就是给调用方的说明。
 * 参数错误一律带 400 的 code / status，其余异常按「服务端 / 上游故障」归一（见 runOpenAiBill）
 */
async function runOpenAiBillInner(req, body, signal) {
  const { ledgerId, userId } = req.openAuth;
  const confirm = body.confirm === true || body.confirm === 'true' || body.confirm === 1;
  const draftId = String(body.draft_id || '').trim();
  // 超限原来被静默裁掉：调用方以为 9 张都识别了。MCP 侧 zod 已经 .max(6) 拦下，REST 侧这里明确拒绝。
  const allImages = Array.isArray(body.images) ? body.images : [];
  if (allImages.length > MAX_IMAGES) {
    throw badRequest(`一次最多 ${MAX_IMAGES} 张图片（本次 ${allImages.length} 张），请拆成多次`);
  }
  const rawImages = allImages;
  const text = String(body.text || '').slice(0, 4000);
  // 按草稿确认时内容已经定下来了，不需要再传 text / images
  if (!rawImages.length && !text && !(confirm && draftId)) {
    throw badRequest('请提供 images（dataURL 数组）或 text 账单文字');
  }
  // 统一规范成 { dataUrl }：既接受纯 dataURL 字符串（推荐），也接受 { dataUrl } 对象
  const images = [];
  for (const img of rawImages) {
    const url = String((img && (img.dataUrl || img.url)) || img || '');
    const m = url.match(/^data:([^;]+);base64,(.+)$/);
    if (!m) throw badRequest('images 元素必须是 dataURL（data:image/...;base64,xxx）');
    if (Buffer.byteLength(m[2], 'base64') > MAX_IMAGE_BYTES) {
      throw badRequest('单张图片请小于 8MB');
    }
    images.push({ dataUrl: url });
  }

  // 入库必须基于用户核对过的草稿：原来 confirm=true 可以「识别完直接写」，模型能一口气写 50 笔而不经用户确认
  if (confirm && !draftId) {
    throw badRequest('入库前必须先出草稿：用 confirm=false 调用拿到 draft_id，把草稿逐笔念给用户核对，用户确认后再带 draft_id + confirm=true 确认');
  }
  if (confirm && draftId && images.length) {
    // 按草稿确认时内容已经定下来了，再传图片只会重复留档
    images.length = 0;
  }
  // 图片留档：入库时必然保存并关联；草稿模式默认不留档（试探性调用不堆垃圾），传 save_images=true 可强制留档
  const wantSave = (confirm && !draftId) || body.save_images === true || body.save_images === 'true' || body.save_images === 1;
  const savedImages = [];
  const saveWarnings = [];
  if (wantSave) {
    for (const img of images) {
      try {
        savedImages.push(att.saveDataUrlImage({ dataUrl: img.dataUrl, ledgerId, userId }));
      } catch (e) {
        saveWarnings.push(`有图片保存失败（${e.message}），识别继续。`);
      }
    }
  }

  // 两条路径：按草稿确认（用当时念给用户看的那份内容，不重新识别）或现识别现入库
  let items;
  let engine;
  let model = null;
  let analyzeWarnings = [];
  let draftImages = [];
  if (confirm && draftId) {
    const draft = loadDraft(draftId, ledgerId, userId);
    if (draft.alreadyConfirmed) {
      // 重复确认（超时重试 / 模型不确定成没成功）：原样回放上次结果，不再入库
      const r = draft.result || {};
      return {
        ok: true,
        engine: 'draft', model: null,
        warnings: ['这份草稿已经确认过，下面是上次的结果，没有重复入库'],
        accounts_created: r.accounts_created || [],
        account_unresolved: r.account_unresolved || [],
        confirmed: true, already_confirmed: true,
        created: r.created || 0, ids: r.ids || [], errors: r.errors || [],
        images: (r.images || []).map((img) => ({ id: img.id, path: img.rel_path ? att.signedUrl(img.rel_path, { ledgerId, userId }) : null, size: img.size ?? null, txn_id: img.txn_id ?? null })),
      };
    }
    items = draft.items;
    draftImages = draft.imageIds;
    engine = 'draft';
  } else {
    // 视觉模型按次计费、每次最多 6 张图：真正调模型的识别请求单独一档限流（每令牌 10 次 / 分钟），
    // 泄露的写令牌不能按通用档的 120 次 / 分钟烧模型。放在这里而不是入口：参数错、确认草稿（confirm + draft_id）
    // 都不会调模型，不该占这一档
    if (!rateLimit.hit(`open-bill:${req.openAuth.tokenId}`, 10, 60 * 1000)) {
      throw apiErr('rate_limited', 429, '账单识别请求过于频繁，请稍后重试');
    }
    const result = await ai.analyzeBill({ images, text, ledgerId, signal });
    items = result.items;
    engine = result.engine;
    model = result.model || null;
    analyzeWarnings = result.warnings || [];
    // 限流按请求计数（120 次 / 分钟），一次识别就能写上百笔的话，这道闸等于没有：超限让调用方分批。
    // analyzeBill 内部已在归一之前截断到 MAX+1 笔，total 是截断前的真实笔数
    const total = result.total ?? items.length;
    if (total > MAX_AI_ITEMS) {
      throw badRequest(`一次最多识别 ${MAX_AI_ITEMS} 笔（本次 ${total} 笔），请拆成多次调用`);
    }
  }
  const warnings = [...analyzeWarnings, ...saveWarnings];

  if (!confirm) {
    // 草稿模式显式要求留档的图片：标记为保留，不参与「未关联截图」的定期清理
    for (const s of savedImages) run("UPDATE attachments SET ai_status = 'kept' WHERE id = ?", s.id);
    const savedDraftId = items.length
      ? saveDraft(ledgerId, userId, body.source || engine, items, savedImages.map((s) => s.id))
      : null;
    return {
      ok: true, engine, model,
      warnings, drafts: items, confirmed: false,
      draft_id: savedDraftId,
      images: savedImages.map((s) => ({ id: s.id, path: att.signedUrl(s.rel, { ledgerId, userId }), size: s.size, txn_id: null })),
      hint: savedDraftId
        ? '把 drafts 逐笔念给用户核对；用户确认后带 draft_id 再调用一次（confirm=true）即可按这份草稿入库，不会重新识别'
        : '没有可入库的记录',
    };
  }

  // 直接入库。账户解析链：条目自带 id → 条目账户名 / body.default_account。
  // 解析不到就逐笔标失败（不再落到「账本第一个账户」）：那等于把钱记进用户没点名的账户，全程无提示；
  // 逐笔失败而不是整批拒绝：草稿是用户核对过的，其它笔照常入库，没入库的那几笔在 account_unresolved 里点名，
  // 一笔都没入库时草稿不作废，模型补上 default_account 后可以带同一个 draft_id 重试。
  const defaultAccName = body.default_account || body.default_account_name;
  // 缺省不自动建账户：确认入库时按账户名凭空建一个账户是用户没点头的副作用，要建得显式传 true
  const autoCreate = body.auto_create_account === true || body.auto_create_account === 'true' || body.auto_create_account === 1;
  const createdAccounts = [];
  const unresolved = [];
  const rows = [];
  const rowIndex = []; // rows[i] 对应 items 的第 rowIndex[i] 笔
  items.forEach((it, index) => {
    const name = it.account_name || defaultAccName;
    let accountId;
    try {
      accountId = Number(it.account_id) || resolveAccount(ledgerId, name, { created: createdAccounts, autoCreate });
      assertActiveAccount(ledgerId, accountId);
    } catch (e) {
      // 已停用账户按「这一笔没入库」处理，不要整批 409：草稿是用户核对过的，其它笔照常入库，
      // 没入库的那几笔在 account_unresolved 里点名（与上面「解析不到」的分支同一口径）
      unresolved.push({ index, merchant: it.merchant || null, note: it.note || null, account: name || null, reason: e.message });
      return;
    }
    if (!accountId) {
      unresolved.push({
        index,
        merchant: it.merchant || null,
        note: it.note || null,
        account: name || null,
        reason: name
          ? `账户「${name}」不存在（没开 auto_create_account，不会自动建账户）`
          : '没解析到付款账户（草稿里没写账户名，也没传 default_account）',
      });
      return;
    }
    rows.push({
      type: it.type || 'expense',
      amount_cents: Number(it.amount_cents) || 0,
      // 不写死 CNY：识别项没带币种就是本位币，否则本位币不是 CNY 的站点会被外币门禁整批拦下
      currency: it.currency || txn.baseCurrency(),
      account_id: accountId,
      // 转账要有转入账户：识别项没点名就按名字解析（不自动创建，猜错账户等于把钱搬错地方）
      to_account_id: it.type === 'transfer'
        ? Number(it.to_account_id) || resolveAccount(ledgerId, it.to_account_name, { autoCreate: false })
        : null,
      category_id: it.category_id || null,
      txn_date: it.txn_date || todayStr(),
      note: it.note || '',
      merchant: it.merchant || '',
      tags: it.tags || '',
      is_reimbursable: it.is_reimbursable ? 1 : 0,
      source: 'api_open_ai',
      ai_json: JSON.stringify(it.raw || it).slice(0, 4000),
    });
    rowIndex.push(index);
  });
  // 入库、关联图片、封草稿放同一个事务：中间任何一步失败都不能留下「流水已入库、草稿却还能再确认一次」
  // 的状态 —— aiBillError 会把这类异常映射成 503 + retryable，智能体带同一个 draft_id 重试就是整批翻倍
  // （createTransactions 自带 tx()，嵌套时是 SAVEPOINT）。
  const { created, errors, linked, imageRows, linkIds } = tx(() => {
    const batch = txn.createTransactions(ledgerId, userId, rows);
    const created = batch.ids;
    const errors = batch.errors.map((e) => {
      const it = items[rowIndex[e.index]] || {};
      return `${it.merchant || it.note || '一笔'}：${e.message}`;
    });
    for (const u of unresolved) errors.push(`${u.merchant || u.note || '一笔'}：${u.reason}`);
    // 账单截图落到对应记录上：数量一致时一图一笔，否则整组图挂第一笔
    const linkIds = confirm && draftId ? draftImages : savedImages.map((s) => s.id);
    const linked = att.linkImagesToTxns({ ledgerId, imageIds: linkIds, txnIds: created });
    // 草稿路径只有图片 id：回查一次拿 rel / size，响应里照样给出签名链接
    const imageRows = confirm && draftId
      ? linkIds.map((id) => get('SELECT id, rel_path, size FROM attachments WHERE id = ? AND ledger_id = ?', Number(id), ledgerId)).filter(Boolean)
      : savedImages.map((s) => ({ id: s.id, rel_path: s.rel, size: s.size }));

    // 草稿只在真的入库了之后才作废：一笔都没写进去（全部因外币缺汇率、转账缺转入账户等失败）时
    // 保留草稿，用户修正后可以重试，不必重新识别、重新确认一遍。
    // 结果一并存下来：重复确认时原样回放，模型不会因为「不确定成没成功」再记一遍
    if (confirm && draftId && created.length) {
      markDraftUsed(draftId, {
        created: created.length, ids: created, errors, accounts_created: createdAccounts,
        account_unresolved: unresolved,
        images: imageRows.map((img) => ({
          id: img.id, rel_path: img.rel_path, size: img.size,
          txn_id: (linked.find((l) => l.image_id === img.id) || {}).txn_id ?? null,
        })),
      });
    }
    return { created, errors, linked, imageRows, linkIds };
  });

  auth.audit(req, 'api.ai.bill', {
    ledgerId,
    detail: `开放API·${req.openAuth.tokenName} ${confirm && draftId ? '按草稿确认' : `${engine} 识别`}入库 ${created.length} 笔，图片 ${linkIds.length} 张`,
  });
  return {
    ok: created.length > 0,
    engine, model,
    warnings,
    accounts_created: createdAccounts,
    confirmed: true, created: created.length, ids: created, errors,
    // 没入库的那几笔点名给调用方：补上 default_account（草稿没作废时）或改用 record_transaction 补记
    account_unresolved: unresolved,
    ...(unresolved.length ? { available_accounts: fd.accounts(ledgerId).map((a) => a.name) } : {}),
    images: imageRows.map((img) => ({
      id: img.id,
      path: img.rel_path ? att.signedUrl(img.rel_path, { ledgerId, userId }) : null,
      size: img.size ?? null,
      txn_id: (linked.find((l) => l.image_id === img.id) || {}).txn_id ?? null,
    })),
  };
}

/**
 * 识别入口的错误口径（REST 与 MCP 共用，两边才一致）：
 * 带 code / status 的原样上抛（参数错误 400）；其余异常都是服务端 / 上游故障
 * （数据库忙、附件关联失败、模型调用没兜住…），按 503 + retryable 回 ——
 * 原来一律 400 且没有 code / retryable，智能体会把瞬态故障当成「参数错了，别重试」。
 * 注：模型 5xx / 超时目前被 ai.analyzeBill 兜住并降级为规则解析，不会走到这里；
 * 真正会走到这里的是数据库与附件这类服务端故障。
 */
function aiBillError(e) {
  if (e && e.status) return e;
  // 第四个参数 cause 不能省：classifyApiError 靠它把数据库故障认成 db_unavailable + retryable，
  // 漏掉的话会被当成上游不可用（甚至在别处被当成 400 参数错），调用方就放弃重试了
  return apiErr('upstream_unavailable', 503, `识别服务暂时不可用，请稍后重试（${(e && e.message) || '未知错误'}）`, e);
}

/** 截图 / 文本识别记账的对外入口（REST 路由与 MCP 工具共用） */
async function runOpenAiBill(req, body, signal) {
  try {
    return await runOpenAiBillInner(req, body, signal);
  } catch (e) {
    throw aiBillError(e);
  }
}

router.post('/ai/bill', rateLimit.bigInflight, bigJson, async (req, res) => {
  try {
    // 客户端断开（超时 abort / 用户切走）就取消上游模型调用：没人要的请求不该照样发图并等满 2×超时
    const clientAbort = new AbortController();
    res.on('close', () => { if (!res.writableEnded) clientAbort.abort(); });
    res.json(await runOpenAiBill(req, req.body || {}, clientAbort.signal));
  } catch (e) {
    sendApiError(res, e);
  }
});

/* ----------------------------- 账单文件导入 ------------------------------ */

/**
 * 账单文件导入（REST 与 MCP 共用）：confirm=false 只解析出预览，confirm=true 带 token 入库。
 * 给智能体的预览是精简版（汇总 + 前几笔 + 没写付款账户的行）——整份 200 行预览会把模型上下文塞满。
 * 与网页导入共用同一把重活队列（import-flow.js 的 runExclusive）：解析与写库都是同步的，
 * 智能体和家人同时导入时叠在一起会把整个进程占住十几秒。
 */
async function runOpenImport(req, body) {
  const out = await importFlow.runExclusive(() => runOpenImportSync(req, body));
  if (!out.ok) throw out.error;
  return out.value;
}

function runOpenImportSync(req, body) {
  const { ledgerId, userId } = req.openAuth;
  const confirm = body.confirm === true || body.confirm === 'true' || body.confirm === 1;
  if (!confirm) {
    let p;
    try {
      p = importFlow.previewImport({
        ledgerId, userId,
        dataUrl: body.file || body.data_url || body.dataUrl,
        fileName: body.file_name || body.fileName,
      });
    } catch (e) {
      throw apiErr('invalid_request', 400, e.message, e);
    }
    const yuan = (cents) => Number(cents || 0) / 100;
    return {
      confirmed: false,
      token: p.token,
      source: p.sourceLabel,
      encoding: p.encoding,
      count: p.count,
      skipped: p.skipped,
      invalid: p.invalid,
      // 表头之后的文件行数与解析阶段丢掉的行（列数不足 / 只剩分隔符）：不给的话调用方不知道文件里还有行没进库
      file_rows: p.fileRows,
      dropped: p.dropped,
      stat: {
        income: yuan(p.stat.income), expense: yuan(p.stat.expense), transfer: yuan(p.stat.transfer),
        from: p.stat.minDate, to: p.stat.maxDate,
      },
      neutral_count: p.neutralCount,
      no_account_count: p.noAccountCount,
      guessed_account_count: p.guessedAccountCount,
      // 每个字段取自哪一列 + 解析阶段发现的问题（缺收/支列、绑错列、日期口径）：智能体要在入库前跟用户确认
      binding: p.binding || null,
      warnings: p.warnings || [],
      sample: p.sample.slice(0, 20).map((r) => ({
        date: r.txn_date,
        type: r.type_label || r.type,
        amount: yuan(r.amount_cents),
        merchant: r.merchant || r.note || null,
        category: r.guess_category || null,
        account: r.guess_account || null,
        ...(r.guess_account_guessed ? { account_guessed: true } : {}),
        ...(r.order_no ? { order_no: r.order_no } : {}),
      })),
      no_account: p.noAccount.slice(0, 20).map((r) => ({
        date: r.txn_date, amount: yuan(r.amount_cents),
        merchant: r.merchant || r.note || null, order_no: r.order_no || null,
      })),
      hint: '把笔数、金额范围和前几笔念给用户核对；确认后带 token 再调一次（confirm=true）即可按这份预览入库，不会重新解析'
        + (p.warnings && p.warnings.length ? '；warnings 里有解析阶段发现的问题（缺收/支列 / 绑错列 / 日期口径），先跟用户确认再入库' : ''),
    };
  }
  const token = String(body.token || '').trim();
  if (!token) throw apiErr('invalid_request', 400, 'confirm=true 必须带预览返回的 token：没核对过的内容不能入库');
  // 默认账户既可以给 id 也可以给名字（智能体手上只有名字）
  const defName = body.default_account || body.default_account_name;
  // 非数字的 id 原来会变成 NaN → pickAccount 当 null → 静默变成「没有默认账户」，调用方以为设上了
  const rawDefId = body.default_account_id;
  if (rawDefId !== undefined && rawDefId !== null && rawDefId !== '' && !Number.isInteger(Number(rawDefId))) {
    throw apiErr('invalid_request', 400, `default_account_id「${rawDefId}」不是整数 id（也可以用 default_account 传账户名）`);
  }
  const defId = rawDefId ? Number(rawDefId) : (defName ? resolveAccount(ledgerId, defName, { autoCreate: false }) : null);
  if (defName && !defId) throw apiErr('account_not_found', 404, `默认账户「${defName}」不存在（先用 list_accounts 查）`);
  // 按 id 传的默认账户也要拦已停用（按名字传会被 resolveAccount 的 409 拦下）
  assertActiveAccount(ledgerId, defId);
  let r;
  try {
    r = importFlow.commitImport({
      ledgerId, userId, token,
      // 「不计收支」行默认入库：账单里的每一行都要入库，只有显式传 false 才不导
      // 缺省是 true（账单每一行都要入库）：传 1 / "1" 必须算 true —— 原来只认 true / 'true'，
      // 传 1 反而变成「跳过不计收支行」，调用方以为全导了、实际少一批
      includeNeutral: body.include_neutral === undefined || body.include_neutral === null
        ? true
        : u.isTrue(body.include_neutral),
      autoCreateAccount: body.auto_create_account === undefined ? true : u.isTrue(body.auto_create_account),
      defaultAccountId: defId,
    });
  } catch (e) {
    throw apiErr('invalid_request', 400, e.message, e);
  }
  auth.audit(req, 'import.commit', { ledgerId, detail: `开放API·${req.openAuth.tokenName} ${r.fileName} 导入 ${r.imported} 笔` });
  return {
    confirmed: true,
    file_name: r.fileName,
    imported: r.imported,
    skipped: r.skipped,
    failed: r.failed,
    accounts_created: r.createdAccounts || [],
    guessed_accounts: r.guessedAccounts || 0,
    // 「不计收支」行里用默认账户兜底的条数 + 解析层行数：解析阶段丢的行不在 import_jobs 的账上，只能在这里给出来
    fallback_accounts: r.fallbackAccounts || 0,
    parse: r.parse || null,
    warnings: r.warnings || [],
    failed_rows: (r.failedRows || []).slice(0, 50).map((x) => ({
      date: x.txn_date, amount: Number(x.amount_cents || 0) / 100,
      merchant: x.merchant || null, order_no: x.order_no || null, reason: x.reason,
    })),
  };
}

router.post('/import', rateLimit.bigInflight, bigJson, async (req, res) => {
  const out = await importFlow.runExclusive(() => runOpenImportSync(req, req.body || {}));
  try {
    if (!out.ok) return sendApiError(res, out.error);
    return res.json({ ok: true, ...out.value });
  } catch { /* 回包时客户端已断开：异步处理器里抛出去会变成未捕获的 Promise 拒绝 */ }
});

/* ---------------------------- 记录 / 截图回查 ----------------------------- */

/** 最近记账（含关联的账单截图），便于外部工具在聊天里回执「记好了 + 原图」 */
function recentOpenTransactions(ledgerId, limit, userId) {
  const n = Math.min(50, Math.max(1, Math.trunc(Number(limit)) || 10));
  const rows = all(
    `SELECT t.id, t.type, t.amount_cents, t.currency, t.txn_date, t.merchant, t.note, t.source, t.created_at,
            c.name AS category_name, pc.name AS category_parent, a.name AS account_name
     FROM transactions t
     LEFT JOIN categories c ON c.id = t.category_id
     LEFT JOIN categories pc ON pc.id = c.parent_id
     LEFT JOIN accounts a ON a.id = t.account_id
     WHERE t.ledger_id = ? AND t.deleted_at IS NULL
     ORDER BY t.txn_date DESC, t.id DESC LIMIT ?`,
    ledgerId, n
  );
  const imgMap = att.listByTxnIds(rows.map((r) => r.id));
  return rows.map((r) => ({
    ...r,
    category_path: categoryPathOf(r),
    images: (imgMap.get(Number(r.id)) || []).map((i) => ({ id: i.id, path: att.signedUrl(i.rel_path, { ledgerId, userId }), size: i.size })),
  }));
}

router.get('/transactions/recent', (req, res) => {
  const transactions = recentOpenTransactions(req.openAuth.ledgerId, req.query.limit, req.openAuth.userId);
  res.json({ ok: true, count: transactions.length, transactions });
});

/* --------------------------- 查 / 改 / 删单笔 --------------------------- */

/**
 * 分类给外部工具的口径：完整路径（父/子），没有分类就是 null。四个读接口必须一致 ——
 * 只给叶子名的话，智能体把它写回去时 resolveCategory 会命中同名的另一个分类
 * （默认种子里就有「交通/车险」与「保险/车险」、「娱乐/玩具」与「育儿/玩具」），流水被静默改到别的分类。
 */
const categoryPathOf = (t) => (t.category_parent ? `${t.category_parent}/${t.category_name}` : (t.category_name || null));

/** 给外部工具看的流水形状：金额用元，带分类路径与账户名 */
function openTxnShape(t) {
  return {
    id: Number(t.id),
    type: t.type,
    date: t.txn_date,
    amount: Number(t.amount_cents) / 100,
    currency: t.currency,
    merchant: t.merchant || null,
    note: t.note || null,
    category: categoryPathOf(t),
    account: t.account_name || null,
    to_account: t.to_account_name || null,
    source: t.source,
  };
}

/**
 * 按条件查流水：日期区间 / 类型 / 账户 / 分类 / 关键词 + 分页（REST 与 MCP 共用）。
 * 分类或账户名对不上时返回空列表而不是「不筛」——那会把全部流水交给调用方。
 */
function listOpenTransactions(ledgerId, q = {}) {
  const empty = { total: 0, page: 1, pages: 1, transactions: [] };
  // 未知 type 必须报错：原来兜底成「不筛」，智能体传「退款」这类词会拿到全部流水，
  // 还以为这就是筛选结果
  const rawType = String(q.type || '').trim();
  if (rawType && !Object.hasOwn(TYPE_ALIASES, rawType)) {
    throw apiErr('invalid_request', 400, `未知的 type「${rawType}」，可用值：${TXN_TYPES.map((t) => t.key).join(' / ')}`);
  }
  const f = {
    type: rawType && Object.hasOwn(TYPE_ALIASES, rawType) ? TYPE_ALIASES[rawType] : '',
    from: openFilterDate(q.from, 'from'),
    to: openFilterDate(q.to, 'to'),
    keyword: String(q.q || q.keyword || '').trim(),
    sort: 'date_desc',
    // 传了但不是正整数就报错（与 from / to / type 的严格 400 同一口径）：原来静默夹紧，
    // 调用方以为翻过页 / 筛过条数，实际拿到的是默认 20 条或被夹到 200 条
    page: positiveIntParam(q.page, 'page', 1),
    pageSize: positiveIntParam(q.limit, 'limit', 20, 200),
  };
  const catName = String(q.category || '').trim();
  if (catName) {
    const c = resolveCategory(ledgerId, catName, null);
    if (!c) return empty;
    f.categoryId = Number(c.id);
  }
  const accName = String(q.account || '').trim();
  if (accName) {
    // 过滤路径不抛错：账户名对不上（**含已停用的同名账户**）一律返回空列表 —— 工具描述承诺的就是这个口径。
    // 原来遇到已停用账户会抛 409，智能体拿不到任何流水也无从自行修复（分类侧同名时是静默空列表）。
    let id = null;
    try { id = resolveAccount(ledgerId, accName, { autoCreate: false }); } catch (e) {
      if (!e || e.code !== 'account_archived') throw e;
    }
    if (!id) return empty;
    f.accountId = id;
  }
  const result = txn.listTransactions(ledgerId, f);
  return {
    total: result.total, page: result.page, pages: result.pages,
    transactions: result.rows.map(openTxnShape),
  };
}

router.get('/transactions', (req, res) => {
  try {
    res.json({ ok: true, ...listOpenTransactions(req.openAuth.ledgerId, req.query || {}) });
  } catch (e) {
    sendApiError(res, e);
  }
});

// id 只匹配数字：否则 /transactions/recent 会先落到这条路由上
router.get('/transactions/:id(\\d+)', (req, res) => {
  try {
    res.json({ ok: true, transaction: getOpenTransaction(req, Number(req.params.id)) });
  } catch (e) {
    sendApiError(res, e);
  }
});

/** 取单笔（REST 与 MCP 共用）：不存在抛 404 */
function getOpenTransaction(req, id) {
  const t = txn.getTransaction(id, req.openAuth.ledgerId);
  if (!t) throw apiErr('not_found', 404, '记录不存在');
  return openTxnShape(t);
}

/** 改单笔（REST 与 MCP 共用）：只覆盖传了的字段，没传的沿用原值；失败抛错 */
function updateOpenTransactionOnce(req, id, body = {}) {
  const { ledgerId } = req.openAuth;
  const old = txn.getTransaction(id, ledgerId);
  if (!old) throw apiErr('not_found', 404, '记录不存在');
  const rawType = body.type == null ? '' : String(body.type).trim();
  const type = rawType ? (Object.hasOwn(TYPE_ALIASES, rawType) ? TYPE_ALIASES[rawType] : '') : old.type;
  if (!type) throw apiErr('invalid_request', 400, `未知的 type「${rawType}」，可用值：${Object.keys(TYPE_ALIASES).join(' / ')}`);
  const amountCents = (body.amount != null || body.amount_cents != null) ? parseAmount(body, type) : Number(old.amount_cents);
  if (!amountCents) throw apiErr('invalid_request', 400, '金额无效（请传 amount，单位：元）');
  const rate = body.rate != null ? Number(body.rate) : Number(old.rate);
  const curRaw = body.currency != null ? String(body.currency).trim().toUpperCase() : old.currency;
  if (!/^[A-Z]{3,5}$/.test(curRaw)) throw apiErr('invalid_request', 400, 'currency 须是 3–5 位字母的币种代码（如 CNY、USD）');
  const currency = txn.assertCurrencyRate(curRaw, rate);
  const isTransfer = ['transfer', 'invest_buy', 'invest_sell'].includes(type);
  const kind = type === 'income' || ['refund', 'interest', 'repay_receive', 'reimburse'].includes(type) ? 'income' : 'expense';
  // 传了名字就必须解析得到：解析不到就报错，不能静默把分类 / 账户清空（那样调用方以为改成了别的）
  let categoryId = old.category_id ?? null;
  if (body.category != null) {
    const c = resolveCategory(ledgerId, body.category, kind);
    if (!c) throw apiErr('invalid_request', 400, `分类「${body.category}」不存在（先用 list_categories 或 GET /api/open/categories 查）`);
    categoryId = Number(c.id);
  }
  const mustExist = (name, label) => {
    const id = resolveAccount(ledgerId, name, { autoCreate: false });
    if (!id) throw apiErr('account_not_found', 404, `${label}「${name}」不存在（先用 list_accounts 查）`);
    return id;
  };
  const accountId = body.account != null ? mustExist(body.account, '账户') : old.account_id;
  const toAccountId = body.to_account != null
    ? (isTransfer ? mustExist(body.to_account, '转入账户') : null)
    : (isTransfer ? old.to_account_id : null);
  txn.updateTransaction(id, ledgerId, {
    type, amount_cents: amountCents, currency, rate,
    account_id: accountId, to_account_id: toAccountId, category_id: categoryId,
    txn_date: openTxnDate(body.date || body.txn_date, old.txn_date),
    note: body.note != null ? body.note : old.note,
    merchant: body.merchant != null ? body.merchant : old.merchant,
    status: old.status,
    is_reimbursable: body.is_reimbursable != null ? (u.isTrue(body.is_reimbursable) ? 1 : 0) : old.is_reimbursable,
    // 标签必须显式回填：内核按「替换」处理，传空会把原有标签清掉
    tags: body.tags != null ? body.tags : (old.tag_names || ''),
    // 分摊也必须回填：内核只在传了 splits 时才校验「分摊合计 ≤ 这一笔的金额」。
    // 不传的话把金额改小会让分摊合计反超，之后网页编辑这笔会被 assertSplits 拦住、任何字段都改不动。
    splits: txn.splitsOf(id),
  });
  auth.audit(req, 'api.txn.update', { ledgerId, entity: 'transaction', entityId: id, detail: `开放API·${req.openAuth.tokenName} 修改` });
  return openTxnShape(txn.getTransaction(id, ledgerId));
}

/** 删单笔（REST 与 MCP 共用）：软删，余额与借贷台账跟着重算；不存在或已删抛 404 */
function deleteOpenTransactionOnce(req, id) {
  const { ledgerId } = req.openAuth;
  if (!txn.softDelete(id, ledgerId)) throw apiErr('not_found', 404, '记录不存在或已删除');
  auth.audit(req, 'api.txn.delete', { ledgerId, entity: 'transaction', entityId: id, detail: `开放API·${req.openAuth.tokenName} 删除` });
  return { id, deleted: true };
}

router.patch('/transactions/:id(\\d+)', (req, res) => {
  try {
    res.json({ ok: true, transaction: updateOpenTransaction(req, Number(req.params.id), req.body || {}) });
  } catch (e) {
    sendApiError(res, e);
  }
});

router.delete('/transactions/:id(\\d+)', (req, res) => {
  try {
    res.json({ ok: true, ...deleteOpenTransaction(req, Number(req.params.id)) });
  } catch (e) {
    sendApiError(res, e);
  }
});

/* ------------------------------- 账户管理 -------------------------------- */

/** 账户的对外形状：金额用元，带类型与图标 */
function openAccountShape(a) {
  return {
    id: Number(a.id),
    name: a.name,
    type: a.type,
    type_label: ACCOUNT_TYPE_MAP[a.type]?.label || a.type,
    icon: a.icon,
    currency: a.currency,
    balance: Number(a.balance_cents) / 100,
    initial_balance: Number(a.initial_cents) / 100,
    credit_limit: a.credit_limit != null ? Number(a.credit_limit) / 100 : null,
    include_in_net: !!a.include_in_net,
    is_archived: !!a.is_archived,
  };
}

/** 在用账户列表（REST 与 MCP 共用） */
function listOpenAccounts(ledgerId, includeArchived = false) {
  // 已停用的账户默认不列（智能体不该往里记账）；include_archived 给「恢复停用账户」留一条路 ——
  // 否则 archive_account {restore:true} 在开放 API 里根本不可达（拿不到已停用账户的 id）
  const rows = includeArchived ? [...fd.accounts(ledgerId), ...fd.archivedAccounts(ledgerId)] : fd.accounts(ledgerId);
  return rows.map(openAccountShape);
}

function accountRow(ledgerId, id) {
  const row = get('SELECT * FROM accounts WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!row) throw apiErr('not_found', 404, '账户不存在');
  return openAccountShape(row);
}

/** 核心抛的错转成带状态码的 API 错误：账户不存在是 404，其余是参数问题 */
function accountErr(e) {
  // 优先看机器可读的 code，文案比对只作兜底（万一有新增路径忘了带 code，不会退化成 400）
  const notFound = isNotFound(e) || e.message === '账户不存在';
  // 第四个参数 cause 不能省：没有它，SQLITE_BUSY / 磁盘满这类瞬态故障会被分类成 400 + retryable:false，
  // 调用方判定「参数错了、重试没意义」而放弃，实际重试就能成功
  return apiErr(notFound ? 'not_found' : 'invalid_request', notFound ? 404 : 400, e.message, e);
}

/**
 * 开放 API 传了账户类型就必须认识：内核会静默落成 cash（新建）/ 保持原类型（修改），调用方以为改了。
 * 网页表单只有合法选项、落成 cash 是有意的兜底；接口侧不能这样。
 */
function assertOpenAccountType(body) {
  const t = body && body.type;
  if (t === undefined || t === null || t === '') return;
  if (!Object.hasOwn(ACCOUNT_TYPE_MAP, t)) {
    throw apiErr('invalid_request', 400, `未知的账户类型「${String(t)}」，可用值：${Object.keys(ACCOUNT_TYPE_MAP).join(' / ')}`);
  }
}

function createOpenAccountOnce(req, body) {
  const { ledgerId } = req.openAuth;
  assertOpenAccountType(body);
  let created;
  try {
    created = acc.createAccount(ledgerId, body);
  } catch (e) {
    throw accountErr(e);
  }
  auth.audit(req, 'account.create', { ledgerId, entity: 'account', entityId: created.id, detail: `开放API·${req.openAuth.tokenName}` });
  return accountRow(ledgerId, created.id);
}

/** 改账户：PATCH 语义，没传的字段保持原值（网页表单是另一套语义，见 lib/accounts.js） */
function updateOpenAccountOnce(req, id, body) {
  const { ledgerId } = req.openAuth;
  assertOpenAccountType(body);
  try {
    acc.updateAccount(ledgerId, id, body, { patch: true });
  } catch (e) {
    throw accountErr(e);
  }
  auth.audit(req, 'account.update', { ledgerId, entity: 'account', entityId: id, detail: `开放API·${req.openAuth.tokenName}` });
  return accountRow(ledgerId, id);
}

/** 余额调整：账面余额对齐到实际值，差额记一笔「余额调整」流水（可审计、不进收支） */
function adjustOpenAccountBalanceOnce(req, id, body) {
  const { ledgerId, userId } = req.openAuth;
  let r;
  try {
    // REST 调用方习惯传 date（与 /transactions 一致），网页表单传的是 adjust_date：两个都认，
    // 不传才落今天（内核会校验日期格式，非法的直接报错）
    r = acc.adjustBalance(ledgerId, id, { ...body, adjust_date: body.adjust_date || body.date }, userId);
  } catch (e) {
    throw accountErr(e);
  }
  if (r.delta !== 0) {
    auth.audit(req, 'account.adjust', { ledgerId, entity: 'account', entityId: id, detail: `开放API·${req.openAuth.tokenName} ${r.delta}` });
  }
  return { adjusted: r.delta !== 0, delta: r.delta / 100, account: accountRow(ledgerId, id) };
}

function archiveOpenAccountOnce(req, id, archived) {
  const { ledgerId } = req.openAuth;
  try {
    acc.setArchived(ledgerId, id, archived);
  } catch (e) {
    throw accountErr(e);
  }
  auth.audit(req, 'account.archive', { ledgerId, entity: 'account', entityId: id, detail: `开放API·${req.openAuth.tokenName} ${archived ? '停用' : '恢复'}` });
  return accountRow(ledgerId, id);
}

/**
 * 分类列表（REST 侧补一个端点）：报错文案让人「先用 list_categories 查」，那是 MCP 的工具名，
 * REST 调用方没有对应端点可以查。
 */
router.get('/categories', (req, res) => {
  const cats = fd.flatCategories(req.openAuth.ledgerId);
  res.json({
    ok: true,
    expense: cats.filter((c) => c.kind === 'expense').map((c) => c.path),
    income: cats.filter((c) => c.kind === 'income').map((c) => c.path),
  });
});

router.get('/accounts', (req, res) => {
  res.json({ ok: true, accounts: listOpenAccounts(req.openAuth.ledgerId, u.isTrue(req.query.include_archived)) });
});

router.post('/accounts', (req, res) => {
  try {
    res.json({ ok: true, account: createOpenAccount(req, req.body || {}) });
  } catch (e) {
    sendApiError(res, e);
  }
});

router.patch('/accounts/:id(\\d+)', (req, res) => {
  try {
    res.json({ ok: true, account: updateOpenAccount(req, Number(req.params.id), req.body || {}) });
  } catch (e) {
    sendApiError(res, e);
  }
});

router.post('/accounts/:id(\\d+)/adjust', (req, res) => {
  try {
    res.json({ ok: true, ...adjustOpenAccountBalance(req, Number(req.params.id), req.body || {}) });
  } catch (e) {
    sendApiError(res, e);
  }
});

router.post('/accounts/:id(\\d+)/archive', (req, res) => {
  try {
    // restore 用 isTrue：字符串 "false" 是真值，原来 `!restore` 会把「恢复」执行成「停用」（方向反了）
    const archived = !u.isTrue((req.body || {}).restore);
    res.json({ ok: true, account: archiveOpenAccount(req, Number(req.params.id), archived, req.body || {}) });
  } catch (e) {
    sendApiError(res, e);
  }
});

/* --------------------- 预算 / 周期账单 / 订阅（读 + 建） --------------------- */

/** 名字 → id：解析不到必须报错 —— 静默返回 null 会让规则 / 订阅建成功但没有分类，到期自动记出来的流水全部无分类 */
function idOfCategory(ledgerId, name) {
  if (!name) return null;
  const c = resolveCategory(ledgerId, name, null);
  if (!c) throw apiErr('category_not_found', 404, `分类「${name}」不存在（先用 list_categories 或 GET /api/open/categories 查）`);
  return Number(c.id);
}
/** 名字 → id：智能体手上只有名字；解析不到必须报错——静默返回 null 会让核销 / 存入悄悄改用台账或目标上记的账户 */
function idOfAccount(ledgerId, name) {
  if (!name) return null;
  const id = resolveAccount(ledgerId, name, { autoCreate: false });
  if (!id) throw apiErr('account_not_found', 404, `账户「${name}」不存在（先用 list_accounts 查）`);
  return id;
}

/**
 * 按 id 传账户 / 分类时也要拦已停用：按名字传会被 resolveAccount 的 409 拦下，按 id 传却静默通过 ——
 * 钱就记进了用户明确停用的账户（list_accounts 只返回在用的，智能体无从发现）。两条口径必须一致。
 */
function assertActiveAccount(ledgerId, id) {
  if (!id) return;
  const row = get('SELECT is_archived FROM accounts WHERE id = ? AND ledger_id = ?', Number(id), ledgerId);
  if (row && Number(row.is_archived)) {
    throw apiErr('account_archived', 409, `账户（id ${id}）已停用：请先在「账户管理」里恢复它，或换一个账户`);
  }
}

function assertActiveCategory(ledgerId, id) {
  if (!id) return;
  const row = get('SELECT is_archived FROM categories WHERE id = ? AND (ledger_id IS NULL OR ledger_id = ?)', Number(id), ledgerId);
  if (row && Number(row.is_archived)) {
    throw apiErr('category_archived', 409, `分类（id ${id}）已停用：请先在「分类管理」里恢复它，或换一个分类`);
  }
}

/**
 * 改单条记录时把「分类名 / 账户名」解析成 id：没传就原样不碰（保持原值），
 * 传了却解析不到就报错（与 update_transaction 同一口径：静默返回 null 会让调用方以为改成了别的）。
 */
function patchIds(ledgerId, body) {
  const out = {};
  // 不管按名字还是按 id 传，已停用的账户 / 分类都要拦（与创建侧同一口径）：
  // 按 id 传原来静默通过，订阅改完就往用户明确停用的账户里扣钱。
  if (body.category !== undefined) {
    const c = resolveCategory(ledgerId, body.category, null);
    if (!c) throw apiErr('invalid_request', 400, `分类「${body.category}」不存在（先用 list_categories 或 GET /api/open/categories 查）`);
    out.category_id = Number(c.id);
  }
  if (body.category_id !== undefined) assertActiveCategory(ledgerId, body.category_id);
  if (body.account !== undefined) out.account_id = idOfAccount(ledgerId, body.account);
  if (body.account_id !== undefined) assertActiveAccount(ledgerId, body.account_id);
  return out;
}

/** 内核抛的错转成带状态码的 API 错误：notFoundMessage 那一类是 404，其余是参数问题 */
function planErr(e, notFoundMessage) {
  // 同上：优先机器可读的 code，文案比对只作兜底
  const notFound = isNotFound(e) || e.message === notFoundMessage;
  // 同 accountErr：cause 决定数据库故障能不能被认成可重试
  return apiErr(notFound ? 'not_found' : 'invalid_request', notFound ? 404 : 400, e.message, e);
}

function listOpenBudgets(ledgerId) {
  const rows = all(
    `SELECT b.*, c.name AS category_name, a.name AS account_name
     FROM budgets b LEFT JOIN categories c ON c.id = b.category_id LEFT JOIN accounts a ON a.id = b.account_id
     WHERE b.ledger_id = ? ORDER BY b.is_active DESC, b.id`,
    ledgerId
  );
  return rows.map((b) => {
    const range = sch.budgetPeriodRange(b, new Date());
    const used = sch.budgetUsedInRange(b, range.start, range.end);
    const amount = Number(b.amount_cents);
    return {
      id: Number(b.id),
      name: b.name,
      scope: b.scope,
      category: b.category_name || null,
      account: b.account_name || null,
      period: b.period,
      amount: amount / 100,
      used: used / 100,
      remain: (amount - used) / 100,
      alert_pct: Number(b.alert_pct),
      is_active: !!b.is_active,
      range: range.label,
    };
  });
}

function createOpenBudgetOnce(req, body) {
  const { ledgerId } = req.openAuth;
  // 名字解析放在 try 外面：账户名不存在抛的 account_not_found 不能被 catch 改写成 invalid_request
  const categoryId = body.category ? idOfCategory(ledgerId, body.category) : body.category_id;
  const accountId = body.account ? idOfAccount(ledgerId, body.account) : body.account_id;
  assertActiveCategory(ledgerId, categoryId);
  assertActiveAccount(ledgerId, accountId);
  // 预算额度只能按本位币：已用金额是按本位币累计的，给外币额度会直接拿两种单位相减，预警线完全失真
  const cur = String(body.currency || '').trim().toUpperCase();
  if (cur && cur !== txn.baseCurrency()) {
    throw apiErr('invalid_request', 400, `预算币种只能是本位币（${txn.baseCurrency()}）：已用金额按本位币累计，外币额度会让预警线失真`);
  }
  let created;
  try {
    created = planningLib.createBudget(ledgerId, {
      ...body,
      category_id: categoryId,
      account_id: accountId,
      amount: amt(body.amount),
      currency: txn.baseCurrency(),
    });
  } catch (e) {
    throw apiErr('invalid_request', 400, e.message, e);
  }
  auth.audit(req, 'budget.create', { ledgerId, entity: 'budget', entityId: created.id, detail: `开放API·${req.openAuth.tokenName} ${created.name}` });
  return { id: created.id, name: created.name };
}

function listOpenRecurring(ledgerId) {
  const rows = all('SELECT * FROM recurring_rules WHERE ledger_id = ? ORDER BY is_active DESC, next_run_at', ledgerId);
  const cats = fd.flatCategories(ledgerId);
  const accs = fd.accounts(ledgerId);
  const nameOf = (list, id) => list.find((x) => Number(x.id) === Number(id))?.name || null;
  const pathOf = (id) => cats.find((x) => Number(x.id) === Number(id))?.path || null;
  return rows.map((r) => {
    let payload;
    try { payload = JSON.parse(r.payload); } catch { payload = null; }
    return {
      id: Number(r.id),
      name: r.name,
      frequency: r.frequency,
      interval_n: Number(r.interval_n) || 1,
      next_run_at: r.next_run_at,
      auto_post: !!r.auto_post,
      is_active: !!r.is_active,
      items: sch.ruleItems(payload).map((i) => ({
        type: i.type,
        amount: Number(i.amount_cents) / 100,
        category: i.category_id ? pathOf(i.category_id) : null,
        account: i.account_id ? nameOf(accs, i.account_id) : null,
        to_account: i.to_account_id ? nameOf(accs, i.to_account_id) : null,
      })),
    };
  });
}

/** 建周期账单：智能体给的是名字，核心要的是 id；默认「仅提醒」，自动入账要显式开 */
function createOpenRecurringOnce(req, body) {
  const { ledgerId, userId } = req.openAuth;
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) throw apiErr('invalid_request', 400, 'items 至少要有一项明细');
  // 明细类型必须是三种之一：原来未知值静默落成 expense（MCP 侧有 z.enum 拦，REST 侧没有）
  for (const [i, it] of items.entries()) {
    if (it.type !== undefined && !['expense', 'income', 'transfer'].includes(it.type)) {
      throw apiErr('invalid_request', 400, `第 ${i + 1} 项明细的 type「${String(it.type)}」不支持，只能是 expense / income / transfer`);
    }
  }
  // 按 id 传的账户 / 分类也要拦已停用（按名字传的已经被 idOfAccount / idOfCategory 拦下）
  const catIdOf = (i) => { const id = i.category ? idOfCategory(ledgerId, i.category) : i.category_id; assertActiveCategory(ledgerId, id); return id ?? ''; };
  const accIdOf = (i) => { const id = i.account ? idOfAccount(ledgerId, i.account) : i.account_id; assertActiveAccount(ledgerId, id); return id ?? ''; };
  const toAccIdOf = (i) => { const id = i.to_account ? idOfAccount(ledgerId, i.to_account) : i.to_account_id; assertActiveAccount(ledgerId, id); return id ?? ''; };
  // 到期自动记账只能在网页端开启（建错一条会每月自动记错账，智能体撤不回来）：MCP 的工具 schema 里
  // 没有这个字段（zod 会剥掉），REST 原来照收 —— 两条入口对同一能力口径不同。
  if (body.auto_post === true || body.auto_post === 'true' || body.auto_post === 1 || body.auto_post === '1') {
    throw apiErr('forbidden', 403, '到期自动记账只能在网页端开启：请到「周期账单」页面勾选');
  }
  const built = {
    ...body,
    auto_post: body.auto_post === true || body.auto_post === 'true',
    item_type: items.map((i) => i.type || 'expense'),
    item_amount: items.map((i) => String(i.amount ?? '')),
    item_category_id: items.map(catIdOf),
    item_account_id: items.map(accIdOf),
    item_to_account_id: items.map(toAccIdOf),
    item_note: items.map((i) => i.note || ''),
  };
  let created;
  try {
    created = planningLib.createRecurring(ledgerId, built, userId);
  } catch (e) {
    throw apiErr('invalid_request', 400, e.message, e);
  }
  auth.audit(req, 'recurring.create', { ledgerId, entity: 'recurring', entityId: created.id, detail: `开放API·${req.openAuth.tokenName} ${created.name}` });
  return { id: created.id, name: created.name, next_run_at: created.next, auto_post: !!built.auto_post };
}

function listOpenSubscriptions(ledgerId) {
  const rows = all(
    `SELECT s.*, a.name AS account_name FROM subscriptions s LEFT JOIN accounts a ON a.id = s.account_id
     WHERE s.ledger_id = ? ORDER BY s.status, s.next_charge_at`,
    ledgerId
  );
  return rows.map((s) => ({
    id: Number(s.id),
    name: s.name,
    plan: s.plan || null,
    amount: Number(s.amount_cents) / 100,
    currency: s.currency,
    cycle: s.cycle,
    cycle_n: Number(s.cycle_n) || 1,
    next_charge_at: s.next_charge_at,
    account: s.account_name || null,
    auto_renew: !!s.auto_renew,
    status: s.status,
    monthly_cost: subsLib.monthlyCents(s) / 100,
  }));
}

/** 建订阅：默认不自动扣费——智能体建错一条会每月自动记错账，要自动扣费得显式打开并给账户 */
function createOpenSubscriptionOnce(req, body) {
  const { ledgerId, userId } = req.openAuth;
  const accountId = body.account ? idOfAccount(ledgerId, body.account) : body.account_id;
  const categoryId = body.category ? idOfCategory(ledgerId, body.category) : body.category_id;
  assertActiveAccount(ledgerId, accountId);
  assertActiveCategory(ledgerId, categoryId);
  // 自动扣费同样只能在网页端开启（与周期账单的 auto_post 同一口径）
  if (body.auto_renew === true || body.auto_renew === 'true' || body.auto_renew === 1 || body.auto_renew === '1') {
    throw apiErr('forbidden', 403, '自动扣费只能在网页端开启：请到「订阅」页面勾选');
  }
  const built = {
    ...body,
    account_id: accountId ?? '',
    category_id: categoryId ?? '',
    amount: amt(body.amount),
    auto_renew: body.auto_renew === true || body.auto_renew === 'true',
  };
  let created;
  try {
    created = subsLib.createSubscription(ledgerId, built, userId);
  } catch (e) {
    throw apiErr('invalid_request', 400, e.message, e);
  }
  auth.audit(req, 'subscription.create', { ledgerId, entity: 'subscription', entityId: created.id, detail: `开放API·${req.openAuth.tokenName} ${created.name}` });
  return {
    id: created.id,
    name: created.name,
    amount: created.amount_cents / 100,
    currency: created.currency,
    cycle: created.cycle,
    next_charge_at: created.next_charge_at,
    auto_renew: !!created.auto_renew,
  };
}

/* ----------------- 预算 / 周期账单 / 订阅：改与删（只给 MCP，不开 REST 端点） ----------------- */

function updateOpenBudgetOnce(req, id, body) {
  const { ledgerId } = req.openAuth;
  // 名字解析放在 try 外面：账户名不存在抛的 account_not_found 不能被 catch 改写成 invalid_request
  const ids = patchIds(ledgerId, body);
  let updated;
  try {
    updated = planningLib.updateBudget(ledgerId, id, { ...body, ...ids, amount: amt(body.amount) });
  } catch (e) {
    throw planErr(e, '预算不存在');
  }
  auth.audit(req, 'budget.update', { ledgerId, entity: 'budget', entityId: id, detail: `开放API·${req.openAuth.tokenName} ${updated.name}` });
  return { id: updated.id, name: updated.name };
}

function deleteOpenBudgetOnce(req, id) {
  const { ledgerId } = req.openAuth;
  const deleted = planningLib.deleteBudget(ledgerId, id);
  if (!deleted) throw apiErr('not_found', 404, '预算不存在或已删除');
  auth.audit(req, 'budget.delete', { ledgerId, entity: 'budget', entityId: id, detail: `开放API·${req.openAuth.tokenName} ${deleted.name}` });
  return { id: deleted.id, deleted: true, name: deleted.name };
}

function updateOpenRecurringOnce(req, id, body) {
  const { ledgerId, userId } = req.openAuth;
  const built = { ...body };
  // 传了 items 就整体替换明细（映射成内核认的 item_* 数组）；不传就保持原明细
  if (Array.isArray(body.items)) {
    const items = body.items;
    if (!items.length) throw apiErr('invalid_request', 400, 'items 至少要有一项明细');
    built.item_type = items.map((i) => i.type || 'expense');
    built.item_amount = items.map((i) => String(i.amount ?? ''));
    built.item_category_id = items.map((i) => (i.category ? (idOfCategory(ledgerId, i.category) ?? '') : (i.category_id ?? '')));
    built.item_account_id = items.map((i) => (i.account ? (idOfAccount(ledgerId, i.account) ?? '') : (i.account_id ?? '')));
    built.item_to_account_id = items.map((i) => (i.to_account ? (idOfAccount(ledgerId, i.to_account) ?? '') : (i.to_account_id ?? '')));
    built.item_note = items.map((i) => i.note || '');
  }
  let updated;
  try {
    updated = planningLib.updateRecurring(ledgerId, id, built, userId);
  } catch (e) {
    throw planErr(e, '周期账单不存在');
  }
  auth.audit(req, 'recurring.update', { ledgerId, entity: 'recurring', entityId: id, detail: `开放API·${req.openAuth.tokenName} ${updated.name}` });
  return { id: updated.id, name: updated.name, next_run_at: updated.next };
}

function deleteOpenRecurringOnce(req, id) {
  const { ledgerId } = req.openAuth;
  const deleted = planningLib.deleteRecurring(ledgerId, id);
  if (!deleted) throw apiErr('not_found', 404, '周期账单不存在或已删除');
  auth.audit(req, 'recurring.delete', { ledgerId, entity: 'recurring', entityId: id, detail: `开放API·${req.openAuth.tokenName} ${deleted.name}` });
  return { id: deleted.id, deleted: true, name: deleted.name };
}

function updateOpenSubscriptionOnce(req, id, body) {
  const { ledgerId, userId } = req.openAuth;
  const ids = patchIds(ledgerId, body);
  let updated;
  try {
    updated = subsLib.updateSubscription(ledgerId, id, { ...body, ...ids, amount: amt(body.amount) }, userId);
  } catch (e) {
    throw planErr(e, '订阅不存在');
  }
  auth.audit(req, 'subscription.update', { ledgerId, entity: 'subscription', entityId: id, detail: `开放API·${req.openAuth.tokenName} ${updated.name}` });
  return {
    id: updated.id,
    name: updated.name,
    amount: updated.amount_cents / 100,
    currency: updated.currency,
    cycle: updated.cycle,
    next_charge_at: updated.next_charge_at,
    auto_renew: !!updated.auto_renew,
    status: updated.status,
  };
}

function deleteOpenSubscriptionOnce(req, id) {
  const { ledgerId } = req.openAuth;
  const deleted = subsLib.deleteSubscription(ledgerId, id);
  if (!deleted) throw apiErr('not_found', 404, '订阅不存在或已删除');
  auth.audit(req, 'subscription.delete', { ledgerId, entity: 'subscription', entityId: id, detail: `开放API·${req.openAuth.tokenName} ${deleted.name}` });
  return { id: deleted.id, deleted: true, name: deleted.name };
}

router.get('/budgets', (req, res) => {
  res.json({ ok: true, budgets: listOpenBudgets(req.openAuth.ledgerId) });
});

router.post('/budgets', (req, res) => {
  try {
    res.json({ ok: true, ...createOpenBudget(req, req.body || {}) });
  } catch (e) {
    sendApiError(res, e);
  }
});

router.get('/recurring', (req, res) => {
  res.json({ ok: true, rules: listOpenRecurring(req.openAuth.ledgerId) });
});

router.post('/recurring', (req, res) => {
  try {
    res.json({ ok: true, ...createOpenRecurring(req, req.body || {}) });
  } catch (e) {
    sendApiError(res, e);
  }
});

router.get('/subscriptions', (req, res) => {
  res.json({ ok: true, subscriptions: listOpenSubscriptions(req.openAuth.ledgerId) });
});

router.post('/subscriptions', (req, res) => {
  try {
    res.json({ ok: true, ...createOpenSubscription(req, req.body || {}) });
  } catch (e) {
    sendApiError(res, e);
  }
});

/* --------------------------- 储蓄目标 / 借贷台账 --------------------------- */

function listOpenGoals(ledgerId) {
  const rows = all(
    `SELECT g.*, a.name AS account_name FROM goals g LEFT JOIN accounts a ON a.id = g.account_id
     WHERE g.ledger_id = ? ORDER BY CASE g.status WHEN 'active' THEN 0 ELSE 1 END, g.id`,
    ledgerId
  );
  return rows.map((g) => {
    const target = Number(g.target_cents);
    const saved = Number(g.saved_cents);
    return {
      id: Number(g.id),
      name: g.name,
      target: target / 100,
      saved: saved / 100,
      remain: Math.max(0, target - saved) / 100,
      status: g.status,
      target_date: g.target_date || null,
      account: g.account_name || null,
    };
  });
}

function createOpenGoalOnce(req, body) {
  const { ledgerId } = req.openAuth;
  // 账户名解析放在 try 外面：它自己抛的 account_not_found 不能被 catch 改写成 invalid_request
  const accountId = body.account ? idOfAccount(ledgerId, body.account) : body.account_id;
  // 按 id 传的账户也要拦已停用（与预算 / 订阅 / 周期账单的创建侧同一口径）
  assertActiveAccount(ledgerId, accountId);
  let created;
  try {
    created = planningLib.createGoal(ledgerId, {
      ...body, account_id: accountId,
      target_amount: amt(body.target_amount), saved_amount: amt(body.saved_amount),
    });
  } catch (e) {
    throw apiErr('invalid_request', 400, e.message, e);
  }
  auth.audit(req, 'goal.create', { ledgerId, entity: 'goal', entityId: created.id, detail: `开放API·${req.openAuth.tokenName} ${created.name}` });
  return { id: created.id, name: created.name };
}

function updateOpenGoalOnce(req, id, body) {
  const { ledgerId } = req.openAuth;
  const ids = patchIds(ledgerId, body);
  let updated;
  try {
    updated = planningLib.updateGoal(ledgerId, id, { ...body, ...ids, target_amount: amt(body.target_amount) });
  } catch (e) {
    throw planErr(e, '目标不存在');
  }
  auth.audit(req, 'goal.update', { ledgerId, entity: 'goal', entityId: id, detail: `开放API·${req.openAuth.tokenName} ${updated.name}` });
  return { id: updated.id, name: updated.name };
}

function deleteOpenGoalOnce(req, id) {
  const { ledgerId } = req.openAuth;
  const deleted = planningLib.deleteGoal(ledgerId, id);
  if (!deleted) throw apiErr('not_found', 404, '目标不存在或已删除');
  auth.audit(req, 'goal.delete', { ledgerId, entity: 'goal', entityId: id, detail: `开放API·${req.openAuth.tokenName} ${deleted.name}` });
  return { id: deleted.id, deleted: true, name: deleted.name };
}

/** 存入 / 取出：默认只改进度不生成流水（两套口径容易对不上），要流水得显式传 create_txn */
function depositOpenGoalOnce(req, id, body) {
  const { ledgerId, userId } = req.openAuth;
  const accountId = body.account ? idOfAccount(ledgerId, body.account) : body.account_id;
  let r;
  try {
    r = planningLib.depositGoal(ledgerId, id, {
      ...body, account_id: accountId, amount: amt(body.amount),
      create_txn: u.isTrue(body.create_txn),
    }, userId);
  } catch (e) {
    const notFound = isNotFound(e) || e.message === '目标不存在';
    throw apiErr(notFound ? 'not_found' : 'invalid_request', notFound ? 404 : 400, e.message, e);
  }
  auth.audit(req, 'goal.deposit', { ledgerId, entity: 'goal', entityId: id, detail: `开放API·${req.openAuth.tokenName} ${r.saved}` });
  return { id: r.id, name: r.name, saved: r.saved / 100, status: r.status, just_done: r.justDone };
}

function listOpenDebts(ledgerId) {
  const rows = all(
    `SELECT d.*, a.name AS account_name FROM debts d LEFT JOIN accounts a ON a.id = d.account_id
     WHERE d.ledger_id = ? ORDER BY d.status DESC, COALESCE(d.due_date, '9999') LIMIT 300`,
    ledgerId
  );
  return rows.map((d) => ({
    id: Number(d.id),
    direction: d.direction,
    counterparty: d.counterparty,
    principal: Number(d.principal_cents) / 100,
    balance: Number(d.balance_cents) / 100,
    status: d.status,
    due_date: d.due_date || null,
    account: d.account_name || null,
    note: d.note || null,
  }));
}

/** 收 / 还款核销：留空 amount = 按未结余额全额核销；超额与非法金额都会被拒 */
function settleOpenDebtOnce(req, id, body) {
  const { ledgerId, userId } = req.openAuth;
  // 账户名解析放在 try 外面：它自己抛的 account_not_found 不能被下面的 catch 改写成 invalid_request
  const accountId = body.account ? idOfAccount(ledgerId, body.account) : body.account_id;
  let r;
  try {
    r = planningLib.settleDebt(ledgerId, id, { ...body, account_id: accountId, amount: amt(body.amount) }, userId);
  } catch (e) {
    const notFound = isNotFound(e) || e.message === '台账不存在';
    throw apiErr(notFound ? 'not_found' : 'invalid_request', notFound ? 404 : 400, e.message, e);
  }
  auth.audit(req, 'debt.settle', { ledgerId, entity: 'debt', entityId: id, detail: `开放API·${req.openAuth.tokenName} ${r.amount}` });
  return { id: r.id, amount: r.amount / 100, balance: r.balance / 100, direction: r.direction, counterparty: r.counterparty };
}

router.get('/goals', (req, res) => {
  res.json({ ok: true, goals: listOpenGoals(req.openAuth.ledgerId) });
});

router.post('/goals', (req, res) => {
  try {
    res.json({ ok: true, ...createOpenGoal(req, req.body || {}) });
  } catch (e) {
    sendApiError(res, e);
  }
});

router.post('/goals/:id(\\d+)/deposit', (req, res) => {
  try {
    res.json({ ok: true, ...depositOpenGoal(req, Number(req.params.id), req.body || {}) });
  } catch (e) {
    sendApiError(res, e);
  }
});

router.get('/debts', (req, res) => {
  res.json({ ok: true, debts: listOpenDebts(req.openAuth.ledgerId) });
});

router.post('/debts/:id(\\d+)/settle', (req, res) => {
  try {
    res.json({ ok: true, ...settleOpenDebt(req, Number(req.params.id), req.body || {}) });
  } catch (e) {
    sendApiError(res, e);
  }
});

/* --------------------------- 附件 / 变更轮询 --------------------------- */

/** 给已有流水挂一张账单截图：图片先落盘再关联，流水必须属于本账本 */
let attachPendingRel = null; // 刚落盘的文件路径，失败时给 attachOpenImage 做补偿（单线程同步，模块级安全）
function attachOpenImageOnce(req, body) {
  const { ledgerId, userId } = req.openAuth;
  const txnId = Number(body.txn_id || body.id);
  if (!txnId) throw apiErr('invalid_request', 400, 'txn_id 必填');
  if (!txn.getTransaction(txnId, ledgerId)) throw apiErr('not_found', 404, '记录不存在');
  let saved;
  try {
    saved = att.saveDataUrlImage({
      dataUrl: body.image || body.data_url || body.dataUrl,
      ledgerId, userId,
      name: body.file_name || body.name,
    });
  } catch (e) {
    // 解析层已经拦了格式 / 类型 / 8MB / 伪装成图片的非图片
    throw apiErr('invalid_request', 400, e.message, e);
  }
  // 记下来给 attachOpenImage 做失败补偿（单线程同步执行，模块级变量安全）
  attachPendingRel = saved.rel;
  att.linkImagesToTxns({ ledgerId, imageIds: [saved.id], txnIds: [txnId] });
  auth.audit(req, 'attachment.attach', {
    ledgerId, entity: 'transaction', entityId: txnId,
    detail: `开放API·${req.openAuth.tokenName} 挂图 ${saved.id}`,
  });
  // rel_path 只用来在幂等重放时重新签发链接（签名有 7 天 TTL），本身不带签名读不到文件
  return { id: saved.id, txn_id: txnId, size: saved.size, mime: saved.mime, rel_path: saved.rel, path: att.signedUrl(saved.rel, { ledgerId, userId }) };
}

const CHANGE_COLUMNS = `
  SELECT t.id, t.type, t.amount_cents, t.currency, t.txn_date, t.merchant, t.note, t.source,
         t.created_at, t.updated_at, t.deleted_at,
         c.name AS category_name, pc.name AS category_parent, a.name AS account_name, ta.name AS to_account_name
  FROM transactions t
  LEFT JOIN categories c ON c.id = t.category_id
  LEFT JOIN categories pc ON pc.id = c.parent_id
  LEFT JOIN accounts a ON a.id = t.account_id
  LEFT JOIN accounts ta ON ta.id = t.to_account_id`;

/** 单次最多返回的变动条数：批量导入（几千行同一秒写完）之后，200 条根本翻不完 */
const CHANGES_LIMIT = 2000;

/**
 * 变更轮询：返回游标时间之后有变动的流水（含被软删的），智能体据此知道「用户刚改了什么」。
 * 游标是 updated_at 时间戳，闭区间：同一秒里刚发生的改动（哪怕就是游标那一行自己被改）下次仍会被看到——
 * 宁可重复也不漏。调用方按「重新同步这几笔」处理即可（重复同步是幂等的）。
 * 第一次调用没有游标时给最近的 CHANGES_LIMIT 条，游标落在最新那条上。
 * truncated=true 时别再拿游标硬翻：闭区间 + 同一秒几千行（导入）会让游标原地打转，
 * 这时该用 list_transactions 全量重新同步一次，再从新的 cursor 继续轮询。
 */
function listOpenChanges(ledgerId, cursor) {
  const raw = String(cursor || '').trim();
  const m = raw.match(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/);
  // 传了游标但格式不对（带毫秒 / 带 Z / 拼错）：不能静默当成「没有游标」——
  // 那会返回最近 2000 条，调用方以为「没有新变动」，实际是全量重放，上下文被塞满
  if (raw && !m) {
    throw apiErr('invalid_request', 400, '游标格式不对：应为 YYYY-MM-DD HH:MM:SS（把上一次返回的 cursor 原样传回）');
  }
  let rows;
  if (m) {
    rows = all(
      `${CHANGE_COLUMNS} WHERE t.ledger_id = ? AND t.updated_at >= ? ORDER BY t.updated_at ASC, t.id ASC LIMIT ${CHANGES_LIMIT}`,
      ledgerId, m[0].replace('T', ' ')
    );
  } else {
    rows = all(
      `${CHANGE_COLUMNS} WHERE t.ledger_id = ? ORDER BY t.updated_at DESC, t.id DESC LIMIT ${CHANGES_LIMIT}`,
      ledgerId
    ).reverse();
  }
  const changes = rows.map((t) => ({
    id: Number(t.id),
    // action 只是提示：created_at 与 updated_at 同一秒时算「新建」，同秒内的修改会被标成新建——以 deleted 与行内容为准
    action: t.deleted_at ? 'deleted' : (t.created_at === t.updated_at ? 'created' : 'updated'),
    deleted: !!t.deleted_at,
    type: t.type,
    amount: Number(t.amount_cents) / 100,
    currency: t.currency,
    date: t.txn_date,
    merchant: t.merchant || null,
    note: t.note || null,
    category: categoryPathOf(t),
    account: t.account_name || null,
    to_account: t.to_account_name || null,
    updated_at: t.updated_at,
  }));
  const last = rows[rows.length - 1];
  // 没有可给的游标时退一秒：这一秒里刚写的改动下次仍会被看到（宁可重复一次也不漏）
  const next = last
    ? last.updated_at
    : (m ? m[0].replace('T', ' ') : nowStr(new Date(Date.now() - 1000)));
  const truncated = rows.length >= CHANGES_LIMIT;
  return {
    changes,
    cursor: next,
    truncated,
    ...(truncated
      ? { hint: `这次变动超过 ${CHANGES_LIMIT} 笔，游标可能停在同一秒里推不动：请用 list_transactions 全量重新同步一次，再从返回的 cursor 继续轮询` }
      : {}),
  };
}

router.post('/attachments', rateLimit.bigInflight, bigJson, (req, res) => {
  try {
    res.json({ ok: true, ...attachOpenImage(req, req.body || {}) });
  } catch (e) {
    sendApiError(res, e);
  }
});

router.get('/changes', (req, res) => {
  res.json({ ok: true, ...listOpenChanges(req.openAuth.ledgerId, req.query.cursor) });
});


/** 带幂等键就幂等执行（超时重试不会重复写），不带就照常执行 */
function idempotent(req, body, produce) {
  const key = idempotencyKeyOf(req, body || {});
  if (!key) return produce();
  // 操作名从闭包源码里取（调用点一律写成 `() => xxxOnce(...)`，静态自检会盯这个形状）：
  // 没有它的话，不同操作撞上同一个键 + 同一份请求体会静默回放上一个操作的结果
  const op = (String(produce).match(/=>\s*([A-Za-z_$][\w$]*Once)\s*\(/) || [])[1] || 'op';
  return withIdempotency(req, key, body || {}, produce, op);
}

// 写操作统一走幂等入口：智能体超时重试时带上同一个键，同一次操作只生效一次
function createOpenAccount(req, body) { return idempotent(req, body, () => createOpenAccountOnce(req, body)); }
// 哈希里必须带上 id 与 archived：REST 侧用同一个 Idempotency-Key 头打两个不同 id、body 又相同
// （archive / settle 的 body 可以是空的）时，不带 id 会让第二次直接回放第一次的响应 ——
// 第二个账户 / 台账 / 目标根本没被操作，调用方看到的却是「成功」。与下面 transaction 那批同一写法。
function updateOpenAccount(req, id, body) { return idempotent(req, { ...body, id }, () => updateOpenAccountOnce(req, id, body)); }
function adjustOpenAccountBalance(req, id, body) { return idempotent(req, { ...body, id }, () => adjustOpenAccountBalanceOnce(req, id, body)); }
function archiveOpenAccount(req, id, archived, body) { return idempotent(req, { ...body, id, archived }, () => archiveOpenAccountOnce(req, id, archived)); }
function createOpenBudget(req, body) { return idempotent(req, body, () => createOpenBudgetOnce(req, body)); }
function createOpenRecurring(req, body) { return idempotent(req, body, () => createOpenRecurringOnce(req, body)); }
function createOpenSubscription(req, body) { return idempotent(req, body, () => createOpenSubscriptionOnce(req, body)); }
function createOpenGoal(req, body) { return idempotent(req, body, () => createOpenGoalOnce(req, body)); }
function depositOpenGoal(req, id, body) { return idempotent(req, { ...body, id }, () => depositOpenGoalOnce(req, id, body)); }
function settleOpenDebt(req, id, body) { return idempotent(req, { ...body, id }, () => settleOpenDebtOnce(req, id, body)); }
/**
 * 挂图的幂等入口。图片先落盘、attachments 行后插入，而 idempotent 把 produce 整体包在事务里：
 * 事务回滚（幂等键冲突、SQLITE_BUSY、进程被杀）会把行撤掉，文件却已经在了 —— 调度器的
 * 「未关联截图」清理按 attachments 表查、每账本 2GB 配额也按表算，孤儿文件永远清不掉，磁盘会无声写满。
 * 所以失败时把刚落盘、且库里已经没有对应行的文件删掉。
 */
function attachOpenImage(req, body) {
  attachPendingRel = null;
  try {
    const r = idempotent(req, body, () => attachOpenImageOnce(req, body));
    // 重放的是几天前存下来的响应：里面的签名链接可能已经过期，原样回放会让调用方拿到一个 404 的地址。
    // 用存下来的 rel_path 现场重签（与草稿重放同一口径）。
    if (r && r.replayed && r.rel_path) {
      return { ...r, path: att.signedUrl(r.rel_path, { ledgerId: req.openAuth.ledgerId, userId: req.openAuth.userId }) };
    }
    return r;
  } catch (e) {
    const rel = attachPendingRel;
    // 只删「库里已经没有对应行」的文件：produce 成功提交后外层再抛错的情况不能误删
    if (rel && !get('SELECT 1 FROM attachments WHERE rel_path = ?', rel)) {
      try { att.unlinkRel(rel); } catch { /* 文件可能已经不在 */ }
    }
    throw e;
  } finally {
    attachPendingRel = null;
  }
}
// 改 / 删单笔与改 / 删预算、周期账单、订阅、目标：MCP 的 schema 给它们都注入了 idempotency_key，
// 实现必须真的走幂等包装，否则模型带同一个键重试 delete_transaction 会拿到 404「记录不存在或已删除」。
// 哈希里带上 id：REST 侧用同一个 Idempotency-Key 头删两条不同的流水不能互相回放
function updateOpenTransaction(req, id, body) { return idempotent(req, { ...body, id }, () => updateOpenTransactionOnce(req, id, body)); }
function deleteOpenTransaction(req, id, body) { return idempotent(req, { ...body, id }, () => deleteOpenTransactionOnce(req, id)); }
function updateOpenBudget(req, id, body) { return idempotent(req, { ...body, id }, () => updateOpenBudgetOnce(req, id, body)); }
function deleteOpenBudget(req, id, body) { return idempotent(req, { ...body, id }, () => deleteOpenBudgetOnce(req, id)); }
function updateOpenRecurring(req, id, body) { return idempotent(req, { ...body, id }, () => updateOpenRecurringOnce(req, id, body)); }
function deleteOpenRecurring(req, id, body) { return idempotent(req, { ...body, id }, () => deleteOpenRecurringOnce(req, id)); }
function updateOpenSubscription(req, id, body) { return idempotent(req, { ...body, id }, () => updateOpenSubscriptionOnce(req, id, body)); }
function deleteOpenSubscription(req, id, body) { return idempotent(req, { ...body, id }, () => deleteOpenSubscriptionOnce(req, id)); }
function updateOpenGoal(req, id, body) { return idempotent(req, { ...body, id }, () => updateOpenGoalOnce(req, id, body)); }
function deleteOpenGoal(req, id, body) { return idempotent(req, { ...body, id }, () => deleteOpenGoalOnce(req, id)); }
/** 取回某张账单截图（需令牌）。网页端的 /uploads/<路径> 需要登录或带签名 */
router.get('/attachments/:id', (req, res) => {
  const { ledgerId } = req.openAuth;
  const found = att.resolveFile(ledgerId, req.params.id);
  if (!found) return res.status(404).json({ ok: false, error: '截图不存在' });
  res.type(MIME_EXT[found.row.mime] ? found.row.mime : 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // 与 /uploads 的签名链接同一口径（private, no-store）：带令牌取到的截图不该在令牌吊销 / 成员移出之后
  // 还留在本地缓存里 24 小时
  res.setHeader('Cache-Control', 'private, no-store');
  res.sendFile(found.abs);
});

// 没匹配到任何开放 API 路由：回 JSON 404。落到 app 级兜底的话给的是一整页 HTML —— 智能体与脚本拿不到
// code / retryable，路径拼错与方法写错在响应上完全无法区分
router.use((req, res) => {
  res.status(404).json({ ok: false, code: 'not_found', retryable: false, error: '接口不存在' });
});

// 读端点（GET）没有各自的 try/catch：数据库故障会冒到 server.js 的兜底，给的是没有 code / retryable 的裸 500 ——
// 智能体在最该重试的场景里判不出来。统一接住并交给 sendApiError → 503 + db_unavailable + retryable:true
router.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  // 请求体解析失败 / 超限是客户端错误：与 server.js 的兜底同一形状。原来直接交给 sendApiError ——
  // 400 会把 V8 的解析原文（里面带请求体片段，可能含令牌 / 金额 / 备注）回给调用方，413 的 code 也变成 invalid_request
  const type = err && err.type;
  if (type === 'entity.parse.failed') {
    console.warn('[openapi] 请求体无法解析:', req.method, req.path);
    return res.status(400).json({ ok: false, code: 'invalid_request', retryable: false, error: '请求体不是合法的 JSON' });
  }
  if (type === 'entity.too.large') {
    return res.status(413).json({ ok: false, code: 'payload_too_large', retryable: false, error: '请求体过大' });
  }
  sendApiError(res, err);
});

module.exports = router;
// 纯函数导出给测试用（错误归类的各种分支不该靠起服务才验得到）
module.exports.classifyApiError = classifyApiError;
