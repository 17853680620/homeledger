'use strict';
/**
 * 账单小结的发送：到点检查、去重、渲染、逐渠道发送、留痕、站内通知。
 * 设置页的「立即发送」走同一个 sendDigest，只是不走去重，但与调度共用同一把锁。
 */
const { get, run, nowStr } = require('../../db');
const auth = require('../auth');
const cfgLib = require('./config');
const { dispatch } = require('./index');
const { buildDigest, isDue, isOverdue, periodRange, lastSendDate } = require('./digest');
const { renderDigest, polish } = require('./render');

/** 同一期没发成功时最多重试 3 次（调度每 30 分钟一次），避免一天里刷几十条失败提醒 */
const MAX_ATTEMPTS = 3;
let running = false;

/** 同一条日志 24 小时内只记一次：调度每 30 分钟跑一轮，不去重的话「放弃这一期」「没有可汇总的账本」会把日志刷满 */
const logOncePerDay = (() => {
  const at = new Map();
  return (tag, fn) => {
    const now = Date.now();
    if (now - (at.get(tag) || 0) < 24 * 3600 * 1000) return;
    at.set(tag, now);
    fn();
  };
})();

/** detail 里存的是 {results, late, aiText}；老数据直接是结果数组，两种都认 */
function parseDetail(raw) {
  try {
    const v = JSON.parse(raw || 'null');
    if (Array.isArray(v)) return { results: v, late: false, aiText: '' };
    if (v && Array.isArray(v.results)) return { results: v.results, late: !!v.late, aiText: typeof v.aiText === 'string' ? v.aiText : '' };
  } catch { /* 坏数据当没有 */ }
  return { results: [], late: false, aiText: '' };
}

/**
 * 放弃一期时留一条站内通知（去重键保证同一期只提醒一次）。
 * 只发给站点管理员：通知渠道配置只有管理员能看，普通成员点「查看」只会落到没有通知配置的设置页。
 */
function notifyGiveUp(freq, key, ledgerId, state) {
  // 键里带账本：换了汇总账本后，两本账的同一期不该互相吞掉
  const dedupeKey = `digest-giveup:${ledgerId}:${freq}:${key}`;
  const failed = (state.results || []).filter((r) => !r.ok).map((r) => r.channel).join('、') || '未知渠道';
  auth.notifyAll(auth.notifyAdminIds(ledgerId), {
    kind: 'warn',
    ledgerId,
    title: `账单小结发送失败已放弃（${cfgLib.FREQ_LABEL[freq] || freq}）`,
    body: `这一期（${key}）连续 ${state.attempts} 次发送失败，已不再重试。失败渠道：${failed}。请到设置里检查通知配置。`,
    link: '/settings#notify',
    dedupeKey,
  });
}

function runState(freq, key, ledgerId) {
  const row = get('SELECT status, attempts, detail FROM digest_runs WHERE freq = ? AND period_key = ? AND ledger_id = ?', freq, key, ledgerId);
  if (!row) return { done: false, attempts: 0, status: '', results: [], aiText: '' };
  // 只有「全成功 / 只落站内」算发过：partial 也要重试，否则失败的那个渠道这一期永久收不到。
  // sending 是「已占位、渠道可能已经发出」的中间态：宁可漏发一期也不要重复外发
  const detail = parseDetail(row.detail);
  return {
    done: row.status === 'sent' || row.status === 'inapp' || row.status === 'sending',
    attempts: Number(row.attempts) || 1,
    status: row.status,
    results: detail.results,
    aiText: detail.aiText,
  };
}

/**
 * 发之前先占位：dispatch 已经把邮件 / 飞书 / webhook 发出去了，留痕失败或进程在两者之间被杀时，
 * 下一轮 runState 会说「这一期没发过」→ 每 30 分钟把同一期再发一遍。
 * 占位后即使留痕失败也不会重发；代价是进程在 dispatch 中被杀时这一期会漏发（用户可在设置页手动补发）。
 */
