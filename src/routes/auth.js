'use strict';
/** 登录 / 注册 / 初始化 / 账本切换 / 邀请加入 */
const express = require('express');
const { get, run, tx, nowStr, getSetting, setSetting, createDefaultLedger } = require('../db');
const auth = require('../lib/auth');
const ratelimit = require('../lib/ratelimit');
const util = require('../lib/util');

const router = express.Router();

/** 登录页是否显示「注册」入口：站点关闭自助注册时别给一个点了只会报错的死链 */
function registerOpen() {
  return String(getSetting('site.allow_register', 'false')) === 'true';
}

/**
 * 自助注册的邀请码闸门，取环境变量 REGISTER_INVITE_CODE（不动 settings 表）：
 *   · 未设置 / 空串 = 不启用闸门，注册流程与从前完全一致（老部署不受影响）；
 *   · 设置了非空值 = 注册必须提交匹配的邀请码。
 * 每次请求现读（与 setupAllowed 同一风格），代码里不写任何邀请码字面量。
 */
function registerInviteCode() {
  return String(process.env.REGISTER_INVITE_CODE || '').trim();
}

/**
 * 匿名入口（登录 / 注册 / 初始化）的洪水闸门：按来源 IP 的固定窗口计数，超限就不进处理函数。
 * 必须是这些路由的第一道：它们的共同点是未认证就能触发一次 scrypt（N=16384，约 16MB 内存 + 数十毫秒），
 * 解析包体与鉴权都拦不住洪水，只有把计数放在算哈希之前才行。
 * @param {(req:object, res:object)=>void} refuse 超限时的响应（回 429 并渲染对应页面）
 */
const floodGuard = (refuse) => (req, res, next) => {
  const { max, windowMs } = ratelimit.anonFlood;
  if (ratelimit.hit(ratelimit.anonFloodKey(req), max, windowMs)) return next();
  return refuse(req, res);
};

/* ---------------------------------- 登录 ---------------------------------- */

router.get('/login', (req, res) => {
  if (res.locals.user) return res.redirect('/');
  res.render('login', { title: '登录', next: auth.safeNext(req.query.next) || '/', layout: 'layout-blank', error: null, username: '', allowRegister: registerOpen() });
});

const loginFlooded = (req, res) => res.status(429).render('login', {
  title: '登录', next: auth.safeNext(req.body?.next) || '/', layout: 'layout-blank',
  username: String(req.body?.username || '').trim(), allowRegister: registerOpen(),
  error: '登录尝试过于频繁，请稍后再试。',
});

router.post('/login', floodGuard(loginFlooded), (req, res, next) => {
  // 密码校验改成异步 scrypt：处理器里出现 await 后，抛错不会再被 Express 4 捕获，这里统一转给错误中间件
  loginHandler(req, res).catch(next);
});

