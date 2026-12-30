'use strict';
/** 设置 / 账本 / 成员 / 导入导出 / 备份 / 系统管理 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');
const { all, get, run, tx, nowStr, todayStr, DATA_DIR, DB_FILE, getSetting, setSetting, createDefaultAccounts, addLedgerMember, SCHEMA_VERSION, TXN_TYPE_MAP } = require('../db');
const auth = require('../lib/auth');
const ai = require('../lib/ai');
const txn = require('../lib/txn');
const importer = require('../lib/importers');
const importFlow = require('../lib/import-flow');
const fd = require('../lib/formdata');
const u = require('../lib/util');
const attachments = require('../lib/attachments');
const { parseCurrency } = require('../lib/accounts');
const { aiLimit, bigInflight, inflight } = require('../lib/ratelimit');
const { MCP_TOOLS, ALL_TOOL_NAMES, NO_TOOLS, describeAllowedTools } = require('../lib/mcp-tools');
const notifyCfg = require('../lib/notify/config');
const notifyChannels = require('../lib/notify');
const asrLib = require('../lib/asr');
const asrStreamLib = require('../lib/asr-stream');
const { failFlash } = require('../lib/route-fail');

const router = express.Router();

/** 「MCP 接入」卡片只列名称以这个前缀开头的令牌（默认名称「MCP · Octop」） */
const MCP_TOKEN_PREFIX = 'MCP ·';

/* ---------------------------- 一次性明文通道 ---------------------------- */

/**
 * 新令牌与管理员重置后的口令都要「明文只显示一次」，但不能经 session 传递：
 * 会话会被整份 JSON 落进 sessions 表，库一泄露明文令牌就跟着泄露（库里只存 SHA-256 摘要的设计就白做了）。
 * 这里改用一次性加密 Cookie：AES-256-GCM（密钥与 session 同源），httpOnly + 60 秒有效 + 只对 /settings 生效，
 * 页面读完立即清除——浏览器刷新或重进都不再出现，库里也始终只有摘要。
 */
const ONCE_COOKIE = 'hl.once';
const ONCE_TTL_MS = 60 * 1000;
const onceCookieOpts = (req) => ({
  httpOnly: true,
  sameSite: 'lax',
  // 与会话 Cookie 同一套口径：显式设了 COOKIE_SECURE 照设的来，没设时按请求自动决定（HTTPS 才加 Secure）。
  // 原来一律按 envBool 解析（没设 = false），HTTPS 部署下这个明文 Cookie 会随同域 http:// 请求明文发出。
  secure: (process.env.COOKIE_SECURE === undefined || process.env.COOKIE_SECURE === '')
    ? !!(req && req.secure)
    : u.envBool('COOKIE_SECURE'),
  path: '/settings',
});

/** 明文通道密钥：与 session 同源（SESSION_SECRET，或 server.js 存进设置表的 session.secret）；拿不到返回 null */
function onceKey() {
  const secret = String(process.env.SESSION_SECRET || '').trim() || String(getSetting('session.secret', '') || '');
  if (!secret) return null;
  return crypto.createHash('sha256').update(secret).digest();
}

function sealOnce(key, payload) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

function openOnce(key, raw) {
  const buf = Buffer.from(String(raw), 'base64url');
  if (buf.length < 12 + 16 + 1) return null;
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8'));
}

/** 写下一次性明文（只进浏览器里的加密 Cookie，不进 sessions 表） */
function setOnce(req, res, key, payload) {
  // 绑定签发人：同一浏览器 profile 上换人登录后，不该看到上一个人刚签发的令牌 / 口令明文
  const uid = Number(req?.session?.userId || 0) || null;
  res.cookie(ONCE_COOKIE, sealOnce(key, { ...payload, uid }), { ...onceCookieOpts(req), maxAge: ONCE_TTL_MS });
}

// cookie 读取统一走 auth.readCookie：一次性口令 cookie 是编码过的，要传 { decode: true }
/** 取走一次性明文并立即清掉 Cookie；没有 / 解不开都返回 null，页面按「这次没有明文」处理 */
function takeOnce(req, res) {
  const raw = auth.readCookie(req, ONCE_COOKIE, { decode: true });
  if (!raw) return null;
  res.clearCookie(ONCE_COOKIE, onceCookieOpts(req));
  const key = onceKey();
  if (!key) return null;
  try {
    const payload = openOnce(key, raw);
    if (!payload) return null;
    // 用户对不上（换人登录 / 会话被换掉）就当没有；老 Cookie 没有 uid 字段，照旧放行
    const uid = Number(req?.session?.userId || 0) || null;
    if (payload.uid && uid && Number(payload.uid) !== uid) {
      console.warn('[warn] 一次性明文通道的用户与当前会话不一致，本次不展示明文');
      return null;
    }
    return payload;
  } catch {
    console.warn('[warn] 一次性明文通道解密失败（密钥已变更或数据损坏），本次不展示明文');
    return null;
  }
}

/* ---------------------------------- 设置 ---------------------------------- */

