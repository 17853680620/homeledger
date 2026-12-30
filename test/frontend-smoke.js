/**
 * 前端冒烟：真浏览器（Chromium）登录后把主要页面各走一遍，
 * 抓「服务端 4xx/5xx、页面 JS 异常、console.error（含 CSP 拦截）、请求失败」。
 *
 * 为什么需要它：HTTP 套件全是 HTTP 层的断言，模板渲染错、静态资源 404、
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
  // 与生产一致（Dockerfile / deploy/docker-compose.yaml 都是 TZ=Asia/Shanghai）：CI 容器默认 UTC，
  // 不钉死的话，页面上的「今天 / 本月」与跨日跨月边界的渲染在 CI 与生产会差 8 小时
  TZ: 'Asia/Shanghai',
};
const ADMIN_USER = 'admin';
const ADMIN_PASSWORD = process.env.HL_TEST_ADMIN_PASSWORD || crypto.randomBytes(18).toString('base64url');

/** 侧栏上的全部页面 + 回收站（侧栏没有入口，但它是独立页面）+ 附件库与小结预览（无前置数据，登录后可直接 GET） */
const PAGES = [
  '/', '/transactions/new', '/transactions', '/calendar', '/ai',
  '/reports', '/search', '/accounts', '/budgets', '/recurring',
  '/subscriptions', '/debts', '/goals', '/categories', '/tags',
  '/import', '/export', '/ledgers', '/members', '/notifications',
  '/settings', '/about', '/transactions/trash',
  '/attachments', '/settings/notify/preview',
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
  // 端口没空出来就不能起服务：新 server.js 会 EADDRINUSE 崩掉，healthz 却可能打到旧实例并返回 200，
  // 冒烟会拿新口令去登旧实例 → 一片假红。这里直接判红、不跑。
  if (!(await waitPortFree(PORT, 10000))) {
    console.error(`[smoke] 端口 ${PORT} 仍被占用：上一个服务实例没退干净（Ctrl+C / 超时强杀留下的孤儿进程）。请先清掉占用 ${PORT} 的进程再重跑。`);
    console.log(`\n===== 前端冒烟：未运行 =====\nFAIL 端口 ${PORT} 被占用，冒烟未运行`);
    process.exit(1);
  }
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

    // 批量删除会弹 confirm：不接管的话弹窗会挂住后续调用（Playwright 默认直接 dismiss，删除就不发生）
    // 这里统一 accept —— 冒烟要的就是走完「删除 → 进回收站」这一段
    // 记录每一条确认框再统一 accept：原来无条件 accept，「该弹没弹」和「不该弹却弹」都测不出来
    const dialogs = [];
    page.on('dialog', (d) => { dialogs.push(String(d.message() || '')); d.accept(); });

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

    // 重复 id 扫描抽成函数：页面遍历与「带数据后重访 /settings」共用
    // （getElementById 只认文档顺序里的第一个，页面脚本会静默改到别的元素上）
    const dupIdsOf = async (pg) => pg.evaluate(() => {
      const seen = new Map();
      for (const el of document.querySelectorAll('[id]')) {
        if (!el.id) continue;
        seen.set(el.id, (seen.get(el.id) || 0) + 1);
      }
      return [...seen.entries()].filter(([, n]) => n > 1).map(([id, n]) => `${id}×${n}`);
    });

    let pagesVisited = 0;
    for (const p of PAGES) {
      current = p;
      // 逐页 try/catch：原来整个主体一个 try，一次 goto 超时就把后面所有页面与两段交互全吞掉，
      // 报告只显示「FAIL 1 个问题」，看不出「25 个页面只走了 3 个」。
      try {
        const resp = await page.goto(BASE + p, { waitUntil: 'load' });
        const status = resp ? resp.status() : 0;
        const finalPath = new URL(page.url()).pathname;
        if (status !== 200) problems.push(`[${p}] 状态码 ${status}（最终路径 ${finalPath}）`);
        if (finalPath === '/login') problems.push(`[${p}] 被重定向回登录页 —— 会话丢了`);
        // 让页面里的异步脚本（图表、列表、通知角标）跑完，否则异常抓不到
        await page.waitForTimeout(200);
        // 重复 id：getElementById 只认文档顺序里的第一个，页面脚本会静默改到别的元素上
        // （新建表单写死 f-*-2、编辑表单用 f-*-<实体 id> 时，库里存在 id=2 的实体就撞了）
        const dupIds = await dupIdsOf(page);
        if (dupIds.length) problems.push(`[${p}] 页面里有重复 id：${dupIds.join('、')}`);
        // 横向溢出：整页出现横向滚动条（手机上最容易被当成「页面坏了」；标签页的长胶囊曾经这样）
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        if (overflow > 1) problems.push(`[${p}] 页面横向溢出 ${overflow}px`);
        pagesVisited++;
      } catch (e) {
        problems.push(`[${p}] 打开页面时中断：${e.message}`);
      }
    }
    if (pagesVisited !== PAGES.length) {
      problems.push(`[覆盖面] 只走完了 ${pagesVisited}/${PAGES.length} 个页面`);
    }
    if (dialogs.length) problems.push(`[页面遍历] 只是打开页面不该弹确认框，却弹了：${dialogs.join(' | ')}`);
    dialogs.length = 0;

    /* --- 账户详情页：需要 id，但默认账本自带预设账户，从 /accounts 里取第一条详情链接即可（不用造数据） --- */
    current = '/accounts/:id（账户详情）';
    await page.goto(`${BASE}/accounts`, { waitUntil: 'load' });
    const accHref = await page.evaluate(() => {
      const a = [...document.querySelectorAll('a[href^="/accounts/"]')].find((x) => /^\/accounts\/\d+$/.test(x.getAttribute('href') || ''));
      return a ? a.getAttribute('href') : '';
    });
    if (!accHref) {
      problems.push(`[${current}] /accounts 页里找不到账户详情链接`);
    } else {
      current = accHref;
      const accResp = await page.goto(BASE + accHref, { waitUntil: 'load' });
      if (!accResp || accResp.status() !== 200) problems.push(`[${current}] 状态码 ${accResp ? accResp.status() : 0}`);
    }

    /* --- 交互①：真实提交一笔，再在明细页断言它出现 ---
       只 GET 页面抓不到「表单提交 → 落库 → 列表渲染」这一段：模板能渲染，提交却 400 或记错账户，页面照样 200 */
    current = '/transactions/new（提交一笔）';
    const marker = `smoke-${Date.now().toString(36)}`;
    let createdOne = false;
    await page.goto(`${BASE}/transactions/new`, { waitUntil: 'load' });
    if (!(await page.evaluate(() => !!document.getElementById('txn-form')))) {
      problems.push(`[${current}] 记一笔页没有 #txn-form 表单`);
    } else {
      createdOne = true;
      await page.fill('#f-amount', '12.34');
      await page.fill('#f-merchant', marker);
      // 先挂导航等待再提交：提交后服务端 302 回 /transactions，顺序反了会漏掉这次跳转
      const afterCreate = page.waitForNavigation({ waitUntil: 'load', timeout: PAGE_TIMEOUT_MS });
      // 用 requestSubmit 而不是点按钮：locator 点击容易超时；表单校验不过时不会跳转，等下面的导航超时来报
      await page.evaluate(() => document.getElementById('txn-form').requestSubmit());
      await afterCreate;
      current = '/transactions（提交后）';
      if (!(await page.content()).includes(marker)) problems.push(`[${current}] 刚提交的这笔没出现在明细列表`);
      // 编辑页需要 id：id 就在这一行的编辑链接里，顺带把 /transactions/:id/edit 这个页面走一遍
      const editHref = await page.evaluate((m) => {
        const row = [...document.querySelectorAll('.txn')].find((el) => (el.textContent || '').includes(m));
        // 编辑链接带 ?back=（编辑完回到当前筛选与页码），所以不能按 href$="/edit" 精确匹配
        const a = row ? row.querySelector('a[href*="/edit"]') : null;
        return a ? a.getAttribute('href') : '';
      }, marker);
      if (!editHref) {
        problems.push(`[${current}] 列表里找不到这笔的编辑链接`);
      } else {
        current = editHref;
        const editResp = await page.goto(BASE + editHref, { waitUntil: 'load' });
        if (!editResp || editResp.status() !== 200) problems.push(`[${current}] 状态码 ${editResp ? editResp.status() : 0}`);
        else if (!(await page.content()).includes(marker)) problems.push(`[${current}] 编辑页没带出这一笔的商家`);
      }
    }

    if (createdOne) {
      // 带数据后重访 /settings 再扫一遍重复 id：全新库里 currencyBlockers 为空，
      // 「两段说明各挂一个 id」的重复只有在有流水之后才同时渲染（2026-12-30 修过一次，冒烟原来抓不到）
      current = '/settings（带数据后）';
      await page.goto(`${BASE}/settings`, { waitUntil: 'load' });
      const dupAfter = await dupIdsOf(page);
      if (dupAfter.length) problems.push(`[${current}] 页面里有重复 id：${dupAfter.join('、')}`);
      // 没选分类就保存应该弹过「未分类」确认（窄屏上保存按钮排在分类卡之前，很容易漏选）
      if (!dialogs.some((m) => /未分类/.test(m))) {
        problems.push(`[${current}] 记一笔没选分类就保存时没有弹「未分类」确认（实际弹了：${dialogs.join(' | ') || '无'}）`);
      }
      dialogs.length = 0;

      // 吸顶偏移必须 ≥ 顶栏实测高度：69 / 72 / 70 三个魔数原来谁都没跟顶栏绑在一起，
      // 顶栏一改高（长标题换行、加按钮、safe-area 生效）吸顶条就被盖住，而静态断言只看字符串
      for (const [path, sel, label] of [['/transactions', '.txn-day-head', '日期条'], ['/calendar', '#cal-day-detail', '日历当天明细'], ['/budgets', '.sticky-side', '预算侧栏']]) {
        current = `吸顶偏移 ${label}（${path}）`;
        await page.goto(BASE + path, { waitUntil: 'load' });
        const r = await page.evaluate((s) => {
          const el = document.querySelector(s);
          const top = document.querySelector('.topbar');
          if (!el || !top) return null;
          const cs = getComputedStyle(el);
          const v = cs.position === 'sticky' ? parseFloat(cs.top) : parseFloat(cs.scrollMarginTop);
          return { offset: Number.isFinite(v) ? v : null, topbarH: Math.round(top.getBoundingClientRect().height) };
        }, sel);
        if (!r || r.offset === null) problems.push(`[${current}] 没找到 ${sel}（或算不出偏移），这条断言没跑起来`);
        else if (r.offset < r.topbarH) problems.push(`[${current}] 吸顶偏移 ${r.offset}px 小于顶栏实测高度 ${r.topbarH}px —— 滚动时会被顶栏盖住`);
      }
    }

    /* --- 交互②：勾选批量复选框 → 批量栏出现 → 点删除（confirm 上面已统一 accept）→ 记录进回收站 --- */
    current = '/transactions（批量删除）';
    await page.goto(`${BASE}/transactions`, { waitUntil: 'load' });
    const picked = await page.evaluate((m) => {
      const boxes = [...document.querySelectorAll('.bulk-item')];
      const box = boxes.find((b) => ((b.closest('.txn') || {}).textContent || '').includes(m)) || boxes[0];
      if (!box) return '';
      box.checked = true;
      // app.js 的 initBulk 只听 change 事件：不派发的话批量栏不会出现
      box.dispatchEvent(new Event('change', { bubbles: true }));
      return String(box.value || '');
    }, marker);
    if (!picked) {
      problems.push(`[${current}] 列表里没有可勾选的记录，批量栏没机会出现`);
    } else {
      const barShown = await page.evaluate(() => {
        const bar = document.getElementById('bulk-bar');
        return !!bar && !bar.classList.contains('hidden');
      });
      if (!barShown) problems.push(`[${current}] 勾选后批量操作栏没出现`);
      // sticky 只能在包含块内移动：列表一旦不在 #bulk-form 里，批量栏就只剩页面末尾那个位置，
      // 勾选完得滚到最底部才看得见（上一轮把列表移出 form 之后就是这样，回归只靠这条断言拦）
      const barBox = await page.evaluate(() => {
        const bar = document.getElementById('bulk-bar');
        if (!bar) return null;
        const r = bar.getBoundingClientRect();
        return { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: window.innerHeight };
      });
      if (!barBox || barBox.bottom > barBox.vh + 1 || barBox.top < 0) {
        problems.push(`[${current}] 批量操作栏不在视口内（sticky 失效：${JSON.stringify(barBox)}）`);
      }
      if (!(await page.evaluate(() => !!document.querySelector('#bulk-form button[value="delete"]')))) {
        problems.push(`[${current}] 批量栏里没有删除按钮`);
      } else {
        const afterDelete = page.waitForNavigation({ waitUntil: 'load', timeout: PAGE_TIMEOUT_MS });
        // 必须带 submitter：app.js 靠 e.submitter.value === 'delete' 才弹确认、才提交删除动作
        await page.evaluate(() => {
          const btn = document.querySelector('#bulk-form button[value="delete"]');
          btn.form.requestSubmit(btn);
        });
        await afterDelete;
        if ((await page.content()).includes(marker)) problems.push(`[${current}] 批量删除后这笔还在明细列表里`);
        // 删除类操作必须弹二次确认：没弹就是「点一下就删」，弹多了说明有别的守卫在乱拦
        if (dialogs.length !== 1 || !/删除/.test(dialogs[0])) {
          problems.push(`[${current}] 批量删除应该恰好弹一条删除确认，实际：${dialogs.join(' | ') || '无'}`);
        }
        dialogs.length = 0;
        current = '/transactions/trash（删除后）';
        const trashResp = await page.goto(`${BASE}/transactions/trash`, { waitUntil: 'load' });
        if (!trashResp || trashResp.status() !== 200) problems.push(`[${current}] 状态码 ${trashResp ? trashResp.status() : 0}`);
        else if (!(await page.content()).includes(marker)) problems.push(`[${current}] 被删的这笔没进回收站`);
      }
    }

    // 窄屏下用户菜单按钮里只剩头像可见：点头像必须展开菜单，否则手机上打不开设置与退出登录（全站唯一入口）。
    // 用 evaluate 触发点击：修复没生效时它会弹文件选择框，page.click 会挂在 filechooser 上
    current = '窄屏用户菜单';
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto(`${BASE}/`, { waitUntil: 'load' });
    const narrow = await page.evaluate(() => window.matchMedia('(max-width: 820px)').matches);
    if (!narrow) {
      problems.push('[窄屏] 视口改成 390 宽后 820px 断点仍不命中（冒烟环境的视口没生效）');
    } else {
      await page.evaluate(() => document.querySelector('#userMenuAvatar').click());
      if (!(await page.locator('#userMenuDrop').isVisible())) {
        problems.push('[窄屏] 点顶栏头像没有展开用户菜单 —— 手机上打不开设置与退出登录');
      } else if ((await page.locator('#userMenuDrop form[action="/logout"] button').count()) === 0) {
        problems.push('[窄屏] 用户菜单里没有退出登录按钮');
      }
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    // 触屏 context（hasTouch + isMobile）：@media (hover: none) 与 (pointer: coarse) 整块在原来的冒烟里从未命中 ——
    // 横屏手机 / 平板过了 820px 断点后退回桌面布局，删除按钮 26px、分页 32px、勾选框 16px，点偏 4px 就删一笔
    for (const [w, h, label] of [[390, 844, '竖屏'], [844, 390, '横屏']]) {
      current = `触屏 ${label}`;
      const tctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
      const tp = await tctx.newPage();
      tp.setDefaultTimeout(PAGE_TIMEOUT_MS);
      await tp.goto(`${BASE}/login`, { waitUntil: 'load' });
      await tp.fill('#f-username', ADMIN_USER);
      await tp.fill('#f-password', ADMIN_PASSWORD);
      await tp.click('form[action="/login"] button[type="submit"]');
      await tp.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: PAGE_TIMEOUT_MS });
      // 全新库 + 交互②已经把标记那笔删了：先在这个 context 里记一笔，断言才有行可量
      tp.on('dialog', (d) => d.accept());
      await tp.goto(`${BASE}/transactions/new`, { waitUntil: 'load' });
      await tp.fill('#f-amount', '1.00');
      await tp.evaluate(() => { const it = document.querySelector('.cat-section:not(.hidden) .cat-item'); if (it) it.click(); });
      const afterCreate = tp.waitForNavigation({ waitUntil: 'load', timeout: PAGE_TIMEOUT_MS });
      await tp.evaluate(() => document.getElementById('txn-form').requestSubmit());
      await afterCreate;
      await tp.goto(`${BASE}/transactions`, { waitUntil: 'load' });
      const r = await tp.evaluate(() => {
        const rect = (el) => { const b = el.getBoundingClientRect(); return { w: Math.round(b.width), h: Math.round(b.height) }; };
        const act = document.querySelector('.txn-act');
        const del = act && act.querySelector('.btn[data-del-txn]');
        const btn = act && act.querySelector('.btn');
        const pager = document.querySelector('.pager a');
        const cb = document.querySelector('input.bulk-item');
        const fab = document.getElementById('aiFab');
        return {
          delOpacity: del ? getComputedStyle(del).opacity : null,
          actBtn: btn ? rect(btn) : null,
          actGap: act ? getComputedStyle(act).columnGap : null,
          pager: pager ? rect(pager) : null,
          checkbox: cb ? rect(cb) : null,
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          aiFabDisplay: fab ? getComputedStyle(fab).display : null,
          mobileNavDisplay: getComputedStyle(document.querySelector('.mobile-nav')).display,
        };
      });
      if (!r.actBtn) {
        problems.push(`[${current}] 明细页没有流水行，这条断言没跑起来`);
      } else {
        if (r.delOpacity !== '1') problems.push(`[${current}] 触屏下删除按钮不可见（opacity=${r.delOpacity}）—— 只能靠悬停出现的按钮手指点不到`);
        if (r.actBtn.w < 44 || r.actBtn.h < 44) problems.push(`[${current}] 行内操作按钮只有 ${r.actBtn.w}×${r.actBtn.h}，触屏应 ≥ 44×44`);
        if (r.actGap !== '12px') problems.push(`[${current}] 行内操作按钮间距 ${r.actGap}，触屏应为 12px`);
      }
      if (r.checkbox && (r.checkbox.w < 24 || r.checkbox.h < 24)) problems.push(`[${current}] 勾选框只有 ${r.checkbox.w}×${r.checkbox.h}，触屏应 ≥ 24×24`);
      if (r.pager && (r.pager.w < 44 || r.pager.h < 44)) problems.push(`[${current}] 分页链接只有 ${r.pager.w}×${r.pager.h}，触屏应 ≥ 44×44`);
      if (r.overflow > 1) problems.push(`[${current}] 页面横向溢出 ${r.overflow}px`);
      if (w > 820) {
        // 横屏过了 820px 断点：底栏不显示、AI 入口在侧栏，浮钮必须收掉
        if (r.aiFabDisplay !== 'none') problems.push(`[${current}] 横屏触屏下 AI 浮钮仍然显示（${r.aiFabDisplay}）`);
        if (r.mobileNavDisplay !== 'none') problems.push(`[${current}] 横屏触屏下底部导航仍然显示（${r.mobileNavDisplay}）`);
      }
      await tctx.close();
    }

    // 非安全上下文（局域网 http 访问）走 execCommand 兜底：返回 false 表示没复制进去，
    // 不能提示「已复制 ✓」—— 用户以为复制好了，剪贴板其实是空的
    current = '复制失败提示';
    await page.goto(`${BASE}/members`, { waitUntil: 'load' });
    if ((await page.locator('[data-copy]').count()) === 0) {
      // 先建一条邀请记录：页面上没有 data-copy 按钮时这条断言就没东西可点
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'load' }).catch(() => {}),
        page.evaluate(() => {
          const f = document.querySelector('form[action="/members/invite"]');
          if (f) f.requestSubmit();
        }),
      ]);
    }
    const copyBtn = page.locator('[data-copy]').first();
    if ((await copyBtn.count()) === 0) {
      problems.push('[复制] 建了邀请之后 /members 仍然没有 data-copy 按钮，这条断言没跑起来');
    } else {
      await page.evaluate(() => {
        // 强制走 execCommand 兜底分支，并让它返回 false
        Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
        document.execCommand = () => false;
        window.__prompted = 0;
        window.prompt = () => { window.__prompted += 1; return ''; };
      });
      await copyBtn.click();
      const prompted = await page.evaluate(() => window.__prompted);
      const label = ((await copyBtn.textContent()) || '').trim();
      if (!prompted) problems.push('[复制] execCommand 返回 false 时没有提示手动复制');
      else if (/已复制/.test(label)) problems.push(`[复制] execCommand 返回 false 却把按钮改成了「${label}」`);
    }

    // 导入预览竞态：解析大文件要几秒，期间再选一个文件，两个响应谁后到谁覆盖 token 与预览。
    // 这里让第一个请求慢返回：没有序号校验的话，后到的甲会盖掉乙 —— 用户核对的是乙的明细，
    // 提交入账的却是甲。预览不写库，这段不会给测试账本留数据。
    current = '导入预览竞态';
    await page.goto(`${BASE}/import`, { waitUntil: 'load' });
    let previewHits = 0;
    const slowFirst = async (route) => {
      previewHits += 1;
      if (previewHits === 1) await new Promise((r) => setTimeout(r, 1200));
      await route.continue();
    };
    await page.route('**/api/import/preview', slowFirst);
    const csvOf = (merchant, day) => `日期,收/支,金额,交易对方,收/付款方式,状态\n${day},支出,1.00,${merchant},支付宝,支付成功\n`;
    await page.setInputFiles('#import-file', { name: 'a.csv', mimeType: 'text/csv', buffer: Buffer.from(csvOf('竞态甲', '2026-05-01'), 'utf8') });
    await page.setInputFiles('#import-file', { name: 'b.csv', mimeType: 'text/csv', buffer: Buffer.from(csvOf('竞态乙', '2026-05-02'), 'utf8') });
    await page.waitForTimeout(3000);
    const previewHtml = await page.content();
    await page.unroute('**/api/import/preview', slowFirst);
    if (previewHits < 2) problems.push(`[导入预览] 只发出 ${previewHits} 个预览请求，这条断言没跑起来`);
    else if (!previewHtml.includes('竞态乙')) problems.push('[导入预览] 快速选两个文件后，预览显示的不是最后一次选的文件（响应乱序覆盖）');
    else if (previewHtml.includes('竞态甲')) problems.push('[导入预览] 预览里同时出现了两个文件的内容');

    // 无障碍与误操作防护：图表要有可访问名称（否则读屏只念「图片」）、报表要有窄屏版图表、
    // 吊销令牌要有二次确认（库里只存摘要，误点一次就永久作废）
    current = '无障碍与误操作防护';
    await page.goto(`${BASE}/reports`, { waitUntil: 'load' });
    const svgs = await page.locator('svg[role="img"]').count();
    const labelled = await page.locator('svg[role="img"][aria-label]').count();
    if (svgs === 0) problems.push('[无障碍] 报表页没有 role="img" 的图表，这条断言没跑起来');
    else if (labelled !== svgs) problems.push(`[无障碍] ${svgs} 个图表里有 ${svgs - labelled} 个没有 aria-label`);
    if ((await page.locator('.chart-narrow').count()) === 0) problems.push('[报表] 窄屏版图表容器不见了');

    await page.goto(`${BASE}/settings`, { waitUntil: 'load' });
    const revokeForms = await page.locator('form[action*="/revoke"]').count();
    if (revokeForms > 0) {
      const confirmed = await page.locator('form[action*="/revoke"][data-confirm]').count();
      if (confirmed !== revokeForms) problems.push(`[误操作] ${revokeForms} 个吊销表单里有 ${revokeForms - confirmed} 个没有二次确认`);
    }

    // 记一笔页的父分类快选必须按内容定宽：被 `.type-tabs button` 的 flex:1 挤进 62px 时，
    // 四字分类名（医疗健康 / 美容护理…）的文字会溢出并压到相邻 chip 上 —— 只有量尺寸才抓得到
    current = '父分类快选不溢出';
    for (const w of [1280, 390]) {
      await page.setViewportSize({ width: w, height: 800 });
      await page.goto(`${BASE}/transactions/new`, { waitUntil: 'load' });
      const chips = await page.evaluate(() => [...document.querySelectorAll('.cat-section:not(.hidden) .cat-parent')]
        .map((el) => ({ text: el.textContent.trim(), over: el.scrollWidth - el.clientWidth })));
      if (chips.length === 0) {
        problems.push(`[分类快选] ${w}px 下没找到父分类 chip，这条断言没跑起来`);
      } else {
        const bad = chips.filter((c) => c.over > 1);
        if (bad.length) {
          problems.push(`[分类快选] ${w}px 下 ${bad.length} 个父分类 chip 文字溢出（${bad.slice(0, 3).map((c) => c.text).join('、')}）`);
        }
      }
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    // 只差 hash 的跳转不会重载页面（浏览器前进后退、别处点 /settings#ai）：
    // 不监听 hashchange 的话地址栏变了而面板还停在上一个标签
    current = '设置页 hash 切换';
    await page.goto(`${BASE}/settings#account`, { waitUntil: 'load' });
    await page.evaluate(() => { location.hash = '#ai'; });
    await page.waitForTimeout(300);
    if (!(await page.locator('[data-tab="ai"]').isVisible())) {
      problems.push('[设置页] 只改 hash 后面板没有跟着切换');
    }
    if (await page.locator('[data-tab="account"]').isVisible()) {
      problems.push('[设置页] 切到 #ai 后账号面板仍然可见');
    }

    // 软键盘高度要写进 --kb（AI 面板靠它抬底边）；没弹键盘时应该是 0px。
    // 只写在 #aiPanel 上（不写 :root：继承型自定义属性一变就是整棵文档重算样式）
    current = '软键盘偏移变量';
    await page.goto(`${BASE}/`, { waitUntil: 'load' });
    const kb = await page.evaluate(() => {
      const p = document.getElementById('aiPanel');
      return p ? getComputedStyle(p).getPropertyValue('--kb').trim() : 'no-panel';
    });
    if (kb !== '0px') problems.push(`[软键盘] #aiPanel 的 --kb 应为 0px（没弹键盘时），实际「${kb || '未写入'}」`);

    // 无障碍：toast 的 live region 必须常驻（读屏只在已注册的 live region 内容变化时播报）
    current = '无障碍';
    await page.goto(`${BASE}/`, { waitUntil: 'load' });
    const toastBox = await page.evaluate(() => {
      const b = document.getElementById('toast-box');
      return b ? { role: b.getAttribute('role'), live: b.getAttribute('aria-live') } : null;
    });
    if (!toastBox) problems.push('[无障碍] 页面加载后没有常驻的 #toast-box（live region 要先存在才播报）');
    else if (toastBox.role !== 'status' || toastBox.live !== 'polite') {
      problems.push(`[无障碍] #toast-box 的 live region 属性不对：role=${toastBox.role} aria-live=${toastBox.live}`);
    }

    // 跳到主内容：默认藏在视口外，聚焦后可见，点了之后焦点真的落到 main 上
    const skip = await page.evaluate(() => {
      const a = document.querySelector('.skip-link');
      if (!a) return null;
      return { bottom: a.getBoundingClientRect().bottom, href: a.getAttribute('href') };
    });
    if (!skip) problems.push('[无障碍] 没有「跳到主内容」链接');
    else {
      if (skip.bottom > 0) problems.push(`[无障碍] 跳到主内容链接默认就可见（底边 ${skip.bottom}px），应藏在视口外`);
      await page.focus('.skip-link');
      await page.waitForTimeout(250); // 等 top 的 .15s 过渡走完
      const top = await page.evaluate(() => document.querySelector('.skip-link').getBoundingClientRect().top);
      if (top < 0) problems.push(`[无障碍] 聚焦后跳到主内容链接仍不可见（top=${top}px）`);
      await page.click('.skip-link');
      const landed = await page.evaluate(() => (document.activeElement && document.activeElement.id) || '');
      if (landed !== 'content') problems.push(`[无障碍] 点跳到主内容后焦点落在「${landed}」，应落在正文容器 #content（跳到 main 的话第一下 Tab 是顶栏的搜索按钮）`);
    }

    // AI 面板：dialog 语义 + 焦点管理 + 背景锁定
    if (await page.locator('#aiFab').count() === 0) {
      problems.push('[无障碍] 首页没有渲染 AI 面板（#aiFab 缺失），dialog 语义与焦点管理未验证');
    } else {
      await page.click('#aiFab');
      await page.waitForTimeout(250);
      const opened = await page.evaluate(() => {
        const p = document.getElementById('aiPanel');
        return {
          hidden: p.classList.contains('hidden'),
          role: p.getAttribute('role'),
          modal: p.getAttribute('aria-modal'),
          focusIsPanel: document.activeElement === p,
          mainInert: document.querySelector('main.main').inert === true,
          log: document.getElementById('aiMsgs').getAttribute('role'),
        };
      });
      if (opened.hidden) problems.push('[无障碍] 点了 AI 入口但面板仍是隐藏的');
      if (opened.role !== 'dialog' || opened.modal !== 'true') {
        problems.push(`[无障碍] AI 面板缺 dialog 语义：role=${opened.role} aria-modal=${opened.modal}`);
      }
      if (!opened.focusIsPanel) problems.push('[无障碍] 打开面板后焦点没落在面板容器上');
      if (!opened.mainInert) problems.push('[无障碍] 面板打开时正文没锁成不可聚焦（Tab 会漏进被遮住的页面）');
      if (opened.log !== 'log') problems.push(`[无障碍] AI 对话区 role 应为 log，实际 ${opened.log}`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(250);
      const closed = await page.evaluate(() => {
        const p = document.getElementById('aiPanel');
        return {
          hidden: p.classList.contains('hidden'),
          focusIsFab: document.activeElement === document.getElementById('aiFab'),
          mainInert: document.querySelector('main.main').inert === true,
        };
      });
      if (!closed.hidden) problems.push('[无障碍] 按 Esc 后面板没收起');
      if (!closed.focusIsFab) problems.push('[无障碍] 收起面板后焦点没还给入口按钮');
      if (closed.mainInert) problems.push('[无障碍] 面板收起后正文仍被锁成不可聚焦');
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

  console.log(`\n===== 前端冒烟：${PAGES.length} 个页面 + 提交一笔 / 批量删除两段交互 =====`);
  if (!problems.length) {
    console.log('PASS 全部页面 200，提交与批量删除交互通过，无 JS 异常 / console.error / 失败请求');
    process.exit(0);
  }
  console.log(`FAIL ${problems.length} 个问题：`);
  for (const p of problems) console.log('  · ' + p);
  const log = readServerLog();
  if (log) console.log(`\n----- 服务端日志尾部 -----\n${log}`);
  process.exit(1);
})();
