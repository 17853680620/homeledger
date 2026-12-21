'use strict';
/**
 * 回归：部署相关的配置分支（自托管最容易配错、又从没被测到的几处）
 *
 * 这些分支都需要「按不同环境变量起独立实例」，所以本套件自己 spawn 服务（端口 8101-8104），
 * 不依赖 run-all.js 起的 8099 实例。
 *
 * 覆盖：
 *   · TRUST_PROXY=1 与默认不信任 X-Forwarded-For：登录限流按哪个 IP 计数
 *   · COOKIE_SECURE=true：会话 Cookie 带 Secure 属性
 *   · 未配置 ADMIN_USER/ADMIN_PASSWORD：首次访问被引导到 /setup，完成后 /setup 关闭
 *   · 初始化窗口只对本机 / 内网直连开放：带反代转发头的请求打不开也认领不了管理员
 *
 * 运行：node test/verify-config.js（需 HL_TEST_ADMIN_PASSWORD）
 */
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.join(__dirname, '..');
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

function waitPortFree(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    (function probe() {
      const s = net.connect(port, '127.0.0.1');
      s.on('connect', () => { s.destroy(); if (Date.now() > deadline) return resolve(false); setTimeout(probe, 200); });
      s.on('error', () => resolve(true));
    })();
  });
}

function healthz(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    (function probe() {
      const req = http.get(`http://127.0.0.1:${port}/healthz`, (res) => {
        res.resume();
        res.statusCode === 200 ? resolve() : retry();
      });
      req.on('error', retry);
      function retry() {
        if (Date.now() > deadline) return reject(new Error(`healthz 超时（${port}）`));
        setTimeout(probe, 300);
      }
    })();
  });
}

/** 起一个独立实例跑 fn，结束后等进程退出、等端口释放、再删数据目录 */
async function withServer(env, fn) {
  const port = Number(env.PORT);
  const dataDir = env.DATA_DIR;
  fs.rmSync(dataDir, { recursive: true, force: true });
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, HOST: '127.0.0.1', ...env },
    stdio: 'ignore',
  });
  try {
    await healthz(port, 30000);
    return await fn(port);
  } finally {
    const exited = new Promise((r) => child.once('exit', () => r(true)));
    child.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(() => r(false), 5000))]);
    await waitPortFree(port, 10000);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 目录删不掉不影响结论 */ }
  }
}

/** 最小 HTTP 客户端：每个实例一个 cookie jar */
function client(port) {
  let jar = '';
  return async function req(method, p, { form, headers = {} } = {}) {
    const h = { ...headers };
    if (jar) h.cookie = jar;
    let body;
    if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
    const res = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: h, body, redirect: 'manual' });
    const sc = res.headers.getSetCookie?.() || [];
    if (sc.length) {
      // 与浏览器一致：非 HTTPS 请求不保存带 Secure 的 Cookie（套件用 x-forwarded-proto 模拟 HTTPS）
      const overHttps = String(h['x-forwarded-proto'] || '').toLowerCase() === 'https';
      jar = sc.filter((c) => overHttps || !/;\s*Secure/i.test(c)).map((c) => c.split(';')[0]).join('; ');
    }
    const text = await res.text();
    return { status: res.status, text, location: res.headers.get('location'), setCookie: sc };
  };
}

const csrfOf = (html) => (html.match(/name="_csrf"\s+value="([^"]+)"/) || [])[1] || '';

/** 连续失败 n 次登录，返回最后一次的状态码 */
async function failLogins(req, port, n, xff) {
  let last = null;
  for (let i = 0; i < n; i++) {
    const page = await req('GET', '/login');
    last = await req('POST', '/login', {
      form: { _csrf: csrfOf(page.text), username: ADMIN_USER, password: 'wrong-password-' + i },
      headers: xff ? { 'x-forwarded-for': xff } : {},
    });
  }
  return last;
}