router.get('/settings', auth.requireLogin, (req, res) => {
  // 这一页会渲染一次性明文（新令牌 / 管理员重置的口令）：不能进浏览器磁盘缓存与后退栈（bfcache）
  res.set('Cache-Control', 'private, no-store');
  const cfg = ai.getAiConfig();
  // 新令牌 / 重置口令的明文只展示一次：走一次性加密 Cookie（不落 sessions 表），取走即删，刷新/重进后不再出现
  const oneShot = takeOnce(req, res);
  const newToken = oneShot && oneShot.kind === 'token'
    ? { name: oneShot.name, token: oneShot.token, via: oneShot.via }
    : null;
  if (oneShot && oneShot.kind === 'pw') {
    // 管理员重置的口令：明文只在这一次的响应里给管理员本人看（不写 session，库里只有哈希）
    // 重置自己时当前这个浏览器会话会被 flash 改写重新落库、仍然保持登录，提示不能照搬「会话已清除」
    res.locals.flash = {
      type: 'success',
      message: oneShot.self
        ? `已重置你自己的密码为：${oneShot.pw}（你的 API 令牌已清除；当前这个浏览器会话保持登录，其它设备上的会话已失效）`
        : `已重置 ${oneShot.name} 的密码为：${oneShot.pw}（登录会话与 API 令牌已清除，请转告本人后尽快修改）`,
    };
  }
  const isAdmin = !!res.locals.user.is_admin;
  const apiTokens = all(
    // 带上绑定账本：令牌在签发时绑到「当时所在的账本」，列表里原来不显示，多账本用户看不出这个令牌能写哪个账本
    `SELECT t.id, t.name, t.token_tail, t.scope, t.last_used_at, t.created_at, t.expires_at, t.ledger_id, l.name AS ledger_name
     FROM api_tokens t LEFT JOIN ledgers l ON l.id = t.ledger_id
     WHERE t.user_id = ? AND t.revoked_at IS NULL ORDER BY t.id DESC`,
    res.locals.user.id
  );
  // 管理员：附带「系统管理」区块数据（用户 / 统计 / 审计日志）
  let adminData = null;
  if (isAdmin) {
    // 每个用户的流水数一次 GROUP BY 查出来再拼：原来是每行一个相关子查询，
    // 单用户大账本时每个用户都要扫一遍他的全部流水
    const txnCountByUser = new Map(
      all('SELECT user_id, COUNT(*) AS c FROM transactions WHERE deleted_at IS NULL GROUP BY user_id')
        .map((r) => [Number(r.user_id), Number(r.c)])
    );
    // 审计日志分页：原来只有「最近 60 条」，想查上周谁改了什么，只要期间有 60 条新记录就查不到。
    // 页码按实际页数夹：原来夹在 1~10000，页码填大了会翻到一个空表（页头却写着「第 10000 页」），
    // 填 0 / 负数 / 非数字会静默回到第 1 页 —— 这两种都要说出来。
    const auditTotal = Number(get('SELECT COUNT(*) AS c FROM audit_logs')?.c || 0);
    const auditPages = Math.max(1, Math.ceil(auditTotal / 60));
    const auditWanted = Array.isArray(req.query.audit_page)
      ? NaN
      : Number.parseInt(String(req.query.audit_page ?? '1'), 10);
    const auditPage = Math.min(Math.max(Number.isFinite(auditWanted) ? auditWanted : 1, 1), auditPages);
    const auditPageClamped = !Number.isFinite(auditWanted) || auditWanted < 1 || auditWanted > auditPages;
    adminData = {
      // 只取页面要用的列，不把 password_hash 一起查出来
      users: all(
        `SELECT u.id, u.username, u.email, u.display_name, u.avatar_color, u.avatar_path, u.theme, u.is_admin,
            u.status, u.last_login_at, u.created_at,
          (SELECT COUNT(*) FROM ledger_members m WHERE m.user_id = u.id) AS ledger_count
         FROM users u
         -- 已删除的账号（username 被改成 原名_deleted_N）不出现在列表里：软删后那一行本来还留着，
         -- 行尾的「启用」会把已删账号复活。审计与流水仍按 user_id 关联，不受影响
         WHERE instr(u.username, '_deleted_') = 0
         ORDER BY u.id`
      ).map((u) => ({ ...u, txn_count: txnCountByUser.get(Number(u.id)) || 0 })),
      stats: {
        users: Number(get("SELECT COUNT(*) AS c FROM users WHERE instr(username, '_deleted_') = 0")?.c || 0),
        ledgers: Number(get('SELECT COUNT(*) AS c FROM ledgers')?.c || 0),
        txns: Number(get('SELECT COUNT(*) AS c FROM transactions WHERE deleted_at IS NULL')?.c || 0),
        attachments: Number(get('SELECT COUNT(*) AS c FROM attachments')?.c || 0),
        dbSize: u.safeSize(DB_FILE),
        uploadsSize: attachments.uploadsSize(),
        // 通知与审计从不清理：给条数与最早一条的日期，让管理员判断要不要定保留期
        notifications: Number(get('SELECT COUNT(*) AS c FROM notifications')?.c || 0),
        auditLogs: auditTotal,
        oldestNotification: get('SELECT MIN(created_at) AS t FROM notifications')?.t || null,
        oldestAudit: get('SELECT MIN(created_at) AS t FROM audit_logs')?.t || null,
      },
      audits: all('SELECT a.*, u.display_name FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT 60 OFFSET ?', (auditPage - 1) * 60),
      auditPage, auditPages, auditPageClamped,
      // 全站令牌（管理员可见 + 可吊销）：原来设置页只列自己的令牌，别人的令牌泄露后管理员没有止损手段
      allTokens: all(
        `SELECT t.id, t.name, t.token_tail, t.scope, t.created_at, t.expires_at, t.last_used_at, t.ledger_id, l.name AS ledger_name, u.username AS owner
         FROM api_tokens t JOIN users u ON u.id = t.user_id LEFT JOIN ledgers l ON l.id = t.ledger_id
         WHERE t.revoked_at IS NULL ORDER BY t.id DESC LIMIT 100`
      ),
      // 超过 100 个未吊销令牌时列表只是最新 100 个：最旧的（最可能泄露、最需要止损的）看不到，页面要说出来
      allTokensTotal: Number(get('SELECT COUNT(*) AS c FROM api_tokens WHERE revoked_at IS NULL')?.c || 0),
    };
  }
  // 白名单与工具目录的差异：新增工具不会自动进已保存的白名单、下线的名字会被静默忽略，页面要说出来
  const mcpDrift = describeAllowedTools(getSetting('mcp.tools', ''));
  res.render('settings', {
    title: '设置', activeNav: 'settings',
    // 真实 API Key 不进模板上下文：页面只需要知道「有没有存过」，值由服务端按需读取
    cfg: { ...cfg, apiKey: '' },
    hasApiKey: !!cfg.apiKey,
    aiReady: ai.isAiReady(),
    // 只传设置页用到的那几项（白名单）：库里 settings 表存着明文 ai.api_key（getSetting('ai.api_key')），不该进任何用户的模板
    settings: Object.fromEntries(['ai.auto_save', 'site.name', 'site.currency', 'site.allow_register', 'security.login_max_fail']
      .map((k) => [k, getSetting(k, '')])),
    // 本位币不可改的原因（与 /settings/site 的守卫同一份判据），页面据此把下拉置灰并说明原因
    currencyBlockers: currencyBlockers(),
    // 备份已上传但还没替换数据库文件：页面顶部要一直提醒，否则用户以为已经还原了
    restorePending: isAdmin && hasPendingRestore(),
    // 说明文件是 rename 之后才写的：进程在两步之间被杀 / 磁盘满时它可能不存在，横幅要有兜底文案
    restorePendingHasTxt: isAdmin && hasPendingRestore() && fs.existsSync(path.join(DATA_DIR, 'RESTORE-PENDING.txt')),
    isAdmin,
    newToken,
    admin: adminData,
    apiTokens,
    // MCP 接入：总开关、当前允许清单（未设置时为全部工具名）、工具目录、名称以「MCP ·」开头的令牌
    mcp: {
      enabled: getSetting('mcp.enabled', 'false') === 'true',
      tools: mcpDrift.enabled,
    },
    mcpDrift,
    mcpToolCatalog: MCP_TOOLS,
    mcpTokens: apiTokens.filter((t) => String(t.name || '').startsWith(MCP_TOKEN_PREFIX)),
    // 通知推送（仅管理员）：配置已脱敏（密钥不回填），外加账本、渠道目录与最近发送记录
    notify: isAdmin ? notifyViewData() : null,
    // 语音转文字：只给开关、模型名与「能不能用」，Key 不进模板
    asr: {
      enabled: asrLib.getAsrConfig().enabled,
      model: asrLib.getAsrConfig().model,
      ready: asrLib.isReady(),
      // 本地流式识别（自建服务）：开关、地址与「能不能用」
      streamEnabled: asrStreamLib.getConfig().enabled,
      streamUrl: asrStreamLib.getConfig().url,
      streamReady: asrStreamLib.isReady(),
      // 最终文本用哪个识别：local（默认）/ model
      finalSource: asrStreamLib.getConfig().finalSource,
    },
    envInfo: {
      node: process.version,
      platform: process.platform,
      pid: process.pid,
      mem: Math.round(process.memoryUsage().rss / 1024 / 1024),
      // 服务器绝对路径只给管理员（与关于页同一套做法）：视图里的 <% if (isAdmin) %> 只是第二道保险
      dataDir: res.locals.isAdmin ? DATA_DIR : null,
      // 整库大小只给管理员（与关于页同一口径）：非管理员能据此推断全站流水量级
      dbSize: res.locals.isAdmin ? u.safeSize(DB_FILE) : null,
      uptime: Math.round(process.uptime()),
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
  });
});

// 占用空间统一走 u.safeSize（原来这里和 about.js 各写了一份）

/** 设置页「通知推送」要用的数据：配置已脱敏（密钥不回填，只说存没存过） */
function notifyViewData() {
  const cfg = notifyCfg.getNotifyConfig();
  const view = notifyCfg.viewConfig(cfg);
  const channelReady = notifyChannels.CHANNELS.some((ch) => notifyChannels.isReady(cfg, ch.key));
  // 只列未归档账本：归档账本 resolveLedgerId 一律当「没有可汇总的账本」，选进去只会静默停发
  const ledgers = all('SELECT id, name FROM ledgers WHERE is_archived = 0 ORDER BY id');
  const picked = cfg.ledgerId ? ledgers.find((l) => Number(l.id) === Number(cfg.ledgerId)) : null;
  return {
    cfg: view,
    has: view.has,
    // 「已启用」= 至少一个渠道配好了，且至少开了一个周期
    ready: channelReady && notifyCfg.FREQS.some((f) => cfg.freq[f].enabled),
    ledgers,
    // 选定的账本已被删除或归档：resolveLedgerId 返回 0，调度会静默不发；设置页必须点名
    ledgerGone: !!cfg.ledgerId && !picked,
    channels: notifyChannels.listChannels(),
    freqs: notifyCfg.FREQS.map((f) => ({ key: f, label: notifyCfg.FREQ_LABEL[f] })),
    freqLabel: notifyCfg.FREQ_LABEL,
    // 失败渠道与原因要从 detail 里解出来给界面：detail 存的是 {results, late}（老数据直接是结果数组）。
    // 原来只查状态列，界面上「部分成功」看不出哪个渠道失败、为什么失败，运维只能等用户说没收到
    runs: all('SELECT freq, period_key, status, attempts, detail, created_at FROM digest_runs ORDER BY id DESC LIMIT 10')
      .map((r) => {
        let results = [];
        try {
          const v = JSON.parse(r.detail || 'null');
          results = Array.isArray(v) ? v : (v && Array.isArray(v.results) ? v.results : []);
        } catch { /* 坏数据当没有 */ }
        return {
          freq: r.freq,
          period_key: r.period_key,
          status: r.status,
          attempts: r.attempts,
          created_at: r.created_at,
          failed: results.filter((x) => x && x.ok === false).map((x) => ({
            channel: String(x.channel || '未知渠道'),
            error: String(x.error || '未知错误').slice(0, 120),
          })),
        };
      }),
  };
}

/* --------------------------- 开放 API 令牌管理 ---------------------------- */

// 令牌摘要统一走 auth.hashToken：签发与鉴权（openapi.js）必须用同一份实现

router.post('/settings/api-tokens', auth.requireLogin, (req, res) => {
  // 来自「MCP 接入」页的签发（via=mcp）：明文提示框渲染在那张卡片里，创建后也回到那一页
  const viaMcp = String(req.body.via || '') === 'mcp';
  const back = viaMcp ? '/settings#mcp' : '/settings#api';
  // 令牌等价于该账本的写权限：可读写令牌只给能写的人。
  // 只读令牌本来就只校验成员关系（见 openapi.js 的 requireToken），只读成员也该签得出来 ——
  // 原来一刀切按写权限拦，只读 scope 对真正的只读成员完全不可用。
  const wantRead = String(req.body.scope || 'write') === 'read';
  if (!res.locals.ledger || (!wantRead && !auth.canWrite(res.locals.ledger.role))) {
    res.flash('error', wantRead ? '你在当前账本没有访问权限，无法创建令牌' : '你在当前账本没有写入权限，只能创建只读令牌');
    return res.redirect(back);
  }
  const name = String(req.body.name || '').trim().slice(0, 30) || 'API 令牌';
  // 只读令牌：只能查账，给只用来读账的智能体；缺省可读写
  const scope = String(req.body.scope || 'write') === 'read' ? 'read' : 'write';
  // 明文通道的密钥要先拿到：拿不到就不签发，否则库里会多一条谁都看不到明文的令牌
  const key = onceKey();
  if (!key) {
    res.flash('error', '服务器缺少会话密钥（SESSION_SECRET），无法安全展示令牌明文，请先配置后重试');
    return res.redirect(back);
  }
  const plain = 'hl_' + crypto.randomBytes(24).toString('base64url');
  // 有效期（天）：0 / 空 = 永不过期（与历史行为一致）；给了就写 expires_at，到期后 requireToken 直接拒
  // 非法值（负数 / 非数字 / 超过 10 年）原来被 Math.max(…, 0) 静默夹成 0 = 永不过期：
  // 调用方以为设了有效期，实际拿到最宽松的一档，只有翻审计 detail 才发现。直接拒。
  const rawDays = String(req.body.expires_in_days ?? '').trim();
  let days = 0;
  if (rawDays !== '' && rawDays !== '0') {
    const n = Number(rawDays);
    if (!Number.isInteger(n) || n < 0 || n > 3650) {
      res.flash('error', '有效期只接受 0（永不过期）或 1–3650 的整数天数');
      return res.redirect(back);
    }
    days = n;
  }
  const expiresAt = days > 0 ? nowStr(new Date(Date.now() + days * 86400000)) : null;
  run(
    `INSERT INTO api_tokens (user_id, ledger_id, name, token_hash, token_tail, scope, expires_at, created_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    res.locals.user.id,
    res.locals.ledger ? Number(res.locals.ledger.id) : null,
    name, auth.hashToken(plain), plain.slice(-4), scope, expiresAt, nowStr()
  );
  auth.audit(req, 'api.token.create', {
    entity: 'api_token',
    detail: `创建${scope === 'read' ? '只读' : '可读写'}令牌「${name}」` + (days ? `，${days} 天后过期` : '，永不过期'),
  });
  // 明文只经一次性加密 Cookie 交给下一次渲染（库里只存摘要；不写 session，明文不会落进 sessions 表）
  // via 决定提示框渲染在哪张卡片
  setOnce(req, res, key, { kind: 'token', name, token: plain, via: viaMcp ? 'mcp' : '' });
  res.redirect(back);
});

router.post('/settings/api-tokens/:id/revoke', auth.requireLogin, (req, res) => {
  const id = Number(req.params.id);
  // 管理员可以吊销任何人的令牌（令牌泄露后的止损手段原来只有「吊销自己的」）；普通用户仍然只能吊销自己的
  const isAdmin = !!res.locals.user.is_admin;
  const row = isAdmin
    ? get('SELECT * FROM api_tokens WHERE id = ? AND revoked_at IS NULL', id)
    : get('SELECT * FROM api_tokens WHERE id = ? AND user_id = ? AND revoked_at IS NULL', id, res.locals.user.id);
  if (row) {
    run('UPDATE api_tokens SET revoked_at = ? WHERE id = ?', nowStr(), id);
    auth.audit(req, 'api.token.revoke', { entity: 'api_token', entityId: id, detail: `吊销令牌「${row.name}」` });
    req.session.flash = { type: 'success', message: `令牌「${row.name}」已吊销` };
  } else {
    // 查不到行（已吊销 / 不存在 / 不是自己的）：原来什么都不做，管理员以为吊销成功了，试探也不留痕
    res.flash('error', '这个令牌不存在或已经被吊销');
    auth.audit(req, 'api.token.revoke.miss', { entity: 'api_token', entityId: id });
  }
  // 从「MCP 接入」/「系统管理」卡片点的吊销回到那一页，否则回「开放 API」
  const via = String(req.body.via || '');
  res.redirect(via === 'mcp' ? '/settings#mcp' : via === 'admin' ? '/settings#admin' : '/settings#api');
});

/* ------------------------------ MCP 接入设置 ------------------------------ */

/**
 * MCP 端点总开关与工具清单（站点级，所有令牌共用）：只有管理员能改。
 * mcp.tools 只保留 MCP_TOOLS 里存在的名字；一个都没勾（或提交的全是未知名字）时存 NO_TOOLS，
 * 表示「全部禁用」——不能存空串，空串是「未设置 = 全选」。
 */
router.post('/settings/mcp', auth.requireLogin, auth.requireAdmin, (req, res) => {
  const raw = req.body['mcp.tools'];
  const picked = (raw == null ? [] : Array.isArray(raw) ? raw : [raw])
    .map((v) => String(v).trim())
    .filter((name) => ALL_TOOL_NAMES.includes(name));
  const tools = picked.length ? [...new Set(picked)].join(',') : NO_TOOLS;
  const enabled = req.body['mcp.enabled'] === '1';
  setSetting('mcp.tools', tools);
  setSetting('mcp.enabled', enabled ? 'true' : 'false');
  // MCP 端点是外部可写的入口，谁能用哪些工具要留痕
  auth.audit(req, 'settings.mcp', { detail: `端点${enabled ? '启用' : '关闭'}，工具：${tools === NO_TOOLS ? '无' : tools}` });
  res.flash('success', 'MCP 设置已保存');
  res.redirect('/settings#mcp');
});

router.post('/settings/profile', auth.requireLogin, (req, res) => {
  const displayName = String(req.body.display_name || '').trim();
  const username = String(req.body.username || '').trim();
  const color = /^#[0-9a-fA-F]{6}$/.test(req.body.avatar_color || '') ? req.body.avatar_color : res.locals.user.avatar_color;
  if (!displayName) { res.flash('error', '昵称不能为空'); return res.redirect('/settings'); }

  // 用户名：与注册 / 初始化同一套规则（原来这里是 2-24 位且不允许 @，注册能用的名字改名时会被拒）
  if (username !== res.locals.user.username) {
    if (!auth.USERNAME_RE.test(username)) {
      res.flash('error', auth.USERNAME_RULE);
      return res.redirect('/settings');
    }
    if (auth.isReservedUsername(username)) {
      res.flash('error', '用户名不能包含 _deleted_（这是删除账号时用的保留标记）');
      return res.redirect('/settings');
    }
    // 大小写不敏感查重（与注册同一口径）
    const dup = get('SELECT id FROM users WHERE username = ? COLLATE NOCASE AND id != ?', username, req.session.userId);
    if (dup) { res.flash('error', `用户名「${username}」已被占用`); return res.redirect('/settings'); }
    run('UPDATE users SET username = ? WHERE id = ?', username, req.session.userId);
    auth.audit(req, 'user.username_change', { entity: 'user', entityId: req.session.userId, detail: `${res.locals.user.username} → ${username}` });
  }

  // 昵称是成员页、通知标题与审计列表里显示的身份：改了要留痕（原来只有改用户名写审计）
  const before = res.locals.user;
  const nextName = displayName.slice(0, 30);
  if (nextName !== before.display_name) {
    auth.audit(req, 'user.profile_change', { entity: 'user', entityId: req.session.userId, detail: `昵称「${before.display_name}」→「${nextName}」` });
  }
  // 个人资料的「邮箱」以前能填，但全站没有任何地方读它（不显示、不发信、不用于找回口令），
  // 留着只会让人以为填了有用 —— 输入框与写入都去掉了（users.email 列保留，老数据不动）
  run('UPDATE users SET display_name = ?, avatar_color = ? WHERE id = ?', nextName, color, req.session.userId);
  res.flash('success', '个人资料已更新');
  res.redirect('/settings');
});

/* ------------------------------ 自传头像 ------------------------------ */

const AVATAR_DIR = () => path.join(DATA_DIR, 'uploads', 'avatars');

/** 从 dataUrl 解析图片，嗅探真实格式（防止改扩展名伪装），非法返回 null */
function parseAvatarDataUrl(dataUrl) {
  const m = String(dataUrl || '').match(/^data:image\/([a-z+]+);base64,(.+)$/i);
  if (!m) return null;
  let buf;
  try { buf = Buffer.from(m[2], 'base64'); } catch (e) { return null; }
  if (!buf || buf.length < 16 || buf.length > 2 * 1024 * 1024) return null;
  // 魔数校验
  const hex = buf.subarray(0, 12).toString('hex');
  let ext = null;
  if (hex.startsWith('89504e47')) ext = 'png';
  else if (hex.startsWith('ffd8ff')) ext = 'jpg';
  else if (hex.startsWith('47494638')) ext = 'gif';
  else if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') ext = 'webp';
  if (!ext) return null;
  return { buf, ext };
}

/** 删除旧头像文件（扩展名可能变化） */
function removeAvatarFile(avatarPath) {
  if (!avatarPath) return;
  try { fs.unlinkSync(path.join(AVATAR_DIR(), avatarPath)); } catch (e) { /* 文件已不存在则忽略 */ }
}

router.post('/settings/avatar', auth.requireLogin, (req, res) => {
  const parsed = parseAvatarDataUrl(req.body.dataUrl);
  if (!parsed) { res.status(400).json({ ok: false, error: '请上传 2MB 以内的 PNG/JPG/GIF/WebP 图片' }); return; }
  fs.mkdirSync(AVATAR_DIR(), { recursive: true });
  const name = `user-${req.session.userId}.${parsed.ext}`;
  const oldAvatar = res.locals.user.avatar_path;
  const abs = path.join(AVATAR_DIR(), name);
  // 先写新文件、改库，成功之后再删旧文件：原来先删后写，UPDATE 抛错时旧头像已经没了而库里还指向它，
  // 用户头像变 404。改库失败时新文件也要摘掉，否则它成了没人引用的残留（清理任务不覆盖 avatars 目录）。
  // 同名（同一用户换同扩展名的图）时新文件已经覆盖了旧文件，两边都不能删。
  fs.writeFileSync(abs, parsed.buf);
  try {
    run('UPDATE users SET avatar_path = ?, avatar_ver = ? WHERE id = ?', name, Date.now(), req.session.userId);
  } catch (e) {
    if (oldAvatar !== name) { try { fs.unlinkSync(abs); } catch { /* 删不掉也不盖掉原始错误 */ } }
    throw e;
  }
  if (oldAvatar && oldAvatar !== name) removeAvatarFile(oldAvatar);
  auth.audit(req, 'user.avatar_change', { entity: 'user', entityId: req.session.userId });
  res.json({ ok: true });
});

router.post('/settings/avatar/clear', auth.requireLogin, (req, res) => {
  // 先改库再删文件：反过来时 UPDATE 抛错（磁盘满 / SQLITE_BUSY）会留下「文件没了、库里还指着它」的裂图。
  // 与上面的上传路径同一顺序（先写新文件、改库成功后再删旧文件）
  const oldAvatar = res.locals.user.avatar_path;
  run('UPDATE users SET avatar_path = NULL, avatar_ver = NULL WHERE id = ?', req.session.userId);
  removeAvatarFile(oldAvatar);
  auth.audit(req, 'user.avatar_clear', { entity: 'user', entityId: req.session.userId });
  res.json({ ok: true });
});

router.post('/settings/password', auth.requireLogin, (req, res) => {
  const oldPw = String(req.body.old_password || '');
  const pw = String(req.body.new_password || '');
  const pw2 = String(req.body.new_password2 || '');
  const user = get('SELECT * FROM users WHERE id = ?', req.session.userId);
  if (!auth.verifyPassword(oldPw, user.password_hash)) { res.flash('error', '当前密码不正确'); return res.redirect('/settings'); }
  if (pw.length < 8) { res.flash('error', '新密码至少 8 位'); return res.redirect('/settings'); }
  if (pw !== pw2) { res.flash('error', '两次输入的新密码不一致'); return res.redirect('/settings'); }
  const uid = Number(req.session.userId);
  const ledgerId = req.session.ledgerId ?? null;
  run('UPDATE users SET password_hash = ? WHERE id = ?', auth.hashPassword(pw), uid);
  // 所有会话都失效（含当前这个）：只删别的会话的话，被盗的 cookie 在改密后继续有效，
  // 「改密码」这个止损动作就白做了。当前会话换一个新的 sid 再继续用
  run('DELETE FROM sessions WHERE user_id = ?', uid);
  // 开放 API 令牌不随会话失效，而它等于写账权限：密码泄露后「改密码」是最自然的止损动作，令牌要一并作废
  // （与密码重置脚本、管理员重置保持一致）
  const revoked = auth.revokeUserTokens(uid);
  auth.audit(req, 'user.password_change', { entity: 'user', entityId: uid, detail: `同时吊销开放 API 令牌 ${revoked} 个` });
  const msg = revoked ? `密码已修改，该账号的 ${revoked} 个开放 API 令牌已全部作废（需要的话请重新签发）` : '密码已修改';
  req.session.regenerate((err) => {
    if (err) {
      console.error('[error] 改密码后会话重建失败:', err.message);
      return res.redirect('/login');
    }
    req.session.userId = uid;
    req.session.ledgerId = ledgerId;
    req.session.csrf = u.uid(40);
    res.flash('success', msg);
    req.session.save(() => res.redirect('/settings'));
  });
});

/**
 * 主题切换（同时写 session 与用户表）。
 * 用 POST 而不是 GET：写状态的动作必须走 CSRF 校验，否则别的站点一个
 * `<img src=".../theme/dark">` 就能把受害者的主题改掉。
 */
router.post('/theme/:mode', auth.requireLogin, (req, res) => {
  const mode = req.params.mode === 'dark' ? 'dark' : 'light';
  run('UPDATE users SET theme = ? WHERE id = ?', mode, req.session.userId);
  // 只回到站内页面（Referer 可被伪造，不能直接拿来跳转）。
  // 表单带的 back 是浏览器当前的路径 + hash：Referer 不带 fragment，浏览器发的 Referer 里没有 #ai，
  // 侧栏切个主题就把设置页的标签重置回第一个。
  const back = auth.safeNext(req.body.back) || auth.safeNext(req.get('referer'), req.get('host')) || '/';
  res.redirect(back);
});

router.post('/settings/ai', auth.requireLogin, auth.requireAdmin, u.asyncRoute(async (req, res) => {
  const keys = ['ai.enabled', 'ai.base_url', 'ai.api_key', 'ai.model', 'ai.vision', 'ai.timeout_ms', 'ai.auto_save'];
  const baseUrl = String(req.body['ai.base_url'] || '').trim();
  // 先校验再写库，避免存了一半
  if (baseUrl && !/^https?:\/\/\S+$/i.test(baseUrl)) {
    res.flash('error', '接口地址需以 http:// 或 https:// 开头');
    return res.redirect('/settings#ai');
  }
  // 出站地址闸门：挡云元数据 / 链路本地（含解析到这类地址的域名）；不挡私网 —— Ollama / one-api 就在局域网里
  if (baseUrl) {
    try { await u.assertSafeOutboundUrl(baseUrl); } catch (e) {
      res.flash('error', `接口地址不能用：${e.message}`);
      return res.redirect('/settings#ai');
    }
  }
  // 本地流式识别（自建服务）：地址必须是 ws:// 或 wss://，填错就不写库、保留原值。
  // 校验必须排在下面那批 setSetting 之前 —— 原来它排在后面：提交一个非法流式地址时，
  // 接口地址 / Key / 模型已经落库生效，管理员看到报错以为没保存，其实存了一半。
  const streamUrl = String(req.body['ai.asr_stream_url'] || '').trim().slice(0, 200);
  if (streamUrl && !/^wss?:\/\/\S+$/i.test(streamUrl)) {
    res.flash('error', '流式识别地址需以 ws:// 或 wss:// 开头');
    return res.redirect('/settings#ai');
  }
  // 同一个出站闸门，ws/wss 放行
  if (streamUrl) {
    try { await u.assertSafeOutboundUrl(streamUrl, { allowWs: true }); } catch (e) {
      res.flash('error', `流式识别地址不能用：${e.message}`);
      return res.redirect('/settings#ai');
    }
  }
  const before = ai.getAiConfig();
  const rawKey = String(req.body['ai.api_key'] == null ? '' : req.body['ai.api_key']).trim();
  // 这一串 setSetting 必须同生共死：原来 14 次各自提交，中途抛错（磁盘满 / SQLITE_BUSY）会存一半 ——
  // 例如 base_url 换了而 api_key 还是旧的，管理员看到的是报错页，重试时页面回填的又是旧值，漂移无从察觉
  // 先把 Key 定下来（非法 Key 要提前返回，不能包进事务：事务函数里的 return 只结束事务本身，
  // 外层会接着往下走并再发一次响应）
  let keyToSave;
  if (req.body.clear_api_key) {
    keyToSave = '';
  } else if (rawKey === '' || ai.isMaskedSecret(rawKey)) {
    // 留空，或提交的仍是页面上的「已保存」掩码 → 保持原 Key 不变
    keyToSave = before.apiKey;
  } else if (!ai.isHeaderSafe(rawKey)) {
    // 这条路径是整张卡片一起提交、一起丢：只说「已保留原 Key」会让人以为别的字段存上了
    res.flash('error', 'API Key 含有非法字符（复制时可能带入了全角符号）：本次修改没有保存，接口地址 / 模型 / 超时与各个开关都还是原来的值（原 Key 也保持不变），请重新填写后再保存');
    return res.redirect('/settings#ai');
  } else {
    keyToSave = rawKey;
  }
  const saveAll = () => {
  setSetting('ai.api_key', keyToSave);
  setSetting('ai.base_url', baseUrl);
  setSetting('ai.model', String(req.body['ai.model'] || '').trim());
  setSetting('ai.enabled', req.body['ai.enabled'] ? 'true' : 'false');
  setSetting('ai.vision', req.body['ai.vision'] ? 'true' : 'false');
  setSetting('ai.auto_save', req.body['ai.auto_save'] ? 'true' : 'false');
  // 上限 120 秒（原 600 秒）：模型调用对瞬态错误会重试一次，最坏耗时翻倍；
  // 600 秒 × 2 会让通知小结的 polish 把 running 锁占住 20 分钟。默认 90 秒，120 秒够识别 6 张账单截图。
  setSetting('ai.timeout_ms', String(Math.min(120000, Math.max(5000, Number(req.body['ai.timeout_ms']) || 90000))));
  // 语音转文字：同一个接口与 Key，只多一个模型名
  setSetting('ai.asr_enabled', req.body['ai.asr_enabled'] ? 'true' : 'false');
  setSetting('ai.asr_model', String(req.body['ai.asr_model'] || '').trim().slice(0, 60) || 'asr-1.0');
  // 流式识别地址已在函数开头校验过（格式 + 出站闸门），这里只写库
  setSetting('ai.asr_stream_enabled', req.body['ai.asr_stream_enabled'] ? 'true' : 'false');
  setSetting('ai.asr_stream_url', streamUrl);
  // 最终文本用哪个识别：只认 local / model，填了别的值就保留原值
  const finalSource = String(req.body['ai.asr_final_source'] || '').trim();
  if (finalSource === 'local' || finalSource === 'model') setSetting('ai.asr_final_source', finalSource);
  };
  tx(saveAll);
  auth.audit(req, 'settings.ai', { detail: keys.join(',') });
  res.flash('success', 'AI 配置已保存');
  res.redirect('/settings#ai');
}));

/**
 * 本位币能不能改：这几类存量金额都按本位币存（历史 amount_base_cents 是按当时的本位币折算的，
 * 改设置不会重算，报表与净资产会整体错一个汇率）。
 * POST /settings/site 的守卫与设置页下拉的置灰共用这一份 —— 原来页面只按「有没有流水」置灰，
 * 全新站点先建账户填了初始余额时，下拉可改、提交才被拒。
 * 用 EXISTS 而不是 COUNT：设置页每次打开都要跑，EXISTS 不必扫整表。
 */
function currencyBlockers() {
  const blockers = [];
  const has = (sql) => !!get(sql)?.x;
  if (has('SELECT EXISTS(SELECT 1 FROM transactions WHERE deleted_at IS NULL) AS x')) blockers.push('流水');
  if (has('SELECT EXISTS(SELECT 1 FROM accounts WHERE initial_cents <> 0 OR balance_cents <> 0) AS x')) blockers.push('账户余额');
  if (has('SELECT EXISTS(SELECT 1 FROM subscriptions) AS x')) blockers.push('订阅');
  if (has('SELECT EXISTS(SELECT 1 FROM budgets) AS x')) blockers.push('预算');
  if (has('SELECT EXISTS(SELECT 1 FROM goals) AS x')) blockers.push('储蓄目标');
  if (has('SELECT EXISTS(SELECT 1 FROM debts) AS x')) blockers.push('借贷台账');
  if (has('SELECT EXISTS(SELECT 1 FROM recurring_rules) AS x')) blockers.push('周期账单');
  return blockers;
}

router.post('/settings/site', auth.requireLogin, auth.requireAdmin, (req, res) => {
  // 清空站点名称原来会静默不写、照样提示「已保存」：要么写空串、要么明说不行 —— 顶栏与标题都靠它
  const siteName = String(req.body['site.name'] || '').trim().slice(0, 20);
  if (!siteName) { res.flash('error', '站点名称不能为空'); return res.redirect('/settings#site'); }
  setSetting('site.name', siteName);
  // 本位币改动要带出来的提醒：拼进最后的成功提示里 —— 不能为它提前 return，
  // 否则同一个表单里的自助注册开关、登录限流与审计会被静默跳过
  let note = '';
  const nextCur = String(req.body['site.currency'] || '').trim().toUpperCase();
  if (nextCur) {
    if (!/^[A-Z]{3,5}$/.test(nextCur)) {
      res.flash('error', '本位币只能是 3–5 位字母的币种代码');
      return res.redirect('/settings#site');
    }
    // 本位币一旦有存量金额就不能改：历史 amount_base_cents 是按当时的本位币折算的，
    // 改设置不会重算，报表与净资产会整体错一个汇率，而且没有任何提示。
    // 回收站里的不算在用（否则删光流水也改不了本位币），但改完要提醒那些记录是按旧本位币记的
    const curCur = String(getSetting('site.currency', 'CNY')).toUpperCase();
    if (nextCur !== curCur) {
      // 判据与设置页下拉的置灰共用 currencyBlockers()（除了流水还有账户余额 / 订阅 / 预算 / 储蓄目标 /
      // 借贷台账 / 周期账单：这些金额同样按本位币存）
      const blockers = currencyBlockers();
      if (blockers.length) {
        res.flash('error', `已有${blockers.join('、')}，不能再改本位币（当前 ${curCur}）：这些金额都是按当时的本位币记的，改了报表与净资产会整体错一个汇率`);
        return res.redirect('/settings#site');
      }
      const trashed = Number(get('SELECT COUNT(*) AS c FROM transactions WHERE deleted_at IS NOT NULL')?.c || 0);
      if (trashed > 0) note = `；回收站里还有 ${trashed} 笔是按 ${curCur} 折算的，恢复后金额需要核对`;
    }
    setSetting('site.currency', nextCur);
  }
  const allowRegister = !!req.body['site.allow_register'];
  const maxFail = Math.min(50, Math.max(3, Number(req.body['security.login_max_fail']) || 10));
  setSetting('site.allow_register', allowRegister ? 'true' : 'false');
  setSetting('security.login_max_fail', String(maxFail));
  // 自助注册与登录限流是安全相关的站点开关，改了要留痕
  auth.audit(req, 'settings.site', { detail: `自助注册${allowRegister ? '开' : '关'}，登录限流 ${maxFail} 次` });
  res.flash('success', '站点设置已保存' + note);
  res.redirect('/settings#site');
});

/**
 * 测试连接：只用页面上填的值试一次，不写库。
 * 「测试」不该顺手把半截配置存下来
 */
router.post('/api/ai/test', auth.requireLogin, auth.requireAdmin, aiLimit, u.asyncRoute(async (req, res) => {
  const saved = ai.getAiConfig();
  const override = {};
  const baseUrl = String(req.body.base_url || '').trim();
  const model = String(req.body.model || '').trim();
  const key = String(req.body.api_key == null ? '' : req.body.api_key).trim();
  // 这个接口不写库，地址是直接从请求体来的 —— 只在「保存设置」时把关等于没把：
  // 拿它就能探测任意内网地址并把响应回显出来。出站闸门在这里也必须过一遍。
  if (baseUrl) {
    try { await u.assertSafeOutboundUrl(baseUrl); } catch (e) {
      return res.status(400).json({ ok: false, code: 'invalid_request', retryable: false, error: `接口地址不能用：${e.message}` });
    }
    override.baseUrl = baseUrl.replace(/\/+$/, '');
  }
  if (model) override.model = model;
  if (key && !ai.isMaskedSecret(key)) {
    if (!ai.isHeaderSafe(key)) {
      return res.status(400).json({ ok: false, code: 'invalid_request', retryable: false, error: 'API Key 含有非法字符（复制时可能带入了全角符号或中文标点），请重新粘贴' });
    }
    override.apiKey = key;
  }
  const r = await ai.testConnection({ ...saved, ...override, timeoutMs: 30000 });
  // 失败不再用 200 + {ok:false}：按状态码判断的脚本 / 监控会把「模型不可达」当成成功
  if (r.ok) return res.json({ ok: true, message: '连接成功，模型响应正常', raw: r.raw });
  return res.status(502).json({ ok: false, code: 'upstream_unavailable', retryable: true, error: r.error });
}));

/**
 * 拉取可用模型列表（只查询、不写库）
 * 允许带上页面上还没保存的 base_url / api_key，方便「先填地址 → 拉列表 → 选模型 → 保存」
 */
router.post('/api/ai/models', auth.requireLogin, auth.requireAdmin, aiLimit, async (req, res) => {
  let baseUrl;
  try {
    baseUrl = String(req.body.base_url || '').trim();
    // 同 /api/ai/test：地址来自请求体、不写库，出站闸门在这里也要过一遍
    if (baseUrl) await u.assertSafeOutboundUrl(baseUrl);
  } catch (e) {
    return res.status(400).json({ ok: false, code: 'invalid_request', retryable: false, error: `接口地址不能用：${u.userMessage(e, '接口地址不能用')}` });
  }
  try {
    const out = await ai.listModels({
      baseUrl,
      apiKey: String(req.body.api_key == null ? '' : req.body.api_key).trim(),
    });
    res.json({ ok: true, ...out });
  } catch (e) {
    // 同 /api/ai/test：失败不再用 200 + {ok:false}
    res.status(502).json({ ok: false, code: 'upstream_unavailable', retryable: true, error: u.userMessage(e, '拉取模型列表失败，请检查接口地址与 Key') });
  }
});

/* ---------------------------------- 账本 ---------------------------------- */

router.get('/ledgers', auth.requireLogin, (req, res) => {
  const rows = all(
    `SELECT l.*, m.role,
      (SELECT COUNT(*) FROM transactions t WHERE t.ledger_id = l.id AND t.deleted_at IS NULL) AS txn_count,
      (SELECT COUNT(*) FROM ledger_members x WHERE x.ledger_id = l.id) AS member_count,
      (SELECT COUNT(*) FROM accounts a WHERE a.ledger_id = l.id) AS account_count
     FROM ledgers l JOIN ledger_members m ON m.ledger_id = l.id AND m.user_id = ?
     ORDER BY l.is_archived, l.sort_order, l.id`,
    req.session.userId
  );
  res.render('ledgers', { title: '账本管理', activeNav: 'ledgers', rows });
});

router.post('/ledgers', auth.requireLogin, (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) { res.flash('error', '请填写账本名称'); return res.redirect('/ledgers'); }
  // 账本级的币种已从界面删掉（它改了没有任何效果：金额一律走站点本位币，业务代码没有一处读它）。
  // 兜底改用站点本位币 —— 这样自动创建的默认账户币种与实际记账口径一致（原来写死 CNY，
  // 站点本位币是 USD 时新账本的默认账户会挂着 CNY 标签）。
  let currency;
  try { currency = parseCurrency(req.body.currency, getSetting('site.currency', 'CNY')); }
  catch (e) { failFlash(req, res, '创建账本', e); return res.redirect('/ledgers'); }
  // 建账本 + 加成员 + 建默认账户同生共死：原来三步各自提交，中途失败（SQLITE_BUSY / 磁盘满 / 外键）
  // 会留下「账本行存在但没有任何成员」的孤儿 —— 谁都看不到、也删不掉（列表按成员查），只能进库手工清。
  // createDefaultAccounts 自带 tx，嵌套时是 SAVEPOINT。
  const ledgerId = tx(() => {
    const info = run(
      'INSERT INTO ledgers (name, kind, currency, icon, color, owner_id, note, created_at) VALUES (?,?,?,?,?,?,?,?)',
      name.slice(0, 30),
      ['personal', 'family', 'business', 'travel', 'project'].includes(req.body.kind) ? req.body.kind : 'personal',
      currency, u.safeIcon(req.body.icon, '📒'), u.safeColor(req.body.color, u.colorFor(name)), req.session.userId,
      req.body.note ? String(req.body.note).slice(0, 200) : null, nowStr()
    );
    addLedgerMember(info.lastInsertRowid, req.session.userId, 'owner');
    if (req.body.with_default_accounts !== '0') createDefaultAccounts(info.lastInsertRowid, currency);
    return Number(info.lastInsertRowid);
  });
  req.session.ledgerId = ledgerId;
  auth.audit(req, 'ledger.create', { entity: 'ledger', entityId: ledgerId, detail: name });
  res.flash('success', `账本「${name}」已创建`);
  res.redirect('/ledgers');
});

/** 账本信息与归档：权限按 URL 里的账本 id 校验，而不是「当前账本」 */
router.post('/ledgers/:id', auth.requireLogin, auth.requireTargetLedgerManage, (req, res) => {
  const id = Number(req.params.id);
  const l = get('SELECT * FROM ledgers WHERE id = ?', id);
  if (!l) { res.flash('error', '账本不存在'); return res.redirect('/ledgers'); }
  // 与创建同一口径：去首尾空白 + 判空。清空名称原来会静默回落到原名却提示「已更新」；
  // 填纯空格会存成空名，而删除账本要求逐字输入名称 —— 那个账本从此在界面上删不掉
  const newName = String(req.body.name ?? '').trim().slice(0, 30);
  if (!newName) { res.flash('error', '账本名称不能为空'); return res.redirect('/ledgers'); }
  let newCurrency;
  try { newCurrency = parseCurrency(req.body.currency, l.currency); }
  catch (e) { failFlash(req, res, '更新账本', e); return res.redirect('/ledgers'); }
  // kind 走白名单（创建路径有、编辑路径原来没有）；icon / color 走 safeIcon / safeColor ——
  // 原来 icon 没有长度上限（全局 body 4MB，一个图标能存几 MB），而 layout 每次请求都把所有账本的
  // icon 渲染进 <select>，页面体积会被一个字段拖垮（转义过所以不是 XSS）
  const newKind = ['personal', 'family', 'business', 'travel', 'project'].includes(req.body.kind) ? req.body.kind : l.kind;
  run('UPDATE ledgers SET name=?, kind=?, currency=?, icon=?, color=?, note=?, sort_order=? WHERE id=?',
    newName, newKind,
    newCurrency,
    u.safeIcon(req.body.icon, l.icon), u.safeColor(req.body.color, l.color),
    req.body.note ? String(req.body.note).slice(0, 200) : null,
    Number(req.body.sort_order) || l.sort_order, id);
  // 账本信息改动要留痕（原来只有创建与删除有审计）：名称与币种会影响对账，单独点名
  const changes = [];
  if (newName !== l.name) changes.push(`名称「${l.name}」→「${newName}」`);
  if (newCurrency !== l.currency) changes.push(`币种 ${l.currency} → ${newCurrency}`);
  auth.audit(req, 'ledger.update', { ledgerId: id, entity: 'ledger', entityId: id, detail: changes.join('；') || '信息更新' });
  res.flash('success', '账本信息已更新');
  res.redirect('/ledgers');
});

router.post('/ledgers/:id/archive', auth.requireLogin, auth.requireTargetLedgerManage, (req, res) => {
  const id = Number(req.params.id);
  const l = get('SELECT * FROM ledgers WHERE id = ?', id);
  if (!l) return res.redirect('/ledgers');
  // 按表单表达的意图执行（幂等）：两个管理员各点一次「归档」原来会把账本**恢复**回去，
  // 而归档会冻结该账本的订阅与周期账单 —— 结果与意图相反
  // 同账户停用：显式 to 才幂等，没传保持旧的翻转语义
  const want = req.body.to === undefined ? (l.is_archived ? 0 : 1) : (String(req.body.to) === '0' ? 0 : 1);
  run('UPDATE ledgers SET is_archived = ? WHERE id = ?', want, id);
  auth.audit(req, 'ledger.archive', { ledgerId: id, entity: 'ledger', entityId: id, detail: want ? '归档' : '恢复' });
  res.flash('success', want ? '账本已归档' : '账本已恢复');
  res.redirect('/ledgers');
});

/**
 * 彻底删除一个账本及其全部从属数据，并清理磁盘上的账单截图。
 * 删除账本与删除用户两条路径共用：早先删用户只 `DELETE FROM ledgers`，
 * 留下孤儿流水与孤儿订阅——订阅还会被定时任务继续自动扣费。
 * @returns {{files:number}} 实际删除的截图文件数
 */
function deleteLedgerCascade(id) {
  // 磁盘上的账单截图：事务提交后再删文件（事务里只删数据库记录）
  const shots = all('SELECT id, rel_path FROM attachments WHERE ledger_id = ?', id);
  tx(() => {
    // 标签关联交给外键 CASCADE（transaction_tags.transaction_id 是 ON DELETE CASCADE）；
    // 这里再按账本批量清一次，兜住「存量库外键迁移失败」的情况 —— 原来逐笔删，十万级流水就是十万次 DELETE
    run('DELETE FROM transaction_tags WHERE transaction_id IN (SELECT id FROM transactions WHERE ledger_id = ?)', id);
    run('DELETE FROM splits WHERE ledger_id = ?', id);
    run('DELETE FROM transactions WHERE ledger_id = ?', id);
    run('DELETE FROM attachments WHERE ledger_id = ?', id);
    // 订阅不删的话，删除账本后仍会被定时任务自动扣费；而且订阅 / 预算 / 储蓄目标 / 借贷台账都引用账户
    // （预算与订阅还引用分类），这些引用是 RESTRICT 外键：必须先删它们，账户与分类才删得掉
    // （口径与页面守卫一致：有引用就不能硬删）
    run('DELETE FROM subscriptions WHERE ledger_id = ?', id);
    run('DELETE FROM budgets WHERE ledger_id = ?', id);
    run('DELETE FROM goals WHERE ledger_id = ?', id);
    run('DELETE FROM debts WHERE ledger_id = ?', id);
    run('DELETE FROM recurring_rules WHERE ledger_id = ?', id);
    run('DELETE FROM accounts WHERE ledger_id = ?', id);
    run('DELETE FROM tags WHERE ledger_id = ?', id);
    run('DELETE FROM categories WHERE ledger_id = ?', id);
    // 令牌、通知同理：不删的话删除账本后它们还指着已不存在的账本
    run('DELETE FROM api_tokens WHERE ledger_id = ?', id);
    // 未绑定账本的老令牌（ledger_id IS NULL）会落到「用户名下唯一可写账本」上：账本删掉后它可能静默改写另一个账本。
    // 当前签发路径一定绑账本，只影响老数据 —— 删账本时把该账本成员的这类令牌一并吊销（要在删成员行之前跑）。
    run(
      `UPDATE api_tokens SET revoked_at = ? WHERE ledger_id IS NULL AND revoked_at IS NULL
         AND user_id IN (SELECT user_id FROM ledger_members WHERE ledger_id = ?)`,
      nowStr(), id
    );
    run('DELETE FROM notifications WHERE ledger_id = ?', id);
    run('DELETE FROM ledger_members WHERE ledger_id = ?', id);
    run('DELETE FROM ledger_invites WHERE ledger_id = ?', id);
    run('DELETE FROM import_jobs WHERE ledger_id = ?', id);
    // 漏掉的两张账本域表：AI 草稿、账单小结发送记录。留着全是 ledger_id 指向已删账本的孤儿行
    // （小结记录还会在设置页的「最近发送记录」里一直显示一个已经不存在的账本）。
    // 审计日志**不删**：外键是 SET NULL，删账本只把它的 ledger_id 置空，历史痕迹留着
    // （删账本这个动作本身的审计写在事务之后，ledger_id 传空，不受影响）
    run('DELETE FROM ai_drafts WHERE ledger_id = ?', id);
    run('DELETE FROM digest_runs WHERE ledger_id = ?', id);
    // AI 防重指纹也是账本域的表（这张表没有外键）：不删的话删完账本会留下指向已删账本的孤儿行，
    // 要等 7 天后被调度器按 created_at 清掉
    run('DELETE FROM ai_confirms WHERE ledger_id = ?', id);
    run('DELETE FROM ledgers WHERE id = ?', id);
  });
  const root = path.resolve(attachments.uploadsRoot());
  let removedFiles = 0;
  for (const s of shots) {
    const abs = path.resolve(root, String(s.rel_path));
    if (!abs.startsWith(root + path.sep)) continue;
    try { fs.unlinkSync(abs); removedFiles++; } catch { /* 文件可能已不存在 */ }
  }
  return { files: removedFiles };
}

router.post('/ledgers/:id/delete', auth.requireLogin, (req, res) => {
  const id = Number(req.params.id);
  const l = get('SELECT * FROM ledgers WHERE id = ? AND owner_id = ?', id, req.session.userId);
  if (!l) { res.flash('error', '只有账本拥有者可以删除账本'); return res.redirect('/ledgers'); }
  if (String(req.body.confirm || '').trim() !== String(l.name || '').trim()) {
    res.flash('error', '请准确输入账本名称以确认删除');
    return res.redirect('/ledgers');
  }
  const { files: removedFiles } = deleteLedgerCascade(id);
  // 先清掉会话里的当前账本再写审计：audit() 没显式传 ledgerId 时会拿 req.session.ledgerId 当 ledger_id，
  // 而账本已经删了 —— audit_logs.ledger_id 的外键会把这行挡掉（audit 内部吞异常，审计就悄悄少一条）
  if (Number(req.session.ledgerId) === id) req.session.ledgerId = null;
  auth.audit(req, 'ledger.delete', { entity: 'ledger', entityId: id, detail: l.name });
  res.flash('success', `账本「${l.name}」及其全部数据已删除` + (removedFiles ? `（含 ${removedFiles} 张账单截图）` : ''));
  res.redirect('/ledgers');
});

/* ---------------------------------- 成员 ---------------------------------- */

router.get('/members', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  const members = fd.members(ledgerId);
  // 邀请码等于账本的门禁钥匙：只有管理员及以上能看到邀请记录
  const canSeeInvites = auth.canManage(ledger.role);
  const invites = canSeeInvites
    ? all('SELECT i.*, u.display_name AS creator FROM ledger_invites i LEFT JOIN users u ON u.id = i.created_by WHERE i.ledger_id = ? ORDER BY i.id DESC LIMIT 20', ledgerId)
    : [];
  // 超过 20 条时列表只是最近 20 条：更早的邀请在这里看不到、也作废不了，页面要说出来
  const invitesTotal = canSeeInvites
    ? Number(get('SELECT COUNT(*) AS c FROM ledger_invites WHERE ledger_id = ?', ledgerId)?.c || 0)
    : 0;
  const stats = txn.memberBreakdown(ledgerId, `${todayStr().slice(0, 7)}-01`, `${todayStr().slice(0, 7)}-31`);
  const statMap = new Map(stats.map((s) => [Number(s.id), s]));
  res.render('members', {
    title: '成员权限', activeNav: 'members',
    members: members.map((m) => ({ ...m, stat: statMap.get(Number(m.user_id)) || { cnt: 0, expense: 0, income: 0 } })),
    invites, invitesTotal,
  });
});

router.post('/members/invite', auth.requireLogin, auth.requireLedgerManage, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const role = ['viewer', 'member', 'admin'].includes(req.body.role) ? req.body.role : 'member';
  const days = Math.min(Math.max(Number(req.body.days) || 7, 1), 90);
  const code = u.uid(20);
  const expires = u.addDays(todayStr(), days);
  run(
    'INSERT INTO ledger_invites (ledger_id, code, role, created_by, expires_at, created_at) VALUES (?,?,?,?,?,?)',
    ledgerId, code, role, req.session.userId, expires, nowStr()
  );
  auth.audit(req, 'member.invite', { ledgerId, entity: 'invite', detail: `${auth.ROLE_LABEL[role] || role}，有效期至 ${expires}` });
  res.flash('success', `邀请链接已生成（${days} 天内有效）：${req.protocol}://${req.get('host')}/join/${code}`);
  res.redirect('/members');
});

/**
 * 作废邀请链接：原来生成之后就没法撤销 —— 链接被转发给外人就是一张该账本的入场券（role 还能是 admin），
 * 而且单次使用，被外人用掉之后真正的家人再也用不了。这里把有效期改成昨天（checkInvite 只看 expires_at，不需要新列）。
 */
router.post('/members/invites/:id/revoke', auth.requireLogin, auth.requireLedgerManage, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const inv = get('SELECT id, used_by FROM ledger_invites WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!inv) { res.flash('error', '邀请不存在'); return res.redirect('/members'); }
  // 已使用的邀请也允许作废：它虽然不能再被第二个人用，但被移出的成员原本能拿它重新入组（已修），
  // 管理员需要一条明确的止损手段
  run('UPDATE ledger_invites SET expires_at = ? WHERE id = ? AND ledger_id = ?', u.addDays(todayStr(), -1), id, ledgerId);
  auth.audit(req, 'member.invite_revoke', { ledgerId, entity: 'invite', entityId: id });
  res.flash('success', '邀请链接已作废');
  res.redirect('/members');
});

router.post('/members/:id', auth.requireLogin, auth.requireLedgerManage, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const m = get('SELECT * FROM ledger_members WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!m) { res.flash('error', '成员不存在'); return res.redirect('/members'); }
  if (m.role === 'owner') { res.flash('error', '拥有者角色不可修改'); return res.redirect('/members'); }
  const role = ['viewer', 'member', 'admin'].includes(req.body.role) ? req.body.role : m.role;
  run('UPDATE ledger_members SET role = ?, nickname = ? WHERE id = ?', role, req.body.nickname ? String(req.body.nickname).slice(0, 20) : null, id);
  // 降为只读后，签发过的开放 API 令牌也要一并吊销
  const revoked = !auth.canWrite(role);
  if (revoked) auth.revokeUserTokens(m.user_id, { ledgerId });
  // 权限变更要留痕（移除成员有审计、改角色原来没有）：降权会顺带吊销令牌，更要说清
  // 权限变更最需要追责：原来只留一个裸 user_id 和英文角色 key（viewer / member / admin），
  // 审计页上既看不出是谁、也和界面上的「只读 / 成员 / 管理员」对不上
  const target = get('SELECT display_name, username FROM users WHERE id = ?', m.user_id);
  const who = (target && (target.display_name || target.username)) || `#${m.user_id}`;
  auth.audit(req, 'member.update', {
    ledgerId, entity: 'user', entityId: m.user_id,
    detail: `「${who}」${auth.ROLE_LABEL[m.role] || m.role} → ${auth.ROLE_LABEL[role] || role}${revoked ? '（已吊销其开放 API 令牌）' : ''}`,
  });
  res.flash('success', '成员权限已更新');
  res.redirect('/members');
});

router.post('/members/:id/remove', auth.requireLogin, auth.requireLedgerManage, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const id = Number(req.params.id);
  const m = get('SELECT * FROM ledger_members WHERE id = ? AND ledger_id = ?', id, ledgerId);
  if (!m) { res.flash('error', '成员不存在或已被移出'); return res.redirect('/members'); }
  if (m.role === 'owner') { res.flash('error', '不能移除账本拥有者'); return res.redirect('/members'); }
  run('DELETE FROM ledger_members WHERE id = ?', id);
  // 他手里那条「已使用」的邀请也不能再用来重新入组：直接作废
  run('UPDATE ledger_invites SET expires_at = ? WHERE ledger_id = ? AND used_by = ?', u.addDays(todayStr(), -1), ledgerId, m.user_id);
  // 移出后他不该再看到这个账本的历史通知：正文带金额 / 账户名 / 预算名，属于隐私残留
  // （通知中心按 user_id 查，不校验当前是否还是该账本成员）
  run('DELETE FROM notifications WHERE user_id = ? AND ledger_id = ?', m.user_id, ledgerId);
  auth.revokeUserTokens(m.user_id, { ledgerId });
  const gone = get('SELECT display_name, username FROM users WHERE id = ?', m.user_id);
  const goneName = (gone && (gone.display_name || gone.username)) || `#${m.user_id}`;
  auth.audit(req, 'member.remove', { ledgerId, entity: 'user', entityId: m.user_id, detail: `把「${goneName}」移出账本` });
  res.flash('success', '成员已移出账本');
  res.redirect('/members');
});

/* ------------------------------- 导入 / 导出 ------------------------------ */

router.get('/import', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const jobs = all('SELECT * FROM import_jobs WHERE ledger_id = ? ORDER BY id DESC LIMIT 20', ledgerId);
  // 超过 20 条时列表只是最近 20 条：更早的在这里看不到，页面要说出来
  const jobsTotal = Number(get('SELECT COUNT(*) AS c FROM import_jobs WHERE ledger_id = ?', ledgerId)?.c || 0);
  const accounts = fd.accounts(ledgerId);
  res.render('import', { title: '账单导入', activeNav: 'import', jobs, jobsTotal, accounts, preview: null, token: null });
});

