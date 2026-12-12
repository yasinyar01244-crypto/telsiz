// Uygulama dosyalarını önbelleğe alır: önce internetten en güncel hâlini dener,
// internet yoksa önbellekteki kopyayı açar.
// Her yeni sürümde SURUM değişir; telefon bunu fark edip uygulamayı kendiliğinden günceller.
const SURUM = 'telsiz-v5';
const DOSYALAR = ['./', 'index.html', 'app.js', 'peerjs.min.js', 'manifest.webmanifest',
                  'ikon-192.png', 'ikon-512.png', 'apple-touch-icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SURUM)
    .then((c) => c.addAll(DOSYALAR.map((u) => new Request(u, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((ks) => Promise.all(ks.filter((k) => k !== SURUM).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    // no-cache: tarayıcının 10 dakikalık önbelleğini atla, sunucuya "değişti mi?" diye sor
    fetch(e.request, { cache: 'no-cache' })
      .then((yanit) => {
        if (yanit.ok) { const kopya = yanit.clone(); caches.open(SURUM).then((c) => c.put(e.request, kopya)); }
        return yanit;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }))
  );
});
