'use strict';
/**
 * 回归：订阅扣费
 *
 * 分两段：
 *   A. 进程内逻辑（独立库 data-verify-sub）：周期推进、成本折算、到期自动扣费、试用转正、
 *      补记上限、暂停/仅提醒不扣费、提醒去重
 *   B. HTTP 端到端（需先在 8099 起隔离实例）：
 *        PORT=8099 HOST=127.0.0.1 DATA_DIR=<repo>/data-verify node server.js
 *      覆盖列表统计、新建、立即扣费、跳过本期、暂停/恢复、取消、编辑页历史、删除、明细筛选、总览卡
 *
 * 运行：node test/verify-subscriptions.js
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// 管理员口令由 run-all.js 随机生成后通过环境变量传入；进程内造数据用的口令同样随机
const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = process.env.HL_TEST_ADMIN_PASSWORD;
if (!ADMIN_PW) {
  console.error('缺少 HL_TEST_ADMIN_PASSWORD：请用 `node test/run-all.js` 运行，或先设置该环境变量');
  process.exit(1);
}
const SUB_TEST_PASSWORD = crypto.randomBytes(16).toString('hex');

const SUB_DATA_DIR = path.join(__dirname, '..', 'data-verify-sub');
process.env.DATA_DIR = SUB_DATA_DIR;
fs.rmSync(SUB_DATA_DIR, { recursive: true, force: true });

const db = require('../src/db');
const subs = require('../src/lib/subscriptions');
const auth = require('../src/lib/auth');

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}${detail ? '  — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}  — ${detail}`); }
}
const today = db.todayStr();
const shift = (days) => {
  const d = new Date(`${today}T00:00:00`);
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * 收尾：先关掉进程内的数据库句柄，再删掉自建的测试库目录。
 * 留着的话，Jenkinsfile 的「测试」与「构建」阶段共用工作区，这份测试库会被带进 docker build 上下文
 * （.dockerignore 只排除了 data）。删不掉只提示，不让套件变红。
 * 幂等：正常收尾已经显式调过一次，退出钩子再调一次时不能重复关库（否则多打一条 WARN）
 */
let subDataDirCleaned = false;
function cleanupSubDataDir() {
  if (subDataDirCleaned) return;
  subDataDirCleaned = true;
  try { db.db.close(); } catch (e) { console.log(`  WARN  关闭测试库句柄失败：${e.message}`); }
  try { fs.rmSync(SUB_DATA_DIR, { recursive: true, force: true }); }
  catch (e) { console.log(`  WARN  清理测试库目录失败：${SUB_DATA_DIR}（${e.message}）`); }
}
// 任何提前退出（HTTP 段登录失败、断言中断、未捕获异常）都要收尾：
// 原来登录失败那条路径直接 process.exit(1)，data-verify-sub/ 会留在工作区
process.on('exit', cleanupSubDataDir);

/* ============================ A. 进程内逻辑 ============================ */

console.log('\n=== A. 订阅扣费逻辑（进程内）===\n');

db.init();
check('subscriptions 表已创建', db.all("SELECT name FROM sqlite_master WHERE type='table' AND name='subscriptions'").length === 1);
check('transactions.subscription_id 增量迁移成功', db.tableColumns('transactions').includes('subscription_id'));
check('订阅索引已建立', db.all("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_sub_next'").length === 1);

/* --- 周期推进 --- */
check('每月：9/8 → 10/8', subs.advance('2026-09-08', { cycle: 'monthly', anchor_day: 8 }) === '2026-10-08', subs.advance('2026-09-08', { cycle: 'monthly', anchor_day: 8 }));
check('每月：12/15 → 次年 1/15', subs.advance('2026-12-15', { cycle: 'monthly', anchor_day: 15 }) === '2027-01-15');
check('每月 31 号遇小月自动收敛（1/31 → 2/28）', subs.advance('2026-01-31', { cycle: 'monthly', anchor_day: 31 }) === '2026-02-28', subs.advance('2026-01-31', { cycle: 'monthly', anchor_day: 31 }));
check('每季：11/20 → 次年 2/20', subs.advance('2026-11-20', { cycle: 'quarterly', anchor_day: 20 }) === '2027-02-20');
check('每半年：5/10 → 11/10', subs.advance('2026-05-10', { cycle: 'half_yearly', anchor_day: 10 }) === '2026-11-10');
check('每年：3/15 → 次年 3/15', subs.advance('2026-03-15', { cycle: 'yearly', anchor_day: 15 }) === '2027-03-15');
check('每周：+7 天', subs.advance('2026-09-20', { cycle: 'weekly' }) === '2026-09-27', subs.advance('2026-09-20', { cycle: 'weekly' }));
check('每 2 月（cycle_n=2）：9/20 → 11/20', subs.advance('2026-09-20', { cycle: 'monthly', cycle_n: 2, anchor_day: 20 }) === '2026-11-20');
check('每年 2 期（cycle_n=2）：2026/3 → 2028/3', subs.advance('2026-03-01', { cycle: 'yearly', cycle_n: 2, anchor_day: 1 }) === '2028-03-01');

/* --- 首次扣费日 --- */
check('年付指定月份：9/20 登记、3/15 扣费 → 2027-03-15',
  subs.firstChargeDate({ cycle: 'yearly', anchor_month: 3, anchor_day: 15, startFrom: '2026-09-20' }) === '2027-03-15',
  subs.firstChargeDate({ cycle: 'yearly', anchor_month: 3, anchor_day: 15, startFrom: '2026-09-20' }));
check('月付扣费日已过：9/20 登记、8 号扣费 → 10/08',
  subs.firstChargeDate({ cycle: 'monthly', anchor_day: 8, startFrom: '2026-09-20' }) === '2026-10-08',
  subs.firstChargeDate({ cycle: 'monthly', anchor_day: 8, startFrom: '2026-09-20' }));
check('月付扣费日未过：9/20 登记、25 号扣费 → 9/25',
  subs.firstChargeDate({ cycle: 'monthly', anchor_day: 25, startFrom: '2026-09-20' }) === '2026-09-25');

/* --- 成本折算 --- */
const y1299 = { amount_cents: 1299, cycle: 'yearly', cycle_n: 1 };
check('年付 12.99 元 → 年化 12.99 / 月均 1.08', subs.annualCents(y1299) === 1299 && subs.monthlyCents(y1299) === 108, `${subs.annualCents(y1299)} / ${subs.monthlyCents(y1299)}`);
const m45 = { amount_cents: 4500, cycle: 'monthly', cycle_n: 1 };
check('月付 45 元 → 月均 45 / 年化 540', subs.monthlyCents(m45) === 4500 && subs.annualCents(m45) === 54000, `${subs.monthlyCents(m45)} / ${subs.annualCents(m45)}`);
const q120 = { amount_cents: 12000, cycle: 'quarterly', cycle_n: 1 };
check('季付 120 元 → 月均 40 / 年化 480', subs.monthlyCents(q120) === 4000 && subs.annualCents(q120) === 48000, `${subs.monthlyCents(q120)} / ${subs.annualCents(q120)}`);
const w10 = { amount_cents: 1000, cycle: 'weekly', cycle_n: 1 };
check('周付 10 元 → 月均约 43.3 / 年化 520', subs.annualCents(w10) === 52000 && subs.monthlyCents(w10) === 4333, `${subs.monthlyCents(w10)} / ${subs.annualCents(w10)}`);
check('周期文案：每 2 月 / 每季 / 每周', subs.cycleLabel('monthly', 2) === '每 2 月' && subs.cycleLabel('quarterly', 1) === '每季' && subs.cycleLabel('weekly', 1) === '每周');

