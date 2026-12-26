'use strict';
/**
 * 回归（HTTP 端到端）：通知推送（账单小结 → 邮箱 / 飞书群机器人 / 通用 Webhook）
 *
 * 需先在 8099 起隔离实例（run-all.js 会自动做，并打开自助注册以便造第二个用户）：
 *   PORT=8099 HOST=127.0.0.1 DATA_DIR=<repo>/data-verify ADMIN_USER=admin ADMIN_PASSWORD=*** ALLOW_REGISTER=true node server.js
 *
 * 覆盖：
 *   · 权限：未登录跳登录、非管理员 403
 *   · 配置：保存 / 校验（端口、时间、收件人、地址格式）；密钥不回填、留空保持不变、勾选才清除；非法值不写半份
 *   · 纯函数：上一期区间与期号（周 / 月 / 季 / 年）、到点判断、飞书加签
 *   · 渠道端到端：Webhook 与飞书打到本地回环 HTTP 服务（验请求体与签名），邮箱打到本地假 SMTP（验 AUTH / 收件人 / 正文）
 *   · 小结：预览页含金额与分类；发送后回环服务收到正文、digest_runs 留痕、站内通知 +1；重发 attempts 递增；
 *     渠道全关时只落站内（inapp）；没配模型时如实标注「AI 小结未生成」
 *   · 审计：改设置 / 发测试 / 手动发送都写审计
 *   · 账户账单日 / 还款日提醒（进程内独立库 + 固定日期注入）：到期前 N 天发、同一期不重复、
 *     已停用与没填的账户不发、跨月去重键按还款日所在的年-月
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  BASE, requireAdminPassword, check, summary, makeClient, openDb, one, many,
} = require('./lib/harness');
const period = require('../src/lib/notify/period');
const feishu = require('../src/lib/notify/channels/feishu');

const TITLE = '通知推送（账单小结）';
const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = requireAdminPassword();

/** 本地回环 HTTP 服务：收下 POST 的 JSON 并按飞书成功格式回应 */
function startFakeHttp() {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let json = null;
      try { json = JSON.parse(body); } catch { /* 留 raw */ }
      received.push({ path: req.url, json, raw: body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 0, msg: 'success', data: {} }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    server, port: server.address().port, received, close: () => new Promise((r) => server.close(r)),
  })));
}

/** 最小假 SMTP（明文）：够 nodemailer 走完 EHLO → AUTH → MAIL/RCPT → DATA */
function startFakeSmtp() {
  const log = { auth: [], mailFrom: [], rcptTo: [], data: [] };
  const server = net.createServer((sock) => {
    let buf = '';
    let inData = false;
    let dataLines = [];
    let authStage = null;
    const send = (s) => sock.write(`${s}\r\n`);
    send('220 localhost ESMTP fake');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (inData) {
          if (line === '.') { inData = false; log.data.push(dataLines.join('\n')); dataLines = []; send('250 2.0.0 OK queued'); }
          else dataLines.push(line);
          continue;
        }
        const upper = line.toUpperCase();
        if (authStage === 'plain') { log.auth.push(line); authStage = null; send('235 2.7.0 Authentication successful'); continue; }
        if (authStage === 'user') { log.auth.push(line); authStage = 'pass'; send('334 UGFzc3dvcmQ6'); continue; }
        if (authStage === 'pass') { log.auth.push(line); authStage = null; send('235 2.7.0 Authentication successful'); continue; }
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) { send('250-localhost'); send('250 AUTH PLAIN LOGIN'); }
        else if (upper.startsWith('AUTH PLAIN')) {
          if (line.split(' ').length > 2) { log.auth.push(line.split(' ')[2]); send('235 2.7.0 Authentication successful'); }
          else { authStage = 'plain'; send('334 '); }
        } else if (upper.startsWith('AUTH LOGIN')) { authStage = 'user'; send('334 VXNlcm5hbWU6'); }
        else if (upper.startsWith('MAIL FROM')) { log.mailFrom.push(line); send('250 2.1.0 OK'); }
        else if (upper.startsWith('RCPT TO')) { log.rcptTo.push(line); send('250 2.1.5 OK'); }
        else if (upper === 'DATA') { inData = true; dataLines = []; send('354 End data with <CR><LF>.<CR><LF>'); }
        else if (upper === 'QUIT') { send('221 2.0.0 Bye'); sock.end(); }
        else send('250 2.0.0 OK');
      }
    });
    sock.on('error', () => { /* 客户端提前断开不算失败 */ });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    server, port: server.address().port, log, close: () => new Promise((r) => server.close(r)),
  })));
}