/**
 * 某次导入的全部失败明细。导入历史页每条任务只渲染前 20 条（20 条任务 × 200 条明细 = 4000 个 <li>
 * 会把页面撑到约 600KB），完整清单在这里看。
 */
router.get('/import/:id/failures', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  const job = get('SELECT * FROM import_jobs WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId);
  if (!job) { res.flash('error', '导入记录不存在'); return res.redirect('/import'); }
  let rows;
  try { rows = JSON.parse(job.failed_detail || '[]') || []; } catch { rows = []; }
  res.render('import-failures', {
    title: '导入失败明细', activeNav: 'import', job, rows,
    // 落库只留前 200 条：超出部分不在库里，说清楚免得用户以为漏了
    truncated: Number(job.failed) > rows.length,
  });
});

// 账单文件按 dataURL 传：文件上限 20MB（import-flow.js 的 MAX_FILE_BYTES），base64 后约 27MB。
// server.js 已把这条路径排除在全局解析器之外（匿名请求不该把几十 MB 读进内存才被拒），
// 所以这里自己挂一个解析器，且必须排在鉴权之后（与 routes/ai.js 的 bigJson 同一约定）
const importJson = express.json({ limit: '32mb' });

/**
 * 重活（预览 / 提交）串行执行，拿到结果再回给客户端。
 * 排队与「两次之间让出两轮事件循环」的逻辑在 import-flow.js 的 runExclusive 里，开放 API / MCP 走同一把队列。
 * @param {object} res
 * @param {() => ({status?:number, body:object}|void)} work 同步执行，返回要回给客户端的 JSON
 */
