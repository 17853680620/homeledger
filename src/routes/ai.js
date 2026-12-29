'use strict';
/**
 * AI 记账：小助手对话（文字 / 语音 / 截图）、草稿确认入库、附件管理
 *
 * transactions.source 的合法取值（站内 AI 只写这两个，视图的「AI 记账」筛选与角标按这两个来）：
 *   · ai_chat       —— AI 小助手：文字 / 语音 / 截图识别后自动入库，或助手草稿经 /api/ai/confirm 确认（前端带 source=ai_chat）
 *   · ai_screenshot —— 截图识别确认入库：/api/ai/confirm 没带 source 时的缺省值
 * 历史的 ai_text 全库没有任何写入方，已废弃：视图不要再提供这个筛选项。
 * 开放 API 走独立来源 api_open_ai，不在这两个之内。
 */
const crypto = require('node:crypto');
const express = require('express');
const { all, get, run, tx, todayStr, nowStr } = require('../db');
const auth = require('../lib/auth');
const ai = require('../lib/ai');
const asr = require('../lib/asr');
const asrStream = require('../lib/asr-stream');
const txn = require('../lib/txn');
const fd = require('../lib/formdata');
const att = require('../lib/attachments');
const u = require('../lib/util');
const { aiErrorResponse } = require('../lib/ai-error');
const { aiLimit, asrStreamLimit, aiInflight, asrStreamInflight } = require('../lib/ratelimit');

const router = express.Router();
// 截图请求体上限 72MB：6 张 × 8MB 的 base64 恰好 64MiB，加上 dataURL 前缀与 JSON 包装必然超出 ——
// 原来定 64mb，选 6 张接近 8MB 的原图整批 413，用户只看到「识别失败」。只在登录与限流之后才解析
// （原因见 server.js 的 SKIP_GLOBAL_BODY）；并发由 aiInflight 压到 2，内存峰值约 300MB。
const bigJson = express.json({ limit: '72mb' });
// 语音整段上传：音频上限 10MB（asr.MAX_AUDIO_BYTES），base64 后约 13.4MB —— 16MB 够用。
// 原来挂的是 64MB 的 bigJson：四个并发就能把 4×64MB 读进内存，解析完才被 parseAudio 拒掉。
const asrJson = express.json({ limit: '16mb' });
// 流式分片：单段上限 2MB（见下面 chunk 分支），base64 之后约 2.7MB，留到 4MB。
// 这条路径也在 SKIP_GLOBAL_BODY 里（全局解析器只有 4MB 且排在鉴权之前），所以必须自己挂一个。
const streamJson = express.json({ limit: '4mb' });
// 一次识别 / 保存的笔数上限。截断已经在 lib/ai.js 的 analyzeBill 里做掉了（归一之前），
// 这里的检查只是把超限的结果如实拒掉并回滚截图 —— 放在结果出来之后才检查，最贵的活已经干完了。
const MAX_AI_ITEMS = ai.MAX_AI_ITEMS;

/* --------------------------------- 页面 ---------------------------------- */

router.get('/ai', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  const recent = all(
    `SELECT a.*, t.amount_cents, t.txn_date, t.merchant, c.name AS category_name, c.icon AS category_icon
     FROM attachments a LEFT JOIN transactions t ON t.id = a.txn_id
     LEFT JOIN categories c ON c.id = t.category_id
     WHERE a.ledger_id = ? ORDER BY a.id DESC LIMIT 12`,
    ledgerId
  );
  // 页面只有「小机器人面板（全屏版）+ 识别历史」：面板自己读 AI 配置状态，这里不用再传
  res.render('ai', { title: 'AI 记账', activeNav: 'ai', recent });
});

/* ------------------------------- 确认入库 -------------------------------- */

/**
 * 同一批草稿被重复提交会把账写两遍：响应丢了用户再点一次「确认记入」（失败时按钮会重新可点）、
 * 网络抖动重放都会走到这里。按钮置灰只能挡住双击，挡不住重放，所以服务端按内容指纹兜底。
 * 窗口取 10 分钟：覆盖「响应丢了、前端超时后重发」这类真实重复提交，又不会把同一天里
 * 隔了几小时的第二笔同样的消费（比如两顿午饭都输入「午饭 35 元」）当成重复吞掉。
 * 命中时必须让前端明确说「本次没有再记」——它原来把 duplicate 丢掉、照样显示「已记 N 笔」。
 * 指纹落库（ai_confirms），所以跨进程 / 重启也有效。
 */