/** 完整的设置表单（未勾选的复选框不出现 = 关） */
function form(o = {}) {
  return {
    'notify.ledger_id': String(o.ledgerId || ''),
    'notify.time': o.time || '08:00',
    ...(o.llm === false ? {} : { 'notify.llm': '1' }),
    ...(o.weekly ? { 'notify.weekly.enabled': '1' } : {}),
    'notify.weekly.weekday': String(o.weekday || 1),
    ...(o.monthly ? { 'notify.monthly.enabled': '1' } : {}),
    'notify.monthly.day': String(o.monthlyDay || 1),
    ...(o.quarterly ? { 'notify.quarterly.enabled': '1' } : {}),
    'notify.quarterly.day': String(o.quarterlyDay || 1),
    ...(o.yearly ? { 'notify.yearly.enabled': '1' } : {}),
    'notify.yearly.month': String(o.yearlyMonth || 1),
    'notify.yearly.day': String(o.yearlyDay || 1),
    ...(o.email ? { 'notify.email.enabled': '1' } : {}),
    'notify.email.host': o.emailHost || '',
    'notify.email.port': String(o.emailPort || 465),
    ...(o.emailSecure === false ? {} : { 'notify.email.secure': '1' }),
    'notify.email.user': o.emailUser || '',
    'notify.email.pass': o.emailPass || '',
    'notify.email.from_name': o.emailFrom || '家账簿',
    'notify.email.to': o.emailTo || '',
    ...(o.feishu ? { 'notify.feishu.enabled': '1' } : {}),
    'notify.feishu.webhook': o.feishuWebhook || '',
    'notify.feishu.secret': o.feishuSecret || '',
    ...(o.webhook ? { 'notify.webhook.enabled': '1' } : {}),
    'notify.webhook.url': o.webhookUrl || '',
    ...(o.clearEmailPass ? { clear_email_pass: '1' } : {}),
    ...(o.clearFeishuWebhook ? { clear_feishu_webhook: '1' } : {}),
  };
}

/* ---------------- 还款日 / 账单日提醒（进程内：独立库 + 固定日期注入） ---------------- */
// 这段不碰服务端实例那份库：先把 DATA_DIR 指到自己的独立目录再 require src/db
// （harness 在文件顶部已经把服务端的 DATA_DIR 读进常量，openDb() 照旧连服务端那份）。
// 日期一律注入固定值，不依赖跑测当天。
const INPROC_DATA_DIR = path.join(__dirname, '..', 'data-verify-notify');
process.env.DATA_DIR = INPROC_DATA_DIR;
fs.rmSync(INPROC_DATA_DIR, { recursive: true, force: true });

let inprocDb = null;
let inprocCleaned = false;
function cleanupInprocDataDir() {
  if (inprocCleaned) return;
  inprocCleaned = true;
  try { if (inprocDb) inprocDb.db.close(); } catch (e) { console.log(`  WARN  关闭测试库句柄失败：${e.message}`); }
  try { fs.rmSync(INPROC_DATA_DIR, { recursive: true, force: true }); } catch (e) { console.log(`  WARN  清理测试库目录失败：${e.message}`); }
}
// 任何提前退出（登录失败、断言中断、未捕获异常）都要收尾，别把测试库留在工作区（会被带进 docker 构建上下文）
process.on('exit', cleanupInprocDataDir);

const dbInproc = require('../src/db');
inprocDb = dbInproc;
const schedInproc = require('../src/lib/scheduler');
const authInproc = require('../src/lib/auth');

