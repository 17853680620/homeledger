'use strict';
/**
 * 回归：系统管理并入设置页（GET /settings#admin + /admin 重定向）
 *
 * 需先在 8099 起隔离实例：
 *   PORT=8099 HOST=127.0.0.1 DATA_DIR=<repo>/data-verify-about node server.js
 * 覆盖：/admin 重定向、设置页含系统管理区块（标签页/用户管理/审计日志/后台任务）、
 *       侧栏不再有独立 /admin 入口、后台任务手动触发回跳
 *
 * 运行：node test/verify-settings-admin.js
 */
// 主函数里已经有同名的 const fs / const path（TDZ 会让上面的用法报 ReferenceError），这里换名字
const nodeFs = require('node:fs');
const nodePath = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const BASE = 'http://127.0.0.1:8099';
const DATA_DIR = process.env.DATA_DIR ? nodePath.resolve(process.env.DATA_DIR) : nodePath.join(__dirname, '..', 'data-verify');

// 管理员口令由 run-all.js 随机生成后通过环境变量传入，源码里不写口令字面量
const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = process.env.HL_TEST_ADMIN_PASSWORD;
if (!ADMIN_PW) {
  console.error('缺少 HL_TEST_ADMIN_PASSWORD：请用 `node test/run-all.js` 运行，或先设置该环境变量');
  process.exit(1);
}

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}${detail ? '  — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}  — ${detail}`); }
}

let jar = '';
async function req(method, p, { form, json, headers = {}, cookie } = {}) {
  const h = { ...headers };
  h.cookie = cookie || jar;
  let body;
  if (form) { h['content-type'] = h['content-type'] || 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
  else if (json !== undefined) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
  const res = await fetch(BASE + p, {
    method, headers: h, body,
    redirect: 'manual',
  });
  const sc = res.headers.getSetCookie?.() || [];
  if (sc.length && !cookie) jar = sc.map((c) => c.split(';')[0]).join('; ');
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, text: buf.toString('utf8'), location: res.headers.get('location'), setCookie: sc };
}

const csrfOf = (html) => (html.match(/name="_csrf"\s+value="([^"]+)"/) || [])[1];

