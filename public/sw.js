/* 家账簿的离线兜底：只管「整页导航在断网时给一个说明页」。
   不缓存任何页面与接口 —— 缓存旧页面 / 旧数据比没有缓存危险得多（登录态、余额、报表都可能过期）。 */
const OFFLINE_URL = '/static/offline.html';
// ⚠️ 改了 offline.html 就要顺手改这里的缓存名：浏览器只在 sw.js 的字节变化时才重装 Service Worker，
// 不换名的话旧的兜底页会一直留在 Cache Storage 里（/static 还带 7 天 maxAge，双重陈旧）。
const CACHE = 'hl-offline-v2';

self.addEventListener('install', (e) => {
  // 用 cache: 'reload' 绕过 HTTP 缓存取一次，别把 7 天前的旧兜底页存进去
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => fetch(OFFLINE_URL, { cache: 'reload' }).then((r) => c.put(OFFLINE_URL, r)))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  // 只兜底整页导航；接口与静态资源照旧直连（不缓存）
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => caches.match(OFFLINE_URL)));
});
