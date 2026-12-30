'use strict';
/**
 * 家账簿 HomeLedger —— 服务端入口
 * 纯后端：Express + EJS 服务端渲染 + SQLite，零前端框架、零原生依赖
 */
// 日志出口（时间戳 / 级别 / 请求链路 ID）：必须排在所有 require 之前 —— 模块初始化时就可能打日志
const log = require('./src/lib/log');
log.install();

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

// 先加载 .env，再引入会读取环境变量的模块
require('./src/lib/env').loadEnvFile();

const express = require('express');
const session = require('express-session');

const db = require('./src/db');
const auth = require('./src/lib/auth');
const util = require('./src/lib/util');
const charts = require('./src/lib/charts');
const scheduler = require('./src/lib/scheduler');
const notifyRunner = require('./src/lib/notify/runner');
const attachments = require('./src/lib/attachments');

// PORT 启动时就校验：非法值原来会在 app.listen 同步抛 ERR_SOCKET_BAD_PORT，落进 uncaughtException 只打印裸堆栈，
// 拿不到下面 server.on('error') 那句「端口已被占用 / 没权限」的可操作提示。
const PORT = (() => {
  const raw = String(process.env.PORT || '5111').trim();
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    console.error(`[error] PORT 必须是 1–65535 的整数（收到「${raw}」），进程退出`);
    process.exit(1);
  }
  return n;
})();
const HOST = String(process.env.HOST || '0.0.0.0').trim() || '0.0.0.0';
const ROOT = __dirname;
const APP_VERSION = require('./package.json').version;

/** 布尔环境变量按白名单解析，避免把 "false" 当成真 */
const { envBool } = util;
// 没显式设 COOKIE_SECURE 时走 'auto'：只在 HTTPS 请求上给 Cookie 加 Secure。
// 公网走反代是 HTTPS（配合 TRUST_PROXY 才认得出 req.secure），局域网 http://<设备IP>:5111 直连不会被 Secure 卡住。
// 显式设了 true / false 就照设的来。
const COOKIE_SECURE = process.env.COOKIE_SECURE === undefined || process.env.COOKIE_SECURE === ''
  ? 'auto'
  : envBool('COOKIE_SECURE');

/** 静态资源缓存戳：应用版本 + 文件 mtime（36 进制），文件一改就变 */
/** 文件的 mtime（毫秒）；文件不存在按 0（原来直接返回 '0'，这里拆出来给 assetStampMax 复用） */
function assetMtimeMs(rel) {
  try {
    return require('node:fs').statSync(path.join(ROOT, 'public', rel)).mtimeMs;
  } catch (e) {
    return 0;
  }
}
function assetStamp(rel) {
  return Math.floor(assetMtimeMs(rel) / 1000).toString(36);
}
/** 多个文件共用一个版本戳时取 mtime 最大值：任一文件改了都要让缓存失效 */
function assetStampMax(rels) {
  return Math.floor(Math.max.apply(null, rels.map(assetMtimeMs)) / 1000).toString(36);
}

/* ---------------------------------- 初始化 --------------------------------- */

db.init();
// ALLOW_REGISTER 只在首次初始化时播种进库（src/db.js 的 seedSettings 只在该键不存在时写），
// 之后以「设置 → 站点设置」为准：运维在 .env 里改它不会有任何效果，这里把不一致说出来。
{
  const envRaw = String(process.env.ALLOW_REGISTER ?? '').trim();
  if (envRaw) {
    const want = envBool('ALLOW_REGISTER');
    const inDb = String(db.getSetting('site.allow_register', '')) === 'true';
    if (want !== inDb) {
      console.warn(`[warn] 环境变量 ALLOW_REGISTER=${envRaw} 不生效：它只在首次初始化时播种，现在以「设置 → 站点设置」里的「允许自助注册」为准（当前${inDb ? '允许' : '不允许'}）`);
    }
  }
}

ensureDbIdentity();

// 时区自检：TZ 写错（POSIX 风格如 CST-8、大小写错）时 Node 会静默当成 UTC，日界整体偏移且没有任何提示 ——
// 23:59 记一笔会落到另一天，周期账单 / 订阅补扣窗口、预算周期与所有「今天 / 明天」提醒全部错位。
// TZ 没设或写成空值（compose 不写死 TZ、交给 .env 时常见）同样会静默落到 UTC：原来要求 want 非空才告警，
// 恰好漏掉这一种。
{
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  const want = String(process.env.TZ || '').trim();
  if (!tz || tz === 'Etc/Unknown' || (tz === 'UTC' && !/^(UTC|Etc\/UTC|GMT|Z)$/i.test(want))) {
    console.warn(`[warn] 时区解析成了「${tz || '空'}」（TZ=${want || '未设'}）：记账的「今天」按 UTC 算，跨日会错位。请把 TZ 写成 IANA 名称（如 Asia/Shanghai）`);
  }
}
bootstrapAdmin();

