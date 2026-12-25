'use strict';
/**
 * 外键自检（独立运行，不在 run-all.js 的 SUITES 里，由主控决定要不要纳入）：
 *
 *   node test/verify-fk.js                 # 系统临时目录起一个全新的库：跑迁移 + 断言 CASCADE / RESTRICT / SET NULL + 幂等
 *   node test/verify-fk.js --keep          # 同上，但保留临时库目录
 *   DATA_DIR=<目录> node test/verify-fk.js --report
 *                                           # 只跑迁移并打印 foreign_key_check / foreign_key_list / 迁移前后数据对比
 *                                           # （验存量库拷本用：拷本放在系统临时目录，别对线上库跑）
 *
 * 不起 HTTP 服务、不碰仓库里的 data 目录。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const REPORT_ONLY = process.argv.includes('--report');
const KEEP = process.argv.includes('--keep');

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}${detail ? '  — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}  — ${detail}`); }
  return !!ok;
}

/** 跑一个应当被外键拦住的写操作；返回 true 表示确实抛了外键约束错 */
function blocked(fn) {
  try { fn(); return false; } catch (e) { return /FOREIGN KEY constraint failed/i.test(String(e.message)); }
}

/**
 * 迁移前后各表的行数、业务主键值合计与自增水位（用来证明重建没丢数据）。
 * rowid 只有在「单列 INTEGER 主键」时才是业务 id；TEXT / 复合主键的表里它只是内部行号，
 * 重建表会重新编号（应用里没有任何地方用 rowid），所以这类表只比行数。
 */
function snapshot(dbFile) {
  const con = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const out = { tables: {}, seq: {}, version: 0 };
    const tables = con.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    for (const t of tables) {
      const info = con.prepare(`PRAGMA table_info("${t.name}")`).all();
      const pk = info.filter((c) => Number(c.pk) > 0);
      const alias = pk.length === 1 && String(pk[0].type).toUpperCase() === 'INTEGER';
      const r = con.prepare(
        `SELECT COUNT(*) AS c${alias ? ', COALESCE(SUM(rowid),0) AS s, COALESCE(MAX(rowid),0) AS m' : ''} FROM "${t.name}"`
      ).get();
      out.tables[t.name] = { rows: Number(r.c), ...(alias ? { idSum: Number(r.s), idMax: Number(r.m) } : {}) };
    }
    for (const r of con.prepare('SELECT name, seq FROM sqlite_sequence').all()) out.seq[r.name] = Number(r.seq);
    out.version = Number(con.prepare('PRAGMA user_version').get().user_version);
    return out;
  } finally { con.close(); }
}

/** 对比两份快照：行数 / 业务主键值 / 自增水位必须一致；少掉的表与版本号变化只作说明 */
function diffSnapshots(before, after) {
  const problems = [];
  const notes = [];
  for (const [name, b] of Object.entries(before.tables)) {
    const a = after.tables[name];
    if (!a) { notes.push(`表 ${name} 迁移后不存在（迁移前 ${b.rows} 行）`); continue; }
    if (a.rows !== b.rows) problems.push(`${name} 行数 ${b.rows} → ${a.rows}`);
    if (b.idSum !== undefined && (a.idSum !== b.idSum || a.idMax !== b.idMax)) {
      problems.push(`${name} 主键值变了（合计 ${b.idSum} / 最大 ${b.idMax} → ${a.idSum} / ${a.idMax}）`);
    }
  }
  for (const name of Object.keys(after.tables)) if (!before.tables[name]) problems.push(`迁移后多出表 ${name}`);
  for (const [name, seq] of Object.entries(before.seq)) {
    if (!after.tables[name]) continue; // 表本身没了（见上面的说明），它的水位自然也不存在
    if (after.seq[name] !== seq) problems.push(`自增水位 ${name} ${seq} → ${after.seq[name]}`);
  }
  notes.push(`user_version ${before.version} → ${after.version}`);
  return { problems, notes };
}