console.log(`\n=== 还款日 / 账单日提醒（进程内，固定日期）===\n`);
try {
  dbInproc.init();
  const inprocUser = Number(dbInproc.run(
    'INSERT INTO users (username, password_hash, display_name, avatar_color, is_admin, created_at) VALUES (?,?,?,?,1,?)',
    'cardday', authInproc.hashPassword(crypto.randomBytes(12).toString('hex')), '提醒测试', '#4f7cff', dbInproc.nowStr()
  ).lastInsertRowid);
  const inprocLedger = Number(dbInproc.createDefaultLedger(inprocUser, '提醒测试'));

  const addAccount = (o = {}) => {
    const d = {
      ledger_id: inprocLedger, name: '测试卡', type: 'credit', icon: '💳', currency: 'CNY',
      initial_cents: 0, balance_cents: 0, credit_limit: null, bill_day: null, due_day: null, is_archived: 0, ...o,
    };
    return Number(dbInproc.run(
      `INSERT INTO accounts (ledger_id, name, type, icon, currency, initial_cents, balance_cents, credit_limit,
        bill_day, due_day, include_in_net, is_archived, sort_order, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,1,?,50,?)`,
      d.ledger_id, d.name, d.type, d.icon, d.currency, d.initial_cents, d.balance_cents, d.credit_limit,
      d.bill_day, d.due_day, d.is_archived, dbInproc.nowStr()
    ).lastInsertRowid);
  };

  const accDue = addAccount({ name: '招行信用卡', balance_cents: -123456, credit_limit: 2000000, due_day: 25 });
  const accFar = addAccount({ name: '还早的卡', balance_cents: -50000, due_day: 5 });
  const accArchived = addAccount({ name: '已停用的卡', balance_cents: -50000, due_day: 25, bill_day: 20, is_archived: 1 });
  const accNoDue = addAccount({ name: '没填还款日的卡', balance_cents: -50000 });
  const accBill = addAccount({ name: '消费信贷账户', type: 'consumer_credit', balance_cents: -80000, bill_day: 15 });
  const accCross = addAccount({ name: '跨月还款的卡', balance_cents: -30000, due_day: 2 });

  const REF = '2026-03-22';
  const notifCount = (key) => Number(dbInproc.get('SELECT COUNT(*) AS c FROM notifications WHERE body LIKE ?', `%${key}%`).c);
  const notifRow = (key) => dbInproc.get('SELECT * FROM notifications WHERE body LIKE ? ORDER BY id LIMIT 1', `%${key}%`);

  /* --- 纯函数：下一个「几号」落在哪天 --- */
  check('还款日推算：3/22 的 25 号 → 3/25', schedInproc.nextDayOfMonth(REF, 25) === '2026-03-25', schedInproc.nextDayOfMonth(REF, 25));
  check('还款日推算：3/30 的 2 号 → 4/2（跨月）', schedInproc.nextDayOfMonth('2026-03-30', 2) === '2026-04-02', schedInproc.nextDayOfMonth('2026-03-30', 2));
  check('还款日推算：12/31 的 1 号 → 次年 1/1（跨年）', schedInproc.nextDayOfMonth('2026-12-31', 1) === '2027-01-01', schedInproc.nextDayOfMonth('2026-12-31', 1));
  check('还款日推算：31 号遇 2 月收敛到当月最后一天', schedInproc.nextDayOfMonth('2026-02-27', 31) === '2026-02-28', schedInproc.nextDayOfMonth('2026-02-27', 31));

  /* --- 还款日提醒 --- */
  const due1 = schedInproc.checkDueDays(REF);
  check('到期前 3 天内发还款提醒', due1 === 1 && notifCount(`card-due:${accDue}:2026-03`) === 1, `本次 ${due1} 条`);
  const dueRow = notifRow(`card-due:${accDue}:2026-03`);
  check('提醒写清账户 / 哪一天 / 多少钱（金额走 fmtAmount）并带 /accounts 链接',
    !!dueRow && String(dueRow.title).includes('招行信用卡') && String(dueRow.body).includes('2026-03-25')
    && String(dueRow.body).includes('1,234.56') && String(dueRow.body).includes('20,000.00') && dueRow.link === '/accounts',
    dueRow ? `${dueRow.title} / ${dueRow.body}` : '没发通知');

  const due2 = schedInproc.checkDueDays(REF);
  const due3 = schedInproc.checkDueDays('2026-03-24');
  const due4 = schedInproc.checkDueDays('2026-03-25');
  check('同一期不重复发（当天 / 前一天 / 还款日当天各再跑一次）',
    due2 === 0 && due3 === 0 && due4 === 0 && notifCount(`card-due:${accDue}:2026-03`) === 1,
    `重复 ${due2}/${due3}/${due4} 条`);

  check('已停用的账户不发还款提醒', notifCount(`card-due:${accArchived}:`) === 0, `命中 ${notifCount(`card-due:${accArchived}:`)} 条`);
  check('due_day 为空的账户不发还款提醒', notifCount(`card-due:${accNoDue}:`) === 0, `命中 ${notifCount(`card-due:${accNoDue}:`)} 条`);
  check('离还款日还早的账户不打扰', notifCount(`card-due:${accFar}:`) === 0, `命中 ${notifCount(`card-due:${accFar}:`)} 条`);

  /* --- 跨月：去重键按还款日所在的年-月，不是今天的月份 --- */
  const cross1 = schedInproc.checkDueDays('2026-03-30');
  check('跨月：3/30 提醒 4/2 的还款，去重键用 4 月',
    cross1 === 1 && notifCount(`card-due:${accCross}:2026-04`) === 1 && notifCount(`card-due:${accCross}:2026-03`) === 0,
    `本次 ${cross1} 条 / 4 月 ${notifCount(`card-due:${accCross}:2026-04`)} 条 / 3 月 ${notifCount(`card-due:${accCross}:2026-03`)} 条`);
  const cross2 = schedInproc.checkDueDays('2026-03-31');
  const cross3 = schedInproc.checkDueDays('2026-04-01');
  check('跨月：同一期（4/2）换一天再跑也不重复',
    cross2 === 0 && cross3 === 0 && notifCount(`card-due:${accCross}:2026-04`) === 1,
    `重复 ${cross2}/${cross3} 条`);

  /* --- 账单日提醒 --- */
  const bill0 = schedInproc.checkBillDays('2026-03-13');
  check('账单日还差两天不提醒', bill0 === 0 && notifCount(`card-bill:${accBill}:`) === 0, `本次 ${bill0} 条`);
  const bill1 = schedInproc.checkBillDays('2026-03-14');
  const billRow = notifRow(`card-bill:${accBill}:2026-03`);
  check('账单日前一天提醒核对账单',
    bill1 === 1 && !!billRow && String(billRow.body).includes('2026-03-15') && String(billRow.body).includes('800.00')
    && billRow.link === '/accounts',
    billRow ? `${billRow.title} / ${billRow.body}` : '没发通知');
  const bill2 = schedInproc.checkBillDays('2026-03-15');
  check('账单日当天不重复提醒（当期只发一次）', bill2 === 0 && notifCount(`card-bill:${accBill}:2026-03`) === 1, `重复 ${bill2} 条`);
  check('没填账单日 / 已停用的账户不发账单提醒',
    notifCount(`card-bill:${accDue}:`) === 0 && notifCount(`card-bill:${accArchived}:`) === 0,
    `没填 ${notifCount(`card-bill:${accDue}:`)} 条 / 停用 ${notifCount(`card-bill:${accArchived}:`)} 条`);
} catch (e) {
  check('还款日 / 账单日提醒段能跑完', false, e && e.message ? e.message : String(e));
}

