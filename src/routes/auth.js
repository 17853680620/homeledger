'use strict';
/** 登录 / 注册 / 初始化 / 账本切换 / 邀请加入 */
const express = require('express');
const { get, run, nowStr, getSetting } = require('../db');
const auth = require('../lib/auth');
const util = require('../lib/util');

const router = express.Router();

const USERNAME_RE = /^[A-Za-z0-9_.@-]{3,32}$/;

/** 登录页是否显示「注册」入口：站点关闭自助注册时别给一个点了只会报错的死链 */
function registerOpen() {
  return String(getSetting('site.allow_register', 'false')) === 'true';
}

/* ---------------------------------- 登录 ---------------------------------- */

router.get('/login', (req, res) => {
  if (res.locals.user) return res.redirect('/');
  res.render('login', { title: '登录', next: auth.safeNext(req.query.next) || '/', layout: 'layout-blank', error: null, username: '', allowRegister: registerOpen() });
});

router.post('/login', (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const next = auth.safeNext(req.body.next) || '/';
  const maxFail = Number(getSetting('security.login_max_fail', '10')) || 10;

  // 锁定只拦「猜密码」：先验密码，对的一律放行。
  // 否则知道用户名的人连续试错 10 次就能把账号（含管理员）锁死 10 分钟，且本人没有解锁通道
  const locked = auth.tooManyAttempts(req, username, maxFail);
  const user = get('SELECT * FROM users WHERE username = ?', username);
  const passwordOk = !!user && user.status === 'active' && auth.verifyPassword(password, user.password_hash);
  if (!passwordOk) {
    if (locked) {
      return res.status(429).render('login', {
        title: '登录', next, layout: 'layout-blank', username, allowRegister: registerOpen(),
        error: `尝试次数过多，请在 ${locked} 分钟后重试。`,
      });
    }
    auth.recordFailure(req, username, maxFail);
    auth.audit(req, 'login.fail', { entity: 'user', detail: username });
    return res.status(401).render('login', {
      title: '登录', next, layout: 'layout-blank', username, allowRegister: registerOpen(),
      error: '用户名或密码不正确。',
    });
  }
  auth.clearFailures(req, username);
  req.session.regenerate((err) => {
    // 会话存储 / SQL 的原始错误只进服务端日志：对外统一给通用提示，不泄露内部细节
    if (err) {
      console.error('[error] 登录时会话重建失败:', err.message);
      return res.status(500).render('error', { title: '登录失败', message: '服务器内部错误，请稍后重试' });
    }
    req.session.userId = Number(user.id);
    req.session.csrf = util.uid(40);
    run('UPDATE users SET last_login_at = ? WHERE id = ?', nowStr(), user.id);
    const m = get('SELECT ledger_id FROM ledger_members WHERE user_id = ? ORDER BY id LIMIT 1', user.id);
    req.session.ledgerId = m ? Number(m.ledger_id) : null;
    auth.audit(req, 'login.success', { entity: 'user', entityId: Number(user.id) });
    req.session.save(() => res.redirect(next));
  });
});

router.post('/logout', auth.requireLogin, (req, res) => {
  auth.audit(req, 'logout');
  req.session.destroy(() => {
    res.clearCookie('hl.sid');
    res.redirect('/login');
  });
});

/* ---------------------------------- 注册 ---------------------------------- */

router.get('/register', (req, res) => {
  if (res.locals.user) return res.redirect('/');
  if (String(getSetting('site.allow_register', 'false')) !== 'true') {
    return res.render('login', {
      title: '登录', next: '/', layout: 'layout-blank', username: '', allowRegister: false,
      error: '本站未开放自助注册，请联系管理员邀请你加入账本。',
    });
  }
  res.render('register', { title: '注册', layout: 'layout-blank', error: null, form: {} });
});