function runHeavy(res, work) {
  importFlow.runExclusive(work).then((out) => {
    try {
      // 排队的这几秒里客户端可能已经断开：没有可回的东西，直接收工。
      // 只看 res：请求体读完时 req.destroyed 已经是 true（Node 读完自动销毁 incoming 流），拿它当判据会把所有请求都静默丢掉
      if (res.writableEnded || res.destroyed) return;
      if (!out.ok) {
        // 数据库故障是瞬态的（外部进程持锁 / 磁盘满 / IO 抖动），不是「参数错了」：原来一律 400 + 原文案
        // （database is locked 直接回给用户），调用方按 400 就不会重试。开放 API 侧同一份 import-flow
        // 已经映射成 503 + db_unavailable（见 openapi.js 的 classifyApiError），网页侧对齐；
        // 编程错误（TypeError 之类）同理不能伪装成客户端错误。
        const e = out.error;
        const isDb = /SQLITE_/.test(String((e && e.message) || '')) || /ERR_SQLITE/.test(String((e && e.code) || ''));
        const internal = !isDb && (e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError || e instanceof SyntaxError);
        const status = isDb ? 503 : (internal ? 500 : 400);
        // 失败要留痕：原来零日志，磁盘写满时用户只看到「操作失败」
        console.error('[import] 失败：', isDb ? 'db' : (internal ? 'internal' : 'other'), e);
        return res.status(status).json({
          ok: false,
          code: isDb ? 'db_unavailable' : (internal ? 'internal_error' : 'invalid_request'),
          retryable: status >= 500,
          error: isDb ? u.userMessage(e, '导入失败，请稍后重试') : (internal ? '导入失败，请稍后重试' : String((e && e.message) || '导入失败')),
        });
      }
      if (out.value) res.status(out.value.status || 200).json(out.value.body);
    } catch { /* 回包时客户端已断开；这里绝不能再抛，否则未捕获的 Promise 拒绝会把整个进程带走 */ }
  });
}