const CONFIRM_DEDUPE_MS = 10 * 60 * 1000;
/**
 * 在途指纹：自动入库的查（findConfirm）与写（saveConfirm）之间隔着整个模型调用，
 * 两个并发相同请求都能通过查询 —— 两份都调模型、都入库。第二个请求在这里就被拒。
 */
const inflightFingerprints = new Set();

/** 内容指纹：同一账本、同一用户提交的同一批草稿（连同关联图片）算同一次确认 */
function confirmFingerprint(ledgerId, userId, imageIds, list) {
  return crypto.createHash('sha256').update(JSON.stringify({ ledgerId, userId, imageIds, list })).digest('hex');
}

/** 查指纹：命中且还在窗口内就返回上次的结果（落库后跨进程 / 重启也有效） */
function findConfirm(fingerprint) {
  const row = get('SELECT response, created_at FROM ai_confirms WHERE fingerprint = ?', fingerprint);
  if (!row) return null;
  const at = new Date(String(row.created_at).replace(' ', 'T')).getTime();
  if (!Number.isFinite(at) || Date.now() - at >= CONFIRM_DEDUPE_MS) return null;
  try { return JSON.parse(row.response); } catch { return null; }
}

/** 记下这次的结果：只在真的写进库时调用（一笔都没成的批次要留着让用户改了重试） */
function saveConfirm(fingerprint, ledgerId, userId, body) {
  run('INSERT OR REPLACE INTO ai_confirms (fingerprint, ledger_id, user_id, response, created_at) VALUES (?,?,?,?,?)',
    fingerprint, ledgerId, userId, JSON.stringify(body), nowStr());
}

/**
 * 自动入库的输入指纹：同一账本、同一用户、同一段文字 + 同一批图片算同一次提交。
 * 取「输入」而不是「识别结果」—— 重发时模型给出的结果可能略有不同，按结果比会漏判。
 * 图片按「长度 + 前 4KB 的哈希」取样：整张哈希 6×8MB 太贵，取样足够区分「同一张图重发」与「另一张图」。
 */
function chatFingerprint(ledgerId, userId, text, images) {
  const shots = (Array.isArray(images) ? images : []).map((img) => {
    const s = typeof img === 'string' ? img : String((img && (img.dataUrl || img.url)) || '');
    // 前 4KB + 后 4KB：只取头部的话，同一台手机同一个 App 的两张不同账单截图
    // （尺寸相同、顶部状态栏 / 标题栏像素相同）可能撞上同一个指纹，第二张被当成重复提交
    const tail = s.length > 4096 ? s.slice(-4096) : '';
    return `${s.length}:${crypto.createHash('sha256').update(s.slice(0, 4096)).update(tail).digest('hex')}`;
  });
  return crypto.createHash('sha256').update(JSON.stringify({ ledgerId, userId, text, shots })).digest('hex');
}