/**
 * 库被换过没有（还原 / 手工覆盖 homeledger.db）。
 *
 * 还原后库里 attachments 回到备份时间点，备份之后上传的截图在库里没有行、mtime 又是上传时刻
 * （可能是一年前）—— 启动 3 秒后的第一轮孤儿清理会把它们删光。上传备份时会写 7 天宽限标记，
 * 但标记锚在「上传时刻」：隔了 7 天才真正完成还原、或者直接手工换库，标记就没有了。
 *
 * 两个身份各管一段，任一变化都重新给 7 天宽限：
 *   · db.instance_id —— 这台机器上的这个库实例，换机器 / 换源还原时变；
 *   · db.file_id     —— 这一份库文件，**任何**替换都会变（还原自己昨天的备份、手工拷 homeledger.db）。
 * 只靠 instance_id 不够：同一台机器的所有备份里它是同一个值，还原自己的旧备份不会触发宽限，
 * 而那恰恰是最常见的还原方式（原来的注释声称覆盖了「隔了 7 天才完成还原 / 手工换库」，实际只覆盖跨源）。
 * 整个目录一起还原（data/ 连同这两个文件）时两边同源，不会误判。
 */
function ensureDbIdentity() {
  try {
    const giveGrace = (why, swapped = true) => {
      const until = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      try {
        fs.writeFileSync(path.join(db.DATA_DIR, 'orphan-grace-until'), until.toISOString());
        console.warn(`[restore] 检测到数据库被替换（${why}）：孤儿截图清理宽限到 ${until.toISOString()}`);
      } catch (e) {
        console.error('[restore] 检测到数据库被替换，但写宽限标记失败：', e && e.message);
      }
      // 还原在**结果库**里不留任何痕迹（审计行写在被覆盖掉的那份里）：换库后的第一次启动往新库补一条，
      // 事后才能回答「这个库是什么时候被换过的」。全新安装（库里没有 id、磁盘上也没有记录）不算换库。
      if (swapped) {
        try {
          db.run(
            'INSERT INTO audit_logs (user_id, ledger_id, action, entity, entity_id, detail, ip, ua, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
            null, null, 'backup.restored', 'db', null,
            `检测到数据库被替换：${why}（孤儿截图清理宽限到 ${until.toISOString()}）`,
            null, null, db.nowStr()
          );
        } catch (e) {
          console.error('[restore] 写还原审计失败（不影响启动）：', e && e.message);
        }
      }
    };
    // 一段身份：key 存在设置表里、file 存在数据目录里；两边对不上就说明库被换过
    const check = (key, file, label) => {
      const idFile = path.join(db.DATA_DIR, file);
      const inDb = String(db.getSetting(key, '') || '');
      let onDisk = '';
      try { onDisk = fs.readFileSync(idFile, 'utf8').trim(); } catch { /* 第一次启动没有这个文件 */ }
      const write = (id) => { try { fs.writeFileSync(idFile, id); } catch { /* 写不进去就下次再说 */ } };
      if (!inDb) {
        // 库里没有这个 id：全新安装（数据目录里也没有记录）就照旧不给宽限 —— 新装没有孤儿要清，
        // 给了反而让首周的孤儿清理整个停摆。数据目录里**有**记录而库里没有，说明库被换成了一份早于身份标记的备份，
        // 这时按安全侧给一次宽限（不给的话备份之后上传的截图会在启动 3 秒后被清光）。
        const fresh = crypto.randomUUID();
        db.setSetting(key, fresh);
        const hadOnDisk = !!onDisk;
        write(fresh);
        if (hadOnDisk) giveGrace(`${label} 库里没有（老库 / 只拷了单文件）`, true);
        return;
      }
      if (!onDisk) {
        // 库里有 id、数据目录里却没有对应记录：只拷了 homeledger.db，或记录文件被删。同样判不出来，给宽限。
        write(inDb);
        giveGrace(`${label} 在数据目录里没有对应记录`, true);
        return;
      }
      if (onDisk === inDb) return;
      write(inDb);
      giveGrace(`${label} ${onDisk.slice(0, 8)} → ${inDb.slice(0, 8)}`);
    };
    check('db.instance_id', 'db-instance-id', '实例 id');
    check('db.file_id', 'db-file-id', '库文件 id');
  } catch (e) {
    // 校验本身失败（库读不了 / 没有 settings 表）绝不能挡住启动
    console.error('[restore] 库身份校验失败（不影响启动）：', e && e.message);
  }
}

/**
 * 首次启动且库中无任何用户时，按环境变量自动创建管理员。
 * 没有配置 ADMIN_USER / ADMIN_PASSWORD 时不创建任何账号：页面会引导进入 /setup 完成初始化。
 * 不内置默认口令——固定口令 + 开放注册等于把账本送人
 */
