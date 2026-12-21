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
const { all, get, run, todayStr } = require('../db');
const auth = require('../lib/auth');
const ai = require('../lib/ai');
const asr = require('../lib/asr');
const asrStream = require('../lib/asr-stream');
const txn = require('../lib/txn');
const fd = require('../lib/formdata');
const att = require('../lib/attachments');
const { aiLimit, asrStreamLimit } = require('../lib/ratelimit');

const router = express.Router();
// 截图请求体最大约 64MB：只在登录与限流之后才解析（原因见 server.js 的 SKIP_GLOBAL_BODY）
const bigJson = express.json({ limit: '64mb' });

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
 * 窗口只取几十秒：两次确认之间隔着重新识别，落在窗口内的相同内容基本就是重复提交。
 * 局限：只在本进程内有效（重启 / 多实例部署时不跨进程去重）。
 */
const CONFIRM_DEDUPE_MS = 30 * 1000;
const recentConfirms = new Map();

/** 内容指纹：同一账本、同一用户提交的同一批草稿（连同关联图片）算同一次确认 */
function confirmFingerprint(ledgerId, userId, imageIds, list) {
  return crypto.createHash('sha256').update(JSON.stringify({ ledgerId, userId, imageIds, list })).digest('hex');
}

/** 记下这次确认的结果，顺手清掉过期条目（窗口很短，不需要定时器） */
function rememberConfirm(fingerprint, body) {
  const now = Date.now();
  for (const [k, v] of recentConfirms) if (now - v.at >= CONFIRM_DEDUPE_MS) recentConfirms.delete(k);
  recentConfirms.set(fingerprint, { at: now, body });
}