async function loginHandler(req, res) {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const next = auth.safeNext(req.body.next) || '/';
  const maxFail = Number(getSetting('security.login_max_fail', '10')) || 10;

  // 锁定只拦「猜密码」：先验密码，对的一律放行。
  // 否则知道用户名的人连续试错 10 次就能把账号（含管理员）锁死 10 分钟，且本人没有解锁通道
  const locked = auth.tooManyAttempts(req, username);
  // 大小写不敏感：与注册 / 改名的查重同一口径（否则注册了 Admin 的人用 admin 登不进去）
  const user = get('SELECT * FROM users WHERE username = ? COLLATE NOCASE', username);
  // 用户不存在 / 被禁用时也跑一次等参数 scrypt（假的哈希）：否则「不跑哈希」与「跑哈希」的耗时差能枚举用户名
  const stored = user && user.status === 'active' ? user.password_hash : auth.DUMMY_PASSWORD_HASH;
  // 必须先跑完 scrypt 再判用户是否存在：`&&` 从左到右短路，用户不存在 / 被禁用时 verifyPasswordAsync
  // 根本不执行 —— 「不存在」微秒级返回、「存在」几十毫秒，上面那条注释说的防护等于没有
  const passwordOk = await auth.verifyPasswordAsync(password, stored) && !!user && user.status === 'active';
  if (!passwordOk) {
    if (locked) {
      // 锁定期间继续爆破也要留痕（不 recordFailure：不能因为被刷就延长锁定）
      auth.auditLoginFailure(req, username);
      return res.status(429).render('login', {
        title: '登录', next, layout: 'layout-blank', username, allowRegister: registerOpen(),
        error: `尝试次数过多，请在 ${locked} 分钟后重试。`,
      });
    }
    auth.recordFailure(req, username, maxFail);
    auth.auditLoginFailure(req, username);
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
}

router.post('/logout', auth.requireLogin, (req, res) => {
  const uid = Number(req.session?.userId || 0) || null;
  req.session.destroy((err) => {
    res.clearCookie('hl.sid');
    if (err) {
      // 服务端会话没销毁（库忙 / 磁盘满）：只清 Cookie 会让人以为已登出，而拿着 sid 的人还能继续访问。
      // 原来回调忽略 err、审计还先写了「已登出」—— 事后无从发现。失败要留痕。
      console.error('[error] 登出时会话销毁失败：', err && err.message);
      req.auditUserId = uid;
      auth.audit(req, 'logout.failed', { detail: String((err && err.message) || '').slice(0, 120) });
      return res.redirect('/login');
    }
    // 审计写在销毁成功之后：先写「已登出」再销毁失败的话，审计与事实相反
    req.auditUserId = uid;
    auth.audit(req, 'logout');
    // 让浏览器清掉这个源的缓存与本地存储：登出后按返回键，bfcache 会原样还原上一位用户渲染好的账单页
    // （服务端会话已销毁，但 bfcache 还原不需要会话）。带 loggedout=1 让前端在登录页打一个标记，
    // 万一浏览器没执行 Clear-Site-Data，pageshow 还原时也会强制重载。
    res.set('Clear-Site-Data', '"cache", "storage"');
    res.redirect('/login?loggedout=1');
  });
});

/* ---------------------------------- 注册 ---------------------------------- */

router.get('/register', (req, res) => {
  if (res.locals.user) return res.redirect('/');
  // 邀请链接流程不能丢 next：/join/CODE → 登录页带 next → 点「注册一个」→ 注册完要回到 /join/CODE
  const next = auth.safeNext(req.query.next) || '/';
  if (String(getSetting('site.allow_register', 'false')) !== 'true') {
    return res.render('login', {
      title: '登录', next, layout: 'layout-blank', username: '', allowRegister: false,
      error: '本站未开放自助注册，请联系管理员邀请你加入账本。',
    });
  }
  res.render('register', { title: '注册', layout: 'layout-blank', error: null, form: {}, inviteRequired: !!registerInviteCode(), next });
});

const registerFlooded = (req, res) => res.status(429).render('register', {
  title: '注册', layout: 'layout-blank', error: '提交过于频繁，请稍后再试。',
  inviteRequired: !!registerInviteCode(),
  next: auth.safeNext(req.body?.next) || '/',
  form: {
    username: String(req.body?.username || '').trim(),
    display_name: String(req.body?.display_name || '').trim(),
  },
});

router.post('/register', floodGuard(registerFlooded), (req, res, next) => {
  if (String(getSetting('site.allow_register', 'false')) !== 'true') {
    return res.status(403).render('error', { title: '注册已关闭', message: '本站未开放自助注册。' });
  }
  const username = String(req.body.username || '').trim();
  const displayName = String(req.body.display_name || '').trim() || username;
  const password = String(req.body.password || '');
  const password2 = String(req.body.password2 || '');
  const inviteCode = registerInviteCode();
  const inviteRequired = !!inviteCode;
  // 邀请链接流程：注册完要回到 /join/CODE（只接受站内路径，走 safeNext）。
  // 变量名不能叫 next：这个路由的签名就是 (req, res, next)，撞名会直接 SyntaxError。
  const nextUrl = auth.safeNext(req.body.next) || '/';
  // 回填的 form 只带用户名 / 昵称：提交的邀请码既不回显，也不进日志与审计 detail
  const fail = (error) => res.status(400).render('register', {
    title: '注册', layout: 'layout-blank', error, inviteRequired, next: nextUrl,
    form: { username, display_name: displayName },
  });

  // 邀请码闸门排在所有校验与查库之前：没有邀请码的人连「用户名是否被占用」都不该问得出来。
  // 猜错同样已经计过一次 anonFlood（floodGuard 挂在最前面），不能靠无限试邀请码爆破。
  // 比较走 auth.sameToken：常量时间，长度不等直接判否（不抛错），空串一律不过；文案不透露长度。
  const submittedInvite = typeof req.body.invite_code === 'string' ? req.body.invite_code.trim() : '';
  if (inviteRequired && !auth.sameToken(submittedInvite, inviteCode)) {
    return fail('邀请码不对，请向管理员索取邀请码。');
  }

  if (!auth.USERNAME_RE.test(username)) return fail(auth.USERNAME_RULE);
  if (auth.isReservedUsername(username)) return fail('用户名不能包含 _deleted_（这是删除账号时用的保留标记）。');
  if (password.length < 8) return fail('密码至少 8 位。');
  if (password !== password2) return fail('两次输入的密码不一致。');
  // 大小写不敏感查重：否则能注册一个与管理员只差大小写的账号（成员页 / 审计里看着像同一个人）
  if (get('SELECT id FROM users WHERE username = ? COLLATE NOCASE', username)) return fail('该用户名已被占用。');

  // 哈希异步算（匿名入口不能同步跑 scrypt）；算完再查一次重名——异步窗口里可能被并发注册占了名字
  auth.hashPasswordAsync(password).then((hash) => {
    if (get('SELECT id FROM users WHERE username = ? COLLATE NOCASE', username)) return fail('该用户名已被占用。');
    // 建用户与建默认账本同生共死：原来两步各自提交，中途失败（SQLITE_BUSY / 磁盘满 / 外键）会留下
    // 「用户存在但没有账本」—— 他登录后落在「还没有账本」引导页，而界面上没有删除这个空用户的入口。
    // createDefaultLedger 自带 tx，嵌套时是 SAVEPOINT。
    const { userId, ledgerId } = tx(() => {
      const info = run(
        'INSERT INTO users (username, password_hash, display_name, avatar_color, is_admin, created_at) VALUES (?,?,?,?,0,?)',
        username, hash, displayName.slice(0, 30), util.colorFor(username), nowStr()
      );
      return { userId: Number(info.lastInsertRowid), ledgerId: createDefaultLedger(info.lastInsertRowid, displayName) };
    });
    auth.audit(req, 'user.register', { entity: 'user', entityId: userId, detail: username });
    req.session.regenerate((err) => {
      if (err) return res.redirect('/login?next=' + encodeURIComponent(nextUrl));
      req.session.userId = userId;
      req.session.ledgerId = ledgerId;
      req.session.csrf = util.uid(40);
      req.session.flash = { type: 'success', message: '注册成功，已为你创建默认账本与账户。' };
      req.session.save(() => res.redirect(nextUrl));
    });
  }).catch(next);
});

/* -------------------------------- 首次初始化 ------------------------------- */

/**
 * 初始化窗口只对「本机 / 内网直连」开放。
 * 部署完管理员还没初始化时，谁先访问 /setup 谁就是管理员；域名经反代公网可达时，第一个访客直接拿到 is_admin=1。
 * 取舍（最小可行，不引入新配置项）：
 *   1) 配了 ADMIN_USER / ADMIN_PASSWORD 就直接关闭向导——管理员由 server.js 的 bootstrapAdmin 创建，
 *      即使库里的用户被清空也不允许再从页面上认领一个管理员；
 *   2) 只接受 loopback / 私网来源，并且请求不能带反代转发头。
 *      反代和 NAS 同机、又没开 TRUST_PROXY 时，所有公网访客的 req.ip 都是 127.0.0.1，光看 IP 拦不住；
 *      带 X-Forwarded-* / Forwarded 就说明请求经过反代，一律拒绝。
 *      代价：初始化必须直连 NAS 端口（http://<设备IP>:5111）或走环境变量，不能经反代域名完成——初始化只有一次，值得。
 */
function isPrivateSource(ip) {
  const v = String(ip || '').replace(/^::ffff:/i, '');
  if (/^127\./.test(v) || /^10\./.test(v) || /^192\.168\./.test(v)) return true;
  if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(v)) return true;
  return v === '::1' || /^f[cd][0-9a-f]{2}:/i.test(v) || /^fe80:/i.test(v);
}

