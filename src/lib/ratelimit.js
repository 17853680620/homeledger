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
    if (hit(key(req), max, windowMs)) return next();
    return res.status(429).json({ ok: false, error: message });
  };
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
}, 5 * 60 * 1000).unref?.();

/** AI 接口（识别 / 试连 / 拉模型列表）共用：按登录用户计数，模型调用要花钱、截图要落盘 */
const aiLimit = middleware({
  key: (req) => `ai:${req.session?.userId || req.ip}`,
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
const anonFloodKey = (req) => `anon:${req.ip || 'unknown'}`;

module.exports = { hit, middleware, aiLimit, asrStreamLimit, anonFlood, anonFloodKey };
