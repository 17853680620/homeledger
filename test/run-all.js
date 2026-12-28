/**
 * 全量回归跑批：依次为每个 verify 套件起独立实例（干净数据目录），跑完即停。
 * 用法：node test/run-all.js
 * 约定：套件一律打 http://127.0.0.1:8099；本脚本负责实例生命周期，互不串数据。
 */
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.join(__dirname, '..');
const PORT = 8099;
const HEALTH_TIMEOUT_MS = 30000;
// 单套件超时：挂死的套件不能把整批拖住，超时按红算
const SUITE_TIMEOUT_MS = 180000;
// 服务端输出落盘（stdio: 'ignore' 的话，套件红了你根本不知道服务为什么起不来）
const SERVER_LOG = path.join(os.tmpdir(), `hl-runall-server-${process.pid}.log`);
const SERVER_LOG_TAIL_LINES = 40;
/**
 * 宿主环境变量会漏进测试实例，这里显式覆盖成中性值（服务与套件进程都覆盖：verify-config 自己还会再起子实例）：
 *   · COOKIE_SECURE=true → 走 HTTP 时会话不落 Cookie，全部套件登录失败
 *   · TRUST_PROXY        → verify-security / verify-config 的「伪造 X-Forwarded-For 不能绕过限流」假红
 *   · HOMELEDGER_GITHUB_REPO → verify-about 断言的仓库地址假红
 *   · SESSION_SECRET     → 等于让测试实例用上宿主的会话密钥（还可能触发「少于 32 位」告警）
 *   · TZ                 → 生产固定 TZ=Asia/Shanghai（Dockerfile ENV TZ、deploy/docker-compose.yaml environment），
 *                          而 CI 容器默认 UTC、开发机是 CST。不钉死时区的话，跨日 / 跨月 / 账单日 / 周期账单边界的断言
 *                          在 CI 与生产会差 8 小时（历史上出现过「本机绿、CI 红」的时序假红）。服务实例与套件进程都钉成同一个时区。
 */
const NEUTRAL_ENV = {
  COOKIE_SECURE: 'false',
  TRUST_PROXY: 'false',
  HOMELEDGER_GITHUB_REPO: '',
  SESSION_SECRET: '',
  TZ: 'Asia/Shanghai',
  // 宿主环境里的管理员口令 / 注册开关会漏进**套件进程**（服务实例那边显式覆盖了，套件进程没有）：
  // verify-config 自己起的子实例用 `{...process.env, ...env}`，宿主一旦设了 ADMIN_USER / ADMIN_PASSWORD，
  // 初始化窗口直接关闭，那 8 条初始化断言全部假红。套件统一用 HL_TEST_ADMIN_*。
  ADMIN_USER: '',
  ADMIN_PASSWORD: '',
  ALLOW_REGISTER: '',
  REGISTER_INVITE_CODE: '',
};
// 管理员口令不写死在源码里：每次跑批随机生成，通过 HL_TEST_ADMIN_PASSWORD 传给服务实例与套件进程
// （也可用环境变量自行指定，方便单独复跑某个套件）
const ADMIN_USER = 'admin';
const ADMIN_PASSWORD = process.env.HL_TEST_ADMIN_PASSWORD || crypto.randomBytes(18).toString('base64url');
const SUITES = [
  'verify-core.js',
  'verify-enum-guard.js',
  'verify-security.js',
  'verify-about.js',
  'verify-settings-admin.js',
  'verify-import.js',
  'verify-mcp.js',
  'verify-ai-chat.js',
  'verify-ai-error.js',
  'verify-ai-breaker.js',
  'verify-asr.js',
  'verify-asr-stream.js',
  'verify-ai-image.js',
  'verify-ai-attachments.js',
  'verify-model-list.js',
  'verify-subscriptions.js',
  'verify-notify.js',
  'verify-notify-period.js',
  'verify-ratelimit.js',
  'verify-outbound-http.js',
  'verify-config.js',
  'verify-log.js',
  'verify-guards.js',
];

function healthz(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    (function probe() {
      const req = http.get(`http://127.0.0.1:${PORT}/healthz`, (res) => {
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

/** 在子进程里跑一个套件，收集它的全部输出；超过 timeoutMs 还没退出就杀掉并标记超时 */
function runSuite(cmd, args, opts, timeoutMs) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let timedOut = false;
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => { timedOut = true; p.kill(); }, timeoutMs);
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out, timedOut }); });
  });
}

