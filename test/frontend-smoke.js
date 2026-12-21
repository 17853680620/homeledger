/**
 * 前端冒烟：真浏览器（Chromium）登录后把主要页面各走一遍，
 * 抓「服务端 4xx/5xx、页面 JS 异常、console.error（含 CSP 拦截）、请求失败」。
 *
 * 为什么需要它：16 个套件全是 HTTP 层的断言，模板渲染错、静态资源 404、
 * app.js 里的运行期异常（比如拿不到某个 DOM 节点）它们一个都抓不到 ——
 * 页面能返回 200，浏览器里却是坏的。流水线里跑这个，补上这一段。
 *
 * 用法：node test/frontend-smoke.js
 *   依赖：npm ci 之后还要有浏览器 —— `npx playwright install chromium`
 *   （CI 用 mcr.microsoft.com/playwright 镜像，浏览器已在镜像里）
 */
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const PORT = 8098; // 与 run-all.js 的 8099 错开，两边可以同时跑
const BASE = `http://127.0.0.1:${PORT}`;
const HEALTH_TIMEOUT_MS = 30000;
const PAGE_TIMEOUT_MS = 20000;
const SERVER_LOG = path.join(os.tmpdir(), `hl-smoke-server-${process.pid}.log`);
const DATA_DIR = path.join(ROOT, 'data-verify-smoke');

/** 与 run-all.js 同源：宿主环境变量不能漏进测试实例（COOKIE_SECURE=true 会让会话不落 Cookie） */
const NEUTRAL_ENV = {
  COOKIE_SECURE: 'false',
  TRUST_PROXY: 'false',
  HOMELEDGER_GITHUB_REPO: '',
  SESSION_SECRET: '',
};
const ADMIN_USER = 'admin';
const ADMIN_PASSWORD = process.env.HL_TEST_ADMIN_PASSWORD || crypto.randomBytes(18).toString('base64url');

/** 侧栏上的全部页面 + 回收站（侧栏没有入口，但它是独立页面） */
const PAGES = [
  '/', '/transactions/new', '/transactions', '/calendar', '/ai',
  '/reports', '/search', '/accounts', '/budgets', '/recurring',
  '/subscriptions', '/debts', '/goals', '/categories', '/tags',
  '/import', '/export', '/ledgers', '/members', '/notifications',
  '/settings', '/about', '/transactions/trash',
];

function healthz(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    (function probe() {
      const req = http.get(`${BASE}/healthz`, (res) => {
        res.resume();
        res.statusCode === 200 ? resolve() : retry();
      });
      req.on('error', retry);
      function retry() {
        if (Date.now() > deadline) return reject(new Error('healthz 超时'));
        setTimeout(probe, 300);
      }
    })();
  });
}

/** 等端口真正空出来：上一个实例被 kill 后可能还占着端口 */
function waitPortFree(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    (function probe() {
      const s = net.connect(port, '127.0.0.1');
      s.on('connect', () => {
        s.destroy();
        if (Date.now() > deadline) return resolve(false);
        setTimeout(probe, 200);
      });
      s.on('error', () => resolve(true));
    })();
  });
}

function rmDirWithRetry(dir, attempts = 5) {
  for (let i = 0; i < attempts; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    } catch {
      if (i === attempts - 1) return false;
    }
  }
  return false;
}

function readServerLog() {
  try {
    return fs.readFileSync(SERVER_LOG, 'utf8').trim().split('\n').slice(-40).join('\n');
  } catch {
    return '';
  }
}

(async () => {
  await waitPortFree(PORT, 10000);
  rmDirWithRetry(DATA_DIR);
  const logFd = fs.openSync(SERVER_LOG, 'w');
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, ...NEUTRAL_ENV, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR, NODE_ENV: 'test',
      ADMIN_USER, ADMIN_PASSWORD, ALLOW_REGISTER: 'true',
    },
    stdio: ['ignore', logFd, logFd],
  });

  const problems = [];
  let current = '(启动)';
  let browser;
  try {
    await healthz(HEALTH_TIMEOUT_MS);

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.setDefaultTimeout(PAGE_TIMEOUT_MS);

    page.on('pageerror', (e) => problems.push(`[${current}] JS 异常：${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') problems.push(`[${current}] console.error：${m.text()}`);
    });
    page.on('response', (r) => {
      if (r.status() >= 400 && r.url().startsWith(BASE)) {
        problems.push(`[${current}] HTTP ${r.status()}：${r.url().slice(BASE.length) || '/'}`);
      }
    });
    page.on('requestfailed', (r) => {
      const err = (r.failure() && r.failure().errorText) || '';
      // ERR_ABORTED = 我们主动跳走时浏览器取消的请求，不是页面坏了
      if (err.includes('ERR_ABORTED')) return;
      problems.push(`[${current}] 请求失败：${r.url().slice(BASE.length) || '/'}（${err}）`);
    });

    // 登录：先拿登录页（匿名 CSRF 令牌在表单里），再提交
    current = '/login';
    await page.goto(`${BASE}/login`, { waitUntil: 'load' });
    await page.fill('#f-username', ADMIN_USER);
    await page.fill('#f-password', ADMIN_PASSWORD);
    await page.click('form[action="/login"] button[type="submit"]');
    await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: PAGE_TIMEOUT_MS });
    if (await page.locator('nav').count() === 0) problems.push('[登录后] 页面里没有侧栏导航 —— 登录可能没成功');

    for (const p of PAGES) {
      current = p;
      const resp = await page.goto(BASE + p, { waitUntil: 'load' });
      const status = resp ? resp.status() : 0;
      const finalPath = new URL(page.url()).pathname;
      if (status !== 200) problems.push(`[${p}] 状态码 ${status}（最终路径 ${finalPath}）`);
      if (finalPath === '/login') problems.push(`[${p}] 被重定向回登录页 —— 会话丢了`);
      // 让页面里的异步脚本（图表、列表、通知角标）跑完，否则异常抓不到
      await page.waitForTimeout(200);
    }
  } catch (e) {
    problems.push(`[${current}] 冒烟中断：${e.message}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    const exited = new Promise((r) => server.once('exit', () => r(true)));
    server.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(() => r(false), 5000))]);
    await waitPortFree(PORT, 10000);
    rmDirWithRetry(DATA_DIR);
    try { fs.closeSync(logFd); } catch { /* 已关闭 */ }
  }

  console.log(`\n===== 前端冒烟：${PAGES.length} 个页面 =====`);
  if (!problems.length) {
    console.log('PASS 全部页面 200，无 JS 异常 / console.error / 失败请求');
    process.exit(0);
  }
  console.log(`FAIL ${problems.length} 个问题：`);
  for (const p of problems) console.log('  · ' + p);
  const log = readServerLog();
  if (log) console.log(`\n----- 服务端日志尾部 -----\n${log}`);
  process.exit(1);
})();
