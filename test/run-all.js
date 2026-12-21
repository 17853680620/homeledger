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
 *   · COOKIE_SECURE=true → 走 HTTP 时会话不落 Cookie，16 个套件全部登录失败
 *   · TRUST_PROXY        → verify-security / verify-config 的「伪造 X-Forwarded-For 不能绕过限流」假红
 *   · HOMELEDGER_GITHUB_REPO → verify-about 断言的仓库地址假红
 *   · SESSION_SECRET     → 等于让测试实例用上宿主的会话密钥（还可能触发「少于 32 位」告警）
 */
const NEUTRAL_ENV = {
  COOKIE_SECURE: 'false',
  TRUST_PROXY: 'false',
  HOMELEDGER_GITHUB_REPO: '',
  SESSION_SECRET: '',
};
// 管理员口令不写死在源码里：每次跑批随机生成，通过 HL_TEST_ADMIN_PASSWORD 传给服务实例与套件进程
// （也可用环境变量自行指定，方便单独复跑某个套件）
const ADMIN_USER = 'admin';
const ADMIN_PASSWORD = process.env.HL_TEST_ADMIN_PASSWORD || crypto.randomBytes(18).toString('base64url');
const SUITES = [
  'verify-core.js',
  'verify-security.js',
  'verify-about.js',
  'verify-settings-admin.js',
  'verify-import.js',
  'verify-mcp.js',
  'verify-ai-chat.js',
  'verify-asr.js',
  'verify-asr-stream.js',
  'verify-ai-image.js',
  'verify-ai-attachments.js',
  'verify-model-list.js',
  'verify-subscriptions.js',
  'verify-notify.js',
  'verify-ratelimit.js',
  'verify-config.js',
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

(async () => {
  const results = [];
  for (const suite of SUITES) {
    const dataDir = path.join(ROOT, 'data-verify-runall');
    await waitPortFree(PORT, 10000);
    rmDirWithRetry(dataDir);
    // 每个套件一份干净的服务端日志（失败时才读回尾部）
    const logFd = fs.openSync(SERVER_LOG, 'w');
    const server = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: {
        ...process.env, ...NEUTRAL_ENV, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, NODE_ENV: 'test',
        ADMIN_USER, ADMIN_PASSWORD, ALLOW_REGISTER: 'true',
      },
      stdio: ['ignore', logFd, logFd],
    });
    let res = { suite, ok: false, pass: null, fail: null, tail: '未执行', out: '' };
    try {
      await healthz(HEALTH_TIMEOUT_MS);
      // DATA_DIR 必须同步传给套件进程：部分套件（如 ai-attachments）要读服务端的上传目录核对落盘文件
      const { code, out, timedOut } = await runSuite(process.execPath, [path.join('test', suite)], {
        cwd: ROOT,
        env: { ...process.env, ...NEUTRAL_ENV, DATA_DIR: dataDir, HL_TEST_ADMIN_PASSWORD: ADMIN_PASSWORD, HL_TEST_ADMIN_USER: ADMIN_USER },
      }, SUITE_TIMEOUT_MS);
      const m = out.match(/(\d+)\s*通过\s*\/\s*(\d+)\s*失败/);
      // 进程被系统强杀（无退出码）不算通过：断言全过但崩溃退出也要标红；超时同样标红
      res = {
        suite,
        ok: code === 0 && !timedOut,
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
      await waitPortFree(PORT, 10000);
      rmDirWithRetry(dataDir);
      try { fs.closeSync(logFd); } catch { /* 已关闭 */ }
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
  process.exit(bad ? 1 : 0);
})();
