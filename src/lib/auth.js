'use strict';
/** 认证、会话、CSRF、权限、审计 */
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const session = require('express-session');
const { all, get, run, nowStr, getSetting } = require('../db');

/* -------------------------------- 用户名规则 -------------------------------- */

/** 注册、初始化、改名三处共用同一套规则，否则注册能用的名字在设置页改不回来 */
const USERNAME_RE = /^[A-Za-z0-9_.@-]{3,32}$/;
const USERNAME_RULE = '用户名需 3–32 位，仅支持字母、数字、下划线、点、@ 和短横线。';
/**
 * 删除账号时用户名会被改成 `xxx_deleted_<id>`，管理员列表与「启用」都靠这个子串识别已删账号。
 * 普通用户不能占用它 —— 否则改个名就能从管理员的用户列表里消失，被停用后还再也启用不了。
 */
const isReservedUsername = (name) => /_deleted_/i.test(String(name || ''));

/* -------------------------------- 密码哈希 --------------------------------- */

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const scryptAsync = promisify(crypto.scrypt);

function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(plain), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }).toString('hex');
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt}$${hash}`;
}

/**
 * 用户不存在（或被禁用）时拿它顶上去跑一次等参数 scrypt。
 * 不跑的话，「用户不存在」是微秒级、「用户存在」是数十毫秒，登录接口的耗时差足够把用户名枚举出来。
 * 明文是随机串，没人能登进去，所以它只是一份用来消耗等量 CPU 的占位哈希。
 */
const DUMMY_PASSWORD_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

function verifyPassword(plain, stored) {
  try {
    const [alg, N, r, p, salt, hash] = String(stored).split('$');
    if (alg !== 'scrypt') return false;
    const calc = crypto.scryptSync(String(plain), salt, SCRYPT.keylen, { N: Number(N), r: Number(r), p: Number(p) });
    const target = Buffer.from(hash, 'hex');
    if (calc.length !== target.length) return false;
    return crypto.timingSafeEqual(calc, target);
  } catch {
    return false;
  }
}

/**
 * 上面两个同步版会阻塞事件循环（N=16384 每次约 16MB 内存 + 数十毫秒），
 * 只留给已登录后的改密、启动时的 bootstrapAdmin 等低频路径；
 * 登录 / 注册 / 初始化这类未认证入口一律用异步版（scrypt 走 libuv 线程池）。
 * 两者算法与产出格式完全一致，密码哈希可以互相校验。
 */
async function hashPasswordAsync(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await scryptAsync(String(plain), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt}$${hash.toString('hex')}`;
}

async function verifyPasswordAsync(plain, stored) {
  try {
    const [alg, N, r, p, salt, hash] = String(stored).split('$');
    if (alg !== 'scrypt') return false;
    const calc = await scryptAsync(String(plain), salt, SCRYPT.keylen, { N: Number(N), r: Number(r), p: Number(p) });
    const target = Buffer.from(hash, 'hex');
    if (calc.length !== target.length) return false;
    return crypto.timingSafeEqual(calc, target);
  } catch {
    return false;
  }
}

/* ---------------------------- SQLite 会话存储 ----------------------------- */

/**
 * 匿名会话（登录页 / 注册页 / 初始化页）的存活时间：2 小时。
 * 它们只需要活到「填完表单提交」那一刻 —— 提交后 req.session.regenerate() 会换成带 userId 的登录会话。
 * 原来匿名会话也用 30 天且 rolling 续期：线上实测攒了 16094 行 / 3.9MB（占主库 31%），
 * 全是爬虫、扫描与登录页访问建的，且没有一个过期（expires_at 全在 30 天后）——
 * cleanup() 只清 expires_at 已过的，对它们完全无效，会话表就这么一直涨。
 */
const ANON_SESSION_MS = 2 * 60 * 60 * 1000;

/**
 * 登录会话的绝对上限：滑动续期让「每 30 天内有活动」的会话永不过期 —— 泄露 / 被拷走的 cookie
 * 没有自然失效点。创建时间记在会话数据里（不动表结构）；老会话第一次被 touch 时补上，从那时起算。
 */
const ABSOLUTE_SESSION_MS = 90 * 24 * 60 * 60 * 1000;

/** 距过期还有这么久就不写库续期（见 SqliteSessionStore.touch）：把「每请求一次 UPDATE」降到「快到期才写」 */
const TOUCH_RENEW_WINDOW_MS = 10 * 60 * 1000;

