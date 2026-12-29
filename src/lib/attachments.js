'use strict';
/**
 * 账单截图附件
 *
 * 职责：把前端/外部工具传来的 dataURL 图片落盘、写入 attachments 表，
 * 并在记账成功后把附件关联到对应交易（txn_id）。
 *
 * 两条链路共用本模块，避免行为分叉：
 *   · 网页端  POST /api/ai/chat  → POST /api/ai/confirm
 *   · 开放 API POST /api/open/ai/bill（小龙虾等）
 *
 * 存储：文件落在 DATA_DIR/uploads/YYYYMM/，库里只记相对路径；
 * 备份时 data 目录整体拷贝即可，图片与记录不会脱节。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { all, get, run, nowStr, todayStr, DATA_DIR, getSetting, setSetting } = require('../db');
const { uid } = require('./util');

/**
 * 始终没有关联到交易的账单截图（识别失败、草稿留档等）保留多少天后清理。
 * 调度器按这两个值清理，截图库页面按它们显示「还剩几天」—— 放在这里两边共用，不会各说各的。
 */
const ORPHAN_ATTACHMENT_DAYS = 30;
/** 开放 API 草稿模式显式要求留档（ai_status='kept'）的图片多留一阵，但一直没关联到交易也要清，否则会无限占盘 */
const KEPT_ATTACHMENT_DAYS = 90;

const MIME_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/avif': 'avif',
};

const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 单张 8MB
/**
 * 单个账本的附件总量上限（字节）。单张 8MB、单次 6 张、开放 API 120 次/分钟 —— 没有总量闸门的话，
 * 一个可写成员（或泄露的写令牌）能把数据卷写满，SQLite 写不进去整个应用就不可用了。
 * 这是可用性闸门，不是权限闸门：2GB 对家庭账本很宽裕（约 2000 张 1MB 的截图），真要调就改这里。
 */
const MAX_LEDGER_ATTACH_BYTES = 2 * 1024 * 1024 * 1024;

const uploadsRoot = () => path.join(DATA_DIR, 'uploads');

/** 附件在网页端的访问地址（需登录且属于该账本，或带有效签名） */
const webUrl = (rel) => `/uploads/${String(rel).split(path.sep).join('/')}`;

/* ------------------------------ 签名链接 ------------------------------ */

/**
 * 签名链接默认有效期：7 天（原来是 30 天）。
 * 签名链接是能力凭证：拿到就能免登录看这张账单截图，令牌吊销、成员被移出之后它仍然有效，
 * 还可能落进聊天记录与反代访问日志 —— 窗口越长，泄露后的可读时间越长。
 * 7 天够「聊天里回执原图」用；过期后改走带令牌的 GET /api/open/attachments/:id。
 */
const SIGNED_URL_TTL_SEC = 7 * 24 * 60 * 60;

/**
 * 签名密钥：SESSION_SECRET **够长（≥32 位）** 时用它，否则生成一段随机密钥存进设置表（重启后链接不失效）。
 * 注意与别处不同口径：会话签名与一次性明文通道只要 SESSION_SECRET 非空就用（短密钥只告警），这里要求 ≥32 ——
 * 所以短密钥的部署上，会话与附件签名用的其实是两把钥匙，轮换其中一把不会让另一边的凭证失效。
 */
function signSecret() {
  const fromEnv = String(process.env.SESSION_SECRET || '').trim();
  if (fromEnv.length >= 32) return fromEnv;
  let s = String(getSetting('media.sign_secret', '') || '');
  if (s.length < 32) {
    s = crypto.randomBytes(32).toString('hex');
    setSetting('media.sign_secret', s);
  }
  return s;
}

/**
 * 签名的输入：路径 + 过期时间 + 签发时的账本与用户。
 * 后两项让链接不再只是「谁拿到都能看」的能力凭证：访问时还要复核这个人仍是该账本的成员（见 serveUploads），
 * 被移出账本或账号被停用后，他手上的链接立即失效。
 */
const signOf = (rel, exp, ledgerId = 0, userId = 0) =>
  crypto.createHmac('sha256', signSecret()).update(`${rel}|${exp}|${ledgerId}|${userId}`).digest('base64url');

