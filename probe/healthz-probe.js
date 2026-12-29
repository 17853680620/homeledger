'use strict';
/**
 * 外部健康探针（独立容器，随应用一起部署；compose 里的服务名 hl-healthz-probe）。
 *
 * 为什么不是应用里的定时任务：应用容器挂了、或者反代 / 隧道断了，只有外部探针看得见；
 * 而 /healthz 的 checks 里带着数据目录剩余空间、外键迁移状态与时区 —— 磁盘写满、外键迁移中止、
 * 时区落到 UTC 都是「服务还活着但已经在错」，应用自己不会喊。
 *
 * 环境变量（都可省）：
 *   PROBE_URL           要打的地址（默认 http://homeledger:5111/healthz，即同一 compose 里的应用容器）
 *   PROBE_PUBLIC_URL    公网入口：应用本身正常但公网不通时也要报（默认不查）
 *   PROBE_INTERVAL_SEC  巡检间隔（默认 300，最小 30）
 *   PROBE_DISK_LOW      数据目录剩余空间低于这个百分比就报（默认 10）
 *   PROBE_REMIND_SEC    异常持续时最多每这么久重提一次（默认 21600 = 6 小时）
 *   ALERT_WEBHOOK_URL   wxpush 地址（没有就只记日志、不发）
 *   ALERT_WX_BASE_URL   点开消息后详情页的域名（默认 https://wxpush.zhanghaiqiang.top）
 *   PROBE_STATE_FILE    状态文件（默认 /tmp/hl-healthz-state.json；容器重建后回到「正常」状态）
 *   PROBE_TEST_SEND=1   只发一条通道自测消息就退出（验证推送通道用）
 */
const fs = require('node:fs');

const TARGET = process.env.PROBE_URL || 'http://homeledger:5111/healthz';
const PUBLIC_TARGET = process.env.PROBE_PUBLIC_URL || '';
const INTERVAL_MS = Math.max(30, Number(process.env.PROBE_INTERVAL_SEC) || 300) * 1000;
const DISK_LOW = Number(process.env.PROBE_DISK_LOW ?? 10);
const REMIND_MS = Math.max(600, Number(process.env.PROBE_REMIND_SEC) || 21600) * 1000;
const WEBHOOK = String(process.env.ALERT_WEBHOOK_URL || '').trim();
const WX_BASE = process.env.ALERT_WX_BASE_URL || 'https://wxpush.zhanghaiqiang.top';
const STATE_FILE = process.env.PROBE_STATE_FILE || '/tmp/hl-healthz-state.json';
const TIMEOUT_MS = 15000;

const log = (...parts) => console.log(new Date().toISOString(), ...parts);

function fmtTime(t) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return { status: s.status === 'bad' ? 'bad' : 'ok', lastAlertAt: Number(s.lastAlertAt) || 0, problem: String(s.problem || ''), date: String(s.date || '') };
  } catch {
    return { status: 'ok', lastAlertAt: 0, problem: '', date: '' };
  }
}

function writeState(s) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(s)); } catch (e) { log('写状态文件失败：', e && e.message); }
}

async function get(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { code: res.status, text: await res.text() };
  } catch (e) {
    return { code: 0, text: '', err: e && e.message };
  }
}

/** @returns {string} 问题描述；空串 = 正常 */
function judge(code, text) {
  if (code !== 200) return `HTTP ${code || '无应答'}：/healthz 不通`;
  let j;
  try { j = JSON.parse(text); } catch { return '响应不是 JSON'; }
  if (!j || j.ok !== true) return 'ok 不为 true';
  const c = j.checks || {};
  const free = c.disk && c.disk.freePct;
  if (typeof free === 'number' && free < DISK_LOW) return `数据目录剩余空间 ${free}%（低于 ${DISK_LOW}%）`;
  if (c.fk && c.fk.failed) return '外键迁移中止（fk.failed=true）';
  const tz = c.tz || '';
  if (tz === '' || tz === 'UTC' || tz === 'Etc/Unknown') return `时区是「${tz || '空'}」：记账的「今天」按 UTC 算，跨日会错位`;
  return '';
}

async function send(title, content) {
  if (!WEBHOOK) { log('没有 ALERT_WEBHOOK_URL，发不出告警：' + title); return false; }
  try {
    const res = await fetch(WEBHOOK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, content, base_url: WX_BASE }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) { log(`告警发送失败（HTTP ${res.status}）：${title}`); return false; }
    log('告警已发：' + title);
    return true;
  } catch (e) {
    log(`告警发送失败（${e && e.message}）：${title}`);
    return false;
  }
}