router.post('/api/ai/confirm', auth.requireLogin, auth.requireLedgerWrite, aiLimit, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const userId = req.session.userId;
  // 草稿是「识别时那个账本」的：面板收起后切了账本再点「确认记入」，旧账本的 account_id 在新账本里查不到，
  // 内核只会报「请选择账户」—— 草稿上明明显示着账户名，用户不知道自己错在哪。
  // 客户端带上识别时的 ledger_id（见 buildBody），对不上就明说。
  const draftLedger = Number(req.body.ledger_id || 0);
  if (draftLedger && draftLedger !== ledgerId) {
    return res.status(409).json({
      ok: false, code: 'ledger_switched', retryable: false,
      error: '这份草稿属于另一个账本（你在这期间切换了账本）：请切回原账本后再确认，或重新识别一次',
    });
  }
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  // image_ids 是客户端直传的裸数组：items 有 50 笔上限、images 有 6 张上限，唯独它没有。
  // 传几十万个 id 会让 linkImagesToTxns 逐个 UPDATE 几十万次，confirmFingerprint 还要对它们做
  // JSON.stringify + SHA-256 —— 同步 node:sqlite 下全站请求（含 /healthz）挂住十几秒。
  const imageIds = (Array.isArray(req.body.image_ids) ? req.body.image_ids : [])
    .map(Number).filter(Boolean).slice(0, MAX_AI_ITEMS);
  if (!items.length) return res.status(400).json({ ok: false, error: '没有可保存的记录' });
  if (items.length > MAX_AI_ITEMS) {
    return res.status(400).json({
      ok: false, code: 'too_many',
      error: `一次最多保存 ${MAX_AI_ITEMS} 笔（本次 ${items.length} 笔），请拆成多次`,
    });
  }

  // source 只认站内 AI 的两个来源（取值含义见文件头）：客户端传别的（比如 import）会干扰导入去重
  const source = ['ai_screenshot', 'ai_chat'].includes(req.body.source) ? req.body.source : 'ai_screenshot';
  const list = items.map((it) => ({
    type: it.type || 'expense',
    amount_cents: Number(it.amount_cents) || 0,
    // 不写死币种：缺省交给内核按本位币处理，否则本位币不是 CNY 的站点会被外币门禁拦下
    currency: it.currency || undefined,
    account_id: it.account_id || null,
    // 转账草稿要带转入账户：缺了内核会直接拒绝整笔
    to_account_id: it.to_account_id || null,
    category_id: it.category_id || null,
    txn_date: it.txn_date || todayStr(),
    note: it.note || '',
    merchant: it.merchant || '',
    tags: it.tags || '',
    is_reimbursable: it.is_reimbursable ? 1 : 0,
    source,
    ai_json: JSON.stringify(it.raw || it).slice(0, 4000),
  }));

  // 命中指纹：原样回放上次结果（与开放 API 的 draft_id 重放同一口径），不再写库
  const fingerprint = confirmFingerprint(ledgerId, userId, imageIds, list);
  const hitBody = findConfirm(fingerprint);
  if (hitBody) {
    return res.json({
      ...hitBody,
      duplicate: true,
      warnings: ['这批记录刚才已经记入过，下面是上次的结果，没有重复记账'],
    });
  }

  // 一次批量写入：逐笔调用会让 N 笔变成 N 次整账余额重算 + N 次借贷台账重建（300 笔实测阻塞 10.3 秒）
  // 入库与关联图片放同一个事务（createTransactions 自带 tx()，嵌套时是 SAVEPOINT）。
  // 原来关联图片在事务外：中途抛错时流水已落库、截图却没挂上，指纹也没记，用户再点一次就整批重复记账。
  const outcome = tx(() => {
    // 事务里再查一次：单进程同步 DB 下两个请求是串行的，第二个会在这里看到第一个写的指纹
    const again = findConfirm(fingerprint);
    if (again) return { replay: again };
    const b = txn.createTransactions(ledgerId, userId, list);
    // 附件关联：数量一致时一一对应，否则全部挂到第一笔
    // 没有失败、只是模型把多张图合并成更少的流水时，多出来的图挂到第一笔（allowSurplus）；
    // 有失败时保持未关联，留给用户改好重试（linkImagesToTxns 的守卫）
    const l = att.linkImagesToTxns({ ledgerId, imageIds, txnIds: b.ids, allowSurplus: !b.errors.length });
    const ids = b.ids;
    const errs = b.errors.map((e) => {
      const it = items[e.index] || {};
      return `${it.merchant || it.note || '一笔'}：${e.message}`;
    });
    // failed_indexes 相对请求里的 items 顺序：页面据此把已入库的草稿摘掉，只留失败的让用户改了重试
    const resBody = {
      ok: ids.length > 0, created: ids.length, ids, linked: l, errors: errs,
      failed_indexes: b.errors.map((e) => e.index),
      redirect: errs.length ? null : '/transactions',
      // 图比流水多时一张都不挂（linkImagesToTxns 的守卫）：说出来，别让用户以为小票都挂上了
      warnings: imageIds.length > l.length
        ? [`有 ${imageIds.length - l.length} 张截图没能挂到流水上（保持未关联，30 天后自动清理）：可到「账单截图」页处理，或在那笔的「编辑」页用「上传截图」重传。`]
        : [],
    };
    // 指纹与流水同生共死：只记住真写进库的（一笔都没成的批次要留着让用户改了重试）
    if (ids.length) saveConfirm(fingerprint, ledgerId, userId, resBody);
    return { body: resBody };
  });
  if (outcome.replay) {
    return res.json({
      ...outcome.replay,
      duplicate: true,
      warnings: ['这批记录刚才已经记入过，下面是上次的结果，没有重复记账'],
    });
  }
  const body = outcome.body;
  auth.audit(req, 'ai.confirm', { ledgerId, detail: `入库 ${body.created} 笔，失败 ${body.errors.length}` });
  res.json(body);
});

/* ------------------------------ AI 小助手对话 ------------------------------ */

/**
 * 回滚本次请求已存下的截图：只删还没挂到流水上的（已关联说明记账已经成功，不能连图一起丢）。
 * 回滚本身失败也不能盖掉原始错误，所以每个删操作各自兜住。
 */