class SqliteSessionStore extends session.Store {
  constructor() {
    super();
    this.timer = setInterval(() => {
      // 清不掉要留痕：过期会话清不掉时 sessions 表会一直涨（历史上攒到过 1.6 万行 / 3.9MB），
      // 原来这里静默吞掉异常，运维零信号（调度器里同一条 DELETE 是记日志的）
      try { run('DELETE FROM sessions WHERE expires_at < ?', Date.now()); } catch (e) {
        console.error('[session] 清理过期会话失败：', e && e.message);
      }
    }, 10 * 60 * 1000);
    this.timer.unref?.();
  }
  _expiry(sess) {
    if (!sess?.userId) return Date.now() + ANON_SESSION_MS;
    const ms = sess?.cookie?.maxAge ?? 30 * 24 * 60 * 60 * 1000;
    return Date.now() + Number(ms);
  }
  get(sid, cb) {
    try {
      const row = get('SELECT data, expires_at FROM sessions WHERE sid = ?', sid);
      if (!row) return cb(null, null);
      if (Number(row.expires_at) < Date.now()) {
        run('DELETE FROM sessions WHERE sid = ?', sid);
        return cb(null, null);
      }
      const sess = JSON.parse(row.data);
      if (sess?.userId && sess.createdAt && Date.now() - Number(sess.createdAt) > ABSOLUTE_SESSION_MS) {
        run('DELETE FROM sessions WHERE sid = ?', sid);
        return cb(null, null);
      }
      return cb(null, sess);
    } catch (e) { return cb(e); }
  }
  set(sid, sess, cb) {
    try {
      if (sess?.userId && !sess.createdAt) sess.createdAt = Date.now();
      run(
        `INSERT INTO sessions (sid, user_id, expires_at, data) VALUES (?,?,?,?)
         ON CONFLICT(sid) DO UPDATE SET user_id = excluded.user_id, expires_at = excluded.expires_at, data = excluded.data`,
        sid, sess.userId ?? null, this._expiry(sess), JSON.stringify(sess)
      );
      return cb(null);
    } catch (e) { return cb(e); }
  }
  touch(sid, sess, cb) {
    // 匿名会话不续期：rolling 会在每次请求重发 cookie 并调 touch，爬虫持续访问就能让它们永不过期。
    // 不续期的话匿名会话创建后 2 小时必定失效（用户重新打开登录页即可，不影响已登录的会话）。
    if (!sess?.userId) return cb(null);
    try {
      if (!sess.createdAt) {
        // 这个版本之前建的会话没有 createdAt：补一个并连同 data 一起写回去，否则绝对上限对它们永远不生效
        sess.createdAt = Date.now();
        run('UPDATE sessions SET expires_at = ?, data = ? WHERE sid = ?', this._expiry(sess), JSON.stringify(sess), sid);
        return cb(null);
      }
      // 距过期还很久就不写库：rolling 让每个响应都调 touch，原来每个请求一次 UPDATE（一次 fsync），
      // 导入这类长事务持写锁时还要等满 busy_timeout。窗口 10 分钟：30 天滑动续期照旧，
      // 只是把「每次请求都写」降到「快到期才写」，只要有请求就不会该续没续。
      const row = get('SELECT expires_at FROM sessions WHERE sid = ?', sid);
      if (row && Number(row.expires_at) - Date.now() > TOUCH_RENEW_WINDOW_MS) return cb(null);
      run('UPDATE sessions SET expires_at = ? WHERE sid = ?', this._expiry(sess), sid);
      return cb(null);
    } catch (e) {
      // 续期失败不能打断已经渲染好的响应：express-session 会把 err 交给 next，而响应已经写完了
      // （只会多一条「headers already sent」）。只记日志，本次不续期 —— 会话按上一次成功续期的时间过期。
      console.error('[session] 续期失败（本次不续期）：', e && e.message);
      return cb(null);
    }
  }
  destroy(sid, cb) {
    try { run('DELETE FROM sessions WHERE sid = ?', sid); return cb(null); } catch (e) { return cb(e); }
  }
  clear(cb) {
    try { run('DELETE FROM sessions'); return cb(null); } catch (e) { return cb(e); }
  }
}

/* --------------------------------- 审计日志 -------------------------------- */