(async () => {
  console.log(`\n=== ${TITLE}（HTTP 端到端）===\n`);
  const admin = makeClient();
  await admin.get('/login');
  const login = await admin.login(ADMIN_USER, ADMIN_PW);
  if (!check('管理员登录', login.status === 200 && login.text.includes('总览'), `HTTP ${login.status}`)) {
    process.exit(summary(TITLE));
  }
  const db = openDb();
  const setting = (k) => one(db, 'SELECT value AS v FROM settings WHERE key = ?', k)?.v;
  const adminId = Number(one(db, 'SELECT id FROM users WHERE username = ?', ADMIN_USER).id);
  const ledgerId = Number(one(db, 'SELECT ledger_id AS l FROM ledger_members WHERE user_id = ? ORDER BY id LIMIT 1', adminId).l);
  const cashId = Number(one(db, 'SELECT id AS i FROM accounts WHERE ledger_id = ? AND name = ?', ledgerId, '现金').i);

  const http1 = await startFakeHttp();
  const smtp = await startFakeSmtp();
  const hookUrl = `http://127.0.0.1:${http1.port}/hook`;

  /* ------------------------------ 纯函数 ------------------------------ */
  const ref = new Date(2026, 11, 18, 9, 30); // 2026-12-18 周五
  const wk = period.periodRange('weekly', ref);
  check('周报区间 = 上一个周一到周日', wk.start === '2026-12-07' && wk.end === '2026-12-13', `${wk.start} ~ ${wk.end} / ${wk.key}`);
  const mo = period.periodRange('monthly', ref);
  check('月报区间 = 上个自然月', mo.start === '2026-11-01' && mo.end === '2026-11-30' && mo.key === '2026-11', `${mo.start} ~ ${mo.end} / ${mo.key}`);
  const qt = period.periodRange('quarterly', ref);
  check('季报区间 = 上个季度', qt.start === '2026-07-01' && qt.end === '2026-09-30' && qt.key === '2026-Q3', `${qt.start} ~ ${qt.end} / ${qt.key}`);
  const yr = period.periodRange('yearly', ref);
  check('年报区间 = 去年', yr.start === '2025-01-01' && yr.end === '2025-12-31' && yr.key === '2025', `${yr.start} ~ ${yr.end} / ${yr.key}`);
  const jan = period.periodRange('quarterly', new Date(2027, 0, 5));
  check('跨年季报回退到上一年 Q4', jan.start === '2026-10-01' && jan.end === '2026-12-31' && jan.key === '2026-Q4', `${jan.start} ~ ${jan.end} / ${jan.key}`);
  const cfgDue = { time: '08:00', freq: { weekly: { enabled: true, weekday: 1 }, monthly: { enabled: true, day: 1 }, quarterly: { enabled: true, day: 1 }, yearly: { enabled: true, month: 1, day: 1 } } };
  const at = (y, m, d, h = 9, mi = 0) => new Date(y, m - 1, d, h, mi);
  check('到点：周一 09:00 周报到点', period.isDue('weekly', at(2026, 12, 14), cfgDue));
  check('到点：周一 07:00 还没到时间', !period.isDue('weekly', at(2026, 12, 14, 7), cfgDue));
  check('到点：周二不是周报日', !period.isDue('weekly', at(2026, 12, 15), cfgDue));
  check('到点：1 号月报到点、2 号不到', period.isDue('monthly', at(2026, 12, 1), cfgDue) && !period.isDue('monthly', at(2026, 12, 2), cfgDue));
  check('到点：季报只在 1/4/7/10 月', period.isDue('quarterly', at(2027, 1, 1), cfgDue) && !period.isDue('quarterly', at(2026, 12, 1), cfgDue));
  check('到点：年报只在设定的月日', period.isDue('yearly', at(2027, 1, 1), cfgDue) && !period.isDue('yearly', at(2027, 2, 1), cfgDue));
  check('到点：周期开关关着就不发', !period.isDue('weekly', at(2026, 12, 14), { ...cfgDue, freq: { ...cfgDue.freq, weekly: { enabled: false, weekday: 1 } } }));

  const ts = '1790000000';
  const secret = 'test-secret';
  const expectSign = crypto.createHmac('sha256', `${ts}\n${secret}`).update('').digest('base64');
  check('飞书加签 = timestamp+换行+secret 当 key 对空串求 HMAC-SHA256', feishu.sign(secret, ts) === expectSign, feishu.sign(secret, ts));

  /* ------------------------------ 权限 ------------------------------ */
  const anon = makeClient();
  const anonPreview = await anon.get('/settings/notify/preview?freq=monthly', { noFollow: true });
  check('未登录访问预览 → 跳登录', anonPreview.status === 302 && String(anonPreview.location).includes('/login'), `HTTP ${anonPreview.status} ${anonPreview.location}`);

  const bobName = `bob_${crypto.randomBytes(4).toString('hex')}`;
  const bobPw = crypto.randomBytes(12).toString('base64url');
  const bob = makeClient();
  await bob.get('/register');
  // 带上环境变量里的邀请码：宿主若给跑批注入了 REGISTER_INVITE_CODE（注册闸门启用），这条注册才不会假红
  const reg = await bob.post('/register', { username: bobName, display_name: '小李', password: bobPw, password2: bobPw, invite_code: String(process.env.REGISTER_INVITE_CODE || '') });
  const bobPreview = await bob.get('/settings/notify/preview?freq=monthly');
  check('非管理员访问预览 → 403', reg.status === 200 && bobPreview.status === 403, `注册 ${reg.status} / 预览 ${bobPreview.status}`);

  /* ------------------------------ 保存与校验 ------------------------------ */
  const saved = await admin.post('/settings/notify', form({
    ledgerId, time: '08:30', monthly: true, monthlyDay: 1, email: true,
    emailHost: 'smtp.qq.com', emailPort: 465, emailUser: 'me@example.com', emailPass: 'auth-code-1', emailTo: 'a@example.com, b@example.com',
    feishu: true, feishuWebhook: hookUrl, feishuSecret: 'sec-1', webhook: true, webhookUrl: hookUrl,
  }));
  check('保存配置成功', saved.status === 200 && saved.text.includes('通知设置已保存'), `HTTP ${saved.status}`);
  check('配置落库', setting('notify.email.host') === 'smtp.qq.com' && setting('notify.email.port') === '465'
    && setting('notify.email.to') === 'a@example.com,b@example.com' && setting('notify.time') === '08:30'
    && setting('notify.monthly.enabled') === 'true' && setting('notify.weekly.enabled') === 'false',
  `${setting('notify.email.host')}:${setting('notify.email.port')} ${setting('notify.email.to')}`);

  const page = await admin.get('/settings');
  check('设置页有「通知推送」卡片且不回填任何密钥',
    page.text.includes('id="notify"') && !page.text.includes('auth-code-1') && !page.text.includes(hookUrl) && !page.text.includes('sec-1'),
    `含卡片 ${page.text.includes('id="notify"')} / 泄露 ${page.text.includes('auth-code-1') || page.text.includes(hookUrl) || page.text.includes('sec-1')}`);

  const kept = await admin.post('/settings/notify', form({
    ledgerId, time: '08:30', monthly: true, email: true, emailHost: 'smtp.qq.com', emailPort: 465,
    emailUser: 'me@example.com', emailTo: 'a@example.com', feishu: true, feishuWebhook: '', feishuSecret: '', webhook: true, webhookUrl: '',
  }));
  check('密钥留空 = 保持原值', kept.text.includes('通知设置已保存')
    && setting('notify.email.pass') === 'auth-code-1' && setting('notify.feishu.webhook') === hookUrl
    && setting('notify.feishu.secret') === 'sec-1' && setting('notify.webhook.url') === hookUrl,
  `pass=${setting('notify.email.pass') === 'auth-code-1'} feishu=${setting('notify.feishu.webhook') === hookUrl}`);

  const badPort = await admin.post('/settings/notify', form({ ledgerId, time: '08:30', emailHost: 'smtp.163.com', emailPort: 99999 }));
  check('非法端口被拒且不写半份', badPort.text.includes('SMTP 端口不对') && setting('notify.email.host') === 'smtp.qq.com' && setting('notify.email.port') === '465',
    `host=${setting('notify.email.host')} port=${setting('notify.email.port')}`);
  const badTime = await admin.post('/settings/notify', form({ ledgerId, time: '25:00' }));
  check('非法时间被拒', badTime.text.includes('发送时间格式不对') && setting('notify.time') === '08:30', setting('notify.time'));
  const badTo = await admin.post('/settings/notify', form({ ledgerId, time: '08:30', emailTo: 'not-an-email' }));
  check('非法收件人被拒且不写半份',
    badTo.text.includes('收件人里有格式不对的邮箱') && setting('notify.email.to') === 'a@example.com',
    `${setting('notify.email.to')}`);
  const badUrl = await admin.post('/settings/notify', form({ ledgerId, time: '08:30', webhookUrl: 'ftp://x' }));
  check('非 http(s) 的 Webhook 地址被拒', badUrl.text.includes('需以 http:// 或 https:// 开头') && setting('notify.webhook.url') === hookUrl, setting('notify.webhook.url'));

  /* ------------------------------ 渠道端到端 ------------------------------ */
  // 邮箱指向本地假 SMTP（明文，所以不勾 SSL）；飞书与 Webhook 的密钥留空 = 保持上面存的值
  await admin.post('/settings/notify', form({
    ledgerId, time: '08:30', monthly: true, email: true,
    emailHost: '127.0.0.1', emailPort: smtp.port, emailSecure: false,
    emailUser: 'me@example.com', emailTo: 'a@example.com',
    feishu: true, feishuWebhook: '', feishuSecret: '', webhook: true, webhookUrl: '',
  }));

  http1.received.length = 0;
  const hookTest = await admin.post('/settings/notify/test', { channel: 'webhook' });
  const hookMsg = http1.received[0];
  check('Webhook 测试：收到 {title, body, type}',
    hookMsg && hookMsg.json && hookMsg.json.type === 'info' && String(hookMsg.json.title).includes('通知测试') && String(hookMsg.json.body).includes('测试消息')
    && hookTest.text.includes('成功'),
    hookMsg ? JSON.stringify(hookMsg.json).slice(0, 120) : '没收到请求');

  http1.received.length = 0;
  const feishuTest = await admin.post('/settings/notify/test', { channel: 'feishu' });
  const fsMsg = http1.received[0];
  const post = fsMsg && fsMsg.json && fsMsg.json.content && fsMsg.json.content.post && fsMsg.json.content.post.zh_cn;
  const signOk = fsMsg && fsMsg.json && fsMsg.json.sign
    && fsMsg.json.sign === crypto.createHmac('sha256', `${fsMsg.json.timestamp}\nsec-1`).update('').digest('base64');
  check('飞书测试：富文本结构 + 加签正确',
    fsMsg && fsMsg.json && fsMsg.json.msg_type === 'post' && post && String(post.title).includes('通知测试')
    && Array.isArray(post.content) && post.content[0][0].tag === 'text' && signOk && feishuTest.text.includes('成功'),
    fsMsg ? `msg_type=${fsMsg.json.msg_type} sign=${!!signOk}` : '没收到请求');

  const smtpTest = await admin.post('/settings/notify/test', { channel: 'email' });
  // AUTH PLAIN 是一行 base64(\0user\0pass)，AUTH LOGIN 是用户名 / 密码各一行：都解出来拼在一起再断言
  const authDecoded = smtp.log.auth.map((l) => Buffer.from(l, 'base64').toString('utf8')).join('|');
  const mailData = smtp.log.data.join('\n');
  check('邮箱测试：假 SMTP 走完 AUTH → 收件人 → 正文（纯文本 + HTML 两部分）',
    smtp.log.auth.length > 0 && authDecoded.includes('me@example.com') && authDecoded.includes('auth-code-1')
    && smtp.log.mailFrom.join(' ').includes('me@example.com') && smtp.log.rcptTo.join(' ').includes('a@example.com')
    && mailData.includes('Subject:') && mailData.includes('text/plain') && mailData.includes('text/html')
    && smtpTest.text.includes('成功'),
    `auth=${smtp.log.auth.length} from=${smtp.log.mailFrom.length} rcpt=${smtp.log.rcptTo.length} data=${smtp.log.data.length}`);

  /* ------------------------------ 小结 ------------------------------ */
  const token = ((await admin.post('/settings/api-tokens', { name: 'notify-check' })).text.match(/data-token="(hl_[A-Za-z0-9_-]+)"/) || [])[1];
  const apiPost = (p, body) => fetch(new URL(p, BASE), {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  }).then((r) => r.json());
  const lastMonth = period.periodRange('monthly', new Date());
  const mid = `${lastMonth.start.slice(0, 8)}15`;
  await apiPost('/api/open/transactions', { type: 'expense', amount: 35.5, account: '现金', category: '餐饮', date: mid, merchant: '语音测试店', note: '小结测试' });
  await apiPost('/api/open/transactions', { type: 'expense', amount: 120, account: '现金', category: '交通', date: mid, merchant: '打车', note: '小结测试' });
  await apiPost('/api/open/transactions', { type: 'income', amount: 5000, account: '现金', category: '工资', date: mid, merchant: '公司', note: '小结测试' });
  await admin.post('/budgets', { name: '小结预算', amount: '1000', scope: 'overall', period: 'monthly' });
  const soon = period.fmtDate(new Date(Date.now() + 3 * 86400000));
  await admin.post('/recurring', {
    name: '小结房租', frequency: 'monthly', interval_n: '1', next_run_at: soon,
    item_type: ['expense'], item_amount: ['3500'], item_account_id: [String(cashId)], item_note: ['房租'],
  });

  const preview = await admin.get('/settings/notify/preview?freq=monthly');
  // 断言只看不随重复数据变化的部分（分类名、预算名、周期账单名、版块标题），不写死具体金额
  check('预览页含分类、预算、即将到期与最大单笔',
    preview.status === 200 && preview.text.includes('餐饮') && preview.text.includes('交通')
    && preview.text.includes('小结预算') && preview.text.includes('小结房租') && preview.text.includes('最大单笔')
    && preview.text.includes('收入来源') && preview.text.includes('支出 Top'),
    `HTTP ${preview.status}`);
  check('预览页注明不含 AI 小结', preview.text.includes('不含 AI 小结'));

  const attemptsOf = () => Number(one(db, 'SELECT COALESCE(MAX(attempts), 0) AS a FROM digest_runs WHERE freq = ? AND ledger_id = ?', 'monthly', ledgerId).a);
  const before1 = attemptsOf();
  http1.received.length = 0;
  const sent = await admin.post('/settings/notify/send', { freq: 'monthly' });
  const digestMsg = http1.received.find((m) => m.json && String(m.json.title).includes('月报'));
  check('发送月报：Webhook 收到小结正文',
    digestMsg && String(digestMsg.json.body).includes('餐饮') && String(digestMsg.json.body).includes('小结预算')
    && String(digestMsg.json.body).includes('最大单笔') && sent.text.includes('已发送'),
    digestMsg ? String(digestMsg.json.title) : '没收到小结');
  check('没配模型时如实标注', digestMsg && String(digestMsg.json.body).includes('AI 小结未生成'), digestMsg ? '有标注' : '没收到');
  const run1 = one(db, 'SELECT status, attempts FROM digest_runs WHERE freq = ? AND ledger_id = ?', 'monthly', ledgerId);
  check('发送记录留痕（status=sent，attempts 递增）', run1 && run1.status === 'sent' && Number(run1.attempts) === before1 + 1, JSON.stringify(run1));
  check('站内通知 +1', Number(one(db, 'SELECT COUNT(*) AS c FROM notifications WHERE ledger_id = ? AND title LIKE ?', ledgerId, '%月报%').c) >= 1);

  await admin.post('/settings/notify/send', { freq: 'monthly' });
  const run2 = one(db, 'SELECT attempts FROM digest_runs WHERE freq = ? AND ledger_id = ?', 'monthly', ledgerId);
  check('手动重发覆盖同一期（attempts 再 +1）', run2 && Number(run2.attempts) === before1 + 2, JSON.stringify(run2));

  await admin.post('/settings/notify', form({ ledgerId, time: '08:30', monthly: true, emailHost: 'smtp.qq.com', emailPort: 465, emailUser: 'me@example.com', emailTo: 'a@example.com' }));
  const inapp = await admin.post('/settings/notify/send', { freq: 'monthly' });
  const run3 = one(db, 'SELECT status FROM digest_runs WHERE freq = ? AND ledger_id = ?', 'monthly', ledgerId);
  check('渠道全关：只落站内通知（inapp）', run3 && run3.status === 'inapp' && inapp.text.includes('没有可用的渠道'), JSON.stringify(run3));

  /* ------------------------------ 审计 ------------------------------ */
  const auditCount = (action) => Number(one(db, 'SELECT COUNT(*) AS c FROM audit_logs WHERE action = ? AND user_id = ?', action, adminId).c);
  check('改设置 / 发测试 / 手动发送都写审计',
    auditCount('settings.notify') >= 1 && auditCount('notify.test') >= 1 && auditCount('notify.send') >= 1,
    `settings=${auditCount('settings.notify')} test=${auditCount('notify.test')} send=${auditCount('notify.send')}`);

  /* ---------------- 管理员重置密码：明文只给一次，且不落 sessions 表 ---------------- */
  // 放在最后：重置会清掉 bob 的会话与令牌，后面的用例不再用他
  const bobId = Number(one(db, 'SELECT id FROM users WHERE username = ?', bobName).id);
  const resetRes = await admin.post(`/admin/users/${bobId}`, { action: 'reset' });
  const newPw = (resetRes.text.match(/的密码为：([A-Za-z0-9_-]{16,})/) || [])[1] || '';
  check('重置密码后明文口令展示给管理员一次', !!newPw, newPw ? `长度 ${newPw.length}` : '页面上没有口令');
  check('随机口令至少 16 位 base64url（≈96 bit）', newPw.length >= 16, `长度 ${newPw.length}`);
  check('口令明文不进 sessions 表',
    !!newPw && !many(db, 'SELECT data FROM sessions').some((s) => String(s.data || '').includes(newPw)), '');

  // 没有 link 的通知也要能单条标为已读：原来页面只在 n.link 存在时给按钮，只能靠「全部已读」，
  // 侧栏未读角标一直挂着。openDb 是只读连接，这里另开一个可写连接往服务库里插一条。
  {
    const dbFile = path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data-verify'), 'homeledger.db');
    const wdb = new DatabaseSync(dbFile);
    const info = wdb.prepare("INSERT INTO notifications (user_id, ledger_id, kind, title, body, link, dedupe_key, created_at) VALUES (?,?,?,?,?,?,?, datetime('now','localtime'))")
      .run(adminId, ledgerId, 'info', '无链接回归通知', '这条通知没有 link', null, null);
    const id = Number(info.lastInsertRowid);
    wdb.close();
    const page = await admin.get('/notifications');
    const hasBtn = page.text.includes('标为已读');
    check('没有 link 的通知也给出「标为已读」按钮', page.status === 200 && hasBtn, `HTTP ${page.status} id=${id}`);
    if (hasBtn) {
      const done = await admin.post(`/notifications/${id}/read`, {});
      // 无 link 时路由用 safeNext 兜底回通知页 —— link 是库里的值，以后若变成用户可控就是开放重定向，
      // 这里钉住「没有 link 就老老实实回通知页」
      check('点「标为已读」后回到通知页（无 link 时不跳转外站）',
        done.status === 200 && done.text.includes('通知'), `HTTP ${done.status}`);
    }
  }

  await http1.close();
  await smtp.close();
  process.exit(summary(TITLE));
})().catch((e) => {
  console.error('脚本异常：', e);
  process.exit(1);
});