/* --- 造数据：一个可写的账本 --- */
const uid = Number(db.run(
  'INSERT INTO users (username, password_hash, display_name, avatar_color, is_admin, created_at) VALUES (?,?,?,?,1,?)',
  'subadmin', auth.hashPassword(SUB_TEST_PASSWORD), '订阅测试', '#4f7cff', db.nowStr()
).lastInsertRowid);
const ledgerId = Number(db.createDefaultLedger(uid, '订阅测试'));
const accountId = Number(db.get('SELECT id FROM accounts WHERE ledger_id = ? LIMIT 1', ledgerId).id);
const catId = Number(db.get('SELECT id FROM categories WHERE is_system = 1 AND parent_id IS NOT NULL LIMIT 1').id);

function addSub(fields) {
  const base = {
    ledger_id: ledgerId, name: 'X', icon: '🧾', plan: null, amount_cents: 4500, currency: 'CNY',
    cycle: 'monthly', cycle_n: 1, anchor_month: null, anchor_day: 15,
    account_id: accountId, category_id: catId, auto_renew: 1, trial_ends_on: null,
    next_charge_at: today, reminder_days: 3, status: 'active', created_by_user_id: uid,
  };
  const d = { ...base, ...fields };
  return Number(db.run(
    `INSERT INTO subscriptions (ledger_id, name, icon, plan, amount_cents, currency, cycle, cycle_n, anchor_month,
      anchor_day, account_id, category_id, auto_renew, trial_ends_on, next_charge_at, reminder_days, status,
      created_by_user_id, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    d.ledger_id, d.name, d.icon, d.plan, d.amount_cents, d.currency, d.cycle, d.cycle_n, d.anchor_month,
    d.anchor_day, d.account_id, d.category_id, d.auto_renew, d.trial_ends_on, d.next_charge_at, d.reminder_days,
    d.status, d.created_by_user_id, db.nowStr()
  ).lastInsertRowid);
}

const idActive = addSub({ name: 'Netflix', amount_cents: 4500, next_charge_at: shift(-2), anchor_day: 15 });
const idTrial = addSub({ name: 'ChatGPT Plus', amount_cents: 2000, status: 'trial', trial_ends_on: shift(-1), next_charge_at: shift(-1), anchor_day: 8 });
const idManual = addSub({ name: '手动确认的云盘', amount_cents: 999, auto_renew: 0, next_charge_at: shift(-1), anchor_day: 1 });
const idPaused = addSub({ name: '已暂停的视频站', amount_cents: 2500, status: 'paused', next_charge_at: shift(-5), anchor_day: 5 });
const idOld = addSub({ name: '停机很久的服务', amount_cents: 1000, next_charge_at: shift(-300), anchor_day: 1 });

const before = Number(db.get('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ?', ledgerId).c);
const stat = subs.runDue(today);
const after = Number(db.get('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ?', ledgerId).c);

check('到期自动扣费：生成了流水', after > before, `${before} → ${after}`);
check('自动续费订阅被扣费一期', Number(db.get('SELECT COUNT(*) AS c FROM transactions WHERE subscription_id = ?', idActive).c) === 1);
const txn = db.get('SELECT * FROM transactions WHERE subscription_id = ? ORDER BY id LIMIT 1', idActive);
check('流水来源标记为 subscription', txn.source === 'subscription', txn.source);
check('流水备注形如「订阅扣费 · 名称」', /^订阅扣费 · Netflix/.test(txn.note), txn.note);
check('流水金额与订阅一致', Number(txn.amount_cents) === 4500, String(txn.amount_cents));
check('流水商户为订阅名称', txn.merchant === 'Netflix', txn.merchant);
check('流水绑定扣费账户与分类', Number(txn.account_id) === accountId && Number(txn.category_id) === catId);
check('扣费后下次扣费日已顺延到未来', db.get('SELECT next_charge_at FROM subscriptions WHERE id = ?', idActive).next_charge_at > today,
  db.get('SELECT next_charge_at FROM subscriptions WHERE id = ?', idActive).next_charge_at);
check('累计扣费期数 +1', Number(db.get('SELECT charge_count FROM subscriptions WHERE id = ?', idActive).charge_count) === 1);
check('上次扣费时间已写入', !!db.get('SELECT last_charge_at FROM subscriptions WHERE id = ?', idActive).last_charge_at);

/* --- 试用转正 --- */
const trialRow = db.get('SELECT * FROM subscriptions WHERE id = ?', idTrial);
check('试用到期后自动转为生效中', trialRow.status === 'active', trialRow.status);
check('试用订阅同样生成了扣费流水', Number(db.get('SELECT COUNT(*) AS c FROM transactions WHERE subscription_id = ?', idTrial).c) === 1);
check('转正计数被统计', stat.renewed >= 1, `renewed=${stat.renewed}`);

/* --- 仅提醒 / 暂停 --- */
check('未开启自动续费的订阅不自动记账', Number(db.get('SELECT COUNT(*) AS c FROM transactions WHERE subscription_id = ?', idManual).c) === 0);
check('未开启自动续费的订阅保持原扣费日（等用户确认）',
  db.get('SELECT next_charge_at FROM subscriptions WHERE id = ?', idManual).next_charge_at === shift(-1));
check('未开启自动续费时发送了待确认提醒',
  Number(db.get('SELECT COUNT(*) AS c FROM notifications WHERE body LIKE ?', `%sub-hold:${idManual}:%`).c) > 0);
check('已暂停的订阅不被扣费', Number(db.get('SELECT COUNT(*) AS c FROM transactions WHERE subscription_id = ?', idPaused).c) === 0);

/* --- 补记上限 --- */
const oldCount = Number(db.get('SELECT COUNT(*) AS c FROM transactions WHERE subscription_id = ?', idOld).c);
const oldNext = db.get('SELECT next_charge_at FROM subscriptions WHERE id = ?', idOld).next_charge_at;
check('停机 300 天不产生无限补记（≤6 笔）', oldCount > 0 && oldCount <= 6, `补记 ${oldCount} 笔`);
check('补记后下次扣费日落在未来', oldNext > today, oldNext);

/* --- 幂等 --- */
const afterFirst = Number(db.get('SELECT COUNT(*) AS c FROM transactions').c);
const stat2 = subs.runDue(today);
check('同一天重复执行不再重复扣费', Number(db.get('SELECT COUNT(*) AS c FROM transactions').c) === afterFirst && stat2.charged === 0,
  `charged=${stat2.charged}`);
check('仅提醒订阅不会重复提醒（去重键生效）',
  Number(db.get('SELECT COUNT(*) AS c FROM notifications WHERE body LIKE ?', `%sub-hold:${idManual}:${shift(-1)}%`).c) === 1,
  `${db.get('SELECT COUNT(*) AS c FROM notifications WHERE body LIKE ?', `%sub-hold:${idManual}%`).c} 条`);

/* --- 外币订阅：没有汇率字段就不能按 1:1 记成本位币 --- */
const idUsd = addSub({ name: '美元订阅', amount_cents: 999, currency: 'USD', next_charge_at: shift(10), anchor_day: 15 });
const usdRow = db.get('SELECT * FROM subscriptions WHERE id = ?', idUsd);
let usdErr = null;
try { subs.charge(usdRow, uid, { date: today }); } catch (e) { usdErr = e; }
check('外币订阅手动扣费被拒绝（抛错说明原因）', !!usdErr && /外币/.test(usdErr.message), usdErr ? usdErr.message : '没有抛错');
check('外币订阅扣费失败不产生流水', Number(db.get('SELECT COUNT(*) AS c FROM transactions WHERE subscription_id = ?', idUsd).c) === 0);

const idUsdDue = addSub({ name: '到期美元订阅', amount_cents: 999, currency: 'USD', next_charge_at: shift(-1), anchor_day: 15 });
const usdDueNext = db.get('SELECT next_charge_at FROM subscriptions WHERE id = ?', idUsdDue).next_charge_at;
const statUsd = subs.runDue(today);
check('到期外币订阅不自动入账',
  statUsd.charged === 0 && Number(db.get('SELECT COUNT(*) AS c FROM transactions WHERE subscription_id = ?', idUsdDue).c) === 0,
  `charged=${statUsd.charged}`);
check('到期外币订阅的扣费日不推进', db.get('SELECT next_charge_at FROM subscriptions WHERE id = ?', idUsdDue).next_charge_at === usdDueNext);
check('到期外币订阅恰好生成一条带 sub-fx 键的通知',
  Number(db.get('SELECT COUNT(*) AS c FROM notifications WHERE body LIKE ?', `%sub-fx:${idUsdDue}:${usdDueNext}%`).c) === 1);
subs.runDue(today);
check('外币订阅提醒不重复推送（去重键生效）',
  Number(db.get('SELECT COUNT(*) AS c FROM notifications WHERE body LIKE ?', `%sub-fx:${idUsdDue}:${usdDueNext}%`).c) === 1);

/* --- 提醒 --- */
const idSoon = addSub({ name: '即将扣费的服务', amount_cents: 3000, next_charge_at: shift(2), anchor_day: 12, reminder_days: 3 });
const idFar = addSub({ name: '很久以后才扣', amount_cents: 3000, next_charge_at: shift(40), anchor_day: 12, reminder_days: 3 });
const idTrialSoon = addSub({ name: '试用将结束', amount_cents: 6600, status: 'trial', next_charge_at: shift(2), trial_ends_on: shift(1), anchor_day: 12 });
// 没开自动续费、但也在提醒窗口内：不能发「即将扣费」（到期那天 runDue 会发「到期待确认」，两条互相矛盾）
const idSoonManual = addSub({ name: '手动确认的即将到期', amount_cents: 1200, auto_renew: 0, next_charge_at: shift(2), anchor_day: 12, reminder_days: 3 });
const reminded = subs.checkReminders(today);
check('提醒：扣费前 N 天内会通知', Number(db.get('SELECT COUNT(*) AS c FROM notifications WHERE body LIKE ?', `%sub:${idSoon}:%`).c) > 0, `本次提醒 ${reminded} 条`);
check('提醒：还早的订阅不打扰', Number(db.get('SELECT COUNT(*) AS c FROM notifications WHERE body LIKE ?', `%sub:${idFar}:%`).c) === 0);
check('提醒：没开自动续费的订阅不发「即将扣费」（到期那天另有「到期待确认」）',
  Number(db.get('SELECT COUNT(*) AS c FROM notifications WHERE body LIKE ?', `%sub:${idSoonManual}:%`).c) === 0);
check('提醒：试用即将结束单独提醒（含退订提示）',
  Number(db.get('SELECT COUNT(*) AS c FROM notifications WHERE body LIKE ?', `%subtrial:${idTrialSoon}:%`).c) > 0);
const remindedAgain = subs.checkReminders(today);
check('提醒不会重复轰炸', remindedAgain === 0, `第二次 ${remindedAgain} 条`);

/* --- 去重是通知体系的通用保障：预算预警同样只推一次 --- */
const sched = require('../src/lib/scheduler');
db.run(
  "INSERT INTO budgets (ledger_id, name, scope, period, amount_cents, currency, alert_pct, is_active, created_at) VALUES (?,?,'overall','monthly',?, 'CNY', 50, 1, ?)",
  ledgerId, '去重测试预算', 100, db.nowStr()
);
const alert1 = sched.checkBudgets();
const alert2 = sched.checkBudgets();
check('预算预警重复执行不产生重复通知', alert1 >= 1 && alert2 === 0, `第一次 ${alert1} 条 / 第二次 ${alert2} 条`);

/* --- 周期账单（scheduler.advanceDate）月末锚点：不能跳月 --- */
check('周期账单 每月 31 号：1/31 → 2/28（不再跳到 3/31）',
  sched.advanceDate('2026-01-31', { frequency: 'monthly', day_of_month: 31 }) === '2026-02-28',
  sched.advanceDate('2026-01-31', { frequency: 'monthly', day_of_month: 31 }));
check('周期账单 每月 31 号：2/28 → 3/31（回到锚点）',
  sched.advanceDate('2026-02-28', { frequency: 'monthly', day_of_month: 31 }) === '2026-03-31');
check('周期账单 每月 31 号：4/30 → 5/31',
  sched.advanceDate('2026-04-30', { frequency: 'monthly', day_of_month: 31 }) === '2026-05-31');
check('周期账单 缺省锚点沿用当前日：1/30 → 2/28',
  sched.advanceDate('2026-01-30', { frequency: 'monthly' }) === '2026-02-28');
check('周期账单 每 2 月：1/31 → 3/31',
  sched.advanceDate('2026-01-31', { frequency: 'monthly', day_of_month: 31, interval_n: 2 }) === '2026-03-31');

/* --- 归档账本不再自动扣费 / 不再提醒 --- */
const archivedLedgerId = Number(db.createDefaultLedger(uid, '归档账本'));
const archivedAccountId = Number(db.get('SELECT id FROM accounts WHERE ledger_id = ? LIMIT 1', archivedLedgerId).id);
db.run('UPDATE ledgers SET is_archived = 1 WHERE id = ?', archivedLedgerId);
const idArchDue = addSub({ ledger_id: archivedLedgerId, account_id: archivedAccountId, name: '归档到期订阅', amount_cents: 1500, next_charge_at: shift(-1), anchor_day: 1 });
addSub({ ledger_id: archivedLedgerId, account_id: archivedAccountId, name: '归档即将扣费', amount_cents: 1500, next_charge_at: shift(2), anchor_day: 12, reminder_days: 3 });
const statArchived = subs.runDue(today);
check('归档账本的订阅不被自动扣费',
  Number(db.get('SELECT COUNT(*) AS c FROM transactions WHERE subscription_id = ?', idArchDue).c) === 0 && statArchived.charged === 0,
  `charged=${statArchived.charged}`);
check('归档账本的订阅不发扣费提醒', subs.checkReminders(today) === 0, `提醒 ${subs.checkReminders(today)} 条`);

/* --- 统计与视图 --- */
const sums = subs.overview(ledgerId);
// 合计只算本位币订阅：外币没有汇率折算（FX_UNSUPPORTED 时根本不入账），加进去就是 $15 + ¥15 = 30。
// 本套件的数据本位币固定是 CNY，所以这里直接按 CNY 过滤。
const baseLiveMonthly = sums.live
  .filter((x) => String(x.currency || 'CNY').toUpperCase() === 'CNY')
  .reduce((s, x) => s + Number(x.monthly_cents), 0);
check('月度合计 = 本位币各项月均之和（外币不计入）', sums.monthlyTotal === baseLiveMonthly,
  `${sums.monthlyTotal} vs ${baseLiveMonthly}，外币 ${sums.foreignLiveCount} 项`);
check('年度合计 = 月度合计 × 12（四舍五入）', Math.abs(sums.annualTotal - sums.monthlyTotal * 12) <= sums.live.length, `${sums.annualTotal}`);
// 原来只断言「live 里没有暂停/取消」—— 而 live 本身就是按 active/trial 过滤出来的，等于在断言自己的定义。
// 改成：暂停/取消的订阅确实存在、且月均金额不为 0，而合计只等于在用项之和。
const pausedOrCanceled = sums.items.filter((x) => x.status === 'paused' || x.status === 'canceled');
const pausedMonthly = pausedOrCanceled
  .filter((x) => String(x.currency || 'CNY').toUpperCase() === 'CNY')
  .reduce((s, x) => s + Number(x.monthly_cents), 0);
check('暂停/取消的订阅不计入月度合计（它们确实存在且有金额）',
  pausedOrCanceled.length > 0 && pausedMonthly > 0 && sums.monthlyTotal === baseLiveMonthly
  && !sums.live.some((x) => x.status === 'paused' || x.status === 'canceled'),
  `暂停/取消 ${pausedOrCanceled.length} 项、月均 ${pausedMonthly}；合计 ${sums.monthlyTotal} vs 在用 ${baseLiveMonthly}`);
check('已按状态分组', sums.active.length + sums.trials.length + sums.paused.length + sums.canceled.length === sums.items.length,
  `${sums.active.length}/${sums.trials.length}/${sums.paused.length}/${sums.canceled.length}`);
const soonItem = sums.items.find((x) => x.id === idSoon);
check('展示字段：周期文案 / 状态文案 / 倒计时', soonItem.cycleLabel === '每月' && soonItem.statusLabel === '生效中' && soonItem.dueLabel === '2 天后',
  `${soonItem.cycleLabel} / ${soonItem.statusLabel} / ${soonItem.dueLabel}`);
const history = subs.chargesOf(ledgerId, idActive);
check('可按订阅回查历史扣费流水', history.length === 1 && Number(history[0].amount_base_cents) === 4500, `${history.length} 笔`);

/* --- 余额联动 --- */
db.recalcBalances(ledgerId);
const accBalance = Number(db.get('SELECT balance_cents FROM accounts WHERE id = ?', accountId).balance_cents);
const totalExpense = Number(db.get(
  "SELECT COALESCE(SUM(amount_base_cents),0) AS s FROM transactions WHERE ledger_id = ? AND type = 'expense' AND deleted_at IS NULL", ledgerId
).s);
check('订阅扣费计入账户余额（支出为负）', accBalance === -totalExpense, `余额 ${accBalance} / 累计支出 ${totalExpense}`);
check('订阅流水可通过 source 筛选出一条 SQL 查出来',
  db.all("SELECT id FROM transactions WHERE ledger_id = ? AND source = 'subscription'", ledgerId).length >= 5);

/* --- 积压清单：口径与调度器一致、只读不写、逐期可数 --- */
const backlogLedgerId = Number(db.createDefaultLedger(uid, '积压清单测试'));
const backlogAccountId = Number(db.get('SELECT id FROM accounts WHERE ledger_id = ? LIMIT 1', backlogLedgerId).id);
const firstDue = shift(-40);
const anchorOfFirst = Number(firstDue.slice(8, 10));
const secondDue = subs.advance(firstDue, { cycle: 'monthly', cycle_n: 1, anchor_day: anchorOfFirst });
const thirdDue = subs.advance(secondDue, { cycle: 'monthly', cycle_n: 1, anchor_day: anchorOfFirst });
const dueList = [firstDue, secondDue, thirdDue].filter((d) => d <= today);

const idBacklog = addSub({
  ledger_id: backlogLedgerId, account_id: backlogAccountId, name: '积压清单订阅',
  amount_cents: 1200, next_charge_at: firstDue, anchor_day: anchorOfFirst,
});
const idBacklogFx = addSub({
  ledger_id: backlogLedgerId, account_id: backlogAccountId, name: '积压外币订阅',
  amount_cents: 999, currency: 'USD', next_charge_at: firstDue, anchor_day: anchorOfFirst,
});
const idBacklogFuture = addSub({
  ledger_id: backlogLedgerId, account_id: backlogAccountId, name: '未过期订阅',
  amount_cents: 500, next_charge_at: shift(3), anchor_day: anchorOfFirst,
});
const idBacklogPaused = addSub({
  ledger_id: backlogLedgerId, account_id: backlogAccountId, name: '已暂停的过期订阅',
  amount_cents: 500, status: 'paused', next_charge_at: firstDue, anchor_day: anchorOfFirst,
});

const backlogList = subs.backlog(backlogLedgerId, today);
check('积压清单只列已过期未处理的订阅（到期项 + 外币项）',
  backlogList.length === 2 && backlogList.every((b) => b.id === idBacklog || b.id === idBacklogFx)
  && !backlogList.some((b) => b.id === idBacklogFuture || b.id === idBacklogPaused),
  backlogList.map((b) => `${b.name}×${b.periods}期`).join(' / '));
const backlogItem = backlogList.find((b) => b.id === idBacklog);
check('积压清单的期数按调度器口径逐期推进到今天',
  backlogItem.periods === dueList.length && backlogItem.dueFrom === firstDue && backlogItem.dueTo === dueList[dueList.length - 1],
  `期数 ${backlogItem.periods}（期望 ${dueList.length}），${backlogItem.dueFrom} ~ ${backlogItem.dueTo}`);
check('积压清单带每期金额并说明后台会自动补记',
  backlogItem.amount_cents === 1200 && backlogItem.canCharge === true && /后台会自动补记/.test(backlogItem.autoNote),
  `${backlogItem.amount_cents} 分 / ${backlogItem.autoNote}`);
const backlogFxItem = backlogList.find((b) => b.id === idBacklogFx);
check('外币积压项标明是外币、说明为什么补不了，且不给补记入口',
  backlogFxItem.blocked === 'fx' && backlogFxItem.canCharge === false && backlogFxItem.currency === 'USD'
  && /外币订阅（USD）/.test(backlogFxItem.blockedReason) && /不会按 1:1 折算/.test(backlogFxItem.blockedReason)
  && /后台自动补记会失败/.test(backlogFxItem.blockedReason),
  backlogFxItem.blockedReason);
check('算积压清单不写库、不扣费',
  Number(db.get('SELECT COUNT(*) AS c FROM transactions WHERE ledger_id = ?', backlogLedgerId).c) === 0
  && db.get('SELECT next_charge_at FROM subscriptions WHERE id = ?', idBacklog).next_charge_at === firstDue);

/* 补记一期的语义：按这一期自己的计划日期入账，扣费日只推进一个周期 */
subs.charge(db.get('SELECT * FROM subscriptions WHERE id = ?', idBacklog), uid, { date: firstDue });
const afterOne = db.get('SELECT * FROM subscriptions WHERE id = ?', idBacklog);
check('补记一期：按该期日期入账、扣费日只推进一个周期',
  afterOne.next_charge_at === secondDue
  && db.get('SELECT txn_date FROM transactions WHERE subscription_id = ? ORDER BY id LIMIT 1', idBacklog).txn_date === firstDue
  && subs.dueDates(afterOne, today).length === dueList.length - 1,
  `${afterOne.next_charge_at} / 剩 ${subs.dueDates(afterOne, today).length} 期`);

/* 没有过期项 / 归档账本：清单为空（页面据此整块不显示） */
const cleanLedgerId = Number(db.createDefaultLedger(uid, '无积压账本'));
const cleanAccountId = Number(db.get('SELECT id FROM accounts WHERE ledger_id = ? LIMIT 1', cleanLedgerId).id);
addSub({
  ledger_id: cleanLedgerId, account_id: cleanAccountId, name: '还没到期的订阅',
  amount_cents: 300, next_charge_at: shift(5), anchor_day: anchorOfFirst,
});
check('没有过期项的账本不产生积压清单', subs.backlog(cleanLedgerId, today).length === 0);
check('归档账本不列积压（与调度器口径一致）', subs.backlog(archivedLedgerId, today).length === 0);

/* --- 立即扣费：下一期从库里那一期推进，不是从入账日（原来扣费日未到时推出来还是同一期，调度器到点再扣一次） --- */
{
  const futureDate = shift(40);
  const idFuture = addSub({ name: '未到期的订阅', amount_cents: 3000, next_charge_at: futureDate, anchor_day: Number(futureDate.slice(8, 10)) });
  subs.charge(db.get('SELECT * FROM subscriptions WHERE id = ?', idFuture), uid, { date: today });
  const nextF = db.get('SELECT next_charge_at FROM subscriptions WHERE id = ?', idFuture).next_charge_at;
  check('扣费日未到就「立即扣费」：下一期从库里那一期推进',
    nextF > futureDate, `${futureDate} → ${nextF}`);
  check('立即扣费照样记一笔流水',
    Number(db.get('SELECT COUNT(*) AS c FROM transactions WHERE subscription_id = ?', idFuture).c) === 1);

  const year = Number(today.slice(0, 4)) + 1;
  const idYearly = addSub({
    name: '年付订阅', amount_cents: 12000, cycle: 'yearly', anchor_month: 6, anchor_day: 15, next_charge_at: `${year}-06-15`,
  });
  subs.charge(db.get('SELECT * FROM subscriptions WHERE id = ?', idYearly), uid, { date: today });
  const nextY = db.get('SELECT next_charge_at FROM subscriptions WHERE id = ?', idYearly).next_charge_at;
  check('年付订阅立即扣费后仍落在锚点月份（原来会漂到入账日所在的月）', nextY.endsWith('-06-15'), nextY);
}

/* --- 编辑时把扣费日原样提交回来：值没变就不写这一列，积压的期数不被推走 --- */
{
  const backlogDate = shift(-40);
  const idBacklog = addSub({ name: '积压的订阅', amount_cents: 1500, next_charge_at: backlogDate, anchor_day: 1 });
  subs.updateSubscription(ledgerId, idBacklog, { next_charge_at: backlogDate }, uid);
  const after = db.get('SELECT next_charge_at FROM subscriptions WHERE id = ?', idBacklog).next_charge_at;
  check('编辑订阅时扣费日原样提交回来：积压的期数不被推走（原来会被顺延到未来）',
    after === backlogDate, `${backlogDate} → ${after}`);
  const futureDate = shift(30);
  subs.updateSubscription(ledgerId, idBacklog, { next_charge_at: futureDate }, uid);
  const after2 = db.get('SELECT next_charge_at FROM subscriptions WHERE id = ?', idBacklog).next_charge_at;
  check('编辑订阅时真的改了扣费日：按新值写', after2 === futureDate, `${futureDate} → ${after2}`);
}

/* ============================ B. HTTP 端到端 ============================ */

const BASE = 'http://127.0.0.1:8099';
let cookie = '';
async function req(method, p, { form, headers = {} } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  if (form) h['content-type'] = 'application/x-www-form-urlencoded';
  const res = await fetch(BASE + p, {
    method, headers: h,
    body: form ? new URLSearchParams(form).toString() : undefined,
    redirect: 'manual',
  });
  const sc = res.headers.getSetCookie?.() || [];
  if (sc.length) cookie = sc.map((c) => c.split(';')[0]).join('; ');
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, text: buf.toString('utf8') };
}
const csrfOf = (html) => (html.match(/name="_csrf"\s+value="([^"]+)"/) || [])[1];

(async () => {
  console.log('\n=== B. 订阅扣费（HTTP 端到端 8099）===\n');
  let up = true;
  try { await fetch(BASE + '/login'); } catch { up = false; }
  if (!up) {
    console.log('  SKIP  8099 未启动，跳过 HTTP 段。请先：PORT=8099 HOST=127.0.0.1 DATA_DIR=<repo>/data-verify node server.js');
    console.log(`\n结果：${pass} 通过 / ${fail} 失败（未含 HTTP 段）\n`);
    cleanupSubDataDir();
    // 退出码 2：HTTP 段整段没跑不能算通过（跑批只认退出码，0 会被标成 GREEN）
    process.exit(fail ? 1 : 2);
  }

  let r = await req('GET', '/login');
  const login = await req('POST', '/login', { form: { _csrf: csrfOf(r.text), username: ADMIN_USER, password: ADMIN_PW } });
  // 登录失败必须立刻终止：否则后面几十条断言会连着假红，看不出真问题
  check('管理员登录', login.status === 302, `HTTP ${login.status}`);
  if (login.status !== 302) process.exit(1);

  /* 未登录不可见 */
  const savedCookie = cookie; cookie = '';
  const anon = await req('GET', '/subscriptions');
  check('未登录访问订阅页被重定向', anon.status === 302, `HTTP ${anon.status}`);
  cookie = savedCookie;

  /* 列表页骨架 */
  r = await req('GET', '/subscriptions');
  check('订阅页 200', r.status === 200, `HTTP ${r.status}`);
  check('订阅页含统计口径说明（每月固定支出 / 每年合计）',
    r.text.includes('每月固定支出') && r.text.includes('每年合计'));
  check('订阅页含常用服务快选', r.text.includes('sub-preset') && r.text.includes('Netflix'));
  check('侧边栏出现「订阅扣费」入口', r.text.includes('href="/subscriptions"'));
  const csrf = csrfOf(r.text);
  // 页面里第一个可选的扣费账户：上面那个 accountId 属于进程内自建的账本，不能拿来给 HTTP 用
  const httpAccountId = (r.text.match(/<select name="account_id"[\s\S]*?<option value="(\d+)"/) || [])[1];

  /* 新建：年付订阅（月均应被摊平）。扣费日取一年后的今天，避免写死的日期过期后被顺延 */
  const yearlyDate = shift(365);
  const created = await req('POST', '/subscriptions', { form: {
    _csrf: csrf, name: 'Adobe 全家桶', icon: '🎨', plan: '摄影计划', amount: '888.00', currency: 'CNY',
    cycle: 'yearly', cycle_n: '1', anchor_month: '11', anchor_day: '20', next_charge_at: yearlyDate,
    status: 'active', reminder_days: '5', auto_renew: '1', account_id: httpAccountId, note: '年付比月付便宜',
  } });
  check('新建年付订阅', created.status === 302, `HTTP ${created.status}`);
  r = await req('GET', '/subscriptions');
  check('列表出现新订阅', r.text.includes('Adobe 全家桶'));
  check('年付按 1/12 摊平显示月均', r.text.includes('月均') && /74\.00/.test(r.text), '期望月均 ¥74.00');
  check('展示「每年 / 年付月份」信息', r.text.includes(yearlyDate));
  const idAdobe = (r.text.match(/\/subscriptions\/(\d+)\/charge/) || [])[1];

  /* 外币订阅不进本位币合计：直接相加会把 $15 和 ¥15 加成 30，卡片上还没有任何币种提示 */
  {
    const fxCreated = await req('POST', '/subscriptions', { form: {
      _csrf: csrf, name: '外币回归订阅', icon: '💵', amount: '15.00', currency: 'USD',
      cycle: 'monthly', cycle_n: '1', anchor_day: '1', next_charge_at: shift(30),
      status: 'active', reminder_days: '5', auto_renew: '1', account_id: httpAccountId,
    } });
    check('（前置）外币订阅建得出来', fxCreated.status === 302, `HTTP ${fxCreated.status}`);
    const fxPage = await req('GET', '/subscriptions');
    check('外币订阅不计入本位币合计，并说明有几项没算进去',
      /另有\s*\d+\s*项外币订阅未计入/.test(fxPage.text) && fxPage.text.includes('外币回归订阅'),
      (fxPage.text.match(/另有[^<]{0,40}外币订阅未计入/) || ['没出现提示'])[0]);
  }
  check('取到订阅 id', !!idAdobe, String(idAdobe));

  /* 编辑表单：引用了已停用账户时要有「（当前值）」兜底选项 —— 原来下拉里没有它，保存后账户被静默换掉 */
  if (idAdobe && httpAccountId) {
    const accPage = await req('GET', '/accounts');
    const accCsrf = csrfOf(accPage.text);
    await req('POST', `/accounts/${httpAccountId}/archive`, { form: { _csrf: accCsrf } });
    const editArchived = await req('GET', `/subscriptions/${idAdobe}/edit`);
    check('引用了已停用账户的订阅，编辑页给出「（当前值）」兜底选项',
      editArchived.status === 200 && editArchived.text.includes('（当前值）'), `HTTP ${editArchived.status}`);
    await req('POST', `/accounts/${httpAccountId}/archive`, { form: { _csrf: accCsrf } });
    const editBack = await req('GET', `/subscriptions/${idAdobe}/edit`);
    check('账户恢复后兜底选项消失', editBack.status === 200 && !editBack.text.includes('（当前值）'), `HTTP ${editBack.status}`);
  }

  /* 新建：月付订阅 + 试用 */
  r = await req('GET', '/subscriptions');
  await req('POST', '/subscriptions', { form: {
    _csrf: csrfOf(r.text), name: 'Spotify', icon: '🎵', amount: '15.00', currency: 'CNY',
    cycle: 'monthly', cycle_n: '1', anchor_day: '8', status: 'trial',
    trial_ends_on: shift(1), reminder_days: '3', auto_renew: '1', account_id: httpAccountId,
  } });
  r = await req('GET', '/subscriptions');
  check('试用中的订阅单独分组展示', r.text.includes('试用中（1）'), '期望「试用中（1）」分组标题');
  check('试用状态 chip 展示', r.text.includes('试用至'));

  /* 金额/名称为空应被拒 */
  r = await req('GET', '/subscriptions');
  // 成功和失败都是 302，只看状态码等于没断言：要比对列表里的订阅条数有没有变多
  const countSubs = (html) => (html.match(/\/subscriptions\/\d+\/charge/g) || []).length;
  const beforeBad = countSubs(r.text);
  const bad = await req('POST', '/subscriptions', { form: { _csrf: csrfOf(r.text), name: '', amount: '10' } });
  // 校验失败现在原地 400 重渲染（把填好的值留在表单里），不再是 302 跳走
  check('缺名称时拒绝创建（400 重渲染）', bad.status === 400 && /名称/.test(bad.text), `HTTP ${bad.status}`);
  r = await req('GET', '/subscriptions');
  check('缺名称的请求没有新建出订阅', countSubs(r.text) === beforeBad, `${beforeBad} → ${countSubs(r.text)}`);

  /* 立即扣费 */
  r = await req('GET', '/subscriptions');
  const charge = await req('POST', `/subscriptions/${idAdobe}/charge`, { form: { _csrf: csrfOf(r.text) } });
  check('立即扣费返回 302', charge.status === 302, `HTTP ${charge.status}`);
  r = await req('GET', `/transactions?source=subscription`);
  check('明细页「订阅」筛选能看到该笔（带订阅角标）',
    r.text.includes('Adobe 全家桶') && r.text.includes('>订阅</span>'), '期望出现商户名与订阅角标');
  const otherSource = await req('GET', '/transactions?source=import');
  check('换成其他来源筛选则不出现', !otherSource.text.includes('Adobe 全家桶'));
  const charged = await req('GET', `/subscriptions/${idAdobe}/edit`);
  check('编辑页显示历史扣费记录', charged.text.includes('历史扣费记录') && charged.text.includes('订阅扣费'));
  check('编辑页表单带出原值（套餐 / 备注）', charged.text.includes('摄影计划') && charged.text.includes('年付比月付便宜'));

  /* 外币订阅：立即扣费必须被拒绝，不能按 1:1 记成本位币 */
  r = await req('GET', '/subscriptions');
  await req('POST', '/subscriptions', { form: {
    _csrf: csrfOf(r.text), name: '美元云服务', icon: '☁️', amount: '9.99', currency: 'USD',
    cycle: 'monthly', cycle_n: '1', anchor_day: '15', next_charge_at: shift(30),
    status: 'active', reminder_days: '3', auto_renew: '1', account_id: httpAccountId,
  } });
  r = await req('GET', '/subscriptions');
  // 从卡片自带的删除表单里取 id：名字前面可能夹着新建成功的提示文案，不能直接往后找
  const idUsdHttp = (r.text.match(/action="\/subscriptions\/(\d+)\/delete"[^>]*data-confirm="删除订阅「美元云服务」/) || [])[1];
  check('取到外币订阅 id', !!idUsdHttp, String(idUsdHttp));
  const usdCharge = await req('POST', `/subscriptions/${idUsdHttp}/charge`, { form: { _csrf: csrfOf(r.text) } });
  check('外币订阅「立即扣费」返回 302', usdCharge.status === 302, `HTTP ${usdCharge.status}`);
  const usdFlash = await req('GET', '/subscriptions');
  check('外币订阅扣费失败给出原因提示', usdFlash.text.includes('无法按本位币'));
  const usdEdit = await req('GET', `/subscriptions/${idUsdHttp}/edit`);
  const usdTxns = await req('GET', '/transactions?source=subscription');
  check('外币订阅扣费失败不产生流水',
    !usdEdit.text.includes('订阅扣费 · 美元云服务') && !usdTxns.text.includes('美元云服务'));

  /* 跳过本期 */
  const nextBefore = (charged.text.match(/name="next_charge_at" value="([^"]+)"/) || [])[1];
  r = await req('GET', '/subscriptions');
  const skip = await req('POST', `/subscriptions/${idAdobe}/skip`, { form: { _csrf: csrfOf(r.text) } });
  check('跳过本期返回 302', skip.status === 302, `HTTP ${skip.status}`);
  const afterSkip = await req('GET', `/subscriptions/${idAdobe}/edit`);
  const nextAfter = (afterSkip.text.match(/name="next_charge_at" value="([^"]+)"/) || [])[1];
  check('跳过本期后扣费日顺延（+1 年）', nextBefore && nextAfter && nextAfter > nextBefore, `${nextBefore} → ${nextAfter}`);

  /* 暂停 / 恢复 */
  r = await req('GET', '/subscriptions');
  await req('POST', `/subscriptions/${idAdobe}/toggle`, { form: { _csrf: csrfOf(r.text) } });
  r = await req('GET', '/subscriptions');
  check('暂停后进入「已暂停」分组', r.text.includes('已暂停（1）'), '期望「已暂停（1）」');
  const pausedEdit = await req('GET', `/subscriptions/${idAdobe}/edit`);
  check('暂停状态写库', /<option value="paused" selected>/.test(pausedEdit.text));
  r = await req('GET', '/subscriptions');
  await req('POST', `/subscriptions/${idAdobe}/toggle`, { form: { _csrf: csrfOf(r.text) } });
  const resumed = await req('GET', `/subscriptions/${idAdobe}/edit`);
  check('恢复订阅后状态回到生效中', /<option value="active" selected>/.test(resumed.text));

  /* 取消（保留历史） */
  r = await req('GET', '/subscriptions');
  await req('POST', `/subscriptions/${idAdobe}/cancel`, { form: { _csrf: csrfOf(r.text) } });
  r = await req('GET', '/subscriptions');
  check('取消后进入「已取消」分组', r.text.includes('已取消（1）'), '期望「已取消（1）」');
  check('取消后仍保留历史扣费可查', (await req('GET', `/subscriptions/${idAdobe}/edit`)).text.includes('订阅扣费'));

  // 编辑已取消的订阅：状态不能被悄悄改回生效（旧代码只认 trial/active/paused，提交 canceled 会被当成 active 写回）
  const editForm = {
    name: 'Adobe 全家桶', icon: '🎨', plan: '摄影计划', amount: '888.00', currency: 'CNY',
    cycle: 'yearly', cycle_n: '1', anchor_month: '11', anchor_day: '20', next_charge_at: yearlyDate,
    reminder_days: '5', auto_renew: '1', account_id: httpAccountId, note: '年付比月付便宜',
  };
  r = await req('GET', `/subscriptions/${idAdobe}/edit`);
  const editCanceled = await req('POST', `/subscriptions/${idAdobe}`, { form: { _csrf: csrfOf(r.text), ...editForm, status: 'canceled' } });
  r = await req('GET', '/subscriptions');
  check('编辑已取消的订阅（提交 canceled）：更新成功且仍是「已取消」',
    editCanceled.status === 302 && r.text.includes('订阅已更新') && r.text.includes('已取消（1）'),
    `HTTP ${editCanceled.status} / 期望「已取消（1）」`);
  // 编辑时没提交 status：保留原值（原来缺省成 active，只改个备注就把已取消的订阅改回生效、重新进扣费调度）
  r = await req('GET', `/subscriptions/${idAdobe}/edit`);
  const editNoStatus = await req('POST', `/subscriptions/${idAdobe}`, { form: { _csrf: csrfOf(r.text), ...editForm } });
  r = await req('GET', '/subscriptions');
  check('编辑时没提交 status：更新成功且保留「已取消」（不被写回生效）',
    editNoStatus.status === 302 && r.text.includes('订阅已更新') && r.text.includes('已取消（1）'),
    `HTTP ${editNoStatus.status} / 期望「已取消（1）」`);

  /* 统计卡数值 */
  r = await req('GET', '/subscriptions');
  check('统计卡包含每月/每年合计与本月待扣',
    r.text.includes('每月固定支出') && r.text.includes('每年合计') && r.text.includes('本月待扣'));

  /* 总览卡 */
  r = await req('GET', '/');
  check('总览页出现「订阅扣费」卡片', r.text.includes('订阅扣费') && r.text.includes('每月固定支出'));

  /* 校验失败分支 */
  r = await req('GET', '/subscriptions');
  const beforeNotFound = await req('GET', '/transactions?source=subscription');
  const txnCount = (html) => (html.match(/data-del-txn="/g) || []).length;
  const beforeTxn = txnCount(beforeNotFound.text);
  const notFound = await req('POST', '/subscriptions/999999/charge', { form: { _csrf: csrfOf(r.text) } });
  check('对不存在的订阅扣费返回 302（带错误提示）', notFound.status === 302, `HTTP ${notFound.status}`);
  const afterNotFound = await req('GET', '/transactions?source=subscription');
  check('对不存在的订阅扣费没有产生流水', txnCount(afterNotFound.text) === beforeTxn, `${beforeTxn} → ${txnCount(afterNotFound.text)}`);

  /* 删除 */
  r = await req('GET', '/subscriptions');
  const del = await req('POST', `/subscriptions/${idAdobe}/delete`, { form: { _csrf: csrfOf(r.text) } });
  check('删除订阅返回 302', del.status === 302, `HTTP ${del.status}`);
  r = await req('GET', '/subscriptions');
  check('删除后该订阅的操作入口消失（不再出现在列表）', !r.text.includes(`/subscriptions/${idAdobe}/charge`));
  const txnStill = await req('GET', '/transactions?source=subscription');
  check('删除订阅不影响已生成的流水', txnStill.text.includes('Adobe 全家桶'));

  /* ---------------- 积压清单：订阅页 ---------------- */
  // 走到这里还没有任何过期订阅：整块不该出现
  r = await req('GET', '/subscriptions');
  check('没有过期项时订阅页不显示积压清单',
    !r.text.includes('id="sub-backlog"') && !r.text.includes('项已过期未处理'));

  // 扣费日 = 今天：按调度器口径（next_charge_at <= 今天）就是「已过期 1 期」
  const anchorToday = String(Number(today.slice(8, 10)));
  const csrfBacklog = csrfOf(r.text);
  await req('POST', '/subscriptions', { form: {
    _csrf: csrfBacklog, name: '积压测试订阅', icon: '🧾', amount: '12.00', currency: 'CNY',
    cycle: 'monthly', cycle_n: '1', anchor_day: anchorToday, next_charge_at: today,
    status: 'active', reminder_days: '3', auto_renew: '1', account_id: httpAccountId,
  } });
  await req('POST', '/subscriptions', { form: {
    _csrf: csrfBacklog, name: '积压外币订阅', icon: '💵', amount: '9.99', currency: 'USD',
    cycle: 'monthly', cycle_n: '1', anchor_day: anchorToday, next_charge_at: today,
    status: 'active', reminder_days: '3', auto_renew: '1', account_id: httpAccountId,
  } });

  r = await req('GET', '/subscriptions');
  const subBlock = r.text.includes('id="sub-backlog"') ? r.text.slice(r.text.indexOf('id="sub-backlog"')) : '';
  check('有过期项时订阅页顶部出现积压清单（条数正确）',
    !!subBlock && subBlock.includes('有 2 项已过期未处理'), subBlock ? '已出现' : '整块缺失');
  check('清单列出名称、过期日、已过期期数与每期金额',
    subBlock.includes('积压测试订阅') && subBlock.includes(`过期日 ${today}`)
    && subBlock.includes('已过期 1 期') && subBlock.includes('12.00'));
  check('清单说明后台也会自动补记',
    subBlock.includes('后台定时任务也会自动补记') && subBlock.includes('一次最多补 6 期'));
  check('外币积压项标明是外币并说明为什么补不了',
    subBlock.includes('外币 USD') && subBlock.includes('外币订阅（USD）')
    && subBlock.includes('不会按 1:1 折算') && subBlock.includes('后台自动补记会失败'));
  check('外币积压项不给「补记一期」入口（只有本位币那项有）',
    (subBlock.match(/>补记一期</g) || []).length === 1);

  const idBacklogHttp = (subBlock.match(/action="\/subscriptions\/(\d+)\/charge"/) || [])[1];
  const dueDateHttp = (subBlock.match(/name="date" value="([^"]+)"/) || [])[1];
  check('清单里的「补记一期」走现有立即扣费路由，并带上最早那期的日期',
    !!idBacklogHttp && dueDateHttp === today && subBlock.includes(`/subscriptions/${idBacklogHttp}/charge`),
    `${idBacklogHttp} / ${dueDateHttp}`);

  const catchUp = await req('POST', `/subscriptions/${idBacklogHttp}/charge`, { form: { _csrf: csrfOf(r.text), date: dueDateHttp } });
  check('手动补记一期返回 302', catchUp.status === 302, `HTTP ${catchUp.status}`);
  r = await req('GET', '/subscriptions');
  check('补记后提示补的是哪一期、积压是否清空',
    r.text.includes(`已补记 ${today} 这一期`) && r.text.includes('积压已清空'));
  const backlogEdit = await req('GET', `/subscriptions/${idBacklogHttp}/edit`);
  const nextAfterCatch = (backlogEdit.text.match(/name="next_charge_at" value="([^"]+)"/) || [])[1];
  check('补记一期只推进一个周期（扣费日落到下个周期）',
    !!nextAfterCatch && nextAfterCatch > today, nextAfterCatch);
  const subTxnsAfter = await req('GET', '/transactions?source=subscription');
  check('补记的流水按该期自己的计划日期入账',
    backlogEdit.text.includes('历史扣费记录') && backlogEdit.text.includes(today)
    && subTxnsAfter.text.includes('积压测试订阅'));

  // 页面过期后的补记请求：后台可能已经自动补记过，按旧日期补会重复扣一期
  const beforeStale = txnCount((await req('GET', '/transactions?source=subscription')).text);
  const stale = await req('POST', `/subscriptions/${idBacklogHttp}/charge`, { form: { _csrf: csrfOf(r.text), date: shift(-1) } });
  const stalePage = await req('GET', '/subscriptions');
  const afterStale = txnCount((await req('GET', '/transactions?source=subscription')).text);
  check('带旧日期的补记请求被拒绝：提示刷新、不重复入账',
    stale.status === 302 && stalePage.text.includes('扣费日已经变了') && afterStale === beforeStale,
    `HTTP ${stale.status} / 流水 ${beforeStale} → ${afterStale}`);

  /* ---------------- 积压清单：周期账单页 ---------------- */
  r = await req('GET', '/recurring');
  check('没有过期规则时周期账单页不显示积压清单', !r.text.includes('id="rec-backlog"'));
  await req('POST', '/recurring', { form: {
    _csrf: csrfOf(r.text), name: '积压测试账单', item_type: 'expense', item_amount: '88.00',
    item_account_id: httpAccountId, frequency: 'monthly', interval_n: '1',
    next_run_at: today, auto_post: '1',
  } });
  r = await req('GET', '/recurring');
  const recBlock = r.text.includes('id="rec-backlog"') ? r.text.slice(r.text.indexOf('id="rec-backlog"')) : '';
  check('有过期规则时周期账单页顶部出现积压清单（名称 / 过期日 / 期数 / 每期金额）',
    !!recBlock && recBlock.includes('有 1 项已过期未处理') && recBlock.includes('积压测试账单')
    && recBlock.includes(`过期日 ${today}`) && recBlock.includes('已过期 1 期') && recBlock.includes('88.00'));
  check('周期账单清单说明后台也会自动补记', recBlock.includes('后台定时任务也会自动补记'));

  const idRecHttp = (recBlock.match(/action="\/recurring\/(\d+)\/run"/) || [])[1];
  const recPeriod = (recBlock.match(/name="period" value="([^"]+)"/) || [])[1];
  const recRun = await req('POST', `/recurring/${idRecHttp}/run`, { form: { _csrf: csrfOf(r.text), period: recPeriod } });
  r = await req('GET', '/recurring');
  check('周期账单「补记一期」走现有立即记账路由，入账后积压清空',
    recRun.status === 302 && r.text.includes(`已补记 ${today} 这一期`) && r.text.includes('积压已清空')
    && !r.text.includes('id="rec-backlog"'), `HTTP ${recRun.status}`);

  const recStale = await req('POST', `/recurring/${idRecHttp}/run`, { form: { _csrf: csrfOf(r.text), period: shift(-1) } });
  r = await req('GET', '/recurring');
  check('带旧日期的周期账单补记请求被拒绝', recStale.status === 302 && r.text.includes('积压已经变了'), `HTTP ${recStale.status}`);

  /* 「立即扣费」防重入：页面带上的扣费日与库里不一致就拒绝（重放 / 后退重提 / 两个标签页各点一次） */
  {
    // 全程只看页面：这个套件的测试进程库（src/db）与服务进程不是同一份数据，按库筛订阅会挑错。
    // 先建一条本位币订阅，再按名字从页面上定位它自己的「立即扣费」表单（同一个小块内取 id 与 expect_next）。
    await req('POST', '/subscriptions', { form: {
      _csrf: csrf, name: '防重入回归订阅', icon: '🧪', amount: '9.90', currency: 'CNY', cycle: 'monthly', cycle_n: '1',
      anchor_day: '1', next_charge_at: shift(30), status: 'active', reminder_days: '5', auto_renew: '1', account_id: httpAccountId,
    } });
    r = await req('GET', '/subscriptions');
    const m = r.text.match(
      /action="\/subscriptions\/(\d+)\/charge"[^>]*data-confirm="[^"]*防重入回归订阅[^"]*"[\s\S]{0,400}?name="expect_next" value="([^"]*)"/
    );
    const subId = m ? Number(m[1]) : null;
    const expectNext = m ? m[2] : null;
    check('（前置）建出本位币订阅，且页面上的「立即扣费」带上了当前扣费日', !!subId && !!expectNext, `${subId} / ${expectNext}`);
    if (subId && expectNext) {
      const csrfNow = csrfOf(r.text);
      const flashOf = (html) => (html.match(/class="flash[^"]*"[\s\S]{0,160}/) || [''])[0].replace(/\s+/g, ' ');
      const first = await req('POST', `/subscriptions/${subId}/charge`, { form: { _csrf: csrfNow, expect_next: expectNext } });
      const afterFirst = await req('GET', '/subscriptions');
      check('首次「立即扣费」成功（没有报错）',
        first.status === 302 && !/flash error/.test(flashOf(afterFirst.text)),
        `HTTP ${first.status} ${flashOf(afterFirst.text).slice(0, 140)}`);
      // 重放同一个请求：库里扣费日已经推进，页面带的还是旧值
      await req('POST', `/subscriptions/${subId}/charge`, { form: { _csrf: csrfNow, expect_next: expectNext } });
      const afterReplay = await req('GET', '/subscriptions');
      const f2 = flashOf(afterReplay.text);
      check('重放同一个「立即扣费」请求被拒绝，不会连扣两期',
        /flash error/.test(f2) && /扣费日已经变了/.test(f2), f2.slice(0, 140));
    }
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
  cleanupSubDataDir();
  process.exit(fail ? 1 : 0);
})();