/** 读回服务端日志尾部；读不到（没起过服务 / 文件已被清掉）就当空 */
function readServerLog() {
  try {
    return fs.readFileSync(SERVER_LOG, 'utf8').trim().split('\n').slice(-SERVER_LOG_TAIL_LINES).join('\n');
  } catch {
    return '';
  }
}

/** 等端口真正空出来：上一个实例被 kill 后可能还占着端口，下一个实例起不来就会 healthz 超时假红 */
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

/** 删目录带重试：进程刚退出时 WAL/SHM 文件可能还被句柄占着 */
function rmDirWithRetry(dir, attempts = 5) {
  for (let i = 0; i < attempts; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    } catch (e) {
      if (i === attempts - 1) return false;
    }
  }
  return false;
}

/* ------------------------------ 收尾现场 ------------------------------ */
// 信号退出时要收拾的现场：当前服务子进程、当前数据目录、当前日志句柄（正常跑完时这三项都已归零）
let curServer = null;
let curDataDir = null;
let curLogFd = null;

/**
 * 收尾：杀掉服务子进程、删数据目录、删临时日志（正常结束与信号退出共用）。
 * Ctrl+C / CI 中止时不做这一段，就会留下孤儿 server 占着 8099 加一个 data-verify-runall 目录：
 * 下一次跑批新实例 EADDRINUSE 起不来，而 healthz 会打到旧实例返回 200，套件拿新口令去登旧实例 → 大面积 401 假红。
 */
function cleanup() {
  if (curServer) { try { curServer.kill(); } catch { /* 已退出 */ } }
  // Windows 上日志文件被句柄占着时删不掉：先关 fd 再删
  if (curLogFd !== null) { try { fs.closeSync(curLogFd); } catch { /* 已关闭 */ } curLogFd = null; }
  if (curDataDir) rmDirWithRetry(curDataDir);
  try { fs.rmSync(SERVER_LOG, { force: true }); } catch { /* 已经删掉了 */ }
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    console.error(`\n[run-all] 收到 ${sig}：杀掉服务实例、删除数据目录与临时日志后退出（不留孤儿进程占着 ${PORT}）`);
    // 先等服务真的退出再删目录：Windows 上句柄没放就删不掉（rmDirWithRetry 的重试之间没有间隔，等于白试）
    if (curServer) {
      const exited = new Promise((r) => curServer.once('exit', () => r(true)));
      try { curServer.kill(); } catch { /* 已退出 */ }
      await Promise.race([exited, new Promise((r) => setTimeout(() => r(false), 2000))]);
    }
    cleanup();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  });
}

