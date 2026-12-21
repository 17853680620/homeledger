'use strict';
/**
 * 账单小结的发送：到点检查、去重、渲染、逐渠道发送、留痕、站内通知。
 * 设置页的「立即发送」走同一个 sendDigest，只是不走去重，但与调度共用同一把锁。
 */
const { get, run, nowStr } = require('../../db');
const auth = require('../auth');
const cfgLib = require('./config');
const { dispatch } = require('./index');
const { buildDigest, isDue, periodRange } = require('./digest');
const { renderDigest, polish } = require('./render');

/** 同一期全部渠道失败时最多重试 3 次（调度每 30 分钟一次），避免一天里刷几十条失败提醒 */
const MAX_ATTEMPTS = 3;
let running = false;

function runState(freq, key, ledgerId) {
  const row = get('SELECT status, attempts FROM digest_runs WHERE freq = ? AND period_key = ? AND ledger_id = ?', freq, key, ledgerId);
  if (!row) return { done: false, attempts: 0 };
  return { done: row.status !== 'failed', attempts: Number(row.attempts) || 1 };
}

function recordRun(freq, key, ledgerId, status, results) {
  const prev = get('SELECT attempts FROM digest_runs WHERE freq = ? AND period_key = ? AND ledger_id = ?', freq, key, ledgerId);
  run(
    'INSERT OR REPLACE INTO digest_runs (freq, period_key, ledger_id, status, attempts, detail, created_at) VALUES (?,?,?,?,?,?,?)',
    freq, key, ledgerId, status, (prev ? Number(prev.attempts) || 0 : 0) + 1, JSON.stringify(results), nowStr()
  );
}

/** 渠道结果 → 状态：没有渠道可发（只落站内）算 inapp，全成功 sent，部分成功 partial，全失败 failed */
function statusOf(results) {
  if (!results.length) return 'inapp';
  const ok = results.filter((r) => r.ok).length;
  return ok === results.length ? 'sent' : ok ? 'partial' : 'failed';
}

/**
 * 发一期小结：汇总 → AI 点评 → 渲染 → 逐渠道发送 → 留痕 → 站内通知。
 * 渠道失败不会抛给调用方（结果在 results 里）；数据算不出来（如账本没了）才抛。
 */
async function sendDigest({ freq, ledgerId, now = new Date(), cfg = cfgLib.getNotifyConfig() }) {
  const data = buildDigest(ledgerId, freq, now);
  const llm = await polish(data, cfg);
  const msg = renderDigest(data, llm);
  const results = await dispatch(cfg, msg);
  const status = statusOf(results);
  recordRun(freq, data.key, ledgerId, status, results);
  // 站内通知：账本里能写的成员都看得到；渠道没配好时这是唯一的落地
  const body = msg.text.length > 900 ? `${msg.text.slice(0, 900)}…` : msg.text;
  for (const uid of auth.ledgerWriterIds(ledgerId)) {
    auth.notify(uid, { kind: status === 'failed' ? 'warn' : 'info', title: msg.title, body, link: '/reports', ledgerId });
  }
  return { freq, key: data.key, label: data.label, status, results, title: msg.title, text: msg.text };
}

/**
 * 手动发送入口：与调度共用 running 这把锁。
 * 不加锁的话，手动与调度（或两次手动）并发时 recordRun 的「读 attempts → 覆盖」会互相踩，
 * 同一期还可能被发两次；串行重发不受影响（覆盖同一行、attempts 照常 +1）。
 */
async function sendNow(opts) {
  if (running) throw new Error('已有小结正在发送，请稍后再试');
  running = true;
  try {
    return await sendDigest(opts);
  } finally {
    running = false;
  }
}

/** 调度入口：到点、该期没发过（或只失败过且没超重试上限）才发。同一时刻只跑一个。 */
async function runDueDigests(now = new Date()) {
  if (running) return [];
  running = true;
  try {
    const cfg = cfgLib.getNotifyConfig();
    const ledgerId = cfgLib.resolveLedgerId(cfg);
    if (!ledgerId) return [];
    const sent = [];
    for (const freq of cfgLib.FREQS) {
      if (!isDue(freq, now, cfg)) continue;
      const { key } = periodRange(freq, now);
      const state = runState(freq, key, ledgerId);
      if (state.done || state.attempts >= MAX_ATTEMPTS) continue;
      sent.push(await sendDigest({ freq, ledgerId, now, cfg }));
    }
    return sent;
  } finally {
    running = false;
  }
}

module.exports = { sendDigest, sendNow, runDueDigests, statusOf, MAX_ATTEMPTS };
