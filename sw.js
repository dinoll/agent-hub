// 에이지트 PWA 서비스 워커(12-02): 화면(/)과 그림(/assets)만 보관하고, 대화 API(/api)는 건드리지 않는다.
// 늘 네트워크를 먼저 쓰고(새 판이 바로 보이게), 서버에 닿지 않을 때만 보관본으로 연다.
const C = 'aigit-v1'
self.addEventListener('install', (e) => { e.waitUntil(caches.open(C).then((c) => c.addAll(['/', '/assets/aigit.svg', '/assets/appiconsm.png']).catch(() => {}))); self.skipWaiting() })
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== C).map((k) => caches.delete(k)))).then(() => self.clients.claim())) })
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url)
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return
  const key = u.pathname === '/' ? '/' : u.pathname   // 주소의 ?k=(열쇠)는 보관 키에 넣지 않는다
  if (key !== '/' && !key.startsWith('/assets/')) return
  e.respondWith(fetch(e.request).then((r) => { if (r.ok) { const cp = r.clone(); caches.open(C).then((c) => c.put(key, cp)) } return r }).catch(() => caches.match(key)))
})