function rollbackImages(ledgerId, saved) {
  for (const s of saved) {
    try {
      const row = att.getById(ledgerId, s.id);
      if (row && row.txn_id == null) att.removeById(ledgerId, s.id);
    } catch { /* 留着等定期清理 */ }
  }
}

/**
 * 站内 AI 助手：文字或截图 → 识别 → 按「识别后自动入库」开关决定直接入库还是先出草稿。
 * 网页端只有这一个识别入口（/ai 页与悬浮面板是同一个面板）；开关关闭时（默认）返回草稿，
 * 用户点「确认记入」后由前端调用 /api/ai/confirm 入库，避免一句话被误记成账
 */
router.post('/api/ai/chat', auth.requireLogin, auth.requireLedgerWrite, aiLimit, aiInflight, bigJson, async (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  // 声明在 try 外：请求中途失败时要靠它把本次已落盘的截图清掉
  const saved = [];
  // 在途指纹（finally 里移除）
  let inflightFp = null;
  try {
    const allImages = Array.isArray(req.body.images) ? req.body.images : [];
    const images = allImages.slice(0, 6);
    const text = String(req.body.text || '').slice(0, 4000).trim();
    if (!images.length && !text) {
      return res.status(400).json({ ok: false, code: 'empty', error: '说一句消费内容，或发一张账单截图' });
    }

    // 自动入库的防重：前端超时（2×服务端超时 + 15 秒）后用户重发同一句，第一次其实已经入库了 ——
    // 响应丢了服务端不知道，用户看到的是「请求超时」，再发一次就记两遍。指纹与确认分支共用同一个 10 分钟窗口（CONFIRM_DEDUPE_MS）。
    // 放在存图与调模型之前：命中时这次请求什么都不做（不落盘截图、不花钱调模型）。
    const autoSaveOn = ai.getAiConfig().autoSave;
    const fingerprint = autoSaveOn ? chatFingerprint(ledgerId, req.session.userId, text, images) : null;
    const hitBody = fingerprint ? findConfirm(fingerprint) : null;
    if (hitBody) {
      return res.json({
        ...hitBody,
        duplicate: true,
        warnings: [...(hitBody.warnings || []), '同样的内容刚才已经自动记入过，下面是上次的结果，没有重复记账；确实是第二笔的话请换个说法或稍后再发'],
      });
    }
    // 在途占位：查（上面）与写（rememberConfirm）之间隔着整个模型调用，两个并发相同请求都能通过查询
    if (fingerprint) {
      if (inflightFingerprints.has(fingerprint)) {
        return res.status(409).json({
          ok: false, code: 'duplicate_in_flight', retryable: true,
          error: '同样的内容正在处理中，请等这次的结果出来再发（没有重复记账）',
        });
      }
      inflightFingerprints.add(fingerprint);
      inflightFp = fingerprint;
    }

    // 逐张留档：一张坏图不该让整个请求失败（原来第 2 张解析失败直接 400，第 1 张却已经落盘并写了 attachments 行）
    const kept = [];
    const saveWarnings = [];
    // 超出的图片原来被静默丢掉：用户以为 9 张都识别了
    if (allImages.length > images.length) {
      saveWarnings.push(`一次最多识别 ${images.length} 张，多出来的 ${allImages.length - images.length} 张没有处理。`);
    }
    let saveError = '';
    let saveSystemError = false;
    for (const img of images) {
      // 兼容两种入参：纯 dataURL 字符串与 { dataUrl } 对象（与 analyzeBill / 开放 API 同一口径）
      const dataUrl = typeof img === 'string' ? img : String((img && (img.dataUrl || img.url)) || '');
      try {
        saved.push(att.saveDataUrlImage({ dataUrl, ledgerId, userId: req.session.userId, name: img && img.name }));
        kept.push({ dataUrl });
      } catch (e) {
        // 系统错误（库被锁 / 磁盘满）不能把原文回给客户端（表名列名、"database is locked" 会进 200 的 warnings
        // 和 400 的 error），也不能按 400 报 —— 调用方会当成「参数错了、别重试」。原文只进日志。
        const sys = u.isSystemError(e);
        if (sys) { saveSystemError = true; console.error('[ai] 保存截图失败：', e && e.stack ? e.stack : e); }
        const reason = sys ? '服务器内部错误' : e.message;
        saveError = saveError || reason;
        saveWarnings.push(`有图片保存失败（${reason}），识别继续。`);
      }
    }
    if (!saved.length && !text) {
      // 一张都没存下来、又没有文字可识别：没有可做的事，按保存失败原样报错（伪装成图片的脚本就是这样被拦下的）
      if (saveSystemError) {
        return res.status(503).json({ ok: false, code: 'db_unavailable', retryable: true, error: '数据库暂时不可用，请稍后重试' });
      }
      return res.status(400).json({ ok: false, error: saveError || '图片保存失败' });
    }

    // 只把留档成功的图发给模型：解析失败的图塞进去只会让模型返回 400
    // 客户端断开（前端超时 abort / 用户切走）就取消上游模型调用：没人要的请求不该照样发 6×8MB 图并等满 2×超时
    const clientAbort = new AbortController();
    res.on('close', () => { if (!res.writableEnded) clientAbort.abort(); });
    const result = await ai.analyzeBill({ images: kept, text, ledgerId, signal: clientAbort.signal });
    // 笔数上限：analyzeBill 内部已经在归一之前截断到 MAX+1 笔（见 lib/ai.js 的 MAX_AI_ITEMS），
    // 这里只是把超限如实拒掉；total 是截断前的真实笔数，报给用户要报真的
    // 按归一后的条数判：result.total 是模型返回的原始数组长度（含 null 与没解析出金额的条目），
    // 51 条里 15 条无效、实际只有 36 笔草稿时，原来会把整批拒掉并回滚截图
    const total = result.items.length;
    if (total > MAX_AI_ITEMS) {
      // 早退也要把这次存下的截图回滚掉：它们没挂到任何流水上，留在库里就是等 30 天后清理的孤儿
      // （这个函数只在 catch 里回滚，正常 return 的分支都漏了）
      rollbackImages(ledgerId, saved);
      return res.status(400).json({
        ok: false, code: 'too_many',
        error: `一次最多识别 ${MAX_AI_ITEMS} 笔（本次 ${total} 笔），请拆成多次`,
      });
    }
    // 每张留档的图都要标识别状态：原来只更第一张，其余的永远停在 pending
    const aiStatus = result.engine === 'llm' ? 'recognized' : 'rule';
    for (const s of saved) run('UPDATE attachments SET ai_status = ? WHERE id = ?', aiStatus, s.id);

    const categories = fd.flatCategories(ledgerId);
    const accountList = fd.accounts(ledgerId);
    // 模型 / 规则引擎认不出付款账户时，暂填账本第一个可用账户，并**明说这是暂填的**：
    // 原来静默兜底，草稿上看着像「认出来了」，用户点一下确认就把钱记到了别的账户上。
    // 暂填的条目带 account_guessed 标记 —— 草稿卡片据此给出账户下拉让用户改；
    // 「识别后自动入库」时直接跳过（不确定的账不能自动写进出账本）。
    const fallbackAccountId = accountList.length ? Number(accountList[0].id) : null;
    const fallbackAccountName = accountList.length ? accountList[0].name : '';
    const items = result.items.map((it) => {
      const accountId = it.account_id || fallbackAccountId;
      return {
        ...it,
        account_id: accountId,
        // 只要没解析出账户就是「没认出来」，不管有没有可暂填的账户（账本一个账户都没有时也要如实标出来）
        account_guessed: !it.account_id,
        category_path: categories.find((c) => Number(c.id) === Number(it.category_id))?.path || (it.category_name || '未分类'),
        account_name_resolved: accountList.find((a) => Number(a.id) === Number(accountId))?.name || '',
        // 转账要把两端都显示出来，否则用户核对时看不到「钱搬到哪去」
        to_account_name_resolved: it.to_account_id
          ? accountList.find((a) => Number(a.id) === Number(it.to_account_id))?.name || ''
          : '',
      };
    });
    const guessedCount = items.filter((it) => it.account_guessed).length;
    const needToAccount = items.some((it) => it.type === 'transfer' && !it.to_account_id);

    const autoSave = ai.getAiConfig().autoSave;
    // 自动入库时丢掉把握不足、以及账户是暂填的条目：不确定的账不能自动写进出账本。
    // 出草稿（默认）时保留并带 low_confidence / account_guessed 标记，让用户对照原图核对后再点「确认记入」。
    const usable = autoSave ? items.filter((it) => !it.low_confidence && !it.account_guessed) : items;
    const extraWarnings = [];
    if (autoSave) {
      const shaky = items.filter((it) => it.low_confidence).length;
      if (shaky) extraWarnings.push(`有 ${shaky} 笔识别把握不足，自动入库已跳过，请对照原图手动补录。`);
      if (guessedCount) extraWarnings.push(`有 ${guessedCount} 笔没认出付款账户，自动入库已跳过，请手动补录。`);
    } else if (guessedCount) {
      extraWarnings.push(fallbackAccountName
        ? `有 ${guessedCount} 笔没认出付款账户，已暂填「${fallbackAccountName}」，请在草稿里核对或改选账户后再确认。`
        : `有 ${guessedCount} 笔没认出付款账户，而这个账本还没有任何账户：请先到「账户」页建一个再确认。`);
    }
    let created = [];
    let errors = [];
    let body;
    /**
     * 响应体抽成函数：自动入库分支要在事务里就把它构造好（防重指纹与流水同生共死），
     * 出草稿分支不进事务、传空数组即可。
     */
    const buildBody = (ids, errs, linkedList, triedLink = false) => ({
      ok: usable.length === 0 || errs.length < usable.length,
      engine: result.engine,
      model: result.model || null,
      // 草稿属于哪个账本：确认时带上，切换过账本就明说（见 /api/ai/confirm 的守卫）
      ledger_id: ledgerId,
      items: usable,
      auto_saved: autoSave,
      needs_confirm: !autoSave && usable.length > 0,
      created: ids.length,
      ids,
      linked: linkedList,
      errors: errs,
      // 图比流水多（模型合并成一笔、或自动入库跳过了几笔）时一张都不挂：这些截图会一直挂在「未关联」里，
      // 30 天后被调度器连文件一起清掉 —— 页面原来只显示「已记 N 笔」，用户以为小票挂上了
      warnings: [...(result.warnings || []), ...saveWarnings, ...extraWarnings,
        ...(triedLink && saved.length > (linkedList || []).length
          ? [`有 ${saved.length - (linkedList || []).length} 张截图没能挂到流水上（保持未关联，30 天后自动清理）：可到「账单截图」页处理，或在那笔的「编辑」页用「上传截图」重传。`]
          : [])],
      // 把握不足的条目：出草稿时它们仍在 items 里（带 low_confidence 标记），自动入库时被跳过。
      // 只有「一条都没留下」时才单独附这一份（前端靠它给补录链接）：否则响应体里同一批条目会出现两遍。
      // 自动入库时下面 skipped 已经逐笔点名同一批条目（带 type / note），两份内容一样 ——
      // 前端按「skipped 优先」只渲染一份（见 assistant.js 的空结果分支），这里保持响应体形状不变（对外契约）。
      low_confidence: usable.length ? [] : (result.low_confidence || []),
      // 自动入库时被跳过的条目要逐笔点名：光给计数的话，用户不知道是哪几笔没进账，只能自己对着原图找
      skipped: autoSave
        ? items.filter((it) => it.low_confidence || it.account_guessed).map((it) => ({
          merchant: it.merchant || it.note || null,
          amount_cents: it.amount_cents,
          currency: it.currency || null,
          txn_date: it.txn_date || null,
          // 类型与备注要带上：前端的「到记一笔补录」按 type 预填，缺了会把一笔收入预填成支出
          type: it.type || 'expense',
          note: it.note || null,
          reason: it.low_confidence ? 'low_confidence' : 'account_unresolved',
        }))
        : [],
      // 有暂填账户的条目时把账户清单带上：草稿卡片要靠它渲染下拉，让用户把暂填的账户改对
      // 转账草稿缺转入账户时也要把账户清单带上：草稿卡要渲染一个「转入账户」下拉，
      // 否则「确认记入」必然被内核拒（转账需要两端账户），用户只能取消整批
      //（规则引擎是未配模型时的默认路径，「转账 500」这类句子正好落在这条路上）
      accounts: (guessedCount || needToAccount) ? accountList.map((a) => ({ id: Number(a.id), name: a.name })) : [],
      images: saved,
    });
    if (autoSave && (res.destroyed || res.writableEnded)) {
      // 客户端已经断开（前端超时 abort，或用户切走了）：识别结果没人接收，照样入库的话
      // 用户看到的是「请求超时」，重发一次同一笔就记两遍。这里只丢弃本次结果，存下的截图照常回滚。
      rollbackImages(ledgerId, saved);
      return res.status(499).json({ ok: false, error: '客户端已断开，本次未入库' });
    }
    if (autoSave) {
      const list = usable.map((it) => ({
        type: it.type || 'expense',
        amount_cents: Number(it.amount_cents) || 0,
        // 不写死币种：缺省交给内核按本位币处理，否则本位币不是 CNY 的站点会被外币门禁拦下
        currency: it.currency || undefined,
        account_id: it.account_id || null,
        // 转账草稿要带转入账户：缺了内核会直接拒绝整笔（与确认分支保持一致）
        to_account_id: it.to_account_id || null,
        category_id: it.category_id || null,
        txn_date: it.txn_date || todayStr(),
        note: it.note || '',
        merchant: it.merchant || '',
        tags: it.tags || '',
        is_reimbursable: it.is_reimbursable ? 1 : 0,
        source: 'ai_chat',
        ai_json: JSON.stringify(it.raw || it).slice(0, 4000),
      }));
      // 一次批量写入：逐笔调用会让 N 笔变成 N 次整账余额重算 + N 次借贷台账重建
      // 入库、关联图片与防重指纹同事务（与确认分支同一口径）：
      // 指纹写在事务外的话，进程在提交后、写入前被杀，前端超时重发同一句就会整批重复记账
      const outcome = tx(() => {
        const b = txn.createTransactions(ledgerId, req.session.userId, list);
        // 附件关联：数量一致时一一对应，否则挂到第一笔
        const l = b.ids.length
          ? att.linkImagesToTxns({ ledgerId, imageIds: saved.map((s) => s.id), txnIds: b.ids })
          : [];
        const errs = b.errors.map((e) => {
          // batch.errors 的下标是相对 list（= usable，已过滤掉低把握 / 暂填账户的子集）的，
          // 不是全量 items —— 用 items[e.index] 会点名到另一笔记录上，用户会去改错的那一笔
          const it = usable[e.index] || {};
          return `${it.merchant || it.note || '一笔'}：${e.message}`;
        });
        const resBody = buildBody(b.ids, errs, l, true);
        // 只在真的写进库时记：一笔都没入库（全部跳过或失败）时重发是期望行为，不能被当成「已处理」
        if (fingerprint && b.ids.length) saveConfirm(fingerprint, ledgerId, req.session.userId, resBody);
        return resBody;
      });
      created = outcome.ids;
      errors = outcome.errors;
      body = outcome;
    } else {
      body = buildBody([], [], []);
    }

    auth.audit(req, 'ai.chat', {
      ledgerId, entity: 'transaction', entityId: created[0] || null,
      detail: `${result.engine} 识别 ${items.length} 笔，` + (autoSave ? `入库 ${created.length}，失败 ${errors.length}` : '待确认'),
    });

    // 响应体与防重指纹都在上面构造好了（自动入库分支在事务里，出草稿分支在 else 里）
    res.json(body);
  } catch (e) {
    // 请求失败时本次存下的截图不能留着：文件和 attachments 行会一直挂到 30 天后的定期清理
    rollbackImages(ledgerId, saved);
    // 分类见 lib/ai-error.js：校验类 400 + 原文案、数据库 503、编程错误与网络故障 502 + 通用文案
    return aiErrorResponse(res, e, 'ai/chat');
  } finally {
    // 在途占位必须释放：否则同一句内容之后再也发不进来
    if (inflightFp) inflightFingerprints.delete(inflightFp);
  }
});