router.post('/api/ai/confirm', auth.requireLogin, auth.requireLedgerWrite, aiLimit, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const userId = req.session.userId;
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  const imageIds = (Array.isArray(req.body.image_ids) ? req.body.image_ids : []).map(Number).filter(Boolean);
  if (!items.length) return res.status(400).json({ ok: false, error: '没有可保存的记录' });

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
  const hit = recentConfirms.get(fingerprint);
  if (hit && Date.now() - hit.at < CONFIRM_DEDUPE_MS) {
    return res.json({
      ...hit.body,
      duplicate: true,
      warnings: ['这批记录刚才已经记入过，下面是上次的结果，没有重复记账'],
    });
  }

  // 一次批量写入：逐笔调用会让 N 笔变成 N 次整账余额重算 + N 次借贷台账重建（300 笔实测阻塞 10.3 秒）
  const batch = txn.createTransactions(ledgerId, userId, list);
  const created = batch.ids;
  const errors = batch.errors.map((e) => {
    const it = items[e.index] || {};
    return `${it.merchant || it.note || '一笔'}：${e.message}`;
  });

  // 附件关联：数量一致时一一对应，否则全部挂到第一笔
  const linked = att.linkImagesToTxns({ ledgerId, imageIds, txnIds: created });

  auth.audit(req, 'ai.confirm', { ledgerId, detail: `入库 ${created.length} 笔，失败 ${errors.length}` });
  // failed_indexes 相对请求里的 items 顺序：页面据此把已入库的草稿摘掉，只留失败的让用户改了重试
  const body = {
    ok: created.length > 0, created: created.length, ids: created, linked, errors,
    failed_indexes: batch.errors.map((e) => e.index),
    redirect: errors.length ? null : '/transactions',
  };
  // 只记住真写进库的：一笔都没成的批次要留着让用户改了重试，不能被当成「已处理」
  if (created.length) rememberConfirm(fingerprint, body);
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
router.post('/api/ai/chat', auth.requireLogin, auth.requireLedgerWrite, aiLimit, bigJson, async (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  // 声明在 try 外：请求中途失败时要靠它把本次已落盘的截图清掉
  const saved = [];
  try {
    const images = Array.isArray(req.body.images) ? req.body.images.slice(0, 6) : [];
    const text = String(req.body.text || '').slice(0, 4000).trim();
    if (!images.length && !text) {
      return res.status(400).json({ ok: false, code: 'empty', error: '说一句消费（如「午饭 35 元」）或发一张账单截图' });
    }

    // 逐张留档：一张坏图不该让整个请求失败（原来第 2 张解析失败直接 400，第 1 张却已经落盘并写了 attachments 行）
    const kept = [];
    const saveWarnings = [];
    let saveError = '';
    for (const img of images) {
      // 兼容两种入参：纯 dataURL 字符串与 { dataUrl } 对象（与 analyzeBill / 开放 API 同一口径）
      const dataUrl = typeof img === 'string' ? img : String((img && (img.dataUrl || img.url)) || '');
      try {
        saved.push(att.saveDataUrlImage({ dataUrl, ledgerId, userId: req.session.userId, name: img && img.name }));
        kept.push({ dataUrl });
      } catch (e) {
        saveError = saveError || e.message;
        saveWarnings.push(`有图片保存失败（${e.message}），识别继续。`);
      }
    }
    if (!saved.length && !text) {
      // 一张都没存下来、又没有文字可识别：没有可做的事，按保存失败原样报错（伪装成图片的脚本就是这样被拦下的）
      return res.status(400).json({ ok: false, error: saveError || '图片保存失败' });
    }

    // 只把留档成功的图发给模型：解析失败的图塞进去只会让模型返回 400
    const result = await ai.analyzeBill({ images: kept, text, ledgerId });
    // 每张留档的图都要标识别状态：原来只更第一张，其余的永远停在 pending
    const aiStatus = result.engine === 'llm' ? 'recognized' : 'rule';
    for (const s of saved) run('UPDATE attachments SET ai_status = ? WHERE id = ?', aiStatus, s.id);

    const categories = fd.flatCategories(ledgerId);
    const accountList = fd.accounts(ledgerId);
    // 规则引擎的识别项可能没有账户，自动落到账本第一个可用账户，保证确认后能直接入库
    const fallbackAccountId = accountList.length ? Number(accountList[0].id) : null;
    const items = result.items.map((it) => {
      const accountId = it.account_id || fallbackAccountId;
      return {
        ...it,
        account_id: accountId,
        category_path: categories.find((c) => Number(c.id) === Number(it.category_id))?.path || (it.category_name || '未分类'),
        account_name_resolved: accountList.find((a) => Number(a.id) === Number(accountId))?.name || '',
        // 转账要把两端都显示出来，否则用户核对时看不到「钱搬到哪去」
        to_account_name_resolved: it.to_account_id
          ? accountList.find((a) => Number(a.id) === Number(it.to_account_id))?.name || ''
          : '',
      };
    });

    const autoSave = ai.getAiConfig().autoSave;
    // 自动入库时丢掉把握不足的条目：不确定的账不能自动写进出账本。
    // 出草稿（默认）时保留并带 low_confidence 标记，让用户对照原图核对后再点「确认记入」。
    const usable = autoSave ? items.filter((it) => !it.low_confidence) : items;
    const dropped = items.length - usable.length;
    const extraWarnings = dropped
      ? [`有 ${dropped} 笔识别把握不足，自动入库已跳过，请对照原图手动补录。`]
      : [];
    let created = [];
    let errors = [];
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
      const batch = txn.createTransactions(ledgerId, req.session.userId, list);
      created = batch.ids;
      errors = batch.errors.map((e) => {
        const it = items[e.index] || {};
        return `${it.merchant || it.note || '一笔'}：${e.message}`;
      });
    }

    // 附件关联：数量一致时一一对应，否则挂到第一笔（未入库时不关联，等确认后再关联）
    const linked = created.length
      ? att.linkImagesToTxns({ ledgerId, imageIds: saved.map((s) => s.id), txnIds: created })
      : [];

    auth.audit(req, 'ai.chat', {
      ledgerId, entity: 'transaction', entityId: created[0] || null,
      detail: `${result.engine} 识别 ${items.length} 笔，` + (autoSave ? `入库 ${created.length}，失败 ${errors.length}` : '待确认'),
    });

    res.json({
      ok: usable.length === 0 || errors.length < usable.length,
      engine: result.engine,
      model: result.model || null,
      items: usable,
      auto_saved: autoSave,
      needs_confirm: !autoSave && usable.length > 0,
      created: created.length,
      ids: created,
      linked,
      errors,
      warnings: [...(result.warnings || []), ...saveWarnings, ...extraWarnings],
      // 把握不足的条目：出草稿时它们仍在 items 里（带 low_confidence 标记），自动入库时被跳过
      low_confidence: result.low_confidence || [],
      images: saved,
    });
  } catch (e) {
    // 请求失败时本次存下的截图不能留着：文件和 attachments 行会一直挂到 30 天后的定期清理
    rollbackImages(ledgerId, saved);
    res.status(400).json({ ok: false, error: e.message });
  }
});