// 预览要把整个 27MB 请求体读进内存并解析（commit 只拿 token，是轻的），必须占大请求名额：
// 没有闸门时几个并发上传就能把 1g 的容器撑到 OOM，而 commit 侧完全没有这层保护
router.post('/api/import/preview', auth.requireLogin, auth.requireLedgerWrite, bigInflight, importJson, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  runHeavy(res, () => {
    const { dataUrl, fileName } = req.body || {};
    return { body: { ok: true, ...importFlow.previewImport({ ledgerId, userId: req.session.userId, dataUrl, fileName }) } };
  });
});

router.post('/api/import/commit', auth.requireLogin, auth.requireLedgerWrite, (req, res) => {
  const ledgerId = Number(res.locals.ledger.id);
  runHeavy(res, () => {
    // 默认账户不能是已停用的：兜底行会被写进停用账户，而账户总览与净资产都不含停用账户 —— 钱从统计里凭空消失。
    // （开放 API 侧已经有同样的校验，见 openapi.js 的 assertActiveAccount；网页侧原来漏了）
    const defId = req.body.default_account_id ? Number(req.body.default_account_id) : null;
    // 编号必须是整数、且真的属于这个账本：传 1.5 或别的账本的 id 时，原来 pickAccount 返回 null，
    // 兜底静默失效、所有「没写付款账户」的行全按失败处理，用户看不出是参数问题（开放 API 侧早就拒非整数）
    if (defId !== null && !Number.isInteger(defId)) {
      return { status: 400, body: { ok: false, error: '默认账户的编号不是整数，请重新选择默认账户' } };
    }
    if (defId) {
      const acc = get('SELECT is_archived FROM accounts WHERE id = ? AND ledger_id = ?', defId, ledgerId);
      if (!acc) {
        return { status: 400, body: { ok: false, error: '默认账户不存在或不属于当前账本，请重新选择' } };
      }
      if (Number(acc.is_archived)) {
        return { status: 400, body: { ok: false, error: '默认账户已停用：请先在「账户管理」里恢复它，或换一个账户' } };
      }
    }
    const r = importFlow.commitImport({
      ledgerId, userId: req.session.userId,
      token: req.body.token,
      // 「不计收支」行默认导入：账单里的每一行都要入库，只有显式传 false 才不导
      includeNeutral: req.body.include_neutral === undefined || req.body.include_neutral === null
        ? true
        : (req.body.include_neutral === true || req.body.include_neutral === 'true'),
      autoCreateAccount: req.body.auto_create_account !== false,
      defaultAccountId: defId,
    });
    auth.audit(req, 'import.commit', { ledgerId, detail: `${r.fileName} 导入 ${r.imported} 笔` });
    return { body: { ok: true, ...r, redirect: '/import' } };
  });
});

router.get('/export', auth.requireLogin, (req, res) => {
  const ledger = res.locals.ledger;
  if (!ledger) return res.redirect('/');
  const ledgerId = Number(ledger.id);
  const form = fd.txFormData(ledgerId);
  // 账单明细页的「导出」会带着当前筛选过来（?from=&to=&type=&account_id=）：把它们预填进下面的 CSV 表单。
  // 原来不带参数，用户在明细页筛出「11 月 + 只看支出」点导出，落到这里却是默认的「本年至今 / 全部类型」，
  // 以为导的是刚才那批。参数非法就当没传 —— 预填只是便利，真正导出时 /export/csv 还会按同一套判据再校验一遍。
  const firstOf = (v) => (Array.isArray(v) ? v[0] : v);
  const q = (k) => String(firstOf(req.query[k]) ?? '').trim();
  const prefill = {
    from: txn.isValidDate(q('from')) ? q('from') : '',
    to: txn.isValidDate(q('to')) ? q('to') : '',
    type: Object.hasOwn(TXN_TYPE_MAP, q('type')) ? q('type') : '',
    kind: (q('kind') === 'expense' || q('kind') === 'income') ? q('kind') : '',
    accountId: /^\d+$/.test(q('account_id')) ? Number(q('account_id')) : null,
  };
  const hasPrefill = !!(prefill.from || prefill.to || prefill.type || prefill.kind || prefill.accountId);
  // 当前库大小与界面还原上限：超出只能停容器手工换库，页面要说清楚，而不是等上传时只回一句「请求体过大」
  let dbSizeBytes = 0;
  try { dbSizeBytes = fs.statSync(DB_FILE).size; } catch { /* 读不到就不显示 */ }
  res.render('export', {
    title: '导出备份', activeNav: 'export', form, isAdmin: !!res.locals.user.is_admin,
    prefill, hasPrefill,
    dbSizeBytes,
    restoreMaxDbBytes: restoreMaxDbBytes(),
    lastBackup: {
      at: String(getSetting('backup.last_at', '') || ''),
      bytes: Number(getSetting('backup.last_bytes', '0')) || 0,
      sha256: String(getSetting('backup.last_sha256', '') || ''),
    },
  });
});

/** 导出分批大小：每批查这么多行、拼成一块写出，十万级流水也不会把整表读进内存 */
const EXPORT_BATCH = 500;

/**
 * 写一块并处理背压：缓冲区满了就等排空（或客户端断开）；每块都让出一次事件循环
 * （setImmediate 是宏任务），大账本导出期间别的请求仍能被处理，也不会一口气把整份导出堆进缓冲区。
 * @returns {Promise<boolean>} 还能继续写（客户端已断开则返回 false）
 */