/* ------------------------------ 语音转文字 ------------------------------ */

/**
 * 录音 → 文本：App 里系统语音不可用时的兜底（浏览器录音后上传到这里）。
 * 复用 AI 配置的接口地址与 Key（MiniMax 是 /speech_to_text），不新增凭据。
 */
router.post('/api/ai/asr', auth.requireLogin, auth.requireLedgerWrite, aiLimit, aiInflight, asrJson, async (req, res) => {
  const body = req.body || {};
  // 客户端断开就取消上游请求（与 /api/ai/chat 的 clientAbort 同一套）：否则「发请求 → 立刻断开」
  // 可以让多个上游 ASR 请求同时在途（每个带着 10MB 的 FormData），名额已放、内存却在涨
  const clientAbort = new AbortController();
  res.on('close', () => { if (!res.writableEnded) clientAbort.abort(); });
  try {
    const text = await asr.transcribe({ dataUrl: body.audio, language: body.language || 'zh', signal: clientAbort.signal });
    res.json({ ok: true, text });
  } catch (e) {
    // 分类见 lib/ai-error.js：校验类 400 + 原文案、数据库 503、编程错误与网络故障 502 + 通用文案
    return aiErrorResponse(res, e, 'ai/asr');
  }
});

/**
 * 本地流式识别（自建服务）的会话桥接：浏览器按住说话时每 250ms 送一段音频过来，
 * 这里转给流式服务并把最新的识别文本回给浏览器。op：start / chunk / finish / cancel。
 */
