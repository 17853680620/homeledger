'use strict';
/** 认证、会话、CSRF、权限、审计 */
const crypto = require('node:crypto');
const session = require('express-session');
const { all, get, run, nowStr } = require('../db');

/* -------------------------------- 用户名规则 -------------------------------- */

/** 注册、初始化、改名三处共用同一套规则，否则注册能用的名字在设置页改不回来 */
const USERNAME_RE = /^[A-Za-z0-9_.@-]{3,32}$/;
const USERNAME_RULE = '用户名需 3–32 位，仅支持字母、数字、下划线、点、@ 和短横线。';

/* -------------------------------- 密码哈希 --------------------------------- */

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(plain), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }).toString('hex');
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt}$${hash}`;
}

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

/* ---------------------------- SQLite 会话存储 ----------------------------- */

class SqliteSessionStore extends session.Store {
  constructor() {
    super();
    this.timer = setInterval(() => {
      try { run('DELETE FROM sessions WHERE expires_at < ?', Date.now()); } catch { /* ignore */ }
    }, 10 * 60 * 1000);
    this.timer.unref?.();
  }
  _expiry(sess) {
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
      return cb(null, JSON.parse(row.data));
    } catch (e) { return cb(e); }
  }
  set(sid, sess, cb) {
    try {
      run(
        `INSERT INTO sessions (sid, user_id, expires_at, data) VALUES (?,?,?,?)
         ON CONFLICT(sid) DO UPDATE SET user_id = excluded.user_id, expires_at = excluded.expires_at, data = excluded.data`,
        sid, sess.userId ?? null, this._expiry(sess), JSON.stringify(sess)
      );
      return cb(null);
    } catch (e) { return cb(e); }
  }
  touch(sid, sess, cb) {
    try {
      run('UPDATE sessions SET expires_at = ? WHERE sid = ?', this._expiry(sess), sid);
      return cb(null);
    } catch (e) { return cb(e); }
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
    run(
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
  } catch { /* 审计失败不影响主流程 */ }
}

/* -------------------------------- 登录限流 -------------------------------- */

const attempts = new Map(); // key -> { count, firstAt, lockedUntil }

function loginKey(req, username) {
  // 只用 req.ip：是否信任反向代理由 TRUST_PROXY 决定，不能让请求头直接决定限流键
  return `${req.ip || 'unknown'}|${String(username || '').toLowerCase()}`;
}
function tooManyAttempts(req, username, max = 10) {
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
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of attempts) {
    if ((v.lockedUntil || 0) < now && now - v.firstAt > 30 * 60 * 1000) attempts.delete(k);
  }
}, 10 * 60 * 1000).unref?.();

/**
 * 只放行站内相对路径，防开放重定向（用于登录后的 next、表单里的 back）。
 * 传入 host 时，同源的完整 URL 也接受，但只取其路径部分（用于 Referer 这类来源地址）
 * @returns {string} 不合法时返回空串，由调用方决定兜底地址
 */
function safeNext(target, host = null) {
  const s = String(target || '').trim();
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
  res.locals.csrf = csrfToken(req);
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
    return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!res.locals.user?.is_admin) return res.status(403).render('error', { title: '无权限', message: '仅管理员可访问该页面' });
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
  if (!m) return res.status(400).render('error', { title: '没有账本', message: '请先创建一个账本' });
  if (!canWrite(m.role)) return res.status(403).render('error', { title: '只读权限', message: '你在该账本中只有只读权限，无法进行此操作' });
  next();
}
function requireLedgerManage(req, res, next) {
  const m = res.locals.ledger;
  if (!m || !canManage(m.role)) return res.status(403).render('error', { title: '权限不足', message: '需要账本管理员及以上权限' });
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
    return res.status(403).render('error', { title: '权限不足', message: '需要该账本的管理员及以上权限' });
  }
  next();
}

/* ---------------------------------- CSRF --------------------------------- */

// 匿名访客只在渲染登录 / 注册 / 初始化表单的页面上生成 CSRF 令牌。
// 每个请求都往会话里写令牌，等于让 express-session 把每个匿名请求都落库（saveUninitialized: false 被架空），
// 不带 Cookie 刷新任意页面就能把 sessions 表撑大
const ANON_CSRF_PATHS = /^\/(?:login|register|setup)\/?$/i;

function csrfToken(req) {
  if (!req.session) return '';
  if (!req.session.userId && !ANON_CSRF_PATHS.test(req.path)) return req.session.csrf || '';
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(20).toString('hex');
  return req.session.csrf;
}

function csrfProtect(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const token = (req.body && (req.body._csrf || req.body.csrf)) || req.headers['x-csrf-token'] || '';
  const expect = req.session?.csrf || '';
  if (!expect || token !== expect) {
    if ((req.headers.accept || '').includes('application/json')) {
      return res.status(403).json({ ok: false, error: 'CSRF 校验失败，请刷新页面重试' });
    }
    return res.status(403).render('error', { title: '会话已过期', message: '安全令牌校验失败，请返回上一页刷新后重试。' });
  }
  next();
}

/* --------------------------------- 通知中心 -------------------------------- */

function notify(userId, { kind = 'info', title, body = null, link = null, ledgerId = null }) {
  run(
    'INSERT INTO notifications (user_id, ledger_id, kind, title, body, link, created_at) VALUES (?,?,?,?,?,?,?)',
    userId, ledgerId, kind, title, body, link, nowStr()
  );
}

/**
 * 该提醒是否已经推送过。
 * 去重键统一以「正文 … |key」的形式写在 body 末尾，所以必须用包含匹配；
 * 用全等匹配会导致同一条提醒每次定时任务都重复推送。
 * shortcut: 前导通配符用不上索引，只能全表扫；家庭账本的通知量下是亚毫秒，
 *           通知涨到几万条后要改成独立的 dedupe_key 列 + 索引（需要一次迁移，届时再说）
 */
function alreadyNotified(dedupeKey) {
  if (!dedupeKey) return false;
  return !!get("SELECT id FROM notifications WHERE body LIKE '%' || ? || '%' LIMIT 1", dedupeKey);
}

/** 账本内所有可写成员（用于通知与成员统计） */
function ledgerWriterIds(ledgerId) {
  return all(
    "SELECT user_id FROM ledger_members WHERE ledger_id = ? AND role IN ('owner','admin','member')",
    ledgerId
  ).map((r) => Number(r.user_id));
}

/**
 * 吊销开放 API 令牌。用户被禁用 / 删除、被移出账本、账本被删除时都要调用，
 * 否则令牌不随会话一起失效，被禁用的人仍能通过开放 API 记账
 * @param {{ledgerId?: number|null}} [o] 传 ledgerId 时只吊销绑定该账本的令牌
 */
function revokeUserTokens(userId, { ledgerId = null } = {}) {
  if (ledgerId) {
    return run('UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND ledger_id = ? AND revoked_at IS NULL',
      nowStr(), Number(userId), Number(ledgerId)).changes;
  }
  return run('UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
    nowStr(), Number(userId)).changes;
}

module.exports = {
  hashPassword, verifyPassword,
  USERNAME_RE, USERNAME_RULE,
  SqliteSessionStore,
  audit, context, requireLogin, requireAdmin,
  membership, requireLedgerWrite, requireLedgerManage, requireTargetLedgerManage,
  csrfToken, csrfProtect, safeNext,
  revokeUserTokens,
  ROLE_RANK, ROLE_LABEL, canWrite, canManage,
  notify, ledgerWriterIds, alreadyNotified,
  tooManyAttempts, recordFailure, clearFailures,
};
