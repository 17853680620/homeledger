'use strict';
/**
 * 账单小结的发送：到点检查、去重、渲染、逐渠道发送、留痕、站内通知。
 * 设置页的「立即发送」走同一个 sendDigest，只是不走去重，但与调度共用同一把锁。
 */
const { get, run, nowStr } = require('../../db');
const auth = require('../auth');
const cfgLib = require('./config');
const { dispatch } = require('./index');
const { buildDigest, isDue, isOverdue, periodRange } = require('./digest');
const { renderDigest, polish } = require('./render');

/** 同一期没发成功时最多重试 3 次（调度每 30 分钟一次），避免一天里刷几十条失败提醒 */
const MAX_ATTEMPTS = 3;
let running = false;

/** detail 里存的是 {results, late}；老数据直接是结果数组，两种都认 */
function parseDetail(raw) {
  try {
    const v = JSON.parse(raw || 'null');
    if (Array.isArray(v)) return { results: v, late: false };
    if (v && Array.isArray(v.results)) return { results: v.results, late: !!v.late };
  } catch { /* 坏数据当没有 */ }
  return { results: [], late: false };
}

/** 放弃一期时给账本的可写成员留一条站内通知（去重键保证同一期只提醒一次） */
function notifyGiveUp(freq, key, ledgerId, state) {
  const dedupeKey = `digest-giveup:${freq}:${key}`;
  if (auth.alreadyNotified(dedupeKey)) return;
  const failed = (state.results || []).filter((r) => !r.ok).map((r) => r.channel).join('、') || '未知渠道';
  for (const uid of auth.ledgerWriterIds(ledgerId)) {
    auth.notify(uid, {
      kind: 'warn',
      ledgerId,
      title: `账单小结发送失败已放弃（${cfgLib.FREQ_LABEL[freq] || freq}）`,
      body: `这一期（${key}）连续 ${state.attempts} 次发送失败，已不再重试。失败渠道：${failed}。请到设置里检查通知配置。`,
      link: '/settings#notify',
      dedupeKey,
    });
  }
}

function runState(freq, key, ledgerId) {
  const row = get('SELECT status, attempts, detail FROM digest_runs WHERE freq = ? AND period_key = ? AND ledger_id = ?', freq, key, ledgerId);
  if (!row) return { done: false, attempts: 0, status: '', results: [] };
  // 只有「全成功 / 只落站内」算发过：partial 也要重试，否则失败的那个渠道这一期永久收不到
  return {
    done: row.status === 'sent' || row.status === 'inapp',
    attempts: Number(row.attempts) || 1,
    status: row.status,
    results: parseDetail(row.detail).results,
  };
}

function recordRun(freq, key, ledgerId, status, results, late = false) {
  const prev = get('SELECT attempts, detail FROM digest_runs WHERE freq = ? AND period_key = ? AND ledger_id = ?', freq, key, ledgerId);
  // late 是「这一期是补发的」的标记：手动重发也留着，别把它冲掉
  const wasLate = prev ? parseDetail(prev.detail).late : false;
  run(
    'INSERT OR REPLACE INTO digest_runs (freq, period_key, ledger_id, status, attempts, detail, created_at) VALUES (?,?,?,?,?,?,?)',
    freq, key, ledgerId, status, (prev ? Number(prev.attempts) || 0 : 0) + 1, JSON.stringify({ results, late: late || wasLate }), nowStr()
  );
}

/** 渠道结果 → 状态：没有渠道可发（只落站内）算 inapp，全成功 sent，部分成功 partial，全失败 failed */
function statusOf(results) {
  if (!results.length) return 'inapp';
  const ok = results.filter((r) => r.ok).length;
  return ok === results.length ? 'sent' : ok ? 'partial' : 'failed';
}

