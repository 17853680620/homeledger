'use strict';
/**
 * 备份 / 还原留下的临时文件清理。
 *
 * 原来这两段只在 admin.js 模块加载时跑一次：进程不重启就再也不清理，
 * 而「反复排障（还原 → 失败 → 再还原）」恰恰发生在同一个进程生命周期里 ——
 * pre-restore-* 每份都是整库副本，注释承诺的「保留最近 3 份」实际没有生效。
 * 现在启动时跑一次、调度器每轮清理也跑一次。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DATA_DIR, todayStr } = require('../db');

/** 备份下载用的临时副本名：带随机后缀，并发请求不会互相覆盖 */
const backupTempName = () => `backup-${todayStr()}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.db`;
const BACKUP_TEMP_RE = /^backup-\d{4}-\d{2}-\d{2}-\d+(?:-[0-9a-f]{8})?\.db$/;
// 还原上传的临时副本：进程在写文件与 rename 之间被杀、或磁盘满时留下（最大 64MB 的截断库）。
// RESTORE-PENDING-*.tmp 是说明文件的临时名（先写临时名再 rename，避免横幅指向一份不存在的说明）。
// restore-pending.db 本身仍然不碰 —— 那是等用户手工替换的正式文件。
// 临时库上做 DELETE / UPDATE 会带出 -journal：进程在写完临时库与 close() 之间被杀时它会留下，
// 原来正则只认 .tmp 结尾，这类文件会一直占着数据卷
const RESTORE_TMP_RE = /^(?:restore-pending-.*|RESTORE-PENDING-.*)\.tmp(?:-journal)?$/;


/**
 * 清掉遗留的备份临时副本：进程若在「拷贝完成 → 下载结束 unlink」之间挂掉，
 * data 目录里会留下一份完整的数据库副本。
 * 只删 10 分钟以前的（正在下载的那份不能动），且只认临时副本的命名：
 * pre-restore-* 是给用户留的安全备份、restore-pending.db 是待恢复库，一个都不能碰。
 */
function sweepBackupTemps() {
  const STALE_MS = 10 * 60 * 1000;
  try {
    for (const f of fs.readdirSync(DATA_DIR)) {
      if (!BACKUP_TEMP_RE.test(f) && !RESTORE_TMP_RE.test(f)) continue;
      const p = path.join(DATA_DIR, f);
      try {
        if (Date.now() - fs.statSync(p).mtimeMs > STALE_MS) fs.unlinkSync(p);
      } catch { /* 删不掉就留到下一轮 */ }
    }
  } catch { /* 目录读不了不影响启动 */ }
}

/**
 * pre-restore-* 的保留策略：每次还原都会留一份**完整的当前库副本**，从不清理的话反复排障
 * （这是常见动作）会线性吃掉数据卷 —— 库到几百 MB 后几次就满，而 /healthz 只在已经写不进去时
 * 才变红，发现即故障。保留最近 3 份（还原失败时够退回去），其余删掉。
 */
function sweepPreRestoreBackups(keep = 3) {
  try {
    const files = fs.readdirSync(DATA_DIR)
      .filter((f) => /^pre-restore-.*\.db$/.test(f))
      .map((f) => ({ f, mtime: fs.statSync(path.join(DATA_DIR, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const x of files.slice(keep)) {
      try { fs.unlinkSync(path.join(DATA_DIR, x.f)); } catch { /* 删不掉就留到下一轮 */ }
    }
  } catch { /* 目录读不了不影响启动 */ }
}

module.exports = { backupTempName, BACKUP_TEMP_RE, sweepBackupTemps, sweepPreRestoreBackups };