function setupAllowed(req) {
  if (String(process.env.ADMIN_USER || '').trim() && process.env.ADMIN_PASSWORD) return false;
  const h = req.headers || {};
  if (h['x-forwarded-for'] || h['x-forwarded-proto'] || h['x-forwarded-host'] || h['x-real-ip'] || h.forwarded) return false;
  return isPrivateSource(req.ip);
}

function setupDenied(res) {
  const envConfigured = !!(String(process.env.ADMIN_USER || '').trim() && process.env.ADMIN_PASSWORD);
  return res.status(403).render('error', {
    title: '初始化已锁定',
    message: envConfigured
      ? '已配置 ADMIN_USER / ADMIN_PASSWORD：管理员由服务端启动时自动创建，初始化向导已关闭，请直接登录。'
      : '为防止公网访客认领管理员，初始化只能在 NAS 本机或局域网直连（http://<设备IP>:端口，不经过反向代理）时进行；也可以设置 ADMIN_USER / ADMIN_PASSWORD 环境变量后重启，由服务端自动创建管理员。',
  });
}

/**
 * 初始化向导里可选的本位币（与设置页同一组）。
 * 原来向导从不问本位币、默认 CNY，而记下第一笔流水后设置页就把它置灰了：
 * 非人民币用户整本账都按错的币种记，只能删光流水才能改。
 */