/** 旧口径（只有路径与过期时间）：改造前签发的链接按它验签，最长再活一个 TTL 就自然过期 */
const signOfLegacy = (rel, exp) => crypto.createHmac('sha256', signSecret()).update(`${rel}|${exp}`).digest('base64url');

/**
 * 生成某个附件路径的签名与过期时间（Unix 秒）。
 * @param {string} rel 附件相对路径
 * @param {{ledgerId?:number, userId?:number}} [scope] 签发时的账本与用户；缺省只签路径与时间（旧链接）
 * @param {number} [ttlSec] 有效期（秒）
 * @returns {{sig:string, exp:number, ledgerId:number, userId:number}}
 */
function signPath(rel, scope = {}, ttlSec = SIGNED_URL_TTL_SEC) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const ledgerId = Number(scope.ledgerId) || 0;
  const userId = Number(scope.userId) || 0;
  return { sig: signOf(rel, exp, ledgerId, userId), exp, ledgerId, userId };
}

/** 校验签名：签名、过期时间与绑定的账本 / 用户都要对得上 */
function verifyPath(rel, sig, exp, scope = {}) {
  if (!sig || !exp) return false;
  const e = Number(exp);
  if (!Number.isInteger(e) || e < Math.floor(Date.now() / 1000)) return false;
  const a = Buffer.from(String(sig));
  const b = Buffer.from(signOf(rel, e, Number(scope.ledgerId) || 0, Number(scope.userId) || 0));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** 旧链接（只有 s / e，没有 l / u）按老口径验签：只读兼容，签发端已经不再产出这种链接 */
function verifyPathLegacy(rel, sig, exp) {
  if (!sig || !exp) return false;
  const e = Number(exp);
  if (!Number.isInteger(e) || e < Math.floor(Date.now() / 1000)) return false;
  const a = Buffer.from(String(sig));
  const b = Buffer.from(signOfLegacy(rel, e));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * 带签名的访问地址：给开放 API 的调用方用（聊天机器人回执原图等），过期后需改走令牌接口。
 * scope 带上签发时的账本与用户（l / u 两个参数），访问时会复核这个人仍是该账本成员。
 * @param {string} rel 附件相对路径
 * @param {{ledgerId?:number, userId?:number}} [scope] 签发时的账本与用户
 * @param {number} [ttlSec] 有效期（秒）
 */
function signedUrl(rel, scope = {}, ttlSec = SIGNED_URL_TTL_SEC) {
  const { sig, exp, ledgerId, userId } = signPath(rel, scope, ttlSec);
  const tail = ledgerId && userId ? `&l=${ledgerId}&u=${userId}` : '';
  return `${webUrl(rel)}?s=${encodeURIComponent(sig)}&e=${exp}${tail}`;
}

/* --------------------------- /uploads 读取守卫 --------------------------- */

const AVATAR_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

/**
 * /uploads 的读取中间件（挂在 session 之后）。放行条件二选一：
 *   1) 带有效签名（开放 API 下发的临时链接）；
 *   2) 已登录，且是附件所属账本的成员（头像则任意登录用户可见）。
 * 不满足时不泄露文件是否存在以外的任何信息
 */
function serveUploads(req, res) {
  let rel;
  try { rel = decodeURIComponent(req.path).replace(/^\/+/, ''); } catch { return res.status(400).end(); }
  // 冒号只可能来自盘符（C:…）或 UNC（\\server\…）：落盘文件名是重新生成的，不含冒号，直接拒掉
  if (!rel || rel.includes('\0') || rel.includes(':')) return res.status(404).end();
  // dot-segment 归一化必须在判「是不是头像」之前做：express 的 req.path 不做归一化，
  // 「avatars/../202512/x.png」以 avatars/ 开头（被当成头像 → 跳过账本成员校验），
  // 而 path.resolve 之后又落在 uploads/202512/x.png（仍在根目录内）——
  // 任何登录用户都能读到别的账本的账单截图（授权绕过）。
  // 反斜杠在 Windows 上是路径分隔符：path.posix.normalize 不认它，而下面的 path.resolve（win32）认 ——
  // 「avatars/..\202512/x.png」posix 归一化后原样保留 → 被当成头像（跳过账本成员校验），
  // path.resolve 之后却落在 uploads/202512/x.png（仍在根内）→ 任何登录用户都能读到别的账本的截图。
  const norm = path.posix.normalize(rel.replace(/\\/g, '/'));
  if (norm.startsWith('..') || path.posix.isAbsolute(norm)) return res.status(403).end();
  // 回收站里的文件不对外提供（库里没有对应行也会 404，这里显式拒掉更干净）
  if (norm === TRASH_DIR || norm.startsWith(`${TRASH_DIR}/`)) return res.status(404).end();
  const root = path.resolve(uploadsRoot());
  const abs = path.resolve(root, norm);
  if (!abs.startsWith(root + path.sep)) return res.status(403).end();

  // 归一化后再判头像、再查库、再验签：签名链接与库里的 rel_path 都是正常路径（无 ..），
  // 归一化对它们是恒等的，所以已有链接不受影响；顺带修好「/uploads/./x.png 404 而 /uploads/x.png 正常」的不一致
  const isAvatar = norm.startsWith('avatars/');
  const row = isAvatar ? null : get('SELECT ledger_id, mime FROM attachments WHERE rel_path = ?', norm);
  // 新链接带 l / u（签发时的账本与用户），签名覆盖它们；旧链接只有 s / e，按老口径验签
  const scoped = req.query.l !== undefined && req.query.u !== undefined;
  const scope = { ledgerId: req.query.l, userId: req.query.u };
  const signed = scoped
    ? verifyPath(norm, req.query.s, req.query.e, scope)
    : verifyPathLegacy(norm, req.query.s, req.query.e);
  if (signed) {
    if (isAvatar || !row) return res.status(404).end();
    if (scoped) {
      // 签名链接也要复核签发人：被移出账本或账号停用之后，他手上的链接立即失效
      if (Number(row.ledger_id) !== Number(scope.ledgerId)) return res.status(403).end();
      const stillMember = get(
        `SELECT 1 AS ok FROM ledger_members m JOIN users u ON u.id = m.user_id
         WHERE m.ledger_id = ? AND m.user_id = ? AND u.status = 'active'`,
        row.ledger_id, Number(scope.userId),
      );
      if (!stillMember) return res.status(403).end();
    }
  } else {
    const userId = req.session?.userId;
    if (!userId) return res.status(401).end();
    if (!isAvatar) {
      if (!row) return res.status(404).end();
      const member = get('SELECT 1 AS ok FROM ledger_members WHERE ledger_id = ? AND user_id = ?', row.ledger_id, userId);
      if (!member) return res.status(403).end();
    } else {
      // 头像按 user-<id>.<ext> 命名：只有本人或与他共享至少一个账本的人能看。
      // 原来只要求登录，任何注册用户按 id 枚举就能拉到别人的头像（唯一一条「无需任何关系即可读文件」的路径）
      const owner = Number((norm.match(/^avatars\/user-(\d+)\./) || [])[1] || 0);
      if (owner && owner !== Number(userId)) {
        const shared = get(
          `SELECT 1 AS ok FROM ledger_members a JOIN ledger_members b ON a.ledger_id = b.ledger_id
           WHERE a.user_id = ? AND b.user_id = ? LIMIT 1`, userId, owner,
        );
        if (!shared) return res.status(403).end();
      }
    }
  }
  // 鉴权通过后才 stat：原来先 stat 再鉴权，匿名者能用 404 / 401 的差别探测某个文件存不存在
  let st;
  try { st = fs.statSync(abs); } catch { return res.status(404).end(); }
  if (!st.isFile()) return res.status(404).end();

  // 只按白名单里的类型输出，并禁止浏览器嗅探类型：避免把伪装成图片的脚本当页面执行
  const mime = isAvatar ? AVATAR_MIME[path.extname(abs).toLowerCase()] : (row && MIME_EXT[row.mime] ? row.mime : null);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // 带签名的响应是能力凭证：不许任何一层缓存留下它（浏览器历史、共享缓存、磁盘缓存）
  res.setHeader('Cache-Control', signed ? 'private, no-store' : 'private, no-cache');
  if (!mime) res.setHeader('Content-Disposition', 'attachment');
  res.type(mime || 'application/octet-stream');
  return res.sendFile(abs);
}

/**
 * 按魔数识别图片的真实类型，识别不出返回 null。
 * 只信 dataURL 里声明的类型，等于让调用方决定存成什么——把 HTML 声明成 image/png 也能落盘
 */
function sniffImageMime(buf) {
  const head = buf.subarray(0, 12);
  const hex = head.toString('hex');
  if (hex.startsWith('89504e470d0a1a0a')) return 'image/png';
  if (hex.startsWith('ffd8ff')) return 'image/jpeg';
  if (head.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (head.subarray(0, 2).toString('ascii') === 'BM') return 'image/bmp';
  if (head.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = head.subarray(8, 12).toString('ascii');
    if (/^(avif|avis)$/.test(brand)) return 'image/avif';
    if (/^(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|mif2|msf1)$/.test(brand)) return 'image/heic';
    // 其他 ISO-BMFF 容器（isom / mp41 / qt …）是视频：原来一律按 heif 放行，
    // MP4 会落盘成 .heif、占配额、页面裂图。宁可拒掉（用户看到「图片格式无法识别」）也不收错类型。
    return null;
  }
  return null;
}

/**
 * 解析 dataURL → { mime, buf }
 * mime 以魔数识别出的真实类型为准；非法时抛错（错误信息面向用户，可直接展示）
 */
function parseDataUrl(dataUrl) {
  const m = String(dataUrl || '').trim().match(/^data:([^;]+);base64,(.+)$/s);
  if (!m) throw new Error('图片格式无法识别（需要 data:image/...;base64,xxx）');
  const mime = m[1].toLowerCase().split(';')[0];
  if (!mime.startsWith('image/')) throw new Error(`不支持的图片类型：${mime}`);
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) throw new Error('图片内容为空');
  if (buf.length > MAX_IMAGE_BYTES) throw new Error('单张图片请小于 8MB');
  const real = sniffImageMime(buf);
  if (!real) throw new Error('图片内容无法识别（不是有效的图片文件）');
  return { mime: real, buf };
}

/**
 * 保存一张 dataURL 图片：落盘 + 写 attachments 行（txn_id 先留空，记账成功后关联）
 * @returns {{id:number, rel:string, url:string, size:number, mime:string, file_name:string}}
 */
function saveDataUrlImage({ dataUrl, ledgerId, userId, name, kind = 'screenshot', aiStatus = 'pending' }) {
  const { mime, buf } = parseDataUrl(dataUrl);
  // 先查总量再落盘：写完文件才发现超限，就得回头删文件
  const used = Number(get('SELECT COALESCE(SUM(size), 0) AS s FROM attachments WHERE ledger_id = ?', Number(ledgerId))?.s || 0);
  if (used + buf.length > MAX_LEDGER_ATTACH_BYTES) {
    const mb = (n) => (n / 1048576).toFixed(0);
    throw new Error(`这个账本的账单截图已占 ${mb(used)}MB，加上这张会超过 ${(MAX_LEDGER_ATTACH_BYTES / 1073741824).toFixed(0)}GB 上限；请先到「AI 记账 → 识别历史 → 全部」删掉不用的截图`);
  }
  const ext = MIME_EXT[mime] || 'png';
  const ym = todayStr().slice(0, 4) + todayStr().slice(5, 7);
  const dir = path.join(uploadsRoot(), ym);
  fs.mkdirSync(dir, { recursive: true });
  const fileName = `${Date.now()}_${uid(8)}.${ext}`;
  const abs = path.join(dir, fileName);
  fs.writeFileSync(abs, buf);

  const rel = path.relative(uploadsRoot(), abs).split(path.sep).join('/');
  // 文件名来自调用方（客户端传的 name）：截断到 200 字符，否则一个几十 MB 的 name 能把这一行撑爆，
  // 列表接口与导出也跟着变大
  const displayName = String(name || fileName).slice(0, 200);
  let info;
  try {
    info = run(
      `INSERT INTO attachments (ledger_id, txn_id, user_id, kind, file_name, rel_path, mime, size, ai_status, created_at)
       VALUES (?,NULL,?,?,?,?,?,?,?,?)`,
      Number(ledgerId), Number(userId), kind, displayName, rel, mime, buf.length, aiStatus, nowStr()
    );
  } catch (e) {
    // 写库失败（锁超时、磁盘满）时把刚落盘的文件摘掉：没有 attachments 行的文件，清理任务按表扫不到、
    // 账本配额也按表算不到，只会一直占着磁盘直到把数据卷写满
    try { fs.unlinkSync(abs); } catch { /* 删不掉也不能盖掉原始错误 */ }
    throw e;
  }
  return { id: Number(info.lastInsertRowid), rel, url: webUrl(rel), size: buf.length, mime, file_name: displayName };
}

/**
 * 把附件关联到交易。
 * 数量一致时一一对应（一图一笔），否则全部挂到第一笔（一组图说明一笔账）。
 * @returns {Array<{image_id:number, txn_id:number}>}
 */
function linkImagesToTxns({ ledgerId, imageIds = [], txnIds = [], aiStatus = 'linked', allowSurplus = false }) {
  const ids = imageIds.map(Number).filter(Boolean);
  const txns = txnIds.map(Number).filter(Boolean);
  if (!ids.length || !txns.length) return [];
  // 图比流水多 = 有流水入库失败：原来把剩下的图全挂到第一笔成功的流水上，
  // 失败那几笔的图既丢了、也可能挂错账（对账 / 报销拿错凭证）。保持未关联，留给用户改好重试。
  // 例外：调用方确认「这一批没有失败、只是模型把多张图合并成更少的流水」（allowSurplus）时跳过这道守卫 ——
  // 这时全部挂到第一笔（下面 target = txns[0] 的分支），否则明明识别成功、账也记了，
  // 凭证却全留在未关联里等 30 天被连文件清掉。
  if (!allowSurplus) {
    if (ids.length > txns.length) return [];
  }
  const pairs = [];
  ids.forEach((aid, i) => {
    const target = txns.length === ids.length ? txns[i] : txns[0];
    // 只认真的更新到了的行：命中 0 行（图片属于别的账本、已被删、id 不存在）时不能算「已关联」，
    // 否则响应里说图片挂上了某笔流水，实际 txn_id 还是 NULL，30 天后被「未关联截图」清理掉。
    // 已经挂在别的流水上的图片不允许改挂（原来无条件覆盖：客户端能把 A 的截图挪到 B 上）；
    // 重放同一次关联（目标相同）照常成功，保持幂等。
    const updated = run(
      'UPDATE attachments SET txn_id = ?, ai_status = ? WHERE id = ? AND ledger_id = ? AND (txn_id IS NULL OR txn_id = ?)',
      target, aiStatus, aid, Number(ledgerId), target
    );
    if (updated.changes > 0) pairs.push({ image_id: aid, txn_id: target });
  });
  return pairs;
}

/** 批量查附件（按 txn_id 归组），供列表页显示「有几张图」 */
function listByTxnIds(txnIds = []) {
  const ids = txnIds.map(Number).filter(Boolean);
  const map = new Map();
  if (!ids.length) return map;
  const rows = all(
    `SELECT id, txn_id, file_name, rel_path, mime, size, ai_status, created_at
     FROM attachments WHERE txn_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`,
    ...ids
  );
  for (const r of rows) {
    r.url = webUrl(r.rel_path);
    const k = Number(r.txn_id);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return map;
}

/** 单笔交易的附件列表 */
function listByTxn(txnId) {
  return all(
    `SELECT id, txn_id, file_name, rel_path, mime, size, ai_status, created_at
     FROM attachments WHERE txn_id = ? ORDER BY id`,
    Number(txnId)
  ).map((r) => ({ ...r, url: webUrl(r.rel_path) }));
}

/**
 * 本账本里还没挂到任何流水上的截图（AI 取消掉的草稿、部分入库失败剩下的），最新的在前。
 * 编辑页据此列出「关联到这一笔」—— 原来这些截图在界面上没有任何办法挂到已有记录上，
 * 只能重新上传一份，30 天后它们还会被连文件清掉。
 */
function listUnlinked(ledgerId, limit = 12) {
  return all(
    `SELECT id, file_name, rel_path, mime, size, ai_status, created_at
     FROM attachments WHERE ledger_id = ? AND txn_id IS NULL AND kind = 'screenshot'
     ORDER BY id DESC LIMIT ?`,
    Number(ledgerId), Math.max(1, Math.min(50, Number(limit) || 12))
  ).map((r) => ({ ...r, url: webUrl(r.rel_path) }));
}

/** { txnId: count } —— 轻量，只数数量 */
function countByTxnIds(txnIds = []) {
  const ids = txnIds.map(Number).filter(Boolean);
  const map = new Map();
  if (!ids.length) return map;
  const rows = all(
    `SELECT txn_id, COUNT(*) AS c FROM attachments
     WHERE txn_id IN (${ids.map(() => '?').join(',')}) GROUP BY txn_id`,
    ...ids
  );
  for (const r of rows) map.set(Number(r.txn_id), Number(r.c));
  return map;
}

/** 给一批交易对象补 attachment_count 字段（原地修改，返回同一数组） */
function attachCounts(items = []) {
  const counts = countByTxnIds(items.map((t) => t && t.id));
  for (const t of items) {
    if (t && t.id != null) t.attachment_count = counts.get(Number(t.id)) || 0;
  }
  return items;
}

function getById(ledgerId, id) {
  const row = get('SELECT * FROM attachments WHERE id = ? AND ledger_id = ?', Number(id), Number(ledgerId));
  if (row) row.url = webUrl(row.rel_path);
  return row || null;
}

/** 取附件的磁盘路径（做目录穿越校验），文件不存在返回 null */
function resolveFile(ledgerId, id) {
  const row = getById(ledgerId, id);
  if (!row) return null;
  const root = path.resolve(uploadsRoot());
  const abs = path.resolve(root, String(row.rel_path));
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  if (!fs.existsSync(abs)) return null;
  return { abs, row };
}

/** 删除附件：先删行再删文件 */
/**
 * 用户主动删除的截图先挪进 uploads/.trash（保留 TRASH_KEEP_DAYS 天，由调度器清掉）：
 * 原来一次点击就 unlink，原图不可恢复（数据库备份里只有账目数据、不含图片）。
 * 系统清理（回滚本次请求的截图、清理未关联截图）不挪 —— 那些不是用户删的。
 */
const TRASH_DIR = '.trash';
const TRASH_KEEP_DAYS = 30;

/** 把相对路径对应的文件挪进 .trash（保留原目录结构）；挪不动（跨设备 / 被占用）返回 false，由调用方退回 unlink */
function moveToTrash(rel) {
  const root = path.resolve(uploadsRoot());
  const abs = path.resolve(root, String(rel));
  const dest = path.resolve(root, path.posix.join(TRASH_DIR, String(rel)));
  if (!abs.startsWith(root + path.sep) || !dest.startsWith(root + path.sep)) return false;
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(abs, dest);
    // rename 保留原 mtime：上传超过 30 天的截图一进回收站就会被 purgeTrash 判成「超过 30 天没动过」
    // 当场删掉 ——「误删可从 .trash 找回（留 30 天）」对老截图就是假的。30 天要从「删除时刻」起算。
    const now = new Date();
    fs.utimesSync(dest, now, now);
    return true;
  } catch { return false; }
}

/** 清掉 .trash 里超过 days 天没动过的文件，返回删掉的文件数 */
function purgeTrash(days = TRASH_KEEP_DAYS) {
  const dir = path.join(uploadsRoot(), TRASH_DIR);
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  let removed = 0;
  const walk = (d) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const abs = path.join(d, ent.name);
      if (ent.isDirectory()) { walk(abs); continue; }
      if (!ent.isFile()) continue;
      try {
        if (fs.statSync(abs).mtimeMs < cutoff) { fs.unlinkSync(abs); removed++; }
      } catch { /* 删不掉就留到下一轮 */ }
    }
  };
  walk(dir);
  return removed;
}