function bootstrapAdmin() {
  const c = db.get('SELECT COUNT(*) AS c FROM users');
  if (Number(c?.c || 0) > 0) return;
  const username = String(process.env.ADMIN_USER || '').trim();
  const password = String(process.env.ADMIN_PASSWORD || '');
  if (!username || !password) {
    console.log('');
    console.log('  ℹ️  还没有任何用户：打开页面按提示完成初始化（设置管理员账号）');
    console.log('     也可以设置环境变量 ADMIN_USER / ADMIN_PASSWORD 后重启，自动创建管理员');
    console.log('');
    return;
  }
  if (password.length < 8) console.warn('  ⚠️  ADMIN_PASSWORD 少于 8 位，建议换更强的密码');
  // 建用户与建默认账本同生共死：原来两步各自提交，中途失败会留下「管理员存在但没有账本」的孤儿。
  // createDefaultLedger 自带 tx，嵌套时是 SAVEPOINT。
  db.tx(() => {
    const info = db.run(
      'INSERT INTO users (username, password_hash, display_name, avatar_color, is_admin, created_at) VALUES (?,?,?,?,1,?)',
      username, auth.hashPassword(password), username, util.colorFor(username), db.nowStr()
    );
    db.createDefaultLedger(info.lastInsertRowid, username);
  });
  console.log('');
  console.log('  ✅ 已为你创建初始管理员账号');
  console.log(`     用户名：${username}`);
  console.log('     密码为 ADMIN_PASSWORD 的值（出于安全考虑不打印），请登录后立即修改');
  console.log('');
}

/**
 * 会话签名密钥：优先用环境变量 SESSION_SECRET；
 * 没配就生成一段随机密钥存进设置表——不内置固定密钥，否则所有部署共用同一把钥匙
 */
function sessionSecret() {
  const fromEnv = String(process.env.SESSION_SECRET || '').trim();
  if (fromEnv) {
    if (fromEnv.length < 32) console.warn('  ⚠️  SESSION_SECRET 少于 32 位，建议用 `openssl rand -hex 32` 重新生成');
    return fromEnv;
  }
  let s = String(db.getSetting('session.secret', '') || '');
  if (s.length < 32) {
    s = crypto.randomBytes(32).toString('hex');
    db.setSetting('session.secret', s);
  }
  return s;
}

/* ---------------------------------- 应用 ---------------------------------- */

const app = express();
app.disable('x-powered-by');

// 反向代理：默认不信任 X-Forwarded-For（否则登录限流可被伪造的请求头绕过）。
// 前面有 Nginx / Traefik 等反代时设置 TRUST_PROXY=1（跳数）或 loopback / 网段
const TRUST_PROXY = String(process.env.TRUST_PROXY || 'false').trim();
/**
 * 纯数字 = 信任的跳数（1 表示只信任最近一层代理，伪造的 X-Forwarded-For 会被忽略）；
 * true/yes/on = 信任全部跳数（取 XFF 最左值，可被伪造）；其余按 express 的写法透传（loopback / 网段）。
 * 早先把 "1" 当成布尔真，等于让任何直连客户端都能用伪造的 XFF 绕过登录限流。
 */
function parseTrustProxy(v) {
  if (/^\d+$/.test(v)) return Number(v);
  if (['true', 'yes', 'on'].includes(v.toLowerCase())) return true;
  return v === '' || v.toLowerCase() === 'false' ? false : v;
}
app.set('trust proxy', parseTrustProxy(TRUST_PROXY));
app.set('view engine', 'ejs');
app.set('views', path.join(ROOT, 'src', 'views'));

// 请求链路 ID：生成（或透传上游的 X-Request-Id），响应头回给调用方，日志里每一行都带上。
// 用户报障时把 X-Request-Id 给我们，就能把这个请求的所有日志行串起来（并发时靠时间 + 路径是猜不出来的）。
// 放在最前面：连请求体解析失败、限流拒绝这种最早失败的请求也要有 rid。
app.use((req, res, next) => {
  const incoming = String(req.headers['x-request-id'] || '').trim();
  // 只接受干净的短串：上游传进来的可能是任意文本，带换行就能伪造日志行
  const rid = /^[A-Za-z0-9._-]{1,64}$/.test(incoming) ? incoming : crypto.randomBytes(8).toString('hex');
  req.rid = rid;
  res.setHeader('X-Request-Id', rid);
  log.withRequest({ rid }, next);
});

// 截图 / 账单接口要收 base64 图片（最多 6 张 × 8MB ≈ 64MB），但这么大的请求体只对已通过鉴权的请求解析：
// 挂在全局的话，不带令牌 / 未登录的请求也会被完整读入并解析之后才被拒，而限流在鉴权之后，拦不住
// （实测无令牌 8 个 60MB 并发就能把进程内存推到 1.2GB）。所以：
//   · 全局解析器只给 4MB —— 够普通表单与 2MB 头像（base64 后约 2.7MB），匿名能打进内存的包体从 30MB 降到 4MB；
//   · 真正要收大包体的路径各自在**鉴权之后**挂自己的解析器（见各路由）：AI 对话与语音、开放 API、
//     备份恢复、账单导入预览（文件最大 20MB，base64 后约 27MB）。
// 整个 /api/open 都算在内：开放 API 只认 Bearer 令牌，鉴权前读包体等于把解析器开放给匿名调用方，
// 而 /api/open 下除四个大包体端点外的路由只需要 1MB（批量记账最多 200 笔）。
// /backup/restore 同理：恢复的库 base64 后可达数十 MB，全局 4MB 会直接 413（能备份不能恢复）。
// （早先还有 ai/scan 分支，全站没有这个路由，已删。）
// transactions/<id>/attachments：给已有流水补挂截图（单张 8MB、base64 后约 11MB），全局 4MB 会直接 413
const SKIP_GLOBAL_BODY = /^\/(?:api\/ai\/chat|api\/ai\/asr(?:\/.*)?|api\/open(?:\/.*)?|backup\/restore|api\/import\/preview|transactions\/\d+\/attachments)\/?$/i;
const skipGlobalBody = (req) => SKIP_GLOBAL_BODY.test(req.path);
const urlencodedParser = express.urlencoded({ extended: false, limit: '4mb' });
const jsonParser = express.json({ limit: '4mb' });