function writeChunk(res, chunk) {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  const waiting = res.write(chunk) ? null : new Promise((resolve) => {
    let timer = null;
    const done = () => {
      if (timer) clearTimeout(timer);
      res.off('drain', done);
      res.off('close', done);
      res.off('error', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
    // 客户端停读但**不关连接**（不发 FIN）时 drain / close 都不触发，这个 Promise 就永久挂住：
    // 请求处理器和这条连接一起泄漏，反代超时前不会自愈。error 兜底之外再加一个上限 ——
    // 既不发 FIN 也不报错的连接（移动网络断流、浏览器挂起）两分钟后就当它死了。
    res.once('error', done);
    timer = setTimeout(done, 120000);
    timer.unref?.();
  });
  return new Promise((resolve) => {
    setImmediate(() => {
      if (!waiting) return resolve(!res.destroyed && !res.writableEnded);
      waiting.then(() => resolve(!res.destroyed && !res.writableEnded));
    });
  });
}

/**
 * 导出 CSV。导出是一次性全量读，按账本写权限收紧（只读成员看得见账，但不能整本拷走）。
 * 逐批写出：既不设行数上限（分页循环会悄悄截断），也不会把全量结果堆在内存里。
 */
router.get('/export/csv', auth.requireLogin, auth.requireLedgerWrite, async (req, res, next) => {
  const ledger = res.locals.ledger;
  const ledgerId = Number(ledger.id);
  // 筛选参数要校验：原来 Number() 直解，account_id=abc 变成 NaN → buildWhere 的 if (f.accountId) 为假、
  // 筛选被静默丢掉、导出成整本账；重复参数（?type=a&type=b）Express 给数组，node:sqlite 直接抛 500。
  const firstOf = (v) => (Array.isArray(v) ? v[0] : v);
  const idOf = (v, label) => {
    const s = String(firstOf(v) ?? '').trim();
    if (!s) return null;
    const n = Number(s);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${label} 必须是正整数（收到「${s}」）`);
    return n;
  };
  const dateOf = (v, label) => {
    const s = String(firstOf(v) ?? '').trim();
    if (!s) return '';
    if (!txn.isValidDate(s)) throw new Error(`${label} 必须是真实存在的日期（YYYY-MM-DD），收到「${s}」`);
    return s;
  };
  const typeOf = (v) => {
    const s = String(firstOf(v) ?? '').trim();
    if (!s) return '';
    if (!Object.hasOwn(TXN_TYPE_MAP, s)) throw new Error(`type 不是已知的流水类型（收到「${s}」）`);
    return s;
  };
  // 收支方向（明细页的「只看支出 / 只看收入」）：buildWhere 早就支持 f.kind，导出页原来没有这个入口
  const kindOf = (v) => {
    const s = String(firstOf(v) ?? '').trim();
    if (!s) return '';
    if (s !== 'expense' && s !== 'income') throw new Error(`kind 只能是 expense 或 income（收到「${s}」）`);
    return s;
  };
  let f;
  try {
    f = {
      from: dateOf(req.query.from, '起始日期'),
      to: dateOf(req.query.to, '结束日期'),
      type: typeOf(req.query.type),
      kind: kindOf(req.query.kind),
      accountId: idOf(req.query.account_id, 'account_id'),
      // 导出也认「未分类」（字面量 none，与明细 / 搜索同一口径）：原来传 none 会被 idOf 判成非法直接 400
      categoryId: u.isNoneParam(req.query.category_id) ? null : idOf(req.query.category_id, 'category_id'),
      categoryNone: u.isNoneParam(req.query.category_id),
      sort: 'date_asc',
    };
  } catch (e) {
    return res.status(400).type('text/plain; charset=utf-8').send(`导出参数不对：${e.message}`);
  }
  const { sql, params } = txn.buildWhere(ledgerId, f);
  const name = `账单_${ledger.name}_${f.from || '全部'}_${f.to || '全部'}_不含回收站.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Cache-Control', 'private, no-store');
  // RFC 6266：只有 filename* 会被浏览器解码，filename 按字面用 —— 中文名塞进 filename= 会被存成一串 %E8%B4%A6…
  res.setHeader('Content-Disposition', `attachment; filename="homeledger-export.csv"; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.setHeader('X-Export-Scope', 'active-only');
  let count = 0;
  let cursor = null; // 上一页最后一行（日期 + id）：按 (日期, id) 往后翻，导出期间新增的流水不会让分页错位
  try {
    // BOM + 表头先行；每行以 \r\n 结尾，与原来整份拼接的结果逐字节一致
    const header = '\uFEFF' + importer.EXPORT_HEADER.map(importer.csvEscape).join(',') + '\r\n';
    if (!(await writeChunk(res, header))) return;
    for (;;) {
      const rows = cursor
        ? all(
          // 行值比较能被 SQLite 转成索引范围（扫描从游标处起步）；原来的
          // (txn_date > ? OR (txn_date = ? AND id > ?)) 每一批都要从账本日期区间开头扫起、逐行过滤游标，
          // 40 万行全量导出实测 21–32 秒（平方复杂度），改成行值后回到线性
          `${txn.TXN_SELECT} WHERE ${sql} AND (t.txn_date, t.id) > (?, ?) ORDER BY t.txn_date ASC, t.id ASC LIMIT ${EXPORT_BATCH}`,
          ...params, cursor.date, cursor.id
        )
        : all(`${txn.TXN_SELECT} WHERE ${sql} ORDER BY t.txn_date ASC, t.id ASC LIMIT ${EXPORT_BATCH}`, ...params);
      if (!rows.length) break;
      const lines = importer.exportRows(ledgerId, rows.map(txn.decorate))
        .map((cells) => cells.map(importer.csvEscape).join(','));
      count += rows.length;
      const last = rows[rows.length - 1];
      cursor = { date: last.txn_date, id: Number(last.id) };
      const alive = await writeChunk(res, lines.join('\r\n') + '\r\n');
      if (!alive || rows.length < EXPORT_BATCH) break;
    }
    if (!res.destroyed && !res.writableEnded) res.end();
  } catch (e) {
    if (!res.headersSent) return next(e);
    res.destroy(e);
  } finally {
    auth.audit(req, 'export.csv', { ledgerId, detail: `${count} 行` });
  }
});

/**
 * 导出完整数据（JSON）。与 CSV 同一口径：不含回收站（已软删）流水及其分摊，
 * 文件名、响应头与 dump 里的 scope 字段都写明，免得两个导出对不上时说不清差在哪。
 * 每张表按 id 游标分批取、逐批写出，输出仍是合法 JSON。
 */
router.get('/export/json', auth.requireLogin, auth.requireLedgerWrite, async (req, res, next) => {
  const ledger = res.locals.ledger;
  const ledgerId = Number(ledger.id);
  const name = `账本数据_${ledger.name}_${todayStr()}_不含回收站.json`;
  const tables = [
    ['accounts', 'SELECT * FROM accounts WHERE ledger_id = ? AND id > ? ORDER BY id LIMIT ?', [ledgerId]],
    ['categories', 'SELECT * FROM categories WHERE (ledger_id IS NULL OR ledger_id = ?) AND id > ? ORDER BY id LIMIT ?', [ledgerId]],
    ['tags', 'SELECT * FROM tags WHERE ledger_id = ? AND id > ? ORDER BY id LIMIT ?', [ledgerId]],
    ['transactions', 'SELECT * FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL AND id > ? ORDER BY id LIMIT ?', [ledgerId]],
    ['splits', 'SELECT * FROM splits WHERE ledger_id = ? AND id > ? AND (transaction_id IS NULL OR EXISTS (SELECT 1 FROM transactions t WHERE t.id = splits.transaction_id AND t.deleted_at IS NULL)) ORDER BY id LIMIT ?', [ledgerId]],
    ['budgets', 'SELECT * FROM budgets WHERE ledger_id = ? AND id > ? ORDER BY id LIMIT ?', [ledgerId]],
    ['recurring_rules', 'SELECT * FROM recurring_rules WHERE ledger_id = ? AND id > ? ORDER BY id LIMIT ?', [ledgerId]],
    ['subscriptions', 'SELECT * FROM subscriptions WHERE ledger_id = ? AND id > ? ORDER BY id LIMIT ?', [ledgerId]],
    ['goals', 'SELECT * FROM goals WHERE ledger_id = ? AND id > ? ORDER BY id LIMIT ?', [ledgerId]],
    ['debts', 'SELECT * FROM debts WHERE ledger_id = ? AND id > ? ORDER BY id LIMIT ?', [ledgerId]],
    // 标签关联与附件元数据原来不在导出里：tags 表导出了但流水挂的标签全丢，截图也只剩死链。
    // 第四项是游标列名（默认 id）：transaction_tags 没有 id 列，用 transaction_id 翻页
    ['transaction_tags', 'SELECT tt.* FROM transaction_tags tt JOIN transactions t ON t.id = tt.transaction_id WHERE t.ledger_id = ? AND t.deleted_at IS NULL AND tt.transaction_id > ? ORDER BY tt.transaction_id, tt.tag_id LIMIT ?', [ledgerId], 'transaction_id'],
    // 附件与流水同一口径（不含回收站）：transactions / transaction_tags / splits 都排除了已软删流水，
    // 附件原来全量导出 —— 二次开发按 txn_id 关联时会拿到指向「文件里不存在的流水」的附件行
    ['attachments', 'SELECT * FROM attachments WHERE ledger_id = ? AND (txn_id IS NULL OR EXISTS (SELECT 1 FROM transactions t WHERE t.id = attachments.txn_id AND t.deleted_at IS NULL)) AND id > ? ORDER BY id LIMIT ?', [ledgerId]],
    // 成员与成员身份原来不在导出里：transactions.user_id 指向没导出的 users，成员名就丢了。
    // users 只取 id / 用户名 / 昵称 —— 密码哈希、邮箱、会话签名密钥一律不导
    ['ledger_members', 'SELECT * FROM ledger_members WHERE ledger_id = ? AND id > ? ORDER BY id LIMIT ?', [ledgerId]],
    ['users', 'SELECT u.id, u.username, u.display_name FROM users u JOIN ledger_members m ON m.user_id = u.id WHERE m.ledger_id = ? AND u.id > ? ORDER BY u.id LIMIT ?', [ledgerId]],
  ];
  let txnCount = 0;
  try {
    const head = {
      app: 'homeledger', version: 1, exported_at: nowStr(),
      scope: 'active-only', scope_note: '不含回收站（已软删）流水及其分摊；附件只含元数据，不含图片文件（图片在 data/uploads/）；此文件不能导入本应用，还原请用数据库文件备份；导出期间若有新写入，文件是近似快照（分批读取、不是同一个事务）',
      ledger: get('SELECT * FROM ledgers WHERE id = ?', ledgerId),
      // 金额折算的依据：没有本位币，amount_base_cents 拿到别的工具里就对不上
      site: { currency: getSetting('site.currency', 'CNY'), name: getSetting('site.name', '') },
    };
    const headText = '{\n' + Object.entries(head)
      .map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`)
      .join(',\n');
    // 响应头放在第一次写之前：前面若抛错（读库失败），还能干净地交给错误处理页
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'private, no-store');
    // 同 CSV：filename 给 ASCII 兜底，中文名走 filename*（RFC 6266）
    res.setHeader('Content-Disposition', `attachment; filename="homeledger-export.json"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.setHeader('X-Export-Scope', 'active-only');
    if (!(await writeChunk(res, headText))) return;
    for (const [key, sql, params, cursorCol = 'id'] of tables) {
      if (!(await writeChunk(res, `,\n  ${JSON.stringify(key)}: [`))) return;
      let lastId = 0;
      let first = true;
      for (;;) {
        const rows = all(sql, ...params, lastId, EXPORT_BATCH);
        if (!rows.length) break;
        const body = rows.map((r) => JSON.stringify(r)).join(',\n    ');
        if (key === 'transactions') txnCount += rows.length;
        lastId = Number(rows[rows.length - 1][cursorCol]);
        const alive = await writeChunk(res, `${first ? '\n    ' : ',\n    '}${body}`);
        first = false;
        if (!alive || rows.length < EXPORT_BATCH) break;
      }
      if (!(await writeChunk(res, first ? ']' : '\n  ]'))) return;
    }
    if (!(await writeChunk(res, '\n}\n'))) return;
    if (!res.destroyed && !res.writableEnded) res.end();
  } catch (e) {
    if (!res.headersSent) return next(e);
    res.destroy(e);
  } finally {
    auth.audit(req, 'export.json', { ledgerId, detail: `导出账本「${ledger.name}」的 JSON（流水 ${txnCount} 笔）` });
  }
});

/**
 * 复制一份完整、可直接使用的数据库文件。
 * 库是 WAL 模式：裸拷主库文件会漏掉 WAL 里已提交但尚未 checkpoint 的流水，拷贝期间撞上 checkpoint 还可能撕裂；
 * 先把 WAL 完整落盘并截断，确认没有别的事务占用，再拷主库。
 */
/**
 * 把一份库副本里的登录会话清空、全部开放 API 令牌标记吊销（表不存在就跳过）。
 * 下载的备份、还原上传的待恢复库、为回滚留的安全备份（pre-restore-*）都走这一份口径 ——
 * 整库覆盖会撤销备份时间点之后做的止损（吊销令牌 / 禁用账号 / 重置密码），中和后需要重新登录、重新签发。
 */
function neutralizeDbCopy(file) {
  const w = new DatabaseSync(file);
  try {
    const has = (name) => !!w.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    if (has('sessions')) w.exec('DELETE FROM sessions');
    if (has('api_tokens')) w.exec("UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, datetime('now', 'localtime'))");
  } finally { w.close(); }
}

function safeCopyDb(target) {
  const r = get('PRAGMA wal_checkpoint(TRUNCATE)') || {};
  if (Number(r.busy) === 1 || Number(r.log) !== Number(r.checkpointed)) {
    throw new Error('数据库正忙，备份未完成，请稍后重试');
  }
  try {
    fs.copyFileSync(DB_FILE, target);
  } catch (e) {
    // 拷到一半失败会留下半份库：当场删掉，别让它冒充备份留在 data 目录
    try { fs.unlinkSync(target); } catch { /* ignore */ }
    throw e;
  }
  try {
    // 落盘：copyFileSync 不 fsync，掉电后副本可能是 0 字节 —— 而它正是出事时唯一的回滚文件
    const fd = fs.openSync(target, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* fsync 失败不影响已写出的内容 */ }
  try {
    // 副本默认还是 WAL 模式（文件头第 18/19 字节 = 2），而还原入口的 inspectDb 开头就拒 WAL ——
    // 最需要回滚的那一刻 UI 路径是关的。改成回滚日志模式：内容不变，可以直接回传。
    const conn = new DatabaseSync(target);
    try { conn.exec('PRAGMA journal_mode = DELETE'); } finally { conn.close(); }
  } catch (e) {
    console.warn('[backup] 安全备份未能改回回滚日志模式（仍可手工停容器改名回滚）：', e && e.message);
  }
  try { fs.chmodSync(target, 0o600); } catch { /* 权限改不了不影响内容 */ }
}

// 备份临时副本与 pre-restore-* 的清理挪到了 lib/backup-sweep：原来只在模块加载时跑一次，
// 进程不重启就再也不清理，而「反复排障（还原 → 失败 → 再还原）」恰恰发生在同一个进程生命周期里。
// 现在启动时跑一次、调度器每轮清理也跑一次（见 scheduler 的 cleanup）。
const { backupTempName, sweepBackupTemps, sweepPreRestoreBackups } = require('../lib/backup-sweep');
sweepBackupTemps();
sweepPreRestoreBackups();

/**
 * 还原挂起提示：restore-pending.db 还在 = 备份已上传、但还没按 RESTORE-PENDING.txt 替换数据库文件。
 * 替换完成后这个文件就不存在了（改名覆盖了正式库），所以能当判据；RESTORE-PENDING.txt 不会自动消失，不能用。
 */
const pendingRestorePath = () => path.join(DATA_DIR, 'restore-pending.db');
function hasPendingRestore() {
  try { return fs.existsSync(pendingRestorePath()); } catch { return false; }
}
if (hasPendingRestore()) {
  console.warn('[warn] 有未完成的还原：data/restore-pending.db 还在，按 data/RESTORE-PENDING.txt 替换数据库并重启后才会生效');
}

/**
 * 备份下载自己的在途闸门（1 个名额）：下载不读请求体，不该占「大包体」那个共用池 ——
 * 共用池只有 2 个名额，一份下载卡住（客户端停止读取但不关连接）就会把还原 / 导入预览 / MCP / 附件上传
 * 全部 503 到重启。单独一个名额仍然挡住「两个管理员同时各拷一份整库」。
 */
const backupInflight = inflight(1, '已有一份数据库备份正在下载，请稍后重试');

/** 整份文件的 SHA-256（分块读，不把整份库读进内存） */
function sha256OfFile(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

/** 备份：下载 SQLite 数据库文件 */
// 下载整库是「读数据 + 落临时文件 + 写审计」的有副作用动作，必须走 POST + CSRF：
// 挂在 GET 上的话，别的站点一个 <img src="/backup/db"> 就能让管理员的浏览器反复触发
router.post('/backup/db', auth.requireLogin, auth.requireAdmin, backupInflight, (req, res, next) => {
  const target = path.join(DATA_DIR, backupTempName());
  try {
    safeCopyDb(target);
    // 拷完先验一次：撕裂的备份能正常下载、看起来完好，要到还原时才发现 —— 那时原库可能已经出问题。
    // 副本已在手里，quick_check 的成本可以忽略；不通过就删掉副本并报错，别让用户以为「有备份」。
    {
      const chk = new DatabaseSync(target, { readOnly: true });
      try {
        const rows = chk.prepare('PRAGMA quick_check').all();
        const okRow = rows.length === 1 && String(Object.values(rows[0])[0] ?? '').toLowerCase() === 'ok';
        if (!okRow) throw new Error('备份副本的完整性检查未通过');
      } finally { try { chk.close(); } catch { /* ignore */ } }
    }
    // 下载的库里剔掉登录会话：备份文件里既有会话签名密钥又有 sessions 行的话，拿到它的人可以直接冒充任何账号
    // （光有密钥不够，还得有 store 里有效的 sid）。还原后需要重新登录 —— 这是有意的
    const w = new DatabaseSync(target);
    try {
      // 切成回滚日志模式，删除才落在主文件里（否则进了临时库自己的 -wal，下载的主文件里还在）
      w.exec('PRAGMA journal_mode = DELETE');
      w.exec('DELETE FROM sessions');
      // 令牌一律作废：还原是整库覆盖，备份时间点之后吊销的令牌会被「复活」——
      // 令牌泄露后的止损动作（吊销 / 禁用账号 / 重置密码）被静默撤销。下载时就全部标记吊销，还原后需要重新签发。
      w.exec("UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, datetime('now', 'localtime'))");
    } finally { w.close(); }
    // 记下大小与 SHA-256：备份文件在 NAS 上损坏 / 被截断 / 被误覆盖时，只有还原那一刻才会发现，
    // 而那时往往没得选。审计与导出页都留一份，管理员可以离线核对（sha256sum）。
    let bytes = 0;
    let sha256 = '';
    try {
      bytes = fs.statSync(target).size;
      sha256 = sha256OfFile(target);
      setSetting('backup.last_at', nowStr());
      setSetting('backup.last_bytes', String(bytes));
      setSetting('backup.last_sha256', sha256);
    } catch (e) {
      console.warn('[backup] 记录备份校验信息失败（不影响下载）：', e && e.message);
    }
    auth.audit(req, 'backup.download', { detail: `${bytes} 字节 sha256=${sha256 || '未算出'}` });
    // 客户端停止读取但不关连接时，别让这个名额与临时副本被长期占着
    res.setTimeout(10 * 60 * 1000, () => { try { res.destroy(); } catch { /* 已结束 */ } });
    // 整库备份里有 password_hash / session.secret / api_tokens.token_hash：express 的 res.download 默认给
    // `public, max-age=0`，共享代理可以合法地把它存下来。显式标成不缓存。
    res.setHeader('Cache-Control', 'private, no-store');
    res.download(target, `homeledger-${todayStr()}.db`, (err) => {
      try { fs.unlinkSync(target); } catch { /* ignore */ }
      if (err && !res.headersSent) next(err);
    });
  } catch (e) {
    try { fs.unlinkSync(target); } catch { /* ignore */ }
    next(e);
  }
});

/**
 * 上传的库能不能用：返回 { ok, reason }，reason 直接给用户看。
 *  1) 库头第 18/19 字节是文件格式版本，2 = WAL 模式：服务运行时裸拷主库文件会漏掉 -wal 里已提交的流水，
 *     而这样的库能打开、quick_check 也过、核心表齐全 —— 还原「成功」但最近的记录凭空消失。
 *     「下载 .db 数据库」得到的备份已切成回滚日志模式（见 /backup/db）。**容器干净关闭后的库不是** ——
 *     journal_mode 写进库头，干净关闭只做 checkpoint + 删 -wal/-shm，不改库头（2026-12-29 实测线上库头 18/19 = 2/2）。
 *  2) 先落成临时文件，再跑 PRAGMA quick_check。只读连接优先；WAL 库缺 -shm/-wal 时只读打不开
 *     （合法备份会被误拒），临时副本上改用读写连接再验一次，副本用完即删（连同它可能带出的 -wal / -shm）。
 *  3) 魔数 + quick_check 都过不代表这是本应用的库：别的应用的 SQLite 文件一样能过，所以还要看核心表在不在。
 *  4) 备份的结构版本不能比当前库新：把新版本的备份还原到旧镜像上，应用会起不来或报表报错。
 */
function inspectDb(buf) {
  if (buf[18] === 2 || buf[19] === 2) {
    return {
      ok: false,
      reason: '这份备份像是在服务运行时直接拷贝数据库文件得到的（库仍是 WAL 模式），可能缺了已提交但还没落盘的流水：还原后最近的记录会凭空消失。请改用「下载 .db 数据库」得到的备份，或停掉容器后把整个 data 目录拷出来再用其中的数据库文件。',
    };
  }
  // 上限取「当前库」与「代码」里较大的那个：外键迁移中止期间当前库会停在旧版本号，
  // 拿它当上限会把所有较新的备份都拒掉 —— 而那恰恰是最需要还原的时候
  const curVersion = Math.max(
    Number(get('PRAGMA user_version')?.user_version || 0),
    Number(SCHEMA_VERSION || 0),
  );
  // 临时库放系统临时目录：原来写 DATA_DIR，进程在写文件与 quick_check 之间被杀时会留下一份永不回收的副本
  // 临时库放系统临时目录：原来写 DATA_DIR，进程在写文件与 quick_check 之间被杀时会留下一份永不回收的副本
  const tmp = path.join(os.tmpdir(), `restore-check-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.db`);
  const runCheck = (opts) => {
    const conn = new DatabaseSync(tmp, opts);
    try {
      // quick_check 只验页结构：索引与表不一致、UNIQUE 约束被破坏都查不出来。还原是低频操作，
      // 直接用更严格的 integrity_check；再补一道 foreign_key_check —— 悬空引用会让还原后的查询静默少数据。
      const rows = conn.prepare('PRAGMA integrity_check').all();
      if (!(rows.length === 1 && String(Object.values(rows[0])[0] ?? '').toLowerCase() === 'ok')) {
        return { ok: false, reason: '数据库文件损坏或无法打开（完整性检查未通过）' };
      }
      const fk = conn.prepare('PRAGMA foreign_key_check').all();
      if (fk.length) {
        return { ok: false, reason: `这份备份里有 ${fk.length} 处外键不一致（表 ${fk[0].table}），还原后相关查询会出错` };
      }
      const core = conn.prepare(
        "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name IN ('users','ledgers','transactions')"
      ).get();
      if (Number(core.c) !== 3) return { ok: false, reason: '这不是本应用的备份（缺核心表）' };
      const ver = Number(conn.prepare('PRAGMA user_version').get()?.user_version || 0);
      if (ver > curVersion) {
        return {
          ok: false,
          reason: `这份备份的数据库结构版本（${ver}）比当前运行的版本（${curVersion}）新：还原后应用可能起不来。请先把程序升级到与备份相同或更新的版本，再还原。`,
        };
      }
      return { ok: true };
    } finally {
      try { conn.close(); } catch { /* ignore */ }
    }
  };
  try {
    fs.writeFileSync(tmp, buf);
    // 临时库里是整份备份（含密码哈希与各种密钥）：主库已经收紧到 600，副本不能比它松
    try { fs.chmodSync(tmp, 0o600); } catch { /* 权限改不了不影响内容 */ }
    try { return runCheck({ readOnly: true }); } catch { /* 只读打不开：换读写连接再验 */ }
    try { return runCheck(undefined); } catch { return { ok: false, reason: '数据库文件损坏或无法打开（完整性检查未通过）' }; }
  } finally {
    for (const p of [tmp, `${tmp}-wal`, `${tmp}-shm`, `${tmp}-journal`]) {
      try { fs.unlinkSync(p); } catch { /* ignore */ }
    }
  }
}

/** 放弃挂起的还原：只删「待恢复的那份」与说明文件，正式库一个字节都没动过（还原要用户手工改名覆盖才生效） */
router.post('/backup/restore/abandon', auth.requireLogin, auth.requireAdmin, (req, res) => {
  let removed = 0;
  let pendingRemoved = false;
  for (const name of ['restore-pending.db', 'RESTORE-PENDING.txt']) {
    const f = path.join(DATA_DIR, name);
    try {
      if (fs.existsSync(f)) {
        fs.unlinkSync(f);
        removed += 1;
        if (name === 'restore-pending.db') pendingRemoved = true;
      }
    } catch { /* 删不掉就留着，下次再试 */ }
  }
  // 宽限标记是上传时为这次还原写的：待恢复文件都删了，留着它只会让孤儿清理白停最多 7 天。
  // 只在真的删掉了待恢复文件时才清 —— 只剩说明文件（用户可能已经手工换过库）时不能动。
  if (pendingRemoved) {
    try { fs.unlinkSync(path.join(DATA_DIR, 'orphan-grace-until')); } catch { /* 没有或删不掉都无妨 */ }
  }
  auth.audit(req, 'backup.restore_abandon', { detail: `清掉 ${removed} 个挂起文件` });
  res.flash(removed ? 'success' : 'error', removed ? '已放弃这次还原（正式数据没有变动）' : '没有挂起的还原');
  res.redirect('/settings');
});

/**
 * 还原上传的体积上限（base64 比原文件大三成）：只对这个已鉴权的路由放宽。
 * server.js 把 /backup/restore 排除在全局 4MB 解析器之外（SKIP_GLOBAL_BODY），解析器就挂在这里、
 * 排在鉴权之后 —— 匿名请求碰不到它。以前 server.js 还另挂了一条同名路由（只有中间件、没有处理器），
 * 靠 next() 落到这条上；那种「两处注册」很容易在改动后变成静默 404，现在只留这一处。
 */
const RESTORE_BODY_LIMIT = '64mb';

/** 还原失败的对外文案：按原因分类（磁盘满 / 权限 / 库被占用 / 其它），别一律「请稍后重试」 */
function restoreErrText(e) {
  const code = String((e && (e.code || e.errcode)) || '');
  const msg = String((e && e.message) || '');
  if (code === 'ENOSPC' || code === 'SQLITE_FULL' || /disk is full|磁盘已满/i.test(msg)) {
    return '恢复失败：磁盘空间不够。还原要在数据目录里放两份整库（上传的待恢复库 + 当前库的安全备份），请先腾出空间再试。';
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || /readonly|只读/i.test(msg)) {
    return '恢复失败：数据目录写不进去（权限不足或挂载为只读）。请检查 data 目录的属主与挂载选项。';
  }
  if (code === 'SQLITE_BUSY' || /数据库正忙/.test(msg)) {
    return '恢复失败：数据库正忙（有别的操作正在写库，比如批量导入）。请等它结束再试。';
  }
  return '恢复失败：服务器处理备份文件时出错，请稍后重试（详情已记入日志）';
}

/** 界面还原能吃下的库大小上限：请求体上限按原始字节算，base64 比原文件大三成 */
function restoreMaxDbBytes() {
  const m = /^(\d+)\s*(kb|mb|gb)$/i.exec(String(RESTORE_BODY_LIMIT || ''));
  if (!m) return 48 * 1024 * 1024;
  const unit = { kb: 1024, mb: 1024 * 1024, gb: 1024 * 1024 * 1024 }[m[2].toLowerCase()];
  return Math.floor(Number(m[1]) * unit * 3 / 4);
}
const restoreBody = [
  express.json({ limit: RESTORE_BODY_LIMIT }),
  express.urlencoded({ extended: false, limit: RESTORE_BODY_LIMIT }),
];

/** 恢复：保存上传文件并替换数据库（需重启容器生效） */
router.post('/backup/restore', auth.requireLogin, auth.requireAdmin, bigInflight, ...restoreBody, (req, res) => {
  // 前端用 fetch 调用：接受 JSON 时直接返回结果，否则走原来的「提示 + 回跳」
  const wantsJson = (req.headers.accept || '').includes('application/json');
  const fail = (message) => (wantsJson
    ? res.status(400).json({ ok: false, error: message })
    : (res.flash('error', message), res.redirect('/export')));
  try {
    const m = String(req.body.dataUrl || '').match(/^data:.*?;base64,(.+)$/s);
    if (!m) return fail('请选择 .db 数据库文件');
    const buf = Buffer.from(m[1], 'base64');
    if (buf.length < 100 || buf.slice(0, 15).toString('utf8') !== 'SQLite format 3') {
      return fail('文件不是有效的 SQLite 数据库');
    }
    // 魔数对了不代表库能用：坏库当场拒，不能等重启后才发现（那时整个应用都起不来）。
    // 别的应用的 SQLite 文件也能过魔数与 quick_check，所以还要看核心表在不在
    const health = inspectDb(buf);
    if (!health.ok) return fail(health.reason);
    // 客户端已经断开（前端超时 / 用户关了页面）：不要再落待恢复文件 —— 用户不知道有这份文件，
    // 而说明文件与安全备份都指向它。安全备份由 sweepPreRestoreBackups 按保留策略清掉。
    if (req.destroyed || req.aborted) return;
    const hadPending = hasPendingRestore();
    const safety = path.join(DATA_DIR, `pre-restore-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.db`);
    safeCopyDb(safety);
    // 安全备份是「还原失败后退回去」的唯一文件，却从不校验：checkpoint 之后、拷贝完成之前别的写连接
    // 可能把主库改写，撕裂的副本会静默留下来（下载备份那条路径早就加了 quick_check）
    try {
      const chk = new DatabaseSync(safety, { readOnly: true });
      try {
        const rows = chk.prepare('PRAGMA quick_check').all();
        const okRow = rows.length === 1 && String(Object.values(rows[0])[0] ?? '').toLowerCase() === 'ok';
        if (!okRow) throw new Error('安全备份的完整性检查未通过');
      } finally { try { chk.close(); } catch { /* ignore */ } }
    } catch (e) {
      try { fs.unlinkSync(safety); } catch { /* ignore */ }
      console.error('[restore] 安全备份校验失败：', e && e.message);
      return fail('为这次还原准备的安全备份没通过完整性检查，已放弃（线上数据没有动）');
    }
    // 安全备份是回滚目标：回滚到它同样是整库覆盖，不中和的话上传之后吊销的令牌会复活、已删账号的会话会回来
    neutralizeDbCopy(safety);
    // 先写临时文件再 rename：直接写最终文件名的话，中途崩溃会留下截断的 restore-pending.db，
    // 而说明恰恰让用户把它改名覆盖正式库
    // 临时文件名带随机后缀：原来只靠 Date.now()，两个并发上传撞在同一毫秒会互相覆盖出损坏的库
    const pendingTmp = path.join(DATA_DIR, `restore-pending-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(pendingTmp, buf);
      // 这份文件含全部密码哈希、会话签名密钥、AI Key、通知渠道密钥：主库与备份副本都是 600，它不能更松
      try { fs.chmodSync(pendingTmp, 0o600); } catch { /* 权限改不了不影响内容 */ }
      // 与「下载 .db」同一口径的中和：清掉登录会话、把全部开放 API 令牌标记吊销。
      // 还原是整库覆盖，不做的话备份时间点之后吊销的令牌会复活、备份之后删掉的账号的会话也会回来。
      // 表不存在（很老的备份）就跳过 —— 没有会话与令牌可中和。
      const w = new DatabaseSync(pendingTmp);
      try {
        const has = (name) => !!w.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
        if (has('sessions')) w.exec('DELETE FROM sessions');
        if (has('api_tokens')) w.exec("UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, datetime('now', 'localtime'))");
      } finally { w.close(); }
      // rename 是原子的，但数据块可能还没落盘：掉电后 restore-pending.db 会是 0 字节，
      // 而说明恰恰让用户把它改名覆盖正式库。先 fsync 再 rename。
      const fd = fs.openSync(pendingTmp, 'r+');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(pendingTmp, path.join(DATA_DIR, 'restore-pending.db'));
    } catch (e) {
      // 失败（磁盘满 / rename 失败 / 中途被杀）时别把最大 64MB 的截断副本留在 data 里
      for (const p of [pendingTmp, `${pendingTmp}-journal`]) {
        try { fs.unlinkSync(p); } catch { /* 删不掉留给 sweepBackupTemps */ }
      }
      throw e;
    }
    const txtTmp = path.join(DATA_DIR, `RESTORE-PENDING-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`);
    fs.writeFileSync(txtTmp,
      `已上传待恢复数据库，时间 ${nowStr()}\n上传时刻的数据已备份为（之后写入的数据不在其中）：${path.basename(safety)}\n\n恢复方法：\n1) 停止容器；\n2) 把 restore-pending.db 改名为 homeledger.db 覆盖原文件（同时删除 homeledger.db-wal / -shm）；\n3) 需要连账单截图一起还原时，把 data/uploads 也换成备份时间点的版本（截图不随数据库还原）；\n4) 启动容器。\n\n还原后必须做的事：\n· 备份里带的是「备份那一刻」的数据：之后吊销的令牌、禁用的账号、重置的密码都会被覆盖回去。\n  通过「下载 .db 数据库」得到的备份、本次上传的这份库、以及为回滚留的安全备份（pre-restore-*），都已清空登录会话并把全部开放 API 令牌标记为吊销（还原或回滚后需要重新登录、重新签发）；手工拷来的库（NAS 快照等）没有这一步，请自行核对令牌与账号状态。\n· 账单截图（data/uploads/）不跟着数据库走：备份时间点之后上传的截图会失去关联，会被当作孤儿文件自动清理 —— 已写 7 天宽限标记（data/orphan-grace-until），宽限期内后台不会删它们；宽限期过后按「7 天前修改且没有关联」的规则清理。要留着的请在这之前拷走。备份之后删掉的截图还原后会变成死链。\n· 头像（data/uploads/avatars）同样不随数据库还原：备份之后换过的头像会变成死链。\n· 调度器会把备份时间点之后到期的周期账单与订阅按期补扣回来（最多补最近 90 天内的期数；单期补扣不发通知）。\n· 账单小结与站内提醒的去重记录也回到备份时间点：备份之后已经发过的那一期可能会再发一次（邮件 / 飞书 / Webhook 也会重复投递）。\n· 备份文件含全部用户的密码哈希与会话签名密钥、AI Key、通知渠道密钥 —— 放在只有你能读到的地方。\n`);
    // 说明文件先写临时名再 rename：进程在两步之间被杀 / 磁盘满时，横幅会指向一份不存在的说明
    fs.renameSync(txtTmp, path.join(DATA_DIR, 'RESTORE-PENDING.txt'));
    // 孤儿截图清理的宽限标记：还原后库里 attachments 回到备份时间点，之后上传的截图在库里没有行，
    // 而它们的 mtime 是上传时刻（可能是一年前）—— 不给宽限的话启动 3 秒后的第一轮清理就把它们删光，
    // 而说明里写着「7 天后」。写一个「到什么时候为止不清理孤儿文件」的标记，调度器的孤儿步骤在该时间前跳过。
    try {
      const graceUntil = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      fs.writeFileSync(path.join(DATA_DIR, 'orphan-grace-until'), graceUntil.toISOString());
    } catch { /* 写不进去就照旧：说明里已经写明要先把截图拷走 */ }
    auth.audit(req, 'backup.restore_upload', { detail: `备份于 ${path.basename(safety)}` });
    const message = `已接收备份文件并做好安全备份（${path.basename(safety)}）。请按 data 目录下 RESTORE-PENDING.txt 的说明完成恢复。`
      + (hadPending ? '这次上传覆盖了之前那份待恢复文件。' : '');
    if (wantsJson) return res.json({ ok: true, message });
    res.flash('success', message);
    res.redirect('/export');
  } catch (e) {
    // 原始错误只进服务端日志；对外按原因分类（磁盘满 / 权限 / 库被占用），别一律「请稍后重试」
    console.error('[error] 备份还原上传失败:', e && e.message);
    return fail(restoreErrText(e));
  }
});

/* -------------------------------- 系统管理 -------------------------------- */
/* 页面已并入 /settings#系统管理；老链接 /admin 统一重定向，POST 接口保持原路径不变 */

router.get('/admin', auth.requireLogin, auth.requireAdmin, (req, res) => {
  res.redirect('/settings#admin');
});

router.post('/admin/users/:id', auth.requireLogin, auth.requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const user = get('SELECT * FROM users WHERE id = ?', id);
  if (!user) { res.flash('error', '用户不存在'); return res.redirect('/settings#admin'); }
  const action = req.body.action || '';
  if (id === Number(req.session.userId) && ['disable', 'delete', 'demote'].includes(action)) {
    res.flash('error', '不能对自己执行该操作');
    return res.redirect('/settings#admin');
  }
  switch (action) {
    case 'promote':
      run('UPDATE users SET is_admin = 1 WHERE id = ?', id);
      res.flash('success', `${user.display_name} 已成为管理员`);
      break;
    case 'demote':
      run('UPDATE users SET is_admin = 0 WHERE id = ?', id);
      res.flash('success', `${user.display_name} 已取消管理员`);
      break;
    case 'disable':
      run("UPDATE users SET status = 'disabled' WHERE id = ?", id);
      run('DELETE FROM sessions WHERE user_id = ?', id);
      // 令牌不随会话失效：不吊销的话，被禁用的人仍能通过开放 API 记账
      auth.revokeUserTokens(id);
      res.flash('success', `${user.display_name} 已被禁用（登录会话与 API 令牌已清除）`);
      break;
    case 'enable':
      // 已删除的账号不能复活：页面列表已经过滤掉它，但接口 / 脚本仍能打进来
      if (String(user.username || '').includes('_deleted_')) {
        res.flash('error', '这个账号已被删除，不能再启用');
        break;
      }
      run("UPDATE users SET status = 'active' WHERE id = ?", id);
      res.flash('success', `${user.display_name} 已启用`);
      break;
    case 'reset': {
      // 明文通道的密钥要先拿到：拿不到就不改密码，否则管理员永远看不到新口令
      const key = onceKey();
      if (!key) {
        res.flash('error', '服务器缺少会话密钥（SESSION_SECRET），无法安全展示新口令，请先配置后重试');
        break;
      }
      // 随机口令至少 16 位 base64url（约 96 bit）：原来的 8 位 36 字符集只有约 52 bit，扛不住离线爆破
      // 页面上的「重置密码」不传口令（走随机生成）；直接调接口传的口令同样要过 8 位门槛，不能给任何人留一个设弱口令的后门
      const given = String(req.body.new_password || '').trim();
      if (given && given.length < 8) {
        res.flash('error', '新密码至少 8 位');
        break;
      }
      const pw = given || ('hl' + crypto.randomBytes(12).toString('base64url'));
      run('UPDATE users SET password_hash = ? WHERE id = ?', auth.hashPassword(pw), id);
      // 管理员重置密码：清掉该用户的登录会话与 API 令牌，避免旧凭据继续可用
      run('DELETE FROM sessions WHERE user_id = ?', id);
      auth.revokeUserTokens(id);
      // 新口令只经一次性加密 Cookie 交给下一次渲染（不写 session：明文不能落进 sessions 表）
      const isSelfReset = Number(req.session.userId) === Number(id);
      setOnce(req, res, key, { kind: 'pw', name: user.display_name, pw, self: isSelfReset });
      if (isSelfReset) {
        // 与「改密码」同一口径：当前会话换一个新的 sid 与 CSRF。
        // 原来只删 sessions 行、再靠 flash 把同一个 sid 重新落库 —— 之前被拷走的这个会话的副本在重置口令后仍然有效，
        // 「重置口令」这个止损动作就白做了。
        const uid = Number(req.session.userId);
        const ledgerId = req.session.ledgerId ?? null;
        req.auditUserId = uid;
        req.session.regenerate((err) => {
          if (err) {
            console.error('[error] 重置口令后会话重建失败:', err && err.message);
            return res.redirect('/login');
          }
          req.session.userId = uid;
          req.session.ledgerId = ledgerId;
          req.session.csrf = u.uid(40);
          res.flash('success', '已重置你自己的密码（你的 API 令牌已清除；当前这个浏览器会话保持登录）');
          req.session.save(() => {
            auth.audit(req, 'admin.user_action', { entity: 'user', entityId: id, detail: 'reset' });
            res.redirect('/settings#admin');
          });
        });
        return;
      }
      // 重置别人：当前会话不受影响，提示照旧
      res.flash('success', `已重置 ${user.display_name} 的密码（登录会话与 API 令牌已清除，请转告本人后尽快修改）`);
      break;
    }
    case 'delete': {
      // 自删没有接管人：账本无处可转、硬删时流水也没有接收方。让管理员先停用，或由另一个管理员接手后再删
      if (Number(req.session.userId) === Number(id)) {
        res.flash('error', '不能删除自己的账号：请先「停用」，或让另一个管理员接管你的账本后再删');
        break;
      }
      const owned = all('SELECT id, name FROM ledgers WHERE owner_id = ?', id);
      const me = Number(req.session.userId);
      let takenOver = 0;
      let moved = 0;
      const hard = String(req.body.hard || '') === '1';
      // 这几步原来各自自动提交：中途失败会留下「账本已转交、成员关系已删、会话已清，但用户还是正常」的半截状态，
      // 重试一次又对着半截状态再跑一遍。包进同一个事务（下面硬删分支的 tx 嵌套时是 SAVEPOINT）。
      tx(() => {
        for (const l of owned) {
          // 接管人必须是能写账本的成员：挑到 viewer 的话，他改不了账本却能删掉整个账本（删除只看 owner_id）。
          // 按角色优先级挑（owner > admin > member），并把角色一并升成 owner：
          // 只改 ledgers.owner_id 的话，账本里会没有 role='owner' 的成员（成员页永远显示不出拥有者），
          // 而「删除账本」只看 owner_id —— 一个 member 就能永久删掉整个账本却管不了成员
          const others = get(
            `SELECT user_id FROM ledger_members WHERE ledger_id = ? AND user_id != ? AND role IN ('owner','admin','member')
             ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END LIMIT 1`,
            l.id, id,
          );
          if (others) {
            run('UPDATE ledgers SET owner_id = ? WHERE id = ?', others.user_id, l.id);
            run("UPDATE ledger_members SET role = 'owner' WHERE ledger_id = ? AND user_id = ?", l.id, others.user_id);
          }
          else {
            // 原来这里走 deleteLedgerCascade(l.id)：账本没有其他可写成员时，连同全部流水与磁盘截图一起硬删，
            // 而确认文案写的是「其名下账本会转交给其他成员」。注册时自动创建的个人账本只有本人一个成员，
            // 所以每个被删用户都命中这条路径。改为转给执行删除的管理员（与下面硬删分支同一口径），
            // 并补一行成员关系：写权限只看 ledger_members.role，只有 owner_id 是进不去账本的。
            addLedgerMember(l.id, me, 'owner');
            run('UPDATE ledgers SET owner_id = ? WHERE id = ?', me, l.id);
            takenOver++;
          }
        }
        run('DELETE FROM ledger_members WHERE user_id = ?', id);
        run('DELETE FROM sessions WHERE user_id = ?', id);
        auth.revokeUserTokens(id);
        // 用户名有 UNIQUE 约束：改名后的名字撞上已有账号会让整个删除事务失败（管理员只看到 500），
        // 追加随机后缀保证唯一
        run("UPDATE users SET status = 'disabled', username = username || '_deleted_' || id || '_' || ? WHERE id = ?", u.uid(6), id);
        // 硬删（页面上的「删除」不传 hard，只有接口 / 脚本会走到）：先把该用户名下的数据引用迁给接管人
        // （当前管理员 —— 页面上没有接管人选择，删除者本人是唯一确定存在、且不会是被删者的账号）再删用户行。
        // 留着悬空的 user_id，按成员聚合的报表（txn.memberBreakdown 的 JOIN users）会把这些流水静默丢掉；
        // 订阅的 created_by_user_id 更麻烦：之后的自动扣费会照着它继续记出新的孤儿流水。
        // 个人通知与未确认的 AI 草稿直接删：它们只对本人有意义，迁给别人等于把私信交给别人。
        // 审计日志不动（user_id 可空、页面 LEFT JOIN 显示）：审计痕迹不能跟着用户一起消失。
        // 必须和上面几步同生共死 —— 原来是第二个独立事务（上面已提交才进 hard 分支）：硬删失败时
        // 软删部分（账本已转交、会话令牌已清、账号已禁用改名）已经生效，管理员只看到 500，硬删退化成软删。
        if (hard) {
          moved = run('UPDATE transactions SET user_id = ? WHERE user_id = ?', me, id).changes;
          run('UPDATE splits SET user_id = ? WHERE user_id = ?', me, id);
          run('UPDATE attachments SET user_id = ? WHERE user_id = ?', me, id);
          run('UPDATE import_jobs SET user_id = ? WHERE user_id = ?', me, id);
          run('UPDATE subscriptions SET created_by_user_id = ? WHERE created_by_user_id = ?', me, id);
          run('DELETE FROM notifications WHERE user_id = ?', id);
          run('DELETE FROM ai_drafts WHERE user_id = ?', id);
          run('DELETE FROM users WHERE id = ?', id);
          // 硬删后这个用户的历史审计行 user_id 被置空（页面显示「—」）、数据引用也改记到了接管人名下：
          // 事后查「这笔账谁记的」会得到不完整的答案。这里留一条明确痕迹，说明发生过改记。
          run(
            'INSERT INTO audit_logs (user_id, ledger_id, action, entity, entity_id, detail, ip, ua, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
            me, null, 'user.hard_delete', 'user', id,
            `硬删用户 #${id}：其流水 / 分摊 / 附件 / 导入记录 / 订阅创建人已改记到管理员 #${me} 名下，该用户的历史审计行 user_id 置空`,
            req.ip || null, String(req.headers['user-agent'] || '').slice(0, 200), nowStr()
          );
        }
      });
      res.flash('success', '用户已删除（其名下账本已转交）'
        + (takenOver ? `，其中 ${takenOver} 个没有其他成员、已转到你名下` : '')
        + (moved ? `；其 ${moved} 笔流水已转记到你的账号` : ''));
      break;
    }
    default:
      res.flash('error', '未知操作');
  }
  auth.audit(req, 'admin.user_action', { entity: 'user', entityId: id, detail: action });
  res.redirect('/settings#admin');
});

/** 立即执行一次后台任务（周期账单/预警检查） */
router.post('/admin/run-scheduler', auth.requireLogin, auth.requireAdmin, (req, res) => {
  // 它会补扣订阅 / 周期账单并重算余额：原来没有任何审计，事后无法回答「这三笔是什么时候被补扣的」。
  // 审计按**实际结果**写：原来在尝试之前就写，被互斥拒绝的那次也会留下「手动执行后台任务」的记录。
  // 用 runDailyAsync：整轮任务（补扣、余额重算、清理）都在主线程，同步跑会把事件循环堵在这个请求里，
  // 期间所有请求（含 /healthz）都被挂住；异步版把任务推到下一个宏任务（不阻塞**其它**请求，本请求仍等整轮跑完）
  const fail = (e) => {
    console.error('[admin] 手动执行后台任务失败：', e && e.message);
    auth.audit(req, 'scheduler.manual', { detail: `手动执行后台任务失败：${String((e && e.message) || e).slice(0, 120)}` });
    res.flash('error', `执行失败：${u.userMessage(e, '后台任务执行失败，请稍后重试').slice(0, 120)}`);
    res.redirect('/settings#admin');
  };
  require('../lib/scheduler').runDailyAsync().then((r) => {
    const errors = r.errors || [];
    auth.audit(req, 'scheduler.manual', {
      detail: `手动执行后台任务：周期账单 ${r.recurring} 笔，预算预警 ${r.budgets}，借贷提醒 ${r.debts}，目标提醒 ${r.goals}`
        + (errors.length ? `；${errors.length} 步失败` : ''),
    });
    const summary = `已执行：周期账单 ${r.recurring} 笔，预算预警 ${r.budgets}，借贷提醒 ${r.debts}，目标提醒 ${r.goals}`
      // runDaily 末尾还会跑 extraJobs（server.js 装配的账单小结调度）：到点 / 漏发的那一期会真的发出去，
      // 页面与提示原来都不提，管理员点一下「立即执行」邮箱就可能收到一期小结却不知道是这次触发的
      + '；账单小结也检查了一遍（到点或漏发的会发出）';
    // 失败要说出来：只报计数的话，「0 笔」和「这一步挂了」在页面上长得一模一样
    if (errors.length) {
      res.flash('error', `${summary}；有 ${errors.length} 步失败：${errors.map((x) => `${x.step}（${x.message}）`).join('、')}`);
    } else {
      res.flash('success', summary);
    }
    res.redirect('/settings#admin');
  }, fail);
});

module.exports = router;