function removeById(ledgerId, id, { trash = false } = {}) {
  const row = get('SELECT * FROM attachments WHERE id = ? AND ledger_id = ?', Number(id), Number(ledgerId));
  if (!row) return false;
  // 顺序有讲究：原来先删文件再删行，删行抛错（SQLITE_BUSY / 磁盘满 / 外部持锁）会留下
  // 「行还在、文件没了」—— 页面显示裂图、2GB 配额继续被这一行占着、清理任务也不会再管它
  // （清理只挑 txn_id 为空的行）。先删行的话，删文件失败只留一个磁盘上的孤儿文件，不影响配额与页面。
  // 三个调用方（rollbackImages、清理未关联截图、单条删除路由）都不在事务里，可以直接这么改。
  run('DELETE FROM attachments WHERE id = ?', row.id);
  const root = path.resolve(uploadsRoot());
  const abs = path.resolve(root, String(row.rel_path));
  if (abs.startsWith(root + path.sep)) {
    // 用户主动删的先挪进 .trash（保留 30 天，误删可从 NAS 的 data/uploads/.trash 找回）；挪不动就照旧删
    if (!(trash && moveToTrash(row.rel_path))) {
      try { fs.unlinkSync(abs); } catch { /* 文件可能已被手工删除 */ }
    }
  }
  return true;
}

