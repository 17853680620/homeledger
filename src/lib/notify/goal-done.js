'use strict';
/**
 * 储蓄目标「达成」通知的补发。
 *
 * 达成可能来自三条路：
 *   ① 「存入 / 取出」（routes/planning.js 的 deposit）—— 路由当场发；
 *   ② **改低目标金额**（planning.updateGoal 直接写 status='done'）；
 *   ③ **改 / 删关联流水**（txn.adjustGoalProgress 把 status 翻成 done）。
 * 后两条把 status 翻成 done 的地方在内核，写入路径上不适合再挂通知副作用，所以由调度器每轮补一次：
 * done 且还没发过的发一条。三条共用同一个去重键（goal:done:<id>），同一个人不会收到两条。
 */
const { all } = require('../../db');
const { notifyAll, ledgerWriterIds } = require('../auth');
const { fmtAmount } = require('../util');

/** @returns {number} 这一轮新发出去的条数（按人计） */
function notifyGoalDone() {
  let n = 0;
  for (const g of all(
    `SELECT g.* FROM goals g JOIN ledgers l ON l.id = g.ledger_id
     WHERE g.status = 'done' AND l.is_archived = 0`
  )) {
    const key = `goal:done:${g.id}`;
    try {
      if (notifyAll(ledgerWriterIds(g.ledger_id), {
        kind: 'success', ledgerId: g.ledger_id,
        title: `🎉 储蓄目标达成：${g.name}`,
        body: `已存 ${fmtAmount(g.saved_cents)} / 目标 ${fmtAmount(g.target_cents)} |${key}`,
        link: '/goals',
      })) n++;
    } catch (e) {
      // 通知写不进去不能带走同轮后面的目标
      console.error('[scheduler] 储蓄目标达成通知写入失败：', e && e.message);
    }
  }
  return n;
}

module.exports = { notifyGoalDone };
