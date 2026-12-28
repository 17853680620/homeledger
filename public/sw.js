/* 家账簿的离线兜底：只管「整页导航在断网时给一个说明页」。
   不缓存任何页面与接口 —— 缓存旧页面 / 旧数据比没有缓存危险得多（登录态、余额、报表都可能过期）。 */
const OFFLINE_URL = '/static/offline.html';
const CACHE = 'hl-offline-v1';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.add(OFFLINE_URL)).then(() => self.skipWaiting()));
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
