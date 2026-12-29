'use strict';
/**
 * 数据层：SQLite（Node 内置 node:sqlite，零原生依赖）
 * 包含：建表、索引、系统分类树种子、系统设置、账户类型常量、余额重算引擎
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'homeledger.db');

/** 布尔环境变量按白名单解析，避免把 "false" 当成真 */
const { envBool } = require('./lib/util');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'uploads'), { recursive: true });

const db = new DatabaseSync(DB_FILE);
// 库文件默认按 umask 建（容器里是 0644）：同机其它用户 / 容器能读到全部账目与密码哈希。
// 收紧到 0600；不存在或文件系统不支持 chmod 时忽略。
// -wal / -shm 会被 SQLite 在检查点后删除重建（权限回到 umask 的 0644），所以定期再收紧一次。
const tightenDbPerms = () => {
  for (const f of [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`]) {
    try { fs.chmodSync(f, 0o600); } catch { /* 不存在或不支持 */ }
  }
};
tightenDbPerms();
setInterval(tightenDbPerms, 5 * 60 * 1000).unref?.();
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 5000;');

/* ---------------------------------- 小工具 --------------------------------- */

const pad = (n) => String(n).padStart(2, '0');
function nowStr(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
const todayStr = () => nowStr().slice(0, 10);

/* ------------------------------ 预编译语句缓存 ------------------------------ */

/**
 * 预编译语句缓存。SQL 里有变长 IN (?,?,…) 与拼接出来的 WHERE，键会随参数个数一直涨，
 * 不设上限就是慢性泄漏：这里按 LRU 淘汰（命中即刷新为最近使用）。
 * node:sqlite 的 StatementSync 没有 close()，淘汰后交给 GC 回收即可（实测回收后 db.close() 正常）。
 */
const PREP_CACHE_MAX = 500;
const cache = new Map();
function prep(sql) {
  const hit = cache.get(sql);
  if (hit) {
    cache.delete(sql);
    cache.set(sql, hit);
    return hit;
  }
  const s = db.prepare(sql);
  cache.set(sql, s);
  if (cache.size > PREP_CACHE_MAX) cache.delete(cache.keys().next().value);
  return s;
}
const all = (sql, ...p) => prep(sql).all(...p);
const get = (sql, ...p) => prep(sql).get(...p);
const run = (sql, ...p) => {
  const r = prep(sql).run(...p);
  return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
};
/**
 * 事务嵌套深度。写入函数常在事务内被再次调用（如批量删除时逐笔重算余额）。
 * SQLite 不允许嵌套 BEGIN，所以内层用 SAVEPOINT：内层抛错只回滚内层写下的行，
 * 外层可以继续（批量写入逐笔失败时，不能把已经成功的那几笔也一起带走）。
 * 内层抛错照样往外抛 —— 调用方不 catch 的话，外层仍然整体回滚，语义与原来一致。
 */
let txDepth = 0;
function tx(fn) {
  if (txDepth > 0) {
    const name = `hl_sp_${txDepth}`;
    db.exec(`SAVEPOINT ${name}`);
    txDepth++;
    try {
      const r = fn();
      db.exec(`RELEASE ${name}`);
      return r;
    } catch (e) {
      try { db.exec(`ROLLBACK TO ${name}`); db.exec(`RELEASE ${name}`); } catch (rollbackErr) {
        // 事务可能已被 SQLite 自动回滚（致命错误会让 SAVEPOINT 变成新事务的起点）：
        // 静默吞掉会让调用方以为内层干净回滚了、接着往下写，其实已经退化成自动提交
        console.error('[db] 回滚 SAVEPOINT 失败，事务可能已失效：', rollbackErr && rollbackErr.message);
      }
      throw e;
    } finally {
      txDepth--;
    }
  }
  db.exec('BEGIN');
  txDepth = 1;
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (rollbackErr) {
      console.error('[db] ROLLBACK 失败，事务可能已被 SQLite 自动回滚：', rollbackErr && rollbackErr.message);
    }
    throw e;
  } finally {
    txDepth = 0;
  }
}

// SQLite 主结果码里「事务已经不可用」的那几个：撞上它们 SQLite 会自动回滚整个事务，
// 之后同一个 tx() 里的语句退化成自动提交、末尾 COMMIT 直接抛 cannot commit。
// 逐行 try/catch 的批量写入（如账单导入）必须把它们原样抛出去整批回滚，
// 否则表现是「导入失败」，库里却留下半份流水。
const FATAL_SQLITE_CODES = new Set([5, 6, 7, 8, 9, 10, 11, 13, 14, 26]);
// BUSY · LOCKED · NOMEM · READONLY · INTERRUPT · IOERR · CORRUPT · FULL · CANTOPEN · NOTADB
function isFatalSqliteError(e) {
  if (!e || e.code !== 'ERR_SQLITE_ERROR') return false;
  // errcode 可能是扩展码（如 SQLITE_IOERR_WRITE = 778），取低 8 位得主结果码
  return FATAL_SQLITE_CODES.has(Number(e.errcode) & 0xff);
}

/* ---------------------------------- 建表 ---------------------------------- */

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  email         TEXT,
  password_hash TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  avatar_color  TEXT NOT NULL DEFAULT '#4f7cff',
  theme         TEXT NOT NULL DEFAULT 'light',
  is_admin      INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'active',
  last_login_at TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  sid        TEXT PRIMARY KEY,
  user_id    INTEGER,
  expires_at INTEGER NOT NULL,
  data       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ledgers (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'personal',
  currency    TEXT NOT NULL DEFAULT 'CNY',
  icon        TEXT NOT NULL DEFAULT '📒',
  color       TEXT NOT NULL DEFAULT '#4f7cff',
  owner_id    INTEGER NOT NULL,
  note        TEXT,
  is_archived INTEGER NOT NULL DEFAULT 0,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_members (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_id INTEGER NOT NULL,
  user_id   INTEGER NOT NULL,
  role      TEXT NOT NULL DEFAULT 'member',
  nickname  TEXT,
  joined_at TEXT NOT NULL,
  UNIQUE(ledger_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_lm_user ON ledger_members(user_id);

CREATE TABLE IF NOT EXISTS ledger_invites (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_id  INTEGER NOT NULL,
  code       TEXT NOT NULL UNIQUE,
  role       TEXT NOT NULL DEFAULT 'member',
  created_by INTEGER NOT NULL,
  expires_at TEXT,
  used_by    INTEGER,
  used_at    TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_id       INTEGER NOT NULL,
  name            TEXT NOT NULL,
  type            TEXT NOT NULL DEFAULT 'cash',
  icon            TEXT NOT NULL DEFAULT '💵',
  currency        TEXT NOT NULL DEFAULT 'CNY',
  initial_cents   INTEGER NOT NULL DEFAULT 0,
  balance_cents   INTEGER NOT NULL DEFAULT 0,
  credit_limit    INTEGER,
  bill_day        INTEGER,
  due_day         INTEGER,
  institution     TEXT,
  card_no         TEXT,
  note            TEXT,
  include_in_net  INTEGER NOT NULL DEFAULT 1,
  is_archived     INTEGER NOT NULL DEFAULT 0,
  sort_order      INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_acc_ledger ON accounts(ledger_id);

CREATE TABLE IF NOT EXISTS categories (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_id  INTEGER,
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'expense',
  parent_id  INTEGER,
  icon       TEXT NOT NULL DEFAULT '🏷️',
  color      TEXT NOT NULL DEFAULT '#8c8c8c',
  is_system  INTEGER NOT NULL DEFAULT 0,
  is_archived INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_cat_kind ON categories(kind, parent_id);

CREATE TABLE IF NOT EXISTS tags (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_id INTEGER NOT NULL,
  name      TEXT NOT NULL,
  color     TEXT NOT NULL DEFAULT '#4f7cff',
  UNIQUE(ledger_id, name)
);

CREATE TABLE IF NOT EXISTS transactions (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_id        INTEGER NOT NULL,
  type             TEXT NOT NULL,
  amount_cents     INTEGER NOT NULL,
  currency         TEXT NOT NULL DEFAULT 'CNY',
  rate             REAL NOT NULL DEFAULT 1,
  amount_base_cents INTEGER NOT NULL,
  account_id       INTEGER,
  to_account_id    INTEGER,
  category_id      INTEGER,
  user_id          INTEGER NOT NULL,
  txn_date         TEXT NOT NULL,
  note             TEXT,
  merchant         TEXT,
  status           TEXT NOT NULL DEFAULT 'cleared',
  is_reimbursable  INTEGER NOT NULL DEFAULT 0,
  reimbursed_at    TEXT,
  related_id       INTEGER,
  group_id         TEXT,
  source           TEXT NOT NULL DEFAULT 'manual',
  ai_json          TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  deleted_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_txn_ledger_date ON transactions(ledger_id, txn_date);
-- 按来源筛（周期账单页的「已入账次数」、导入去重、列表页的来源筛选）都带 ledger_id：
-- 没有这个索引就是每条规则扫一遍该账本的全部流水
CREATE INDEX IF NOT EXISTS idx_txn_ledger_source ON transactions(ledger_id, source);
CREATE INDEX IF NOT EXISTS idx_txn_type ON transactions(type);
CREATE INDEX IF NOT EXISTS idx_txn_cat ON transactions(category_id);
CREATE INDEX IF NOT EXISTS idx_txn_group ON transactions(group_id);
-- 按账户筛（账户明细页的 4 条 SQL、明细 / 搜索页的账户筛选、按账户口径的预算、删除账户前的引用守卫）
-- 原来没有这两个索引，全是全表扫：10 万行时账户明细页约 74ms，40 万行约 300ms
CREATE INDEX IF NOT EXISTS idx_txn_account ON transactions(ledger_id, account_id);
CREATE INDEX IF NOT EXISTS idx_txn_to_account ON transactions(ledger_id, to_account_id);

CREATE TABLE IF NOT EXISTS transaction_tags (
  transaction_id INTEGER NOT NULL,
  tag_id         INTEGER NOT NULL,
  PRIMARY KEY (transaction_id, tag_id)
);

CREATE TABLE IF NOT EXISTS splits (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id     TEXT NOT NULL,
  transaction_id INTEGER,
  ledger_id    INTEGER NOT NULL,
  user_id      INTEGER,
  member_name  TEXT NOT NULL,
  share_cents  INTEGER NOT NULL,
  -- 历史遗留：结清状态从未实现（saveSplits 不写、页面与接口都不读），与 budgets.rollover 一样先留着不删
  is_settled   INTEGER NOT NULL DEFAULT 0,
  settled_at   TEXT,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_split_group ON splits(group_id);

CREATE TABLE IF NOT EXISTS attachments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_id  INTEGER NOT NULL,
  txn_id     INTEGER,
  user_id    INTEGER NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'screenshot',
  file_name  TEXT NOT NULL,
  rel_path   TEXT NOT NULL,
  mime       TEXT,
  size       INTEGER,
  ai_status  TEXT NOT NULL DEFAULT 'none',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_att_txn ON attachments(txn_id);
CREATE INDEX IF NOT EXISTS idx_att_path ON attachments(rel_path);

CREATE TABLE IF NOT EXISTS budgets (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_id   INTEGER NOT NULL,
  name        TEXT NOT NULL,
  scope       TEXT NOT NULL DEFAULT 'overall',
  category_id INTEGER,
  account_id  INTEGER,
  period      TEXT NOT NULL DEFAULT 'monthly',
  amount_cents INTEGER NOT NULL,
  currency    TEXT NOT NULL DEFAULT 'CNY',
  trigger_type TEXT NOT NULL DEFAULT 'expense',
  rollover    INTEGER NOT NULL DEFAULT 0,
  alert_pct   INTEGER NOT NULL DEFAULT 80,
  start_date  TEXT,
  end_date    TEXT,
  is_active   INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recurring_rules (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_id   INTEGER NOT NULL,
  name        TEXT NOT NULL,
  payload     TEXT NOT NULL,
  frequency   TEXT NOT NULL DEFAULT 'monthly',
  interval_n  INTEGER NOT NULL DEFAULT 1,
  day_of_month INTEGER,
  weekday     INTEGER,
  next_run_at TEXT NOT NULL,
  last_run_at TEXT,
  auto_post   INTEGER NOT NULL DEFAULT 1,
  is_active   INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS goals (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_id     INTEGER NOT NULL,
  name          TEXT NOT NULL,
  icon          TEXT NOT NULL DEFAULT '🎯',
  target_cents  INTEGER NOT NULL,
  saved_cents   INTEGER NOT NULL DEFAULT 0,
  account_id    INTEGER,
  target_date   TEXT,
  status        TEXT NOT NULL DEFAULT 'active',
  note          TEXT,
  created_at    TEXT NOT NULL
);

-- 订阅扣费：软件 / 网站 / 会员的周期性自动扣费管理
--   cycle 计费周期（monthly/quarterly/half_yearly/yearly/weekly），cycle_n 为「每 N 个周期」
--   anchor_month + anchor_day 描述扣费锚点（年付时 anchor_month 决定扣费月份）
--   status：trial 试用中 / active 生效 / paused 暂停 / canceled 已取消
CREATE TABLE IF NOT EXISTS subscriptions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_id     INTEGER NOT NULL,
  name          TEXT NOT NULL,
  icon          TEXT NOT NULL DEFAULT '🧾',
  plan          TEXT,
  vendor_url    TEXT,
  amount_cents  INTEGER NOT NULL,
  currency      TEXT NOT NULL DEFAULT 'CNY',
  cycle         TEXT NOT NULL DEFAULT 'monthly',
  cycle_n       INTEGER NOT NULL DEFAULT 1,
  anchor_month  INTEGER,
  anchor_day    INTEGER,
  account_id    INTEGER,
  category_id   INTEGER,
  auto_renew    INTEGER NOT NULL DEFAULT 1,
  trial_ends_on TEXT,
  next_charge_at TEXT NOT NULL,
  last_charge_at TEXT,
  reminder_days INTEGER NOT NULL DEFAULT 3,
  charge_count  INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'active',
  note          TEXT,
  created_by_user_id INTEGER,
  canceled_at   TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sub_ledger ON subscriptions(ledger_id, status);
CREATE INDEX IF NOT EXISTS idx_sub_next ON subscriptions(next_charge_at);

CREATE TABLE IF NOT EXISTS debts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_id     INTEGER NOT NULL,
  direction     TEXT NOT NULL,
  counterparty  TEXT NOT NULL,
  principal_cents INTEGER NOT NULL,
  balance_cents INTEGER NOT NULL,
  currency      TEXT NOT NULL DEFAULT 'CNY',
  account_id    INTEGER,
  due_date      TEXT,
  status        TEXT NOT NULL DEFAULT 'open',
  note          TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  ledger_id  INTEGER,
  kind       TEXT NOT NULL DEFAULT 'info',
  title      TEXT NOT NULL,
  body       TEXT,
  link       TEXT,
  is_read    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, is_read);

-- 账单小结的发送记录：同一期只发一次（手动重发覆盖同一行）；全部渠道失败时允许重试，最多 3 次
CREATE TABLE IF NOT EXISTS digest_runs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  freq       TEXT NOT NULL,
  period_key TEXT NOT NULL,
  ledger_id  INTEGER NOT NULL,
  status     TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 1,
  detail     TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (freq, period_key, ledger_id)
);
CREATE INDEX IF NOT EXISTS idx_digest_created ON digest_runs(created_at);

-- AI 记账的防重指纹：同一批草稿 / 同一句话被重复提交时原样回放上次结果。
-- 原来只在进程内存里留 30 秒：「看到超时隔一分钟再点」或容器重启都会整批重复记账。
-- 主键约束 + 事务内写入：两个相同请求并发时只有一个能写进去。
CREATE TABLE IF NOT EXISTS ai_confirms (
  fingerprint TEXT PRIMARY KEY,
  ledger_id   INTEGER NOT NULL,
  user_id     INTEGER NOT NULL,
  response    TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_confirms_created ON ai_confirms(created_at);

CREATE TABLE IF NOT EXISTS audit_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER,
  ledger_id  INTEGER,
  action     TEXT NOT NULL,
  entity     TEXT,
  entity_id  INTEGER,
  detail     TEXT,
  ip         TEXT,
  ua         TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);

-- AI 草稿：MCP / 开放 API 先出草稿、用户核对后再按 draft_id 确认入库。
-- 确认时用存下来的那份内容（不重新识别），且只能用一次，避免「念给用户看的是 A、入库的是 B」。
CREATE TABLE IF NOT EXISTS ai_drafts (
  id         TEXT PRIMARY KEY,
  ledger_id  INTEGER NOT NULL,
  user_id    INTEGER NOT NULL,
  source     TEXT,
  items      TEXT NOT NULL,
  image_ids  TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_ai_drafts_expires ON ai_drafts(expires_at);

CREATE TABLE IF NOT EXISTS import_jobs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_id  INTEGER NOT NULL,
  user_id    INTEGER NOT NULL,
  source     TEXT NOT NULL,
  file_name  TEXT,
  total      INTEGER NOT NULL DEFAULT 0,
  imported   INTEGER NOT NULL DEFAULT 0,
  skipped    INTEGER NOT NULL DEFAULT 0,
  failed     INTEGER NOT NULL DEFAULT 0,
  status     TEXT NOT NULL DEFAULT 'done',
  message    TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL,
  ledger_id    INTEGER,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  token_tail   TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at   TEXT,
  created_at   TEXT NOT NULL
);

-- 开放 API 的幂等键：智能体超时重试时同一个键只记一次账（按令牌隔离，键 24 小时后清理）
CREATE TABLE IF NOT EXISTS api_idempotency (
  token_id     INTEGER NOT NULL,
  key          TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response     TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (token_id, key)
);
-- 每次写入都要按 created_at 清过期键：没有索引就是全表扫描
CREATE INDEX IF NOT EXISTS idx_idem_created ON api_idempotency(created_at);
`);

/* ----------------------------- 增量迁移（幂等） ----------------------------- */

/** 读出某张表的现有列 */
function tableColumns(table) {
  return all(`PRAGMA table_info(${table})`).map((r) => String(r.name));
}

/** 只加不改：列不存在才 ALTER TABLE，老库升级可安全重复执行 */
function ensureColumn(table, column, ddl) {
  if (tableColumns(table).includes(column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  return true;
}

const migrated = [];
if (ensureColumn('transactions', 'subscription_id', 'INTEGER')) migrated.push('transactions.subscription_id');
// 储蓄目标「生成流水」的那笔存款：流水被删 / 改 / 恢复时按它回退或补回目标进度（原来只有单向：存入时加进度）
if (ensureColumn('transactions', 'goal_id', 'INTEGER')) migrated.push('transactions.goal_id');
// 草稿确认结果：重复确认（网络抖动重试）时原样返回，不再报错让模型重新识别一遍
if (ensureColumn('ai_drafts', 'result', 'TEXT')) migrated.push('ai_drafts.result');
// 导入失败明细（前 200 条：日期 / 金额 / 商家 / 订单号 / 原因）：原来只存在于当次 HTTP 响应里，
// 页面一刷新就看不到了 —— 导入 2 万行、几百行失败时，用户无从核对哪些行没进库、为什么
if (ensureColumn('import_jobs', 'failed_detail', 'TEXT')) migrated.push('import_jobs.failed_detail');
if (ensureColumn('users', 'avatar_path', 'TEXT')) migrated.push('users.avatar_path');
if (ensureColumn('users', 'avatar_ver', 'INTEGER')) migrated.push('users.avatar_ver');
// 令牌权限：write（默认，可读写）/ read（只读，给只用来查账的智能体）
if (ensureColumn('api_tokens', 'scope', "TEXT NOT NULL DEFAULT 'write'")) migrated.push('api_tokens.scope');
// 令牌有效期（可空 = 永不过期，与历史行为一致）：原来令牌没有过期时间，泄露之后只能靠人工吊销
if (ensureColumn('api_tokens', 'expires_at', 'TEXT')) migrated.push('api_tokens.expires_at');
// 通知去重键：老数据把它以「正文 … |key」的形式塞在 body 末尾，只能用 body LIKE '%key%' 全表扫。
// 有了独立列就能走等值查询 + 索引；老数据的回填在下面单独做（要跑正则，SQLite 没有）
if (ensureColumn('notifications', 'dedupe_key', 'TEXT')) migrated.push('notifications.dedupe_key');
if (migrated.length) console.log(`[db] 已补齐字段：${migrated.join('、')}`);

// 汇率表是死表：建了表、播了 10 条 2026 年的固定汇率种子，但全库没有任何 SELECT 读过它，
// 汇率一直只能由用户手填（见 txn.assertCurrencyRate）。留着会让人以为多币种是自动换算的。
// 2026-12-22 用户拍板删除：这里顺手把存量库里的表也清掉（老镜像回滚后会自己重建，不影响）。
db.exec('DROP TABLE IF EXISTS exchange_rates;');
// 订阅扣费生成的流水按订阅维度回查（必须在 ensureColumn 之后建索引）
db.exec('CREATE INDEX IF NOT EXISTS idx_txn_subscription ON transactions(subscription_id);');
// 回收站里躺着几千笔已软删的流水（线上实测 7122 行里约 5000 行已删）：几乎每条查询都带
// deleted_at IS NULL，而现有索引里没有这一列 —— 只能按 (ledger_id, txn_date) 扫完整本账再逐行过滤。
// 补上这一列后，「本账本 + 未删除 + 日期区间」能直接走索引范围扫。
db.exec('CREATE INDEX IF NOT EXISTS idx_txn_ledger_alive_date ON transactions(ledger_id, deleted_at, txn_date);');
// 首页「待报销」卡片：WHERE ledger_id=? AND deleted_at IS NULL AND is_reimbursable=1 AND reimbursed_at IS NULL。
// 原来只能按 (ledger_id, deleted_at) 扫完整本未删除流水再逐行过滤（20 万行约 204ms），补齐这两列后是索引范围扫。
db.exec('CREATE INDEX IF NOT EXISTS idx_txn_reimburse ON transactions(ledger_id, deleted_at, is_reimbursable, reimbursed_at);');
// 明细页 / 搜索页的「总笔数 + 合计」聚合（无关键词时不 JOIN 分类 / 账户表）：覆盖索引让这条聚合不回表。
// 带 JOIN 时覆盖索引失效 —— 两者必须配套，见 txn.listTransactions 里的 aggFrom。
db.exec('CREATE INDEX IF NOT EXISTS idx_txn_agg ON transactions(ledger_id, deleted_at, type, amount_base_cents);');

// 以下查询此前都是全表扫描，同样放在补列之后建（幂等，老库升级可重复执行）：
//   · transactions(ledger_id, updated_at)：开放 API /changes 轮询 WHERE ledger_id=? AND updated_at>=? ORDER BY updated_at
//   · debts(ledger_id)：每笔流水写入都会走一遍 syncDebts（SELECT ... WHERE ledger_id=? AND note=?）
//   · sessions / api_tokens(user_id)：改密码、禁用、删用户都按 user_id 清会话与令牌
//   · transaction_tags(tag_id)：主键是 (transaction_id, tag_id)，按标签反查与删除用不上它
db.exec(`
CREATE INDEX IF NOT EXISTS idx_txn_ledger_updated ON transactions(ledger_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_debts_ledger ON debts(ledger_id);
CREATE INDEX IF NOT EXISTS idx_att_ledger ON attachments(ledger_id);
CREATE INDEX IF NOT EXISTS idx_tokens_user ON api_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_tt_tag ON transaction_tags(tag_id);
CREATE INDEX IF NOT EXISTS idx_budgets_ledger ON budgets(ledger_id);
CREATE INDEX IF NOT EXISTS idx_goals_ledger ON goals(ledger_id);
CREATE INDEX IF NOT EXISTS idx_recurring_ledger ON recurring_rules(ledger_id);
CREATE INDEX IF NOT EXISTS idx_import_jobs_ledger ON import_jobs(ledger_id);
CREATE INDEX IF NOT EXISTS idx_notif_dedupe ON notifications(dedupe_key);
`);

// 外键子列索引：SQLite 不会自动建，父行删除时的 RESTRICT / CASCADE / SET NULL 判定要全表扫
// （硬删用户要扫 transactions 与只增不减的 audit_logs；设置页的用户列表每行还要 COUNT 一次 transactions）。
// 放在外键迁移之前建：rebuildTableWithForeignKeys 会把索引一起带走并补回（见该函数）。
db.exec(`
CREATE INDEX IF NOT EXISTS idx_txn_user ON transactions(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_att_user ON attachments(user_id);
CREATE INDEX IF NOT EXISTS idx_splits_user ON splits(user_id);
CREATE INDEX IF NOT EXISTS idx_import_jobs_user ON import_jobs(user_id);
CREATE INDEX IF NOT EXISTS idx_subs_creator ON subscriptions(created_by_user_id);
CREATE INDEX IF NOT EXISTS idx_ai_drafts_user ON ai_drafts(user_id);
`);

/* ------------------------------ 真外键（结构兜底） ------------------------------ */

/**
 * 外键清单：[子表, 子列, 父表, ON DELETE 策略]。
 *
 * 建表时 `PRAGMA foreign_keys = ON` 一直是空转的：全库没有一条 REFERENCES 声明，删父行从不报错，
 * 孤儿行只能等报表「静默少了几笔」时才被察觉（硬删用户留下悬空 transactions.user_id、删账本漏删
 * ai_drafts / digest_runs / audit_logs 都真实发生过）。这里补上真约束，让数据库自己拦。
 *
 * 策略只按「现有删除路径已经怎么处理」来定，不改变对外行为：
 *   · CASCADE  —— 现有路径已经显式删掉这些子行（删账本、彻底删除流水、硬删用户清会话/通知/草稿/令牌），
 *     数据库再兜一层，漏删也不会留孤儿；
 *   · RESTRICT —— 现有路径是「先把引用迁走再删父行」（硬删用户迁流水 / 分摊 / 附件 / 导入任务 / 订阅创建人），
 *     或页面守卫「有引用就不能硬删」（账户 / 分类）：迁漏了、守卫漏了会当场报错，而不是静默留孤儿；
 *   · SET NULL —— 父行没了子行也该留着：审计痕迹不能跟着用户 / 账本消失（`audit_logs.user_id` 与
 *     `audit_logs.ledger_id`），删订阅时已扣出来的流水不受影响。
 *
 * 拿不准、加了会改变现有行为的列没有加（transactions.account_id / to_account_id / category_id、
 * ledgers.owner_id、ledger_invites.created_by / used_by、transactions.related_id、audit_logs.entity_id、
 * group_id 这类多态或非行号列），理由见交付报告。
 */
const FOREIGN_KEYS = [
  // —— 账本域：deleteLedgerCascade 已逐表显式删除
  ['ledger_members', 'ledger_id', 'ledgers', 'CASCADE'],
  ['ledger_invites', 'ledger_id', 'ledgers', 'CASCADE'],
  ['accounts', 'ledger_id', 'ledgers', 'CASCADE'],
  ['categories', 'ledger_id', 'ledgers', 'CASCADE'],
  ['tags', 'ledger_id', 'ledgers', 'CASCADE'],
  ['transactions', 'ledger_id', 'ledgers', 'CASCADE'],
  ['splits', 'ledger_id', 'ledgers', 'CASCADE'],
  ['attachments', 'ledger_id', 'ledgers', 'CASCADE'],
  ['budgets', 'ledger_id', 'ledgers', 'CASCADE'],
  ['recurring_rules', 'ledger_id', 'ledgers', 'CASCADE'],
  ['goals', 'ledger_id', 'ledgers', 'CASCADE'],
  ['subscriptions', 'ledger_id', 'ledgers', 'CASCADE'],
  ['debts', 'ledger_id', 'ledgers', 'CASCADE'],
  ['notifications', 'ledger_id', 'ledgers', 'CASCADE'],
  ['digest_runs', 'ledger_id', 'ledgers', 'CASCADE'],
  // 审计要留着：删账本不该连带抹掉这个账本的历史痕迹（deleteLedgerCascade 也不再显式删它）
  ['audit_logs', 'ledger_id', 'ledgers', 'SET NULL'],
  ['ai_drafts', 'ledger_id', 'ledgers', 'CASCADE'],
  ['import_jobs', 'ledger_id', 'ledgers', 'CASCADE'],
  ['api_tokens', 'ledger_id', 'ledgers', 'CASCADE'],
  // —— 用户域：硬删用户前已迁走 / 删掉 / 吊销
  ['sessions', 'user_id', 'users', 'CASCADE'],
  ['ledger_members', 'user_id', 'users', 'CASCADE'],
  ['notifications', 'user_id', 'users', 'CASCADE'],
  ['ai_drafts', 'user_id', 'users', 'CASCADE'],
  ['api_tokens', 'user_id', 'users', 'CASCADE'],
  ['api_idempotency', 'token_id', 'api_tokens', 'CASCADE'],
  ['audit_logs', 'user_id', 'users', 'SET NULL'],
  ['transactions', 'user_id', 'users', 'RESTRICT'],
  ['splits', 'user_id', 'users', 'RESTRICT'],
  ['attachments', 'user_id', 'users', 'RESTRICT'],
  ['import_jobs', 'user_id', 'users', 'RESTRICT'],
  ['subscriptions', 'created_by_user_id', 'users', 'RESTRICT'],
  // —— 流水从属：彻底删除（purgeTransactions）与删账本都已经在删它们
  ['transaction_tags', 'transaction_id', 'transactions', 'CASCADE'],
  ['splits', 'transaction_id', 'transactions', 'CASCADE'],
  ['attachments', 'txn_id', 'transactions', 'CASCADE'],
  // —— 账户 / 分类：页面守卫是「有引用就不能硬删，只能归档」，数据库再兜一层
  ['budgets', 'account_id', 'accounts', 'RESTRICT'],
  ['goals', 'account_id', 'accounts', 'RESTRICT'],
  ['debts', 'account_id', 'accounts', 'RESTRICT'],
  ['subscriptions', 'account_id', 'accounts', 'RESTRICT'],
  ['budgets', 'category_id', 'categories', 'RESTRICT'],
  ['subscriptions', 'category_id', 'categories', 'RESTRICT'],
  ['categories', 'parent_id', 'categories', 'CASCADE'],
  // —— 删订阅时已扣出来的流水不受影响
  ['transactions', 'subscription_id', 'subscriptions', 'SET NULL'],
  ['transaction_tags', 'tag_id', 'tags', 'CASCADE'],
];

/** 清单里的外键按表分组（重建按表做，一条外键都不能漏） */
const FK_SPECS = FOREIGN_KEYS.map(([table, column, parent, onDelete]) => ({ table, column, parent, onDelete }));

/** 某张表声明了、但库里还没建出来的外键（幂等判断用：已经加过的库重复启动直接跳过） */
function missingForeignKeys(table, specs) {
  // 连 ON DELETE 策略一起比：只改策略（audit_logs.ledger_id 从 CASCADE 改成 SET NULL）也要重建，
  // 否则清单改了、库里的约束还是老策略，改动等于没生效
  const rows = all(`PRAGMA foreign_key_list(${table})`);
  const have = new Set(rows.map((r) => `${r.from}|${r.table}|${String(r.on_delete).toUpperCase()}`));
  // 同一列挂了两条外键（上一轮迁移没剥掉旧的）同样要重建：留着旧策略等于没改
  const seen = new Set();
  const dup = new Set();
  for (const r of rows) {
    const key = `${r.from}|${r.table}`;
    if (seen.has(key)) dup.add(key);
    seen.add(key);
  }
  return specs.filter((s) => !have.has(`${s.column}|${s.parent}|${s.onDelete}`)
    || dup.has(`${s.column}|${s.parent}`));
}

/** 把 CREATE TABLE 的定义体按顶层逗号切开（括号与引号里的逗号不算分隔符） */
function splitTopLevel(body) {
  const out = [];
  let depth = 0;
  let quote = null;
  let cur = '';
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      cur += ch;
      if (ch === quote) {
        if (body[i + 1] === quote) cur += body[++i]; // 转义写法：连着两个
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; cur += ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/**
 * 在现有建表语句的列定义后面补上 REFERENCES 子句。
 * 直接改库里的原建表语句（而不是另抄一份新结构）：保证除多出外键外，列、类型、默认值、约束逐字不变，
 * 以后 ensureColumn 加的列也不会在重建时丢。
 * @throws {Error} 清单里的列在建表语句里找不到时抛错（宁可整次迁移回滚，也不静默少加一条外键）
 */
function withForeignKeys(body, specs, table) {
  const pending = new Map(specs.map((s) => [s.column, s]));
  const items = splitTopLevel(body).map((item) => {
    // 只有列定义以标识符开头；UNIQUE(...) / PRIMARY KEY (...) 这类表级约束首字符不是标识符 + 空白
    const m = /^\s*"?([A-Za-z_][A-Za-z0-9_]*)"?\s/.exec(item);
    const spec = m ? pending.get(m[1]) : null;
    if (!spec) return item;
    pending.delete(m[1]);
    // 存量库的列定义里可能已经带着上一轮迁移追加的 REFERENCES（策略变了要重建）：先剥掉再按新策略追加。
    // 不剥的话同一列会留下两条外键，**旧策略还在生效**（CASCADE 会照样把审计删掉，SET NULL 等于没改）。
    const stripped = item.replace(
      /\s+REFERENCES\s+["`]?[A-Za-z_][A-Za-z0-9_]*["`]?\s*\(\s*["`]?[A-Za-z_][A-Za-z0-9_]*["`]?\s*\)\s*(?:ON\s+DELETE\s+(?:CASCADE|SET\s+NULL|RESTRICT|NO\s+ACTION))?/gi,
      ''
    );
    return `${stripped.trimEnd()} REFERENCES ${spec.parent}(id) ON DELETE ${spec.onDelete}`;
  });
  if (pending.size) {
    throw new Error(`表 ${table} 的建表语句里找不到列：${[...pending.keys()].join('、')}`);
  }
  return items.join(',');
}

/**
 * 迁移前清掉悬空引用：按新外键逐条 DELETE / UPDATE，否则带着脏数据重建出来的库
 * `PRAGMA foreign_key_check` 会一直报不一致，而这些行本来就是「指向不存在父行」的坏数据。
 * 处理方式与外键语义保持一致：CASCADE 的子行跟着父行删；SET NULL 与「可空的 RESTRICT 列」置空（数据留着）；
 * NOT NULL 的列（CASCADE / RESTRICT）没法置空，只能删行 —— 这是唯一会丢数据的分支：**默认中止整批迁移**，
 * 确认这些行可以删掉、显式设了 HL_FK_DROP_ORPHANS 才删，并在日志里点名、留 rowid 样本。
 * @returns {number} 清理的总行数
 */
/** 外键迁移里删掉过行的账本：迁移成功后要各重算一次余额（见 migrateForeignKeys） */
const ledgersNeedingRecalc = new Set();

function cleanOrphans(specs) {
  let total = 0;
  const notes = [];
  for (const { table, column, parent, onDelete } of specs) {
    const col = all(`PRAGMA table_info("${table}")`).find((r) => r.name === column);
    if (!col) throw new Error(`表 ${table} 没有列 ${column}`);
    const where = `"${column}" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "${parent}" p WHERE p.id = "${table}"."${column}")`;
    const n = Number(get(`SELECT COUNT(*) AS c FROM "${table}" WHERE ${where}`)?.c || 0);
    if (!n) continue;
    if (onDelete === 'SET NULL' || (onDelete === 'RESTRICT' && Number(col.notnull) === 0)) {
      run(`UPDATE "${table}" SET "${column}" = NULL WHERE ${where}`);
      notes.push(`${table}.${column} 置空 ${n} 行`);
    } else {
      // 这一列是 NOT NULL：没法置空，加外键只能删掉这些行。删的是真实数据（流水 / 附件 / 导入记录），
      // 而启动时自动删不可逆、删完也不重算账户余额 —— 所以默认中止整批迁移，由人决定；库保持原结构、照常能跑。
      const sample = all(`SELECT rowid AS rid FROM "${table}" WHERE ${where} LIMIT 5`).map((r) => Number(r.rid));
      const sampleText = `${sample.join('、')}${n > sample.length ? ' …' : ''}`;
      if (!envBool('HL_FK_DROP_ORPHANS')) {
        throw new Error(
          `${table}.${column}（外键 ${onDelete}）有 ${n} 行指向已不存在的 ${parent}（rowid 示例：${sampleText}）` +
          `—— 这一列是 NOT NULL，加外键只能删掉这些行。为免静默丢数据，本批迁移已中止（库保持原结构，功能不受影响，下次启动会再试）。` +
          `先查清这些行：SELECT * FROM "${table}" WHERE "${column}" IS NOT NULL ` +
          `AND NOT EXISTS (SELECT 1 FROM "${parent}" p WHERE p.id = "${table}"."${column}")；` +
          `确认可以删掉再设 HL_FK_DROP_ORPHANS=true 重启`
        );
      }
      // 删掉的行所属账本要重算余额：这些流水原本算在 accounts.balance_cents 里，
      // 迁移流程里没有别的地方会重算 —— 不补这一次，余额与流水合计就永久对不上，
      // 界面上也没有任何不一致信号，应用里也没有「重算全部余额」的入口。
      if (tableColumns(table).some((c) => c.name === 'ledger_id')) {
        for (const r of all(`SELECT DISTINCT ledger_id FROM "${table}" WHERE ${where}`)) {
          const id = Number(r.ledger_id);
          if (id) ledgersNeedingRecalc.add(id);
        }
      }
      run(`DELETE FROM "${table}" WHERE ${where}`);
      notes.push(`${table}.${column} 删除 ${n} 行（HL_FK_DROP_ORPHANS 已开，rowid 示例：${sampleText}）`);
    }
    total += n;
  }
  console.log(`[db] 外键迁移：清理悬空引用 ${total} 行${notes.length ? `（${notes.join('；')}）` : ''}`);
  return total;
}

/**
 * 重建一张表以加上外键（SQLite 不支持 ALTER TABLE ... ADD CONSTRAINT）。
 * 建新表 → 拷数据 → 删旧表 → 改名 → 补回索引与自增水位。
 * 外键在迁移期间是关掉的（SQLite 官方要求），所以删旧表不会连带删掉子表数据。
 */
function rebuildTableWithForeignKeys(table, specs) {
  const row = get(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`, table);
  if (!row || !row.sql) throw new Error(`找不到表 ${table} 的建表语句`);
  const indexes = all(`SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`, table);
  const seq = get(`SELECT seq FROM sqlite_sequence WHERE name = ?`, table);
  const open = row.sql.indexOf('(');
  const close = row.sql.lastIndexOf(')');
  const body = withForeignKeys(row.sql.slice(open + 1, close), specs, table);
  const tail = row.sql.slice(close + 1);
  const tmp = `${table}__fk_mig`;
  db.exec(`DROP TABLE IF EXISTS ${tmp}`);
  db.exec(`CREATE TABLE ${tmp} (${body})${tail}`);
  const cols = tableColumns(table).map((c) => `"${c}"`).join(', ');
  db.exec(`INSERT INTO ${tmp} (${cols}) SELECT ${cols} FROM ${table}`);
  db.exec(`DROP TABLE ${table}`);
  db.exec(`ALTER TABLE ${tmp} RENAME TO ${table}`);
  for (const idx of indexes) db.exec(idx.sql);
  // AUTOINCREMENT 的水位不能因为重建回退（否则删过的 id 会被重新用上）
  if (seq) {
    run('DELETE FROM sqlite_sequence WHERE name IN (?, ?)', table, tmp);
    run('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)', table, Number(seq.seq));
  }
}

/**
 * 本次启动的外键迁移是否失败过：失败时库保持原结构，下面的 schema 版本段不能把 user_version 写成「已到位」。
 */
let fkMigrationFailed = false;

/**
 * 给存量库补上外键（幂等：已经加过的表直接跳过）。
 * 失败时整批回滚、库保持原结构，只打错误日志 —— 没有外键时应用照旧能跑，不能因为加约束把服务起不来。
 * @returns {boolean} 本次是否真的重建过表
 */
function migrateForeignKeys() {
  const byTable = new Map();
  for (const spec of FK_SPECS) {
    if (!byTable.has(spec.table)) byTable.set(spec.table, []);
    byTable.get(spec.table).push(spec);
  }
  const pending = [];
  for (const [table, specs] of byTable) {
    if (missingForeignKeys(table, specs).length) pending.push({ table, specs });
  }
  if (!pending.length) return false;

  console.log(`[db] 外键迁移：重建 ${pending.length} 张表（${pending.map((p) => p.table).join('、')}）`);
  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec('PRAGMA legacy_alter_table = ON;');
  try {
    tx(() => {
      cleanOrphans(FK_SPECS);
      for (const { table, specs } of pending) rebuildTableWithForeignKeys(table, specs);
    });
  } catch (e) {
    fkMigrationFailed = true;
    console.error(`[db] 外键迁移失败，已整批回滚（库保持原结构，功能不受影响）：${e.message}`);
    return false;
  } finally {
    db.exec('PRAGMA legacy_alter_table = OFF;');
    db.exec('PRAGMA foreign_keys = ON;');
  }
  // 表结构变了：预编译语句缓存里的旧语句作废（node:sqlite 会自己重新 prepare，这里只是顺手清干净）
  cache.clear();
  // 迁移里删过孤儿行的账本：余额要按剩下的流水重算（见 cleanOrphans 的说明）
  for (const id of ledgersNeedingRecalc) {
    try { recalcBalances(id); } catch (e) { console.error(`[db] 外键迁移后重算账本 ${id} 的余额失败：${e.message}`); }
  }
  ledgersNeedingRecalc.clear();
  return true;
}

migrateForeignKeys();

/* --------------------------- 通知去重键回填 --------------------------- */

/**
 * 把老通知 body 末尾的去重键抽进 dedupe_key 列（只补 dedupe_key IS NULL 的行，幂等）。
 * 正则与 views/notifications.ejs 的剥离规则同源：`|ASCII 标识符` + 至少一个 `:段`，且在末尾。
 * 抽不出来的行留 NULL —— 那是历史提醒，当期去重用不上，不影响后续提醒。
 */
{
  const KEY_RE = /\|([A-Za-z][A-Za-z0-9_.-]*(?::[^\s|]+)+)$/;
  const rows = all('SELECT id, body FROM notifications WHERE dedupe_key IS NULL AND body IS NOT NULL');
  let filled = 0;
  for (const r of rows) {
    const m = KEY_RE.exec(String(r.body));
    if (m) { run('UPDATE notifications SET dedupe_key = ? WHERE id = ?', m[1], r.id); filled++; }
  }
  if (filled) console.log(`[db] 已回填通知去重键 ${filled} 条`);
}

/* --------------------------- schema 版本与启动巡检 --------------------------- */

/**
 * 建表 / 补列 / 建索引 / 加外键都是幂等的，这里只把当前结构版本写进 user_version（改的是文件头，不动任何数据），
 * 供以后判断「库比代码旧」；不做降级：库版本比代码新时只打警告。
 *
 * 版本 2：给 22 张表补上真外键（见上面的 FOREIGN_KEYS），建表块本身不变 —— 老镜像回滚后
 * `CREATE TABLE IF NOT EXISTS` 不会重建已存在的表，**外键会留在库里**。
 * ⚠️ 所以回滚到不带外键的镜像不是「照旧能跑」：旧代码的删除路径会被外键拦住
 * （硬删用户直接 `DELETE FROM users`、删账本的删表顺序与 RESTRICT 冲突）。记账 / 报表 / 导入导出不受影响，
 * 要退到更早的版本得先在库里把外键拆掉。详见 deploy/README.md 的「手动回滚」一节。
 * 数据也不跟着回滚：迁移时清掉的悬空引用行不会自己回来。
 * 版本 3：`audit_logs.ledger_id` 从 CASCADE 改成 SET NULL —— 删账本不再连带删掉这个账本的审计痕迹
 * （`deleteLedgerCascade` 也不再显式删 audit_logs）。策略变化同样由 `missingForeignKeys` 检测并重建该表，
 * 数据原样保留，指向已删账本的 ledger_id 置空。
 * 版本号只是给人和以后的迁移看的，真正决定要不要重建的是每张表的外键是否已经存在。
 * ⚠️ 所以外键迁移失败时**不能**把 user_version 写成新版本：那会让「库比代码旧」这个判断永远失效，
 * 以后没人知道这批迁移其实没跑成。失败就保持旧版本号，下次启动照旧重试（迁移本身是幂等的）。
 */
const SCHEMA_VERSION = 3;
const dbVersion = Number(get('PRAGMA user_version')?.user_version || 0);
if (dbVersion < SCHEMA_VERSION) {
  if (fkMigrationFailed) {
    console.warn(`[db] 外键迁移未完成，schema 版本保持 ${dbVersion}（不写成 ${SCHEMA_VERSION}）—— 下次启动会重试`);
  } else {
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    console.log(`[db] schema 版本 ${dbVersion} → ${SCHEMA_VERSION}`);
  }
} else if (dbVersion > SCHEMA_VERSION) {
  console.warn(`[db] 库 schema 版本 ${dbVersion} 高于代码支持的 ${SCHEMA_VERSION}，请先升级代码`);
}

/**
 * 外键巡检（只读）：迁移清完悬空引用后这里应当恒为空。
 * 留着是为了以后新加外键、或有人绕过应用直接写库时，存量库里的不一致能在启动时现形——只告警，不自动删数据。
 */
const fkViolations = all('PRAGMA foreign_key_check');
if (fkViolations.length) console.warn(`[db] 外键巡检发现 ${fkViolations.length} 处不一致（只告警，未做任何修改）`);

/* ------------------------------- 账户类型常量 ------------------------------- */

const ACCOUNT_TYPES = [
  { key: 'cash', label: '现金', icon: '💵', nature: 'asset' },
  { key: 'debit', label: '储蓄卡', icon: '🏦', nature: 'asset' },
  { key: 'credit', label: '信用卡', icon: '💳', nature: 'liability' },
  { key: 'consumer_credit', label: '消费信贷（花呗/白条/月付）', icon: '🧾', nature: 'liability' },
  { key: 'virtual', label: '虚拟账户（支付宝/微信）', icon: '📱', nature: 'asset' },
  { key: 'money_market', label: '货币基金（余额宝/零钱通）', icon: '🪙', nature: 'asset' },
  { key: 'ecny', label: '数字人民币', icon: '💴', nature: 'asset' },
  { key: 'prepaid', label: '储值卡/预付', icon: '🎫', nature: 'asset' },
  { key: 'investment', label: '投资账户', icon: '📈', nature: 'asset' },
  { key: 'social_security', label: '社保公积金', icon: '🏛️', nature: 'asset' },
  { key: 'real_asset', label: '实物资产（房/车/贵金属）', icon: '🏡', nature: 'asset' },
  { key: 'receivable', label: '应收款（别人欠我）', icon: '📥', nature: 'asset' },
  { key: 'payable', label: '应付款（我欠别人）', icon: '📤', nature: 'liability' },
  { key: 'loan', label: '贷款/负债', icon: '🏚️', nature: 'liability' },
  { key: 'other', label: '其他', icon: '📦', nature: 'asset' },
];
const ACCOUNT_TYPE_MAP = Object.fromEntries(ACCOUNT_TYPES.map((t) => [t.key, t]));

/* -------------------------------- 交易类型常量 ------------------------------- */

const TXN_TYPES = [
  { key: 'expense', label: '支出', icon: '💸', color: '#f5222d', flow: 'out', group: '日常' },
  { key: 'income', label: '收入', icon: '💰', color: '#52c41a', flow: 'in', group: '日常' },
  { key: 'transfer', label: '转账', icon: '🔄', color: '#1677ff', flow: 'move', group: '日常' },
  { key: 'lend', label: '借出', icon: '📤', color: '#fa8c16', flow: 'out', group: '借贷' },
  { key: 'borrow', label: '借入', icon: '📥', color: '#fa8c16', flow: 'in', group: '借贷' },
  { key: 'repay_receive', label: '收回借款', icon: '↩️', color: '#13c2c2', flow: 'in', group: '借贷' },
  { key: 'repay_pay', label: '偿还借款', icon: '↪️', color: '#13c2c2', flow: 'out', group: '借贷' },
  { key: 'reimburse', label: '报销入账', icon: '🧾', color: '#722ed1', flow: 'in', group: '报销' },
  { key: 'refund', label: '退款', icon: '↩️', color: '#52c41a', flow: 'in', group: '日常' },
  { key: 'fee', label: '手续费', icon: '🏷️', color: '#8c8c8c', flow: 'out', group: '金融' },
  { key: 'interest', label: '利息收入', icon: '🏦', color: '#52c41a', flow: 'in', group: '金融' },
  { key: 'invest_buy', label: '投资买入', icon: '📉', color: '#1677ff', flow: 'move', group: '投资' },
  { key: 'invest_sell', label: '投资卖出', icon: '📈', color: '#fa541c', flow: 'move', group: '投资' },
  { key: 'adjust', label: '余额调整', icon: '⚖️', color: '#8c8c8c', flow: 'adjust', group: '其他' },
];
const TXN_TYPE_MAP = Object.fromEntries(TXN_TYPES.map((t) => [t.key, t]));
/** 记一笔时最常见的四项，其余收在“更多类型”里 */

/* --------------------------------- 分类种子 -------------------------------- */

const EXPENSE_SEED = [
  ['餐饮', '🍽️', '#ff7a45', ['早餐:🥣', '午餐:🍚', '晚餐:🍜', '外卖:🛵', '零食:🍪', '饮料:🧋', '咖啡:☕', '水果:🍎', '下馆子:🍢', '烟酒:🚬']],
  ['交通', '🚗', '#1677ff', ['公交:🚌', '地铁:🚇', '打车:🚕', '加油:⛽', '停车:🅿️', '过路费:🛣️', '洗车:🚿', '车辆保养:🔧', '车辆维修:🛠️', '车险:🛡️', '年检:📋', '火车:🚄', '飞机:✈️', '共享单车:🚲', '充电费:🔌']],
  ['购物', '🛍️', '#eb2f96', ['日用百货:🧺', '个护清洁:🧴', '家居用品:🛋️', '数码电器:📺', '家纺布艺:🧵', '五金工具:🔨', '礼品:🎁', '其他购物:🛒']],
  ['服饰', '👕', '#f759ab', ['上衣:👕', '裤装:👖', '鞋靴:👟', '内衣袜:🧦', '外套:🧥', '配饰:💍', '箱包:👜', '理发美发:💇']],
  ['居住', '🏠', '#722ed1', ['房租:🏠', '房贷:🏦', '物业费:🏢', '水费:🚰', '电费:💡', '燃气费:🔥', '取暖费:♨️', '宽带费:📶', '家政保洁:🧹', '家电维修:🛠️', '装修:🧱', '搬家费:📦']],
  ['通讯', '📱', '#13c2c2', ['手机话费:📱', '流量充值:🌐', '宽带:📡', '快递邮费:📮', '云服务:☁️']],
  ['娱乐', '🎮', '#fa541c', ['电影:🎬', '游戏:🎮', '演出展览:🎤', '会员订阅:📺', '酒吧:🍺', 'KTV:🎙️', '玩具:🧸', '书籍影音:📚', '旅游门票:🎫']],
  ['医疗健康', '🏥', '#ff4d4f', ['门诊:🩺', '药品:💊', '住院:🛏️', '体检:📋', '牙科:🦷', '眼科:👁️', '保健品:🧴', '医疗器械:🩹', '心理咨询:🧠', '疫苗:💉']],
  ['保险', '🛡️', '#40a9ff', ['重疾险:🛡️', '医疗险:🏥', '寿险:📜', '意外险:⚠️', '车险:🚗', '财产险:🏠', '社保:🏛️', '公积金:🏦']],
  ['教育', '🎓', '#2f54eb', ['学费:🎓', '培训费:📖', '教材文具:📕', '课外班:✏️', '在线课程:💻', '考试报名:📝', '考证:🎯']],
  ['人情往来', '🧧', '#f5222d', ['红包:🧧', '礼金:🎁', '请客:🍻', '孝敬长辈:👴', '随份子:💐', '慈善捐赠:❤️', '送礼:🎀']],
  ['育儿', '🍼', '#fa8c16', ['奶粉:🍼', '尿不湿:🧷', '童装:👶', '玩具:🧸', '早教:🎨', '托育:🏫', '儿童医疗:🏥', '儿童保险:🛡️']],
  ['宠物', '🐾', '#faad14', ['宠物主粮:🥫', '宠物零食:🦴', '宠物医疗:💉', '宠物用品:🧶', '宠物美容:✂️', '宠物寄养:🏠']],
  ['运动健身', '🏀', '#52c41a', ['健身卡:🏋️', '运动装备:👟', '球类:🏀', '场地费:⚽', '户外露营:⛺', '游泳:🏊', '赛事报名:🏅']],
  ['旅行', '✈️', '#08979c', ['机票:✈️', '酒店:🏨', '当地交通:🚗', '景点门票:🎫', '跟团游:🧳', '签证:📄', '旅行购物:🛍️', '旅行保险:🛡️']],
  ['美容护理', '💄', '#eb2f96', ['化妆品:💄', '护肤品:🧴', '美甲:💅', '美容SPA:💆', '医美:✨', '美睫:👁️']],
  ['数码科技', '💻', '#597ef7', ['手机:📱', '电脑:💻', '外设配件:🖱️', '软件购买:💿', '智能家居:🏠', '游戏设备:🕹️', '充电设备:🔌']],
  ['办公经营', '💼', '#1d39c4', ['办公用品:🖇️', '打印耗材:🖨️', '差旅:🧳', '团建:🎉', '软件服务:💻', '广告推广:📣', '设备采购:🖥️', '商务招待:🤝']],
  ['金融支出', '🧾', '#8c8c8c', ['手续费:🧾', '利息支出:💸', '税费:🧮', '罚款违约金:🚨', '信用卡年费:💳', '投资亏损:📉', '兑换损失:💱']],
  ['其他支出', '❓', '#8c8c8c', ['待分类:📦', '丢失:🔍', '其他:❓']],
  ['养老照护', '🧓', '#d48806', ['养老院:🏥', '居家照护:🧑‍⚕️', '护工保姆:👩‍⚕️', '适老改造:🛠️', '老年医疗:💊', '老年用品:🦯']],
  ['孕产', '🤰', '#eb2f96', ['产检:🩺', '分娩:🏥', '月子中心:🛏️', '月嫂育儿嫂:👩‍🍼', '孕婴用品:🍼', '孕期营养:🥗']],
];

const INCOME_SEED = [
  ['职业收入', '💼', '#52c41a', ['工资:💰', '奖金:🏆', '加班费:⏰', '补贴:🎫', '年终奖:🎊', '提成:📈', '公积金提取:🏛️']],
  ['经营收入', '🏪', '#13c2c2', ['营业收入:🏪', '项目款:📄', '分销分成:🤝', '带货佣金:🛒']],
  ['投资理财', '📈', '#fa541c', ['基金收益:📊', '股票收益:📈', '利息收入:🏦', '理财收益:💹', '债券收益:📜', '黄金收益:🥇', '房租收入:🏘️', '分红:🍰']],
  ['其他收入', '✨', '#722ed1', ['兼职外快:💼', '报销回款:🧾', '退款:↩️', '红包:🧧', '礼金:🎁', '中奖:🎰', '二手闲置:♻️', '保险理赔:🛡️', '赔偿:⚖️', '其他收入:❓', '奖学金助学金:🎓']],
  ['社会保障', '🏛️', '#40a9ff', ['养老金:🧓', '失业金:📄', '生育津贴:🤰', '低保:🤝', '工伤待遇:🩹']],
  ['副业收入', '💡', '#722ed1', ['稿费稿酬:✍️', '咨询顾问:💬', '设计制作:🎨', '直播打赏:🎥', '摆摊经营:🛒']],
];

/* ---------------------------------- 系统设置 -------------------------------- */

const DEFAULT_SETTINGS = {
  'site.name': '家账簿',
  'site.currency': 'CNY',
  // 自助注册默认关闭：需要邀请家人时，由管理员在「站点设置」里打开
  'site.allow_register': envBool('ALLOW_REGISTER') ? 'true' : 'false',
  'ai.enabled': 'false',
  'ai.base_url': 'https://open.bigmodel.cn/api/paas/v4',
  'ai.api_key': '',
  'ai.model': 'glm-4v-flash',
  'ai.vision': 'true',
  'ai.timeout_ms': '90000',
  'ai.auto_save': 'false',
  'security.login_max_fail': '10',
};

function getSetting(key, def = null) {
  const r = get('SELECT value FROM settings WHERE key = ?', key);
  return r ? r.value : def;
}
function setSetting(key, value) {
  run(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key, String(value ?? '')
  );
}

/* --------------------------------- 初始化逻辑 -------------------------------- */

function seedSystemCategories() {
  const count = get('SELECT COUNT(*) AS c FROM categories WHERE is_system = 1');
  if (count && Number(count.c) > 0) return;
  tx(() => {
    const insert = (name, kind, parentId, icon, color) =>
      run(
        'INSERT INTO categories (ledger_id, name, kind, parent_id, icon, color, is_system, sort_order) VALUES (NULL,?,?,?,?,?,1,?)',
        name, kind, parentId, icon, color, 0
      ).lastInsertRowid;

    const walk = (seed, kind) => {
      seed.forEach(([top, topIcon, color, children], i) => {
        const pid = insert(top, kind, null, topIcon, color);
        run('UPDATE categories SET sort_order = ? WHERE id = ?', i, pid);
        children.forEach((c, j) => {
          const [cname, cicon] = c.split(':');
          const cid = insert(cname, kind, pid, cicon || topIcon, color);
          run('UPDATE categories SET sort_order = ? WHERE id = ?', j, cid);
        });
      });
    };
    walk(EXPENSE_SEED, 'expense');
    walk(INCOME_SEED, 'income');
  });
}

/**
 * 存量库补齐系统分类（幂等、只增不改）。
 * 种子只在空库跑一次，之后新增的内置分类靠这里补进去：已存在的同名同级分类不动，
 * 用户自建分类（ledger_id 非空）不碰，也不会覆盖任何已有分类的名字与图标。
 * @returns {string[]} 本次新增的分类（"kind/一级" 或 "kind/一级/二级"），用于启动日志
 */
function syncSystemCategories() {
  const added = [];
  tx(() => {
    for (const [seed, kind] of [[EXPENSE_SEED, 'expense'], [INCOME_SEED, 'income']]) {
      seed.forEach(([top, topIcon, color, children], i) => {
        const parent = get(
          'SELECT id FROM categories WHERE is_system = 1 AND ledger_id IS NULL AND kind = ? AND parent_id IS NULL AND name = ?',
          kind, top
        );
        const pid = parent
          ? Number(parent.id)
          : Number(run(
            'INSERT INTO categories (ledger_id, name, kind, parent_id, icon, color, is_system, sort_order) VALUES (NULL,?,?,NULL,?,?,1,?)',
            top, kind, topIcon, color, i
          ).lastInsertRowid);
        if (!parent) added.push(`${kind}/${top}`);
        children.forEach((c, j) => {
          const [cname, cicon] = c.split(':');
          if (get(
            'SELECT id FROM categories WHERE is_system = 1 AND ledger_id IS NULL AND kind = ? AND parent_id = ? AND name = ?',
            kind, pid, cname
          )) return;
          run(
            'INSERT INTO categories (ledger_id, name, kind, parent_id, icon, color, is_system, sort_order) VALUES (NULL,?,?,?,?,?,1,?)',
            cname, kind, pid, cicon || topIcon, color, j
          );
          added.push(`${kind}/${top}/${cname}`);
        });
      });
    }
  });
  return added;
}

function seedSettings() {
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    if (get('SELECT key FROM settings WHERE key = ?', k) === undefined) setSetting(k, v);
  }
}

/** 为新账本创建默认账户 */
function createDefaultAccounts(ledgerId, currency = 'CNY') {
  const presets = [
    ['现金', 'cash', '💵'],
    ['支付宝', 'virtual', '📱'],
    ['微信钱包', 'virtual', '💬'],
    ['银行卡', 'debit', '🏦'],
    ['信用卡', 'credit', '💳'],
  ];
  tx(() => {
    presets.forEach(([name, type, icon], i) => {
      run(
        `INSERT INTO accounts (ledger_id, name, type, icon, currency, initial_cents, balance_cents, sort_order, created_at)
         VALUES (?,?,?,?,?,0,0,?,?)`,
        ledgerId, name, type, icon, currency, i, nowStr()
      );
    });
  });
}

/** 账本默认成员（拥有者） */
function addLedgerMember(ledgerId, userId, role = 'member', nickname = null) {
  run(
    `INSERT INTO ledger_members (ledger_id, user_id, role, nickname, joined_at) VALUES (?,?,?,?,?)
     ON CONFLICT(ledger_id, user_id) DO UPDATE SET role = excluded.role`,
    ledgerId, userId, role, nickname, nowStr()
  );
}

/** 新用户注册后自动给一个默认账本 */
function createDefaultLedger(userId, displayName) {
  // 三步同生共死：原来各自提交，中途失败（SQLITE_BUSY / 磁盘满 / 外键）会留下「账本行存在但没有任何
  // 成员」的孤儿 —— 任何人（含创建者）都看不到它、也删不掉（列表按成员查），只能进库手工清。
  // createDefaultAccounts 自带 tx，嵌套时是 SAVEPOINT。
  return tx(() => {
    const id = run(
      `INSERT INTO ledgers (name, kind, currency, icon, color, owner_id, note, created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      // 名字要截断：注册 / 初始化表单没限 display_name 的长度（匿名入口包体上限 64KB），
      // 60KB 的账本名会渲染进该账本所有成员每次请求的账本下拉，页面体积被一个字段拖垮
      `${String(displayName || '').slice(0, 30)}的账本`, 'personal', getSetting('site.currency', 'CNY'), '📒', '#4f7cff', userId, '注册时自动创建', nowStr()
    ).lastInsertRowid;
    addLedgerMember(id, userId, 'owner');
    createDefaultAccounts(id, getSetting('site.currency', 'CNY'));
    return id;
  });
}

/* ------------------------------- 余额重算引擎 -------------------------------- */

/**
 * 单笔交易对账户余额的影响（返回 [{accountId, delta}]）
 * 所有金额均为「分」
 */
function txnEffects(t) {
  const a = t.amount_base_cents;
  const out = [];
  const push = (id, d) => { if (id) out.push({ accountId: Number(id), delta: d }); };
  switch (t.type) {
    case 'expense':
    case 'lend':
    case 'repay_pay':
    case 'fee':
      push(t.account_id, -a);
      break;
    case 'income':
    case 'borrow':
    case 'repay_receive':
    case 'reimburse':
    case 'refund':
    case 'interest':
      push(t.account_id, a);
      break;
    case 'transfer':
      push(t.account_id, -a);
      push(t.to_account_id, a);
      break;
    case 'invest_buy':
      // 资金从出资账户流向投资账户
      push(t.account_id, -a);
      push(t.to_account_id, a);
      break;
    case 'invest_sell':
      push(t.to_account_id || t.account_id, -a);
      push(t.account_id, a);
      break;
    case 'adjust':
      push(t.account_id, a);
      break;
    default:
      push(t.account_id, -a);
  }
  return out;
}

/**
 * 重算某账本全部账户余额（幂等，写入后调用）
 *
 * 聚合下推到 SQL：下面每个 UNION 分支都对应 txnEffects 的一个 case（口径必须逐条一致，
 * 改这里就要同步改 txnEffects，反之亦然）。原来把整本账的流水物化成 JS 数组再逐行累加 ——
 * 实测 40 万行时单次写入约 1.2 秒、堆峰值约 130MB，而且全程同步阻塞事件循环（/healthz 也被挂住）。
 * 更彻底的方案是「余额列 + 增量 delta」，那样每次写入只动一行；这里先解决物化与逐行累加的开销。
 */
function recalcBalances(ledgerId) {
  const accounts = all('SELECT id, initial_cents FROM accounts WHERE ledger_id = ?', ledgerId);
  // push(id, d) 只在 id 为真时才记（0 与 NULL 都不记），所以每一趟都带 IS NOT NULL AND != 0。
  // 5 个 UNION 分支按「付款侧 / 收款侧」合并成 2 趟（实测 20 万行 734ms → 238ms），口径逐条不变：
  //   · 付款侧：income / borrow / repay_receive / reimburse / refund / interest / adjust 与 invest_sell 记 +a，
  //             transfer / invest_buy 与未知类型记 -a
  //   · 收款侧：transfer / invest_buy 记 +a（to_account_id 为空就不记，与原来一致）；
  //             invest_sell 从 COALESCE(to_account_id, account_id) 扣 -a
  // 收款侧的 id 表达式写成 CASE 而不是统一 COALESCE：transfer 的 to_account_id 为空时不能退到 account_id，
  // 那样会给付款账户凭空加钱（内核会拦这种写法，但存量脏数据可能存在）。
  const deltas = all(
    `SELECT id, SUM(delta) AS d FROM (
       SELECT account_id AS id,
              CASE WHEN type IN ('income','borrow','repay_receive','reimburse','refund','interest','adjust','invest_sell')
                   THEN amount_base_cents ELSE -amount_base_cents END AS delta
         FROM transactions
        WHERE ledger_id = ? AND deleted_at IS NULL AND account_id IS NOT NULL AND account_id != 0
       UNION ALL
       SELECT CASE WHEN type = 'invest_sell' THEN COALESCE(to_account_id, account_id) ELSE to_account_id END AS id,
              CASE WHEN type = 'invest_sell' THEN -amount_base_cents ELSE amount_base_cents END AS delta
         FROM transactions
        WHERE ledger_id = ? AND deleted_at IS NULL AND type IN ('transfer','invest_buy','invest_sell')
          AND (CASE WHEN type = 'invest_sell' THEN COALESCE(to_account_id, account_id) ELSE to_account_id END) IS NOT NULL
          AND (CASE WHEN type = 'invest_sell' THEN COALESCE(to_account_id, account_id) ELSE to_account_id END) != 0
     ) GROUP BY id`,
    ledgerId, ledgerId,
  );
  const delta = new Map(deltas.map((r) => [Number(r.id), Number(r.d) || 0]));
  tx(() => {
    for (const acc of accounts) {
      const v = Number(acc.initial_cents) + (delta.get(Number(acc.id)) || 0);
      run('UPDATE accounts SET balance_cents = ? WHERE id = ?', v, acc.id);
    }
  });
}

/* --------------------------------- 对外导出 -------------------------------- */

let initialized = false;
function init() {
  if (initialized) return;
  seedSystemCategories();
  // 新增的内置分类补进存量库（只增不改，幂等）；没新增就什么都不做
  const synced = syncSystemCategories();
  if (synced.length) {
    console.log(`[db] 已补齐系统分类 ${synced.length} 个：${synced.slice(0, 8).join('、')}${synced.length > 8 ? ' 等' : ''}`);
  }
  seedSettings();
  initialized = true;
  // 清理过期会话
  run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
}

module.exports = {
  db, all, get, run, tx, isFatalSqliteError,
  DATA_DIR, DB_FILE, nowStr, todayStr,
  // tableColumns：测试用它核对增量迁移（ensureColumn）有没有真的补上列
  tableColumns,
  // FOREIGN_KEYS：test/verify-fk.js 用它核对每一条外键都真的建出来了
  FOREIGN_KEYS,
  ACCOUNT_TYPES, ACCOUNT_TYPE_MAP,
  TXN_TYPES, TXN_TYPE_MAP,
  getSetting, setSetting,
  init,
  createDefaultLedger, createDefaultAccounts, addLedgerMember,
  txnEffects, recalcBalances,
  // SCHEMA_VERSION：还原校验用 —— 库比代码新才该拒，不能拿「当前库的 user_version」当上限
  //（外键迁移中止期间当前库停在旧版本号，会把所有较新的备份都拒掉）
  SCHEMA_VERSION,
  // 外键迁移状态：healthz 与运维排查用（迁移中止时库保持旧结构、照常能跑，但外键缺失）
  fkMigrationState: () => ({ failed: fkMigrationFailed, dbVersion, schemaVersion: SCHEMA_VERSION }),
};
