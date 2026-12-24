'use strict';
/**
 * 演示数据种子脚本（仅用于演示/截图，独立 DATA_DIR，不影响真实数据）
 * 用法：SEED_ADMIN_PASSWORD=你的演示口令 DATA_DIR=./data-demo node scripts/seed-demo.js --yes
 *
 * DATA_DIR 必须显式给出（环境变量或 --data-dir=<目录>）：脚本**不读仓库 .env、也不缺省到仓库 data/** ——
 * 空库 / 新部署 / 恢复成空库时顺手一跑，就会把演示管理员、30 笔流水与「识别后自动入库」开关灌进生产库。
 * 动手前先打印目标库绝对路径与库里的用户数 / 账本数；库里已有任何用户或账本时直接拒绝运行。
 * 口令必须通过环境变量传入（至少 8 位），脚本不内置任何默认口令或 API Key。
 */
const path = require('node:path');
const fs = require('node:fs');
const readline = require('node:readline');
const { DatabaseSync } = require('node:sqlite');

const flags = { yes: false, dataDir: '' };
for (const a of process.argv.slice(2)) {
  if (a === '--yes' || a === '-y') flags.yes = true;
  else if (a.startsWith('--data-dir=')) flags.dataDir = a.slice('--data-dir='.length);
  else { console.error(`未知参数: ${a}`); process.exit(1); }
}

const USAGE = [
  '用法: SEED_ADMIN_PASSWORD=<演示口令> DATA_DIR=<空的数据目录> node scripts/seed-demo.js --yes',
  '     （也可用 --data-dir=<目录> 代替环境变量）',
  'DATA_DIR 必须显式给出：脚本不读仓库 .env，也不缺省到仓库 data/',
].join('\n');

// ⚠️ 必须在 loadEnvFile() 之前判断：仓库 / 宿主的 .env 里常有 DATA_DIR（可能就是生产库），不能让它替用户做决定
const dataDir = flags.dataDir || process.env.DATA_DIR || '';
if (!dataDir) {
  console.error(USAGE);
  process.exit(1);
}
const dataDirAbs = path.resolve(dataDir);
const dbFile = path.join(dataDirAbs, 'homeledger.db');

/**
 * 只读探一眼目标库（不写任何东西）：确认之前不 require src/db —— 那个模块一加载就会 mkdirSync(DATA_DIR) 并打开库。
 * @returns {{exists:boolean, users:number, ledgers:number}} 库文件不存在时按空库算（用户数 / 账本数都是 0）
 */
function probe() {
  if (!fs.existsSync(dbFile)) return { exists: false, users: 0, ledgers: 0 };
  let conn;
  try {
    conn = new DatabaseSync(dbFile, { readOnly: true });
  } catch {
    // WAL 库缺 -shm/-wal（库正在跑，或只剩 .db 副本）时只读打不开：换读写连接再探一次
    try { conn = new DatabaseSync(dbFile); } catch (e) {
      console.error(`❌ 打不开目标库: ${dbFile}（${e.message}）`);
      process.exit(1);
    }
  }
  try {
    conn.exec('PRAGMA busy_timeout = 5000;');
    const c = (sql) => { try { return Number(conn.prepare(sql).get()?.c || 0); } catch { return 0; } };
    return { exists: true, users: c('SELECT COUNT(*) AS c FROM users'), ledgers: c('SELECT COUNT(*) AS c FROM ledgers') };
  } finally {
    try { conn.close(); } catch { /* 探针连接关不掉也无妨 */ }
  }
}

const stats = probe();
console.log(`目标库: ${dbFile}${stats.exists ? '' : '（尚不存在，将新建）'}`);
console.log(`库内用户 ${stats.users} 个 / 账本 ${stats.ledgers} 个`);
if (stats.users > 0 || stats.ledgers > 0) {
  console.error('❌ 库里已经有用户或账本：演示数据只播种空库，拒绝运行（请换一个空的 DATA_DIR）');
  process.exit(1);
}

/** 带 --yes 直接放行；交互终端问一次 y/N；非交互环境（CI / docker exec）一律拒绝 */
async function confirmOrExit() {
  if (flags.yes) return;
  if (!process.stdin.isTTY) {
    console.error('❌ 没带 --yes 且不是交互终端 → 不做任何修改');
    console.error(`   确认上面这个库（${dbFile}）可以灌演示数据之后，带 --yes 重跑`);
    process.exit(1);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) => rl.question('确认往上面这个库播种演示数据吗？输入 y 继续: ', resolve));
  rl.close();
  if (!/^y(es)?$/i.test(answer.trim())) {
    console.error('已取消，未做任何修改');
    process.exit(1);
  }
}

function d(offsetDays) {
  const t = new Date(Date.now() - offsetDays * 86400000);
  // 取本地日期：toISOString 是 UTC，凌晨跑种子会把「昨天」记成「前天」
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}