// 登录 / 注册 / 初始化是匿名入口，只收几个表单字段：单独挂 64KB 的解析器。
// 全局解析器排在鉴权与限流之前，匿名请求也能把 4MB 读进内存解析完才被拒。
const ANON_BODY_PATHS = /^\/(?:login|register|setup)\/?$/i;
const smallUrlencoded = express.urlencoded({ extended: false, limit: '64kb' });
const smallJson = express.json({ limit: '64kb' });
const parseBody = (small, big) => (req, res, next) => {
  if (ANON_BODY_PATHS.test(req.path)) return small(req, res, next);
  return skipGlobalBody(req) ? next() : big(req, res, next);
};
// 全局解析器排在鉴权与限流之前，匿名请求也能把 4MB 读进内存解析完才被拒：没有并发上限的话，
// 几十个并发 4MB POST（每个峰值 20–40MB V8 堆）就能越过 mem_limit 1g 把进程 OOM kill，
// 而 restart: unless-stopped 拉起来又能再打 —— 崩溃循环期间所有用户请求中断、正在写的导入 / 还原事务丢失。
// 只给「带包体的请求」发名额（静态资源与 GET 页面不受影响），满了直接 503。
const bodyInflight = require('./src/lib/ratelimit').inflight(8, '请求太集中，请稍后重试');
app.use((req, res, next) => {
  const hasBody = Number(req.headers['content-length'] || 0) > 0 || !!req.headers['transfer-encoding'];
  return hasBody ? bodyInflight(req, res, next) : next();
});
app.use(parseBody(smallUrlencoded, urlencodedParser));
app.use(parseBody(smallJson, jsonParser));

// 安全响应头。不设 X-Frame-Options / frame-ancestors：飞牛桌面需要把应用内嵌进 iframe；
// 跨站 iframe 拿不到 SameSite=Lax 的会话 Cookie，登录态不会被点击劫持。
// CSP 用每请求生成的 nonce：视图里有 19 处内联 <script> 与 jsonForScript 注入的数据脚本，
// 用 'unsafe-inline' 等于把这层防护整个关掉，所以内联 <script> 在模板里自带 nonce="<%= cspNonce %>"
//（渲染出口**不能**自动补 —— 那样被注入的脚本也会被补上，等于不拦）。
//   · 不写 script-src-attr：模板里的内联 onclick / onchange 已全部改成 app.js 按 data 属性绑定；
//   · style-src 放开 'unsafe-inline'：模板里大量内联 style 属性；
//   · img-src 带 data: / blob:：截图与头像预览、favicon 的 data: SVG；
//   · 不写 frame-ancestors：显式写 * 会把 file: / 自定义 scheme 的宿主（如桌面端 WebView）排除在外，
//     干脆不限制，与不设 X-Frame-Options 的取舍保持一致。
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  if (COOKIE_SECURE === true || (COOKIE_SECURE === 'auto' && req.secure)) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
  const nonce = crypto.randomBytes(16).toString('base64');
  res.locals.cspNonce = nonce;
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    // 内联 <script> 靠模板里写的 nonce="<%= cspNonce %>" 放行（视图里共 19 个，数字会漂：以 test:static 的扫描为准），
    // 所以被注入的内联脚本拿不到 nonce、会被浏览器拦下 —— 这才是 CSP 对内联 XSS 的真正闭环。
    // ⚠️ 别再回到「渲染出口自动补 nonce」：那样注入的脚本也会被补上，等于不拦。
    `script-src 'self' 'nonce-${nonce}'`,
    // 不写 script-src-attr：模板里的内联 onclick / onchange 已全部改成 app.js 按 data 属性绑定
    // （data-go-back / data-auto-submit），新增内联事件处理器会被这条 CSP 拦掉
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; '));
  next();
});

app.use('/static', express.static(path.join(ROOT, 'public'), { maxAge: '7d' }));
// Service Worker 必须挂在根路径：放在 /static 下的话作用域只覆盖 /static/，兜不住整页导航。
// 它只做「断网时给一个说明页」，不缓存任何页面与接口（见 public/sw.js）。
app.get('/sw.js', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(ROOT, 'public', 'sw.js'));
});