// 流式分片也要占在途名额：限流只管每分钟 600 次，一次灌满就能让几十个 1MB 包体同时进内存
// （body-parser 在 handler 之前就把整个 body 读完了），1GB 上限下会被 OOM kill
router.post('/api/ai/asr/stream', auth.requireLogin, auth.requireLedgerWrite, asrStreamLimit, asrStreamInflight, streamJson, async (req, res) => {
  const body = req.body || {};
  const userId = req.session.userId;
  const op = String(body.op || '');
  try {
    if (op === 'start') {
      const session = await asrStream.start({ userId });
      // 顺带告诉前端「最终文本用哪个识别」，省掉一次额外请求
      return res.json({ ok: true, session, finalSource: asrStream.getConfig().finalSource });
    }
    const session = String(body.session || '');
    if (op === 'chunk') {
      const buf = Buffer.from(String(body.pcm || ''), 'base64');
      if (!buf.length) return res.status(400).json({ ok: false, error: '没有音频数据' });
      // 一段 250ms 的 16kHz float32 约 16KB；会话建立慢时前端会把开头攒下的音频一次送来，
      // 5 秒约 320KB —— 1MB 够用，再大就不是正常节奏了（配合 600 次/分的限流，也把灌内网服务的上限压一半）
      if (buf.length > 1024 * 1024) return res.status(400).json({ ok: false, error: '音频分片太大' });
      return res.json({ ok: true, text: await asrStream.push(session, userId, buf) });
    }
    if (op === 'finish') return res.json({ ok: true, text: await asrStream.finish(session, userId) });
    if (op === 'cancel') { asrStream.cancel(session, userId); return res.json({ ok: true }); }
    return res.status(400).json({ ok: false, error: '未知操作' });
  } catch (e) {
    // 分类见 lib/ai-error.js：校验类 400 + 原文案、数据库 503、编程错误与网络故障 502 + 通用文案
    return aiErrorResponse(res, e, 'ai/asr/stream');
  }
});