function audit(req, action, { entity = null, entityId = null, detail = null, ledgerId = null } = {}) {
  try {
    const info = run(
      'INSERT INTO audit_logs (user_id, ledger_id, action, entity, entity_id, detail, ip, ua, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      // 开放 API 没有登录会话：令牌鉴权时把 userId 挂在 req.auditUserId 上，
      // 否则这些写入在审计里 user_id 是空的，事后查不到是谁做的
      req?.auditUserId ?? req?.session?.userId ?? null,
      ledgerId ?? req?.session?.ledgerId ?? null,
      action, entity, entityId,
      detail ? String(detail).slice(0, 500) : null,
      // 只记 req.ip（是否信任代理由 TRUST_PROXY 决定），不直接读可伪造的 X-Forwarded-For
      req?.ip || null,
      (req?.headers?.['user-agent'] || '').slice(0, 200),
      nowStr()
    );
    // 返回自增 id：登录失败的聚合审计要靠它把后续次数写回同一行
    return Number(info?.lastInsertRowid) || null;
  } catch (e) {
    // 审计是这个应用唯一的事后追责手段（谁改的账、谁删的用户）。它静默丢失时没人知道，
    // 事后查账才发现「关键操作没有痕迹」，而这本身没有任何信号。至少留一行日志。
    // 不打 detail —— 里面可能有敏感内容；不影响主流程。
    // 但要带上「哪条记录 / 哪个账本 / 谁 / 从哪个接口」：只有动作名时无法判断是「没审计」还是「审计丢了」，
    // 排查「这笔账被谁改了」时只能靠猜。
    console.error('[audit] 写审计失败',
      `action=${action} entity=${entity || '-'} entityId=${entityId ?? '-'} ledgerId=${ledgerId ?? req?.session?.ledgerId ?? '-'}`,
      `userId=${req?.auditUserId ?? req?.session?.userId ?? '-'} path=${req?.path || '-'}`, e && e.message);
    return null;
  }
}

/* -------------------------------- 登录限流 -------------------------------- */

const attempts = new Map(); // key -> { count, firstAt, lockedUntil }

function loginKey(req, username) {
  // 只用 req.ip：是否信任反向代理由 TRUST_PROXY 决定，不能让请求头直接决定限流键
  return `${req.ip || 'unknown'}|${String(username || '').toLowerCase()}`;
}
function tooManyAttempts(req, username) {
  const k = loginKey(req, username);
  const rec = attempts.get(k);
  if (!rec) return 0;
  if (rec.lockedUntil && rec.lockedUntil > Date.now()) {
    return Math.ceil((rec.lockedUntil - Date.now()) / 60000);
  }
  return 0;
}
function recordFailure(req, username, max = 10) {
  const k = loginKey(req, username);
  const rec = attempts.get(k) || { count: 0, firstAt: Date.now(), lockedUntil: 0 };
  if (Date.now() - rec.firstAt > 15 * 60 * 1000) { rec.count = 0; rec.firstAt = Date.now(); }
  rec.count += 1;
  if (rec.count >= max) rec.lockedUntil = Date.now() + 10 * 60 * 1000;
  attempts.set(k, rec);
}
function clearFailures(req, username) {
  attempts.delete(loginKey(req, username));
}

/* ---------------------------- 登录失败审计限流 --------------------------- */

// 失败登录会写审计表，而写审计的是未认证请求：不做限制的话，匿名刷登录就能把 audit_logs 撑到无限长。
// 每个来源 IP 每个窗口只插 5 行；之后的失败不再插行，改为把累计次数写回该窗口最后一行——
// 每次失败仍有痕（次数在涨、能看出被刷），但表的长度与攻击量脱钩。
const AUDIT_FAIL_WINDOW_MS = 15 * 60 * 1000;
const AUDIT_FAIL_MAX_ROWS = 5;
const failAudits = new Map(); // ip -> { windowStart, rows, lastRowId, total }

/** 记一次登录失败：前 5 次逐条落库，超出后聚合成一行 */
function auditLoginFailure(req, username) {
  const ip = String(req?.ip || 'unknown');
  const now = Date.now();
  let rec = failAudits.get(ip);
  if (!rec || now - rec.windowStart > AUDIT_FAIL_WINDOW_MS) {
    rec = { windowStart: now, rows: 0, lastRowId: null, total: 0 };
    failAudits.set(ip, rec);
  }
  rec.total += 1;
  if (rec.rows < AUDIT_FAIL_MAX_ROWS) {
    const rowId = audit(req, 'login.fail', { entity: 'user', detail: username });
    rec.rows += 1;
    if (rowId) rec.lastRowId = rowId;
    return;
  }
  if (!rec.lastRowId) return;
  try {
    run(
      'UPDATE audit_logs SET detail = ? WHERE id = ?',
      `${String(username || '')}（该来源本窗口累计 ${rec.total} 次登录失败）`.slice(0, 500),
      rec.lastRowId
    );
  } catch { /* 审计失败不影响主流程 */ }
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of attempts) {
    if ((v.lockedUntil || 0) < now && now - v.firstAt > 30 * 60 * 1000) attempts.delete(k);
  }
  for (const [k, v] of failAudits) {
    if (now - v.windowStart > 30 * 60 * 1000) failAudits.delete(k);
  }
}, 10 * 60 * 1000).unref?.();