// 同一个问题连续两次才报：部署重启、NAS 网络抖动都会让单次探针失败，报出去就是噪音
let lastProblem = '';
let consecutive = 0;

async function tick() {
  const main = await get(TARGET);
  let problem = judge(main.code, main.text);
  let publicNote = '';
  if (!problem && PUBLIC_TARGET) {
    const pub = await get(PUBLIC_TARGET);
    const pubProblem = judge(pub.code, pub.text);
    if (pubProblem) { problem = `公网入口不通（应用本身正常）：${pubProblem}`; publicNote = `**公网** · \`${PUBLIC_TARGET}\` → ${pub.code || '无应答'}`; }
  }

  const now = Date.now();
  const today = fmtTime(now).slice(0, 5);
  const state = readState();

  if (!problem) {
    lastProblem = '';
    consecutive = 0;
    if (state.status === 'bad') {
      const sent = await send('🟢 家账簿 · 健康检查已恢复', `**/healthz 恢复正常**\n\n---\n\n**上次的问题** · ${state.problem}\n\n**时间** · ${fmtTime(now)}\n**地址** · \`${TARGET}\``);
      if (!sent) {
        // 恢复通知发不出去（wxpush 挂 / 出网抖动）时不能把状态翻回 ok：翻了就再也不会重发，
        // 用户那边永远停在「还以为挂着」。保持异常状态，下一轮再试。
        log('恢复通知没发出去：保留异常状态，下一轮重试');
        writeState({ ...state, date: today });
        return;
      }
      log(`已恢复（上次的问题：${state.problem}）`);
    } else if (state.date !== today) {
      log(`今日首次巡检：正常（HTTP ${main.code}）`);
    }
    writeState({ status: 'ok', lastAlertAt: 0, problem: '', date: today });
    return;
  }

  consecutive = problem === lastProblem ? consecutive + 1 : 1;
  lastProblem = problem;
  if (consecutive < 2) { log(`疑似异常（等下一次确认）：${problem}`); return; }

  const needSend = state.status !== 'bad' || state.problem !== problem || now - state.lastAlertAt >= REMIND_MS;
  if (!needSend) {
    log(`仍异常（不重发）：${problem}`);
    writeState({ ...state, date: today });
    return;
  }

  const sent = await send('🔴 家账簿 · 健康检查异常', `**/healthz 异常**\n\n---\n\n**问题** · ${problem}\n\n**本机** · \`${TARGET}\` → ${main.code || '无应答'}\n${publicNote ? publicNote + '\n' : ''}\n**时间** · ${fmtTime(now)}`);
  if (sent) {
    log(`异常：${problem}`);
    writeState({ status: 'bad', lastAlertAt: now, problem, date: today });
  } else {
    // 发送失败不能当「已告警」：原来无条件写 status=bad + lastAlertAt，下一轮 needSend 要等
    // REMIND_MS（默认 6 小时）才成立 —— 正好是最需要告警的时候静默 6 小时，而容器日志里只有一行「发送失败」。
    // 保持原状态，下一轮（默认 5 分钟后）自然重试。
    log(`告警没发出去，下一轮（${INTERVAL_MS / 1000}s 后）重试：${problem}`);
    writeState({ ...state, date: today });
  }
}

let timer = null;
async function loop() {
  try { await tick(); } catch (e) { log('巡检出错：', e && e.message); }
  timer = setTimeout(loop, INTERVAL_MS);
}

function stop(sig) {
  log(`收到 ${sig}，退出`);
  if (timer) clearTimeout(timer);
  process.exit(0);
}
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
// 探针自己崩了会让部署脚本的健康检查判红（进而回滚一次正常发布）：兜住、记日志、继续巡检
process.on('uncaughtException', (e) => log('未捕获异常：', e && e.stack ? e.stack : e));
process.on('unhandledRejection', (e) => log('未处理的 Promise 拒绝：', e && e.stack ? e.stack : e));

log(`探针启动：${TARGET}${PUBLIC_TARGET ? ' + ' + PUBLIC_TARGET : ''}，间隔 ${INTERVAL_MS / 1000}s，`
  + `磁盘阈值 ${DISK_LOW}%，重提间隔 ${REMIND_MS / 1000}s，告警${WEBHOOK ? '已配置' : '未配置（只记日志）'}`);

if (process.env.PROBE_TEST_SEND === '1') {
  send('🔵 家账簿 · 探针通道自测', `**告警通道自测**\n\n---\n\n**时间** · ${fmtTime(Date.now())}\n**探针** · \`${TARGET}\``)
    .then((ok) => process.exit(ok ? 0 : 1));
} else {
  loop();
}