/**
 * 按流水批量摘掉附件：**只删库里的行并返回相对路径，磁盘文件由调用方在事务提交后再删**。
 * 不能在事务里用 removeById（先删文件再删行）：后续步骤抛错回滚时，会留下「行还在、文件没了」。
 * @param {number} ledgerId
 * @param {Array<number>} txnIds
 * @returns {string[]} 被摘掉的附件相对路径（相对 uploads 根目录）
 */
function detachByTxnIds(ledgerId, txnIds) {
  const ids = (txnIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0);
  if (!ids.length) return [];
  const ph = ids.map(() => '?').join(',');
  const rows = all(`SELECT id, rel_path FROM attachments WHERE ledger_id = ? AND txn_id IN (${ph})`, Number(ledgerId), ...ids);
  if (!rows.length) return [];
  run(`DELETE FROM attachments WHERE ledger_id = ? AND txn_id IN (${ph})`, Number(ledgerId), ...ids);
  return rows.map((r) => String(r.rel_path));
}

/** 删掉 uploads 下的一个相对路径文件（带目录穿越校验；文件本就不存在不算错） */
function unlinkRel(relPath) {
  const root = path.resolve(uploadsRoot());
  const abs = path.resolve(root, String(relPath));
  if (!abs.startsWith(root + path.sep)) return false;
  try { fs.unlinkSync(abs); return true; } catch { return false; }
}