async function main() {
  await confirmOrExit();
  // 确认过才加载应用模块（src/db.js 一 require 就会建目录并打开库）；.env 里的 DATA_DIR 不许改掉刚才确认过的目标
  require('../src/lib/env').loadEnvFile();
  process.env.DATA_DIR = dataDirAbs;
  const db = require('../src/db');
  const auth = require('../src/lib/auth');
  const util = require('../src/lib/util');
  const txn = require('../src/lib/txn');
  const att = require('../src/lib/attachments');

  // 系统分类、默认设置、汇率都由 db.init() 播种；不调用它下面的分类查询会全部落空
  db.init();
  // 探针到确认之间可能已经有人建了用户 / 账本：再核一次，仍然只播种空库
  if (Number(db.get('SELECT COUNT(*) AS c FROM users')?.c || 0) > 0
      || Number(db.get('SELECT COUNT(*) AS c FROM ledgers')?.c || 0) > 0) {
    console.error('❌ 库里已经有用户或账本，拒绝播种');
    process.exit(1);
  }
  const password = String(process.env.SEED_ADMIN_PASSWORD || '');
  if (password.length < 8) {
    console.error('请通过环境变量 SEED_ADMIN_PASSWORD 提供演示账号口令（至少 8 位）');
    process.exit(1);
  }
  // 1. 管理员 + 默认账本/账户
  const info = db.run(
    'INSERT INTO users (username, password_hash, display_name, avatar_color, is_admin, created_at) VALUES (?,?,?,?,1,?)',
    'admin', auth.hashPassword(password), '小夏', util.colorFor('demo'), db.nowStr()
  );
  const uid = Number(info.lastInsertRowid);
  const ledgerId = Number(db.createDefaultLedger(uid, '小夏'));
  db.run('UPDATE ledgers SET name = ? WHERE id = ?', '家的账本', ledgerId);
  db.setSetting('site.name', '家账簿');
  // 演示环境不配 AI Key：AI 记账走内置规则引擎，零外部依赖
  db.setSetting('ai.enabled', 'true');
  db.setSetting('ai.auto_save', 'true');
  db.setSetting('ai.api_key', '');
  db.setSetting('ai.model', 'glm-4v-flash');

  const acc = {};
  for (const r of db.all('SELECT id, name FROM accounts WHERE ledger_id = ?', ledgerId)) acc[r.name] = Number(r.id);
  // 分类按「类型 + 名称」取：礼金/红包/车险/玩具等在收支两侧或多个一级分类下重名，只按名称取会选错
  const cat = {};
  for (const r of db.all("SELECT id, name, kind FROM categories WHERE parent_id IS NOT NULL AND is_system = 1")) {
    const key = `${r.kind}:${r.name}`;
    if (!cat[key]) cat[key] = Number(r.id);
  }
  const topCat = {};
  for (const r of db.all("SELECT id, name, kind FROM categories WHERE parent_id IS NULL AND is_system = 1")) {
    const key = `${r.kind}:${r.name}`;
    if (!topCat[key]) topCat[key] = Number(r.id);
  }
  const missing = new Set();
  const cid = (kind, name) => {
    const key = `${kind === 'income' ? 'income' : 'expense'}:${name}`;
    const id = cat[key] || topCat[key] || null;
    if (!id) missing.add(key);
    return id;
  };

  // 2. 账单图片（演示收据）
  const receiptPath = path.join(__dirname, '..', 'test', 'fixtures', 'receipt.png');
  let receiptDataUrl = null;
  if (fs.existsSync(receiptPath)) {
    receiptDataUrl = 'data:image/png;base64,' + fs.readFileSync(receiptPath).toString('base64');
  } else {
    console.log('⚠️ 未找到 receipt.png，将跳过附件演示');
  }

  // 3. 交易流水：近 30 天
  const T = (date, type, yuan, accName, catName, opt = {}) => txn.createTransaction(ledgerId, uid, {
    type, amount_cents: Math.round(yuan * 100), account_id: acc[accName],
    category_id: catName ? cid(type, catName) : null, txn_date: date, currency: 'CNY',
    note: opt.note || null, merchant: opt.merchant || null, source: opt.source || 'manual',
    to_account_id: opt.to ? acc[opt.to] : null, ai_json: opt.ai || null,
  });

  // 工资 + 房租 + 大额
  T(d(15), 'income', 18500, '银行卡', '工资', { note: '9月工资', merchant: '公司' });
  T(d(15), 'expense', 4200, '银行卡', '房租', { note: '9月房租', merchant: '房东' });
  T(d(14), 'transfer', 5000, '银行卡', null, { to: '微信钱包', note: '补充零钱' });
  T(d(13), 'transfer', 2000, '银行卡', null, { to: '支付宝', note: '充值' });
  T(d(12), 'income', 200, '现金', '礼金', { note: '生日红包' });
  T(d(24), 'transfer', 3000, '微信钱包', null, { to: '银行卡', note: '零钱转入银行卡' });
  T(d(23), 'expense', 299, '支付宝', '手机话费', { note: '宽带年费摊销', merchant: '运营商' });
  T(d(22), 'expense', 168.5, '微信钱包', '水果', { merchant: '盒马鲜生' });
  T(d(21), 'expense', 35.8, '微信钱包', '早餐', { merchant: '巴比馒头' });
  T(d(20), 'expense', 226, '支付宝', '电费', { note: '8月电费', merchant: '国家电网' });
  T(d(19), 'expense', 89, '信用卡', '下馆子', { merchant: '海底捞' });
  T(d(18), 'expense', 45.9, '支付宝', '打车', { merchant: '滴滴出行' });
  T(d(17), 'expense', 132.4, '微信钱包', '水果', { merchant: '鲜丰超市' });
  T(d(16), 'expense', 1200, '信用卡', '上衣', { merchant: '优衣库' });
  T(d(15), 'expense', 58, '微信钱包', '午餐', { merchant: '公司食堂' });
  T(d(14), 'expense', 99, '支付宝', '会员订阅', { note: '视频网站年卡', merchant: '爱奇艺' });
  T(d(13), 'expense', 328, '信用卡', '下馆子', { merchant: '西贝莜面村' });
  T(d(12), 'expense', 46.5, '微信钱包', '水果', { merchant: '叮咚买菜' });
  T(d(11), 'expense', 200, '银行卡', '孝敬长辈', { note: '每月孝亲' });
  T(d(10), 'expense', 15, '现金', '零食', { merchant: '便利店' });
  T(d(9), 'expense', 3699, '信用卡', '数码电器', { merchant: '京东', note: '空气炸锅+吸尘器' });
  T(d(8), 'expense', 76.8, '微信钱包', '午餐', { merchant: '外婆家' });
  T(d(7), 'expense', 42.3, '支付宝', '打车', { merchant: '滴滴出行' });
  T(d(6), 'transfer', 6000, '银行卡', null, { to: '信用卡', note: '信用卡还款' });
  T(d(6), 'expense', 86.5, '微信钱包', '水果', { merchant: '鲜丰超市', source: 'ai_screenshot', note: 'AI 识别：鲜丰超市账单截图' });
  T(d(5), 'expense', 129, '信用卡', '童装', { merchant: '孩子王' });
  T(d(4), 'expense', 66.6, '支付宝', '午餐', { merchant: '美团外卖' });
  T(d(3), 'expense', 158, '微信钱包', '下馆子', { merchant: '本地宝烧烤' });
  T(d(2), 'expense', 23.9, '微信钱包', '早餐', { merchant: '肯德基' });
  T(d(1), 'expense', 452.3, '信用卡', '加油', { merchant: '中石化' });
  T(d(0), 'expense', 38.5, '微信钱包', '午餐', { merchant: '公司食堂' });

  // 4. 把演示收据挂到 AI 识别的那笔（鲜丰超市 86.5）
  if (receiptDataUrl) {
    const row = db.get(
      "SELECT id FROM transactions WHERE ledger_id = ? AND source = 'ai_screenshot' ORDER BY id DESC LIMIT 1", ledgerId
    );
    if (row) {
      const img = att.saveDataUrlImage({
        dataUrl: receiptDataUrl, ledgerId, userId: uid,
        name: '鲜丰超市-账单截图.png', kind: 'screenshot', aiStatus: 'linked',
      });
      att.linkImagesToTxns({ ledgerId, imageIds: [img.id], txnIds: [Number(row.id)] });
      console.log(`✅ 收据图片 #${img.id} 已关联到交易 #${row.id}`);
    }
  }

  // 5. 预算（本月总预算 8000，餐饮子预算 1500）
  db.run(
    "INSERT INTO budgets (ledger_id, name, scope, period, amount_cents, currency, alert_pct, is_active, created_at) VALUES (?,?,'overall','monthly',?, 'CNY', 80, 1, ?)",
    ledgerId, '每月总预算', 1200000, db.nowStr()
  );
  const foodId = cid('expense', '餐饮');
  if (foodId) {
    db.run(
      "INSERT INTO budgets (ledger_id, name, scope, category_id, period, amount_cents, currency, alert_pct, is_active, created_at) VALUES (?,?,'category',?,'monthly',?, 'CNY', 80, 1, ?)",
      ledgerId, '餐饮预算', foodId, 150000, db.nowStr()
    );
  }

  const n = Number(db.get('SELECT COUNT(*) AS c FROM transactions')?.c || 0);
  console.log(`✅ 演示数据就绪：${n} 笔交易，账本 #${ledgerId}`);
  // 分类名与系统分类对不上时不能静默写 NULL：否则演示数据的图表全是「未分类」，没人知道是种子漂了
  if (missing.size) {
    console.warn(`⚠️ 有 ${missing.size} 个分类名在系统分类里找不到，相关交易被记为未分类：${[...missing].join('、')}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