/**
 * 只放行站内相对路径，防开放重定向（用于登录后的 next、表单里的 back）。
 * 传入 host 时，同源的完整 URL 也接受，但只取其路径部分（用于 Referer 这类来源地址）
 * @returns {string} 不合法时返回空串，由调用方决定兜底地址
 */
function safeNext(target, host = null) {
  const s = String(target || '').trim();
  // eslint-disable-next-line no-control-regex -- 目的就是拦控制字符（防开放重定向 / 头注入），不是误报
  if (!s || /[\x00-\x1f\x7f\\]/.test(s)) return '';
  if (s.startsWith('/') && !s.startsWith('//')) return s;
  if (host) {
    try {
      const u = new URL(s);
      if (u.host.toLowerCase() === String(host).toLowerCase()) {
        const p = u.pathname + u.search + u.hash;
        // 同源但以 // 开头的路径，浏览器会当成协议相对地址跳到别的站点
        return p.startsWith('//') ? '' : p;
      }
    } catch { /* 不是合法 URL */ }
  }
  return '';
}

/* --------------------------------- 中间件 --------------------------------- */

/** 注入当前用户 / 账本等全局变量 */
function context(req, res, next) {
  res.locals.user = null;
  res.locals.ledgers = [];
  res.locals.ledger = null;
  res.locals.settings = null;
  res.locals.unreadCount = 0;
  res.locals.isAdmin = false;
  res.locals.q = req.query || {};
  res.locals.path = req.path;
  // 「回到原页」的隐藏域（切账本等）要带查询串：只给 path 会把筛选 / 翻页 / 月份全丢掉
  res.locals.backUrl = req.originalUrl || req.url || req.path;
  res.locals.csrf = csrfToken(req, res);
  if (req.session?.userId) {
    // 显式列：password_hash 不进 res.locals.user（模板上下文里多一份哈希就多一个泄露面）
    const u = get(
      `SELECT id, username, email, display_name, avatar_color, theme, is_admin, status, last_login_at, created_at, avatar_path, avatar_ver
       FROM users WHERE id = ? AND status = ?`,
      req.session.userId, 'active'
    );
    if (u) {
      res.locals.user = u;
      res.locals.ledgers = all(
        `SELECT l.*, m.role FROM ledgers l
         JOIN ledger_members m ON m.ledger_id = l.id
         WHERE m.user_id = ? AND l.is_archived = 0
         ORDER BY l.sort_order, l.id`,
        u.id
      );
      if (!res.locals.ledgers.length) {
        const any = all(
          `SELECT l.*, m.role FROM ledgers l JOIN ledger_members m ON m.ledger_id = l.id
           WHERE m.user_id = ? ORDER BY l.id`, u.id);
        res.locals.ledgers = any;
      }
      let lid = Number(req.session.ledgerId || 0);
      if (!lid || !res.locals.ledgers.some((l) => Number(l.id) === lid)) {
        lid = res.locals.ledgers[0] ? Number(res.locals.ledgers[0].id) : 0;
        req.session.ledgerId = lid || null;
      }
      res.locals.ledger = res.locals.ledgers.find((l) => Number(l.id) === lid) || null;
      res.locals.unreadCount = Number((get('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND is_read = 0', u.id) || {}).c || 0);
      res.locals.isAdmin = !!u.is_admin;
    } else {
      req.session.userId = null;
    }
  }
  next();
}

function requireLogin(req, res, next) {
  if (!req.session?.userId) {
    if (req.xhr || (req.headers.accept || '').includes('application/json')) {
      return res.status(401).json({ ok: false, error: '未登录', redirect: '/login' });
    }
    // 会话失效后从还开着的页面提交（另一个标签页改了密码 / 账号被禁用 / 登出 / 30 天到期）：
    // 原来一句提示都没有就跳登录页，填好的金额、分摊、标签全部丢；而且 next 用的是 req.originalUrl ——
    // 那是 POST 路径，登录后 GET 它会 404 或落到别的页面。
    const isForm = !['GET', 'HEAD'].includes(req.method);
    if (isForm && typeof res.flash === 'function') res.flash('error', '登录已过期，请重新登录后重新填写');
    let back = '/';
    if (!isForm) {
      back = safeNext(req.originalUrl) || '/';
    } else {
      // 表单提交没有「回到这一页」可言：回提交前那一页（同源 Referer），没有就回首页
      const ref = safeNext(req.get ? req.get('referer') : '', req.get ? req.get('host') : null);
      if (ref) back = ref;
    }
    return res.redirect('/login?next=' + encodeURIComponent(back));
  }
  next();
}

/**
 * 拒绝请求。要 JSON 的调用方（前端 postJson / 脚本 / 智能体）拿结构化错误：原来这几个中间件一律回整页 HTML，
 * 前端只能显示一句与原因无关的「服务器返回异常（403 / 400）」，脚本也解析不出 code / retryable。
 * 与 requireLogin 的内容协商同一口径。
 */