router.post('/register', (req, res) => {
  if (String(getSetting('site.allow_register', 'false')) !== 'true') {
    return res.status(403).render('error', { title: '注册已关闭', message: '本站未开放自助注册。' });
  }
  const username = String(req.body.username || '').trim();
  const displayName = String(req.body.display_name || '').trim() || username;
  const password = String(req.body.password || '');
  const password2 = String(req.body.password2 || '');
  const email = String(req.body.email || '').trim() || null;
  const fail = (error) => res.status(400).render('register', { title: '注册', layout: 'layout-blank', error, form: { username, display_name: displayName, email } });

  if (!USERNAME_RE.test(username)) return fail('用户名需 3–32 位，仅支持字母、数字、下划线、点、@ 和短横线。');
  if (password.length < 6) return fail('密码至少 6 位。');
  if (password !== password2) return fail('两次输入的密码不一致。');
  if (get('SELECT id FROM users WHERE username = ?', username)) return fail('该用户名已被占用。');

  const info = run(
    'INSERT INTO users (username, email, password_hash, display_name, avatar_color, is_admin, created_at) VALUES (?,?,?,?,?,0,?)',
    username, email, auth.hashPassword(password), displayName.slice(0, 30), util.colorFor(username), nowStr()
  );
  const ledgerId = require('../db').createDefaultLedger(info.lastInsertRowid, displayName);
  auth.audit(req, 'user.register', { entity: 'user', entityId: info.lastInsertRowid, detail: username });
  req.session.regenerate((err) => {
    if (err) return res.redirect('/login');
    req.session.userId = info.lastInsertRowid;
    req.session.ledgerId = ledgerId;
    req.session.csrf = util.uid(40);
    req.session.flash = { type: 'success', message: '注册成功，已为你创建默认账本与账户。' };
    req.session.save(() => res.redirect('/'));
  });
});

/* -------------------------------- 首次初始化 ------------------------------- */

router.get('/setup', (req, res) => {
  const hasUser = Number(get('SELECT COUNT(*) AS c FROM users')?.c || 0) > 0;
  if (hasUser) return res.redirect('/login');
  res.render('setup', { title: '初始化', layout: 'layout-blank', error: null, form: {} });
});

router.post('/setup', (req, res) => {
  const hasUser = Number(get('SELECT COUNT(*) AS c FROM users')?.c || 0) > 0;
  if (hasUser) return res.redirect('/login');
  const username = String(req.body.username || '').trim();
  const displayName = String(req.body.display_name || '').trim() || username;
  const password = String(req.body.password || '');
  const password2 = String(req.body.password2 || '');
  const siteName = String(req.body.site_name || '').trim();
  const fail = (error) => res.status(400).render('setup', { title: '初始化', layout: 'layout-blank', error, form: { username, display_name: displayName, site_name: siteName } });

  if (!USERNAME_RE.test(username)) return fail('用户名需 3–32 位，仅支持字母、数字、下划线、点、@ 和短横线。');
  if (password.length < 8) return fail('管理员密码至少 8 位，建议包含字母与数字。');
  if (password !== password2) return fail('两次输入的密码不一致。');

  const info = run(
    'INSERT INTO users (username, password_hash, display_name, avatar_color, is_admin, created_at) VALUES (?,?,?,?,1,?)',
    username, auth.hashPassword(password), displayName.slice(0, 30), util.colorFor(username), nowStr()
  );
  const ledgerId = require('../db').createDefaultLedger(info.lastInsertRowid, displayName);
  if (siteName) require('../db').setSetting('site.name', siteName.slice(0, 20));
  auth.audit(req, 'setup.done', { entity: 'user', entityId: info.lastInsertRowid });
  req.session.regenerate((err) => {
    if (err) return res.redirect('/login');
    req.session.userId = info.lastInsertRowid;
    req.session.ledgerId = ledgerId;
    req.session.csrf = util.uid(40);
    req.session.save(() => res.redirect('/'));
  });
});

/* ------------------------------- 账本切换 / 邀请 ------------------------------ */

