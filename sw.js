// 空檔錄：外殼先用快取、背景更新；稿件（q.bin）先抓網路，沒網路才用上次的
// 美肌模型（mp/）由 fx.js 自己存在另一個快取，這裡不經手，避免每次打開都重新下載 20MB
const C = 'kd-v7';
const SHELL = ['./', 'index.html', 'fx.js', 'face-worker.js', 'voice-worklet.js', 'icon-180.png', 'nosleep.mp4'];
self.addEventListener('install', e => { e.waitUntil(caches.open(C).then(c => c.addAll(SHELL.map(u => new Request(u, {cache:'reload'})))).catch(() => {})); self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== C && !k.startsWith('kd-mp-')).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  if (u.pathname.includes('/mp/')) return;
  if (u.pathname.endsWith('/q.bin')) {
    e.respondWith(fetch(e.request).then(r => { if (r.ok) { const cp = r.clone(); caches.open(C).then(c => c.put('q.bin', cp)); } return r; }).catch(() => caches.match('q.bin')));
    return;
  }
  e.respondWith(caches.open(C).then(async c => {
    const hit = await c.match(e.request, {ignoreSearch:true});
    const net = fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; }).catch(() => hit);
    return hit || net;
  }));
});