function deny(req, res, status, title, message, code = 'forbidden') {
  if (req.xhr || (req.headers.accept || '').includes('application/json')) {
    return res.status(status).json({ ok: false, code, retryable: false, error: message });
  }
  return res.status(status).render('error', { title, message });
}

function requireAdmin(req, res, next) {
  if (!res.locals.user?.is_admin) return deny(req, res, 403, '无权限', '仅管理员可访问该页面');
  next();
}

/** 账本权限：返回成员记录或 null */
function membership(userId, ledgerId) {
  if (!userId || !ledgerId) return null;
  return get('SELECT * FROM ledger_members WHERE user_id = ? AND ledger_id = ?', Number(userId), Number(ledgerId));
}

const ROLE_RANK = { viewer: 1, member: 2, admin: 3, owner: 4 };
const ROLE_LABEL = { viewer: '只读', member: '成员', admin: '管理员', owner: '拥有者' };
const canWrite = (role) => (ROLE_RANK[role] || 0) >= ROLE_RANK.member;
const canManage = (role) => (ROLE_RANK[role] || 0) >= ROLE_RANK.admin;

/** 校验对当前账本的写权限 */
function requireLedgerWrite(req, res, next) {
  const m = res.locals.ledger;
  if (!m) return deny(req, res, 400, '没有账本', '请先创建一个账本', 'no_ledger');
  if (!canWrite(m.role)) return deny(req, res, 403, '只读权限', '你在该账本中只有只读权限，无法进行此操作');
  next();
}
function requireLedgerManage(req, res, next) {
  const m = res.locals.ledger;
  if (!m || !canManage(m.role)) return deny(req, res, 403, '权限不足', '需要账本管理员及以上权限');
  next();
}

/**
 * 校验「URL 里那个账本」的管理权限。
 * requireLedgerManage 只看当前账本，用在 /ledgers/:id 这类按 id 操作的路由上
 * 会让任何人对自己的账本是管理员就能改别人的账本
 */
function requireTargetLedgerManage(req, res, next) {
  const id = Number(req.params.id);
  const m = id && membership(req.session?.userId, id);
  if (!m || !canManage(m.role)) {
    return deny(req, res, 403, '权限不足', '需要该账本的管理员及以上权限');
  }
  next();
}

/* ---------------------------------- CSRF --------------------------------- */

// 匿名访客只在渲染登录 / 注册 / 初始化表单的页面上需要 CSRF 令牌。
// 令牌不能写会话：会话一有内容，express-session 就会落库（saveUninitialized: false 被架空），
// 不带 Cookie 刷新任意页面就能把 sessions 表撑大（线上实测 10 天 1.6 万行、约 3MB）。
// 改成无状态的签名双提交：
//   cookie hl.csrf（HttpOnly + SameSite=Lax）与表单里的 _csrf 是同一个令牌，跨站表单带不上来也读不到；
//   令牌 = 签发秒数(8 hex) + 随机数(8 hex) + HMAC(secret, 前两者)(24 hex)，共 40 位十六进制。
// 校验三件事：cookie 与表单一致、HMAC 对得上、签发时间没过期。登录 / 注册 / 初始化成功后
// 仍然 req.session.regenerate() 并重新签发会话令牌（防会话固定），那条路径不变。
const ANON_CSRF_PATHS = /^\/(?:login|register|setup)\/?$/i;
const ANON_CSRF_COOKIE = 'hl.csrf';
const ANON_CSRF_TTL_MS = 60 * 60 * 1000;
const ANON_CSRF_RE = /^[0-9a-f]{40}$/;

const csrfConfig = { secret: '', secure: false };

/**
 * 由 server.js 装配时注入：与 session 共用同一把签名密钥，匿名令牌 Cookie 的 Secure 属性与会话 Cookie 保持一致。
 * 没注入时（脚本、测试单独 require 本模块）回落到设置表里的同一份 session.secret，再没有就用进程内随机值。
 */
function configureCsrf({ secret, secure } = {}) {
  if (secret) csrfConfig.secret = String(secret);
  // 不做 !! 强转：'auto' 要原样传下去，由 csrfToken 按请求是不是 HTTPS 决定
  if (secure !== undefined) csrfConfig.secure = secure;
}

let ephemeralCsrfSecret = null;
function csrfSecret() {
  if (csrfConfig.secret) return csrfConfig.secret;
  const fromDb = String(getSetting('session.secret', '') || '');
  if (fromDb.length >= 32) return (csrfConfig.secret = fromDb);
  if (!ephemeralCsrfSecret) ephemeralCsrfSecret = crypto.randomBytes(32).toString('hex');
  return ephemeralCsrfSecret;
}