/* ------------------------------ 语音转文字 ------------------------------ */

/**
 * 录音 → 文本：App 里系统语音不可用时的兜底（浏览器录音后上传到这里）。
 * 复用 AI 配置的接口地址与 Key（MiniMax 是 /speech_to_text），不新增凭据。
 */
router.post('/api/ai/asr', auth.requireLogin, auth.requireLedgerWrite, aiLimit, bigJson, async (req, res) => {
  const body = req.body || {};
  try {
    const text = await asr.transcribe({ dataUrl: body.audio, language: body.language || 'zh' });
    res.json({ ok: true, text });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

/**
 * 本地流式识别（自建服务）的会话桥接：浏览器按住说话时每 250ms 送一段音频过来，
 * 这里转给流式服务并把最新的识别文本回给浏览器。op：start / chunk / finish / cancel。
 */
router.post('/api/ai/asr/stream', auth.requireLogin, auth.requireLedgerWrite, asrStreamLimit, async (req, res) => {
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
      // 一段 250ms 的 16kHz float32 约 16KB；超过 2MB 一定是前端出问题了，不往服务里塞
      if (buf.length > 2 * 1024 * 1024) return res.status(400).json({ ok: false, error: '音频分片太大' });
      return res.json({ ok: true, text: await asrStream.push(session, userId, buf) });
    }
    if (op === 'finish') return res.json({ ok: true, text: await asrStream.finish(session, userId) });
    if (op === 'cancel') { asrStream.cancel(session, userId); return res.json({ ok: true }); }
    return res.status(400).json({ ok: false, error: '未知操作' });
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
});

/* -------------------------------- 附件操作 -------------------------------- */

router.get('/attachments', auth.requireLogin, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = 36;
  const total = Number(get('SELECT COUNT(*) AS c FROM attachments WHERE ledger_id = ?', ledgerId)?.c || 0);
  const rows = all(
    `SELECT a.*, t.amount_cents, t.txn_date, t.merchant FROM attachments a
     LEFT JOIN transactions t ON t.id = a.txn_id
     WHERE a.ledger_id = ? ORDER BY a.id DESC LIMIT ? OFFSET ?`,
    ledgerId, pageSize, (page - 1) * pageSize
  );
  res.render('attachments', {
    title: '账单截图', activeNav: 'ai', rows, page,
    pages: Math.max(1, Math.ceil(total / pageSize)), total,
  });
});

router.post('/attachments/:id/delete', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  // 只能删当前账本里的截图；没删掉（不存在或属于别的账本）时如实返回失败
  const removed = att.removeById(ledgerId, req.params.id);
  if (removed) {
    auth.audit(req, 'attachment.delete', { ledgerId, entity: 'attachment', entityId: Number(req.params.id) });
  }
  if (req.body._json === '1') return res.json({ ok: removed });
  res.flash(removed ? 'success' : 'error', removed ? '截图已删除' : '截图不存在');
  res.redirect('/attachments');
});

module.exports = router;