router.post('/ledgers/switch', auth.requireLogin, (req, res) => {
  const id = Number(req.body.ledger_id);
  const m = auth.membership(req.session.userId, id);
  if (m) req.session.ledgerId = id;
  const back = auth.safeNext(req.body.back) || '/';
  res.redirect(back);
});

/* ------------------------------- 邀请加入账本 ------------------------------ */

/**
 * 取出并校验邀请码。
 * @returns {{ok:true, invite:object, ledger:object}|{ok:false, status:number, title:string, message:string}}
 */
function checkInvite(code, userId) {
  const invite = get('SELECT * FROM ledger_invites WHERE code = ?', String(code || '').trim());
  if (!invite) return { ok: false, status: 404, title: '邀请无效', message: '邀请链接不存在或已被删除。' };
  if (invite.expires_at && invite.expires_at < require('../db').todayStr()) {
    return { ok: false, status: 410, title: '邀请已过期', message: '请让账本管理员重新生成邀请链接。' };
  }
  if (Number(invite.used_by) && Number(invite.used_by) !== Number(userId)) {
    return { ok: false, status: 410, title: '邀请已使用', message: '该邀请链接已被其他成员使用。' };
  }
  const ledger = get('SELECT * FROM ledgers WHERE id = ?', invite.ledger_id);
  if (!ledger) return { ok: false, status: 404, title: '账本不存在', message: '该账本已被删除。' };
  return { ok: true, invite, ledger };
}

function inviteError(res, r) {
  return res.status(r.status).render('error', { title: r.title, message: r.message });
}

/** 第一步：打开链接只展示确认页，不做任何改动 */
router.get('/join/:code', auth.requireLogin, (req, res) => {
  const r = checkInvite(req.params.code, req.session.userId);
  if (!r.ok) return inviteError(res, r);
  const role = r.invite.role || 'member';
  res.render('join', {
    title: '加入账本',
    activeNav: 'ledgers',
    code: r.invite.code,
    ledger: r.ledger,
    role,
    roleLabel: auth.ROLE_LABEL[role] || role,
    inviter: get('SELECT display_name FROM users WHERE id = ?', r.invite.created_by)?.display_name || '账本管理员',
    already: !!auth.membership(req.session.userId, r.invite.ledger_id),
  });
});

/** 第二步：用户确认后才加入。已是成员时只切换账本，不改动现有角色（避免误点邀请链接被降级） */
router.post('/join/:code', auth.requireLogin, (req, res) => {
  const r = checkInvite(req.params.code, req.session.userId);
  if (!r.ok) return inviteError(res, r);
  const { invite, ledger } = r;
  const userId = req.session.userId;
  const existing = auth.membership(userId, invite.ledger_id);

  if (!existing) {
    run(
      'INSERT INTO ledger_members (ledger_id, user_id, role, nickname, joined_at) VALUES (?,?,?,?,?)',
      invite.ledger_id, userId, invite.role || 'member', null, nowStr()
    );
  }
  if (Number(invite.used_by) !== Number(userId)) {
    run('UPDATE ledger_invites SET used_by = ?, used_at = ? WHERE id = ?', userId, nowStr(), invite.id);
  }
  req.session.ledgerId = Number(invite.ledger_id);
  auth.audit(req, 'ledger.join', { ledgerId: Number(invite.ledger_id), detail: `邀请码 ${invite.code}` });
  for (const uid of auth.ledgerWriterIds(invite.ledger_id)) {
    if (Number(uid) === Number(userId)) continue;
    auth.notify(uid, {
      kind: 'info', ledgerId: Number(invite.ledger_id),
      title: `${res.locals.user.display_name} 加入了账本「${ledger.name}」`,
      link: '/members',
    });
  }
  req.session.flash = {
    type: 'success',
    message: existing ? `你已经在账本「${ledger.name}」中，已切换过去` : `已加入账本「${ledger.name}」`,
  };
  res.redirect('/');
});

module.exports = router;