/** 常量时间比较两个字符串（长度不同直接判否，长度本身不敏感） */
function sameToken(a, b) {
  const x = Buffer.from(String(a ?? ''), 'utf8');
  const y = Buffer.from(String(b ?? ''), 'utf8');
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

function anonCsrfSign(tsHex, nonceHex) {
  return crypto.createHmac('sha256', csrfSecret()).update(`${tsHex}.${nonceHex}`).digest('hex').slice(0, 24);
}

/**
 * 给「带状态的表单提交」签名：同一份状态只能提交一次（服务端状态变了签名就对不上）。
 * 密钥与 CSRF 同源（csrfSecret），不额外引入配置。
 * @param {string} scope 用途标识，不同用途的签名互不通用
 * @param {string[]|string} payload 被签名的状态。**字段里可能带分隔符的一律传数组**：
 *   数组逐字段 JSON 序列化后再签，「name=A|B, plan=C」与「name=A, plan=B|C」算不出同一个签名。
 *   （早先是对调用方 join('|') 好的整串转义 —— 转义之后分隔符与字段里的竖线长得一样，碰撞照旧，
 *   乐观锁能被绕过：A 打开编辑页、B 把 name 改成「a|b」而 icon 改成「c」，A 提交时签名仍然对得上。）
 *   传字符串只用于字段全是数字 / 日期 / 白名单值的场景（如 runSignature）。
 */
function signState(scope, payload) {
  const body = Array.isArray(payload)
    ? JSON.stringify(payload.map((p) => String(p ?? '')))
    : String(payload ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
  return crypto.createHmac('sha256', csrfSecret())
    .update(`${scope}\u0002${body}`)
    .digest('hex').slice(0, 24);
}

function issueAnonCsrf() {
  const tsHex = Math.floor(Date.now() / 1000).toString(16).padStart(8, '0');
  const nonceHex = crypto.randomBytes(4).toString('hex');
  return tsHex + nonceHex + anonCsrfSign(tsHex, nonceHex);
}

/**
 * 只读一个 cookie 值（不引入 cookie-parser）。
 * decode=true 时做 decodeURIComponent：两处调用方的 cookie 编码方式不同 ——
 * 匿名 CSRF cookie 是纯十六进制（无需解码），一次性口令 cookie 是编码过的。
 */
function readCookie(req, name, { decode = false } = {}) {
  const raw = req?.headers?.cookie;
  if (!raw) return '';
  for (const part of String(raw).split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      const val = part.slice(i + 1).trim();
      if (!decode) return val;
      try { return decodeURIComponent(val); } catch { return ''; }
    }
  }
  return '';
}

/**
 * 开放 API 令牌的摘要：签发（admin.js）与鉴权（openapi.js）必须共用这一份 ——
 * 两边各写一份的话，改其中一份（加 pepper、换算法）会让签发与鉴权对不上，所有令牌当场失效。
 */
function hashToken(plain) {
  return crypto.createHash('sha256').update(String(plain)).digest('hex');
}

function verifyAnonCsrf(cookieToken, formToken) {
  const cookie = String(cookieToken || '');
  if (!ANON_CSRF_RE.test(cookie)) return false;
  if (!sameToken(cookie, formToken)) return false;
  const tsHex = cookie.slice(0, 8);
  const nonceHex = cookie.slice(8, 16);
  const issuedAt = Number.parseInt(tsHex, 16) * 1000;
  if (!Number.isFinite(issuedAt) || Math.abs(Date.now() - issuedAt) > ANON_CSRF_TTL_MS) return false;
  return sameToken(anonCsrfSign(tsHex, nonceHex), cookie.slice(16));
}

/**
 * 取（必要时签发）当前请求的 CSRF 令牌。
 * 已登录：会话令牌（原有行为）；匿名且是三个表单页：无状态令牌，同时下发 cookie；其余匿名请求：不签发。
 * @param {object} req
 * @param {object} [res] 需要下发匿名 cookie 时必传
 */
function csrfToken(req, res) {
  if (req.session?.userId) {
    if (!req.session.csrf) req.session.csrf = crypto.randomBytes(20).toString('hex');
    return req.session.csrf;
  }
  if (!ANON_CSRF_PATHS.test(req.path || '')) return req.session?.csrf || '';
  // 已经下发过、且仍然有效的匿名令牌直接复用：每次 GET 都重签会把 cookie 覆盖掉，另一个标签页
  // （或后退回来的那一页）手里的表单令牌立刻失效 → 403「安全令牌校验失败」，用户名密码要重打
  const existing = readCookie(req, ANON_CSRF_COOKIE);
  if (existing && verifyAnonCsrf(existing, existing)) return existing;
  const token = issueAnonCsrf();
  if (typeof res?.cookie === 'function') {
    res.cookie(ANON_CSRF_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: csrfConfig.secure === 'auto' ? !!req.secure : csrfConfig.secure,
      path: '/',
      maxAge: ANON_CSRF_TTL_MS,
    });
  }
  return token;
}