(async () => {
  console.log('\n=== 部署配置分支（自起实例 8101-8104）===\n');

  /* ---------- TRUST_PROXY ---------- */
  // 锁定在「第 maxFail 次失败之后」才生效：默认 maxFail=10，所以第 11 次才会被 429 拦下
  await withServer(
    { PORT: '8101', DATA_DIR: path.join(ROOT, 'data-verify-cfg-a'), TRUST_PROXY: '1', ADMIN_USER, ADMIN_PASSWORD: ADMIN_PW },
    async (port) => {
      const req = client(port);
      const locked = await failLogins(req, port, 11, '10.0.0.1');
      check('TRUST_PROXY=1：同一来源 IP 连续失败后被锁定', locked.status === 429, `HTTP ${locked.status}`);
      const other = await failLogins(req, port, 1, '10.0.0.2');
      check('TRUST_PROXY=1：换一个来源 IP 不受影响（限流按转发后的 IP 计）', other.status === 401, `HTTP ${other.status}`);
    }
  );

  await withServer(
    { PORT: '8102', DATA_DIR: path.join(ROOT, 'data-verify-cfg-b'), ADMIN_USER, ADMIN_PASSWORD: ADMIN_PW },
    async (port) => {
      const req = client(port);
      const locked = await failLogins(req, port, 11, '10.0.0.1');
      check('默认不信任 XFF：连续失败后被锁定', locked.status === 429, `HTTP ${locked.status}`);
      const spoof = await failLogins(req, port, 1, '10.0.0.2');
      check('默认不信任 XFF：伪造 X-Forwarded-For 不能绕过限流', spoof.status === 429, `HTTP ${spoof.status}`);
    }
  );

  /* ---------- COOKIE_SECURE ---------- */
  // 只在 HTTPS 下生效：走 HTTP 时 express-session 不保存会话，登录会被 CSRF 拦下——
  // 这正是 README 提醒的「配了但没配 HTTPS 会静默登不上」，用 X-Forwarded-Proto 模拟 HTTPS 来验证正反两面
  await withServer(
    { PORT: '8103', DATA_DIR: path.join(ROOT, 'data-verify-cfg-c'), COOKIE_SECURE: 'true', TRUST_PROXY: '1', ADMIN_USER, ADMIN_PASSWORD: ADMIN_PW },
    async (port) => {
      const https = client(port);
      const proto = { 'x-forwarded-proto': 'https' };
      const page = await https('GET', '/login', { headers: proto });
      const login = await https('POST', '/login', {
        form: { _csrf: csrfOf(page.text), username: ADMIN_USER, password: ADMIN_PW },
        headers: proto,
      });
      const raw = login.setCookie.join(';');
      check('COOKIE_SECURE=true + HTTPS：登录成功', login.status === 302, `HTTP ${login.status}`);
      check('COOKIE_SECURE=true + HTTPS：会话 Cookie 带 Secure', /;\s*Secure/i.test(raw), raw.slice(0, 140));
      check('会话 Cookie 仍是 HttpOnly + SameSite=Lax', /HttpOnly/i.test(raw) && /SameSite=Lax/i.test(raw), raw.slice(0, 140));

      const plain = client(port);
      const p1 = await plain('GET', '/login');
      const p2 = await plain('POST', '/login', { form: { _csrf: csrfOf(p1.text), username: ADMIN_USER, password: ADMIN_PW } });
      check('COOKIE_SECURE=true 但走 HTTP：会话不落库，登录被 CSRF 拦下', p2.status === 403, `HTTP ${p2.status}`);
    }
  );

  /* ---------- 初始化向导 ---------- */
  await withServer(
    { PORT: '8104', DATA_DIR: path.join(ROOT, 'data-verify-cfg-d') },
    async (port) => {
      const req = client(port);
      const home = await req('GET', '/');
      check('未配置管理员时首页跳到 /setup', home.status === 302 && home.location === '/setup', `${home.status} ${home.location}`);
      const setup = await req('GET', '/setup');
      check('初始化页可访问', setup.status === 200 && setup.text.includes('初始化'), `HTTP ${setup.status}`);
      // 初始化只对本机 / 内网直连开放（防公网访客认领管理员）：带反代转发头的请求一律拒绝。
      // 用独立 cookie jar，不干扰下面正常初始化的会话；CSRF 令牌先直连取好，证明被拒是因为来源而不是令牌
      const proxy = client(port);
      const direct = await proxy('GET', '/setup');
      const hijackPw = crypto.randomBytes(12).toString('base64url');
      const hijack = await proxy('POST', '/setup', {
        form: { _csrf: csrfOf(direct.text), username: 'hijack', display_name: '路人', password: hijackPw, password2: hijackPw },
        headers: { 'x-forwarded-for': '203.0.113.9' },
      });
      check('经反代的请求认领不了管理员（403，且是来源被拒不是令牌被拒）',
        hijack.status === 403 && hijack.text.includes('初始化已锁定'), `HTTP ${hijack.status}`);
      const viaProxy = await proxy('GET', '/setup', { headers: { 'x-forwarded-for': '203.0.113.9' } });
      check('经反代的请求打不开初始化页（403）', viaProxy.status === 403, `HTTP ${viaProxy.status}`);
      const short = await req('POST', '/setup', {
        form: { _csrf: csrfOf(setup.text), username: 'owner', display_name: '主人', password: '123', password2: '123', site_name: '家账簿' },
      });
      check('口令过短被拒', short.status === 400, `HTTP ${short.status}`);
      const page2 = await req('GET', '/setup');
      const ok = await req('POST', '/setup', {
        form: { _csrf: csrfOf(page2.text), username: 'owner', display_name: '主人', password: 'InitPass!2026', password2: 'InitPass!2026', site_name: '家账簿' },
      });
      check('初始化成功并直接登录', ok.status === 302 && ok.location === '/', `${ok.status} ${ok.location}`);
      const again = await req('GET', '/setup');
      check('已有用户后 /setup 关闭（跳登录页）', again.status === 302 && again.location === '/login', `${again.status} ${again.location}`);
    }
  );

  console.log(`\n=== 部署配置分支：${pass} 通过 / ${fail} 失败 ===`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