const SETUP_CURRENCIES = ['CNY', 'USD', 'EUR', 'HKD', 'JPY', 'SGD'];

router.get('/setup', (req, res) => {
  const hasUser = Number(get('SELECT COUNT(*) AS c FROM users')?.c || 0) > 0;
  if (hasUser) return res.redirect('/login');
  if (!setupAllowed(req)) return setupDenied(res);
  res.render('setup', { title: '初始化', layout: 'layout-blank', error: null, form: {}, currencies: SETUP_CURRENCIES });
});

const setupFlooded = (req, res) => res.status(429).render('setup', {
  title: '初始化', layout: 'layout-blank', error: '提交过于频繁，请稍后再试。', currencies: SETUP_CURRENCIES,
  form: {
    username: String(req.body?.username || '').trim(),
    display_name: String(req.body?.display_name || '').trim(),
    site_name: String(req.body?.site_name || '').trim(),
    site_currency: String(req.body?.site_currency || '').trim().toUpperCase(),
  },
});

router.post('/setup', floodGuard(setupFlooded), (req, res, next) => {
  const hasUser = Number(get('SELECT COUNT(*) AS c FROM users')?.c || 0) > 0;
  if (hasUser) return res.redirect('/login');
  if (!setupAllowed(req)) return setupDenied(res);
  const username = String(req.body.username || '').trim();
  const displayName = String(req.body.display_name || '').trim() || username;
  const password = String(req.body.password || '');
  const password2 = String(req.body.password2 || '');
  const siteName = String(req.body.site_name || '').trim();
  // 只认白名单：乱传会原样写进设置，金额折算与显示就全乱了
  const currency = String(req.body.site_currency || 'CNY').trim().toUpperCase();
  const fail = (error) => res.status(400).render('setup', {
    title: '初始化', layout: 'layout-blank', error, currencies: SETUP_CURRENCIES,
    form: { username, display_name: displayName, site_name: siteName, site_currency: currency },
  });

  if (!auth.USERNAME_RE.test(username)) return fail(auth.USERNAME_RULE);
  if (password.length < 8) return fail('管理员密码至少 8 位，建议包含字母与数字。');
  if (password !== password2) return fail('两次输入的密码不一致。');
  if (!SETUP_CURRENCIES.includes(currency)) return fail('本位币不在可选范围内，请重新选择。');

  // 哈希异步算；算完再确认一次没人抢先初始化（并发提交时第二个请求必须失败，不能出现两个管理员）
  auth.hashPasswordAsync(password).then((hash) => {
    if (Number(get('SELECT COUNT(*) AS c FROM users')?.c || 0) > 0) return res.redirect('/login');
    // 建用户与建默认账本同生共死（与 /register 同一口径）：中途失败会留下「用户存在但没有账本」的孤儿
    const { userId, ledgerId } = tx(() => {
      const info = run(
        'INSERT INTO users (username, password_hash, display_name, avatar_color, is_admin, created_at) VALUES (?,?,?,?,1,?)',
        username, hash, displayName.slice(0, 30), util.colorFor(username), nowStr()
      );
      // 本位币要在建默认账本**之前**落库：createDefaultLedger 读 site.currency（缺省 CNY）写账本行与
      // 5 个默认账户的 currency。原来的顺序是建完账本才设本位币 —— 选了 USD 的话，站点本位币是 USD
      // 而默认账本与账户全标着 CNY，账户页在「$1,000.00」旁边显示 CNY 标签、还款提醒写「（CNY）」
      setSetting('site.currency', currency);
      const ledgerId = createDefaultLedger(info.lastInsertRowid, displayName);
      // 站点名也放进同一个事务：原来它在事务外，写失败会留下「管理员建好了但站点名没设」，
      // 而用户看到的是 500 错误页 —— 再访问 /setup 已被「已有用户」挡回登录页，只能靠猜
      if (siteName) setSetting('site.name', siteName.slice(0, 20));
      return { userId: Number(info.lastInsertRowid), ledgerId };
    });
    auth.audit(req, 'setup.done', { entity: 'user', entityId: userId });
    req.session.regenerate((err) => {
      if (err) return res.redirect('/login');
      req.session.userId = userId;
      req.session.ledgerId = ledgerId;
      req.session.csrf = util.uid(40);
      req.session.save(() => res.redirect('/'));
    });
  }).catch(next);
});

