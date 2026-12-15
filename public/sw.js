// stl2gcd service worker: lets the installed app start offline.
// Only same-origin GET requests are handled; requests to the plotter
// (another origin) go straight to the network.
// `npm run build` rewrites the two lines below: CACHE gets the version and a hash of
// the build, CORE lists every file of the app (STEP reader and kanji font included),
// so the installed app has everything from the first start and works fully offline.
const CACHE = 'stl2gcd-dev'; /*__CACHE__*/
const CORE = ['./', './index.html', './manifest.webmanifest', './icons/icon-192.png', './icons/icon.svg', './fonts/hershey.json']; /*__CORE__*/

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // page: network first (picks up new versions), cache when offline
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).then((r) => { const c = r.clone(); caches.open(CACHE).then((x) => x.put('./index.html', c)); return r; })
        .catch(() => caches.match('./index.html', { ignoreVary: true })),
    );
    return;
  }
  // everything else: from the cache (all precached at install), network as a fallback
  e.respondWith(
    // ignoreVary: precached entries were fetched without the Origin header that module scripts send
    caches.match(req, { ignoreVary: true }).then((hit) => hit || fetch(req).then((r) => {
      if (r.ok) { const c = r.clone(); caches.open(CACHE).then((x) => x.put(req, c)); }
      return r;
    })),
  );
});