// 探活要真的碰一下数据库：库坏了还一直回 200，监控永远不会报警。
// 必须排在下面读库的全局中间件（会话、站点设置）之前：库坏了它们会先抛错，这里就回不到 503 而变成 500
let lastHealthzLogAt = 0;
app.get('/healthz', (req, res) => {
  try {
    db.get('SELECT 1 AS ok FROM settings LIMIT 1');
    // 库文件本身不可写（权限被改、挂载成只读）时读操作照样成功，但一记账就炸：
    // 探针只查权限位、不去抢写锁 —— 导入这类长写持有写锁时，抢锁会把健康检查拖成超时。
    fs.accessSync(db.DB_FILE, fs.constants.W_OK);
    // 截图目录不可写（磁盘满、挂载掉线）时服务照样起得来，但一记账就炸：探针要提前发现。
    // 目录不存在（首次启动还没建）不算故障。
    const uploads = path.join(db.DATA_DIR, 'uploads');
    if (fs.existsSync(uploads)) {
      // 权限位够不代表有空间：accessSync 只回答「能不能写」，磁盘满（ENOSPC）照样放行 ——
      // 而磁盘满时服务照样起得来、/healthz 也通，一记账才炸。真正写一个临时文件再删掉，
      // 只读挂载 / 磁盘满 / 配额用尽都会在这里暴露。文件名带随机后缀：Docker HEALTHCHECK、
      // 部署探测与外部监控可能并发打这个端点。
      const probe = path.join(uploads, `.healthz-${crypto.randomBytes(4).toString('hex')}`);
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
    }
    // checks 只给运维看（HTTP 状态仍是 200，Docker 不会把容器判成不健康）：模型熔断中、还剩几秒，
    // 外部监控与 `curl /healthz` 都能看到 —— 原来熔断状态是模块私有变量，界面上与日志里都查不到。
    // disk：数据目录剩余空间百分比。写临时文件只能发现「已经写不进去」，剩多少要靠外部监控提前告警
    //（导入 / 还原 / 备份都会整库拷贝，磁盘满会让全站不可写）。
    let disk = null;
    try {
      const st = fs.statfsSync(db.DATA_DIR);
      disk = { freePct: Math.round((Number(st.bavail) / Number(st.blocks)) * 100) };
    } catch { /* 老版本 Node 或不支持的文件系统：不给这一项，不影响探活 */ }
    res.json({ ok: true, app: 'homeledger', time: db.nowStr(), checks: { ai: require('./src/lib/ai').breakerState(), tz: Intl.DateTimeFormat().resolvedOptions().timeZone || '', fk: db.fkMigrationState(), disk } });
  } catch (e) {
    // 探活失败要留痕：外部监控只看到 503，运维得知道是磁盘满、权限还是库坏了（只记 code + message，不记路径）。
    // Docker HEALTHCHECK 每 30 秒打一次：同一分钟内只记一条，别把日志刷满。
    const now = Date.now();
    if (now - lastHealthzLogAt > 60000) {
      lastHealthzLogAt = now;
      console.error('[healthz] 探活失败：', e && e.code ? e.code : '', e && e.message ? e.message : e);
    }
    res.status(503).json({ ok: false, error: 'database or storage unavailable' });
  }
});

// 匿名 CSRF 令牌与会话共用同一把签名密钥，Cookie 的 Secure 属性也与会话 Cookie 保持一致
const SESSION_SECRET = sessionSecret();
auth.configureCsrf({ secret: SESSION_SECRET, secure: COOKIE_SECURE });

app.use(
  session({
    name: 'hl.sid',
    store: new auth.SqliteSessionStore(),
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: COOKIE_SECURE,
      maxAge: 30 * 24 * 60 * 60 * 1000,
    },
  })
);

// 'auto' 时按**每个请求**重算 Secure：express-session 只在新建会话时解析 'auto'（store.generate），
// 已存在的会话会把库里持久化的 cookie.secure 原样带回来（Store.createSession）—— 先在
// http://<设备IP>:5111 直连登录过的人，之后走 HTTPS 也一直拿不到 Secure（rolling 每次响应都重发 Cookie，
// 用的就是那个旧值）。只在值不一致时才改，避免每次请求都把会话标记成「已修改」多写一次库。
if (COOKIE_SECURE === 'auto') {
  app.use((req, res, next) => {
    const want = !!req.secure;
    if (req.session && req.session.cookie && req.session.cookie.secure !== want) req.session.cookie.secure = want;
    next();
  });
}