/** 重试只重发失败的渠道：这次的结果并回上次的结果里，已成功的渠道保持原样（它们不能再收第二封） */
function mergeResults(prev, fresh) {
  const out = prev.map((r) => fresh.find((f) => f.channel === r.channel) || r);
  for (const f of fresh) if (!out.some((r) => r.channel === f.channel)) out.push(f);
  return out;
}

/**
 * 发一期小结：汇总 → AI 点评 → 渲染 → 逐渠道发送 → 留痕 → 站内通知。
 * 渠道失败不会抛给调用方（结果在 results 里）；数据算不出来（如账本没了）才抛。
 * @param {{only?:string[]|null, prevResults?:Array, late?:boolean}} [o] only=只重发这几个渠道（配合 prevResults 合并结果）；
 *   late=这一期是发送日过了之后补发的，写进 digest_runs 的 detail
 */
async function sendDigest({ freq, ledgerId, now = new Date(), cfg = cfgLib.getNotifyConfig(), only = null, prevResults = [], late = false }) {
  const data = buildDigest(ledgerId, freq, now);
  const llm = await polish(data, cfg);
  const msg = renderDigest(data, llm);
  const fresh = await dispatch(cfg, msg, only ? { only } : {});
  const results = only ? mergeResults(prevResults, fresh) : fresh;
  const status = statusOf(results);
  // 留痕失败不能让 sendDigest reject：dispatch 已经把邮件 / 飞书 / webhook 发出去了，
  // reject 会让 runDueDigests 整轮失败 → 这一期没有任何留痕 → 下一轮 runState 说「没发过」→ 再发一次。
  // 一次数据库写抖动 = 家里每 30 分钟收到同一期小结。先重试（BUSY 多是瞬时的），仍失败只记日志。
  let recorded = false;
  for (let i = 0; i < 3 && !recorded; i += 1) {
    try { recordRun(freq, data.key, ledgerId, status, results, late); recorded = true; } catch (e) {
      if (i === 2) console.error(`[notify] 小结已发出但留痕失败（${freq} ${data.key}），下一轮可能重发：`, e && e.message);
    }
  }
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

/** 调度入口：到点、该期没发过（或没发成功且没超重试上限）才发。同一时刻只跑一个。 */
async function runDueDigests(now = new Date()) {
  if (running) return [];
  running = true;
  try {
    const cfg = cfgLib.getNotifyConfig();
    const ledgerId = cfgLib.resolveLedgerId(cfg);
    if (!ledgerId) return [];
    const sent = [];
    for (const freq of cfgLib.FREQS) {
      const due = isDue(freq, now, cfg);
      // 发送日已过但这一期没发过（进程那天没起来）→ 补发，只补本期，历史各期不翻旧账
      const late = !due && isOverdue(freq, now, cfg);
      if (!due && !late) continue;
      const { key } = periodRange(freq, now);
      const state = runState(freq, key, ledgerId);
      if (state.done) continue;
      if (state.attempts >= MAX_ATTEMPTS) {
        // 连续 3 次都失败 → 这一期永久不再发。原来这里直接 continue：没有站内通知、没有日志，
        // 用户以为只是这期没收到，下一期照常从头来，没人知道这一期已经被放弃了
        console.error(`[notify] ${freq} ${key} 已重试 ${state.attempts} 次仍失败，放弃这一期`);
        notifyGiveUp(freq, key, ledgerId, state);
        continue;
      }
      // partial 只重发上次失败的渠道：已成功的渠道不能收到第二封
      let only = null;
      if (state.status === 'partial') {
        only = state.results.filter((r) => !r.ok).map((r) => r.channel);
        // 记录里看不出哪几个渠道失败：宁可这一轮不发，也不能给已成功的渠道发第二封
        if (!only.length) continue;
      }
      sent.push(await sendDigest({ freq, ledgerId, now, cfg, only, prevResults: state.results, late }));
    }
    return sent;
  } finally {
    running = false;
  }
}

module.exports = { sendDigest, sendNow, runDueDigests, statusOf, MAX_ATTEMPTS };
