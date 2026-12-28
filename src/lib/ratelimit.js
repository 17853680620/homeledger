'use strict';
/**
 * 进程内固定窗口限流。
 * 只挡「跑飞的脚本 / 泄露的令牌」这类洪水：家用与聊天机器人远碰不到上限，超了返回 429。
 * shortcut: 单进程内存计数，多实例部署时各算各的；真要多实例再换 Redis
 */
const buckets = new Map(); // key -> { count, resetAt }

/**
 * 记一次请求，返回是否放行
 * @param {string} key 计数键（令牌 id / 用户 id）
 * @param {number} max 窗口内允许的次数
 * @param {number} windowMs 窗口长度（毫秒）
 */
function hit(key, max, windowMs) {
  const now = Date.now();
  let rec = buckets.get(key);
  if (!rec || rec.resetAt <= now) {
    rec = { count: 0, resetAt: now + windowMs };
    buckets.set(key, rec);
  }
  rec.count += 1;
  return rec.count <= max;
}

/**
 * 生成一个按 key 限流的中间件
 * @param {{key:(req:object)=>string, max:number, windowMs:number, message:string}} o
 */
function middleware({ key, max, windowMs, message }) {
  return (req, res, next) => {
    const k = key(req);
    if (hit(k, max, windowMs)) return next();
    // 429 留痕：否则运维只能在访问日志里数 429，看不出是哪个桶、谁触发的（跑飞的脚本 / 泄露的令牌）
    console.warn(`[limit] 429 限流 bucket=${k} 上限=${max}/${Math.round(windowMs / 1000)}s`);
    // 带 code + retryable：调用方（智能体）要能按这两个字段判断「值不值得原样重试」
    return res.status(429).json({ ok: false, code: 'rate_limited', retryable: true, error: message });
  };
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
}, 5 * 60 * 1000).unref?.();

/**
 * AI 接口（识别 / 试连 / 拉模型列表）共用：按登录用户计数，模型调用要花钱、截图要落盘。
 * 「边说边出字」的累积上传（?live=1）单独一桶：它每 15 秒最多 7 次，和识别 / 确认共用一个桶的话，
 * 一分钟说七八句就把额度烧光，随后截图识别和「确认记入」都拿 429。
 */
const aiLimit = middleware({
  key: (req) => (req.query && req.query.live === '1'
    ? `ai-live:${req.session?.userId || req.ip}`
    : `ai:${req.session?.userId || req.ip}`),
  max: 60,
  windowMs: 60 * 1000,
  message: '操作太频繁了，请稍后再试',
});

/** 语音流式分片：按住说话时每 250ms 一段，比普通 AI 接口密得多，单独给一档（按 4 段/秒 × 60 秒留足余量） */
const asrStreamLimit = middleware({
  key: (req) => `asr-stream:${req.session?.userId || req.ip}`,
  max: 600,
  windowMs: 60 * 1000,
  message: '语音数据太频繁，请稍后再试',
});

/**
 * 匿名入口（登录 / 注册 / 初始化）的洪水闸门：按来源 IP 的固定窗口计数，必须挂在这些路由的最前面。
 * 它们的共同点是未认证就能触发一次 scrypt（N=16384，约 16MB 内存 + 数十毫秒），解析包体与鉴权都拦不住洪水。
 * 家庭自用 30 次/分钟绰绰有余；「猜密码」仍由 auth.js 里按「IP + 用户名」的锁定负责，两者不互相替代。
 * 单独导出 key 与阈值（而不是中间件）：超限时要渲染对应页面而不是回 JSON，由路由自己决定怎么拒。
 */
const anonFlood = { max: 30, windowMs: 60 * 1000 };
// 按路径分桶：登录 / 注册 / 初始化各算各的。共用一个桶的话，任意匿名者连发 30 次登录
// 就能让全站的注册与初始化一起被拒（不需要知道任何用户名）
const anonFloodKey = (req) => `anon:${req.path || ''}:${req.ip || 'unknown'}`;

/**
 * 在途请求数闸门：限流按「每分钟次数」计数，不限**同时在途**的请求数。
 * body-parser 会把整个请求体读进内存再 JSON.parse，一次 64MB 的请求峰值约 130–200MB
 * （原始串 + 解析后的对象 + base64 解码）；mem_limit 1g 下 6 个并发就被内核 OOM kill
 * （退出码 137）—— restart 拉起来继续被打，形成重启循环，而且 OOM 不产生任何应用日志，没人被告知。
 * 必须挂在 body 解析器**之前**：请求体还没读进内存就拒绝。超限直接 503，不排队（排队的请求体已经在内存里了）。
 * @param {number} max 同时在途上限
 */
function inflight(max, message = '同时处理的大请求太多，请稍后重试') {
  let n = 0;
  return (req, res, next) => {
    if (n >= max) {
      // 503 留痕：这是「内存快撑不住了」的唯一信号（OOM 被内核 kill 时不产生任何应用日志）
      console.warn(`[limit] 503 在途闸门已满 ${n}/${max}：${message}`);
      // 带 warnings：AI 路由的调用方（前端与它的回归套件）按 warnings 里的「繁忙」判断被挡下的请求
      res.status(503).json({ ok: false, code: 'busy', retryable: true, error: message, warnings: [message] });
      return;
    }
    n += 1;
    let released = false;
    const release = () => { if (!released) { released = true; n -= 1; } };
    // finish = 正常响应完；close = 客户端断开 / 连接被销毁。两者都要释放，否则一次断连就永久占一个名额
    res.on('finish', release);
    res.on('close', release);
    next();
  };
}

/** 大包体路由（MCP / 导入 / 附件 / 还原备份）共用一个全局名额池 */
const bigInflight = inflight(2);

/**
 * AI 识别 / 语音：上限 2。
 * 不能直接用 lib/ai.js 的 MAX_CONCURRENT（8）：那个上限在 callModel 里，请求体那时已经读进内存了；
 * 而 server.js 实测「8 个 60MB 并发 → 进程内存 1.2GB」（约 150MB/请求），mem_limit 1g 下
 * 放行 8 个 64MB 请求体就会 OOM —— 闸门必须比它小才挡得住（8 只会把 OOM 换个位置发生）。
 * 请求体上限提到 72MB（6 张 8MB 的图）后单请求峰值约 150MB，2 个并发约 300MB，家庭自用足够。
 */
const aiInflight = inflight(2, '模型服务繁忙，请稍后再试');

/**
 * 语音流式分片：每 250ms 一段、每段最多 1MB 的包体。限流只管每分钟次数（600 次），
 * 不管同时在途多少个 —— 灌满一个窗口就能让几十个包体同时进内存，1GB 上限下会被 OOM kill。
 * 流式会话正常只有 1 个在途（start 之后是 chunk），2 个名额够用；被挡的请求前端会退回累积上传。
 */
const asrStreamInflight = inflight(2, '语音数据处理中，请稍后再试');

module.exports = { hit, middleware, aiLimit, asrStreamLimit, asrStreamInflight, anonFlood, anonFloodKey, inflight, bigInflight, aiInflight };