(async () => {
  const results = [];
  for (const suite of SUITES) {
    const dataDir = path.join(ROOT, 'data-verify-runall');
    // 端口没空出来 = 上一个实例还活着（Ctrl+C / 超时强杀留下的孤儿）。这时不能起服务：
    // 新 server.js 会立刻 EADDRINUSE 崩掉，healthz 却打到旧实例返回 200，套件拿新口令去登旧实例 → 全部套件大面积 401 假红。
    // 所以这里直接判红、不跑（也不去删目录：那份目录可能正被孤儿实例用着）。
    if (!(await waitPortFree(PORT, 10000))) {
      console.error(`[run-all] 端口 ${PORT} 仍被占用：上一个服务实例没退干净（Ctrl+C / 超时强杀留下的孤儿进程）。`
        + ` ${suite} 不运行，直接判红；请先清掉占用 ${PORT} 的进程再重跑。`);
      results.push({
        suite, ok: false, pass: null, fail: null,
        tail: `PORT_BUSY 端口 ${PORT} 被占用，套件未运行`, out: '', serverLog: readServerLog(),
      });
      continue;
    }
    rmDirWithRetry(dataDir);
    // 每个套件一份干净的服务端日志（失败时才读回尾部）
    const logFd = fs.openSync(SERVER_LOG, 'w');
    curDataDir = dataDir;
    curLogFd = logFd;
    const server = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: {
        ...process.env, ...NEUTRAL_ENV, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, NODE_ENV: 'test',
        ADMIN_USER, ADMIN_PASSWORD, ALLOW_REGISTER: 'true',
      },
      stdio: ['ignore', logFd, logFd],
    });
    curServer = server;
    let res;
    try {
      await healthz(HEALTH_TIMEOUT_MS);
      // DATA_DIR 必须同步传给套件进程：部分套件（如 ai-attachments）要读服务端的上传目录核对落盘文件
      const { code, out, timedOut } = await runSuite(process.execPath, [path.join('test', suite)], {
        cwd: ROOT,
        env: { ...process.env, ...NEUTRAL_ENV, DATA_DIR: dataDir, HL_TEST_ADMIN_PASSWORD: ADMIN_PASSWORD, HL_TEST_ADMIN_USER: ADMIN_USER },
      }, SUITE_TIMEOUT_MS);
      const m = out.match(/(\d+)\s*通过\s*\/\s*(\d+)\s*失败/);
      // 进程被系统强杀（无退出码）不算通过：断言全过但崩溃退出也要标红；超时同样标红。
      // 断言数为 0 / 解析不到也不算通过：套件将来若多一条「条件不满足就 return」的早退路径，
      // 会变成「0 通过 / - 失败」却仍判绿（本轮实测 verify-config 就出现过计数为空的情况）
      res = {
        suite,
        // 失败数也要为 0：今天所有套件的退出码都是「fail ? 1 : 0」，但那是不成文约定 ——
        // 将来某个套件加了 process.exitCode = 0 或在 summary() 之后 return，汇总会显示「GREEN 12 通过 / 3 失败」。
        ok: code === 0 && !timedOut && !!m && Number(m[1]) > 0 && Number(m[2]) === 0,
        pass: m ? Number(m[1]) : null,
        fail: m ? Number(m[2]) : null,
        tail: (timedOut ? `TIMEOUT ${SUITE_TIMEOUT_MS}ms  ` : '') + out.trim().split('\n').slice(-3).join(' | '),
        out,
      };
    } catch (e) {
      res = { suite, ok: false, pass: null, fail: null, tail: 'SERVER_FAIL ' + e.message, out: '' };
    } finally {
      // 等进程真正退出再删目录：只 sleep 500ms 的话，Windows 上句柄还没放
      const exited = new Promise((r) => server.once('exit', () => r(true)));
      server.kill();
      await Promise.race([exited, new Promise((r) => setTimeout(() => r(false), 5000))]);
      curServer = null;
      // 端口没空出来 = 服务没被杀干净（或另有孤儿）：必须出声，否则下一个套件会莫名其妙 PORT_BUSY / 401 假红。
      // 不把已经跑完的这个套件改判红——它自己的断言结果是真的，环境问题由下一个套件的 PORT_BUSY 条目承担。
      if (!(await waitPortFree(PORT, 10000))) {
        console.error(`[run-all] 端口 ${PORT} 在杀掉服务实例后仍被占用：服务可能没退干净（或另有孤儿进程），下一个套件不会运行。`);
      }
      rmDirWithRetry(dataDir);
      curDataDir = null;
      try { fs.closeSync(logFd); } catch { /* 已关闭 */ }
      curLogFd = null;
    }
    res.serverLog = readServerLog();
    results.push(res);
  }

  console.log('\n===== 全量回归汇总 =====');
  let totalPass = 0, totalFail = 0, bad = 0;
  for (const r of results) {
    const mark = r.ok ? 'GREEN' : 'RED  ';
    console.log(`${mark}  ${r.suite.padEnd(28)} ${r.pass ?? '-'} 通过 / ${r.fail ?? '-'} 失败${r.ok ? '' : '  << ' + r.tail}`);
    totalPass += r.pass || 0;
    totalFail += r.fail || 0;
    if (!r.ok) bad++;
  }
  console.log(`\n套件：${results.length - bad}/${results.length} 绿；断言合计：${totalPass} 通过 / ${totalFail} 失败`);

  // 红了的套件把完整输出与服务端日志尾部都打出来：汇总里只留最后 3 行，往往看不到第一条真失败
  for (const r of results.filter((x) => !x.ok)) {
    console.log(`\n===== ${r.suite} 完整输出 =====`);
    console.log(r.out || '(套件无输出)');
    if (r.serverLog) console.log(`----- ${r.suite} 服务端日志尾部（最近 ${SERVER_LOG_TAIL_LINES} 行）-----\n${r.serverLog}`);
  }
  // 临时日志用完即删（红了的套件上面已经把尾部打出来了；信号退出走 cleanup()）
  try { fs.rmSync(SERVER_LOG, { force: true }); } catch { /* 已经删掉了 */ }
  process.exit(bad ? 1 : 0);
})();
