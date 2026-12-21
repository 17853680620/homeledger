'use strict';
/** 「关于」页：产品介绍 / 功能亮点 / 版本日志 / 隐私声明 / 功能需求反馈 */
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const { all, get, DATA_DIR, DB_FILE } = require('../db');
const auth = require('../lib/auth');
const about = require('../lib/about');

const router = express.Router();

const VERSION = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')
).version;

function safeSize(p) {
  try { return fs.statSync(p).size; } catch { return 0; }
}

router.get('/about', auth.requireLogin, (req, res) => {
  // 统计口径：只算当前用户能看到的账本。自助注册开着时任何登录用户都能打开这一页，
  // 全库 COUNT 会把「这个站上一共记了多少笔、传了多少张图」直接告诉陌生人
  const ledgerIds = all('SELECT ledger_id FROM ledger_members WHERE user_id = ?', req.session.userId)
    .map((r) => Number(r.ledger_id));
  const inLedgers = ledgerIds.length ? `ledger_id IN (${ledgerIds.map(() => '?').join(',')})` : '1 = 0';
  const inLedgerIds = ledgerIds.length ? `id IN (${ledgerIds.map(() => '?').join(',')})` : '1 = 0';
  const stats = {
    txns: Number(get(`SELECT COUNT(*) AS c FROM transactions WHERE deleted_at IS NULL AND ${inLedgers}`, ...ledgerIds)?.c || 0),
    ledgers: ledgerIds.length,
    attachments: Number(get(`SELECT COUNT(*) AS c FROM attachments WHERE ${inLedgers}`, ...ledgerIds)?.c || 0),
    // 附件体积按可见账本的附件行求和；数据库文件大小是全站的，只给管理员
    dataSize: Number(get(`SELECT COALESCE(SUM(size), 0) AS s FROM attachments WHERE ${inLedgers}`, ...ledgerIds)?.s || 0)
      + (res.locals.isAdmin ? safeSize(DB_FILE) : 0),
  };
  // 运行天数：从自己第一笔记账（或自己第一个账本创建）算起（created_at 为本地时间）
  const first = get(
    `SELECT MIN(created_at) AS t FROM (
       SELECT created_at FROM transactions WHERE ${inLedgers} UNION ALL
       SELECT created_at FROM ledgers WHERE ${inLedgerIds}
     )`, ...ledgerIds, ...ledgerIds
  );
  let days = 1;
  if (first && first.t) {
    const ms = Date.now() - new Date(String(first.t).replace(' ', 'T')).getTime();
    if (Number.isFinite(ms) && ms > 0) days = Math.max(1, Math.floor(ms / 86400000) + 1);
  }
  const fmtSize = (n) => (n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GB'
    : n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB'
    : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B');
  res.render('about', {
    title: '关于', activeNav: 'about',
    version: VERSION,
    app: about.APP,
    features: about.FEATURES,
    changelog: about.CHANGELOG,
    tech: about.TECH,
    issuesUrl: about.issuesUrl(),
    stats: { ...stats, days, sizeLabel: fmtSize(stats.dataSize) },
    envInfo: {
      node: process.version,
      platform: process.platform,
      // 服务器绝对路径只给管理员看（自助注册开着时任何登录用户都能打开这一页）
      dataDir: res.locals.isAdmin ? DATA_DIR : null,
      uptime: Math.round(process.uptime()),
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
  });
});

module.exports = router;