/** uploads 目录占用（字节）。目录固定为 uploads 根目录，sub 只在递归时由 readdir 得到的子目录名拼接 */
function uploadsSize(sub = '') {
  const dir = path.join(uploadsRoot(), sub);
  let total = 0;
  try {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      // .trash 里是已删除、留待清理的截图：不占 2GB 配额
      if (f.isDirectory()) { if (f.name !== TRASH_DIR) total += uploadsSize(path.join(sub, f.name)); }
      else { try { total += fs.statSync(path.join(dir, f.name)).size; } catch { /* ignore */ } }
    }
  } catch { /* ignore */ }
  return total;
}

module.exports = {
  MIME_EXT, MAX_IMAGE_BYTES,
  ORPHAN_ATTACHMENT_DAYS, KEPT_ATTACHMENT_DAYS,
  uploadsRoot, webUrl, parseDataUrl, uploadsSize,
  signPath, verifyPath, signedUrl, serveUploads, SIGNED_URL_TTL_SEC,
  saveDataUrlImage, linkImagesToTxns,
  listByTxnIds, listByTxn, listUnlinked, countByTxnIds, attachCounts,
  getById, resolveFile, removeById, detachByTxnIds, unlinkRel,
  TRASH_DIR, TRASH_KEEP_DAYS, purgeTrash,
};