function csrfProtect(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const token = (req.body && (req.body._csrf || req.body.csrf)) || req.headers['x-csrf-token'] || '';
  const reject = () => {
    if ((req.headers.accept || '').includes('application/json')) {
      return res.status(403).json({ ok: false, error: 'CSRF 校验失败，请刷新页面重试' });
    }
    return res.status(403).render('error', { title: '会话已过期', message: '安全令牌校验失败，请返回上一页刷新后重试。' });
  };

  // ① 登录用户：会话里必须已有令牌且匹配。
  //    令牌归属按「会话里有没有 userId」判，而不是「会话里有没有 csrf」——账号被禁用后 context() 会把
  //    userId 清空、csrf 还留着，这时登录页发的是匿名令牌，若仍按会话令牌去比，用户就再也登不回来了。
  //    ⚠️ 登录用户会话里没有 csrf 一律拒：不能把它当成匿名放行，那会变成 CSRF 洞。
  if (req.session?.userId) {
    if (!req.session.csrf || !sameToken(token, req.session.csrf)) return reject();
    return next();
  }

  // ② 匿名的三个表单页（登录 / 注册 / 初始化）：校验无状态签名令牌（cookie 与表单双提交）
  if (ANON_CSRF_PATHS.test(req.path || '')) {
    if (!verifyAnonCsrf(readCookie(req, ANON_CSRF_COOKIE), token)) return reject();
    return next();
  }

  // ③ 匿名的其它写请求：放行给路由自己的 requireLogin 去拒（跳登录页 / 401）。
  //    安全性：没有会话就没有可被借用的身份，而且这三个表单页之外的写路由**全部**带 requireLogin
  //    （已逐条核对 src/routes/*.js），所以这里不会放行任何状态变更。
  //    换来的是：会话过期后点按钮会被引导去登录，而不是停在一个「安全令牌校验失败」的死胡同页。
  return next();
}

/* --------------------------------- 通知中心 -------------------------------- */

/** 正文末尾的去重键（与 views/notifications.ejs 的剥离规则、db.js 的回填正则同源） */
const DEDUPE_KEY_RE = /\|([A-Za-z][A-Za-z0-9_.-]*(?::[^\s|]+)+)$/;

/**
 * 写一条站内通知。
 * 去重键仍按老约定写在 body 末尾（调用方不用改），这里顺手把它抽进独立列 dedupe_key，
 * 让 alreadyNotified 能走等值查询 + 索引；也可以直接传 dedupeKey。
 */
function notify(userId, { kind = 'info', title, body = null, link = null, ledgerId = null, dedupeKey = null }) {
  const key = dedupeKey || (body ? (DEDUPE_KEY_RE.exec(String(body)) || [])[1] || null : null);
  try {
    run(
      'INSERT INTO notifications (user_id, ledger_id, kind, title, body, link, dedupe_key, created_at) VALUES (?,?,?,?,?,?,?,?)',
      userId, ledgerId, kind, title, body, link, key, nowStr()
    );
  } catch (e) {
    // 一条通知写失败（SQLITE_BUSY / 磁盘满 / 外键拦下）不能打断整步调度：runDaily 的 try/catch 只能把
    // **整步**记成失败，一条规则的通知写不进去，同一轮里它后面的所有订阅就都不再扣费、不再提醒。
    // 记一行日志后继续（不打 title 与 body：前者带用户填的名称 —— 账户名 / 目标名 / 订阅名 / 借贷对方，
    // 容器日志会长期留着；后者可能带去重键与金额）。kind + 去重键 + 链接已经足够定位是哪一条。
    console.error(`[notify] 写通知失败 kind=${kind} uid=${userId} key=${key || '-'} link=${link || '-'}:`, e && e.message);
  }
}

/**
 * 该提醒是否已经推送过。
 * 先查独立列（等值 + 索引）；老数据与回填漏掉的行还把键写在 body 末尾，用 LIKE 兜底 ——
 * 兜底只在列查不到时才跑，且通知量小，全表扫的代价可以接受。
 * @param {string} dedupeKey
 * @param {number|null} [userId] 传了就按人查：某个人的写失败（或他被移出账本又加回来、通知行被清掉）
 *   之后键已经存在，其他人不该因此永远收不到这一条
 */