function markSending(freq, key, ledgerId) {
  // attempts 不在这里加：它是「真正发过几次」的计数，由 recordRun 每次 +1（占位只是标记，不算一次发送）。
  // 冲突时不覆盖：重试场景下已有记录是上一轮的真实结果（partial / failed / sent），覆盖成 sending 的话，
  // 万一这次留痕失败，状态就停在 sending → runState 判 done → 这一期不再重试。
  // 只有「这一期还没有任何记录」（首次发送）才占位：dispatch 之后进程被杀时靠它不重发。
  run(
    'INSERT INTO digest_runs (freq, period_key, ledger_id, status, attempts, detail, created_at) VALUES (?,?,?,?,0,?,?)'
    + ' ON CONFLICT(freq, period_key, ledger_id) DO NOTHING',
    freq, key, ledgerId, 'sending', '{}', nowStr()
  );
}

function recordRun(freq, key, ledgerId, status, results, late = false, aiText = '') {
  const prev = get('SELECT status, attempts, detail FROM digest_runs WHERE freq = ? AND period_key = ? AND ledger_id = ?', freq, key, ledgerId);
  const prevDetail = prev ? parseDetail(prev.detail) : { late: false, aiText: '' };
  // late 是「这一期是补发的」的标记：手动重发也留着，别把它冲掉
  const wasLate = prevDetail.late;
  // 已经送达过（sent / inapp）之后又被手动重发、而这次全失败或部分失败：不能把「已送达」抹成 failed / partial ——
  // 下一轮调度会当成这一期没发过，对所有渠道再发一次（邮箱收到同一期第二封）。
  // sending 不算「已送达」：它是发之前写的占位（只为了「已发出但留痕失败时别重发」）。把它算进来的话，
  // 首次发送的失败也会被抹成 sending —— runState 判 done、既不重试也永远到不了「放弃这一期」的通知，
  // 一次失败就等于这一期静默丢失。
  const delivered = !!prev && (prev.status === 'sent' || prev.status === 'inapp');
  const finalStatus = delivered && status !== 'sent' && status !== 'inapp' ? prev.status : status;
  // 状态保住了「已送达」，明细也要留住上一次真正送达的渠道结果：否则设置页会同时显示「已送达」
  // 和这次手动重发的失败渠道（状态与明细互相矛盾，运维以为邮箱一直坏着）
  const keepPrevResults = finalStatus !== status && prevDetail.results.length > 0;
  run(
    'INSERT OR REPLACE INTO digest_runs (freq, period_key, ledger_id, status, attempts, detail, created_at) VALUES (?,?,?,?,?,?,?)',
    freq, key, ledgerId, finalStatus, (prev ? Number(prev.attempts) || 0 : 0) + 1,
    JSON.stringify({ results: keepPrevResults ? prevDetail.results : results, late: late || wasLate, aiText: aiText || prevDetail.aiText || undefined }), nowStr()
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
async function sendDigest({ freq, ledgerId, now = new Date(), ref = null, cfg = cfgLib.getNotifyConfig(), only = null, prevResults = [], late = false, aiText = '' }) {
  const data = buildDigest(ledgerId, freq, now, ref || now);
  // partial 重试复用上一次的 AI 点评：重新生成会让邮箱那封与飞书补发的那条内容不一致
  const llm = aiText ? { text: aiText, degraded: false, reason: '' } : await polish(data, cfg);
  const msg = renderDigest(data, llm);
  try { markSending(freq, data.key, ledgerId); } catch (e) {
    // 占位写不进去（磁盘满之类）不阻塞发送：只是失去了「不重发」的保护
    console.error(`[notify] 小结发送前占位失败（${freq} ${data.key}）：`, e && e.message);
  }
  const fresh = await dispatch(cfg, msg, only ? { only } : {});
  const results = only ? mergeResults(prevResults, fresh) : fresh;
  const status = statusOf(results);
  // 留痕失败不能让 sendDigest reject：dispatch 已经把邮件 / 飞书 / webhook 发出去了，
  // reject 会让 runDueDigests 整轮失败 → 这一期没有任何留痕 → 下一轮 runState 说「没发过」→ 再发一次。
  // 一次数据库写抖动 = 家里每 30 分钟收到同一期小结。先重试（BUSY 多是瞬时的），仍失败只记日志。
  let recorded = false;
  for (let i = 0; i < 3 && !recorded; i += 1) {
    try { recordRun(freq, data.key, ledgerId, status, results, late, llm.text || ''); recorded = true; } catch (e) {
      if (i === 2) {
        console.error(`[notify] 小结留痕三次都失败（${freq} ${data.key}）：`, e && e.message);
        // 占位还停在 sending 的话，runState 会把它算成「已发过」—— 渠道其实全失败时这一期就静默丢了
        // （既不重试、也永远到不了「放弃这一期」的通知）。按内存里的结果降级：真没发出去的降成
        // failed/partial（下一轮重试），已经发出去的保持 sending（宁可漏发一期也不重复外发）。
        if (status === 'failed' || status === 'partial') {
          try {
            run('UPDATE digest_runs SET status = ? WHERE freq = ? AND period_key = ? AND ledger_id = ? AND status = ?',
              status, freq, data.key, ledgerId, 'sending');
          } catch (e2) { console.error('[notify] 占位降级失败：', e2 && e2.message); }
        }
      }
    }
  }
  // 站内通知：账本里能写的成员都看得到；渠道没配好时这是唯一的落地
  const body = msg.text.length > 900 ? `${msg.text.slice(0, 900)}…` : msg.text;
  // 按「周期 + 期号 + 人」去重：partial 重试时这里原来每轮都插一条，一期最多 3 条同标题同正文，
  // 用户分不清哪条是最终版
  for (const uid of auth.ledgerWriterIds(ledgerId)) {
    // 键里带账本：换了汇总账本后，两本账的同一期不该互相吞掉（否则站内通知这一条会静默消失）
    const dedupeKey = `digest:${ledgerId}:${freq}:${data.key}:${uid}`;
    // 查重本身抖一下（SELECT 抛错）不能把这条已经发出去的站内通知丢掉：查不到就照发，靠 dedupe_key 唯一性兜
    try { if (auth.alreadyNotified(dedupeKey)) continue; } catch { /* 照发 */ }
    // 链接带区间：默认跳当前月，用户点进去看到的数字和这封小结对不上
    const link = `/reports?preset=custom&from=${encodeURIComponent(data.start)}&to=${encodeURIComponent(data.end)}`;
    auth.notify(uid, { kind: status === 'failed' ? 'warn' : 'info', title: msg.title, body, link, ledgerId, dedupeKey });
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
    // 手动发送是用户明确点的：照常全渠道发（不学调度那样只补失败渠道 ——
    // 那样用户点了「发送」，已成功的渠道反而收不到）。重复投递的风险由 recordRun 的
    // 「已送达不被降级」兜住：手动重发失败不会让下一轮调度对所有渠道再发一次。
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
    if (!ledgerId) {
      // 没配汇总账本（cfg.ledgerId 为 0）本来就不发：全新安装、还没建账本的人第一分钟就会收到
      // 「账单小结已停发，你选的账本已归档或已删除」—— 他从来没选过账本，设置页也没有任何警告，两边自相矛盾。
      // 只有「显式选过一个账本、它现在查不到了」才值得喊。
      if (!cfg.ledgerId) return [];
      // 设置里选的账本被归档 / 删除后四个周期会静默停发：设置页有提示，但没人盯着设置页
      logOncePerDay('no-ledger', () => console.warn('[notify] 没有可汇总的账本（设置里选的账本已归档或已删除），账单小结已停发'));
      // 只有容器日志没人看得见：给管理员发一条站内通知（去重键按配置的账本 id，换了账本会再提醒一次）
      try {
        auth.notifyAll(auth.notifyAdminIds(0), {
          kind: 'warn',
          title: '账单小结已停发',
          body: '设置里选的汇总账本已归档或已删除，账单小结发不出去：请到「设置 → 通知推送」重新选一个账本。',
          link: '/settings#notify',
          dedupeKey: `digest-noledger:${cfg.ledgerId || 0}`,
        });
      } catch (e) { console.error('[notify] 停发提醒写入失败：', e && e.message); }
      return [];
    }
    const sent = [];
    for (const freq of cfgLib.FREQS) {
      const due = isDue(freq, now, cfg);
      // 发送日已过但这一期没发过（进程那天没起来）→ 补发，只补本期，历史各期不翻旧账
      const late = !due && isOverdue(freq, now, cfg);
      if (!due && !late) continue;
      // 补发的期号按「最近一个已过的发送日」算：periodRange(freq, now) 在窗口刚过就换成了下一期
      //（2 月 28 日发的 1 月小结，3 月 1 日回来时已经是 2 月 → 1 月那一期永久丢）
      const sendDate = due ? now : (lastSendDate(freq, now, cfg) || now);
      const { key } = periodRange(freq, sendDate);
      const state = runState(freq, key, ledgerId);
      if (state.done) continue;
      if (state.attempts >= MAX_ATTEMPTS) {
        // 连续 3 次都失败 → 这一期永久不再发。原来这里直接 continue：没有站内通知、没有日志，
        // 用户以为只是这期没收到，下一期照常从头来，没人知道这一期已经被放弃了。
        // 日志每天最多一条：状态不再变化，每 30 分钟都会走到这里，一年 1.7 万行会把真正的故障淹掉
        logOncePerDay(`giveup:${freq}:${key}`, () => console.error(`[notify] ${freq} ${key} 已重试 ${state.attempts} 次仍失败，放弃这一期`));
        notifyGiveUp(freq, key, ledgerId, state);
        continue;
      }
      // partial 只重发上次失败的渠道：已成功的渠道不能收到第二封
      let only = null;
      if (state.status === 'partial') {
        only = state.results.filter((r) => !r.ok).map((r) => r.channel);
        // 记录里看不出哪几个渠道失败：宁可这一轮不发，也不能给已成功的渠道发第二封
        if (!only.length) continue;
        // 失败渠道已经被管理员关掉（或记录里的渠道名已不存在）：dispatch 会把它过滤掉 → 结果与上次一模一样
        // 还是 partial，attempts 照涨、每轮白跑一次汇总与 AI 点评，三轮后还会发一条「放弃这一期」。
        // 这一轮直接不发：attempts 不变，已成功的渠道也不会收到第二封
        only = only.filter((ch) => cfg[ch] && cfg[ch].enabled);
        if (!only.length) continue;
      }
      // 单个周期抛错（账本在两次 await 之间被归档、查重 SELECT 抖动）不能带走本轮剩下的周期
      try {
        sent.push(await sendDigest({ freq, ledgerId, now, ref: sendDate, cfg, only, prevResults: state.results, late, aiText: state.aiText }));
      } catch (e) {
        console.error(`[notify] ${freq} ${key} 这一轮发送失败（下一轮会重试）：`, e && e.message);
      }
    }
    return sent;
  } finally {
    running = false;
  }
}

/**
 * 关闭前等在途的小结发完（最多 timeoutMs）：进程在「已占位、渠道已经发出」之间被杀时，
 * 这一期会永久停在 sending（runState 判 done：不再重试、也走不到「放弃这一期」的通知）。
 * 给优雅关闭一个短预算能把这个窗口压到最小；超时也照常退出，不拖住部署。
 */
async function waitIdle(timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (running && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  return !running;
}

module.exports = { sendDigest, sendNow, runDueDigests, statusOf, waitIdle, MAX_ATTEMPTS };