// 访问日志：一次请求一行，够排查「哪个请求慢 / 哪个失败 / 客户端是不是中途断了」。
// 放在 session 之后：健康探针、静态资源、截图在前面就返回了，不会进来刷屏。
// 只记路径不记查询串 —— 搜索词与筛选条件是用户隐私，不进日志。
app.use((req, res, next) => {
  const t0 = Date.now();
  let logged = false;
  const log = (outcome) => {
    if (logged) return;
    logged = true;
    const uid = req.session?.userId || req.openAuth?.userId;
    console.log(`[http] ${req.method} ${req.path} ${outcome} ${Date.now() - t0}ms ${uid ? `uid=${uid}` : 'anon'}`);
  };
  res.on('finish', () => log(String(res.statusCode)));
  // 客户端中途断开（上传大账单时关页面、导入提交后断网）不会触发 finish：单独记一笔
  res.on('close', () => log(res.writableFinished ? String(res.statusCode) : 'aborted'));
  next();
});

// 账单截图与头像：需登录且属于该账本，或带有效签名（开放 API 下发的临时链接）
app.use('/uploads', attachments.serveUploads);

/* --------------------------------- 全局上下文 -------------------------------- */

app.use((req, res, next) => {
  // 一次性提示消息：只在**接受 HTML 的 GET** 上消费。原来任何请求都会读走并删掉它 —— 表单 POST 之后的 302
  // 与随后的 GET 之间只要夹一个后台 XHR（语音分片每 250ms、ASR 轮询每 2s），提示就被吃掉了，
  // 用户以为操作没生效。
  // 只排除明确要 JSON / SSE 的请求：测试与 curl 不带 Accept，也要能消费提示。
  const isXhr = /application\/json|text\/event-stream/.test(String(req.headers.accept || ''));
  const wantsHtml = req.method === 'GET' && !isXhr;
  if (wantsHtml && req.session?.flash) {
    res.locals.flash = req.session.flash;
    delete req.session.flash;
  } else {
    res.locals.flash = null;
  }
  auth.context(req, res, next);
});

app.use((req, res, next) => {
  // 静态资源版本参数 = 应用版本 + 文件修改时间。
  // 只用应用版本会在"版本没变但文件改了"时继续命中浏览器缓存（换头像按钮无反应就是这个问题），
  // 拼上 mtime 后任何一次文件改动都会自动失效旧缓存。
  res.locals.assetV = {
    css: APP_VERSION + '-' + assetStamp('css/app.css'),
    js: APP_VERSION + '-' + assetStamp('js/app.js'),
    // assistant.js 也要带版本参数：静态资源有 7 天缓存，不带的话改完助手脚本后
    // 浏览器与 APK 的 WebView 会继续跑旧版（转账草稿缺转入账户这类修复要等缓存过期才生效）
    assistant: APP_VERSION + '-' + assetStamp('js/assistant.js'),
    // 清单与图标原来漏在版本戳名单外：改了 manifest / 换图标要等 7 天缓存过期才生效（已装的 PWA 与壳里的 WebView 都一样）
    manifest: APP_VERSION + '-' + assetStamp('manifest.webmanifest'),
    // 图标单独一个戳：原来跟 manifest 共用，只换图标文件（manifest 没动）时缓存不会失效
    icons: APP_VERSION + '-' + assetStampMax(['icons/icon-512.png', 'icons/apple-touch-icon.png']),
  };
  res.locals.helpers = util;
  res.locals.charts = charts;
  res.locals.TXN_TYPES = db.TXN_TYPES;
  res.locals.ACCOUNT_TYPES = db.ACCOUNT_TYPES;
  res.locals.ACCOUNT_TYPE_MAP = db.ACCOUNT_TYPE_MAP;
  res.locals.ROLE_LABEL = auth.ROLE_LABEL;
  res.locals.canWrite = auth.canWrite;
  res.locals.canManage = auth.canManage;
  res.locals.siteName = db.getSetting('site.name', '家账簿');
  res.locals.baseCurrency = db.getSetting('site.currency', 'CNY');
  // 前端的 AI 请求超时跟着它走：写死 90 秒的话，设置页调到 120 秒后服务端还没超时前端就先放弃了
  // 与 src/lib/ai.js 的 [5000, 120000] 夹取同一套：手工改库把 ai.timeout_ms 设成负数时，
  // 前端超时会变成「负数 × 2 + 15 秒」，必然比服务端先 abort
  res.locals.aiTimeoutMs = Math.min(120000, Math.max(5000, Number(db.getSetting('ai.timeout_ms', 90000)) || 90000));
  res.locals.today = db.todayStr();
  res.locals.activeNav = '';
  const aiLib = require('./src/lib/ai');
  res.locals.aiUsable = aiLib.isAiUsable();
  // 配置齐全但总开关关着：面板角标要说「已关闭」而不是「未配置」，否则用户以为要去配模型。
  // 名字不能叫 aiReady：dashboard.js 给总览渲染时自己传了同名变量（值是 isAiUsable()），会把这里覆盖掉
  res.locals.aiConfigured = aiLib.isAiReady();
  next();
});

/**
 * 零依赖布局机制：视图先渲染成 body，再套进 layout.ejs
 * （传 { layout: false } 可关闭；传 { layout: 'layout-blank' } 换壳）
 */