function alreadyNotified(dedupeKey, userId = null) {
  if (!dedupeKey) return false;
  if (userId !== null && userId !== undefined) {
    if (get('SELECT id FROM notifications WHERE dedupe_key = ? AND user_id = ? LIMIT 1', dedupeKey, userId)) return true;
    return !!get("SELECT id FROM notifications WHERE dedupe_key IS NULL AND user_id = ? AND body LIKE '%' || ? || '%' LIMIT 1", userId, dedupeKey);
  }
  if (get('SELECT id FROM notifications WHERE dedupe_key = ? LIMIT 1', dedupeKey)) return true;
  // 兜底只扫「键还没回填进列」的老行：回填之后新通知的键都在 dedupe_key 列里（上面那查已经覆盖），
  // 再无条件全表 LIKE 一次就是把整张表扫一遍 —— 每 30 分钟对每条规则 / 预算 / 借贷 / 目标 / 账户 / 订阅各查一次
  return !!get("SELECT id FROM notifications WHERE dedupe_key IS NULL AND body LIKE '%' || ? || '%' LIMIT 1", dedupeKey);
}

/**
 * 给一批人各发一条带去重键的通知：按人查重，返回真正新发出去了几条。
 *
 * 原来这些提醒在循环外用全局键查一次「发过没有」：某个人的 INSERT 失败（SQLITE_BUSY / 磁盘满 / 外键）、
 * 或他被移出账本又加回来（通知行被清掉）之后，键已经存在，其他人就永远收不到这一条。
 * 按人查重后每个人各自判断，互不影响。
 */
function notifyAll(userIds, payload) {
  const key = payload.dedupeKey
    || (payload.body ? (DEDUPE_KEY_RE.exec(String(payload.body)) || [])[1] || null : null);
  let sent = 0;
  for (const uid of userIds) {
    if (key && alreadyNotified(key, uid)) continue;
    notify(uid, payload);
    sent += 1;
  }
  return sent;
}

/** 账本内所有可写成员（用于通知与成员统计） */
function ledgerWriterIds(ledgerId) {
  return all(
    "SELECT user_id FROM ledger_members WHERE ledger_id = ? AND role IN ('owner','admin','member')",
    ledgerId
  ).map((r) => Number(r.user_id));
}

/**
 * 通知渠道配置只有站点管理员能看（设置 → 通知推送）：「渠道发送失败已放弃」这类通知发给普通成员，
 * 对方点「查看」只会落到一个没有通知配置的设置页。先取该账本里的管理员成员，没有再退回全站管理员。
 */
function notifyAdminIds(ledgerId) {
  const inLedger = all(
    `SELECT m.user_id FROM ledger_members m JOIN users u ON u.id = m.user_id
     WHERE m.ledger_id = ? AND u.is_admin = 1 AND u.status = 'active'`,
    ledgerId
  ).map((r) => Number(r.user_id));
  if (inLedger.length) return inLedger;
  return all("SELECT id FROM users WHERE is_admin = 1 AND status = 'active'").map((r) => Number(r.id));
}

/**
 * 吊销开放 API 令牌。用户被禁用 / 删除、被移出账本、账本被删除时都要调用，
 * 否则令牌不随会话一起失效，被禁用的人仍能通过开放 API 记账
 * @param {{ledgerId?: number|null}} [o] 传 ledgerId 时只吊销绑定该账本的令牌
 */
function revokeUserTokens(userId, { ledgerId = null } = {}) {
  if (ledgerId) {
    // 未绑定账本的老令牌（ledger_id IS NULL）会静默落到用户名下唯一可写的账本上：
    // 移出 / 降级时必须一并吊销，否则等于没吊销（当前签发路径一定绑定账本，只影响老数据）
    return run('UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND (ledger_id = ? OR ledger_id IS NULL) AND revoked_at IS NULL',
      nowStr(), Number(userId), Number(ledgerId)).changes;
  }
  return run('UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
    nowStr(), Number(userId)).changes;
}

module.exports = {
  hashPassword, verifyPassword, hashPasswordAsync, verifyPasswordAsync, DUMMY_PASSWORD_HASH,
  USERNAME_RE, USERNAME_RULE, isReservedUsername,
  SqliteSessionStore,
  audit, auditLoginFailure, context, requireLogin, requireAdmin,
  membership, requireLedgerWrite, requireLedgerManage, requireTargetLedgerManage,
  csrfToken, csrfProtect, configureCsrf, safeNext, sameToken, signState,
  revokeUserTokens,
  ROLE_RANK, ROLE_LABEL, canWrite, canManage,
  notify, notifyAll, ledgerWriterIds, notifyAdminIds, alreadyNotified,
  tooManyAttempts, recordFailure, clearFailures,
  readCookie, hashToken,
};