let dbRef = null;

async function main() {
  const ownDir = !process.env.DATA_DIR;
  const dataDir = ownDir
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'hl-fk-'))
    : path.resolve(process.env.DATA_DIR);
  process.env.DATA_DIR = dataDir;
  const dbFile = path.join(dataDir, 'homeledger.db');
  console.log(`\n=== 外键自检（DATA_DIR=${dataDir}）===\n`);
  if (ownDir && !KEEP) {
    // Windows 上文件被连接占着就删不掉：先关连接再删目录
    process.on('exit', () => {
      try { if (dbRef) dbRef.db.close(); } catch { /* ignore */ }
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
  }

  // 迁移前先留一份快照：只有「已经存在的库」才有可比性（全新库是 require 时才建表的）
  const hadDb = fs.existsSync(dbFile);
  const before = hadDb ? snapshot(dbFile) : null;

  const db = require('../src/db');
  dbRef = db;
  db.init();
  const { run, get, all, nowStr, FOREIGN_KEYS } = db;

  if (REPORT_ONLY) {
    const violations = all('PRAGMA foreign_key_check');
    check('迁移后 foreign_key_check 为空', violations.length === 0, JSON.stringify(violations).slice(0, 300));
    const perTable = {};
    for (const [table] of FOREIGN_KEYS) {
      perTable[table] = (perTable[table] || 0) + 1;
    }
    const missing = [];
    for (const [table, column, parent, onDelete] of FOREIGN_KEYS) {
      const hit = all(`PRAGMA foreign_key_list(${table})`).find((r) => r.from === column && r.table === parent);
      if (!hit || String(hit.on_delete).toUpperCase() !== onDelete) missing.push(`${table}.${column}→${parent}`);
    }
    check(`清单里的 ${FOREIGN_KEYS.length} 条外键全部建出`, missing.length === 0, missing.join('、'));
    console.log('\n  各表外键条数：');
    for (const [t, n] of Object.entries(perTable)) console.log(`    ${t.padEnd(18)} ${n}`);
    console.log(`\n  user_version = ${Number(get('PRAGMA user_version').user_version)}`);
    if (before) {
      const after = snapshot(dbFile);
      const { problems, notes } = diffSnapshots(before, after);
      check('迁移前后：各表行数 / 业务主键值 / 自增水位都没变', problems.length === 0, problems.join('；'));
      console.log(`  说明：${notes.join('；')}`);
    } else {
      console.log('  （库里原本没有 homeledger.db：这是全新库，无迁移前后对比）');
    }
    process.exit(fail ? 1 : 0);
  }

  /* --------------------------- 外键确实建出来了 --------------------------- */
  const missing = [];
  for (const [table, column, parent, onDelete] of FOREIGN_KEYS) {
    const hit = all(`PRAGMA foreign_key_list(${table})`).find((r) => r.from === column && r.table === parent);
    if (!hit) missing.push(`${table}.${column}→${parent}（缺失）`);
    else if (String(hit.on_delete).toUpperCase() !== onDelete) missing.push(`${table}.${column} 策略 ${hit.on_delete} ≠ ${onDelete}`);
  }
  check(`清单里的 ${FOREIGN_KEYS.length} 条外键全部建出且策略一致`, missing.length === 0, missing.join('、'));
  check('启动后 foreign_key_check 为空', all('PRAGMA foreign_key_check').length === 0);
  check('foreign_keys 开关是打开的', Number(get('PRAGMA foreign_keys').foreign_keys) === 1);

  /* ------------------------------ 造数据 ------------------------------ */
  const mkUser = (name) => Number(run(
    'INSERT INTO users (username, password_hash, display_name, avatar_color, is_admin, created_at) VALUES (?,?,?,?,0,?)',
    name, 'x', name, '#4f7cff', nowStr()
  ).lastInsertRowid);
  const mkLedger = (name, owner) => Number(run(
    'INSERT INTO ledgers (name, kind, currency, icon, color, owner_id, created_at) VALUES (?,?,?,?,?,?,?)',
    name, 'personal', 'CNY', '📒', '#4f7cff', owner, nowStr()
  ).lastInsertRowid);

  const ua = mkUser('fk_a');
  const ub = mkUser('fk_b');
  const L1 = mkLedger('账本A', ua);
  const L2 = mkLedger('账本B', ub);
  run('INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES (?,?,?,?)', L1, ua, 'owner', nowStr());
  run('INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES (?,?,?,?)', L2, ub, 'owner', nowStr());

  const acc = Number(run(
    `INSERT INTO accounts (ledger_id, name, type, icon, currency, initial_cents, balance_cents, created_at)
     VALUES (?,?,?,?,?,0,0,?)`, L1, '现金', 'cash', '💵', 'CNY', nowStr()
  ).lastInsertRowid);
  const cat = Number(run(
    'INSERT INTO categories (ledger_id, name, kind, parent_id, icon, color, is_system, sort_order) VALUES (?,?,?,NULL,?,?,0,0)',
    L1, '自建分类', 'expense', '🏷️', '#8c8c8c'
  ).lastInsertRowid);
  // 父分类 → 子分类：只用来验 parent_id 的 CASCADE，别让预算 / 订阅引用它（那会被 RESTRICT 拦住）
  const catParent = Number(run(
    'INSERT INTO categories (ledger_id, name, kind, parent_id, icon, color, is_system, sort_order) VALUES (?,?,?,NULL,?,?,0,0)',
    L1, '父分类', 'expense', '📁', '#8c8c8c'
  ).lastInsertRowid);
  const catChild = Number(run(
    'INSERT INTO categories (ledger_id, name, kind, parent_id, icon, color, is_system, sort_order) VALUES (?,?,?,?,?,?,0,0)',
    L1, '子分类', 'expense', catParent, '📄', '#8c8c8c'
  ).lastInsertRowid);
  const tag = Number(run('INSERT INTO tags (ledger_id, name, color) VALUES (?,?,?)', L1, '标签', '#4f7cff').lastInsertRowid);

  const sub = Number(run(
    `INSERT INTO subscriptions (ledger_id, name, amount_cents, currency, cycle, cycle_n, account_id, category_id,
      auto_renew, next_charge_at, status, created_by_user_id, created_at)
     VALUES (?,?,?,?,?,?,?,?,1,?,?,?,?)`,
    L1, '订阅', 4500, 'CNY', 'monthly', 1, acc, cat, '2026-01-01', 'active', ua, nowStr()
  ).lastInsertRowid);
  const budget = Number(run(
    `INSERT INTO budgets (ledger_id, name, scope, category_id, account_id, period, amount_cents, currency, created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`, L1, '预算', 'category', cat, acc, 'monthly', 10000, 'CNY', nowStr()
  ).lastInsertRowid);
  const goal = Number(run(
    'INSERT INTO goals (ledger_id, name, target_cents, saved_cents, account_id, status, created_at) VALUES (?,?,?,0,?,?,?)',
    L1, '目标', 100000, acc, 'active', nowStr()
  ).lastInsertRowid);
  const debt = Number(run(
    `INSERT INTO debts (ledger_id, direction, counterparty, principal_cents, balance_cents, currency, account_id, status, created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`, L1, 'receivable', '老王', 5000, 5000, 'CNY', acc, 'open', nowStr()
  ).lastInsertRowid);
  check('造数据：预算 / 目标 / 台账都挂在同一个账户上（后面的 RESTRICT 断言依赖它）',
    !!budget && !!goal && !!debt);

  const txn1 = Number(run(
    `INSERT INTO transactions (ledger_id, type, amount_cents, currency, rate, amount_base_cents, account_id, category_id,
      user_id, txn_date, status, source, subscription_id, created_at, updated_at)
     VALUES (?,?,?,?,1,?,?,?,?,?,?,?,?,?,?)`,
    L1, 'expense', 4500, 'CNY', 4500, acc, cat, ua, '2026-01-01', 'cleared', 'subscription', sub, nowStr(), nowStr()
  ).lastInsertRowid);
  run('INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?,?)', txn1, tag);
  run(
    `INSERT INTO splits (group_id, transaction_id, ledger_id, user_id, member_name, share_cents, created_at)
     VALUES (?,?,?,?,?,?,?)`, 'sp_fk', txn1, L1, ua, '成员', 4500, nowStr()
  );
  run(
    `INSERT INTO attachments (ledger_id, txn_id, user_id, kind, file_name, rel_path, created_at)
     VALUES (?,?,?,?,?,?,?)`, L1, txn1, ua, 'screenshot', 'a.png', '202601/a.png', nowStr()
  );
  run(
    'INSERT INTO notifications (user_id, ledger_id, kind, title, body, created_at) VALUES (?,?,?,?,?,?)',
    ua, L1, 'info', '通知', '正文', nowStr()
  );
  run(
    'INSERT INTO import_jobs (ledger_id, user_id, source, total, imported, created_at) VALUES (?,?,?,1,1,?)',
    L1, ua, 'csv', nowStr()
  );
  run(
    `INSERT INTO ai_drafts (id, ledger_id, user_id, source, items, created_at, expires_at) VALUES (?,?,?,?,?,?,?)`,
    'draft_fk', L1, ua, 'mcp', '[]', nowStr(), '2099-01-01 00:00:00'
  );
  const token = Number(run(
    'INSERT INTO api_tokens (user_id, ledger_id, name, token_hash, token_tail, scope, created_at) VALUES (?,?,?,?,?,?,?)',
    ua, L1, '令牌', 'hash_fk', 'tail', 'write', nowStr()
  ).lastInsertRowid);
  run(
    'INSERT INTO api_idempotency (token_id, key, request_hash, response, created_at) VALUES (?,?,?,?,?)',
    token, 'k1', 'h', '{}', nowStr()
  );
  run('INSERT INTO sessions (sid, user_id, expires_at, data) VALUES (?,?,?,?)', 'sid_fk', ua, Date.now() + 3600000, '{}');
  run('INSERT INTO digest_runs (freq, period_key, ledger_id, status, created_at) VALUES (?,?,?,?,?)', 'daily', '2026-01-01', L1, 'ok', nowStr());
  run('INSERT INTO audit_logs (user_id, ledger_id, action, entity, created_at) VALUES (?,?,?,?,?)', ua, L1, 'test.action', 'x', nowStr());

  /* ------------------------------ RESTRICT ------------------------------ */
  check('RESTRICT：被预算 / 目标 / 台账 / 订阅引用的账户删不掉',
    blocked(() => run('DELETE FROM accounts WHERE id = ?', acc)));
  check('RESTRICT：被预算 / 订阅引用的分类删不掉',
    blocked(() => run('DELETE FROM categories WHERE id = ?', cat)));
  check('RESTRICT：还有流水 / 分摊 / 附件 / 导入任务 / 订阅的用户删不掉',
    blocked(() => run('DELETE FROM users WHERE id = ?', ua)));
  check('RESTRICT 拦下之后数据原样还在',
    Number(get('SELECT COUNT(*) AS c FROM users WHERE id = ?', ua).c) === 1
    && Number(get('SELECT COUNT(*) AS c FROM accounts WHERE id = ?', acc).c) === 1
    && Number(get('SELECT COUNT(*) AS c FROM transactions WHERE id = ?', txn1).c) === 1);

  /* ------------------------------ SET NULL ------------------------------ */
  run('DELETE FROM subscriptions WHERE id = ?', sub);
  const afterSub = get('SELECT id, subscription_id FROM transactions WHERE id = ?', txn1);
  check('SET NULL：删订阅后已扣出来的流水还在，只是 subscription_id 变空',
    !!afterSub && afterSub.subscription_id === null, JSON.stringify(afterSub));

  /* ------------------------------ CASCADE ------------------------------ */
  // 流水从属：删流水 → 标签关联 / 分摊 / 附件跟着没
  run('DELETE FROM transactions WHERE id = ?', txn1);
  check('CASCADE：删流水后它的标签关联 / 分摊 / 附件都没了',
    Number(get('SELECT COUNT(*) AS c FROM transaction_tags WHERE transaction_id = ?', txn1).c) === 0
    && Number(get('SELECT COUNT(*) AS c FROM splits WHERE transaction_id = ?', txn1).c) === 0
    && Number(get('SELECT COUNT(*) AS c FROM attachments WHERE txn_id = ?', txn1).c) === 0);

  // 分类树：删父分类 → 子分类跟着没
  run('DELETE FROM categories WHERE id = ?', catParent);
  check('CASCADE：删父分类后子分类跟着没',
    Number(get('SELECT COUNT(*) AS c FROM categories WHERE id = ?', catChild).c) === 0);

  // 标签：删标签 → 它的流水关联跟着没
  const txn2 = Number(run(
    `INSERT INTO transactions (ledger_id, type, amount_cents, currency, rate, amount_base_cents, account_id, category_id,
      user_id, txn_date, status, source, created_at, updated_at)
     VALUES (?,?,?,?,1,?,?,?,?,?,?,?,?,?)`,
    L1, 'expense', 100, 'CNY', 100, acc, cat, ua, '2026-01-02', 'cleared', 'manual', nowStr(), nowStr()
  ).lastInsertRowid);
  run('INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?,?)', txn2, tag);
  run('DELETE FROM tags WHERE id = ?', tag);
  check('CASCADE：删标签后它的流水关联跟着没',
    Number(get('SELECT COUNT(*) AS c FROM transaction_tags WHERE tag_id = ?', tag).c) === 0);

  // 用户域：一个「名下没有流水」的用户可以删，会话 / 通知 / 草稿 / 成员 / 令牌 / 幂等键跟着没，审计留痕
  const uc = mkUser('fk_c');
  const lc = mkLedger('账本C', uc);
  run('INSERT INTO ledger_members (ledger_id, user_id, role, joined_at) VALUES (?,?,?,?)', lc, uc, 'owner', nowStr());
  run('INSERT INTO sessions (sid, user_id, expires_at, data) VALUES (?,?,?,?)', 'sid_fk_c', uc, Date.now() + 3600000, '{}');
  run('INSERT INTO notifications (user_id, ledger_id, kind, title, body, created_at) VALUES (?,?,?,?,?,?)', uc, lc, 'info', '通知', '正文', nowStr());
  run(
    `INSERT INTO ai_drafts (id, ledger_id, user_id, source, items, created_at, expires_at) VALUES (?,?,?,?,?,?,?)`,
    'draft_fk_c', lc, uc, 'mcp', '[]', nowStr(), '2099-01-01 00:00:00'
  );
  const tokenC = Number(run(
    'INSERT INTO api_tokens (user_id, ledger_id, name, token_hash, token_tail, scope, created_at) VALUES (?,?,?,?,?,?,?)',
    uc, lc, '令牌C', 'hash_fk_c', 'tail', 'write', nowStr()
  ).lastInsertRowid);
  run('INSERT INTO api_idempotency (token_id, key, request_hash, response, created_at) VALUES (?,?,?,?,?)', tokenC, 'k1', 'h', '{}', nowStr());
  const auditC = Number(run(
    'INSERT INTO audit_logs (user_id, ledger_id, action, entity, created_at) VALUES (?,?,?,?,?)', uc, lc, 'test.c', 'x', nowStr()
  ).lastInsertRowid);
  run('DELETE FROM users WHERE id = ?', uc);
  check('CASCADE：删用户后会话 / 通知 / 草稿 / 成员 / 令牌 / 幂等键都没了',
    Number(get('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?', uc).c) === 0
    && Number(get('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ?', uc).c) === 0
    && Number(get('SELECT COUNT(*) AS c FROM ai_drafts WHERE user_id = ?', uc).c) === 0
    && Number(get('SELECT COUNT(*) AS c FROM ledger_members WHERE user_id = ?', uc).c) === 0
    && Number(get('SELECT COUNT(*) AS c FROM api_tokens WHERE user_id = ?', uc).c) === 0
    && Number(get('SELECT COUNT(*) AS c FROM api_idempotency WHERE token_id = ?', tokenC).c) === 0);
  const auditRow = get('SELECT id, user_id FROM audit_logs WHERE id = ?', auditC);
  check('SET NULL：审计日志留着，user_id 变空（审计痕迹不能跟着用户消失）',
    !!auditRow && auditRow.user_id === null, JSON.stringify(auditRow));

  // 账本域：只剩流水的账本可以删，流水跟着没
  const L3 = mkLedger('账本D', ub);
  const txn3 = Number(run(
    `INSERT INTO transactions (ledger_id, type, amount_cents, currency, rate, amount_base_cents, user_id, txn_date,
      status, source, created_at, updated_at)
     VALUES (?,?,?,?,1,?,?,?,?,?,?,?)`,
    L3, 'expense', 100, 'CNY', 100, ub, '2026-01-03', 'cleared', 'manual', nowStr(), nowStr()
  ).lastInsertRowid);
  run('DELETE FROM ledgers WHERE id = ?', L3);
  check('CASCADE：删账本后它的流水跟着没',
    Number(get('SELECT COUNT(*) AS c FROM transactions WHERE id = ?', txn3).c) === 0);

  check('全部写操作之后 foreign_key_check 仍为空', all('PRAGMA foreign_key_check').length === 0);

  /* ------------------------------ 幂等 ------------------------------ */
  const child = spawnSync(process.execPath, ['-e', `
    const db = require(${JSON.stringify(path.resolve(__dirname, '..', 'src', 'db.js'))});
    db.init();
    console.log('FKCOUNT=' + db.all('PRAGMA foreign_key_list(transactions)').length);
  `], { env: { ...process.env, DATA_DIR: dataDir }, encoding: 'utf8' });
  check('重复启动不再重建（幂等）',
    child.status === 0 && !/外键迁移/.test(child.stdout) && /FKCOUNT=\d+/.test(child.stdout),
    `exit=${child.status} out=${String(child.stdout).trim().slice(0, 200)} err=${String(child.stderr).trim().slice(0, 200)}`);
  const fkAfter = all('PRAGMA foreign_key_list(transactions)').length;
  check('重复启动后外键还在', fkAfter > 0, `transactions 外键 ${fkAfter} 条`);

  /* ---------------- 迁移失败时不能把 user_version 写成新版本 ---------------- */
  // 造一个「外键还没加 + NOT NULL 列有悬空行」的库：自己先建一张无外键的 transactions（照抄 db.js 的建表语句，
  // db.js 用的是 IF NOT EXISTS，不会覆盖它），插一行指向不存在账本 / 用户的流水，再起子进程跑真正的启动迁移。
  // 迁移必须中止（库保持原结构、应用照常能起），而且 user_version 必须还是 0 ——
  // 写成新版本号的话，「库比代码旧」这个判断就永远失效，没人会知道这批迁移其实没跑成。
  {
    const failDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-fk-fail-'));
    const failDb = path.join(failDir, 'homeledger.db');
    const dbPath = JSON.stringify(path.resolve(__dirname, '..', 'src', 'db.js'));
    const childEnv = (extra) => {
      const env = { ...process.env, DATA_DIR: failDir, ...extra };
      delete env.HL_FK_DROP_ORPHANS;
      if (extra && extra.HL_FK_DROP_ORPHANS) env.HL_FK_DROP_ORPHANS = extra.HL_FK_DROP_ORPHANS;
      return env;
    };
    const CHILD = `
      const db = require(${dbPath});
      db.init();
      console.log('VERSION=' + Number(db.get('PRAGMA user_version').user_version));
      console.log('FKCOUNT=' + db.all('PRAGMA foreign_key_list(transactions)').length);
      console.log('ORPHAN=' + Number(db.get('SELECT COUNT(*) AS c FROM transactions').c));
    `;
    try {
      const dbSrc = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'db.js'), 'utf8');
      // 版本号从 db.js 现读，不写死：升 SCHEMA_VERSION 时这条断言不用跟着改
      const schemaVersion = Number(/const SCHEMA_VERSION = (\d+)/.exec(dbSrc)?.[1]);
      const createTxn = dbSrc.match(/CREATE TABLE IF NOT EXISTS transactions \([\s\S]*?\n\);/);
      check('能从 db.js 取出 transactions 的建表语句（造无外键的存量表用）', !!createTxn);
      const con = new DatabaseSync(failDb);
      try {
        con.exec(createTxn[0]);
        con.prepare(
          `INSERT INTO transactions (ledger_id, type, amount_cents, currency, rate, amount_base_cents, user_id, txn_date, status, source, created_at, updated_at)
           VALUES (?,?,?,?,1,?,?,?,?,?,?,?)`
        ).run(999999, 'expense', 100, 'CNY', 100, 999999, '2026-01-01', 'cleared', 'manual', '2026-01-01 00:00:00', '2026-01-01 00:00:00');
      } finally { con.close(); }

      const failed = spawnSync(process.execPath, ['-e', CHILD], { env: childEnv(), encoding: 'utf8' });
      const out1 = String(failed.stdout || '');
      const err1 = String(failed.stderr || '');
      check('迁移中止时应用照常启动（不能因为加约束把服务起不来）', failed.status === 0, `exit=${failed.status} err=${err1.slice(0, 200)}`);
      check('迁移中止时 user_version 保持 0（不写成新版本号）', /VERSION=0\b/.test(out1), out1.trim().replace(/\n/g, ' '));
      check('迁移中止时外键确实没加上、悬空行也没被删', /FKCOUNT=0\b/.test(out1) && /ORPHAN=1\b/.test(out1), out1.trim().replace(/\n/g, ' '));
      check('启动日志点名了迁移失败', /外键迁移失败/.test(err1), err1.slice(0, 200));

      // 对照：显式开了 HL_FK_DROP_ORPHANS 就该真的迁过去（悬空行被删、版本号跟上）——
      // 证明上面那条「不写版本号」只在失败时生效，成功路径没被拦住
      const okRun = spawnSync(process.execPath, ['-e', CHILD], { env: childEnv({ HL_FK_DROP_ORPHANS: 'true' }), encoding: 'utf8' });
      const out2 = String(okRun.stdout || '');
      check(`开了 HL_FK_DROP_ORPHANS 时迁移成功、user_version 写成 ${schemaVersion}、悬空行被删`,
        okRun.status === 0 && schemaVersion > 0 && new RegExp(`VERSION=${schemaVersion}\\b`).test(out2) && /ORPHAN=0\b/.test(out2),
        `exit=${okRun.status} out=${out2.trim().replace(/\n/g, ' ')} err=${String(okRun.stderr || '').slice(0, 200)}`);
    } finally {
      try { fs.rmSync(failDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  /* ---------------- 存量库的策略变化也要重建（audit_logs.ledger_id CASCADE → SET NULL） ---------------- */
  // 造一个「audit_logs 带 CASCADE 外键」的存量库，插两行（一行指向存在的账本、一行指向已删账本），
  // 再用当前代码启动：策略要变成 SET NULL、两行都还在、悬空那行的 ledger_id 被置空。
  // （只改清单不改 missingForeignKeys 的话这条会红 —— 库里的 CASCADE 会一直留着。）
  {
    const upDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-fk-upgrade-'));
    const upDb = path.join(upDir, 'homeledger.db');
    try {
      const dbSrc = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'db.js'), 'utf8');
      const createLedgers = dbSrc.match(/CREATE TABLE IF NOT EXISTS ledgers \([\s\S]*?\n\);/);
      const auditRaw = dbSrc.match(/CREATE TABLE IF NOT EXISTS audit_logs \([\s\S]*?\n\);/);
      const createAudit = auditRaw && auditRaw[0].replace(
        'ledger_id  INTEGER,',
        'ledger_id  INTEGER REFERENCES ledgers(id) ON DELETE CASCADE,'
      );
      check('能造出「audit_logs 带 CASCADE 外键」的存量表',
        !!createLedgers && !!createAudit && createAudit !== auditRaw[0], String(createAudit).slice(0, 140));

      const con = new DatabaseSync(upDb);
      try {
        // node:sqlite 默认开着外键：先关掉才能插进「指向已删账本」的那一行
        con.exec('PRAGMA foreign_keys = OFF');
        con.exec(createLedgers[0]);
        con.exec(createAudit);
        con.prepare('INSERT INTO ledgers (name, owner_id, created_at) VALUES (?,?,?)')
          .run('旧账本', 1, '2026-01-01 00:00:00');
        const ins = con.prepare('INSERT INTO audit_logs (user_id, ledger_id, action, entity, created_at) VALUES (?,?,?,?,?)');
        ins.run(1, 1, 'ledger.create', 'ledger', '2026-01-01 00:00:00');   // 指向存在的账本
        ins.run(1, 999, 'ledger.delete', 'ledger', '2026-01-02 00:00:00'); // 指向已删账本（悬空）
      } finally { con.close(); }

      const child = spawnSync(process.execPath, ['-e', `
        const db = require(${JSON.stringify(path.resolve(__dirname, '..', 'src', 'db.js'))});
        db.init();
        console.log('AUDIT_FK=' + db.all('PRAGMA foreign_key_list(audit_logs)')
          .map((r) => r.from + '|' + r.table + '|' + String(r.on_delete).toUpperCase()).sort().join(','));
        console.log('ROWS=' + db.all('SELECT id, ledger_id FROM audit_logs ORDER BY id')
          .map((r) => r.id + ':' + String(r.ledger_id)).join(','));
        console.log('FKCHECK=' + db.all('PRAGMA foreign_key_check').length);
        // 行为判据：删掉那个账本，审计必须留着（ledger_id 变空），不能被残留的 CASCADE 删掉
        db.run('DELETE FROM ledgers WHERE id = 1');
        console.log('AFTER_DEL=' + db.all('SELECT id, ledger_id FROM audit_logs ORDER BY id')
          .map((r) => r.id + ':' + String(r.ledger_id)).join(','));
      `], { env: { ...process.env, DATA_DIR: upDir }, encoding: 'utf8' });
      const out = String(child.stdout || '').replace(/\n/g, ' ');
      check('存量库策略变化会重建 audit_logs：只剩两条外键，ledger_id 是 SET NULL（旧的 CASCADE 不能残留）',
        child.status === 0 && /AUDIT_FK=ledger_id\|ledgers\|SET NULL,user_id\|users\|SET NULL\b/.test(out),
        `exit=${child.status} out=${out.trim()} err=${String(child.stderr || '').slice(0, 200)}`);
      check('重建后两行审计都还在，悬空那行的 ledger_id 被置空', /ROWS=1:1,2:null/.test(out), out.trim());
      check('重建后 foreign_key_check 为空', /FKCHECK=0\b/.test(out), out.trim());
      check('删账本后审计仍在（ledger_id 变空），没有被残留的 CASCADE 删掉',
        /AFTER_DEL=1:null,2:null/.test(out), out.trim());
    } finally {
      try { fs.rmSync(upDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  console.log(`\n=== 外键自检：${pass} 通过 / ${fail} 失败 ===`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