app.use((req, res, next) => {
  const rawRender = res.render.bind(res);
  res.render = function render(view, options, cb) {
    if (typeof options === 'function') { cb = options; options = {}; }
    const opts = options || {};
    const layout = opts.layout === undefined ? 'layout' : opts.layout;
    const done = (html) => {
      if (cb) return cb(null, html);
      res.send(html);
    };
    if (!layout) {
      return rawRender(view, opts, (err, html) => (err ? (cb ? cb(err) : next(err)) : done(html)));
    }
    rawRender(view, opts, (err, html) => {
      if (err) return cb ? cb(err) : next(err);
      rawRender(layout, { ...opts, body: html }, (err2, full) => {
        if (err2) return cb ? cb(err2) : next(err2);
        done(full);
      });
    });
  };
  next();
});

/** 开放 API（小龙虾等外部工具）：Bearer 令牌鉴权，不走会话与 CSRF，需在 csrfProtect 之前挂载 */
app.use('/api/open', require('./src/routes/openapi'));

app.use(auth.csrfProtect);

/** 通用：注入提示消息 */
app.use((req, res, next) => {
  // fields：出错的表单字段名（逗号分隔）。重定向后的页面据此把那个输入框标给读屏（见 app.js 的 initAriaInvalid）
  res.flash = (type, message, fields = '') => {
    if (req.session) req.session.flash = { type, message, fields: String(fields || '') };
  };
  next();
});

/** 首次运行且无用户 → 强制进入初始化 */
app.use((req, res, next) => {
  const hasUser = Number(db.get('SELECT COUNT(*) AS c FROM users')?.c || 0) > 0;
  if (!hasUser && !['/setup', '/healthz'].includes(req.path) && !req.path.startsWith('/static')) {
    return res.redirect('/setup');
  }
  next();
});

/* ---------------------------------- 路由 ---------------------------------- */

app.use('/', require('./src/routes/auth'));
app.use('/', require('./src/routes/dashboard'));
app.use('/transactions', require('./src/routes/transactions'));
app.use('/', require('./src/routes/accounts'));
app.use('/', require('./src/routes/planning'));
app.use('/', require('./src/routes/subscriptions'));
app.use('/', require('./src/routes/ai'));
app.use('/', require('./src/routes/reports'));
// 恢复库文件：base64 后可达数十 MB，全局 4MB 上限会让大库直接 413（能备份不能恢复）——
// 所以 /backup/restore 在上面的 SKIP_GLOBAL_BODY 里，64MB 的解析器由 src/routes/admin.js 那条路由自己挂
// （排在鉴权之后，匿名请求碰不到它）。这里不再重复注册同名路由。
app.use('/', require('./src/routes/admin'));
app.use('/', require('./src/routes/notify'));
app.use('/', require('./src/routes/about'));

/* --------------------------------- 错误处理 -------------------------------- */

app.use((req, res) => {
  res.status(404).render('error', { title: '页面不存在', message: `找不到 ${req.path}，可能是链接已失效。` });
});

app.use((err, req, res, _next) => {
  // 响应已经开始（如 sendFile 中断）时再写状态码会抛 ERR_HTTP_HEADERS_SENT，交回 Express 默认处理
  if (res.headersSent) return _next(err);
  // 请求体解析失败 / 超限是客户端错误：回 400 / 413；解析失败不把原始请求体打进日志（未鉴权的请求也能刷日志）
  // 只记路径不记查询串：附件是签名 URL（?s=…&e=…），那串本身就是访问凭证，不能落进日志
  // JSON 响应都带 code + retryable：调用方（智能体 / 脚本）要能按这两个字段判断值不值得原样重试
  if (err && err.type === 'entity.parse.failed') {
    // 只记类型，不记 err.message：V8 的 JSON 解析错误会把出错位置前后的输入片段原样带出来 ——
    // 实测 body `{"password":hunter2}` 的错误消息里就有 `"password":hunter2`（口令明文进日志），
    // 片段里的换行还能伪造日志行。body-parser 的 err.body 是完整请求体，更不能打。
    console.warn('[warn] 请求体无法解析:', req.method, req.path, 'type=' + err.type);
    return res.status(400).json({ ok: false, code: 'invalid_request', retryable: false, error: '请求体不是合法的 JSON' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, code: 'payload_too_large', retryable: false, error: '请求体过大' });
  }
  // body-parser 家族还有几类客户端错误（charset / encoding 不支持、请求体长度对不上、verify 失败）：
  // 原来它们落进下面的 500 分支 —— 状态码错、每次都打完整堆栈（匿名扫描器刷一次就能灌日志）。
  // 客户端中途断开（request.aborted）没有响应可写，直接收掉连接。
  const errType = err && err.type;
  if (errType === 'request.aborted') return res.destroy();
  // parameters.too.many：urlencoded 的 parameterLimit（默认 1000 个字段）被超过 —— 也是客户端错误
  if (typeof errType === 'string' && /^(?:charset|encoding|entity\.verify|request|parameters)\./.test(errType)) {
    const status = [413, 415].includes(Number(err.status)) ? Number(err.status) : 400;
    const tooMany = errType.startsWith('parameters.');
    console.warn('[warn] 请求无法处理:', req.method, req.path, 'type=' + errType);
    return res.status(status).json({
      ok: false, code: tooMany ? 'payload_too_large' : 'invalid_request', retryable: false,
      error: tooMany ? '表单字段太多（超过 1000 个），请减少后重试' : '请求无法处理（编码或格式不受支持）',
    });
  }
  // 完整错误只进服务端日志；对外统一给通用提示，避免泄露路径、SQL 片段等内部信息。
  // 带上方法 / 路径 / 用户 / 账本：只有堆栈时，并发的 500 完全无法归因
  console.error('[error]', req.method, req.path,
    'uid=' + (req.session ? req.session.userId : '-'),
    'ledger=' + (res.locals && res.locals.ledger ? res.locals.ledger.id : '-'), err);
  const message = '服务器内部错误，请稍后重试';
  if ((req.headers.accept || '').includes('application/json') || req.xhr) {
    return res.status(500).json({ ok: false, code: 'internal_error', retryable: true, error: message });
  }
  // 请求若在 locals / 布局包装装上之前就挂了，res.render 还是原始的：直接渲染 error 只会吐出一张
  // 没有 <html>、没有 CSS、没有导航的裸卡片。给一份自带的最小页面。
  if (!res.locals || res.locals.assetV === undefined) {
    return res.status(500).type('html').send('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
      + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>出错了</title></head>'
      + '<body style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:0 auto;padding:40px">'
      + '<h1 style="font-size:20px;margin:0 0 8px">出错了</h1><p>服务器内部错误，请稍后重试。</p>'
      + '<p><a href="/">回到总览</a></p></body></html>');
  }
  res.status(500).render('error', { title: '出错了', message });
});