/* -------------------------------- 附件操作 -------------------------------- */

router.get('/attachments', auth.requireLogin, (req, res) => {
  if (!res.locals.ledger) return res.redirect('/'); // 无账本时回首页引导页，否则读 ledger.id 直接 500
  const ledgerId = Number(res.locals.ledger.id);
  // page=1e308 / 1.5 会让 OFFSET 变成 Infinity / 非整数，SQLite 直接 datatype mismatch（500）：
  // 与 txn.listTransactions 同一口径（取整 + 上限）。全站只有这条分页路由漏了这道闸
  const page = Math.min(Math.max(Math.trunc(Number(req.query.page)) || 1, 1), 1e6);
  const pageSize = 36;
  const total = Number(get('SELECT COUNT(*) AS c FROM attachments WHERE ledger_id = ?', ledgerId)?.c || 0);
  const rows = all(
    `SELECT a.*, t.amount_cents, t.txn_date, t.merchant, t.deleted_at AS txn_deleted_at,
            CAST(julianday('now', 'localtime') - julianday(a.created_at) AS INTEGER) AS age_days
     FROM attachments a
     LEFT JOIN transactions t ON t.id = a.txn_id
     WHERE a.ledger_id = ? ORDER BY a.id DESC LIMIT ? OFFSET ?`,
    ledgerId, pageSize, (page - 1) * pageSize
  ).map((a) => ({
    ...a,
    // 没关联到记录的截图会被调度器清理（见 scheduler 的「未关联截图」）：把还剩几天算给页面，
    // 原来界面上只写着「未关联记录」，原图会在用户不知情下被永久删掉
    cleanupInDays: a.txn_id ? null
      : Math.max(0, (a.ai_status === 'kept' ? att.KEPT_ATTACHMENT_DAYS : att.ORPHAN_ATTACHMENT_DAYS) - Number(a.age_days || 0)),
  }));
  res.render('attachments', {
    title: '账单截图', activeNav: 'attachments', rows, page,
    pages: Math.max(1, Math.ceil(total / pageSize)), total,
  });
});

router.post('/attachments/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  // 只能删当前账本里的截图；没删掉（不存在或属于别的账本）时如实返回失败
  // 用户主动删：原图先挪进 data/uploads/.trash 保留 30 天（误删可从 NAS 找回），库里的行立即删
  const removed = att.removeById(ledgerId, req.params.id, { trash: true });
  if (removed) {
    auth.audit(req, 'attachment.delete', { ledgerId, entity: 'attachment', entityId: Number(req.params.id) });
  }
  if (req.body._json === '1') return res.json({ ok: removed });
  res.flash(removed ? 'success' : 'error', removed ? `截图已删除（原图在 data/uploads/.trash 保留 ${att.TRASH_KEEP_DAYS} 天）` : '截图不存在');
  res.redirect('/attachments');
});

module.exports = router;