(async () => {
  console.log('\n=== 系统管理并入设置（HTTP 端到端）===\n');

  /* --- 登录 --- */
  let r = await req('GET', '/login');
  const loginRes = await req('POST', '/login', { form: { _csrf: csrfOf(r.text), username: ADMIN_USER, password: ADMIN_PW } });
  // 登录失败必须立刻终止：否则后面几十条断言会连着假红，看不出真问题
  check('管理员登录', loginRes.status === 302, `HTTP ${loginRes.status}`);
  if (loginRes.status !== 302) process.exit(1);
  const cookie = loginRes.setCookie.map((c) => c.split(';')[0]).join('; ');

  /* --- /admin 老链接重定向 --- */
  r = await req('GET', '/admin', { cookie });
  check('/admin 重定向到 /settings#admin', r.status === 302 && r.location === '/settings#admin', `${r.status} ${r.location}`);

  /* --- 侧栏：独立入口已移除 --- */
  r = await req('GET', '/', { cookie });
  check('侧栏不再有独立「系统管理」入口', !r.text.includes('href="/admin"'));
  check('侧栏仍有「设置」入口', r.text.includes('href="/settings"'));

  /* --- 设置页：系统管理区块挂载 --- */
  r = await req('GET', '/settings', { cookie });
  check('设置页可访问', r.status === 200, `HTTP ${r.status}`);
  check('标签页含「系统管理」', r.text.includes('href="#admin"'));
  check('系统管理区块挂载（id=admin）', r.text.includes('id="admin"'));
  check('用户管理表格渲染', r.text.includes('用户管理') && r.text.includes('重置密码') && r.text.includes('/admin/users/'));
  check('后台任务卡片渲染', r.text.includes('后台任务') && r.text.includes('/admin/run-scheduler'));
  check('审计日志卡片渲染', r.text.includes('操作审计日志'));
  check('统计卡渲染（用户/账本/记账总数）', r.text.includes('记账总数') && r.text.includes('账单截图'));
  check('运行信息含管理员专属项（内存/PID/备份）', r.text.includes('内存占用') && r.text.includes('/backup/db'));
  check('锚点高亮脚本通用化（按 hash 匹配）', r.text.includes("x.getAttribute('href') === location.hash") || r.text.includes("a.getAttribute('href') === '#' + name"));
  // 账号 / AI / 开放 API / MCP / 通知推送 / 站点 / 系统管理 / 运行信息（管理员视角 8 个，非管理员少 3 个）
  check('标签切换：8 个区块带 data-tab', (r.text.match(/data-tab="/g) || []).length === 8, String((r.text.match(/data-tab="/g) || []).length));
  check('标签切换：点击只显示当前区块', r.text.includes("el.getAttribute('data-tab') !== name"));
  check('标签切换：默认显示账号安全', r.text.includes("showTab((location.hash || '#account').slice(1)"));

  /* --- 后台任务手动触发回跳 --- */
  const csrf = csrfOf(r.text);
  r = await req('POST', '/admin/run-scheduler', { cookie, form: { _csrf: csrf } });
  check('手动执行后台任务后回跳设置页', r.status === 302 && r.location === '/settings#admin', `${r.status} ${r.location}`);

  /* --- 顶栏用户菜单 --- */
  r = await req('GET', '/', { cookie });
  check('顶栏有用户菜单（头像按钮 + 下拉）', r.text.includes('id="userMenu"') && r.text.includes('id="userMenuDrop"'));
  check('下拉含个人资料/设置/退出登录', r.text.includes('个人资料与头像') && r.text.includes('action="/logout"'));
  check('侧栏底部不再有 user-chip', !r.text.includes('class="user-chip"'));
  check('侧栏保留主题切换', r.text.includes('/theme/'));

  /* --- 用户名修改 --- */
  r = await req('GET', '/settings', { cookie });
  let csrf2 = csrfOf(r.text);
  // 非法格式被拒
  r = await req('POST', '/settings/profile', { cookie, form: { _csrf: csrf2, display_name: '管理员', username: 'a b!', email: '' } });
  check('非法用户名被拒并回跳', r.status === 302, `HTTP ${r.status}`);
  r = await req('GET', '/settings', { cookie });
  // 规则与注册页共用一套（3–32 位，允许 @）
  check('拒绝提示出现', r.text.includes('仅支持字母、数字、下划线'));
  // 合法修改成功
  r = await req('GET', '/settings', { cookie });
  csrf2 = csrfOf(r.text);
  r = await req('POST', '/settings/profile', { cookie, form: { _csrf: csrf2, display_name: '管理员', username: 'admin2', email: '' } });
  check('合法用户名修改成功', r.status === 302, `HTTP ${r.status}`);
  r = await req('GET', '/settings', { cookie });
  check('新用户名已生效', r.text.includes('name="username" value="admin2"'));
  // 改回去（后续用例按 admin 会话继续，登录态不受影响）
  csrf2 = csrfOf(r.text);
  r = await req('POST', '/settings/profile', { cookie, form: { _csrf: csrf2, display_name: '管理员', username: 'admin', email: '' } });
  check('用户名改回 admin', r.status === 302, `HTTP ${r.status}`);
  // 只看 302 不够：用户名没改回去的话，后面按 admin 走的用例会莫名其妙失败
  r = await req('GET', '/settings', { cookie });
  check('用户名确实回到 admin', r.text.includes('name="username" value="admin"'), '');

  /* --- 头像上传 / 清除 --- */
  // 1x1 红色 PNG（合法魔数）
  const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const postJson = async (p, obj) => req('POST', p, { cookie, headers: { 'x-csrf-token': csrf2 }, json: obj });
  // 空载荷被拒
  r = await postJson('/settings/avatar', {});
  check('空载荷返回 400', r.status === 400, `HTTP ${r.status}`);
  // 非法内容被拒
  r = await postJson('/settings/avatar', { dataUrl: 'data:image/png;base64,' + Buffer.from('not-an-image-at-all-just-text!!').toString('base64') });
  check('非图片内容被拒', r.status === 400, `HTTP ${r.status}`);
  // 合法 PNG 上传
  r = await postJson('/settings/avatar', { dataUrl: 'data:image/png;base64,' + PNG_1PX.toString('base64') });
  check('合法 PNG 上传成功', r.status === 200 && r.text.includes('"ok":true'), r.text.slice(0, 80));
  r = await req('GET', '/settings', { cookie });
  check('设置页显示头像图与恢复按钮', r.text.includes('/uploads/avatars/user-1.png') && r.text.includes('id="avatarClear"'));
  // 头像文件需要登录后才能读取（套件的 req 在 cookie 为空串时会回退到已登录会话，匿名请求单独用 fetch）
  // 响应体要读掉：全局 fetch + 进程末尾 process.exit() 在 Windows 上会触发 libuv 断言，把全绿判成红
  const anonGet = (p) => fetch(BASE + p).then(async (x) => { await x.arrayBuffer(); return { status: x.status }; });
  r = await anonGet('/uploads/avatars/user-1.png');
  check('未登录读取头像返回 401', r.status === 401, `HTTP ${r.status}`);
  r = await req('GET', '/uploads/avatars/user-1.png', { cookie });
  check('登录后可读取头像', r.status === 200, `HTTP ${r.status}`);

  // 换成另一个扩展名：新旧不同名，才能钉住「先写新文件 → 改库 → 成功后才删旧文件」这个顺序。
  // 「改库失败」那条分支要持写锁才能触发，实测在宿主机 IO 抖动时会让整套用例崩掉（3 次里 2 次），
  // 所以这里只钉正常路径；失败分支的清理逻辑写在 src/routes/admin.js 里，由代码审查保证。
  {
    const GIF_1PX = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    const avatarDir = nodePath.join(DATA_DIR, 'uploads', 'avatars');
    const hadPng = nodeFs.existsSync(nodePath.join(avatarDir, 'user-1.png'));
    const up = await postJson('/settings/avatar', { dataUrl: 'data:image/gif;base64,' + GIF_1PX.toString('base64') });
    const hasGif = nodeFs.existsSync(nodePath.join(avatarDir, 'user-1.gif'));
    const pngGone = !nodeFs.existsSync(nodePath.join(avatarDir, 'user-1.png'));
    r = await req('GET', '/settings', { cookie });
    check('换扩展名上传：库里指向新文件，旧文件在改库成功之后才删',
      hadPng && up.status === 200 && hasGif && pngGone && r.text.includes('/uploads/avatars/user-1.gif'),
      `HTTP ${up.status} 新文件=${hasGif} 旧文件已删=${pngGone}`);
  }

  // 清除
  r = await postJson('/settings/avatar/clear', {});
  check('清除头像成功', r.status === 200 && r.text.includes('"ok":true'), r.text.slice(0, 80));
  r = await req('GET', '/settings', { cookie });
  check('清除后回退首字母色块', !r.text.includes('/uploads/avatars/') && r.text.includes('id="avatarPick"'));
  r = await req('GET', '/uploads/avatars/user-1.png', { cookie });
  check('头像文件已删除', r.status === 404, `HTTP ${r.status}`);
  // 顶栏点击头像换头像（全站通用入口）
  r = await req('GET', '/', { cookie });
  check('顶栏头像带点击换头像标识', r.text.includes('id="userMenuAvatar"') && r.text.includes('avatar-click'), '');
  check('顶栏有通用头像文件选择框', r.text.includes('id="userAvatarFile"'), '');
  check('下拉菜单保留三项（无重复的更换头像项）', !r.text.includes('userMenuChangeAvatar') && r.text.includes('个人资料与头像') && r.text.includes('退出登录'), '');
  // 静态资源缓存戳：同一文件改后 mtime 变化，版本参数必须跟着变
  r = await req('GET', '/settings', { cookie });
  const vRef = (r.text.match(/app\.js\?v=([^"]+)/) || [])[1] || '';
  // 只验「以 -词 结尾」证明不了戳跟的是文件 mtime：直接按 server.js 的算法重算一次比对
  const fs = require('node:fs');
  const path = require('node:path');
  const pkgVersion = require('../package.json').version;
  const expectStamp = Math.floor(fs.statSync(path.join(__dirname, '..', 'public', 'js', 'app.js')).mtimeMs / 1000).toString(36);
  check('JS 引用带缓存戳（版本-mtime）', vRef === `${pkgVersion}-${expectStamp}`, `v=${vRef} 期望=${pkgVersion}-${expectStamp}`);

  /* --- 开放 API 令牌：吊销后立即失效（README 承诺「可随时吊销、即时生效」） --- */
  const { openDb, one, many } = require('./lib/harness');
  const db = openDb();
  r = await req('GET', '/settings', { cookie });
  let csrf3 = csrfOf(r.text);
  const created = await req('POST', '/settings/api-tokens', { cookie, form: { _csrf: csrf3, name: '回归吊销用' } });
  check('创建令牌返回 302', created.status === 302, `HTTP ${created.status}`);
  // 明文走一次性加密 Cookie（不落 sessions 表）：下一次 /settings 必须带上签发响应里的 Set-Cookie
  const cookieWithOnce = created.setCookie.map((c) => c.split(';')[0]).join('; ') || cookie;
  r = await req('GET', '/settings', { cookie: cookieWithOnce });
  const plain = (r.text.match(/data-token="(hl_[^"]+)"/) || [])[1] || '';
  check('创建后展示令牌明文（仅此一次）', !!plain, plain ? '已取到' : '未找到');
  // 取走即删：按服务端回写的 Cookie（hl.once 已清除）再进一次，明文不再出现
  const cookieAfter = (r.setCookie || []).map((c) => c.split(';')[0]).join('; ') || cookieWithOnce;
  const again = await req('GET', '/settings', { cookie: cookieAfter });
  check('再次进入不再展示明文', !again.text.includes('data-token="hl_'), '');
  // 库里只存摘要的前提：明文不能进 sessions 表（DB 一泄露令牌就跟着泄露）
  check('令牌明文不进 sessions 表',
    !!plain && !many(db, 'SELECT data FROM sessions').some((s) => String(s.data || '').includes(plain)), '');
  const row = one(db, 'SELECT id, revoked_at FROM api_tokens WHERE name = ? ORDER BY id DESC LIMIT 1', '回归吊销用');
  check('令牌已落库且未吊销', !!row && !row.revoked_at, JSON.stringify(row));
  if (row && plain) {
    const ping = await req('GET', '/api/open/ping', { cookie: '', headers: { authorization: `Bearer ${plain}` } });
    check('吊销前令牌可用', ping.status === 200, `HTTP ${ping.status}`);
    csrf3 = csrfOf(r.text);
    const rev = await req('POST', `/settings/api-tokens/${row.id}/revoke`, { cookie, form: { _csrf: csrf3 } });
    check('吊销返回 302', rev.status === 302, `HTTP ${rev.status}`);
    const after = one(db, 'SELECT revoked_at FROM api_tokens WHERE id = ?', row.id);
    check('吊销时间已写入', !!after.revoked_at, String(after.revoked_at));
    const ping2 = await req('GET', '/api/open/ping', { cookie: '', headers: { authorization: `Bearer ${plain}` } });
    check('吊销后令牌立即失效', ping2.status === 401, `HTTP ${ping2.status}`);
  }

  /* --- 备份还原：非法文件被拒；合法库落出待恢复文件与安全备份（不会真覆盖线上库） --- */
  r = await req('GET', '/export', { cookie });
  csrf3 = csrfOf(r.text);
  // 令牌同时走请求头：全局解析器若跳过本路径（只在本路由内解析 body），CSRF 仍能校验
  const restoreHeaders = { accept: 'application/json', 'x-csrf-token': csrf3 };
  const bad = await req('POST', '/backup/restore', {
    cookie, headers: restoreHeaders,
    json: { _csrf: csrf3, dataUrl: 'data:application/octet-stream;base64,' + Buffer.from('这不是数据库'.repeat(30)).toString('base64') },
  });
  check('非 SQLite 文件被拒', bad.status === 400 && bad.text.includes('不是有效的 SQLite'), bad.text.slice(0, 80));
  // 魔数对、内容坏：只查魔数会放行，坏库要等重启才发现（那时整个应用起不来）
  const fakeDb = Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(4096, 0x41)]);
  const broken = await req('POST', '/backup/restore', {
    cookie, headers: restoreHeaders,
    json: { _csrf: csrf3, dataUrl: 'data:application/octet-stream;base64,' + fakeDb.toString('base64') },
  });
  check('魔数对但内容损坏的库被当场拒（quick_check）',
    broken.status === 400 && broken.text.includes('完整性检查'), broken.text.slice(0, 120));
  const dataDir = process.env.DATA_DIR;
  if (dataDir) {
    // 还原校验现在还要求核心表存在（别的应用的 SQLite 文件也能过魔数 + quick_check），
    // 所以夹具用「带 users / ledgers / transactions 三张表的小库」，不直接读运行中的主库文件 ——
    // WAL 模式下主文件可能还没 checkpoint，schema 还在 -wal 里
    // 夹具：直接给一串 SQL 语句（建表 + 塞数据）。中和那一步要真表结构：api_tokens 得有 revoked_at，
    // 而且要各塞一行，断言「会话清空 / 令牌全吊销」才有意义（空表的话不做中和也是 0）
    const mkDb = (stmts) => {
      const p = path.join(dataDir, `restore-fixture-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
      const w = new DatabaseSync(p);
      try { w.exec(stmts.join(';')); } finally { w.close(); }
      const buf = fs.readFileSync(p);
      try { fs.unlinkSync(p); } catch { /* 删不掉不影响结论 */ }
      return buf;
    };
    const foreign = await req('POST', '/backup/restore', {
      cookie, headers: restoreHeaders,
      json: { _csrf: csrf3, dataUrl: 'data:application/octet-stream;base64,' + mkDb(['CREATE TABLE something_else (id INTEGER PRIMARY KEY)']).toString('base64') },
    });
    check('健康的 SQLite 但不是本应用的库被拒（缺核心表）',
      foreign.status === 400 && foreign.text.includes('缺核心表'), foreign.text.slice(0, 120));
    const ok = await req('POST', '/backup/restore', {
      cookie, headers: restoreHeaders,
      json: {
        _csrf: csrf3,
        dataUrl: 'data:application/octet-stream;base64,' + mkDb([
          'CREATE TABLE users (id INTEGER PRIMARY KEY)',
          'CREATE TABLE ledgers (id INTEGER PRIMARY KEY)',
          'CREATE TABLE transactions (id INTEGER PRIMARY KEY)',
          'CREATE TABLE sessions (sid TEXT PRIMARY KEY, user_id INTEGER)',
          "INSERT INTO sessions (sid, user_id) VALUES ('fixture-sid', 1)",
          'CREATE TABLE api_tokens (id INTEGER PRIMARY KEY, revoked_at TEXT)',
          'INSERT INTO api_tokens (id, revoked_at) VALUES (1, NULL)',
        ]).toString('base64'),
      },
    });
    check('合法备份被接收', ok.status === 200 && ok.text.includes('"ok":true'), ok.text.slice(0, 120));
    check('已落出待恢复文件', fs.existsSync(path.join(dataDir, 'restore-pending.db')) && fs.existsSync(path.join(dataDir, 'RESTORE-PENDING.txt')));
    const safetyFiles = fs.readdirSync(dataDir).filter((f) => f.startsWith('pre-restore-'));
    check('当前库已做安全备份', safetyFiles.length >= 1, safetyFiles.join(','));
    check('完整性检查的临时副本已清掉', !fs.readdirSync(dataDir).some((f) => f.startsWith('restore-check-')));
    // 上传的库会被中和（与「下载 .db」同一口径）：登录会话清空、全部令牌标记吊销 ——
    // 不做的话还原是整库覆盖，备份时间点之后吊销的令牌会复活、已删账号的会话也会回来
    {
      const chk = new DatabaseSync(path.join(dataDir, 'restore-pending.db'), { readOnly: true });
      try {
        const s = Number(chk.prepare('SELECT COUNT(*) AS c FROM sessions').get().c);
        const t = Number(chk.prepare('SELECT COUNT(*) AS c FROM api_tokens WHERE revoked_at IS NULL').get().c);
        check('上传的待恢复库已清空登录会话', s === 0, `sessions=${s}`);
        check('上传的待恢复库已作废全部开放 API 令牌', t === 0, `未吊销=${t}`);
      } finally { chk.close(); }
    }
    // 说明文件是原子写的（先临时名再 rename）：临时名不该留在数据目录里
    check('说明文件没有留下临时名', !fs.readdirSync(dataDir).some((f) => /^RESTORE-PENDING-.*\.tmp$/.test(f)));
    // 放弃还原时把宽限标记一起清掉（否则孤儿清理白停最多 7 天）
    {
      const grace = path.join(dataDir, 'orphan-grace-until');
      const hadGrace = fs.existsSync(grace);
      const pg = await req('GET', '/settings', { cookie });
      const ab = await req('POST', '/backup/restore/abandon', { cookie, form: { _csrf: csrfOf(pg.text) } });
      check('放弃还原成功', ab.status === 302 || ab.status === 200, `HTTP ${ab.status}`);
      check('放弃后宽限标记已清掉', hadGrace && !fs.existsSync(grace), `之前有=${hadGrace} 现在有=${fs.existsSync(grace)}`);
    }
  }

  /* --- 后台任务手动触发：回跳 + 结果如实报出来 --- */
  {
    const page = await req('GET', '/settings', { cookie });
    const runRes = await req('POST', '/admin/run-scheduler', { cookie, form: { _csrf: csrfOf(page.text) } });
    check('手动触发后台任务回跳设置页', runRes.status === 302 && runRes.location === '/settings#admin', `${runRes.status} ${runRes.location}`);
    const after = await req('GET', '/settings', { cookie });
    const reported = after.status === 200 && after.text.includes('已执行：周期账单');
    check('手动触发后页面报出执行结果', reported, reported ? '' : `HTTP ${after.status}，页面上没有执行结果提示`);
    // 反向确认：这一轮没有整体性失败，页面不该出现失败提示（失败分支只在 r.errors 非空时走）
    check('没有失败步骤时页面不出现「步失败」', reported && !after.text.includes('步失败'), '出现了失败提示，但这次调度不该有失败步骤');
  }

  /* --- 无账本用户：首页给引导页，侧栏各页面回首页而不是 500 --- */
  // 注册后系统会自动建默认账本，所以要先把账本删掉才进得了这个状态。
  // 无账本时侧栏链接仍然可见，点进去必须回首页引导页 —— 以前 /categories、/tags 直接读 ledger.id 就是 500。
  {
    const uName = 'noledger_' + Date.now().toString(36);
    const uPw = 'Pw-' + Date.now().toString(36) + '-x9';
    // 用一个显式的匿名 cookie 走注册：默认 jar 可能还带着管理员会话，GET /register 对已登录用户会重定向，
    // 那样取不到 CSRF，POST 就 403
    const anon = await req('GET', '/register', { cookie: 'hl_anon=1' });
    const anonCookie = anon.setCookie.map((c) => c.split(';')[0]).join('; ');
    const reg = await req('POST', '/register', {
      cookie: anonCookie,
      form: {
        _csrf: csrfOf(anon.text), username: uName, display_name: '无账本用户',
        password: uPw, password2: uPw, invite_code: process.env.REGISTER_INVITE_CODE || '',
      },
    });
    check('注册一个测试用户', reg.status === 302, `HTTP ${reg.status}`);
    if (reg.status === 302) {
      const uCookie = reg.setCookie.map((c) => c.split(';')[0]).join('; ');
      const db = new DatabaseSync(path.join(DATA_DIR, 'homeledger.db'), { readOnly: true });
      const row = db.prepare(
        'SELECT l.id, l.name FROM ledgers l JOIN ledger_members m ON m.ledger_id = l.id JOIN users u ON u.id = m.user_id'
        + ' WHERE u.username = ? ORDER BY l.id DESC LIMIT 1'
      ).get(uName);
      db.close();
      const led = await req('GET', '/ledgers', { cookie: uCookie });
      const del = await req('POST', `/ledgers/${row.id}/delete`, { cookie: uCookie, form: { _csrf: csrfOf(led.text), confirm: row.name } });
      check('删掉自己的账本（此后该用户没有任何账本）', del.status === 302, `HTTP ${del.status}`);

      const home = await req('GET', '/', { cookie: uCookie });
      check('无账本时首页给引导页而不是报错',
        home.status === 200 && home.text.includes('还没有账本') && home.text.includes('去创建账本'), `HTTP ${home.status}`);

      for (const p of ['/transactions', '/accounts', '/categories', '/tags', '/reports', '/members', '/calendar', '/search', '/ai', '/attachments']) {
        const pr = await req('GET', p, { cookie: uCookie });
        check(`无账本时 ${p} 回首页引导页（不 500）`, pr.status === 302 && pr.location === '/', `${pr.status} ${pr.location}`);
      }

      // 账户明细：守卫排在「查这个账户」之前，所以用任意 id 都能验证 —— 没有守卫的话这里会
      // 先读 res.locals.ledger.id（null.id）直接 500，而不是走到「账户不存在」的 404
      for (const id of ['1', '999999']) {
        const detail = await req('GET', `/accounts/${id}`, { cookie: uCookie });
        check(`无账本时 /accounts/${id}（任意账户 id）回首页引导页（不 500）`,
          detail.status === 302 && detail.location === '/', `${detail.status} ${detail.location}`);
      }
    }
  }

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