/* ------------------------------- 账本切换 / 邀请 ------------------------------ */

router.post('/ledgers/switch', auth.requireLogin, (req, res) => {
  const id = Number(req.body.ledger_id);
  const m = auth.membership(req.session.userId, id);
  if (m) req.session.ledgerId = id;
  let back = auth.safeNext(req.body.back) || '/';
  // 实体页（/accounts/5、/transactions/12/edit、/subscriptions/3/edit）属于旧账本：
  // 切完账本再回同一路径必然 404（记录按 ledger_id 过滤），用户会以为数据丢了 —— 回列表页才说得通
  const entity = back.match(/^\/([a-z-]+)\/\d+(?:\/edit)?(?:\?.*)?$/);
  if (entity) back = `/${entity[1]}`;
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
  if (Number(invite.used_by)) {
    // 已被使用：只有「使用者本人且仍是成员」才放行（那种情况只是切换账本）。
    // 原来自己用过的邀请一律放行：被移出账本的人拿旧链接就能重新入组，角色还按邀请码回退（邀请码可能是 admin）
    if (Number(invite.used_by) !== Number(userId)) {
      return { ok: false, status: 410, title: '邀请已使用', message: '该邀请链接已被其他成员使用。' };
    }
    if (!auth.membership(userId, invite.ledger_id)) {
      return { ok: false, status: 410, title: '邀请已使用', message: '该邀请链接已被使用，请让账本管理员重新生成。' };
    }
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
    // 新增成员：只有「还没被任何人用过」的邀请才算数（见 checkInvite）。
    // 占位 + 插成员放进同一个事务，并先做条件占位（used_by IS NULL）：
    // 两个账号同时用同一条邀请时只有一个成功 —— 原来先查后写，单次使用的承诺在并发下会失效。
    const joined = tx(() => {
      const claimed = run('UPDATE ledger_invites SET used_by = ?, used_at = ? WHERE id = ? AND used_by IS NULL', userId, nowStr(), invite.id);
      if (!claimed.changes) return false;
      run(
        'INSERT INTO ledger_members (ledger_id, user_id, role, nickname, joined_at) VALUES (?,?,?,?,?)',
        invite.ledger_id, userId, invite.role || 'member', null, nowStr()
      );
      return true;
    });
    if (!joined) {
      return inviteError(res, { ok: false, status: 410, title: '邀请已使用', message: '该邀请链接已被使用，请让账本管理员重新生成。' });
    }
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