/* ---------------------------------- 启动 ---------------------------------- */

// 兜底：还有 async 路径没走 asyncRoute 时，别让一次数据库抖动把整个服务带走
// （进程退出会让容器重启、在途请求全部断开，而这类错误往往只是瞬时的）。
// 前缀不写 [fatal]：进程不会退出，写 [fatal] 会让告警以为服务要死；真连续刷屏本身就是信号。
process.on('unhandledRejection', (e) => {
  console.error('[unhandled-rejection] 未处理的 Promise rejection：', e);
});
// 同步抛错没有处理器时 Node 默认打印堆栈后以退出码 1 结束（fail fast，容器 restart 拉起）。
// 这里显式接管只是为了让退出前的最后一行带上时间戳与统一前缀；
// 注意注册处理器后进程不会自动退出，必须显式 exit。
process.on('uncaughtException', (e) => {
  console.error('[fatal] 未捕获的同步异常，进程退出：', e);
  process.exit(1);
});

const server = app.listen(PORT, HOST, () => {
  const name = db.getSetting('site.name', '家账簿');
  console.log('');
  console.log(`  📒 ${name} 已启动`);
  console.log(`     本机访问：http://localhost:${PORT}`);
  console.log(`     局域网/ NAS 访问：http://<设备IP>:${PORT}`);
  console.log(`     数据目录：${db.DATA_DIR}`);
  console.log('');
});
// 监听失败（端口被占 / 没权限）原来走 Node 默认的 uncaught exception：进程带一段堆栈退出，
// 容器 restart: unless-stopped 进崩溃循环，日志里看不出是端口还是权限。给可操作的提示再退出。
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`[fatal] 端口 ${PORT} 已被占用：请先停掉占着它的进程，或改 PORT 环境变量后重启`);
  } else if (e && e.code === 'EACCES') {
    console.error(`[fatal] 没有权限监听 ${HOST}:${PORT}（1024 以下的端口需要特权用户）`);
  } else {
    console.error('[fatal] 服务启动失败：', e && e.message ? e.message : e);
  }
  process.exit(1);
});

// 账单小结挂在同一个调度上（每 30 分钟检查一次是否到点）；它要发网络请求，是异步的，失败只记日志
scheduler.initScheduler({ extra: [() => notifyRunner.runDueDigests()] });

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log('\n正在关闭服务…');
    // 在途的账单小结给 4 秒收尾：进程在「已占位、渠道已经发出」之间被杀时，这一期会永久停在 sending
    // （调度判 done，不再重试也不通知）。超时也照常退出，不拖住部署
    const drain = notifyRunner.waitIdle(4000).catch(() => {});
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      try { db.db.close(); } catch { /* ignore */ }
      process.exit(0);
    };
    server.close(() => { drain.then(finish); });
    // 兜底退出：compose 没配 stop_grace_period 时 docker 默认 10 秒后 SIGKILL，这里留 9 秒给在途请求
    // （备份恢复、导入提交、AI 识别都可能跑几十秒）与关库；原来 3 秒就把它们腰斩了。
    // 兜底里也要关库：直接 exit 的话 SQLite 不做 checkpoint，-wal / -shm 留在盘上（数据不丢，但 WAL 不会截断）
    setTimeout(() => { drain.then(finish); }, 9000).unref?.();
  });
}

module.exports = app;
