#!/usr/bin/env node
'use strict';
/**
 * 家账簿 · 用户密码重置工具（忘记密码时使用）
 *
 * 用法:
 *   DATA_DIR=<应用数据目录> node scripts/reset-password.js <用户名> <新密码> --yes
 *
 * 说明:
 *   - DATA_DIR 必须显式给出（环境变量或 --data-dir=<目录>）：脚本**不读仓库 .env、也不缺省到仓库 data/**，
 *     免得在 NAS 上顺手一跑就打错库（.env 里的 DATA_DIR 往往指向生产数据目录）
 *   - 动手前先打印目标库绝对路径与库里的用户数 / 账本数，带 --yes 才继续
 *     （交互终端下不带 --yes 会问一次 y/N；docker exec / CI 这类非交互环境不带 --yes 直接拒绝）
 *   - 需要 Node 22+（使用内置 node:sqlite），可直接用应用内置的 runtime/node
 *   - 重置后立即生效，并清除该用户的全部登录会话与开放 API 令牌
 *   - 口令走环境变量 RESET_PASSWORD（不走命令行参数：argv 会进 ps 与 shell history），
 *     重置完成后建议再从网页端改一次
 */
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { DatabaseSync } = require('node:sqlite');

const flags = { yes: false, dataDir: '' };
const positional = [];
for (const a of process.argv.slice(2)) {
  if (a === '--yes' || a === '-y') flags.yes = true;
  else if (a.startsWith('--data-dir=')) flags.dataDir = a.slice('--data-dir='.length);
  else positional.push(a);
}
const [username, legacyPassword] = positional;
// 口令不走命令行参数：argv 会进宿主进程表（`ps aux` 谁都看得到）与调用方的 shell history。
// 同仓的 seed-demo.js 早就用环境变量传口令，这里对齐。
if (legacyPassword) {
  console.error('❌ 新口令不要放在命令行参数里（会进 ps 与 shell history）：改用环境变量 RESET_PASSWORD');
  process.exit(1);
}
const newPassword = String(process.env.RESET_PASSWORD || '');

const USAGE = [
  '用法: DATA_DIR=<数据目录> RESET_PASSWORD=<新口令> node scripts/reset-password.js <用户名> --yes',
  '     （也可用 --data-dir=<数据目录> 代替环境变量）',
  'DATA_DIR 必须显式给出：脚本不读仓库 .env，也不缺省到仓库 data/',
  '口令走环境变量 RESET_PASSWORD，不走命令行参数（argv 会进 ps 与 shell history）',
  '示例: DATA_DIR=/vol1/@appdata/homeledger/data RESET_PASSWORD=\'…\' node scripts/reset-password.js admin --yes',
].join('\n');

if (!username || !newPassword) {
  console.error(USAGE);
  process.exit(1);
}
// 与应用内规则一致（src/routes/auth.js 要求 ≥8 位）：脚本是绕过 UI 的后门，不能设出更弱的口令
if (newPassword.length < 8) {
  console.error('❌ 口令至少 8 位（与应用内规则一致）');
  process.exit(1);
}
// ⚠️ 这里故意不调用 src/lib/env 的 loadEnvFile()：仓库 / 宿主的 .env 里常有 DATA_DIR（可能就是生产库），不能让它替用户做决定
const dataDir = flags.dataDir || process.env.DATA_DIR || '';
if (!dataDir) {
  console.error(USAGE);
  process.exit(1);
}

const dbFile = path.resolve(dataDir, 'homeledger.db');
if (!fs.existsSync(dbFile)) {
  console.error(`❌ 找不到数据库文件: ${dbFile}`);
  console.error('   请确认 DATA_DIR 指向应用的数据目录（可用 find /volume1 /vol1 -name homeledger.db 定位）');
  process.exit(1);
}

/* 与 src/lib/auth.js 完全一致的 scrypt 哈希格式 */
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const hashPassword = (plain) => {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(plain), salt, SCRYPT.keylen, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
  }).toString('hex');
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt}$${hash}`;
};

const db = new DatabaseSync(dbFile);
// 线上同时有写入时别一上来就 database is locked：最多等 5 秒
db.exec('PRAGMA busy_timeout = 5000;');

const countOf = (sql) => {
  try { return Number(db.prepare(sql).get()?.c || 0); } catch { return 0; }
};
console.log(`目标库: ${dbFile}`);
console.log(`库内用户 ${countOf('SELECT COUNT(*) AS c FROM users')} 个 / 账本 ${countOf('SELECT COUNT(*) AS c FROM ledgers')} 个`);

const user = db.prepare('SELECT id, username, is_admin, status FROM users WHERE username = ?').get(username);
if (!user) {
  console.error(`❌ 用户不存在: ${username}`);
  const names = db.prepare('SELECT username FROM users ORDER BY id').all().map((r) => r.username);
  console.error(`   现有用户: ${names.join(', ') || '(无)'}`);
  process.exit(1);
}

/** 带 --yes 直接放行；交互终端问一次 y/N；非交互环境一律拒绝（改密码是不可逆操作，不该靠「回车默认」放行） */
async function confirmOrExit() {
  if (flags.yes) return;
  if (!process.stdin.isTTY) {
    console.error('❌ 没带 --yes 且不是交互终端 → 不做任何修改');
    console.error(`   确认上面这个库（${dbFile}）就是你要改的之后，带 --yes 重跑`);
    process.exit(1);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) => rl.question(`确认把用户 ${username} 的密码重置到上面这个库吗？输入 y 继续: `, resolve));
  rl.close();
  if (!/^y(es)?$/i.test(answer.trim())) {
    console.error('已取消，未做任何修改');
    process.exit(1);
  }
}

(async () => {
  await confirmOrExit();
  // 三步放进一个事务：中途失败不留「密码已改、旧令牌还能用」的半成品
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(newPassword), user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    // 令牌等于写账权限、不随会话失效：与网页端管理员重置保持一致，密码重置后一并作废
    db.prepare("UPDATE api_tokens SET revoked_at = datetime('now','localtime') WHERE user_id = ? AND revoked_at IS NULL").run(user.id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  console.log(`✅ 已重置用户 ${user.username}（id=${user.id}${user.is_admin ? '，管理员' : ''}）的密码`);
  console.log('   该用户的全部登录会话与开放 API 令牌已清除，请用新密码重新登录。');
  console.log('   ⚠️ 建议登录后到「设置 → 账号安全」再自行修改一次密码。');
})().catch((e) => { console.error(e); process.exit(1); });
